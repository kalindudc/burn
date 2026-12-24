import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BurnAlert } from "../../extensions/bb/alerts.js";
import type { EventRow } from "../../extensions/bb/ledger.js";
import { SETTINGS_COPY_KEY } from "../../extensions/bb/keys.js";
import plugin, { SETTINGS, settingsToRestore } from "../../extensions/bb/server.js";
import { usageToken } from "../../extensions/bb/usage-auth.js";
import * as spendServer from "../../extensions/bb/spend/server.js";
import type { EntryLike, UsageReport } from "../../src/report.js";
import { buildReport, dayKey } from "../../src/report.js";
import { assistant, dayRow, sampleReport, toolResult, user } from "../helpers.js";
import { CODEX_1, CODEX_1_2, CODEX_2, event, listEvents, requestEvent, totals, usageEvent } from "./fixtures.js";

const THREAD = "thr_aaaaaaaa";
const CHILD = "thr_cccccccc";
const GRANDCHILD = "thr_dddddddd";
const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.restoreAllMocks();
});

type Options = {
  settings?: Record<string, number | boolean | string>;
  descendants?: Record<string, string[]>;
  parents?: Record<string, string>;
  owners?: Record<string, string>;
  parentNotifications?: Record<string, "auto" | "stuck" | "off">;
  archived?: Set<string>;
  deleted?: Set<string>;
  titles?: Record<string, string>;
  /** Session log entries per thread, as the Burn host entry on the thread's machine reads them. */
  logs?: Record<string, unknown[]>;
  /** bb's status per thread; idle when not given. */
  statuses?: Record<string, "active" | "idle">;
  /** What `threads.list` returns, a page at a time. */
  listed?: { id: string; providerId: string; updatedAt: number; deletedAt: number | null; archivedAt?: number | null; status?: string }[];
  /** bb's provider per thread; pi when not given. */
  providers?: Record<string, string>;
  /** The usage events bb recorded, for threads of other providers. */
  events?: EventRow[];
  /** Burn's own copy of its settings in its storage, as removing the plugin leaves it: the copy kept, bb's store empty. */
  settingsCopy?: Record<string, unknown>;
  /** Stored pi reports, as a previous plugin load left them. */
  reports?: Record<string, unknown>;
  budgets?: Record<string, { budget: number; includeChildren?: boolean }>;
  /** Threads whose log the host reads from a folder it does not watch. */
  unwatched?: string[];
  /** Threads whose log the host could only partly read. */
  partial?: string[];
};

const LOG_MTIME = 1_700_000_000_000;
const HOST = "host_1";

async function setup(opts: Options = {}) {
  const logs = opts.logs ?? {};
  const statuses = opts.statuses ?? {};
  const rows = opts.events ?? [];
  /** When each thread's log last changed, as the host reports it; LOG_MTIME when not given. */
  const mtimes: Record<string, number> = {};
  const hostAsked: string[] = [];
  const hostThreads: { threadId: string; sessionFile?: string }[] = [];
  const unwatched = new Set<string>(opts.unwatched ?? []);
  let gate: Promise<void> | null = null;
  const { bb, harness } = createFakePluginHost({
    pluginId: "burn",
    settings: opts.settings,
    sdk: {
      threads: {
        // The real `threads.list` carries every field `threads.get` and `environments.get` used to be asked for one thread at a time.
        list: async ({ limit, offset = 0 }: { limit?: number; offset?: number } = {}) => {
          const row = (t: { id: string; providerId: string; updatedAt: number; deletedAt: number | null; archivedAt?: number | null; status?: string }) => ({
            title: null,
            titleFallback: null,
            projectId: "proj_1",
            environmentId: "env_1",
            environmentHostId: HOST,
            status: "idle",
            archivedAt: null,
            visibility: "visible" as const,
            ...t,
          });
          const all = (
            opts.listed ??
            [...new Set([THREAD, CHILD, GRANDCHILD, ...Object.keys(logs), ...Object.keys(opts.providers ?? {}), ...Object.keys(opts.statuses ?? {})])].map((id) => ({
              id,
              providerId: opts.providers?.[id] ?? "pi",
              parentThreadId: opts.parents?.[id],
              lifecycleOwnerThreadId: opts.owners?.[id],
              updatedAt: Date.now(),
              deletedAt: opts.deleted?.has(id) ? Date.now() : null,
              status: statuses[id] ?? "idle",
            }))
          ).map(row);
          return all.slice(offset, limit === undefined ? undefined : offset + limit);
        },
        events: {
          list: async (args: Parameters<ReturnType<typeof listEvents>>[0]) =>
            args.types?.includes("thread/identity")
              ? [{ type: "thread/identity", threadId: args.threadId, seq: 1, data: { providerThreadId: `pi_${args.threadId}` } }]
              : listEvents(() => rows)(args),
        },
        get: async ({ threadId }: { threadId: string }) => ({
          ...makeThreadResponse({
            id: threadId,
            title: opts.titles?.[threadId] ?? null,
            providerId: opts.providers?.[threadId] ?? "pi",
            environmentId: "env_1",
            parentThreadId: opts.parents?.[threadId] ?? null,
            lifecycleOwnerThreadId: opts.owners?.[threadId] ?? null,
            archivedAt: opts.archived?.has(threadId) ? Date.now() : null,
            deletedAt: opts.deleted?.has(threadId) ? Date.now() : null,
            status: statuses[threadId] ?? "idle",
          }),
          ...(opts.parentNotifications?.[threadId] ? { parentNotifications: opts.parentNotifications[threadId] } : {}),
        }),
        stop: async () => ({ ok: true as const }),
        send: async () => ({ ok: true as const, delivery: "sent" as const }),
        experimental_listDescendants: async ({ threadIds }: { threadIds: readonly string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: opts.descendants?.[threadId] ?? [] })),
        }),
      },
      environments: { get: async () => ({ id: "env_1", hostId: HOST }) },
    },
    experimental_callHostRpc: async ({ input }) => {
      const { threads, timeZone } = input as { threads: { threadId: string }[]; timeZone: string };
      hostAsked.push(...threads.map((t) => t.threadId));
      hostThreads.push(...threads);
      if (gate) await gate;
      return {
        dir: "/home/me/.bb/pi-bridge-sessions",
        reports: threads.map(({ threadId }) => {
          const entries = logs[threadId];
          return entries
            ? { threadId, report: { ...buildReport(entries as EntryLike[], null, { timeZone }), ...(opts.partial?.includes(threadId) ? { coverage: "partial" as const } : {}) }, at: mtimes[threadId] ?? LOG_MTIME, ...(unwatched.has(threadId) ? { unwatched: true } : {}) }
            : { threadId, report: null, at: null, searched: ["/home/me/.bb/pi-bridge-sessions"] };
        }),
      };
    },
  });
  // Seeded before the plugin loads, so it reads them the way a fresh install after a removal does.
  if (opts.settingsCopy !== undefined) await bb.storage.kv.set(SETTINGS_COPY_KEY, opts.settingsCopy);
  for (const [threadId, stored] of Object.entries(opts.reports ?? {})) await bb.storage.kv.set(`report:${threadId}`, stored);
  for (const [threadId, budget] of Object.entries(opts.budgets ?? {})) await bb.storage.kv.set(`budget:${threadId}`, budget);
  await plugin(bb);
  disposers.push(() => harness.lifecycle.dispose());
  const post = async (body: unknown) => {
    const threadId = (body as { threadId?: string } | null)?.threadId ?? THREAD;
    const secret = await bb.storage.kv.get<unknown>("usage-secret");
    const token = typeof secret === "string" ? usageToken(secret, threadId) : "";
    return harness.behavior.fetchHttp("POST", "/usage", {
      method: "POST",
      headers: { "content-type": "application/json", "x-burn-token": token },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };
  const rpc = <T,>(method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<T>;
  const usage = (threadId = THREAD) => rpc<Record<string, any>>("usage", { threadId });
  const signals = () => harness.inspection.realtimeSignals.filter((s) => s.channel === "usage");
  const alerts = () => harness.inspection.realtimeSignals.filter((s) => s.channel === "alert").map((s) => s.payload as BurnAlert);
  /** Appends to a thread's log and has its host say so, as the host entry's watch does. */
  const spend = (threadId: string, ...entries: unknown[]) => {
    logs[threadId] = [...(logs[threadId] ?? []), ...entries];
    return harness.behavior.experimental_emitHostSignal(HOST, "changed", { sessionIds: [`pi_${threadId}`], all: false });
  };
  const stops = () => harness.inspection.sdk.callsTo("threads.stop");
  const parentNotices = () => harness.inspection.sdk.callsTo("threads.send");
  /** Records usage events for a thread of another provider and has bb say so, as it does within a second. */
  const record = (threadId: string, ...events: EventRow[]) => {
    rows.push(...events);
    const providerId = opts.providers?.[threadId] ?? "pi";
    return harness.behavior.emitThreadEvent("experimental_thread.events", { thread: makeThreadResponse({ id: threadId, providerId }), sequence: rows.length });
  };
  /** Holds every host call until the returned function runs. */
  const hold = (): (() => void) => {
    let release = (): void => undefined;
    gate = new Promise((resolve) => {
      release = () => {
        gate = null;
        resolve();
      };
    });
    return release;
  };
  return { bb, harness, post, rpc, usage, signals, alerts, logs, mtimes, statuses, spend, stops, parentNotices, record, rows, hostAsked: () => [...hostAsked], hostThreads: () => [...hostThreads], hold };
}

describe("agent budget tools", () => {
  type Fixture = Awaited<ReturnType<typeof setup>>;
  const call = (s: Fixture, name: "status" | "set", args: unknown, threadId = THREAD, signal?: AbortSignal) =>
    s.harness.behavior.callAgentTool(name === "status" ? "burn_budget_status" : "burn_set_budget", args, { threadId, ...(signal ? { signal } : {}) });
  const cap = (s: Fixture, id = THREAD) => s.bb.storage.kv.get(`budget:${id}`);
  const answer = (value: Awaited<ReturnType<typeof call>>) => {
    expect(typeof value).toBe("string");
    return JSON.parse(value as string);
  };
  const estimate = (cost: number) => assistant(cost, "estimate", {}, "p", [], { usage: { ...assistant(cost).message.usage, estimated: true } });
  const denied = { isError: true, content: [{ type: "text", text: "Budget target unavailable." }] };

  it("selects both tools by default and summarizes discounted spending and missing child usage separately", async () => {
    const s = await setup({
      settings: { discount: 50, stopAtBudget: true },
      descendants: { [THREAD]: [CHILD] }, owners: { [GRANDCHILD]: CHILD },
      budgets: { [THREAD]: { budget: 5, includeChildren: true } },
      logs: { [THREAD]: [user("private prompt"), assistant(4)], [CHILD]: [estimate(3)] },
    });
    expect(s.harness.registrations.agentConfigurationProvider).toBeNull();
    expect(s.harness.registrations.agentTools.map((t) => t.name)).toEqual(["burn_budget_status", "burn_set_budget"]);
    const status = await call(s, "status", {});
    expect(JSON.stringify(status)).not.toContain("private prompt");
    expect(answer(status)).toMatchObject({
      threadId: THREAD, own: { knownUsd: 2, coverage: "available", estimated: false },
      family: { knownUsd: 3.5, coverage: "partial", estimated: true, childCount: 2, children: [
        { threadId: CHILD, knownUsd: 1.5, estimated: true },
        { threadId: GRANDCHILD, knownUsd: null, coverage: "missing" },
      ] },
      budget: { amount: 5, source: "thread", scope: "family", remainingUsd: 1.5, state: "ok" },
      stopAtBudget: true,
    });
    expect(answer(await call(s, "status", { threadId: GRANDCHILD }))).toMatchObject({ threadId: GRANDCHILD });
  });

  it("caps child discovery at 50 even when no child has reported", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `thr_child${i}`);
    const s = await setup({ descendants: { [THREAD]: ids } });
    const status = answer(await call(s, "status", {}));
    expect(status.family.childCount).toBe(51);
    expect(status.family.children).toHaveLength(50);
    expect(status.family.children[0]).toMatchObject({ threadId: ids[0], coverage: "missing" });
  });

  it("refuses unrelated, deleted and unverified targets without leaking host errors", async () => {
    const s = await setup({ descendants: { [THREAD]: [GRANDCHILD] }, deleted: new Set([GRANDCHILD]) });
    expect(await call(s, "status", { threadId: CHILD })).toEqual(denied);
    expect(await call(s, "set", { threadId: THREAD, amountUsd: 10 }, CHILD)).toEqual(denied);
    expect(await call(s, "status", { threadId: GRANDCHILD })).toEqual(denied);
    expect(await call(s, "status", {}, GRANDCHILD)).toEqual(denied);
    s.harness.inspection.sdk.stub("threads.experimental_listDescendants", async () => { throw new Error("/private/location"); });
    expect(await call(s, "set", { threadId: CHILD, amountUsd: 10 })).toEqual(denied);
    expect(await call(s, "status", {})).toEqual(denied);
    expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
  });

  it("does not return family usage after a worker leaves during collection", async () => {
    const owners = { [CHILD]: THREAD };
    const s = await setup({ owners, logs: { [CHILD]: [assistant(2)] } });
    const release = s.hold();
    const status = call(s, "status", {});
    try {
      await vi.waitFor(() => expect(s.hostAsked()).toContain(CHILD));
      owners[CHILD] = GRANDCHILD;
    } finally {
      release();
    }
    expect(await status).toEqual(denied);
  });

  it("returns a bounded status snapshot when the family grows during collection", async () => {
    const descendants = { [THREAD]: [CHILD] };
    const s = await setup({ descendants, logs: { [CHILD]: [assistant(2)] } });
    const release = s.hold();
    const status = call(s, "status", {});
    try {
      await vi.waitFor(() => expect(s.hostAsked()).toContain(CHILD));
      descendants[THREAD].push(GRANDCHILD);
    } finally {
      release();
    }
    const spend = answer(await status);
    expect(spend.family).toMatchObject({ knownUsd: 2, children: [{ threadId: CHILD }] });
  });

  it("rejects caller, scope, approval claims and invalid amounts", async () => {
    const s = await setup();
    for (const args of [{ amountUsd: 0 }, { amountUsd: -1 }, { amountUsd: null }, { amountUsd: "default" },
      { amountUsd: 1_000_001 }, { amountUsd: 3, callerId: THREAD }, { amountUsd: 3, includeChildren: true }, { amountUsd: 3, approved: true }]) {
      await expect(call(s, "set", args)).rejects.toThrow();
    }
    expect(await cap(s)).toBeUndefined();
  });

  it("adds and lowers an absolute cap without changing user policy or scope", async () => {
    const s = await setup({ settings: { stopAtBudget: true, notifyExpensiveTurn: true, dailyBudget: 17 } });
    await call(s, "set", { amountUsd: 5 });
    expect(await cap(s)).toEqual({ budget: 5 });
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    await call(s, "set", { amountUsd: 4 });
    expect(await cap(s)).toEqual({ budget: 4, includeChildren: true });
    expect((await s.usage()).policy).toMatchObject({ budget: 4, includeChildren: true, stopAtBudget: true, notifyExpensiveTurn: true });
    expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
  });

  it("refuses a self-increase from the applied default and directs the human to the editor", async () => {
    const s = await setup({ settings: { threadBudget: 5 } });
    expect(await call(s, "set", { amountUsd: 7.501 })).toEqual({
      isError: true,
      content: [{ type: "text", text: `Cannot raise ${THREAD} from USD 5 to USD 7.501 with this tool. Ask the human to change the amount in Burn's budget editor.` }],
    });
    expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
    expect(await cap(s)).toBeUndefined();
    await s.rpc("setBudget", { threadId: THREAD, budget: 7.501 });
    expect((await s.usage()).budget).toEqual({ amount: 7.501, source: "thread" });
    expect((await s.usage(CHILD)).budget).toEqual({ amount: 5, source: "setting" });
  });

  it.each(["parent amount", "parent scope", "child amount", "child scope", "family spend"] as const)(
    "does not use stale %s while collecting a delegation quote", async (change) => {
      const s = await setup({
        owners: { [CHILD]: THREAD },
        budgets: { [THREAD]: { budget: 10, includeChildren: true }, [CHILD]: { budget: 3 } },
        logs: { [THREAD]: [assistant(5)], [CHILD]: [assistant(2)] },
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const get = s.bb.storage.kv.get.bind(s.bb.storage.kv);
      let readingQuote = false;
      vi.spyOn(s.bb.storage.kv, "get").mockImplementation(async key => {
        if (key === `stopped:${CHILD}` && !readingQuote) {
          readingQuote = true;
          await gate;
        }
        return get(key);
      });
      const setting = call(s, "set", { threadId: CHILD, amountUsd: 5 });
      const id = change.startsWith("parent") ? THREAD : CHILD;
      const next = change === "parent amount" ? 8 : change === "child amount" ? 2 : id === THREAD ? 10 : 3;
      const shared = change === "parent amount" || change === "child scope";
      let edit: Promise<unknown> | undefined;
      try {
        await vi.waitFor(() => expect(readingQuote).toBe(true));
        if (change === "family spend") {
          await s.spend(THREAD, assistant(2));
        } else {
          edit = s.rpc("setBudget", { threadId: id, budget: next, includeChildren: shared });
          await vi.waitFor(async () => expect(await cap(s, id)).toEqual({ budget: next, ...(shared ? { includeChildren: true } : {}) }), { timeout: 500 });
        }
      } finally {
        release();
        await edit;
      }
      expect(await setting).toMatchObject({ isError: true });
      expect(await cap(s, id)).toEqual({ budget: next, ...(shared ? { includeChildren: true } : {}) });
      if (id === THREAD) expect(await cap(s, CHILD)).toEqual({ budget: 3 });
      expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
    },
  );

  it.each(["reassigned", "deleted", "new family member", "aborted"] as const)(
    "does not delegate from a stale family quote when %s", async (change) => {
      const owners = { [CHILD]: THREAD, [GRANDCHILD]: "" };
      const deleted = new Set<string>();
      const s = await setup({
        owners, deleted,
        budgets: { [THREAD]: { budget: 10, includeChildren: true }, [CHILD]: { budget: 3 } },
        logs: { [THREAD]: [assistant(5)], [CHILD]: [assistant(2)] },
      });
      const controller = new AbortController();
      const release = s.hold();
      const setting = call(s, "set", { threadId: CHILD, amountUsd: 5 }, THREAD, controller.signal);
      try {
        await vi.waitFor(() => expect(s.hostAsked()).toContain(CHILD));
        if (change === "reassigned") owners[CHILD] = GRANDCHILD;
        if (change === "deleted") deleted.add(CHILD);
        if (change === "new family member") {
          owners[GRANDCHILD] = THREAD;
          await s.harness.behavior.emitThreadEvent("thread.created", { thread: makeThreadResponse({ id: GRANDCHILD, lifecycleOwnerThreadId: THREAD }) });
        }
        if (change === "aborted") controller.abort();
      } finally {
        release();
      }
      expect(await setting).toMatchObject({ isError: true });
      expect(await cap(s, CHILD)).toEqual({ budget: 3 });
      expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
    },
  );

  it("lets the shared parent set and raise a worker cap that fits its family remainder", async () => {
    const s = await setup({
      owners: { [CHILD]: THREAD }, budgets: { [THREAD]: { budget: 10, includeChildren: true } },
      logs: { [THREAD]: [assistant(5)], [CHILD]: [assistant(2)] },
    });
    expect(answer(await call(s, "set", { threadId: CHILD, amountUsd: 4 }))).toMatchObject({ budget: { amount: 4 } });
    const before = s.harness.inspection.sdk.callsTo("threads.list").length;
    expect(answer(await call(s, "set", { threadId: CHILD, amountUsd: 5 }))).toMatchObject({ budget: { amount: 5 } });
    expect(s.harness.inspection.sdk.callsTo("threads.list")).toHaveLength(before + 1);
    expect(await cap(s, THREAD)).toEqual({ budget: 10, includeChildren: true });
    expect(await cap(s, CHILD)).toEqual({ budget: 5 });
    expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
  });

  it.each(["no family cap", "past remaining", "missing report", "unpriced report", "estimated report"] as const)(
    "refuses a worker increase with %s", async (reason) => {
      const s = await setup({
        owners: { [CHILD]: THREAD },
        budgets: { [THREAD]: { budget: 10, includeChildren: reason !== "no family cap" }, [CHILD]: { budget: 3 } },
        logs: { [THREAD]: [assistant(5)], ...(reason === "missing report" ? {} : { [CHILD]: [
          ...(reason === "unpriced report" ? [assistant(0), ...Array.from({ length: 61 }, () => assistant(0.01))] : reason === "estimated report" ? [estimate(2)] : [assistant(2)]),
        ] }) },
      });
      const amount = reason === "past remaining" ? 6 : 4;
      expect(await call(s, "set", { threadId: CHILD, amountUsd: amount })).toEqual({
        isError: true,
        content: [{ type: "text", text: `Cannot raise ${CHILD} from USD 3 to USD ${amount} with this tool. Ask the human to change the amount in Burn's budget editor.` }],
      });
      expect(await cap(s, CHILD)).toEqual({ budget: 3 });
      expect(s.harness.inspection.pendingInteractions).toHaveLength(0);
    },
  );
});

const envelope = (sentAt: number, over: Partial<UsageReport> = {}, threadId = THREAD) => ({ threadId, sentAt, report: sampleReport(over) });
const costOf = (total: number): Partial<UsageReport> => ({ cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total } });
const QUIET = { budget: null, stopAtBudget: false, notifyExpensiveTurn: false };

describe("settings", () => {
  it("declares every setting in order, with quiet defaults", async () => {
    const s = await setup();
    const declared = s.harness.inspection.registrations.settingsDescriptors;
    expect(Object.keys(declared)).toEqual([
      "chip",
      "chipShows",
      "threadBudget",
      "dailyBudget",
      "budgetAlerts",
      "parentBudgetWarningPercent",
      "stopAtBudget",
      "flagOverBudget",
      "notifyExpensiveTurn",
      "priceOverrides",
      "discount",
      "inputDiscount",
      "outputDiscount",
      "cacheReadDiscount",
      "cacheWriteDiscount",
    ]);
    expect(declared.chip).toMatchObject({ type: "boolean", label: "Cost chip", default: true });
    expect(declared.chipShows).toMatchObject({ type: "select", options: ["delta", "cost"], default: "delta" });
    expect(declared.threadBudget).toMatchObject({ type: "number", label: "Thread budget" });
    expect("default" in declared.threadBudget).toBe(false);
    expect("default" in declared.dailyBudget).toBe(false);
    expect(declared.budgetAlerts).toMatchObject({ default: true });
    expect(declared.parentBudgetWarningPercent).toMatchObject({ type: "number", default: 90 });
    expect(declared.flagOverBudget).toMatchObject({ default: true });
    expect(declared.notifyExpensiveTurn).toMatchObject({ default: false });
    expect(declared.discount).toMatchObject({ type: "number", label: "Discount (%)", default: 0 });
    expect(declared.inputDiscount).toMatchObject({ type: "number", label: "Input discount (%)" });
    expect("default" in declared.inputDiscount).toBe(false);
  });

  it("never stops a thread by default, and says so", async () => {
    const s = await setup();
    const stop = s.harness.inspection.registrations.settingsDescriptors.stopAtBudget;
    expect(stop).toMatchObject({ type: "boolean", label: "Stop a thread at its budget", default: false });
    expect(stop?.description).toMatch(/^Off by default/);
    expect(stop?.description).toContain("Burn stops the current work through bb when its discounted cost crosses a budget set in bb");
    expect(stop?.description).toContain("including for pi threads");
    expect(stop?.description).toContain("Send another prompt to continue");
    expect(stop?.description).toContain("Claude Code threads are not stopped");
    expect(SETTINGS.notifyExpensiveTurn.description).toContain("at least 3 times the thread's median turn and at least $0.50");
  });

  it("rejects a budget of zero or less", async () => {
    const s = await setup();
    await expect(s.harness.behavior.setSettings({ threadBudget: -1 })).rejects.toThrow(/above zero/);
    await s.harness.behavior.setSettings({ threadBudget: 12.5 });
    expect((await s.usage()).policy.budget).toBe(12.5);
  });

  it("accepts only a whole percentage between 1 and 99 for the parent warning", async () => {
    const s = await setup();
    for (const parentBudgetWarningPercent of [0, 100, 75.5]) {
      await expect(s.harness.behavior.setSettings({ parentBudgetWarningPercent })).rejects.toThrow(/whole percentage from 1 to 99/);
    }
    await s.harness.behavior.setSettings({ parentBudgetWarningPercent: 75 });
  });

  it("rejects a discount outside -100 to 100", async () => {
    const s = await setup();
    await expect(s.harness.behavior.setSettings({ discount: 101 })).rejects.toThrow(/-100 to 100/);
    await expect(s.harness.behavior.setSettings({ cacheWriteDiscount: -101 })).rejects.toThrow(/-100 to 100/);
  });

  it("keeps its own copy of the settings that are set", async () => {
    const s = await setup({ settings: { discount: 15, threadBudget: 10, dailyBudget: 500, chip: true } });
    // The copy holds every setting, so a value that goes back to its default reads as a default, not as a loss.
    expect(await s.bb.storage.kv.get(SETTINGS_COPY_KEY)).toMatchObject({ discount: 15, threadBudget: 10, dailyBudget: 500, chip: true });
    await s.harness.behavior.setSettings({ discount: 20 });
    expect(await s.bb.storage.kv.get(SETTINGS_COPY_KEY)).toMatchObject({ discount: 20, threadBudget: 10 });
  });

  it("puts back the settings bb forgot when the plugin was removed", async () => {
    // bb deletes a plugin's settings on removal but keeps its storage, so this is what a reinstall finds.
    const s = await setup({ settingsCopy: { discount: 15, threadBudget: 10, stopAtBudget: true, chip: false } });
    expect((await s.usage()).policy).toMatchObject({ budget: 10, stopAtBudget: true });
    const kept = (await s.bb.storage.kv.get(SETTINGS_COPY_KEY)) as Record<string, unknown>;
    expect(kept).toMatchObject({ discount: 15, threadBudget: 10, stopAtBudget: true, chip: false });
  });

  it("leaves a setting bb holds of its own, whatever the copy says", async () => {
    // Set while the plugin was off, so bb holds it and the copy is behind: the user's newer value wins.
    const s = await setup({ settings: { discount: 20 }, settingsCopy: { discount: 15, threadBudget: 10 } });
    expect(await s.bb.storage.kv.get(SETTINGS_COPY_KEY)).toMatchObject({ discount: 20, threadBudget: 10 });
  });
});

describe("settingsToRestore", () => {
  it("puts back a default bb reports where the copy holds a value, and nothing else", () => {
    const copy = { discount: 15, dailyBudget: 500, threadBudget: 10, chip: true, chipShows: "delta", gone: 3 };
    const effective = { discount: 0, dailyBudget: null, threadBudget: null, chip: false, chipShows: "cost" };
    // chip and chipShows sit at their defaults in the copy, gone is no longer a setting, and chip holds a value of bb's own.
    expect(settingsToRestore(copy, effective)).toEqual({ discount: 15, dailyBudget: 500, threadBudget: 10 });
  });

  it("has nothing to put back once bb holds the values", async () => {
    const copy = { discount: 15, dailyBudget: 500 };
    expect(settingsToRestore(copy, { discount: 15, dailyBudget: 500 })).toEqual({});
    expect(settingsToRestore(copy, { discount: 20, dailyBudget: 500 })).toEqual({});
  });
});

describe("POST /usage", () => {
  it("stores a report, publishes a signal, serves it over rpc and replies with the policy", async () => {
    const s = await setup();
    const report = buildReport([user(), assistant(1.25)], { tokens: 1, window: 2, percent: 50 });
    const res = await s.post({ threadId: THREAD, sentAt: 1, report });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, policy: QUIET });
    const got = await s.usage();
    expect(got.report).toEqual(report);
    expect(typeof got.reportedAt).toBe("number");
    expect(s.signals()).toEqual([{ channel: "usage", payload: { threadId: THREAD } }]);
  });

  it("keeps the session file pi names, gives it to the host, and reads the thread again when it changes", async () => {
    const s = await setup();
    const file = "/custom/sessions/pi_thr_aaaaaaaa.jsonl";
    expect((await s.post({ ...envelope(1), sessionFile: file })).status).toBe(200);
    expect(await s.bb.storage.kv.get(`report:${THREAD}`)).toMatchObject({ sessionFile: file });
    await s.usage();
    await vi.waitFor(() => expect(s.hostThreads().filter((t) => t.threadId === THREAD).at(-1)?.sessionFile).toBe(file));
    const asked = s.hostAsked().length;
    await s.post({ ...envelope(2), sessionFile: "/other/pi_thr_aaaaaaaa.jsonl" });
    await s.usage();
    await vi.waitFor(() => expect(s.hostAsked().length).toBeGreaterThan(asked));
    expect(s.hostThreads().at(-1)?.sessionFile).toBe("/other/pi_thr_aaaaaaaa.jsonl");
  });

  it("reads a thread whose log its machine does not watch again on each report from its pi", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(1)] }, unwatched: [THREAD] });
    const file = "/custom/sessions/pi_thr_aaaaaaaa.jsonl";
    await s.post({ ...envelope(1), sessionFile: file });
    await vi.waitFor(async () => expect((await s.usage()).report.cost.total).toBeCloseTo(1));
    s.logs[THREAD] = [user(), assistant(1), user(), assistant(2)];
    await s.post({ ...envelope(2), sessionFile: file });
    await vi.waitFor(async () => expect((await s.usage()).report.cost.total).toBeCloseTo(3));
  });

  it("says when a pi thread that finished a turn has no session log, and where its machine looked, but not before it ran", async () => {
    const s = await setup({ providers: { [THREAD]: "pi", [CHILD]: "pi" } });
    await s.usage(CHILD);
    s.rows.push(event(THREAD, "turn/completed", {}));
    await vi.waitFor(async () => expect((await s.usage()).missingLog).toEqual({ searched: ["/home/me/.bb/pi-bridge-sessions"] }));
    expect((await s.usage()).report).toBeNull();
    expect((await s.usage(CHILD)).missingLog).toBeNull();
  });

  it("names the likely causes when a pi session reports without a token, once", async () => {
    const s = await setup();
    const send = () =>
      s.harness.behavior.fetchHttp("POST", "/usage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope(1)) });
    expect((await send()).status).toBe(401);
    expect((await send()).status).toBe(401);
    const warned = s.harness.inspection.logEntries.filter((e) => e.level === "warn" && e.message.includes("without a usage token"));
    expect(warned).toHaveLength(1);
    expect(warned[0]?.message).toContain("pi update git:github.com/kalindudc/burn");
  });

  it("rejects a report without the token minted for its own thread", async () => {
    const s = await setup();
    const send = (token?: string) =>
      s.harness.behavior.fetchHttp("POST", "/usage", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === undefined ? {} : { "x-burn-token": token }) },
        body: JSON.stringify(envelope(1)),
      });
    expect((await send()).status).toBe(401);
    expect((await send("a".repeat(64))).status).toBe(401);
    const secret = await s.bb.storage.kv.get<unknown>("usage-secret");
    expect(typeof secret).toBe("string");
    expect((await send(usageToken(secret as string, CHILD))).status).toBe(401);
    // Nothing reached the store from the rejected calls.
    expect(await s.bb.storage.kv.get(`report:${THREAD}`)).toBeUndefined();
    expect((await send(usageToken(secret as string, THREAD))).status).toBe(200);
  });

  it("gives legacy pi the BB cap and scope but disables Pi-side stops and expensive notices", async () => {
    const s = await setup({ settings: { threadBudget: 10, stopAtBudget: true, notifyExpensiveTurn: true } });
    expect(await (await s.post(envelope(1))).json()).toEqual({ ok: true, policy: { ...QUIET, budget: 10 } });
    await s.rpc("setBudget", { threadId: THREAD, budget: 4, includeChildren: true });
    expect((await (await s.post(envelope(2))).json()).policy).toEqual({ ...QUIET, budget: 4, includeChildren: true });
    expect((await s.usage()).policy).toEqual({ budget: 4, includeChildren: true, stopAtBudget: true, notifyExpensiveTurn: true });
    await s.rpc("setBudget", { threadId: THREAD, budget: null });
    expect((await (await s.post(envelope(3))).json()).policy.budget).toBeNull();
    await s.rpc("setBudget", { threadId: THREAD, budget: "default" });
    expect((await (await s.post(envelope(4))).json()).policy.budget).toBe(10);
  });

  it("rejects an oversize body, bad JSON and an invalid report", async () => {
    const s = await setup();
    expect((await s.post("x".repeat(240 * 1024 + 1))).status).toBe(413);
    // 100,000 characters but 300,000 UTF-8 bytes: the limit is on bytes, as bb's KV limit is.
    expect((await s.post("€".repeat(100_000))).status).toBe(413);
    expect((await s.post("{nope")).status).toBe(400);
    expect((await s.post({ threadId: THREAD, sentAt: 1, report: { version: 1 } })).status).toBe(400);
    expect(s.signals()).toEqual([]);
  });

  it("ignores a stale legacy report but still replies with local enforcement off", async () => {
    const s = await setup({ settings: { threadBudget: 11, stopAtBudget: true, notifyExpensiveTurn: true } });
    await s.post(envelope(10, { calls: 5 }));
    const stale = await s.post(envelope(5, { calls: 1 }));
    expect(await stale.json()).toEqual({ ok: true, policy: { ...QUIET, budget: 11 } });
    expect((await s.usage()).report).toMatchObject({ calls: 5 });
    expect(s.signals()).toHaveLength(1);
  });

  it("keeps reports and budgets across a plugin reload", async () => {
    const s = await setup();
    await s.post(envelope(1));
    await s.rpc("setBudget", { threadId: THREAD, budget: 7.5 });
    const next = await s.harness.lifecycle.reload(plugin);
    disposers.push(() => next.harness.lifecycle.dispose());
    const got = (await next.harness.behavior.callRpc("usage", { threadId: THREAD })) as Record<string, any>;
    expect(got.report).toMatchObject({ calls: 23 });
    expect(got.budget).toEqual({ amount: 7.5, source: "thread" });
  });

  it("drops stored rows that no longer match the schema", async () => {
    const s = await setup();
    await s.bb.storage.kv.set(`report:${THREAD}`, { report: { version: 0 }, sentAt: 1, at: 1 });
    await s.bb.storage.kv.set(`budget:${THREAD}`, { budget: "lots" });
    expect(await s.usage()).toMatchObject({ report: null, reportedAt: null, budget: null });
    expect(await s.bb.storage.kv.get(`report:${THREAD}`)).toBeUndefined();
    expect(await s.bb.storage.kv.get(`budget:${THREAD}`)).toBeUndefined();
  });

  it("gives pi the report address", async () => {
    const s = await setup();
    const entries = await s.harness.behavior.resolveProviderEnv("pi", { threadId: THREAD, projectId: "proj_1", hostId: "host_1" });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ name: "BURN_BB_URL", value: { serverPath: "/api/v1/plugins/burn/http/usage" } });
    expect(entries[1]).toMatchObject({ name: "BURN_BB_TOKEN" });
    expect((entries[1]?.value as string)).toMatch(/^[0-9a-f]{64}$/);
    const other = await s.harness.behavior.resolveProviderEnv("pi", { threadId: CHILD, projectId: "proj_1", hostId: "host_1" });
    expect(other[1]?.value).not.toBe(entries[1]?.value);
  });

  it("contributes no pi env when bb asks outside a thread", async () => {
    const s = await setup();
    const entries = await s.harness.behavior.resolveProviderEnv("pi", { threadId: null as unknown as string, projectId: "proj_1", hostId: "host_1" });
    expect(entries).toEqual([]);
    // The harness turns a throwing contribution into [] plus a warning; there must be no warning.
    expect(s.harness.inspection.logEntries.some((e) => e.message.includes("provider environment contribution failed"))).toBe(false);
  });

  it("forgets a deleted thread's report, budget, log copy and stop", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(1)] } });
    await s.post(envelope(1));
    await s.rpc("setBudget", { threadId: THREAD, budget: 3 });
    await s.bb.storage.kv.set(`stopped:${THREAD}`, { at: 5 });
    expect(await s.bb.storage.kv.get(`log:${THREAD}`)).toMatchObject({ at: LOG_MTIME });
    delete s.logs[THREAD];
    await s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) });
    expect(await s.usage()).toMatchObject({ report: null, reportedAt: null, budget: null });
    for (const key of ["report", "budget", "log", "stopped"]) expect(await s.bb.storage.kv.get(`${key}:${THREAD}`), key).toBeUndefined();
  });

  it("keeps a removed thread's spend on the Spend page, without its title or prompts", async () => {
    const stamped = <T extends { timestamp: string }>(entry: T): T => ({ ...entry, timestamp: new Date().toISOString() });
    const s = await setup({ titles: { [THREAD]: "secret title" }, listed: [], logs: { [THREAD]: [stamped(user("secret prompt")), stamped(assistant(1))] } });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.usage();
    await s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD, projectId: "proj_1", providerId: "pi" }) });
    const kept = await s.bb.storage.kv.get(`removed:${THREAD}`);
    expect(kept).toMatchObject({ projectId: "proj_1", providerId: "pi", report: { turns: [], cost: { total: 1 } } });
    expect(JSON.stringify(kept)).not.toContain("secret");
    expect(await s.rpc("spend", { range: "today", projectId: null })).toMatchObject({
      total: 1,
      threads: [{ threadId: THREAD, title: "Removed thread", removed: true }],
    });
  });

  it("keeps a removed thread's spend when it came from bb's usage events", async () => {
    const s = await setup({ providers: { [THREAD]: "codex" }, listed: [] });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.record(THREAD, requestEvent(THREAD, "secret prompt", "gpt-5.5"), usageEvent(THREAD, CODEX_1));
    const { report } = await s.usage();
    await s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD, projectId: "proj_1", providerId: "codex" }) });
    const kept = await s.bb.storage.kv.get<{ report: UsageReport }>(`removed:${THREAD}`);
    expect(kept?.report.cost.total).toBe(report.cost.total);
    expect(kept?.report.cost.total).toBeGreaterThan(0);
    expect(JSON.stringify(kept)).not.toContain("secret");
  });

  it("keeps the fuller figures when a restored thread is removed again after being partly read", async () => {
    const s = await setup({ logs: { [THREAD]: [assistant(1)] }, listed: [] });
    const removeIt = () => s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) });
    await s.usage();
    await removeIt();
    s.logs[THREAD] = [assistant(0.5)];
    await s.usage();
    await removeIt();
    expect(await s.bb.storage.kv.get(`removed:${THREAD}`)).toMatchObject({ report: { cost: { total: 1 }, series: [] } });
  });

  it("keeps a removed thread's partial pi figures, which are never saved as its log", async () => {
    const s = await setup({ logs: { [THREAD]: [assistant(1)] }, listed: [], partial: [THREAD] });
    await s.usage();
    expect(await s.bb.storage.kv.get(`log:${THREAD}`)).toBeUndefined();
    await s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) });
    expect(await s.bb.storage.kv.get(`removed:${THREAD}`)).toMatchObject({ report: { cost: { total: 1 } } });
  });

  it("shows a restored thread Burn cannot read yet under its own row, with the kept figures", async () => {
    const stamped = { ...assistant(1), timestamp: new Date().toISOString() };
    const s = await setup({ logs: { [THREAD]: [stamped] } });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.usage();
    await s.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) });
    delete s.logs[THREAD];
    const spend = await s.rpc<{ total: number; threads: { removed?: boolean }[] }>("spend", { range: "today", projectId: null });
    expect(spend.total).toBe(1);
    expect(spend.threads[0]).not.toHaveProperty("removed");
  });

  it("evicts the least recently updated thread from memory above 500 threads", async () => {
    const s = await setup();
    const id = (n: number) => `thr_${String(n).padStart(8, "0")}`;
    for (let n = 0; n < 501; n++) await s.post(envelope(1, {}, id(n)));
    // The evicted thread still reads back from storage.
    expect((await s.usage(id(0))).report).not.toBeNull();
  });
});

describe("budgets", () => {
  it("names where the budget comes from: the thread, the setting, pi, or nowhere", async () => {
    const none = await setup();
    await none.post(envelope(1));
    expect((await none.usage()).budget).toBeNull();

    const pi = await setup();
    await pi.post(envelope(1, { budget: 6 }));
    expect((await pi.usage()).budget).toEqual({ amount: 6, source: "pi" });

    const setting = await setup({ settings: { threadBudget: 10 } });
    await setting.post(envelope(1, { budget: 6 }));
    expect((await setting.usage()).budget).toEqual({ amount: 10, source: "setting" });
    await setting.rpc("setBudget", { threadId: THREAD, budget: 2.5 });
    expect((await setting.usage()).budget).toEqual({ amount: 2.5, source: "thread" });
    // No budget of its own means bb hands pi none, so pi's own applies, as pi applies it.
    await setting.rpc("setBudget", { threadId: THREAD, budget: null });
    expect((await setting.usage()).budget).toEqual({ amount: 6, source: "pi" });
  });

  it("stores a thread's budget in KV, deletes it for default, and signals the change", async () => {
    const s = await setup({ settings: { threadBudget: 10 } });
    const set = await s.rpc<Record<string, any>>("setBudget", { threadId: THREAD, budget: 5 });
    expect(set).toEqual({ budget: { amount: 5, source: "thread" }, policy: { budget: 5, stopAtBudget: false, notifyExpensiveTurn: false } });
    expect(await s.bb.storage.kv.get(`budget:${THREAD}`)).toEqual({ budget: 5 });
    await s.rpc("setBudget", { threadId: THREAD, budget: null });
    expect(await s.bb.storage.kv.get(`budget:${THREAD}`)).toEqual({ budget: null });
    const reset = await s.rpc<Record<string, any>>("setBudget", { threadId: THREAD, budget: "default" });
    expect(reset.budget).toEqual({ amount: 10, source: "setting" });
    expect(await s.bb.storage.kv.get(`budget:${THREAD}`)).toBeUndefined();
    expect(s.signals()).toHaveLength(3);
    await expect(s.rpc("setBudget", { threadId: THREAD, budget: -2 })).rejects.toThrow();
  });
});

describe("alerts", () => {
  // Alerts go out after the reply; a few macrotasks let a quiet case prove it stayed quiet.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it("warns once at 80% and once at 100% of the budget, with the thread's title", async () => {
    const s = await setup({ settings: { threadBudget: 10 }, titles: { [THREAD]: "Refactor the parser" } });
    await s.post(envelope(1, costOf(5)));
    await s.post(envelope(2, costOf(8.1)));
    await s.post(envelope(3, costOf(8.5)));
    await s.post(envelope(4, costOf(10.2)));
    await s.post(envelope(5, costOf(12)));
    await vi.waitFor(() => expect(s.alerts()).toHaveLength(2));
    const [near, over] = s.alerts();
    expect(near).toMatchObject({ kind: "near", threadId: THREAD, title: "“Refactor the parser” is near its budget", body: "$8.10 of the $10 thread budget (81%)." });
    expect(over).toMatchObject({ kind: "over", title: "“Refactor the parser” is over its budget" });
    expect(near?.id).not.toBe(over?.id);
  });

  it("stays quiet on a thread's first report, and with budget alerts off", async () => {
    const first = await setup({ settings: { threadBudget: 10 } });
    await first.post(envelope(1, costOf(12)));
    const off = await setup({ settings: { threadBudget: 10, budgetAlerts: false } });
    await off.post(envelope(1, costOf(5)));
    await off.post(envelope(2, costOf(12)));
    await settle();
    expect(first.alerts()).toEqual([]);
    expect(off.alerts()).toEqual([]);
  });

  it("says when pi stopped a run at the budget, once per stop", async () => {
    const s = await setup({ settings: { threadBudget: 10, budgetAlerts: false }, titles: { [THREAD]: "Big job" } });
    await s.post(envelope(1, costOf(9)));
    await s.post(envelope(2, { ...costOf(10.1), stoppedAt: 1000 }));
    await s.post(envelope(3, { ...costOf(10.1), stoppedAt: 1000 }));
    await vi.waitFor(() => expect(s.alerts()).toHaveLength(1));
    expect(s.alerts()[0]).toMatchObject({ id: `stopped:${THREAD}:1000`, kind: "stopped", title: "Burn stopped “Big job” at its $10 budget" });
  });

  it("nudges after an unusually expensive turn only when that setting is on", async () => {
    const turns = sampleReport().turns;
    const cheap = turns.map((t) => ({ ...t, cost: 0.2, callCosts: [0.2] }));
    const running: Partial<UsageReport> = { turns: [...cheap, { ...turns[3]!, n: 5, cost: 0.1 }], turnCount: 5, running: true };
    const done: Partial<UsageReport> = { turns: [...cheap, { ...turns[3]!, n: 5, cost: 1.5 }], turnCount: 5, running: false };

    // bb says when the turn ends, and each step is looked at as it happens.
    const idle = { thread: makeThreadResponse({ id: THREAD, providerId: "pi", status: "idle" }), lastAssistantText: null };
    const steps = async (t: Awaited<ReturnType<typeof setup>>) => {
      await t.post(envelope(1, running));
      await settle();
      await t.post(envelope(2, done));
      await settle();
      await t.harness.behavior.emitThreadEvent("thread.idle", idle);
      await settle();
      await t.post(envelope(3, done));
    };
    const quiet = await setup({ statuses: { [THREAD]: "active" } });
    await steps(quiet);
    await settle();
    const on = await setup({ settings: { notifyExpensiveTurn: true }, statuses: { [THREAD]: "active" } });
    await steps(on);
    await vi.waitFor(() => expect(on.alerts()).toHaveLength(1));
    expect(on.alerts()[0]).toMatchObject({ id: `expensive:${THREAD}:5`, kind: "expensive", body: "Turn 5 cost $1.50, 7.5 times the thread's median turn." });
    expect(quiet.alerts()).toEqual([]);
  });

  it("alerts on a thread that never reported as its log grows, from the second sighting on", async () => {
    const s = await setup({ settings: { threadBudget: 10 }, titles: { [THREAD]: "Quiet worker" }, logs: { [THREAD]: [user(), assistant(7)] } });
    await s.usage();
    await s.spend(THREAD, assistant(0.5));
    await vi.waitFor(() => expect(s.signals()).toHaveLength(1));
    await s.spend(THREAD, assistant(1));
    await vi.waitFor(() => expect(s.alerts()).toHaveLength(1));
    expect(s.alerts()[0]).toMatchObject({ kind: "near", threadId: THREAD, body: "$8.50 of the $10 thread budget (85%)." });
    expect(s.signals().length).toBeGreaterThanOrEqual(2);
  });

  it("publishes the daily budget alert the Spend module returns", async () => {
    const daily: BurnAlert = { id: "daily:2026-10-18", kind: "daily", threadId: null, title: "Daily budget reached", body: "…", at: 1 };
    const check = vi.spyOn(spendServer, "checkDailyBudget").mockResolvedValueOnce(daily);
    const s = await setup({ settings: { dailyBudget: 50 } });
    await s.post(envelope(1));
    await vi.waitFor(() => expect(s.alerts()).toEqual([daily]));
    expect(await check.mock.calls[0]?.[0].dailyBudget()).toBe(50);
  });
});

describe("costs, overBudget and family", () => {
  it("adds up a thread and its reported descendants", async () => {
    const s = await setup({
      descendants: { [THREAD]: [CHILD, GRANDCHILD, "thr_eeeeeeee"] },
      titles: { [CHILD]: "Write chip tests" },
      statuses: { [CHILD]: "active" },
    });
    await s.post(envelope(1, { ...costOf(4.82), calls: 23 }));
    await s.post(envelope(1, { ...costOf(1.1), calls: 14, running: true }, CHILD));
    await s.post(envelope(1, { ...costOf(0.72), calls: 9 }, GRANDCHILD));
    const { family, title } = await s.usage();
    expect(title).toBeNull();
    expect(family.total).toBeCloseTo(6.64);
    expect(family.calls).toBe(46);
    expect(family.estimated).toBe(false);
    expect(family.children).toEqual([
      { threadId: CHILD, title: "Write chip tests", cost: 1.1, calls: 14, running: true, model: "p/claude-opus", estimated: false },
      { threadId: GRANDCHILD, title: "Untitled thread", cost: 0.72, calls: 9, running: false, model: "p/claude-opus", estimated: false },
    ]);
  });

  it("keeps full child counts and totals when the detail rows are capped", async () => {
    const reporting = Array.from({ length: 60 }, (_, i) => `thr_${String(i).padStart(8, "0")}`);
    const missing = Array.from({ length: 55 }, (_, i) => `thr_${String(i + 60).padStart(8, "0")}`);
    const s = await setup({
      descendants: { [THREAD]: [...reporting.slice(0, -1), ...missing] },
      owners: { [reporting[0]!]: THREAD, [reporting.at(-1)!]: THREAD },
      logs: Object.fromEntries([
        [THREAD, [user(), assistant(1)]],
        ...reporting.map((id, i) => [id, [user(), assistant(i + 1)]]),
      ]),
    });
    const { family } = await s.usage();
    expect(family.total).toBe(1831);
    expect(family.calls).toBe(61);
    expect(family.children.map((child: { threadId: string }) => child.threadId)).toEqual(reporting.slice(10).reverse());
    expect(family).toMatchObject({ childCount: 115, reportedChildCount: 60 });
  });

  it("answers costs per thread with its family total, budget and state", async () => {
    const s = await setup({ settings: { threadBudget: 10 }, descendants: { [THREAD]: [CHILD] } });
    await s.post(envelope(1, costOf(4.82)));
    await s.post(envelope(1, costOf(1.82), CHILD));
    await s.rpc("setBudget", { threadId: CHILD, budget: 2 });
    const { threads } = await s.rpc<{ threads: Record<string, unknown>[] }>("costs", { threadIds: [THREAD, CHILD, "thr_ffffffff"] });
    expect(threads).toEqual([
      { threadId: THREAD, cost: 4.82, label: "$4.82", familyCost: expect.closeTo(6.64), budget: { amount: 10, source: "setting" }, state: "ok", estimated: false },
      { threadId: CHILD, cost: 1.82, label: "$1.82", familyCost: null, budget: { amount: 2, source: "thread" }, state: "near", estimated: false },
      { threadId: "thr_ffffffff", cost: null, label: null, familyCost: null, budget: { amount: 10, source: "setting" }, state: "ok", estimated: false },
    ]);
    await expect(s.rpc("costs", { threadIds: [] })).rejects.toThrow();
  });

  it("lists threads over budget that never reported, from their logs", async () => {
    const s = await setup({
      settings: { threadBudget: 10 },
      logs: { [CHILD]: [user(), assistant(12)] },
      listed: [{ id: CHILD, providerId: "pi", updatedAt: Date.now(), deletedAt: null }],
    });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [{ threadId: CHILD, cost: 12, budget: 10, estimated: false }] });
  });

  it("lists every stored thread over its budget", async () => {
    const s = await setup({ settings: { threadBudget: 10 } });
    await s.post(envelope(1, costOf(12.4)));
    await s.post(envelope(1, costOf(3), CHILD));
    await s.post(envelope(1, costOf(30), GRANDCHILD));
    await s.rpc("setBudget", { threadId: GRANDCHILD, budget: null });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [{ threadId: THREAD, cost: 12.4, budget: 10, estimated: false }] });
  });

  it("marks a family, a cost row and an over-budget row that include a list-price estimate", async () => {
    const s = await setup({
      settings: { threadBudget: 0.01 },
      providers: { [CHILD]: "codex" },
      descendants: { [THREAD]: [CHILD] },
      events: [requestEvent(CHILD, "go", "gpt-5.5"), usageEvent(CHILD, CODEX_1)],
      listed: [{ id: CHILD, providerId: "codex", updatedAt: Date.now(), deletedAt: null }],
    });
    await s.post(envelope(1, costOf(4.82)));
    const { family } = await s.usage();
    expect(family.estimated).toBe(true);
    expect(family.children).toEqual([expect.objectContaining({ threadId: CHILD, estimated: true })]);
    const { threads } = await s.rpc<{ threads: Record<string, unknown>[] }>("costs", { threadIds: [THREAD, CHILD] });
    expect(threads.map((t) => [t.label, t.estimated])).toEqual([
      ["$4.82", true],
      ["~$0.05", true],
    ]);
    const over = await s.rpc<{ threads: { threadId: string; estimated: boolean }[] }>("overBudget", {});
    expect(over.threads.map((t) => [t.threadId, t.estimated]).sort()).toEqual([
      [THREAD, false],
      [CHILD, true],
    ]);
  });

  it("reads the session log of a thread or child that never reported", async () => {
    const s = await setup({
      descendants: { [THREAD]: [CHILD, GRANDCHILD] },
      titles: { [GRANDCHILD]: "Kevin" },
      logs: { [THREAD]: [user("hi"), assistant(1.5)], [GRANDCHILD]: [user("build it"), assistant(2), toolResult(0.5), assistant(3)] },
    });
    await s.post(envelope(1, { ...costOf(1.1), calls: 14 }, CHILD));
    const got = await s.usage();
    expect(got).toMatchObject({ source: "log", reportedAt: LOG_MTIME });
    expect(got.report.cost.total).toBeCloseTo(1.5);
    expect(got.family.total).toBeCloseTo(1.5 + 1.1 + 5.5);
    expect(got.family.children.map((c: { title: string }) => c.title)).toEqual(["Kevin", "Untitled thread"]);
    const { threads } = await s.rpc<{ threads: { familyCost: number }[] }>("costs", { threadIds: [THREAD] });
    expect(threads[0]?.familyCost).toBeCloseTo(8.1);
    expect((await s.usage(CHILD)).source).toBe("pi");
  });

  it("counts threads of every provider that never reported on the Burn page, and skips deleted ones", async () => {
    const today = (entry: { timestamp: string }) => ({ ...entry, timestamp: new Date().toISOString() });
    const s = await setup({
      logs: { [CHILD]: [today(user("hi")), today(assistant(3))], [GRANDCHILD]: [today(user()), today(assistant(5))] },
      listed: [
        { id: CHILD, providerId: "pi", updatedAt: Date.now(), deletedAt: null },
        { id: GRANDCHILD, providerId: "pi", updatedAt: Date.now(), deletedAt: Date.now() },
        { id: "thr_eeeeeeee", providerId: "codex", updatedAt: Date.now(), deletedAt: null },
      ],
    });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.post(envelope(1, { ...costOf(2), days: [dayRow(dayKey(Date.now()), 2, {}, 1)] }));
    const spend = await s.rpc<{ total: number; threadCount: number }>("spend", { range: "today", projectId: null });
    expect(spend.threadCount).toBe(2);
    expect(spend.total).toBeCloseTo(5);
  });

  it("counts a Codex thread beside a pi one on the Burn page and against the daily budget", async () => {
    const today = (entry: { timestamp: string }) => ({ ...entry, timestamp: new Date().toISOString() });
    const CODEX = "thr_eeeeeeee";
    const s = await setup({
      settings: { dailyBudget: 3.01 },
      providers: { [CODEX]: "codex" },
      logs: { [CHILD]: [today(user("hi")), today(assistant(3))] },
      listed: [
        { id: CHILD, providerId: "pi", updatedAt: Date.now(), deletedAt: null },
        { id: CODEX, providerId: "codex", updatedAt: Date.now(), deletedAt: null },
      ],
    });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.record(CODEX, requestEvent(CODEX, "go", "gpt-5.5"), usageEvent(CODEX, CODEX_1));
    await vi.waitFor(() => expect(s.alerts().map((a) => a.kind)).toEqual(["daily"]));
    expect(s.alerts()[0]?.body).toContain("across 2 threads today");
    const spend = await s.rpc<{ total: number; threadCount: number }>("spend", { range: "today", projectId: null });
    expect(spend.threadCount).toBe(2);
    expect(spend.total).toBeCloseTo(3.053, 9);
    expect(await s.usage(CODEX)).toMatchObject({ source: "events", report: { estimated: true, calls: 1 } });
  });

  it("takes the figures from the log over a report from Burn 0.1, which has no prompts or days", async () => {
    const s = await setup({ logs: { [THREAD]: [user("hi"), assistant(2)] } });
    const { turnCount, turns, days, utcDays, running, budget, stoppedAt, ...rest } = sampleReport(costOf(9));
    await s.post({ threadId: THREAD, sentAt: 1, report: { ...rest, version: 1, series: [] } });
    const got = await s.usage();
    expect(got.report).toMatchObject({ turnCount: 1, calls: 1 });
    expect(got.report.cost.total).toBeCloseTo(2);
  });

  it("takes every figure from the log and only the budget, stop and context from pi's report", async () => {
    const s = await setup({ logs: { [THREAD]: [user("hi"), assistant(1.5)] } });
    const context = { tokens: 5, window: 10, percent: 50 };
    await s.post(envelope(1, { ...costOf(9), calls: 40, budget: 6, stoppedAt: 1000, context, running: true }));
    const got = await s.usage();
    expect(got).toMatchObject({ source: "pi", budget: { amount: 6, source: "pi" } });
    expect(got.report).toMatchObject({ calls: 1, budget: 6, stoppedAt: 1000, context, running: false });
    expect(got.report.cost.total).toBeCloseTo(1.5);
    expect(got.reportedAt).toBeGreaterThan(LOG_MTIME);
  });

  it("says the figures come from the log once pi has not reported for two minutes", async () => {
    const s = await setup({ logs: { [THREAD]: [user("hi"), assistant(1.5)] } });
    await s.post(envelope(1));
    const later = Date.now() + 2 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await s.usage()).source).toBe("log");
  });

  it("counts archived and hidden child threads", async () => {
    const s = await setup();
    await s.usage();
    expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")[0]?.[0]).toMatchObject({ includeArchived: true, includeHidden: true });
  });

  it("still answers when bb cannot list child threads", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "burn" });
    await plugin(bb);
    disposers.push(() => harness.lifecycle.dispose());
    const got = (await harness.behavior.callRpc("usage", { threadId: THREAD })) as Record<string, any>;
    expect(got).toMatchObject({ report: null, title: null, family: { total: 0, calls: 0, children: [] }, policy: QUIET });
    expect(harness.inspection.logEntries.some((e) => e.level === "warn")).toBe(true);
  });
});

describe("what each call reads", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const id = (n: number) => `thr_${String(n).padStart(8, "0")}`;
  const DAY_MS = 86_400_000;
  const row = (threadId: string, over: { updatedAt?: number; archivedAt?: number | null; status?: string } = {}) => ({
    id: threadId,
    providerId: "pi",
    updatedAt: Date.now(),
    deletedAt: null,
    archivedAt: null,
    ...over,
  });

  it("flags only threads the sidebar shows, and reads no archived thread's log", async () => {
    const archived = Array.from({ length: 50 }, (_, n) => id(n));
    const s = await setup({
      settings: { threadBudget: 10 },
      logs: Object.fromEntries([THREAD, ...archived].map((t) => [t, [user(), assistant(12)]])),
      listed: [row(THREAD), ...archived.map((t) => row(t, { archivedAt: Date.now() }))],
    });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [{ threadId: THREAD, cost: 12, budget: 10, estimated: false }] });
    expect(s.hostAsked()).toEqual([THREAD]);
  });

  it("shares one read among identical calls already in flight", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)] } });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const release = s.hold();
    const calls = [s.usage(), s.usage(), s.usage()];
    try {
      await settle();
      expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")).toHaveLength(1);
      expect(s.hostAsked()).toEqual([THREAD]);
    } finally {
      release();
    }
    const answers = await Promise.all(calls);
    expect(answers.map((answer) => answer.report?.cost.total)).toEqual([2, 2, 2]);

    const beforeCosts = s.harness.sdk.callsTo("threads.experimental_listDescendants").length;
    const costRelease = s.hold();
    const costs = [
      s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] }),
      s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] }),
    ];
    try {
      await settle();
      expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")).toHaveLength(beforeCosts + 1);
    } finally {
      costRelease();
    }
    expect((await Promise.all(costs)).map((cost) => cost.threads[0]?.cost)).toEqual([2, 2]);

    const list = vi.spyOn(s.bb.storage.kv, "list");
    await Promise.all([s.rpc("overBudget", {}), s.rpc("overBudget", {}), s.rpc("overBudget", {})]);
    expect(list.mock.calls.filter(([prefix]) => String(prefix).startsWith("report:"))).toHaveLength(1);
  });

  it("answers a repeated cost call from the rows it worked out, and works a row out again once its thread changes", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)] } });
    const cost = async () => (await s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] })).threads[0]?.cost;
    expect(await cost()).toBeCloseTo(2);
    const listed = s.harness.sdk.callsTo("threads.experimental_listDescendants").length;
    expect(await cost()).toBeCloseTo(2);
    expect(await cost()).toBeCloseTo(2);
    expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")).toHaveLength(listed);
    await s.spend(THREAD, assistant(3));
    await vi.waitFor(async () => expect(await cost()).toBeCloseTo(5));
  });

  it("answers a row it held when the call started, even if a change drops it while other rows are worked out", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)], [CHILD]: [user(), assistant(1)] } });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    expect((await s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] })).threads[0]?.cost).toBeCloseTo(2);
    const release = s.hold();
    try {
      const both = s.rpc<{ threads: { threadId: string; cost: number }[] }>("costs", { threadIds: [THREAD, CHILD] });
      await settle();
      // A discount change drops every held row while CHILD's figures are still being read.
      await s.harness.behavior.setSettings({ discount: 20 });
      release();
      const { threads } = await both;
      expect(threads.map((t) => t.threadId)).toEqual([THREAD, CHILD]);
    } finally {
      release();
    }
  });

  it("works the rows out again when the Thread budget setting changes", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)] } });
    const row = async () => (await s.rpc<{ threads: { budget: unknown; state: string }[] }>("costs", { threadIds: [THREAD] })).threads[0];
    expect(await row()).toMatchObject({ budget: null, state: "none" });
    await s.harness.behavior.setSettings({ threadBudget: 1 });
    expect(await row()).toMatchObject({ budget: { amount: 1, source: "setting" }, state: "over" });
  });

  it("does not keep rows worked out while the child listing failed", async () => {
    const s = await setup({ descendants: { [THREAD]: [CHILD] }, logs: { [THREAD]: [user(), assistant(2)], [CHILD]: [user(), assistant(1)] } });
    let failing = true;
    s.harness.inspection.sdk.stub("threads.experimental_listDescendants", async ({ threadIds }: { threadIds: readonly string[] }) => {
      if (failing) throw new Error("bb is busy");
      return { threads: threadIds.map((threadId) => ({ threadId, descendantIds: threadId === THREAD ? [CHILD] : [] })) };
    });
    const family = async () => (await s.rpc<{ threads: { familyCost: number | null }[] }>("costs", { threadIds: [THREAD] })).threads[0]?.familyCost;
    expect(await family()).toBeNull();
    failing = false;
    expect(await family()).toBeCloseTo(3);
  });

  it("reads no figures for the over-budget flags when no thread can have a budget", async () => {
    const others = Array.from({ length: 20 }, (_, n) => id(n));
    const s = await setup({ logs: Object.fromEntries([THREAD, ...others].map((t) => [t, [user(), assistant(1)]])), listed: [row(THREAD), ...others.map((t) => row(t))] });
    expect((await s.rpc<{ threads: unknown[] }>("overBudget", {})).threads).toEqual([]);
    expect(s.hostAsked().filter((t) => others.includes(t))).toEqual([]);
    await s.rpc("setBudget", { threadId: others[3], budget: 0.5 });
    const flagged = await s.rpc<{ threads: { threadId: string }[] }>("overBudget", {});
    expect(flagged.threads.map((t) => t.threadId)).toEqual([others[3]]);
  });

  it("starts a fresh read when figures change while an older read is in flight", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)] } });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const release = s.hold();
    const before = s.usage();
    try {
      await settle();
      expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")).toHaveLength(1);
      // Storing a report invalidates the pass already in flight for that thread.
      await s.post(envelope(1, costOf(1)));
      const after = s.usage();
      await settle();
      expect(s.harness.sdk.callsTo("threads.experimental_listDescendants")).toHaveLength(2);
      release();
      await Promise.all([before, after]);
    } finally {
      release();
    }
  });

  it("answers within a second from the last figures while a host is slow, and signals once the host answers", async () => {
    const s = await setup({ logs: { [THREAD]: [user(), assistant(2)] } });
    const cost = async () => (await s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] })).threads[0]?.cost;
    expect(await cost()).toBeCloseTo(2);
    // The host's worker restarting drops what Burn read there, so the next call asks the host again.
    await s.harness.behavior.experimental_emitHostWorkerExit(HOST);
    s.logs[THREAD]?.push(assistant(3));
    s.mtimes[THREAD] = LOG_MTIME + 1;
    const release = s.hold();
    const before = s.signals().length;
    try {
      const answered = await Promise.race([cost(), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_500))]);
      expect(answered).toBeCloseTo(2);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(s.signals().slice(before)).toContainEqual({ channel: "usage", payload: { threadId: THREAD } }));
    expect(await cost()).toBeCloseTo(5);
  });

  it("checks the daily budget over threads active since yesterday, not every thread that ever reported", async () => {
    const weekAgo = Date.now() - 7 * DAY_MS;
    const old = Array.from({ length: 50 }, (_, n) => id(n));
    const running = id(99);
    const s = await setup({
      settings: { dailyBudget: 100 },
      logs: Object.fromEntries([...old, running].map((t) => [t, [user(), assistant(1)]])),
      listed: [row(THREAD), ...old.map((t) => row(t, { updatedAt: weekAgo })), row(running, { updatedAt: weekAgo, status: "active" })],
    });
    for (const t of old) await s.bb.storage.kv.set(`report:${t}`, { report: sampleReport(), sentAt: 1, at: weekAgo });
    const check = vi.spyOn(spendServer, "checkDailyBudget");
    const get = vi.spyOn(s.bb.storage.kv, "get");
    await s.post(envelope(1, costOf(2)));
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    await check.mock.results[0]?.value;
    const read = new Set(get.mock.calls.map(([key]) => String(key).slice(String(key).indexOf(":") + 1)));
    expect(old.filter((t) => read.has(t))).toEqual([]);
    expect(s.hostAsked().filter((t) => old.includes(t))).toEqual([]);
    expect(s.hostAsked()).toContain(running);
  });

  it("checks the daily budget once for a burst of changes", async () => {
    const check = vi.spyOn(spendServer, "checkDailyBudget");
    const s = await setup({ settings: { dailyBudget: 100 } });
    for (let n = 1; n <= 5; n++) await s.post(envelope(n, costOf(n)));
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("budgets including child threads", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const family = () => ({
    settings: { stopAtBudget: true },
    parents: { [CHILD]: THREAD, [GRANDCHILD]: CHILD },
    descendants: { [THREAD]: [CHILD, GRANDCHILD], [CHILD]: [GRANDCHILD] },
    statuses: { [THREAD]: "active" as const, [CHILD]: "active" as const, [GRANDCHILD]: "idle" as const },
    logs: { [THREAD]: [user(), assistant(2)], [CHILD]: [user(), assistant(3)], [GRANDCHILD]: [user(), assistant(1)] },
  });

  it("does not treat a delayed initial family read as new spending", async () => {
    const s = await setup(family());
    const release = s.hold();
    const reading = s.usage();
    await vi.waitFor(() => expect(s.hostAsked()).toContain(CHILD));
    const saved = s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    await new Promise(resolve => setTimeout(resolve, 1100));
    release();
    await Promise.all([saved, reading]);
    await settle();
    expect(s.stops()).toEqual([]);
    expect(s.alerts()).toEqual([]);
    expect((await s.usage()).family.total).toBe(6);
  });

  it("does not stop a restored family when an uncached historical child report arrives late", async () => {
    const s = await setup({
      ...family(),
      budgets: { [THREAD]: { budget: 5, includeChildren: true } },
      reports: { [THREAD]: { report: sampleReport(costOf(2)), sentAt: 1, at: Date.now() } },
    });
    const release = s.hold();
    await s.harness.behavior.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: THREAD, providerId: "pi", status: "active" }) });
    await vi.waitFor(() => expect(s.hostAsked()).toContain(CHILD));
    await new Promise(resolve => setTimeout(resolve, 1100));
    const beforeRelease = s.signals().length;
    release();
    await vi.waitFor(() => expect(s.signals().length).toBeGreaterThan(beforeRelease));
    expect(s.stops()).toEqual([]);
    expect(s.alerts()).toEqual([]);
    expect((await s.usage()).family.total).toBe(6);
  });

  it("retains child tracking during a cold sidebar read beyond the budget cache capacity", async () => {
    const listed = [THREAD, CHILD, ...Array.from({ length: 500 }, (_, n) => `thr_extra${String(n).padStart(4, "0")}`)]
      .map(id => ({ id, providerId: "pi", updatedAt: Date.now(), deletedAt: null }));
    const stored = (total: number) => ({ report: sampleReport(costOf(total)), sentAt: 1, at: Date.now() });
    const s = await setup({
      listed, descendants: { [THREAD]: [CHILD] },
      budgets: { [THREAD]: { budget: 5, includeChildren: true } },
      reports: { [THREAD]: stored(1), [CHILD]: stored(5) },
    });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [{ threadId: THREAD, cost: 6, budget: 5, estimated: false }] });
  });

  it("batches descendant reads when more than 200 shared budgets are listed", async () => {
    const ids = Array.from({ length: 201 }, (_, n) => `thr_budget${String(n).padStart(4, "0")}`);
    const s = await setup({
      listed: ids.map(id => ({ id, providerId: "pi", updatedAt: Date.now(), deletedAt: null })),
      budgets: Object.fromEntries(ids.map(id => [id, { budget: 5, includeChildren: true }])),
    });
    s.harness.sdk.stub("threads.experimental_listDescendants", async ({ threadIds }: { threadIds: readonly string[] }) => {
      if (threadIds.length > 200) throw new Error("At most 200 thread IDs per request");
      return { threads: threadIds.map(threadId => ({ threadId, descendantIds: [] })) };
    });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [] });
    expect(s.harness.inspection.sdk.callsTo("threads.experimental_listDescendants").map(([args]) => (args as { threadIds: string[] }).threadIds.length)).toEqual([200, 1]);
  });

  it("persists the opt-in, preserves it when only the amount changes, and clears it with default", async () => {
    const s = await setup(family());
    const saved = await s.rpc("setBudget", { threadId: THREAD, budget: 10, includeChildren: true });
    expect(saved).toMatchObject({ budget: { amount: 10, includeChildren: true }, policy: { includeChildren: true } });
    expect(await s.bb.storage.kv.get(`budget:${THREAD}`)).toEqual({ budget: 10, includeChildren: true });
    await s.rpc("setBudget", { threadId: THREAD, budget: 12 });
    expect((await s.usage()).budget).toMatchObject({ amount: 12, includeChildren: true });
    await s.rpc("setBudget", { threadId: THREAD, budget: "default" });
    expect((await s.usage()).budget).toBeNull();
  });

  it("restores the opt-in after a plugin reload and leaves legacy budgets thread-only", async () => {
    const s = await setup(family());
    await s.rpc("setBudget", { threadId: THREAD, budget: 10, includeChildren: true });
    await s.rpc("setBudget", { threadId: CHILD, budget: 4 });
    const reloaded = await s.harness.lifecycle.reload(plugin);
    disposers.push(() => reloaded.harness.lifecycle.dispose());
    const usage = (threadId: string) => reloaded.harness.behavior.callRpc("usage", { threadId }) as Promise<{ budget: unknown }>;
    expect((await usage(THREAD)).budget).toMatchObject({ amount: 10, includeChildren: true });
    expect((await usage(CHILD)).budget).toEqual({ amount: 4, source: "thread" });
  });

  it("does not count overlapping descendant and workflow-owner paths twice", async () => {
    const opts = family();
    const s = await setup({ ...opts, owners: { [CHILD]: THREAD, [GRANDCHILD]: THREAD } });
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    expect((await s.usage()).family.total).toBe(6);
    expect(await s.rpc("overBudget", {})).toMatchObject({ threads: [{ threadId: THREAD, cost: 6 }] });
  });

  it("reports a shared budget on the Burn page without double-counting spend", async () => {
    const stamped = <T extends { timestamp: string }>(entry: T): T => ({ ...entry, timestamp: new Date().toISOString() });
    const s = await setup({ ...family(), logs: { [THREAD]: [stamped(user()), stamped(assistant(2))], [CHILD]: [stamped(user()), stamped(assistant(4))] } });
    s.harness.sdk.stub("projects.list", async () => []);
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    expect(await s.rpc("spend", { range: "today", projectId: null })).toMatchObject({ total: 6, overBudgetCount: 1, threads: expect.arrayContaining([expect.objectContaining({ threadId: THREAD, budgetCost: 6 })]) });
  });

  it("uses family spending in cost rows and sidebar flags only after opting in", async () => {
    const s = await setup(family());
    await s.rpc("setBudget", { threadId: THREAD, budget: 5 });
    expect(await s.rpc("costs", { threadIds: [THREAD] })).toMatchObject({ threads: [{ cost: 2, familyCost: 6, state: "ok" }] });
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    expect(await s.rpc("costs", { threadIds: [THREAD] })).toMatchObject({ threads: [{ cost: 2, familyCost: 6, state: "over" }] });
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [{ threadId: THREAD, cost: 6, budget: 5, estimated: false }] });
    expect(s.stops()).toEqual([]);
  });

  it("stops the running family once when a grandchild crosses the shared budget, even with fresh pi reports", async () => {
    const s = await setup(family());
    await s.post(envelope(1, costOf(2)));
    await s.post(envelope(1, costOf(3), CHILD));
    await settle();
    await s.rpc("setBudget", { threadId: THREAD, budget: 10, includeChildren: true });
    await s.spend(GRANDCHILD, assistant(3));
    await vi.waitFor(() => expect(s.alerts().some(a => a.kind === "near" && a.threadId === THREAD)).toBe(true));
    await s.spend(GRANDCHILD, assistant(2));
    await vi.waitFor(() => expect(s.stops()).toHaveLength(2));
    expect(s.stops()).toEqual([[{ threadId: THREAD }], [{ threadId: CHILD }]]);
    await s.spend(GRANDCHILD, assistant(2));
    await settle();
    expect(s.stops()).toHaveLength(2);
    expect(s.parentNotices()).toEqual([]);
    expect(s.alerts().filter(a => a.kind === "over" && a.threadId === THREAD)).toHaveLength(1);
  });

  it("stops a workflow-owned worker and notifies its idle owner when the shared cap is reached", async () => {
    const opts = family();
    const s = await setup({ ...opts, parents: {}, owners: { [CHILD]: THREAD }, descendants: {}, statuses: { [THREAD]: "idle", [CHILD]: "active" } });
    await s.rpc("setBudget", { threadId: THREAD, budget: 6, includeChildren: true });
    await s.spend(CHILD, assistant(2));
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[{
      threadId: THREAD,
      mode: "steer-if-active",
      input: [{ type: "text", text: `[Burn] Stopped child thread ${CHILD} because the $6 shared budget on ${THREAD} was reached.`, mentions: [] }],
    }]]));
    expect(s.stops()).toEqual([[{ threadId: CHILD }]]);
    expect(s.alerts().some(a => a.kind === "over" && a.threadId === THREAD)).toBe(true);
  });

  it("warns without stopping when stopping is disabled, and does not share by default", async () => {
    for (const includeChildren of [false, true]) {
      const s = await setup({ ...family(), settings: { stopAtBudget: false } });
      await s.rpc("setBudget", { threadId: THREAD, budget: 7, includeChildren });
      await s.spend(CHILD, assistant(3));
      await settle();
      expect(s.stops()).toEqual([]);
      expect(s.alerts().some(a => a.kind === "over" && a.threadId === THREAD)).toBe(includeChildren);
    }
  });

  it("observes child-only pi reports and notifies the parent even without host logs", async () => {
    const s = await setup({ ...family(), logs: {} });
    await s.post(envelope(1, costOf(2)));
    await s.post(envelope(1, costOf(3), CHILD));
    await settle();
    await s.rpc("setBudget", { threadId: THREAD, budget: 6, includeChildren: true });
    const before = s.signals().filter(sig => (sig.payload as { threadId: string }).threadId === THREAD).length;
    await s.post(envelope(2, costOf(4), CHILD));
    await vi.waitFor(() => expect(s.stops()).toHaveLength(2));
    expect(s.signals().filter(sig => (sig.payload as { threadId: string }).threadId === THREAD).length).toBeGreaterThan(before);
    expect((await s.usage()).family.total).toBe(6);
  });

  it("does not stop the same member twice when nested budgets cross together", async () => {
    const s = await setup(family());
    await s.rpc("setBudget", { threadId: CHILD, budget: 6, includeChildren: true });
    await s.rpc("setBudget", { threadId: THREAD, budget: 8, includeChildren: true });
    await s.spend(GRANDCHILD, assistant(3));
    await vi.waitFor(() => expect(s.alerts().filter(a => a.kind === "over")).toHaveLength(2));
    expect(s.stops()).toHaveLength(2);
  });

  it("does not treat changing discounts as new family spending", async () => {
    const s = await setup({ ...family(), settings: { stopAtBudget: true, discount: 50 } });
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    await s.harness.behavior.setSettings({ discount: 0 });
    await s.spend(CHILD);
    await settle();
    expect(s.stops()).toEqual([]);
    expect(s.alerts().filter(a => a.threadId === THREAD)).toEqual([]);
  });

  it("accounts for children even before the parent has made a model call", async () => {
    const s = await setup({ ...family(), logs: { [CHILD]: [user(), assistant(3)] } });
    await s.rpc("setBudget", { threadId: THREAD, budget: 5, includeChildren: true });
    await s.spend(CHILD, assistant(3));
    await vi.waitFor(() => expect(s.stops()).toHaveLength(2));
    expect(await s.rpc("overBudget", {})).toMatchObject({ threads: [{ threadId: THREAD, cost: 6 }] });
  });
});

describe("BB stops at budget", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const logs = () => ({ [THREAD]: [user(), assistant(9)] });
  const ON = { threadBudget: 10, stopAtBudget: true };

  /** Sees the thread once, as bb's thread.active does, then spends `costs` one call at a time. */
  async function run(s: Awaited<ReturnType<typeof setup>>, ...costs: number[]) {
    await s.harness.behavior.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: THREAD, providerId: "pi", status: "active" }) });
    await settle();
    for (const cost of costs) {
      await s.spend(THREAD, assistant(cost));
      await settle();
    }
  }

  it("never stops a thread with the default settings", async () => {
    const s = await setup({ settings: { threadBudget: 10 }, statuses: { [THREAD]: "active" }, logs: logs() });
    await run(s, 2, 5);
    expect(s.stops()).toEqual([]);
    expect(SETTINGS.stopAtBudget.default).toBe(false);
  });

  it("stops the running thread once, on the change that crosses its budget, and says so", async () => {
    const s = await setup({ settings: ON, statuses: { [THREAD]: "active" }, titles: { [THREAD]: "Big job" }, logs: logs() });
    await run(s, 0.5, 1, 2);
    await vi.waitFor(() => expect(s.stops()).toHaveLength(1));
    await settle();
    expect(s.stops()).toEqual([[{ threadId: THREAD }]]);
    const record = await s.bb.storage.kv.get<{ at: number }>(`stopped:${THREAD}`);
    expect(record).toEqual({ at: expect.any(Number) });
    const stopped = s.alerts().filter((a) => a.kind === "stopped");
    expect(stopped).toEqual([expect.objectContaining({ id: `stopped:${THREAD}:${record?.at}`, title: "Burn stopped “Big job” at its $10 budget" })]);
    expect((await s.usage()).report.stoppedAt).toBe(record?.at);
    expect(s.parentNotices()).toEqual([]);
  });

  const child = (opts: Options = {}) => setup({
    settings: { ...ON, budgetAlerts: false },
    parents: { [CHILD]: THREAD },
    owners: { [CHILD]: GRANDCHILD },
    statuses: { [CHILD]: "active", [THREAD]: "active" },
    ...opts,
  });
  async function childCrosses(s: Awaited<ReturnType<typeof setup>>) {
    await s.post(envelope(1, costOf(9), CHILD));
    await s.post(envelope(2, costOf(10), CHILD));
  }

  it("sends one 90% warning and one stop notice to the parent, even with budget alerts off", async () => {
    const s = await child();
    await s.post(envelope(1, costOf(8.9), CHILD));
    await s.post(envelope(2, costOf(9), CHILD));
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[{
      threadId: THREAD,
      mode: "steer-if-active",
      input: [{ type: "text", text: `[Burn] Child thread ${CHILD} reached 90% of its $10 budget.`, mentions: [] }],
    }]]));
    expect(s.stops()).toEqual([]);

    await s.post(envelope(3, costOf(9.5), CHILD));
    await s.post(envelope(4, costOf(10), CHILD));
    await s.post(envelope(5, costOf(11), CHILD));
    await vi.waitFor(() => expect(s.stops()).toEqual([[{ threadId: CHILD }]]));
    await settle();
    expect(s.parentNotices()).toHaveLength(2);
    expect(s.parentNotices()[1]?.[0]).toMatchObject({
      threadId: THREAD,
      input: [{ text: `[Burn] Stopped child thread ${CHILD} because its $10 budget was reached.` }],
    });
  });

  it("uses the current configured percentage for the early warning", async () => {
    const s = await child();
    await s.harness.behavior.setSettings({ parentBudgetWarningPercent: 75 });
    await s.post(envelope(1, costOf(7), CHILD));
    await s.post(envelope(2, costOf(7.5), CHILD));
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[expect.objectContaining({
      threadId: THREAD,
      input: [expect.objectContaining({ text: `[Burn] Child thread ${CHILD} reached 75% of its $10 budget.` })],
    })]]));
  });

  it("warns at exactly 90% for a fractional dollar budget", async () => {
    const s = await child({ settings: { threadBudget: 0.1 } });
    await s.post(envelope(1, costOf(0.08999), CHILD));
    await s.post(envelope(2, costOf(0.09), CHILD));
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[expect.objectContaining({
      threadId: THREAD,
      input: [expect.objectContaining({ text: `[Burn] Child thread ${CHILD} reached 90% of its $0.10 budget.` })],
    })]]));
  });

  it("delivers the warning before the stop notice without waiting to stop the child", async () => {
    const s = await child();
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    s.harness.inspection.sdk.stub("threads.send", async () => {
      await held;
      return { ok: true as const, delivery: "sent" as const };
    });
    try {
      await s.post(envelope(1, costOf(8), CHILD));
      await s.post(envelope(2, costOf(9), CHILD));
      await vi.waitFor(() => expect(s.parentNotices()).toHaveLength(1));
      const before = s.signals().length;
      await s.post(envelope(3, costOf(10), CHILD));
      await vi.waitFor(() => expect(s.alerts().map(a => a.kind)).toEqual(["stopped"]));
      await vi.waitFor(() => expect(s.signals().length).toBeGreaterThan(before + 1));
      expect(s.parentNotices()).toHaveLength(1);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(s.parentNotices()).toHaveLength(2));
  });

  it("only reports the limit when a call crosses both thresholds and stopping is off", async () => {
    const s = await child({ settings: { threadBudget: 10 } });
    await s.post(envelope(1, costOf(8), CHILD));
    await s.post(envelope(2, costOf(11), CHILD));
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[{
      threadId: THREAD,
      mode: "steer-if-active",
      input: [{ type: "text", text: `[Burn] Child thread ${CHILD} reached its $10 budget.`, mentions: [] }],
    }]]));
    expect(s.stops()).toEqual([]);
  });

  it("notifies the immediate parent once when a child stops, even with budget alerts off", async () => {
    const s = await child({ parentNotifications: { [CHILD]: "stuck" } });
    await childCrosses(s);
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[{
      threadId: THREAD,
      mode: "steer-if-active",
      input: [{ type: "text", text: `[Burn] Stopped child thread ${CHILD} because its $10 budget was reached.`, mentions: [] }],
    }]]));
    await s.post(envelope(3, costOf(11), CHILD));
    await settle();
    expect(s.stops()).toEqual([[{ threadId: CHILD }]]);
    expect(s.parentNotices()).toHaveLength(1);
    expect(s.alerts().map(a => a.kind)).toEqual(["stopped"]);
  });

  it.each<Options>([
    { parentNotifications: { [CHILD]: "off" } },
    { archived: new Set([THREAD]) },
    { deleted: new Set([THREAD]) },
  ])("stops the child without sending to an opted-out or unavailable parent (%j)", async opts => {
    const s = await child(opts);
    await childCrosses(s);
    await vi.waitFor(() => expect(s.alerts().map(a => a.kind)).toEqual(["stopped"]));
    await settle();
    expect(s.parentNotices()).toEqual([]);
  });

  it("reports only the threshold crossing when BB rejects the stop", async () => {
    const s = await child({ settings: ON });
    s.harness.inspection.sdk.stub("threads.stop", async () => { throw new Error("stop rejected"); });
    await childCrosses(s);
    await vi.waitFor(() => expect(s.parentNotices()).toEqual([[{
      threadId: THREAD,
      mode: "steer-if-active",
      input: [{ type: "text", text: `[Burn] Child thread ${CHILD} reached its $10 budget.`, mentions: [] }],
    }]]));
    expect(s.stops()).toEqual([[{ threadId: CHILD }]]);
    expect(s.alerts().map(a => a.kind)).toEqual(["over"]);
  });

  it("keeps the stop and its alert if the parent notice fails", async () => {
    const s = await child({ settings: ON });
    s.harness.inspection.sdk.stub("threads.send", async () => { throw new Error("notice rejected"); });
    await childCrosses(s);
    await vi.waitFor(() => expect(s.harness.inspection.logEntries).toContainEqual(expect.objectContaining({
      level: "warn", message: expect.stringContaining("notice rejected"),
    })));
    expect(s.stops()).toEqual([[{ threadId: CHILD }]]);
    expect(s.alerts().map(a => a.kind)).toEqual(["stopped", "over"]);
    expect(await s.bb.storage.kv.get(`stopped:${CHILD}`)).toEqual({ at: expect.any(Number) });
  });

  it("never stops on the first sighting, even of a thread already over its budget", async () => {
    const s = await setup({ settings: ON, statuses: { [THREAD]: "active" }, logs: { [THREAD]: [user(), assistant(12)] } });
    await run(s);
    await s.usage();
    expect(s.stops()).toEqual([]);
  });

  it("stops a fresh legacy Pi reporter once at the discounted crossing, not at the raw crossing", async () => {
    const s = await setup({
      settings: { threadBudget: 5, discount: 50, stopAtBudget: true },
      statuses: { [THREAD]: "active" }, logs: { [THREAD]: [user(), assistant(4)] },
    });
    await s.post(envelope(1, costOf(4)));
    await settle();
    await run(s, 2);
    expect(await s.usage()).toMatchObject({ source: "pi", report: { cost: { total: 3 } }, policy: { stopAtBudget: true } });
    expect(await s.rpc("usage", { threadId: THREAD, listPrice: true })).toMatchObject({ report: { cost: { total: 6 } } });
    expect(s.stops()).toEqual([]);

    await s.spend(THREAD, assistant(5));
    await vi.waitFor(() => expect(s.stops()).toHaveLength(1));
    expect(await s.usage()).toMatchObject({ report: { cost: { total: 5.5 } } });
    await s.spend(THREAD, assistant(1));
    await settle();
    expect(s.stops()).toEqual([[{ threadId: THREAD }]]);
    expect((await s.usage()).report).toMatchObject({ cost: { total: 6 }, stoppedAt: expect.any(Number) });
    expect(s.alerts().filter(a => a.kind === "stopped")).toHaveLength(1);
  });

  it.each([false, true])("does not enforce a legacy Pi-only budget when the BB cap is unset or cleared (%s)", async cleared => {
    const s = await setup({
      settings: { stopAtBudget: true, ...(cleared ? { threadBudget: 5 } : {}) },
      statuses: { [THREAD]: "active" }, logs: { [THREAD]: [user(), assistant(4)] },
    });
    if (cleared) await s.rpc("setBudget", { threadId: THREAD, budget: null });
    await s.post(envelope(1, { ...costOf(4), budget: 5 }));
    await settle();
    await run(s, 2);
    expect(await s.usage()).toMatchObject({ budget: { amount: 5, source: "pi" }, policy: { budget: null, stopAtBudget: true } });
    expect(s.stops()).toEqual([]);
  });

  it("stops a thread with a stale legacy Pi report as well", async () => {
    const stale = { report: sampleReport(costOf(9)), sentAt: 1, at: Date.now() - 10 * 60_000 };
    const s = await setup({ settings: ON, statuses: { [THREAD]: "active" }, logs: logs(), reports: { [THREAD]: stale } });
    await run(s, 2);
    await vi.waitFor(() => expect(s.stops()).toHaveLength(1));
  });

  it("stops a Codex thread once when a response crosses its budget, even its first one", async () => {
    const s = await setup({ settings: { threadBudget: 0.05, stopAtBudget: true }, providers: { [THREAD]: "codex" }, statuses: { [THREAD]: "active" } });
    await s.record(THREAD, requestEvent(THREAD, "go", "gpt-5.5"), usageEvent(THREAD, CODEX_1));
    await vi.waitFor(() => expect(s.stops()).toHaveLength(1));
    await s.record(THREAD, usageEvent(THREAD, CODEX_1_2, CODEX_2));
    await settle();
    expect(s.stops()).toEqual([[{ threadId: THREAD }]]);
    expect(s.alerts().map((a) => a.kind).sort()).toEqual(["over", "stopped"]);
  });

  it("alerts a Claude Code thread at its budget but never stops it, since its cost arrives as each turn ends", async () => {
    const s = await setup({ settings: { threadBudget: 0.05, stopAtBudget: true }, providers: { [THREAD]: "claude-code" }, statuses: { [THREAD]: "active" } });
    const turn = totals({ inputTokens: 100, cacheReadInputTokens: 40_000, cacheWriteInputTokens: 10_000, cachedInputTokens: 50_000, outputTokens: 1000, totalTokens: 51_100 });
    await s.record(THREAD, requestEvent(THREAD, "go", "claude-opus-5-5"), usageEvent(THREAD, turn));
    await vi.waitFor(() => expect(s.alerts().map((a) => a.kind)).toEqual(["over"]));
    await settle();
    expect(s.stops()).toEqual([]);
  });

  it("never stops a Codex thread with the default settings, and only sets a baseline for one from before Burn loaded", async () => {
    const earlier = Date.now() - 60_000;
    const old = "thr_ffffffff";
    const s = await setup({
      settings: { threadBudget: 0.05 },
      providers: { [THREAD]: "codex", [old]: "codex" },
      statuses: { [THREAD]: "active", [old]: "active" },
      events: [requestEvent(old, "go", "gpt-5.5"), usageEvent(old, CODEX_1), usageEvent(old, CODEX_1_2, CODEX_2)].map((e) => ({ ...e, createdAt: earlier })),
    });
    await s.record(THREAD, requestEvent(THREAD, "go", "gpt-5.5"), usageEvent(THREAD, CODEX_1));
    await s.record(old);
    await vi.waitFor(() => expect(s.alerts()).toHaveLength(1));
    await settle();
    expect(s.alerts()[0]).toMatchObject({ kind: "over", threadId: THREAD });
    expect(s.stops()).toEqual([]);
  });

  it("never stops a thread bb does not say is working", async () => {
    const s = await setup({ settings: ON, logs: logs() });
    await s.usage();
    await s.spend(THREAD, assistant(0.5));
    await settle();
    await s.spend(THREAD, assistant(2));
    await settle();
    expect(s.stops()).toEqual([]);
  });
});

describe("discounts", () => {
  const today = (entry: { timestamp: string }) => ({ ...entry, timestamp: new Date().toISOString() });

  it("prices every answer with the discount, and usage at list price when asked", async () => {
    const s = await setup({
      settings: { discount: 50, threadBudget: 3 },
      logs: { [THREAD]: [today(user("hi")), today(assistant(4))] },
      listed: [{ id: THREAD, providerId: "pi", updatedAt: Date.now(), deletedAt: null }],
    });
    s.harness.sdk.stub("projects.list", async () => []);
    expect((await s.usage()).report.cost.total).toBeCloseTo(2);
    const atList = await s.rpc<Record<string, any>>("usage", { threadId: THREAD, listPrice: true });
    expect(atList.report.cost.total).toBeCloseTo(4);
    const { threads } = await s.rpc<{ threads: { cost: number }[] }>("costs", { threadIds: [THREAD] });
    expect(threads[0]?.cost).toBeCloseTo(2);
    const spend = await s.rpc<{ total: number }>("spend", { range: "today", projectId: null });
    expect(spend.total).toBeCloseTo(2);
    expect(await s.rpc("overBudget", {})).toEqual({ threads: [] });
  });

  it("answers the Burn page at list price when asked, leaving budgets out", async () => {
    const s = await setup({
      settings: { discount: 50, threadBudget: 3, dailyBudget: 3 },
      logs: { [THREAD]: [today(user("hi")), today(assistant(4))] },
      listed: [{ id: THREAD, providerId: "pi", updatedAt: Date.now(), deletedAt: null }],
    });
    s.harness.sdk.stub("projects.list", async () => []);
    type Spend = { total: number; listPrice: boolean; dailyBudget: number | null; overBudgetCount: number; threads: { budget: number | null }[] };
    const discounted = await s.rpc<Spend>("spend", { range: "today", projectId: null });
    expect(discounted).toMatchObject({ listPrice: false, dailyBudget: 3 });
    expect(discounted.total).toBeCloseTo(2);
    expect(discounted.threads[0]?.budget).toBe(3);
    const atList = await s.rpc<Spend>("spend", { range: "today", projectId: null, listPrice: true });
    expect(atList).toMatchObject({ listPrice: true, dailyBudget: null, overBudgetCount: 0 });
    expect(atList.total).toBeCloseTo(4);
    expect(atList.threads[0]?.budget).toBeNull();
  });

  it("discounts a report pi sent for a thread with no log", async () => {
    const s = await setup({ settings: { discount: 50 } });
    await s.post(envelope(1, costOf(4)));
    expect((await s.usage()).report.cost.total).toBeCloseTo(2);
  });

  /** One look at THREAD: its host says its log changed, and the look is done once THREAD's usage signal goes out. */
  async function look(s: Awaited<ReturnType<typeof setup>>, ...entries: unknown[]) {
    const signalled = () => s.signals().filter((sig) => (sig.payload as { threadId?: string }).threadId === THREAD).length;
    const before = signalled();
    await s.spend(THREAD, ...entries);
    await vi.waitFor(() => expect(signalled()).toBe(before + 1));
  }

  /** The baseline look, before which a thread from before the plugin loaded fires nothing. */
  async function firstLook(s: Awaited<ReturnType<typeof setup>>) {
    await s.usage();
    await look(s);
  }

  /** A call whose cost is only these line items. */
  const pricedCall = (cost: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>) => {
    const call = assistant(0);
    const parts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...cost };
    call.message.usage = { ...call.message.usage, cost: { ...parts, total: parts.input + parts.output + parts.cacheRead + parts.cacheWrite } };
    return call;
  };

  it("alerts on spend after a discount change, and never on the change itself", async () => {
    const s = await setup({ settings: { threadBudget: 10 }, logs: { [THREAD]: [user(), assistant(12)] } });
    await firstLook(s);
    await s.harness.behavior.setSettings({ discount: 50 });
    await look(s);
    expect(s.alerts()).toEqual([]);
    await look(s, assistant(10));
    await vi.waitFor(() => expect(s.alerts().map((a) => a.kind)).toEqual(["over"]));
  });

  it("stays quiet when removing a discount puts a thread near its budget", async () => {
    const s = await setup({ settings: { threadBudget: 8, discount: 50 }, logs: { [THREAD]: [user(), assistant(7)] } });
    await firstLook(s);
    await s.harness.behavior.setSettings({ discount: 0 });
    await look(s);
    expect(s.alerts()).toEqual([]);
  });

  it("takes a falling list figure as a source catching up, even when its discounted figure rises", async () => {
    const s = await setup({
      settings: { threadBudget: 10, inputDiscount: 100, outputDiscount: -100 },
      logs: { [THREAD]: [user(), pricedCall({ input: 10 })] },
    });
    await firstLook(s);
    s.logs[THREAD] = [user(), pricedCall({ output: 9 })];
    await look(s);
    expect((await s.usage()).report.cost.total).toBeCloseTo(18);
    expect(s.alerts()).toEqual([]);
  });

  it("refreshes every view when a discount changes, and only then", async () => {
    const s = await setup();
    await s.harness.behavior.setSettings({ discount: 50 });
    expect(s.signals()).toEqual([{ channel: "usage", payload: {} }]);
    await s.harness.behavior.setSettings({ chip: false });
    expect(s.signals()).toHaveLength(1);
  });

  // checkDailyBudget marking the day as alerted is covered in test/bb/spend.server.test.ts.
  it("runs the daily check once on a discount change and shows none of its alert", async () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    const daily: BurnAlert = { id: "daily:2026-10-18", kind: "daily", threadId: null, title: "Daily budget reached", body: "…", at: 1 };
    const check = vi.spyOn(spendServer, "checkDailyBudget").mockResolvedValue(daily);
    const s = await setup({ settings: { dailyBudget: 50 } });
    await s.harness.behavior.setSettings({ discount: 50 });
    expect(check).toHaveBeenCalledTimes(1);
    await settle();
    expect(s.alerts()).toEqual([]);
    await s.harness.behavior.setSettings({ chip: false });
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(s.signals()).toHaveLength(1);
  });

  it("keeps a line item at list price when its override is 0", async () => {
    const s = await setup({ settings: { discount: 50, inputDiscount: 0 }, logs: { [THREAD]: [user("hi"), assistant(4)] } });
    const { cost } = (await s.usage()).report;
    expect(cost.input).toBeCloseTo(2);
    expect(cost.output).toBeCloseTo(0.5);
    expect(cost.total).toBeCloseTo(3);
  });
});

it('sends one family native aggregate while retaining per-thread rows', async () => {
 const s = await setup({descendants:{[THREAD]:[CHILD]}});
 const agents = {coverage:'available' as const, rows:Array.from({length:40}, (_,i) => ({id:`native-${i}`,calls:1,cost:{input:1,output:0,cacheRead:0,cacheWrite:0,total:1},estimated:false}))};
 await s.post(envelope(1, {...costOf(120),agents}));
 await s.post(envelope(1, {...costOf(120),agents},CHILD));
 const got = await s.usage();
 expect(got.family.agents?.count).toBe(80);
 expect(got.family.agents?.rows).toHaveLength(1);
 expect(got.family.agents?.rows[0]).toMatchObject({id:'family-total',calls:80,cost:{total:80}});
 expect(got.report?.agents?.rows).toHaveLength(40);
 expect(got.family.children[0]?.agents?.rows).toHaveLength(40);
});
