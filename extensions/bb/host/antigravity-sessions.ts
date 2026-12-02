import { open, readFile, stat } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { ANTIGRAVITY_PRICES, listCost, type PriceOverrides, priceOf, type PriceRow } from "../../../src/prices.js";
import { buildReport, type EntryLike, promptExcerpt, type UsageReport } from "../../../src/report.js";
import { opencodeModelsPath } from "./opencode-db.js";

const NEWLINE = 0x0a;
const CHUNK_BYTES = 1024 * 1024;
const FILES_MAX = 1000;
const CARRY_MAX_BYTES = 4 * 1024 * 1024;
const PER_MILLION = 1_000_000;
const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/;
const PREFERRED_PROVIDERS = ["google", "anthropic", "openai", "opencode"] as const;
/** Antigravity's Orchestrator planner and executor transcript model ids and the Gemini 4 models they run (https://antigravity.google/docs/models#orchestrator). */
const ORCHESTRATOR_MODELS: Readonly<Record<string, string>> = {
  "gemini-pro-orchestrator": "gemini-4-carbon",
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
  "gemini-flash-worker-agy": "gemini-4-hydrogen",
};

type Env = Readonly<Record<string, string | undefined>>;
const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== "" ? v.trim() : undefined);

/**
 * agy's app data directory, following its own rules: `--gemini-dir` (default `.gemini`) is taken
 * from the home directory unless absolute, and `--app-data-dir` (default `antigravity-cli`) from
 * the Gemini directory unless absolute. Antigravity Provider + passes the BB_ANTIGRAVITY_* variables as those flags.
 */
export function antigravityAppDataDir(env: Env = process.env, home = homedir()): string {
  const gemini = nonEmpty(env.BB_ANTIGRAVITY_GEMINI_DIR) ?? ".gemini";
  const geminiDir = isAbsolute(gemini) ? normalize(gemini) : join(home, gemini);
  const appData = nonEmpty(env.BB_ANTIGRAVITY_APP_DATA_DIR) ?? "antigravity-cli";
  return isAbsolute(appData) ? normalize(appData) : join(geminiDir, appData);
}

/** agy's brain directory for the profile `env` names, by default `~/.gemini/antigravity-cli/brain`. */
export const antigravityBrainDir = (home = homedir(), env: Env = {}): string => join(antigravityAppDataDir(env, home), "brain");

/** Where Antigravity Provider + records which app data directory each conversation was opened with. */
export const antigravityBindingsPath = (env: Env = process.env, home = homedir()): string =>
  join(nonEmpty(env.BB_ANTIGRAVITY_TASK_STATE_DIR) ?? join(home, ".bb", "plugin-data", "bb-plugin-antigravity-plus"), "profile-bindings.json");

/** The brain directories that can hold a conversation. */
export interface BrainDirs {
  /** The directories read when a conversation is not bound to one, for messages about a missing log. */
  fallback: readonly string[];
  /** Where to look for one conversation, most specific first. */
  of(id: string): Promise<readonly string[]>;
}

/**
 * The brain directories that can hold a conversation, most specific first: the one Antigravity
 * Provider + bound the conversation to, then the host's configured and default profiles.
 */
export function createBrainDirs(opts: { env?: Env; home?: string; bindingsPath?: string } = {}): BrainDirs {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const bindingsPath = opts.bindingsPath ?? antigravityBindingsPath(env, home);
  const fallback = [...new Set([antigravityBrainDir(home, env), antigravityBrainDir(home)])];
  let bound: { stamp: number; dirs: Map<string, string> } | null = null;
  async function bindings(): Promise<Map<string, string>> {
    let stamp: number;
    try {
      stamp = (await stat(bindingsPath)).mtimeMs;
    } catch {
      return new Map();
    }
    if (bound?.stamp === stamp) return bound.dirs;
    const dirs = new Map<string, string>();
    try {
      const state = JSON.parse(await readFile(bindingsPath, "utf8")) as { bindings?: unknown };
      for (const b of Array.isArray(state.bindings) ? (state.bindings as unknown[]) : []) {
        if (!isRecord(b) || typeof b.appDataDir !== "string" || !isAbsolute(b.appDataDir) || !Array.isArray(b.sessionIds)) continue;
        for (const id of b.sessionIds) if (typeof id === "string") dirs.set(id, join(normalize(b.appDataDir), "brain"));
      }
    } catch {
      // A file being rewritten is read again on its next change.
    }
    bound = { stamp, dirs };
    return dirs;
  }
  return {
    fallback,
    async of(id) {
      const own = (await bindings()).get(id);
      return own === undefined ? fallback : [...new Set([own, ...fallback])];
    },
  };
}

const safeId = (id: string): boolean => /^[a-zA-Z0-9_-]+$/.test(id);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const stepIndex = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Session ids a transcript can be looked up by: not BB's thread-id fallback, and no path tricks. */
const usable = (ids: readonly string[]): string[] => [...new Set(ids)].filter((id) => !id.startsWith("thr_") && safeId(id));

interface CatalogRates {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

type ParsedRow =
  | { kind: "user"; timestamp: string; content: string }
  | {
      kind: "assistant";
      timestamp: string;
      model: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      reasoning?: number;
      toolCalls: { type: "toolCall"; name: string }[];
      stopReason?: "error" | "aborted";
    };

interface FileState {
  offset: number;
  carry: Buffer;
  stamp: number;
  ino: number;
  firstLine: string | null;
  /**
   * Prompts and model calls by step_index, the last line of a step winning. Kept when agy rewrites
   * the file, as it does when it compacts a conversation, so steps it drops still count.
   */
  steps: Map<number, ParsedRow>;
  /** Rows without a step_index in the file as it is now. */
  loose: ParsedRow[];
  /** The lowest step_index read from any version of the file; above 0 when agy compacted away steps Burn never read. */
  lowest: number | null;
}

export interface AntigravityOptions {
  /** Burn's price overrides, which take precedence over models.dev and the built-in list prices, like Claude and Codex. */
  prices?: PriceOverrides;
  /** The bb provider that ran the thread, which names its models: `acp-antigravity` (default) or `antigravity-plus`. */
  provider?: string;
  /** When a forked thread was created; steps before it were copied from the thread it was forked from. */
  since?: number;
  /** The session ids of the thread a forked thread was forked from. */
  parentSessionIds?: readonly string[];
}

export interface AntigravitySessions {
  reportOf(sessionIds: readonly string[], timeZone: string, opts?: AntigravityOptions): Promise<{ report: UsageReport; at: number } | null>;
}

/** Extracts user prompt text from `<USER_REQUEST>` while stripping injected `<system_instructions>`. */
export function extractAntigravityPrompt(content: unknown): string {
  if (typeof content !== "string") return "";
  const match = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const body = (match ? (match[1] ?? "") : content).replace(/<system_instructions>[\s\S]*?<\/system_instructions>/g, "");
  return promptExcerpt(body);
}

/** Strips an Antigravity effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`) from a model id. */
export function stripEffortSuffix(model: string): string {
  return model.replace(EFFORT_SUFFIX, "");
}

function catalogCostToRates(cost: unknown): CatalogRates | null {
  if (!isRecord(cost)) return null;
  const input = num(cost.input);
  const output = num(cost.output);
  const cacheRead = num(cost.cache_read);
  const cacheWrite = num(cost.cache_write);
  const reasoning = typeof cost.reasoning === "number" && Number.isFinite(cost.reasoning) && cost.reasoning >= 0 ? cost.reasoning : output;
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && reasoning === 0) return null;
  return { input, output, reasoning, cacheRead, cacheWrite };
}

function lookupInProvider(provider: unknown, candidates: readonly string[]): CatalogRates | null {
  if (!isRecord(provider) || !isRecord(provider.models)) return null;
  const { models } = provider;
  for (const id of candidates) {
    const entry = models[id];
    if (isRecord(entry)) {
      const rates = catalogCostToRates(entry.cost);
      if (rates !== null) return rates;
    }
  }
  for (const [key, entry] of Object.entries(models)) {
    const bare = key.includes("/") ? key.slice(key.indexOf("/") + 1) : key;
    if (candidates.includes(bare) && isRecord(entry)) {
      const rates = catalogCostToRates(entry.cost);
      if (rates !== null) return rates;
    }
  }
  return null;
}

export function catalogRatesOf(
  catalog: unknown,
  model: string,
  cache: Map<string, CatalogRates | null>,
): CatalogRates | null {
  if (cache.has(model)) return cache.get(model) ?? null;
  const result = computeCatalogRates(catalog, model);
  cache.set(model, result);
  return result;
}

function computeCatalogRates(catalog: unknown, model: string): CatalogRates | null {
  if (!isRecord(catalog)) return null;
  const stripped = stripEffortSuffix(model);
  const underlying = ORCHESTRATOR_MODELS[stripped];
  const candidates = [...new Set([stripped, model, ...(underlying !== undefined ? [underlying] : [])])];
  for (const providerId of PREFERRED_PROVIDERS) {
    const rates = lookupInProvider(catalog[providerId], candidates);
    if (rates !== null) return rates;
  }
  for (const [providerId, provider] of Object.entries(catalog)) {
    if ((PREFERRED_PROVIDERS as readonly string[]).includes(providerId)) continue;
    const rates = lookupInProvider(provider, candidates);
    if (rates !== null) return rates;
  }
  return null;
}

function priceFromCatalog(rates: CatalogRates, row: Extract<ParsedRow, { kind: "assistant" }>) {
  const reasoning = row.reasoning ?? 0;
  // In Antigravity logs `output_tokens` is total output; split any separately recorded reasoning if present.
  const answered = Math.max(0, row.output - reasoning);
  const input = (row.input * rates.input) / PER_MILLION;
  const output = (answered * rates.output + reasoning * rates.reasoning) / PER_MILLION;
  const cacheRead = (row.cacheRead * rates.cacheRead) / PER_MILLION;
  const cacheWrite = (row.cacheWrite * rates.cacheWrite) / PER_MILLION;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

function priceRowToCost(price: PriceRow, row: Extract<ParsedRow, { kind: "assistant" }>) {
  return listCost(price, { input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite }, { tiers: true });
}

/** A price row for the exact model id, else without its effort suffix, else for the Gemini 4 model an Orchestrator alias runs. */
const rowOf = (table: PriceOverrides, model: string): PriceRow | null => {
  const stripped = stripEffortSuffix(model);
  const underlying = ORCHESTRATOR_MODELS[stripped];
  return priceOf(table, model) ?? priceOf(table, stripped) ?? (underlying !== undefined ? priceOf(table, underlying) : null);
};

function toEntry(
  row: ParsedRow,
  provider: string,
  catalog: unknown,
  overrides: PriceOverrides,
  ratesCache: Map<string, CatalogRates | null>,
): EntryLike {
  if (row.kind === "user") {
    return { type: "message", timestamp: row.timestamp, message: { role: "user", content: row.content } } as EntryLike;
  }
  let cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let estimated = false;
  const override = rowOf(overrides, row.model);
  if (override !== null) {
    cost = priceRowToCost(override, row);
    estimated = true;
  } else {
    const catalogRates = catalogRatesOf(catalog, row.model, ratesCache);
    if (catalogRates !== null) {
      cost = priceFromCatalog(catalogRates, row);
      estimated = true;
    } else {
      // Without opencode's models.dev catalog, or a model it lacks, Burn's own list prices for Antigravity's models.
      const builtIn = rowOf(ANTIGRAVITY_PRICES, row.model);
      if (builtIn !== null) {
        cost = priceRowToCost(builtIn, row);
        estimated = true;
      }
    }
  }
  return {
    type: "message",
    timestamp: row.timestamp,
    message: {
      role: "assistant",
      provider,
      model: row.model,
      ...(row.stopReason !== undefined ? { stopReason: row.stopReason } : {}),
      ...(row.toolCalls.length > 0 ? { content: row.toolCalls } : {}),
      usage: {
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        ...(row.reasoning !== undefined ? { reasoning: row.reasoning } : {}),
        cost,
        estimated,
      },
    },
  } as EntryLike;
}

function consumeLine(state: FileState, line: string): void {
  if (line.trim() === "") return;
  if (state.firstLine === null) state.firstLine = line;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(raw)) return;
  const index = stepIndex(raw.step_index);
  if (index !== null) state.lowest = state.lowest === null ? index : Math.min(state.lowest, index);
  const row = parseRow(raw);
  if (row === null) return;
  if (index === null) state.loose.push(row);
  else state.steps.set(index, row);
}

function parseRow(raw: Record<string, unknown>): ParsedRow | null {
  if (typeof raw.type !== "string" || typeof raw.created_at !== "string") return null;
  if (!Number.isFinite(Date.parse(raw.created_at))) return null;

  if (raw.type === "USER_INPUT") return { kind: "user", timestamp: raw.created_at, content: extractAntigravityPrompt(raw.content) };
  if (raw.type !== "PLANNER_RESPONSE") return null;

  const stopReason: "error" | "aborted" | undefined =
    raw.status === "ERROR" || raw.error !== undefined
      ? "error"
      : raw.status === "ABORTED" || raw.status === "CANCELLED"
        ? "aborted"
        : undefined;
  const input = num(raw.input_tokens);
  const output = num(raw.output_tokens);
  const cacheRead = num(raw.cache_read_tokens);
  const cacheWrite = num(raw.cache_write_tokens);
  const rawReasoning = raw.reasoning_tokens ?? raw.thinking_tokens;
  const reasoning = typeof rawReasoning === "number" && Number.isFinite(rawReasoning) && rawReasoning >= 0 ? rawReasoning : undefined;
  if (input + output + cacheRead + cacheWrite === 0 && stopReason === undefined) return null;

  const toolCalls: { type: "toolCall"; name: string }[] = [];
  if (Array.isArray(raw.tool_calls)) {
    for (const tc of raw.tool_calls) {
      if (isRecord(tc) && typeof tc.name === "string" && tc.name !== "") toolCalls.push({ type: "toolCall", name: tc.name });
    }
  }
  return {
    kind: "assistant",
    timestamp: raw.created_at,
    model: typeof raw.model === "string" && raw.model !== "" ? raw.model : "unknown",
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    toolCalls,
    stopReason,
  };
}

/**
 * Reads Antigravity CLI (`agy`) session transcripts at `<brain>/<sessionId>/.system_generated/logs/transcript.jsonl`,
 * for both `acp-antigravity` and `antigravity-plus` threads. The brain is `dir` when given, else the one Antigravity
 * Provider + bound the conversation to, then the host's configured and default profiles (see `createBrainDirs`).
 * Prices tokens from Burn's `priceOverrides` first, then from opencode's cached `models.dev` catalog (stripping
 * effort suffixes such as `-high`), then from Burn's built-in `ANTIGRAVITY_PRICES`, or leaves tokens unpriced.
 * Overrides and built-in prices match the exact model id before the one without its effort suffix.
 */
export function createAntigravitySessions(opts: { dir?: string | BrainDirs; modelsPath?: string } = {}): AntigravitySessions & { dirs: readonly string[] } {
  const brains: BrainDirs =
    typeof opts.dir === "string" ? { fallback: [opts.dir], of: async () => [opts.dir as string] } : (opts.dir ?? createBrainDirs());
  const modelsPath = opts.modelsPath ?? opencodeModelsPath();
  const files = new Map<string, FileState>();
  let catalog: unknown = null;
  let catalogStamp: number | null = null;
  const catalogRatesCache = new Map<string, CatalogRates | null>();
  let gate: Promise<unknown> = Promise.resolve();
  const warned = new Set<string>();

  function warnOnce(what: string, err: unknown): void {
    if (warned.has(what)) return;
    if (warned.size > 20) warned.clear();
    warned.add(what);
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[burn] ${what}: ${detail}`);
  }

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
      } catch (err) {
        warnOnce("opencode's model catalog is not valid JSON, so Antigravity transcripts skip catalog pricing", err);
        catalog = null;
      }
    }
    return catalog;
  }

  async function readTranscript(path: string): Promise<FileState | null> {
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw err;
    }
    const known = files.get(path);
    let state = known;
    let rewritten = false;
    if (state?.firstLine !== null && state !== undefined && info.size > state.offset) {
      const head = await open(path, "r");
      try {
        const bytes = Buffer.alloc(Buffer.byteLength(state.firstLine));
        const read = await head.read(bytes, 0, bytes.length, 0);
        rewritten = bytes.toString("utf8", 0, read.bytesRead) !== state.firstLine;
      } finally {
        await head.close();
      }
    }
    if (!state || rewritten || info.size < state.offset || info.ino !== state.ino || (info.size === state.offset && info.mtimeMs !== state.stamp)) {
      // Read a rewritten file from the start, keeping the steps already read: compaction drops earlier steps from it.
      state = {
        offset: 0,
        carry: Buffer.alloc(0),
        stamp: 0,
        ino: info.ino,
        firstLine: null,
        steps: known?.steps ?? new Map(),
        loose: [],
        lowest: known?.lowest ?? null,
      };
    }
    if (state.offset < info.size) {
      const handle = await open(path, "r");
      try {
        while (state.offset < info.size) {
          const buf = Buffer.alloc(Math.min(CHUNK_BYTES, info.size - state.offset));
          const { bytesRead } = await handle.read(buf, 0, buf.length, state.offset);
          if (!bytesRead) break;
          state.offset += bytesRead;
          const data = state.carry.length > 0 ? Buffer.concat([state.carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
          let start = 0;
          for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE, start)) {
            consumeLine(state, data.toString("utf8", start, end));
            start = end + 1;
          }
          state.carry = Buffer.from(data.subarray(start));
          if (state.carry.length > CARRY_MAX_BYTES) state.carry = Buffer.alloc(0);
        }
      } finally {
        await handle.close();
      }
    }
    state.stamp = info.mtimeMs;
    files.delete(path);
    files.set(path, state);
    if (files.size > FILES_MAX) {
      const oldest = files.keys().next().value;
      if (oldest !== undefined) files.delete(oldest);
    }
    return state;
  }

  /** A conversation's transcript in the first brain directory that has it; null when none does. */
  async function transcriptOf(id: string): Promise<FileState | null> {
    for (const brain of await brains.of(id)) {
      const state = await readTranscript(join(brain, id, ".system_generated", "logs", "transcript.jsonl"));
      if (state !== null) return state;
    }
    return null;
  }

  async function report(sessionIds: readonly string[], timeZone: string, own: AntigravityOptions): Promise<{ report: UsageReport; at: number } | null> {
    const ids = usable(sessionIds);
    if (ids.length === 0) return null;
    const loadedCatalog = loadCatalog();
    const overrides = own.prices ?? {};
    const provider = own.provider ?? "acp-antigravity";
    // A fork's transcript starts with the steps it copied, which its parent already counts. agy writes whole
    // seconds, so in the second the fork was made a step counts unless the parent has the same one.
    const since = own.since ?? 0;
    const boundary = Math.floor(since / 1000) * 1000;
    const inherited = new Set<string>();
    if (own.since !== undefined) {
      for (const id of usable(own.parentSessionIds ?? [])) {
        if (ids.includes(id)) continue;
        const parent = await transcriptOf(id).catch(() => null);
        for (const [index, row] of parent?.steps ?? []) if (Date.parse(row.timestamp) === boundary) inherited.add(JSON.stringify([index, row]));
      }
    }
    const copied = (index: number | null, row: ParsedRow): boolean => {
      const time = Date.parse(row.timestamp);
      return time === boundary ? index !== null && inherited.has(JSON.stringify([index, row])) : time < since;
    };
    const entries: EntryLike[] = [];
    let found = 0;
    let missing = 0;
    let compacted = 0;
    let at = 0;
    for (const id of ids) {
      let state: FileState | null;
      try {
        state = await transcriptOf(id);
      } catch (err) {
        warnOnce(`could not read Antigravity transcript for ${id}`, err);
        missing++;
        continue;
      }
      if (state === null) {
        missing++;
        continue;
      }
      found++;
      at = Math.max(at, state.stamp);
      if (state.lowest !== null && state.lowest > 0) compacted++;
      for (const [index, row] of state.steps) if (!copied(index, row)) entries.push(toEntry(row, provider, loadedCatalog, overrides, catalogRatesCache));
      for (const row of state.loose) if (!copied(null, row)) entries.push(toEntry(row, provider, loadedCatalog, overrides, catalogRatesCache));
    }
    if (found === 0 || entries.length === 0) return null;
    entries.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const built = buildReport(entries, null, { timeZone });
    if (missing > 0 || compacted > 0) {
      built.coverage = "partial";
      built.coverageNote = [
        missing > 0 ? "Partial Antigravity history: some session transcripts are unavailable." : "",
        compacted > 0 ? "Partial Antigravity history: agy compacted the conversation before Burn read its earlier steps." : "",
      ]
        .filter(Boolean)
        .join(" ");
    }
    return { report: built, at };
  }

  return {
    dirs: brains.fallback,
    reportOf(ids, zone, own = {}) {
      const run = gate.then(() => report(ids, zone, own));
      gate = run.catch(() => undefined);
      return run;
    },
  };
}
