import type { BbPluginApi, PluginAgentToolResult, PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { budgetState, EXPENSIVE_MIN_USD, EXPENSIVE_MULTIPLE, shouldStop } from "../../src/budget.js";
import { applyDiscounts, DISCOUNT_MAX, DISCOUNT_MIN, NO_DISCOUNTS, sameDiscounts } from "../../src/discounts.js";
import { formatBudget, formatUsd, usageLabel } from "../../src/format.js";
import { parsePriceOverrides, type PriceOverrides } from "../../src/prices.js";
import { buildReport, type UsageReport } from "../../src/report.js";
import type { UsageReply } from "../../src/wire.js";
import { ALERT_CHANNEL } from "./alerts.js";
import { effectiveBudget, type OwnBudget, policyFor, positiveOrNull } from "./budgets.js";
import { BUDGET_MAX, budgetAmountSchema, budgetTargetSchema, type CostRow, type Family, rpcContract } from "./contract.js";
import { createThreadDirectory, type ThreadRow } from "./directory.js";
import { BUDGET_PREFIX, budgetKey, logKey, REPORT_PREFIX, reportKey, SETTINGS_COPY_KEY, stoppedKey } from "./keys.js";
import { alertEvents, alertFor } from "./notify.js";
import { discountsOf } from "./prefs.js";
import { createRemovedSpend, fullest } from "./removed.js";
import { type Stored, storedSchema, usageEnvelopeSchema } from "./schema.js";
import { createReportSource } from "./sources.js";
import { withOwnedThreads, spawnedTurnCost } from "./family.js";
import { coalesce } from "./coalesce.js";
import { checkDailyBudget, createSpendHandlers, type Entry as SpendEntry, type SpendDeps } from "./spend/server.js";
import { ensureUsageSecret, sameToken, usageToken } from "./usage-auth.js";

export { rpcContract } from "./contract.js";

// The report is stored as one plugin KV value, which bb caps at 256 KiB.
const REPORT_MAX_BYTES = 240 * 1024;
// Per-thread caches hold every thread a busy bb has, not just the newest few hundred: an evicted entry costs a KV read and a parse on the next pass.
const MAX_THREADS = 5000;
/** How long a computed cost row is served without recomputing when no change about its thread arrived. */
const ROW_TTL_MS = 60_000;

const TITLE_TTL_MS = 60_000;
const CHILD_DETAIL_LIMIT = 50;
const UNTITLED = "Untitled thread";
const TARGET_UNAVAILABLE = "Budget target unavailable.";
const STALE_BUDGET = "The budget or its family changed. Read its current status and try again.";
const toolError = (text: string): PluginAgentToolResult => ({ isError: true, content: [{ type: "text", text }] });
const budgetScope = (budget: { includeChildren?: boolean } | null): "family" | "thread" => budget?.includeChildren ? "family" : "thread";
/** A pi report this recent means the thread's Burn pi extension is reporting. */
const PI_FRESH_MS = 2 * 60_000;
/** How long an answer waits for hosts; a slower host's figures arrive as a usage signal. */
const HOST_WAIT_MS = 1000;
/** The daily check reads every thread active since yesterday, so it runs at most this often. */
const DAILY_CHECK_MS = 30_000;
/** How long after the plugin loads the background warm-up starts, so it never slows startup. */
const WARM_DELAY_MS = 3_000;
/** The warm-up reads the details of threads touched in the Burn page's longest range, 30 days. */
const WARM_DAYS = 30;
/** bb's updatedAt stands still while a turn runs, so a thread in one of these may have spent since then. */
const RUNNING = new Set(["starting", "active", "stopping"]);

const budgetSetting = z
  .number()
  .positive("Enter an amount above zero, or leave it empty for no budget.")
  .max(BUDGET_MAX, "Enter an amount up to $1,000,000.");

const PERCENT = "Enter a percentage from -100 to 100, or 0 for list price.";
const discountSetting = z.number().min(DISCOUNT_MIN, PERCENT).max(DISCOUNT_MAX, PERCENT);
const WARNING_PERCENT = "Enter a whole percentage from 1 to 99.";

export const SETTINGS = {
  chip: {
    type: "boolean",
    label: "Cost chip",
    description:
      "Shows what the thread has cost beside the context circle under the prompt box, or in the thread header when that row is not on screen, where a phone shows the flame alone. Click it for the breakdown.",
    default: true,
  },
  chipShows: {
    type: "select",
    label: "Chip shows",
    description: "What the chip reads between prompts: the total and, for a few seconds after each prompt, what it added; or the total alone.",
    options: ["delta", "cost"],
    experimental_optionLabels: { delta: "Cost and last turn", cost: "Cost only" },
    default: "delta",
  },
  threadBudget: {
    type: "number",
    label: "Thread budget",
    description:
      "Dollars per thread. The chip turns amber at 80% and red at 100%. A thread's own budget, set from the chip, the Burn panel or the thread menu, overrides it. Empty means no budget.",
    experimental_schema: budgetSetting,
  },
  dailyBudget: {
    type: "number",
    label: "Daily budget",
    description: "Dollars per day across all threads. Burn notifies you once a day when all threads together pass it. Empty means no daily budget.",
    experimental_schema: budgetSetting,
  },
  budgetAlerts: {
    type: "boolean",
    label: "Budget alerts",
    description: "Notifies you when a thread reaches 80% and 100% of its budget, once each.",
    default: true,
  },
  parentBudgetWarningPercent: {
    type: "number",
    label: "Parent budget warning (%)",
    description: "Messages a parent thread when its child reaches this percentage of its budget. The parent also hears when the child reaches 100%.",
    default: 90,
    experimental_schema: z.number().int(WARNING_PERCENT).min(1, WARNING_PERCENT).max(99, WARNING_PERCENT),
  },
  stopAtBudget: {
    type: "boolean",
    label: "Stop a thread at its budget",
    description:
      "Off by default. When on, Burn stops the current work through bb when its discounted cost crosses a budget set in bb, including for pi threads. Claude Code threads are not stopped, because their cost arrives only as each turn ends. Send another prompt to continue; Burn does not stop a thread that is already over its budget again.",
    default: false,
  },
  flagOverBudget: {
    type: "boolean",
    label: "Flag threads over budget in the sidebar",
    description: "A red flame replaces the status glyph of a thread that is over its budget.",
    default: true,
  },
  notifyExpensiveTurn: {
    type: "boolean",
    label: "Notify after an unusually expensive turn",
    description: `Off by default. When on, Burn notifies you after a prompt that costs at least ${EXPENSIVE_MULTIPLE} times the thread's median turn and at least ${formatUsd(EXPENSIVE_MIN_USD)}.`,
    default: false,
  },
  priceOverrides: {
    type: "string",
    label: "Price overrides (JSON)",
    description:
      "Rates in dollars per million tokens for models the built-in list does not price, such as router aliases or contract rates: {\"model-id\": {\"input\": 3, \"output\": 15, \"cacheRead\": 0.3, \"cacheWrite\": 3.75}}. Cache reads and writes default to 0. An override replaces that model's built-in row, including any long-context tier. Applies to Claude Code, Codex, and Antigravity threads (they take precedence over models.dev), whose tokens Burn prices; pi and OpenCode threads use the cost their harness recorded.",
    default: "",
    experimental_multiline: true,
    experimental_schema: z
      .string()
      .max(20_000, "Keep the overrides under 20,000 characters.")
      .refine((text) => parsePriceOverrides(text) !== null, "Enter a JSON object of model ids to input and output rates, or leave it empty."),
  },
  discount: {
    type: "number",
    label: "Discount (%)",
    description:
      "Percent off list price for every cost Burn shows, budgets included. 16 means you pay 84% of list price. 0 means list price; a negative number, such as -10, adds 10%.",
    default: 0,
    experimental_schema: discountSetting,
  },
  inputDiscount: {
    type: "number",
    label: "Input discount (%)",
    description: "Replaces the discount above for uncached input tokens. Empty means the discount above.",
    experimental_schema: discountSetting,
  },
  outputDiscount: {
    type: "number",
    label: "Output discount (%)",
    description: "Replaces the discount above for output tokens, reasoning included. Empty means the discount above.",
    experimental_schema: discountSetting,
  },
  cacheReadDiscount: {
    type: "number",
    label: "Cache read discount (%)",
    description: "Replaces the discount above for cache reads. Empty means the discount above.",
    experimental_schema: discountSetting,
  },
  cacheWriteDiscount: {
    type: "number",
    label: "Cache write discount (%)",
    description: "Replaces the discount above for cache writes. Empty means the discount above.",
    experimental_schema: discountSetting,
  },
} satisfies PluginSettingDescriptors;

const ownBudgetSchema = z.object({ budget: z.number().finite().positive().nullable(), includeChildren: z.boolean().optional() });
const stoppedSchema = z.object({ at: z.number() });

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const readPriceOverrides = (text: string | undefined): PriceOverrides => parsePriceOverrides(text ?? "") ?? {};

/** Runs `fn` over `items`, `limit` at a time: a page over every thread must not fire every storage read at once. */
async function eachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const sameSetting = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/**
 * The settings to put back after bb forgot them. bb deletes a plugin's settings
 * when the plugin is removed, so Burn keeps its own copy in its storage, which
 * survives. A value the copy holds while bb reports the setting's default was
 * lost that way and goes back; a value bb holds of its own — what the user set
 * while the plugin was off — is left alone.
 */
export function settingsToRestore(copy: Record<string, unknown>, effective: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, was] of Object.entries(copy)) {
    // A setting Burn no longer declares, or one nobody ever set, has nothing to put back.
    if (!(key in SETTINGS)) continue;
    if (typeof was !== "string" && typeof was !== "number" && typeof was !== "boolean") continue;
    const fallback = (SETTINGS as Record<string, { default?: unknown }>)[key]?.default ?? null;
    if (!sameSetting(was, fallback) && sameSetting(effective[key], fallback)) out[key] = was;
  }
  return out;
}

/** Keeps `map` to the `max` most recently set keys. */
function remember<V>(map: Map<string, V>, key: string, value: V, max = MAX_THREADS): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const topModel = (report: UsageReport): string | null => report.byModel[0]?.key ?? null;

/**
 * A thread's merged report. `source` is "pi" while its Burn pi extension is
 * reporting, else where Burn read it: "log" or "events"; `at` is when either last changed.
 */
interface Resolved {
  report: UsageReport;
  source: "pi" | "log" | "events";
  at: number;
  recorded: boolean;
}

// A thread born after the plugin loaded has nothing earlier to be quiet about.
const EMPTY = buildReport([], null);

/** A report a POST just stored, used in place of the latest when looking at that POST. */
type Pinned = { threadId: string; stored: Stored };
type ParentBudgetNotice = { budget: number; budgetThreadId: string } & (
  | { kind: "warning"; percent: number }
  | { kind: "reached" | "stopped" }
);
type BudgetRecord = { budget: OwnBudget; includeChildren: boolean };

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define(SETTINGS);
  // bb deletes a plugin's settings when the plugin is removed, so Burn keeps its own copy in its storage, which survives.
  const keepSettings = async (values: Record<string, unknown>): Promise<void> => {
    try {
      await bb.storage.kv.set(SETTINGS_COPY_KEY, values);
    } catch (err) {
      bb.log.warn(`keeping a copy of Burn's settings failed: ${message(err)}`);
    }
  };
  settings.onChange((next) => void keepSettings(next));
  const kept = await bb.storage.kv.get<Record<string, unknown>>(SETTINGS_COPY_KEY);
  if (kept !== undefined) {
    const lost = settingsToRestore(kept, await settings.get());
    const keys = Object.keys(lost);
    if (keys.length > 0) {
      try {
        await settings.experimental_set(lost as Parameters<typeof settings.experimental_set>[0]);
        bb.log.info(`put back ${keys.join(", ")}, which bb forgot when the plugin was removed`);
      } catch (err) {
        bb.log.warn(`putting back the settings bb forgot with the plugin failed: ${message(err)}`);
      }
    }
  }
  await keepSettings(await settings.get());
  // Every thread's row, shared by the report source, the sidebar flags and the Burn page, so none of them asks bb per thread.
  const directory = createThreadDirectory(bb);
  // null: the thread has no stored report, so it is not read from KV again.
  const reports = new Map<string, Stored | null>();
  const budgets = new Map<string, BudgetRecord>();
  const observedFamilies = new Map<string, UsageReport>();
  const titles = new Map<string, { title: string | null; at: number }>();
  const observed = new Map<string, UsageReport>();
  const stops = new Map<string, number | null>();
  // Assigned once the read handlers exist: a figure that changed must not be answered from a pass that started before it.
  let readsChanged: (threadIds?: readonly string[]) => void = () => undefined;
  let observing: Promise<void> = Promise.resolve();
  let notifying: Promise<void> = Promise.resolve();
  let familyGeneration = 0;
  type DelegationQuote = { ids: Set<string>; stale: boolean };
  const delegationQuotes = new Set<DelegationQuote>();
  let missingTokenWarned = false;
  let disposed = false;
  let dailyTimer: ReturnType<typeof setTimeout> | undefined;
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  let dailyAt = Number.NEGATIVE_INFINITY;
  bb.onDispose(() => {
    disposed = true;
    clearTimeout(dailyTimer);
    clearTimeout(warmTimer);
  });
  const usageSecret = await ensureUsageSecret(bb);
  let priceOverrides: PriceOverrides = readPriceOverrides((await settings.get()).priceOverrides);
  const source = createReportSource(bb, {
    onChange: changed,
    threads: directory,
    overrides: () => priceOverrides,
    sessionFileOf: async (threadId) => (await load(threadId))?.sessionFile ?? null,
  });
  bb.onDispose(() => source.dispose());
  settings.onChange((next) => {
    const overrides = readPriceOverrides(next.priceOverrides);
    if (JSON.stringify(overrides) === JSON.stringify(priceOverrides)) return;
    priceOverrides = overrides;
    source.reprice();
    readsChanged();
  });
  const loadedAt = Date.now();

  async function load(threadId: string): Promise<Stored | null> {
    if (reports.has(threadId)) return reports.get(threadId) ?? null;
    const raw = await bb.storage.kv.get<unknown>(reportKey(threadId));
    if (raw === undefined) {
      remember(reports, threadId, null);
      return null;
    }
    const parsed = storedSchema.safeParse(raw);
    if (!parsed.success) {
      await bb.storage.kv.delete(reportKey(threadId));
      remember(reports, threadId, null);
      return null;
    }
    remember(reports, threadId, parsed.data);
    return parsed.data;
  }

  async function stoppedOf(threadId: string): Promise<number | null> {
    if (stops.has(threadId)) return stops.get(threadId) ?? null;
    const raw = await bb.storage.kv.get<unknown>(stoppedKey(threadId));
    const parsed = stoppedSchema.safeParse(raw);
    if (raw !== undefined && !parsed.success) await bb.storage.kv.delete(stoppedKey(threadId));
    const at = parsed.success ? parsed.data.at : null;
    remember(stops, threadId, at);
    return at;
  }

  /**
   * Each thread's report. Every figure comes from what Burn read itself: a pi
   * thread's session logs on the machine that runs it, or the usage bb records
   * for other harnesses; else from the report its pi sent. That report adds only
   * what a log cannot know: pi's own budget, when pi stopped a run, and the
   * context window. Whether it is working comes from bb.
   */
  async function resolveMany(threadIds: readonly string[], pinned?: Pinned, prices: "settings" | "list" = "settings", waitForReports = false): Promise<Map<string, Resolved>> {
    const ids = [...new Set(threadIds)];
    const [logs, values] = await Promise.all([source.reportsOf(ids, waitForReports ? {} : { deadlineMs: HOST_WAIT_MS }), settings.get()]);
    const discounts = prices === "list" ? NO_DISCOUNTS : discountsOf(values);
    const out = new Map<string, Resolved>();
    await eachLimit(ids, 32, async (threadId) => {
        const [stored, stopped, running] = await Promise.all([
          pinned?.threadId === threadId ? pinned.stored : load(threadId),
          stoppedOf(threadId),
          source.running(threadId),
        ]);
        const log = logs.get(threadId);
        const base = log?.report ?? stored?.report;
        if (!base) return;
        const pi = stored?.report ?? null;
        const piStopped = pi?.stoppedAt ?? null;
        const report = applyDiscounts(
          {
            ...base,
            budget: pi?.budget ?? null,
            stoppedAt: piStopped === null || stopped === null ? (piStopped ?? stopped) : Math.max(piStopped, stopped),
            context: pi?.context ?? base.context,
            running,
          },
          discounts,
        );
        const fromPi = stored !== null && Date.now() - stored.at < PI_FRESH_MS;
        out.set(threadId, { report, source: fromPi ? "pi" : (log?.source ?? "log"), at: Math.max(log?.at ?? 0, stored?.at ?? 0), recorded: log !== undefined && !log.stale });
    });
    return out;
  }

  async function resolve(threadId: string): Promise<Resolved | null> {
    return (await resolveMany([threadId])).get(threadId) ?? null;
  }

  const reportsIn = (resolved: Map<string, Resolved>, ids: readonly string[]): { id: string; report: UsageReport }[] =>
    ids.flatMap((id) => {
      const got = resolved.get(id);
      return got ? [{ id, report: got.report }] : [];
    });

  /**
   * The listed threads `keep` picks, and every thread that reported but bb did
   * not list (one created since the last listing); every thread that reported
   * when bb cannot list them.
   */
  async function threadsWhere(keep: (thread: ThreadRow) => boolean, listed?: readonly string[]): Promise<string[]> {
    const reported = listed ?? (await reportedIds());
    let rows: ThreadRow[];
    try {
      rows = await directory.all();
    } catch (err) {
      bb.log.warn(`listing threads failed, so only reporting threads count: ${message(err)}`);
      return [...reported];
    }
    const known = new Set(rows.map((t) => t.id));
    return [...rows.filter(keep).map((t) => t.id), ...reported.filter((id) => !known.has(id))];
  }

  /** The threads with a report their pi sent, from the KV keys alone. */
  async function reportedIds(): Promise<string[]> {
    return (await bb.storage.kv.list(REPORT_PREFIX)).map((key) => key.slice(REPORT_PREFIX.length));
  }

  const removed = createRemovedSpend(bb);

  /** Reports of every thread that may have spent since `since`: active since then, or running now, or since removed. */
  async function threadReports(since: number, prices: "settings" | "list" = "settings"): Promise<{ entries: SpendEntry[]; reading: number }> {
    const ids = await threadsWhere((t) => t.updatedAt >= since || RUNNING.has(t.status));
    const resolved = await resolveMany(ids, undefined, prices);
    const entries: SpendEntry[] = reportsIn(resolved, ids).map(({ id, report }) => ({ threadId: id, report }));
    const discounts = prices === "list" ? NO_DISCOUNTS : discountsOf(await settings.get());
    const live = new Set((await directory.all().catch(() => [])).map((t) => t.id));
    for (const [threadId, { report, ...thread }] of await removed.all()) {
      // A thread restored from cold storage answers for itself again. Until Burn can read it, its kept
      // figures stand in, under its own title.
      if (resolved.has(threadId) || report.updatedAt < since) continue;
      entries.push({ threadId, report: applyDiscounts(report, discounts), ...(live.has(threadId) ? {} : { removed: thread }) });
    }
    return { entries, reading: source.reading(ids) };
  }

  async function ownBudget(threadId: string): Promise<BudgetRecord> {
    const cached = budgets.get(threadId);
    if (cached) return cached;
    const raw = await bb.storage.kv.get<unknown>(budgetKey(threadId));
    const newer = budgets.get(threadId);
    if (newer) return newer;
    let own: OwnBudget;
    let includeChildren = false;
    if (raw !== undefined) {
      const parsed = ownBudgetSchema.safeParse(raw);
      if (parsed.success) {
        own = parsed.data.budget;
        includeChildren = own !== null && parsed.data.includeChildren === true;
      } else await bb.storage.kv.delete(budgetKey(threadId));
    }
    const record = { budget: own, includeChildren };
    remember(budgets, threadId, record);
    return record;
  }

  type Values = Awaited<ReturnType<typeof settings.get>>;

  async function budgetOf(threadId: string, report: UsageReport | null, values?: Values) {
    const { threadBudget } = values ?? (await settings.get());
    const own = await ownBudget(threadId);
    return effectiveBudget(own.budget, threadBudget, report?.budget ?? null, own.includeChildren);
  }

  async function policyOf(threadId: string) {
    const own = await ownBudget(threadId);
    return policyFor(own.budget, await settings.get(), own.includeChildren);
  }

  /** The thread's title, cached briefly; null when bb cannot say (the failure is logged once per TTL). */
  async function titleOf(threadId: string): Promise<string | null> {
    const cached = titles.get(threadId);
    if (cached && Date.now() - cached.at < TITLE_TTL_MS) return cached.title;
    let title: string | null = null;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      title = thread.title ?? thread.titleFallback ?? null;
    } catch (err) {
      bb.log.warn(`looking up the title of ${threadId} failed: ${message(err)}`);
    }
    remember(titles, threadId, { title, at: Date.now() });
    return title;
  }

  async function listedDescendants(threadIds: readonly string[], signal?: AbortSignal): Promise<Map<string, string[]>> {
    // Archived and hidden children still cost money, and thread-spend counts them too.
    const descendants = new Map<string, string[]>();
    for (let start = 0; start < threadIds.length; start += 200) {
      const { threads } = await bb.sdk.threads.experimental_listDescendants({ threadIds: threadIds.slice(start, start + 200), includeArchived: true, includeHidden: true, ...(signal ? { signal } : {}) });
      for (const thread of threads) descendants.set(thread.threadId, thread.descendantIds);
    }
    return descendants;
  }

  async function descendantsOf(threadIds: readonly string[], strict = false): Promise<Map<string, string[]>> {
    try {
      const [rows, descendants] = await Promise.all([directory.all(), listedDescendants(threadIds)]);
      for (const [id, children] of descendants) descendants.set(id, withOwnedThreads(id, children, rows));
      return descendants;
    } catch (err) {
      bb.log.warn(`listing the child threads of ${threadIds.length} thread(s) failed: ${message(err)}`);
      if (strict) throw err;
      return new Map();
    }
  }

  async function familyOf(report: UsageReport | null, reported: { id: string; report: UsageReport }[], childCount: number): Promise<Family> {
    const total = reported.reduce((sum, c) => sum + c.report.cost.total, report?.cost.total ?? 0);
    const calls = reported.reduce((sum, c) => sum + c.report.calls, report?.calls ?? 0);
    const estimated = (report?.estimated ?? false) || reported.some((c) => c.report.estimated);
    const costliest = reported.sort((a, b) => b.report.cost.total - a.report.cost.total).slice(0, CHILD_DETAIL_LIMIT);
    const children = await Promise.all(
      costliest.map(async ({ id, report: r }) => ({
        threadId: id,
        title: (await titleOf(id)) ?? UNTITLED,
        cost: r.cost.total,
        ...(r.agents ? {agents: r.agents} : {}),
        calls: r.calls,
        running: r.running,
        model: topModel(r),
        estimated: r.estimated,
      })),
    );
    const all = [report, ...reported.map(r => r.report)];
    const rows = all.flatMap(r => r?.agents?.rows ?? []);
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const row of rows) for (const key of Object.keys(cost) as (keyof typeof cost)[]) cost[key] += row.cost[key];
    // Family consumers need only a total; individual rows stay with each displayed thread.
    const agentRows = rows.length ? [{ id: "family-total", calls: rows.reduce((n, r) => n + r.calls, 0), cost, estimated: rows.some(r => r.estimated) }] : [];
    const agents = { coverage: all.every(r => r?.agents?.coverage === "available") ? "available" as const : "partial" as const, rows: agentRows, count: rows.length };
    return { total, calls, estimated, childCount, reportedChildCount: reported.length, children, agents };
  }

  async function costRow(threadId: string, report: UsageReport | null, children: { id: string; report: UsageReport }[], values: Values): Promise<CostRow> {
    const budget = await budgetOf(threadId, report, values);
    const cost = report?.cost.total ?? 0;
    return {
      threadId,
      cost: report ? cost : null,
      label: report ? usageLabel(report) : null,
      familyCost: children.length > 0 ? children.reduce((sum, c) => sum + c.report.cost.total, cost) : null,
      budget,
      state: budgetState(budget?.includeChildren ? children.reduce((sum, c) => sum + c.report.cost.total, cost) : cost, budget?.amount),
      estimated: (report?.estimated ?? false) || children.some((c) => c.report.estimated),
    };
  }

  const spendDeps: SpendDeps = {
    bb,
    budgetOf: async (threadId, report) => (await budgetOf(threadId, report))?.amount ?? null,
    budgetCosts: async (entries) => {
      const shared = (await Promise.all(entries.map(async ({ threadId, report }) => (await budgetOf(threadId, report))?.includeChildren ? threadId : null))).filter(id => id !== null);
      const costs = new Map<string, number>();
      if (shared.length === 0) return costs;
      const descendants = await descendantsOf(shared, true);
      const resolved = await resolveMany([...shared, ...[...descendants.values()].flat()]);
      for (const id of shared) costs.set(id, budgetReport(resolved, [id, ...(descendants.get(id) ?? [])]).cost.total);
      return costs;
    },
    dailyBudget: async () => positiveOrNull((await settings.get()).dailyBudget),
    reports: threadReports,
    descendantsOf: ids => descendantsOf(ids, true),
    rowsOf: async (ids) => {
      const out = new Map<string, { title: string; projectId: string; providerId: string }>();
      await Promise.all(
        ids.map(async (id) => {
          const row = await directory.one(id);
          if (row) out.set(id, { title: row.title || row.titleFallback || UNTITLED, projectId: row.projectId, providerId: row.providerId });
        }),
      );
      return out;
    },
  };

  /** Publishes the toasts a change in a thread's figures earns. */
  async function announce(threadId: string, prev: UsageReport, next: UsageReport, values: Values, budget: number | null, family = false): Promise<void> {
    const events = alertEvents(prev, next, { budget, budgetAlerts: values.budgetAlerts, notifyExpensiveTurn: !family && values.notifyExpensiveTurn });
    if (events.length === 0) return;
    const title = (await titleOf(threadId)) ?? UNTITLED;
    for (const event of events) bb.realtime.publish(ALERT_CHANNEL, alertFor(event, threadId, title, Date.now(), family));
  }

  function recordBudgetCrossing(threadId: string, budget: number, percent: number, prev: UsageReport, next: UsageReport, notices: Map<string, ParentBudgetNotice>): void {
    if (notices.get(threadId)?.kind === "stopped") return;
    const before = prev.cost.total;
    const after = next.cost.total;
    // Decimal rounding can put the computed threshold just above the spend at that exact percentage.
    const warning = budget * (percent / 100 - Number.EPSILON);
    if (before < budget && after >= budget) {
      notices.set(threadId, { kind: "reached", budget, budgetThreadId: threadId });
    } else if (before < warning && after >= warning) {
      notices.set(threadId, { kind: "warning", percent, budget, budgetThreadId: threadId });
    }
  }

  async function stopThread(threadId: string, budget: number, budgetThreadId: string, notices: Map<string, ParentBudgetNotice>): Promise<void> {
    if (notices.get(threadId)?.kind === "stopped") return;
    try {
      await bb.sdk.threads.stop({ threadId });
    } catch (err) {
      bb.log.warn(`stopping ${threadId} at its budget failed: ${message(err)}`);
      return;
    }
    notices.set(threadId, { kind: "stopped", budget, budgetThreadId });
    const at = Date.now();
    remember(stops, threadId, at);
    const held = observed.get(threadId);
    if (held) remember(observed, threadId, { ...held, stoppedAt: at });
    try {
      await bb.storage.kv.set(stoppedKey(threadId), { at });
    } catch (err) {
      bb.log.warn(`saving the stop of ${threadId} failed: ${message(err)}`);
    }
    const title = (await titleOf(threadId)) ?? UNTITLED;
    readsChanged([threadId]);
    bb.realtime.publish(ALERT_CHANNEL, alertFor({ kind: "stopped", stoppedAt: at, budget }, threadId, title, at));
  }

  async function notifyParent(threadId: string, notice: ParentBudgetNotice, notices: ReadonlyMap<string, ParentBudgetNotice>): Promise<void> {
    const { kind, budget, budgetThreadId } = notice;
    if (disposed) return;
    try {
      const child = await bb.sdk.threads.get({ threadId });
      // Older BB versions don't expose the child's notification preference.
      if (child.deletedAt !== null || ("parentNotifications" in child && child.parentNotifications === "off")) return;
      const parentId = child.parentThreadId ?? child.lifecycleOwnerThreadId;
      // Sending a notice can start a turn, which would undo the parent's stop.
      if (!parentId || notices.get(parentId)?.kind === "stopped") return;
      const parent = await bb.sdk.threads.get({ threadId: parentId });
      if (disposed || parent.deletedAt !== null || parent.archivedAt !== null || parent.status === "stopping") return;
      const amount = formatBudget(budget);
      const cap = budgetThreadId === threadId ? `its ${amount} budget` : `the ${amount} shared budget on ${budgetThreadId}`;
      const text = kind === "stopped"
        ? `[Burn] Stopped child thread ${threadId} because ${cap} was reached.`
        : `[Burn] Child thread ${threadId} reached ${notice.kind === "warning" ? `${notice.percent}% of ` : ""}${cap}.`;
      await bb.sdk.threads.send({
        threadId: parentId,
        mode: "steer-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
    } catch (err) {
      if (!disposed) bb.log.warn(`notifying the parent of ${threadId}'s budget ${kind} failed: ${message(err)}`);
    }
  }

  async function look(threadIds: readonly string[], pinned?: Pinned): Promise<void> {
    // observed keeps list prices, so both figures get the same discounts and a changed setting is never spend.
    const [affected, values] = await Promise.all([ancestorsOf(threadIds), settings.get()]);
    const shared = (await Promise.all(affected.map(async id => (await budgetOf(id, null, values))?.includeChildren ? id : null))).filter(id => id !== null);
    const descendants = shared.length ? await descendantsOf(shared, true) : new Map<string, string[]>();
    const resolved = await resolveMany([...threadIds, ...shared, ...[...descendants.values()].flat()], pinned, "list", shared.length > 0);
    const discounts = discountsOf(values);
    const notices = new Map<string, ParentBudgetNotice>();
    for (const threadId of threadIds) {
      const atList = resolved.get(threadId)?.report;
      if (!atList) continue;
      const seen = observed.get(threadId) ?? (atList.startedAt >= loadedAt ? EMPTY : null);
      const next = applyDiscounts(atList, discounts);
      const prev = seen === null ? null : applyDiscounts(seen, discounts);
      // A lower figure, at list price or discounted, is a source catching up, not spend; keeping the higher one crosses no threshold twice.
      if (seen !== null && prev !== null && (atList.cost.total < seen.cost.total || next.cost.total < prev.cost.total)) continue;
      remember(observed, threadId, atList);
      if (prev === null) continue;
      const cap = await budgetOf(threadId, next, values);
      // A legacy Pi-only cap is display data, not a budget set in BB.
      if (cap && cap.source !== "pi" && !cap.includeChildren) {
        recordBudgetCrossing(threadId, cap.amount, values.parentBudgetWarningPercent, prev, next, notices);
        // A harness that reports a turn as it ends has nothing left to stop.
        if (next.running && shouldStop({ ...values, budget: cap.amount }, prev.cost.total, next.cost.total) && (await source.harnessOf(threadId))?.perCall) {
          await stopThread(threadId, cap.amount, threadId, notices);
        }
      }
      await announce(threadId, prev, next, values, cap?.includeChildren ? null : cap?.amount ?? null);
    }
    for (const threadId of shared) {
      const ids = [threadId, ...(descendants.get(threadId) ?? [])];
      const atList = budgetReport(resolved, ids);
      const seen = observedFamilies.get(threadId) ?? (atList.startedAt >= loadedAt ? EMPTY : null);
      const next = applyDiscounts(atList, discounts);
      const prev = seen === null ? null : applyDiscounts(seen, discounts);
      if (seen !== null && prev !== null && (atList.cost.total < seen.cost.total || next.cost.total < prev.cost.total)) continue;
      remember(observedFamilies, threadId, atList);
      if (prev === null) continue;
      const budget = (await budgetOf(threadId, null, values))?.amount ?? null;
      if (budget !== null) {
        recordBudgetCrossing(threadId, budget, values.parentBudgetWarningPercent, prev, next, notices);
        if (shouldStop({ ...values, budget }, prev.cost.total, next.cost.total)) {
          for (const id of ids) {
            if (await source.running(id) && (await source.harnessOf(id))?.perCall) await stopThread(id, budget, threadId, notices);
          }
        }
      }
      await announce(threadId, prev, next, values, budget, true);
    }
    checkDailySoon();
    if (!disposed && notices.size > 0) {
      // Deliver in observation order without making stop enforcement wait for a send.
      notifying = notifying.then(() => eachLimit([...notices], 32, ([id, notice]) => notifyParent(id, notice, notices)));
    }
  }

  function budgetReport(resolved: Map<string, Resolved>, ids: readonly string[]): UsageReport {
    const reports = reportsIn(resolved, ids).map(r => r.report);
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const report of reports) for (const key of Object.keys(cost) as (keyof typeof cost)[]) cost[key] += report.cost[key];
    return { ...EMPTY, cost, startedAt: Math.min(...reports.map(r => r.startedAt)), estimated: reports.some(r => r.estimated) };
  }

  async function ancestorsOf(threadIds: readonly string[]): Promise<string[]> {
    const about = new Set(threadIds);
    const rows = await directory.all();
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of rows) if (about.has(row.id)) {
        for (const parent of [row.parentThreadId, row.lifecycleOwnerThreadId]) if (parent && !about.has(parent)) {
          about.add(parent);
          grew = true;
        }
      }
    }
    return [...about];
  }

  /** Checks the daily budget now, or DAILY_CHECK_MS after the last check, so a burst of changes checks it once. */
  function checkDailySoon(): void {
    if (disposed || dailyTimer !== undefined) return;
    dailyTimer = setTimeout(
      () => {
        dailyTimer = undefined;
        dailyAt = Date.now();
        checkDailyBudget(spendDeps).then(
          (daily) => {
            if (daily !== null && !disposed) bb.realtime.publish(ALERT_CHANNEL, daily);
          },
          (err: unknown) => {
            if (!disposed) bb.log.warn(`checking the daily budget failed: ${message(err)}`);
          },
        );
      },
      Math.max(0, dailyAt + DAILY_CHECK_MS - Date.now()),
    );
  }

  /**
   * Looks at threads whose figures may have changed, one look at a time and in
   * order: compares each merged report with the last one seen, then applies the
   * stop and publishes the alerts it earns. The first look at a thread from
   * before the plugin loaded only sets the baseline, so reopening a thread
   * already over its budget stays quiet; a newer thread starts from nothing.
   */
  function observe(threadIds: readonly string[], pinned?: Pinned): Promise<void> {
    return withBudgetOrder(async () => { if (!disposed) await look(threadIds, pinned); });
  }

  function withBudgetOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = observing.then(work);
    observing = run.then(() => undefined, () => undefined);
    return run;
  }

  settings.onChange((next, prev) => {
    if (disposed || sameDiscounts(discountsOf(next), discountsOf(prev))) return;
    readsChanged();
    bb.realtime.publish("usage", {});
    // Repriced spend is not new spend: a day it already puts over the daily budget is marked as alerted, silently.
    checkDailyBudget(spendDeps).catch((err: unknown) => bb.log.warn(`checking the daily budget after a discount change failed: ${message(err)}`));
  });

  /** The source's news: a host saw these threads' logs change, or bb says they started or stopped working. */
  function changed(threadIds: string[], pinned?: Pinned): void {
    for (const quote of delegationQuotes) if (threadIds.some(id => quote.ids.has(id))) quote.stale = true;
    observe(threadIds, pinned)
      .catch((err: unknown) => {
        if (!disposed) bb.log.warn(`looking at the new figures of ${threadIds.length} thread(s) failed: ${message(err)}`);
      })
      .finally(async () => {
        if (disposed) return;
        const about = new Set(threadIds);
        try {
          const rows = await directory.all();
          let grew = true;
          while (grew) {
            grew = false;
            for (const row of rows) if (about.has(row.id)) {
              for (const parent of [row.parentThreadId, row.lifecycleOwnerThreadId]) if (parent && !about.has(parent)) {
                about.add(parent); grew = true;
              }
            }
          }
        } catch { readsChanged(); bb.realtime.publish("usage", {}); }
        if (!disposed) {
          readsChanged([...about]);
          for (const threadId of about) if (threadId !== pinned?.threadId) bb.realtime.publish("usage", { threadId });
        }
      });
  }

  const usageRead = coalesce(
    ({ threadId, listPrice }: { threadId: string; listPrice: boolean }) => `${threadId}:${listPrice}`,
    async ({ threadId, listPrice }) => {
      const descendants = (await descendantsOf([threadId])).get(threadId) ?? [];
      const resolved = await resolveMany([threadId, ...descendants], undefined, listPrice ? "list" : "settings");
      const own = resolved.get(threadId) ?? null;
      const report = own?.report ?? null;
      const [budget, policy, title, family] = await Promise.all([
        budgetOf(threadId, report),
        policyOf(threadId),
        titleOf(threadId),
        familyOf(report, reportsIn(resolved, descendants), descendants.length),
      ]);
      if (report) {
        family.lastTurnCost = spawnedTurnCost(threadId, report.turns.at(-1)?.at, report.lastTurnCost,
          reportsIn(resolved, descendants), await directory.all().catch(() => []));
      }
      return { report, source: own?.source ?? null, reportedAt: own?.at ?? null, title, budget, policy, family, missingLog: report === null ? source.missingLog(threadId) : null };
    },
  );
  // The cost rows already worked out. A change about a thread drops its row (changed() also names its parents, whose family total moves);
  // anything wider (settings, the thread list) drops them all. A row computed while a change about it arrived is not kept.
  // `sources` is the report source's version of each thread the row was built from, which moves when the source drops what it read.
  const rows = new Map<string, { row: CostRow; at: number; sources: [string, number][] }>();
  const sourcesCurrent = (held: { sources: [string, number][] }): boolean => held.sources.every(([id, v]) => source.version(id) === v);
  const rowVersions = new Map<string, number>();
  let rowsEpoch = 0;
  function dropRows(threadIds?: readonly string[]): void {
    if (threadIds === undefined) {
      rows.clear();
      rowsEpoch++;
      return;
    }
    for (const id of threadIds) {
      rows.delete(id);
      remember(rowVersions, id, (rowVersions.get(id) ?? 0) + 1);
    }
  }
  const costsRead = coalesce(
    ({ threadIds }: { threadIds: string[] }) => JSON.stringify(threadIds),
    async ({ threadIds }) => {
      const now = Date.now();
      // Rows held now are answered from this copy: a change while the rest are worked out drops them from `rows`.
      const kept = new Map<string, CostRow>();
      const missing = [...new Set(threadIds.filter((id) => {
        const held = rows.get(id);
        const stale = held === undefined || now - held.at >= ROW_TTL_MS || !sourcesCurrent(held);
        if (!stale) kept.set(id, held.row);
        return stale;
      }))];
      const fresh = new Map<string, CostRow>();
      if (missing.length > 0) {
        const epoch = rowsEpoch;
        const versions = new Map(missing.map((id) => [id, rowVersions.get(id) ?? 0]));
        // A failed child listing answers without children this once, but its rows are not kept, so the next call lists again.
        let listed = true;
        const [descendants, values] = await Promise.all([
          descendantsOf(missing, true).catch(() => {
            listed = false;
            return new Map<string, string[]>();
          }),
          settings.get(),
        ]);
        const sourceVersions = new Map(missing.map((id) => [id, [id, ...(descendants.get(id) ?? [])].map((t): [string, number] => [t, source.version(t)])]));
        const resolved = await resolveMany([...missing, ...[...descendants.values()].flat()]);
        await Promise.all(
          missing.map(async (id) => {
            const row = await costRow(id, resolved.get(id)?.report ?? null, reportsIn(resolved, descendants.get(id) ?? []), values);
            fresh.set(id, row);
            if (listed && epoch === rowsEpoch && (rowVersions.get(id) ?? 0) === versions.get(id)) remember(rows, id, { row, at: now, sources: sourceVersions.get(id) ?? [] });
          }),
        );
      }
      return { threads: threadIds.map((id) => (fresh.get(id) ?? kept.get(id)) as CostRow) };
    },
  );
  const overBudgetRead = coalesce(
    () => "all",
    async () => {
      // The sidebar shows no archived thread, so none is read for its flag.
      const values = await settings.get();
      const reported = await reportedIds();
      let ids = [...new Set(await threadsWhere((t) => t.archivedAt === null, reported))];
      // Without the Thread budget setting, only a thread with its own budget or one its pi reported can be over:
      // the rest are not read at all, so a sidebar refresh no longer resolves every thread's figures.
      if (positiveOrNull(values.threadBudget) === null) {
        const own = (await bb.storage.kv.list(BUDGET_PREFIX)).map((key) => key.slice(BUDGET_PREFIX.length));
        const candidates = new Set([...own, ...reported]);
        ids = ids.filter((id) => candidates.has(id));
      }
      const shared = (await Promise.all(ids.map(async id => (await budgetOf(id, null, values))?.includeChildren ? id : null))).filter(id => id !== null);
      const descendants = shared.length ? await descendantsOf(shared, true) : new Map<string, string[]>();
      const resolved = await resolveMany([...ids, ...[...descendants.values()].flat()]);
      const rows = await Promise.all(
        ids.map(async (threadId) => {
          const report = resolved.get(threadId)?.report ?? null;
          const budget = await budgetOf(threadId, report, values);
          const spending = budget?.includeChildren ? budgetReport(resolved, [threadId, ...(descendants.get(threadId) ?? [])]) : report;
          const cost = spending?.cost.total ?? 0;
          return budget !== null && budgetState(cost, budget.amount) === "over"
            ? { threadId, cost, budget: budget.amount, estimated: spending?.estimated ?? false }
            : null;
        }),
      );
      return { threads: rows.filter((r) => r !== null) };
    },
  );
  // A row carries the thread's budget and state, which the Thread budget setting (and others) decide: any settings change drops them all.
  settings.onChange((next, prev) => {
    if (disposed || JSON.stringify(next) === JSON.stringify(prev)) return;
    dropRows();
    costsRead.invalidate();
  });
  const spendHandlers = createSpendHandlers(spendDeps);
  const spendRead = coalesce((input) => JSON.stringify(input), spendHandlers.spend);
  readsChanged = (threadIds) => {
    if (threadIds === undefined) {
      dropRows();
      usageRead.invalidate();
      costsRead.invalidate();
      overBudgetRead.invalidate();
      spendRead.invalidate();
      return;
    }
    if (threadIds.length === 0) return;
    dropRows(threadIds);
    usageRead.invalidate((key) => threadIds.some((id) => key.startsWith(`${id}:`)));
    // A cost row includes the thread's family, so a change in any family member can move it.
    costsRead.invalidate();
    overBudgetRead.invalidate();
    spendRead.invalidate();
  };

  // Both writers install the baseline with the cap, without reading reports in the queue.
  async function writeBudget(threadId: string, budget: number | null | "default", baseline: UsageReport | null) {
    const shared = baseline !== null;
    if (budget === "default") await bb.storage.kv.delete(budgetKey(threadId));
    else await bb.storage.kv.set(budgetKey(threadId), { budget, ...(shared ? { includeChildren: true } : {}) });
    if (baseline) remember(observedFamilies, threadId, baseline);
    else observedFamilies.delete(threadId);
    remember(budgets, threadId, { budget: budget === "default" ? undefined : budget, includeChildren: shared });
    readsChanged([threadId]);
    bb.realtime.publish("usage", { threadId });
  }

  bb.rpc.register(rpcContract, {
    // A burst of usage signals for one thread (or its children) must not start a family read per signal.
    usage: usageRead,
    setBudget: async ({ threadId, budget, includeChildren }) => {
      const shared = typeof budget === "number" && (includeChildren ?? (await ownBudget(threadId)).includeChildren);
      let baseline: UsageReport | null = null;
      if (shared) {
        const children = (await descendantsOf([threadId], true)).get(threadId) ?? [];
        const ids = [threadId, ...children];
        baseline = budgetReport(await resolveMany(ids, undefined, "list", true), ids);
      }
      return withBudgetOrder(async () => {
        if (typeof budget === "number" && includeChildren === undefined && shared !== (await ownBudget(threadId)).includeChildren) {
          throw new Error(STALE_BUDGET);
        }
        await writeBudget(threadId, budget, baseline);
        const report = (await load(threadId))?.report ?? null;
        return { budget: await budgetOf(threadId, report), policy: await policyOf(threadId) };
      });
    },
    costs: costsRead,
    overBudget: overBudgetRead,
    ...spendHandlers,
    spend: spendRead,
  });

  async function liveThread(threadId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.id !== threadId || thread.deletedAt !== null) throw new Error(TARGET_UNAVAILABLE);
    return thread;
  }

  async function liveFamilies(ids: readonly string[], signal: AbortSignal, previous?: Map<string, string[]>) {
    if (!ids.length) return new Map<string, string[]>();
    const listed = await listedDescendants(ids, signal);
    if (ids.some(id => !listed.has(id))) throw new Error(TARGET_UNAVAILABLE);
    if (!previous) {
      const rows = await directory.allLive(signal);
      for (const [id, children] of listed) listed.set(id, withOwnedThreads(id, children, rows));
      return listed;
    }
    // The SDK gives current parentage. Refresh only the candidates reached by lifecycle ownership.
    const candidates = new Set<string>();
    for (const [id, children] of listed) {
      const ordinary = new Set(children);
      for (const child of previous.get(id)!) if (!ordinary.has(child)) candidates.add(child);
    }
    const rows: Awaited<ReturnType<typeof liveThread>>[] = [];
    await eachLimit([...candidates], 32, async id => { rows.push(await liveThread(id, signal)); });
    for (const [id, children] of listed) listed.set(id, withOwnedThreads(id, children, rows));
    return listed;
  }

  async function authorizeTarget(caller: string, target: string, family: Map<string, string[]>, signal: AbortSignal) {
    if (caller !== target && !family.get(caller)?.includes(target)) throw new Error(TARGET_UNAVAILABLE);
    await Promise.all((caller === target ? [caller] : [caller, target]).map(id => liveThread(id, signal)));
  }

  function knownSpend(value: Resolved | undefined) {
    return {
      knownUsd: value?.report.cost.total ?? null,
      coverage: value === undefined ? "missing" : !value.recorded || value.report.coverage === "partial" ? "partial" : "available",
      estimated: value?.report.estimated ?? false,
      possiblyUnpriced: value?.report.possiblyUnpriced ?? null,
    };
  }

  bb.agents.registerTool({
    name: "burn_budget_status",
    description: "Read Burn's lifetime budget and known USD spend for your thread or a descendant. Lists up to 50 child threads. Spend is best effort, not a billing guarantee.",
    parameters: budgetTargetSchema,
    async execute({ threadId: target }, { threadId: caller, signal }) {
      const threadId = target ?? caller;
      try {
        const roots = [...new Set([caller, threadId])];
        const family = await liveFamilies(roots, signal);
        await authorizeTarget(caller, threadId, family, signal);
        const children = family.get(threadId)!;
        const ids = [threadId, ...children];
        const resolved = await resolveMany(ids);
        const report = resolved.get(threadId)?.report ?? null;
        const [budget, policy] = await Promise.all([budgetOf(threadId, report), policyOf(threadId)]);
        const latest = await liveFamilies(roots, signal, family);
        await authorizeTarget(caller, threadId, latest, signal);
        const current = new Set(latest.get(threadId)!);
        if (children.some(id => !current.has(id))) return toolError(TARGET_UNAVAILABLE);
        signal.throwIfAborted();
        const own = knownSpend(resolved.get(threadId));
        const all = ids.map(id => knownSpend(resolved.get(id)));
        const familyCost = resolved.size ? budgetReport(resolved, ids).cost.total : null;
        const cost = budget?.includeChildren ? familyCost : own.knownUsd;
        return JSON.stringify({
          threadId, own,
          family: {
            knownUsd: familyCost,
            coverage: !resolved.size ? "missing" : all.every(row => row.coverage === "available") ? "available" : "partial",
            estimated: all.some(row => row.estimated),
            possiblyUnpriced: all.some(row => row.possiblyUnpriced === true) ? true : all.every(row => row.possiblyUnpriced === false) ? false : null,
            childCount: children.length,
            reportedChildCount: children.filter(id => resolved.has(id)).length,
            children: children.map(id => ({ threadId: id, ...knownSpend(resolved.get(id)) }))
              .sort((a, b) => (b.knownUsd ?? -1) - (a.knownUsd ?? -1)).slice(0, CHILD_DETAIL_LIMIT),
          },
          budget: budget && { amount: budget.amount, source: budget.source, scope: budgetScope(budget),
            remainingUsd: cost === null ? null : Math.max(0, budget.amount - cost),
            state: cost === null ? "unknown" : budgetState(cost, budget.amount) },
          stopAtBudget: policy.stopAtBudget,
        });
      } catch {
        return toolError(TARGET_UNAVAILABLE);
      }
    },
  });

  async function capSnapshot(threadId: string) {
    const [own, stored, values] = await Promise.all([ownBudget(threadId), load(threadId), settings.get()]);
    return { own, applied: effectiveBudget(own.budget, values.threadBudget, stored?.report.budget ?? null, own.includeChildren), discounts: discountsOf(values) };
  }

  function fitsFamily(resolved: Map<string, Resolved>, ids: string[], targetIds: string[], parentAmount: number, newAmount: number, discounts: ReturnType<typeof discountsOf>): boolean {
    if (source.reading(ids) > 0 || ids.some(id => {
      const value = resolved.get(id);
      return !value?.recorded || value.report.coverage === "partial" || value.report.estimated || value.report.possiblyUnpriced !== false;
    })) return false;
    const priced = new Map(ids.map(id => {
      const value = resolved.get(id)!;
      return [id, { ...value, report: applyDiscounts(value.report, discounts) }];
    }));
    if (targetIds.some(id => !priced.has(id))) return false;
    const headroom = Math.max(0, newAmount - budgetReport(priced, targetIds).cost.total);
    return headroom <= parentAmount - budgetReport(priced, ids).cost.total;
  }

  bb.agents.registerTool({
    name: "burn_set_budget",
    description: "Set the absolute lifetime USD cap for your thread or a descendant, keeping its scope. For increases, ask the human to use the Burn budget editor unless this is a descendant whose new headroom fits your own shared family budget.",
    parameters: budgetTargetSchema.extend({ amountUsd: budgetAmountSchema.describe("New lifetime cap in USD, not a delta.") }),
    async execute({ threadId: target, amountUsd }, { threadId: caller, signal }) {
      const threadId = target ?? caller;
      let quote: DelegationQuote | undefined;
      try {
        const generation = familyGeneration;
        const overrides = priceOverrides;
        const before = await capSnapshot(threadId);
        const shared = before.own.includeChildren;
        const oldAmountUsd = before.applied?.amount;
        const increase = oldAmountUsd !== undefined && amountUsd > oldAmountUsd;
        const parent = increase && caller !== threadId ? await ownBudget(caller) : null;
        const parentAmount = parent?.includeChildren && typeof parent.budget === "number" ? parent.budget : null;
        const willReadShared = shared && (!increase || parentAmount !== null);
        const roots = [...new Set([...(caller !== threadId ? [caller] : []), ...(willReadShared ? [threadId] : [])])];
        const family = await liveFamilies(roots, signal);
        await authorizeTarget(caller, threadId, family, signal);

        const refuseIncrease = () => toolError(`Cannot raise ${threadId} from USD ${oldAmountUsd} to USD ${amountUsd} with this tool. Ask the human to change the amount in Burn's budget editor.`);
        if (increase && parentAmount === null) return refuseIncrease();

        const parentIds = parentAmount === null ? [] : [caller, ...family.get(caller)!];
        if (parentAmount !== null) {
          quote = { ids: new Set(parentIds), stale: false };
          delegationQuotes.add(quote);
        }
        const targetIds = [threadId, ...(family.get(threadId) ?? [])];
        const readIds = parentAmount !== null ? parentIds : shared ? targetIds : [];
        const resolved = readIds.length ? await resolveMany(readIds, undefined, "list", shared) : new Map<string, Resolved>();
        const baseline = shared ? budgetReport(resolved, targetIds) : null;
        const fits = parentAmount !== null && fitsFamily(resolved, parentIds, targetIds, parentAmount, amountUsd, before.discounts);

        return await withBudgetOrder(async () => {
          const latest = await liveFamilies(roots, signal, family);
          await authorizeTarget(caller, threadId, latest, signal);
          const [current, currentParent] = await Promise.all([capSnapshot(threadId), parent ? ownBudget(caller) : null]);
          const sameFamily = (id: string) => {
            const currentIds = new Set(latest.get(id)!);
            const previousIds = family.get(id)!;
            return currentIds.size === previousIds.length && previousIds.every(child => currentIds.has(child));
          };
          if (
            current.applied?.amount !== oldAmountUsd || current.own.includeChildren !== shared ||
            (shared && !sameFamily(threadId)) ||
            (roots.length > 0 && generation !== familyGeneration) ||
            (parent && (currentParent?.budget !== parent.budget || currentParent?.includeChildren !== parent.includeChildren ||
              !sameFamily(caller) || overrides !== priceOverrides || !sameDiscounts(current.discounts, before.discounts) || quote?.stale))
          ) return toolError(STALE_BUDGET);
          signal.throwIfAborted();
          if (increase && (!fits || source.reading(parentIds) > 0)) return refuseIncrease();

          await writeBudget(threadId, amountUsd, baseline);
          return JSON.stringify({ threadId, budget: { amount: amountUsd, source: "thread", scope: budgetScope(before.applied) } });
        });
      } catch {
        return toolError(TARGET_UNAVAILABLE);
      } finally {
        if (quote) delegationQuotes.delete(quote);
      }
    },
  });

  // Keep accepting reports and session-file hints from older Burn pi extensions.
  bb.http.route("POST", "/usage", async (c) => {
    // Reject traffic that carries no token before parsing up to 240 KB of body.
    const token = c.req.header("x-burn-token") ?? "";
    if (token === "") {
      if (!missingTokenWarned) {
        missingTokenWarned = true;
        bb.log.warn(
          "a pi session reported without a usage token, so Burn ignored its report. Its Burn pi extension is older than 0.9.0, or the session started before Burn was installed: update the extension with `pi update git:github.com/kalindudc/burn` and restart the session. Its cost still comes from the session log.",
        );
      }
      return c.json({ ok: false, error: "invalid usage token" } satisfies UsageReply, 401);
    }
    const text = await c.req.text();
    if (Buffer.byteLength(text, "utf8") > REPORT_MAX_BYTES) return c.json({ ok: false, error: "usage report too large" } satisfies UsageReply, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ ok: false, error: "usage report is not JSON" } satisfies UsageReply, 400);
    }
    const envelope = usageEnvelopeSchema.safeParse(body);
    if (!envelope.success) return c.json({ ok: false, error: "invalid usage report" } satisfies UsageReply, 400);
    const { threadId, sentAt, report, sessionFile } = envelope.data;
    // The token names the thread it was minted for, so one thread's pi cannot overwrite another thread's figures or read its budget.
    if (!sameToken(token, usageToken(usageSecret, threadId))) {
      return c.json({ ok: false, error: "invalid usage token" } satisfies UsageReply, 401);
    }
    const policy = { ...(await policyOf(threadId)), stopAtBudget: false, notifyExpensiveTurn: false };
    const held = await load(threadId);
    if (held && sentAt < held.sentAt) return c.json({ ok: true, policy } satisfies UsageReply);
    const stored: Stored = { report, sentAt, at: Date.now(), ...(sessionFile ? { sessionFile } : {}) };
    // A log the host may not have found yet, or one in a folder it does not watch: read the thread from its machine again.
    if (sessionFile && (sessionFile !== held?.sessionFile || source.unwatched(threadId))) source.invalidate(threadId);
    remember(reports, threadId, stored);
    try {
      await bb.storage.kv.set(reportKey(threadId), stored);
    } catch (err) {
      bb.log.warn(`saving the usage report of ${threadId} failed: ${message(err)}`);
    }
    readsChanged([threadId]);
    bb.realtime.publish("usage", { threadId });
    // After the reply, so a slow look at the thread never delays pi.
    changed([threadId], { threadId, stored });
    return c.json({ ok: true, policy } satisfies UsageReply);
  });

  // bb also asks outside a thread (threadId null); there is no thread to report for then.
  bb.providers.experimental_contributeEnv("pi", (context) => context.threadId ? [
    {
      name: "BURN_BB_URL",
      value: { serverPath: `/api/v1/plugins/${bb.pluginId}/http/usage` },
      reason: "Where legacy Burn pi extensions can still report thread usage",
    },
    {
      name: "BURN_BB_TOKEN",
      value: usageToken(usageSecret, context.threadId),
      reason: "Proof that this pi session reports for its own thread, minted by the Burn plugin",
    },
  ] : []);

  // A thread moving in or out of the archive moves in or out of the sidebar's flags.
  // Archiving moves no figure (a family counts archived children too), so only this thread and its parents are looked at again.
  // A thread that changed parents leaves a family the event does not name, so every row is worked out again then.
  for (const name of ["thread.created", "thread.archived", "thread.unarchived", "experimental_thread.parentChanged"] as const) {
    bb.events.on(name, ({ thread }) => {
      familyGeneration++;
      directory.refresh();
      if (name === "experimental_thread.parentChanged") {
        readsChanged();
        return;
      }
      const about = [thread.id, thread.parentThreadId, thread.lifecycleOwnerThreadId].filter((id): id is string => typeof id === "string" && id.length > 0);
      readsChanged(about);
    });
  }

  bb.events.on("thread.deleted", async ({ thread }) => {
    familyGeneration++;
    directory.refresh();
    try {
      // Before anything is forgotten: what the thread spent stays in the Spend page's totals.
      const report = fullest(await source.kept(thread.id, thread.providerId), (await load(thread.id))?.report);
      if (report) await removed.keep(thread.id, thread, report);
    } catch (err) {
      // The thread is still erased below: its prompts should not outlive it.
      bb.log.warn(`keeping the spend of removed thread ${thread.id} failed: ${message(err)}`);
    }
    reports.delete(thread.id);
    titles.delete(thread.id);
    observed.delete(thread.id);
    stops.delete(thread.id);
    try {
      await Promise.all([
        withBudgetOrder(async () => {
          budgets.delete(thread.id);
          observedFamilies.delete(thread.id);
          await bb.storage.kv.delete(budgetKey(thread.id));
        }),
        source.forget(thread.id), ...[reportKey, logKey, stoppedKey].map((key) => bb.storage.kv.delete(key(thread.id))),
      ]);
    } catch (err) {
      bb.log.warn(`forgetting the usage report of ${thread.id} failed: ${message(err)}`);
    }
    // A deleted child leaves its parents' family totals, and the event does not say who they were.
    readsChanged();
  });

  // Read the details of the threads the Burn page is most likely to ask about, so its first open
  // over a thousand threads answers from a warm cache instead of looking each one up.
  warmTimer = setTimeout(() => {
    if (disposed) return;
    threadsWhere((t) => t.updatedAt >= Date.now() - WARM_DAYS * 86_400_000)
      .then((ids) => source.warm(ids))
      .catch((err: unknown) => {
        if (!disposed) bb.log.warn(`warming the threads' details failed: ${message(err)}`);
      });
  }, WARM_DELAY_MS);
}
