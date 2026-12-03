import { readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ANTHROPIC_PRICES, GROK_PRICES, listCost, OPENAI_CODEX_PRICES, type PriceOverrides, priceOf } from "../../../src/prices.js";
import { buildReport, type CostParts, type EntryLike } from "../../../src/report.js";
import { catalogRatesOf } from "./antigravity-sessions.js";
import { opencodeModelsPath } from "./opencode-db.js";

const TICKS_PER_DOLLAR = 10_000_000_000;
const MAX_USAGE_BYTES = 16 * 1024 * 1024;
const PER_MILLION = 1_000_000;
const PROVIDER = "acp-grok";
const BUILTIN_PRICES = { ...ANTHROPIC_PRICES, ...OPENAI_CODEX_PRICES, ...GROK_PRICES };
const sessionId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const count = z.number().int().nonnegative().default(0);
const counters = z.object({
  inputTokens: count,
  outputTokens: count,
  cachedReadTokens: count,
  cacheCreationTokens: count,
  reasoningTokens: count,
  modelCalls: count,
  costUsdTicks: z.number().int().nonnegative().optional(),
  costIsPartial: z.boolean().optional(),
  usageIsIncomplete: z.boolean().optional(),
});
const turn = counters.extend({
  turnNumber: z.number().int().nonnegative(),
  endedAt: z.string(),
  primaryModelId: z.string().min(1).max(180).optional(),
  modelUsage: z.record(z.string().min(1).max(180), counters).optional(),
});
const usageFile = z.object({
  sessionId: z.string().optional(),
  session: z.object({ turnCount: count }).optional(),
  turns: z.array(turn),
});

type Counters = z.infer<typeof counters>;
type Turn = z.infer<typeof turn>;
type CatalogRates = NonNullable<ReturnType<typeof catalogRatesOf>>;

export interface GrokOptions {
  dir?: string;
  modelsPath?: string;
}

export interface GrokReportOptions {
  since?: number;
  prices?: PriceOverrides;
}

/** Where Grok Build persists usage files: `agent-host/sessions/<id>/usage.json` (1.0.97+) and legacy `sessions/<workspace>/<id>/usage.json`. */
export function grokSessionsDirs(env = process.env): { agentHostDir: string; legacyDir: string } {
  const home = env.GROK_HOME || join(homedir(), ".grok");
  return { agentHostDir: join(home, "agent-host", "sessions"), legacyDir: join(home, "sessions") };
}

function modelRows(turn: Turn): [string, Counters][] {
  const rows = Object.entries(turn.modelUsage ?? {});
  // The turn is the authoritative total. Older or incomplete files can omit some model rows.
  const fields = ["inputTokens", "outputTokens", "cachedReadTokens", "cacheCreationTokens", "reasoningTokens", "modelCalls", "costUsdTicks"] as const;
  if (rows.length > 0 && fields.every((field) => rows.reduce((sum, [, row]) => sum + (row[field] ?? 0), 0) === (turn[field] ?? 0))) {
    return rows;
  }
  return [[rows.length > 1 ? "unknown" : (turn.primaryModelId ?? rows[0]?.[0] ?? "unknown"), turn]];
}

async function readValidUsageFile(dirPath: string, id: string): Promise<{ data: z.infer<typeof usageFile>; mtimeMs: number } | null> {
  if (!(await lstat(dirPath).catch(() => null))?.isDirectory()) return null;
  const file = join(dirPath, "usage.json");
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile() || info.size > MAX_USAGE_BYTES) return null;
  const parsed = await readFile(file, "utf8").then((raw) => usageFile.safeParse(JSON.parse(raw) as unknown)).catch(() => null);
  if (!parsed?.success || (parsed.data.sessionId && parsed.data.sessionId !== id)) return null;
  return { data: parsed.data, mtimeMs: info.mtimeMs };
}

export function createGrokSessions(dirOrOpts?: string | GrokOptions) {
  const opts = typeof dirOrOpts === "string" ? { dir: dirOrOpts } : (dirOrOpts ?? {});
  const modelsPath = opts.modelsPath ?? opencodeModelsPath();
  const explicitDir = opts.dir;
  const defaults = grokSessionsDirs();
  const dir = explicitDir ?? `${defaults.agentHostDir}, ${defaults.legacyDir}`;
  const directRoots = explicitDir !== undefined ? [explicitDir, join(explicitDir, "agent-host", "sessions")] : [defaults.agentHostDir];
  const nestedRoots = explicitDir !== undefined ? [explicitDir, join(explicitDir, "sessions")] : [defaults.legacyDir];

  let catalog: unknown = null;
  let catalogStamp: number | null = null;
  const catalogRatesCache = new Map<string, CatalogRates | null>();

  function loadCatalog(): unknown {
    let stamp: number;
    try {
      stamp = statSync(modelsPath).mtimeMs;
    } catch {
      catalogStamp = null;
      catalog = null;
      catalogRatesCache.clear();
      return null;
    }
    if (stamp !== catalogStamp) {
      catalogStamp = stamp;
      catalogRatesCache.clear();
      try {
        catalog = JSON.parse(readFileSync(modelsPath, "utf8")) as unknown;
      } catch {
        catalog = null;
      }
    }
    return catalog;
  }

  function estimateCost(
    model: string,
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
    reasoning: number,
    overrides: PriceOverrides,
  ): CostParts | null {
    const override = priceOf(overrides, model);
    if (override !== null) return listCost(override, tokens, { tiers: false });
    const builtin = priceOf(BUILTIN_PRICES, model);
    if (builtin !== null) return listCost(builtin, tokens, { tiers: false });
    const rates = catalogRatesOf(loadCatalog(), model, catalogRatesCache);
    if (rates === null) return null;
    const answered = Math.max(0, tokens.output - reasoning);
    const input = (tokens.input * rates.input) / PER_MILLION;
    const output = (answered * rates.output + reasoning * rates.reasoning) / PER_MILLION;
    const cacheRead = (tokens.cacheRead * rates.cacheRead) / PER_MILLION;
    const cacheWrite = (tokens.cacheWrite * rates.cacheWrite) / PER_MILLION;
    return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
  }

  async function findSession(id: string): Promise<{ data: z.infer<typeof usageFile>; mtimeMs: number } | null> {
    for (const root of directRoots) {
      const hit = await readValidUsageFile(join(root, id), id);
      if (hit) return hit;
    }
    for (const root of nestedRoots) {
      const workspaces = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((item) => item.isDirectory());
      for (const workspace of workspaces) {
        const hit = await readValidUsageFile(join(root, workspace.name, id), id);
        if (hit) return hit;
      }
    }
    return null;
  }

  return {
    dir,
    async reportOf(ids: readonly string[], timeZone: string, sinceOrOpts: number | GrokReportOptions = 0) {
      const since = typeof sinceOrOpts === "number" ? sinceOrOpts : (sinceOrOpts.since ?? 0);
      const overrides = typeof sinceOrOpts === "number" ? {} : (sinceOrOpts.prices ?? {});
      const wanted = [...new Set(ids)].filter((id) => sessionId.test(id));
      if (wanted.length === 0) return null;
      const turns: Turn[] = [];
      let missing = false;
      let at = 0;
      for (const id of wanted) {
        const hit = await findSession(id);
        if (!hit) {
          missing = true;
          continue;
        }
        const own = new Map<number, Turn>();
        for (const row of hit.data.turns) own.set(row.turnNumber, row);
        if ((hit.data.session?.turnCount ?? 0) > own.size) missing = true;
        for (const row of own.values()) {
          const ended = Date.parse(row.endedAt);
          if (!Number.isFinite(ended) || ended < 0) missing = true;
          else if (ended >= since) turns.push(row);
        }
        at = Math.max(at, hit.mtimeMs);
      }
      if (turns.length === 0) return null;
      turns.sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
      const entries: EntryLike[] = [];
      let unpriced = false;
      for (const row of turns) {
        const timestamp = row.endedAt;
        const prompt = { type: "message", timestamp, message: { role: "user" } };
        entries.push(prompt);
        missing ||= row.usageIsIncomplete === true;
        unpriced ||= row.costIsPartial === true;
        for (const [model, counters] of modelRows(row)) {
          // Grok's persisted input includes both cache buckets; output already includes reasoning.
          const tokens = {
            input: Math.max(0, counters.inputTokens - counters.cachedReadTokens - counters.cacheCreationTokens),
            output: counters.outputTokens,
            cacheRead: counters.cachedReadTokens,
            cacheWrite: counters.cacheCreationTokens,
          };
          let cost: CostParts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
          let estimated = false;
          if (counters.costUsdTicks !== undefined) {
            cost.total = counters.costUsdTicks / TICKS_PER_DOLLAR;
            unpriced ||= counters.costIsPartial === true;
          } else {
            const hasActivity = counters.modelCalls > 0 || counters.inputTokens + counters.outputTokens > 0;
            const list = hasActivity ? estimateCost(model, tokens, counters.reasoningTokens, overrides) : null;
            if (list !== null) {
              cost = list;
              estimated = true;
              unpriced ||= counters.costIsPartial === true;
            } else {
              unpriced ||= counters.costIsPartial === true || hasActivity;
            }
          }
          const usage = { ...tokens, reasoning: counters.reasoningTokens, cost, ...(estimated ? { estimated: true } : {}) };
          missing ||= counters.usageIsIncomplete === true;
          const entry = { type: "model_usage", timestamp, provider: PROVIDER, model, modelCalls: counters.modelCalls, usage };
          entries.push(entry);
        }
      }
      const report = buildReport(entries, null, { timeZone });
      report.possiblyUnpriced = unpriced;
      if (missing || unpriced) {
        report.coverage = "partial";
        report.coverageNote = [
          missing ? "Some Grok Build usage history is unavailable." : "",
          unpriced ? "Grok Build did not report a complete cost for every call." : "",
        ].filter(Boolean).join(" ");
      }
      return { report, at };
    },
  };
}
