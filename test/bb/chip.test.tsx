// @vitest-environment jsdom
import { loadPluginApp, type RenderedSlot, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BurnHeaderAction, chipView, loadingView, STALE_MS } from "../../extensions/bb/chip.js";
import { chipBasis, LAST_CHIP_KEY, readLastChip, saveLastChip } from "../../extensions/bb/last-chip.js";
import type { rpcContract, UsageAnswer } from "../../extensions/bb/contract.js";
import { READ_TIMEOUT_MS, WORKING_REFETCH_MS } from "../../extensions/bb/usage.js";
import { buildReport } from "../../src/report.js";
import { modelRow, sampleReport } from "../helpers.js";
import { answer, backend, THREAD } from "./fixtures.js";
import { resetVisibility, setVisibility } from "./visibility.js";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const slots: RenderedSlot[] = [];
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  localStorage.clear();
  resetVisibility();
  document.body.removeAttribute("data-split-pane-id");
  for (const footer of document.querySelectorAll("[data-follow-up-composer-footer]")) footer.remove();
});

async function renderChip(
  server: ReturnType<typeof backend>,
  settings: Record<string, boolean | number | string> = {},
  { isCompactViewport = false }: { isCompactViewport?: boolean } = {},
) {
  const app = await loadPluginApp(() => import("../../extensions/bb/app.js"));
  const action = app.threadHeaderActions[0];
  if (!action) throw new Error("the Burn chip is not registered");
  const slot = renderSlot<{ threadId: string; projectId: string; isCompactViewport: boolean }, typeof rpcContract>(
    action,
    { threadId: THREAD, projectId: "proj_1", isCompactViewport },
    { rpc: server.rpc, settings },
  );
  slots.push(slot);
  return slot;
}

/** Makes the page one bb thread pane, which every slot renders into, so the chip looks for its footer there. */
function threadPane() {
  document.body.setAttribute("data-split-pane-id", "p1");
}

/** bb's row under the prompt box, which a phone renders only once the prompt box expands. */
function composerFooter(): HTMLElement {
  const footer = document.createElement("div");
  footer.setAttribute("data-follow-up-composer-footer", "");
  const group = document.createElement("div");
  const circle = document.createElement("button");
  circle.setAttribute("aria-label", "Context window 12% used");
  group.append(circle);
  footer.append(document.createElement("div"), group);
  document.body.append(footer);
  return group;
}

const settle = async () => act(async () => {});
const chipButton = (slot: RenderedSlot) => within(slot.container).findByRole("button", { name: /^Thread cost [^:]/ });
const costOf = (total: number) => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, total });

const FAMILY = {
  total: 49.97,
  calls: 581,
  estimated: false,
  childCount: 2,
  reportedChildCount: 2,
  children: [
    { threadId: "thr_cccccccc", title: "Kevin", cost: 8.92, calls: 105, running: false, model: null, estimated: false },
    { threadId: "thr_dddddddd", title: "Pedro", cost: 14.11, calls: 172, running: false, model: null, estimated: false },
  ],
};

async function openCard(slot: RenderedSlot) {
  fireEvent.click(await chipButton(slot));
  return within(await slot.findByRole("dialog"));
}

describe("chipView", () => {
  const now = Date.UTC(2026, 9, 18, 14, 0, 0);
  const view = (a: UsageAnswer | null, over: Partial<{ fresh: boolean; chipShows: "delta" | "cost" }> = {}) =>
    chipView(a, { now, fresh: false, chipShows: "delta", ...over });

  it("shows the total when idle and the delta only just after a change", () => {
    expect(view(answer())).toMatchObject({ tone: "default", value: "$4.82", suffix: null, running: false });
    expect(view(answer(), { fresh: true }).suffix).toEqual({ kind: "delta", text: "+$0.31" });
    expect(view(answer(), { fresh: true, chipShows: "cost" }).suffix).toBeNull();
  });

  it("waits with a dash, never $0.00, and says why", () => {
    const waiting = view(answer({ report: null, reportedAt: null }));
    expect(waiting).toMatchObject({ tone: "waiting", value: "—", suffix: null });
    expect(waiting.title).toBe("Waiting for the first model call. Burn shows the thread's cost once it has used a model.");
    expect(waiting.label).toBe("Thread cost: waiting for the first model call. Click for details.");
    expect(waiting.title).not.toMatch(/restart|\bpi\b/i);
  });

  it("says Burn cannot find the session log of a thread that has finished a turn, and where it looked", () => {
    const lost = view(answer({ report: null, reportedAt: null, missingLog: { searched: ["/data/bb/plugins/provider-pi/bridge-data/sessions", "/home/me/.bb/pi-bridge-sessions"] } }));
    expect(lost).toMatchObject({ tone: "waiting", value: "—", suffix: null });
    expect(lost.label).toBe("Thread cost: Burn cannot find this thread's session log. Click for details.");
    expect(lost.title).toContain("Burn cannot find this thread's pi session log");
    expect(lost.title).toContain("/data/bb/plugins/provider-pi/bridge-data/sessions, /home/me/.bb/pi-bridge-sessions");
  });

  it("reads the same whether the figures come from pi's report or its session log", () => {
    expect(view(answer({ source: "log" })).title).toBe(view(answer()).title);
    expect(view(answer({ source: "log" })).title).not.toMatch(/restart|session log/i);
  });

  it("shows the growing delta while pi works", () => {
    expect(view(answer({ report: sampleReport({ running: true }), reportedAt: now - 1000 }))).toMatchObject({
      running: true,
      suffix: { kind: "delta", text: "+$0.31" },
    });
  });

  it("uses combined spending for a shared budget's tone, progress and tooltip", () => {
    const got = view(answer({ budget: { amount: 6, source: "thread", includeChildren: true }, family: { ...FAMILY, total: 6.64, calls: 46 } }));
    expect(got).toMatchObject({ tone: "over", progress: 1 });
    expect(got.title).toContain("$6.64 of $6 including children");
  });

  it("follows the budget: a progress line and the budget in place of the delta, near and over", () => {
    const near = view(answer({ budget: { amount: 6, source: "setting" } }), { fresh: true });
    expect(near).toMatchObject({ tone: "near", suffix: { kind: "budget", text: "/ $6" } });
    expect(near.progress).toBeCloseTo(0.803, 2);
    const over = view(answer({ budget: { amount: 4, source: "thread" } }));
    expect(over).toMatchObject({ tone: "over", suffix: { kind: "budget", text: "/ $4" }, progress: 1 });
    expect(over.label).toContain("$4.82 of $4");
  });

  it("keeps a quiet working thread working, and says in the tooltip how long it has been quiet", () => {
    const stale = view(answer({ report: sampleReport({ running: true }), reportedAt: now - STALE_MS - 60_000 }));
    expect(stale).toMatchObject({ stale: true, running: true, suffix: { kind: "delta", text: "+$0.31" } });
    expect(stale.title).toBe("Thread cost $4.82, the thread is working. Burn has seen no new usage for 6m. Click for the breakdown.");
    expect(view(answer({ report: sampleReport({ running: false }), reportedAt: now - STALE_MS - 60_000 }))).toMatchObject({
      stale: false,
      title: "Thread cost $4.82. Click for the breakdown.",
    });
    expect(view(answer({ report: sampleReport({ running: true }), reportedAt: now - 1000 })).title).toBe(
      "Thread cost $4.82, the thread is working. Click for the breakdown.",
    );
  });

  it("never calls a thread read from bb's usage events quiet, whose turn can run for minutes before bb records its usage", () => {
    const long = view(answer({ source: "events", report: sampleReport({ running: true }), reportedAt: now - STALE_MS - 60_000 }));
    expect(long).toMatchObject({ stale: false, running: true });
    expect(long.title).not.toContain("no new usage");
  });

  it("marks a list-price estimate with a tilde and says so", () => {
    const guess = answer({ report: sampleReport({ estimated: true }) });
    expect(view(guess)).toMatchObject({ value: "~$4.82" });
    expect(view(guess).title).toBe("Thread cost ~$4.82. Click for the breakdown. Estimated from list prices.");
    const stale = view(answer({ report: sampleReport({ estimated: true, running: true }), reportedAt: now - STALE_MS - 60_000 }));
    expect(stale.title).toMatch(/no new usage for 6m\. Click for the breakdown\. Estimated from list prices\.$/);
    expect(view(answer()).title).not.toContain("Estimated");
  });

  it("shows the figure it last showed while loading, or a dash that is not a wait, and keeps the figure after a failed read", () => {
    const last = { tone: "near" as const, value: "$4.82", unit: null, budget: "/ $6", progress: 0.8, tokenOnly: false, basis: chipBasis({}), at: now - 3 * 60_000 };
    expect(loadingView(null, { now })).toMatchObject({ tone: "loading", value: "—", loading: true, label: "Thread cost: loading. Click for details." });
    expect(loadingView(null, { now }).title).not.toMatch(/first model call/);
    const shown = loadingView(last, { now });
    expect(shown).toMatchObject({ tone: "near", value: "$4.82", suffix: { kind: "budget", text: "/ $6" }, progress: 0.8, loading: true, running: false });
    expect(shown.label).toBe("Thread cost $4.82 when last seen, updating. Click for the breakdown.");
    expect(shown.title).toMatch(/when last seen here .*; updating\.$/);
    const failed = loadingView(last, { now, failed: "bb is busy" });
    expect(failed).toMatchObject({ value: "$4.82", loading: false, stale: true });
    expect(failed.title).toMatch(/Burn could not update it: bb is busy$/);
  });

  it("shows tokens when the provider reports no cost", () => {
    const free = sampleReport({ cost: costOf(0), tokens: { input: 1_000_000, output: 200_000, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    expect(view(answer({ report: free, budget: { amount: 1, source: "setting" } }), { fresh: true })).toMatchObject({
      value: "1.2M",
      unit: "tok",
      tone: "default",
      suffix: null,
      tokenOnly: true,
    });
  });
});

describe("Burn chip", () => {
  it("shows the flame and the total as a rounded pill", async () => {
    const slot = await renderChip(backend());
    const pill = await chipButton(slot);
    expect(pill.getAttribute("aria-label")).toMatch(/^Thread cost \$4\.82\./);
    expect(pill.textContent).toBe("$4.82");
    expect(pill.className).toContain("rounded-full");
    expect(pill.querySelector("[data-burn-flame]")).not.toBeNull();
    const guess = await renderChip(backend(() => answer({ report: sampleReport({ estimated: true }) })));
    expect((await chipButton(guess)).textContent).toBe("~$4.82");
  });

  it("reads a dash with a dashed outline before the first model call, and $0.00 for a report with no calls", async () => {
    const none = await renderChip(backend(() => answer({ report: null, reportedAt: null })));
    const waiting = await none.findByRole("button", { name: /waiting for the first model call/ });
    expect(waiting.textContent).toBe("—");
    expect(waiting.className).toContain("border-dashed");
    expect(waiting.getAttribute("title")).not.toMatch(/restart/i);
    const zero = await renderChip(backend(() => answer({ report: buildReport([], undefined) })));
    expect((await zero.findAllByRole("button", { name: /Thread cost \$0\.00/ })).length).toBeGreaterThan(0);
  });

  it("marks a running thread for the flicker and the shimmer", async () => {
    const slot = await renderChip(backend(() => answer({ report: sampleReport({ running: true }), reportedAt: Date.now() })));
    const pill = await chipButton(slot);
    expect(pill.hasAttribute("data-running")).toBe(true);
    expect(pill.querySelector("[data-burn-shimmer]")).not.toBeNull();
    expect(pill.textContent).toBe("$4.82+$0.31");
  });

  it("shows the budget tone and amount near and over budget", async () => {
    const near = await renderChip(backend(() => answer({ budget: { amount: 6, source: "setting" } })));
    const pill = await chipButton(near);
    expect(pill.dataset.tone).toBe("near");
    expect(pill.className).toContain("bg-warning/15");
    expect(pill.textContent).toBe("$4.82/ $6");
    const over = await renderChip(backend(() => answer({ budget: { amount: 4, source: "thread" } })));
    expect((await chipButton(over)).className).toContain("bg-destructive/15");
  });

  it("slides the delta in when a report changes the total, unless the chip shows cost only", async () => {
    let total = 4.82;
    const server = backend(() => answer({ report: sampleReport({ cost: costOf(total) }) }));
    const slot = await renderChip(server);
    expect((await chipButton(slot)).textContent).toBe("$4.82");
    total = 5.13;
    await slot.behavior.emitRealtime("usage", { threadId: THREAD });
    await vi.waitFor(async () => expect((await chipButton(slot)).textContent).toBe("$5.13+$0.31"));

    const quiet = await renderChip(backend(() => answer({ report: sampleReport({ cost: costOf(total) }) })), { chipShows: "cost" });
    expect((await chipButton(quiet)).textContent).toBe("$5.13");
    total = 6;
    await quiet.behavior.emitRealtime("usage", { threadId: THREAD });
    await vi.waitFor(async () => expect((await chipButton(quiet)).getAttribute("aria-label")).toContain("$6.00"));
    expect((await chipButton(quiet)).textContent).toBe("$6.00");
  });

  it("pulses a dash while the first read is under way, then keeps the figure and shows it at once next time", async () => {
    let answerNow: (value: UsageAnswer) => void = () => undefined;
    let total = 4.82;
    const server = backend(undefined, {
      usage: () => new Promise<UsageAnswer>((resolve) => {
        answerNow = resolve;
      }),
    });
    const first = await renderChip(server);
    const loading = await first.findByRole("button", { name: "Thread cost: loading. Click for details." });
    expect(loading.textContent).toBe("—");
    expect(loading.hasAttribute("data-loading")).toBe(true);
    expect(loading.getAttribute("aria-busy")).toBe("true");
    expect(loading.className).not.toContain("border-dashed");
    await act(async () => answerNow(answer({ report: sampleReport({ cost: costOf(total) }) })));
    const shown = await chipButton(first);
    expect(shown.textContent).toBe("$4.82");
    expect(shown.hasAttribute("data-loading")).toBe(false);
    await vi.waitFor(() => expect(readLastChip(THREAD, chipBasis({}))).toMatchObject({ value: "$4.82", tone: "default" }));
    first.lifecycle.unmount();

    const again = await renderChip(server);
    const remembered = await again.findByRole("button", { name: /^Thread cost \$4\.82 when last seen, updating/ });
    expect(remembered.textContent).toBe("$4.82");
    expect(remembered.hasAttribute("data-loading")).toBe(true);
    total = 5.13;
    await act(async () => answerNow(answer({ report: sampleReport({ cost: costOf(total) }) })));
    const updated = await chipButton(again);
    expect(updated.textContent).toBe("$5.13");
    expect(updated.hasAttribute("data-loading")).toBe(false);
    await vi.waitFor(() => expect(readLastChip(THREAD, chipBasis({}))?.value).toBe("$5.13"));
  });

  it("says it is loading in the card, not that the thread waits for its first call", async () => {
    const slot = await renderChip(backend(undefined, { usage: () => new Promise<never>(() => undefined) }));
    fireEvent.click(await slot.findByRole("button", { name: /loading/ }));
    const card = within(await slot.findByRole("dialog"));
    expect(card.getByTestId("loading").textContent).toContain("Loading the thread's cost");
    expect(card.queryByTestId("waiting")).toBeNull();
  });

  it("keeps the last figure, still, when the first read fails, and the dash when there is none", async () => {
    const failing = backend(undefined, { usage: () => Promise.reject(new Error("bb is busy")) });
    const none = await renderChip(failing);
    await none.findByRole("button", { name: /Thread cost unavailable/ });
    saveLastChip(THREAD, { tone: "over", value: "$9.10", unit: null, budget: "/ $5", progress: 1, tokenOnly: false, basis: chipBasis({}), at: Date.now() - 60_000 });
    const kept = await renderChip(failing);
    const pill = await kept.findByRole("button", { name: /^Thread cost \$9\.10 when last seen; Burn could not update it/ });
    expect(pill.textContent).toBe("$9.10/ $5");
    expect(pill.dataset.tone).toBe("over");
    expect(pill.hasAttribute("data-loading")).toBe(false);
    expect(pill.getAttribute("title")).toContain("Burn could not update it: bb is busy");
    fireEvent.click(pill);
    expect((await kept.findByRole("alert")).textContent).toContain("bb is busy");
  });

  it("refetches after a budget change and only caches the figure calculated under that budget", async () => {
    const settings = { threadBudget: 5 };
    const pending: Array<(value: UsageAnswer) => void> = [];
    const server = backend(undefined, {
      usage: () => new Promise<UsageAnswer>((resolve) => pending.push(resolve)),
    });
    const slot = await renderChip(server, settings);
    await act(async () => pending[0]!(answer({ budget: { amount: 5, source: "setting" } })));
    expect(readLastChip(THREAD, chipBasis(settings))?.budget).toBe("/ $5");

    settings.threadBudget = 6;
    slot.lifecycle.rerender(<BurnHeaderAction threadId={THREAD} projectId="proj_1" isCompactViewport={false} />);
    expect(pending).toHaveLength(2);
    expect(readLastChip(THREAD, chipBasis(settings))).toBeNull();
    await act(async () => pending[1]!(answer({ budget: { amount: 6, source: "setting" } })));
    expect(readLastChip(THREAD, chipBasis(settings))?.budget).toBe("/ $6");
  });

  it("shows no figure kept under other prices or budget, and forgets one for a thread with no usage", async () => {
    saveLastChip(THREAD, { tone: "default", value: "$4.82", unit: null, budget: null, progress: null, tokenOnly: false, basis: chipBasis({}), at: Date.now() });
    const repriced = await renderChip(backend(undefined, { usage: () => new Promise<never>(() => undefined) }), { discount: 20 });
    expect((await repriced.findByRole("button", { name: /loading/ })).textContent).toBe("—");
    const empty = await renderChip(backend(() => answer({ report: null, reportedAt: null })));
    await empty.findByRole("button", { name: /waiting for the first model call/ });
    await vi.waitFor(() => expect(localStorage.getItem(LAST_CHIP_KEY)).toBe("{}"));
  });

  it("is hidden only when the setting is off", async () => {
    const off = await renderChip(backend(), { chip: false });
    await settle();
    expect(off.queryByRole("button")).toBeNull();
    const phone = await renderChip(backend(), { chip: false }, { isCompactViewport: true });
    await settle();
    expect(phone.queryByRole("button")).toBeNull();
  });

  it("refetches on its own thread's signal only, and after a reconnect", async () => {
    let total = 4.82;
    const server = backend(() => answer({ report: sampleReport({ cost: costOf(total) }) }));
    const slot = await renderChip(server);
    await slot.findByRole("button", { name: /Thread cost \$4\.82/ });
    expect(server.callsTo("usage")).toHaveLength(1);

    total = 9.5;
    await slot.behavior.emitRealtime("usage", { threadId: "thr_other000" });
    expect(server.callsTo("usage")).toHaveLength(1);
    await slot.behavior.emitRealtime("usage", { threadId: THREAD });
    expect(await slot.findByRole("button", { name: /Thread cost \$9\.50/ })).toBeTruthy();
    expect(server.callsTo("usage")).toHaveLength(2);

    total = 4.82;
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(server.callsTo("usage")).toHaveLength(2);
    await slot.behavior.setRealtimeConnectionState("connected");
    expect(await slot.findByRole("button", { name: /Thread cost \$4\.82/ })).toBeTruthy();
    expect(server.callsTo("usage")).toHaveLength(3);
  });

  it("keeps the working animation and full colour on a working thread that has been quiet for minutes", async () => {
    const quiet = answer({ report: sampleReport({ running: true }), reportedAt: Date.now() - STALE_MS - 60_000 });
    const pill = await chipButton(await renderChip(backend(() => quiet)));
    expect(pill.dataset.running).toBe("");
    expect(pill.querySelector("[data-burn-shimmer]")).not.toBeNull();
    expect(pill.className).not.toContain("opacity-");
    expect(pill.getAttribute("title")).toBe("Thread cost $4.82, the thread is working. Burn has seen no new usage for 6m. Click for the breakdown.");
  });

  it("stops waiting on a read that never answers, so a signal that came meanwhile reads again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let calls = 0;
      const server = backend(undefined, {
        usage: () => (++calls === 1 ? new Promise<never>(() => undefined) : answer()),
      });
      const slot = await renderChip(server);
      await slot.findByRole("button", { name: /Thread cost: loading/ });
      await slot.behavior.emitRealtime("usage", { threadId: THREAD });
      expect(server.callsTo("usage")).toHaveLength(1);
      await act(async () => {
        vi.advanceTimersByTime(READ_TIMEOUT_MS);
      });
      expect(await slot.findByRole("button", { name: /Thread cost \$4\.82/ })).toBeTruthy();
      expect(server.callsTo("usage")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a read's late answer when nothing newer was asked, and drops it when a newer read answered", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const late: Array<(a: UsageAnswer) => void> = [];
      const hang = () => new Promise<UsageAnswer>((resolve) => void late.push(resolve));

      const alone = await renderChip(backend(undefined, { usage: hang }));
      await alone.findByRole("button", { name: /Thread cost: loading/ });
      await act(async () => {
        vi.advanceTimersByTime(READ_TIMEOUT_MS);
      });
      await act(async () => late[0]?.(answer()));
      expect(await alone.findByRole("button", { name: /Thread cost \$4\.82/ })).toBeTruthy();

      let calls = 0;
      const newer = answer({ report: sampleReport({ cost: costOf(9.5) }) });
      const server = backend(undefined, { usage: () => (++calls === 1 ? hang() : newer) });
      const slot = await renderChip(server);
      await slot.findByRole("button", { name: /Thread cost \$4\.82 when last seen, updating/ });
      await slot.behavior.emitRealtime("usage", { threadId: THREAD });
      await act(async () => {
        vi.advanceTimersByTime(READ_TIMEOUT_MS);
      });
      expect(await slot.findByRole("button", { name: /Thread cost \$9\.50/ })).toBeTruthy();
      await act(async () => late[1]?.(answer()));
      await settle();
      expect((await chipButton(slot)).getAttribute("aria-label")).toContain("$9.50");
      expect(server.callsTo("usage")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a working thread again every minute with no signal, and stops once it is idle", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let running = true;
      const server = backend(() => answer({ report: sampleReport({ running }), reportedAt: Date.now() }));
      const slot = await renderChip(server);
      await vi.waitFor(async () => expect((await chipButton(slot)).dataset.running).toBe(""));
      expect(server.callsTo("usage")).toHaveLength(1);
      await settle();
      running = false;
      await act(async () => {
        vi.advanceTimersByTime(WORKING_REFETCH_MS);
      });
      await vi.waitFor(async () => expect((await chipButton(slot)).dataset.running).toBeUndefined());
      expect(server.callsTo("usage")).toHaveLength(2);
      await act(async () => {
        vi.advanceTimersByTime(5 * WORKING_REFETCH_MS);
      });
      expect(server.callsTo("usage")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a hidden page", () => {
  it("neither reads a working thread every minute nor on usage signals, and reads once when it is visible again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const server = backend(() => answer({ report: sampleReport({ running: true }), reportedAt: Date.now() }));
      const slot = await renderChip(server);
      await vi.waitFor(async () => expect((await chipButton(slot)).dataset.running).toBe(""));
      expect(server.callsTo("usage")).toHaveLength(1);
      setVisibility("hidden");
      await slot.behavior.emitRealtime("usage", { threadId: THREAD });
      await act(async () => {
        vi.advanceTimersByTime(3 * WORKING_REFETCH_MS);
      });
      expect(server.callsTo("usage")).toHaveLength(1);
      setVisibility("visible");
      await vi.waitFor(() => expect(server.callsTo("usage")).toHaveLength(2));
      await act(async () => {
        vi.advanceTimersByTime(WORKING_REFETCH_MS);
      });
      await vi.waitFor(() => expect(server.callsTo("usage")).toHaveLength(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start the read that signals during a read asked for, once the page is hidden", async () => {
    let release: (value: UsageAnswer) => void = () => {};
    let n = 0;
    const server = backend(() => answer(), {
      usage: () => (++n === 1 ? new Promise<UsageAnswer>((resolve) => (release = resolve)) : answer()),
    });
    const slot = await renderChip(server);
    await vi.waitFor(() => expect(server.callsTo("usage")).toHaveLength(1));
    await slot.behavior.emitRealtime("usage", { threadId: THREAD });
    setVisibility("hidden");
    release(answer());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.callsTo("usage")).toHaveLength(1);
    setVisibility("visible");
    await vi.waitFor(() => expect(server.callsTo("usage")).toHaveLength(2));
  });

  it("owes no read when nothing was skipped while it was hidden", async () => {
    const server = backend(() => answer({ report: sampleReport(), reportedAt: Date.now() }));
    await renderChip(server);
    await vi.waitFor(() => expect(server.callsTo("usage")).toHaveLength(1));
    setVisibility("hidden");
    setVisibility("visible");
    await act(async () => {});
    expect(server.callsTo("usage")).toHaveLength(1);
  });
});

describe("where the chip shows", () => {
  it("stays the full chip in the header off a phone when there is no footer", async () => {
    const slot = await renderChip(backend());
    const pill = await chipButton(slot);
    expect(pill.dataset.placement).toBe("header");
    expect(pill.textContent).toBe("$4.82");
    expect(pill.className).toContain("h-6");
    expect(slot.container.contains(pill)).toBe(true);
  });

  it("shrinks to the flame alone in a phone's header, with the same label, title and card", async () => {
    const full = await chipButton(await renderChip(backend()));
    const slot = await renderChip(backend(), {}, { isCompactViewport: true });
    const icon = await chipButton(slot);
    expect(slot.container.contains(icon)).toBe(true);
    expect(icon.dataset.placement).toBe("compact");
    expect(icon.textContent).toBe("");
    expect(icon.textContent).not.toContain("$");
    expect(icon.className).toContain("size-7");
    expect(icon.className).toContain("rounded-full");
    expect(icon.getAttribute("aria-label")).toBe(full.getAttribute("aria-label"));
    expect(icon.getAttribute("title")).toBe(full.getAttribute("title"));
    expect(icon.querySelector("[data-burn-flame]")?.getAttribute("class")).toContain("text-warning");

    fireEvent.click(icon);
    const dialog = await slot.findByRole("dialog");
    expect(within(dialog).getByTestId("burn-card").textContent).toContain("$4.82");
    expect(dialog.getAttribute("data-side")).toBe("bottom");
  });

  it("colours the phone's flame by the chip's tone, and mutes it for a token count", async () => {
    const over = await renderChip(backend(() => answer({ budget: { amount: 4, source: "thread" } })), {}, { isCompactViewport: true });
    const overIcon = await chipButton(over);
    expect(overIcon.textContent).toBe("");
    expect(overIcon.dataset.tone).toBe("over");
    expect(overIcon.querySelector("[data-burn-flame]")?.getAttribute("class")).toContain("text-destructive");

    const free = sampleReport({ cost: costOf(0), tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 } });
    const tokens = await renderChip(backend(() => answer({ report: free })), {}, { isCompactViewport: true });
    const tokenIcon = await chipButton(tokens);
    expect(tokenIcon.textContent).toBe("");
    expect(tokenIcon.querySelector("[data-burn-flame]")?.getAttribute("class")).toContain("text-muted-foreground");
  });

  for (const isCompactViewport of [false, true]) {
    it(`moves the full chip into the footer when there is one${isCompactViewport ? ", on a phone too" : ""}`, async () => {
      threadPane();
      const group = composerFooter();
      const slot = await renderChip(backend(), {}, { isCompactViewport });
      const pill = await slot.findByRole("button", { name: /Thread cost \$4\.82/ });
      expect(pill.dataset.placement).toBe("footer");
      expect(pill.textContent).toBe("$4.82");
      expect(pill.closest("[data-burn-chip]")?.parentElement).toBe(group);
      expect(slot.container.contains(pill)).toBe(false);
    });
  }

  it("grows from the flame into the full chip in the footer when a phone's prompt box expands", async () => {
    threadPane();
    const slot = await renderChip(backend(), {}, { isCompactViewport: true });
    expect((await chipButton(slot)).textContent).toBe("");

    const group = composerFooter();
    await vi.waitFor(() => {
      const pill = slot.getByRole("button", { name: /Thread cost/ });
      expect(pill.dataset.placement).toBe("footer");
      expect(pill.textContent).toBe("$4.82");
      expect(pill.closest("[data-burn-chip]")?.parentElement).toBe(group);
    });
    expect(within(slot.container).queryByRole("button")).toBeNull();
  });
});

describe("the chip's popover", () => {
  it("opens on click with every section, and closes on Escape", async () => {
    const slot = await renderChip(backend(() => answer({ budget: { amount: 10, source: "setting" } })));
    const card = await openCard(slot);
    const text = card.getByTestId("burn-card").textContent ?? "";
    for (const part of [
      "Burn",
      "updated 12s ago",
      "$4.82",
      "+$0.31 last turn",
      "23 calls · 4 prompts · 1h 12m",
      "48% of the $10 thread budget",
      "$5.18 left",
      "Where it went",
      "cache hit 89%",
      "Input$2.22",
      "Cache read$1.96",
      "Per call",
      "Models",
      "claude-opus18 calls",
      "Open details",
      "Set budget…",
      "Copy summary",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/saved|per hour|\/ ?hour/);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await vi.waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
  });

  it("shows a cost reported as one total as an Unsplit slice, not an empty grey bar", async () => {
    const report = sampleReport({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.5 } });
    const card = await openCard(await renderChip(backend(() => answer({ report }))));
    const where = card.getByTestId("where-it-went");
    expect(where.textContent).toContain("Unsplit$1.50");
    expect(where.textContent).toContain("Part of this cost was reported as one total");
    expect(where.querySelector('[data-part="unsplit"]')).not.toBeNull();
  });

  it("hides Where it went until there is a priced call", async () => {
    const report = sampleReport({
      calls: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      lastTurnCost: 0,
      byModel: [],
      series: [],
      turns: [],
      turnCount: 0,
    });
    const card = await openCard(await renderChip(backend(() => answer({ report }))));
    expect(card.queryByTestId("where-it-went")).toBeNull();
  });

  it("shows each model's output speed over its timed calls", async () => {
    const report = sampleReport({ byModel: [modelRow("p/claude-opus", 4.31, 1_500_000, 18, { timed: 18, ms: 36_000, timedOutput: 2232 }), modelRow("p/claude-haiku", 0.51, 236_000, 5)] });
    const card = await openCard(await renderChip(backend(() => answer({ report }))));
    const models = card.getByTestId("models").textContent ?? "";
    expect(models).toContain("claude-opus18 calls · 62 tok/s");
    expect(models).toContain("claude-haiku5 calls$0.51");
  });

  it("adds the child threads' cost, and says when the figures last changed wherever they come from", async () => {
    const slot = await renderChip(backend(() => answer({ source: "log", family: FAMILY })));
    const card = await openCard(slot);
    expect(card.getByTestId("with-children").textContent).toBe("$49.97 with 2 child threads");
    expect(card.getByText(/^updated \d+s ago$/)).toBeTruthy();
    expect(card.queryByText(/from pi's log|restart/i)).toBeNull();
    expect(card.queryByTestId("estimated")).toBeNull();
  });

  it.each([
    [115, "115"],
    [60, "60 of 115"],
  ])("uses the family count when %i children have usage", async (reportedChildCount, count) => {
    const family = {
      ...FAMILY,
      childCount: 115,
      reportedChildCount,
      children: Array.from({ length: 50 }, (_, i) => ({ ...FAMILY.children[0]!, threadId: `thr_${String(i).padStart(8, "0")}` })),
    };
    const card = await openCard(await renderChip(backend(() => answer({ family }))));
    expect(card.getByTestId("with-children").textContent).toBe(`$49.97 with ${count} child threads`);
  });

  it("marks a list-price estimate in the total and the family line, and says why", async () => {
    const slot = await renderChip(backend(() => answer({ report: sampleReport({ estimated: true }), family: { ...FAMILY, estimated: true } })));
    const card = await openCard(slot);
    expect(card.getByTestId("burn-card").textContent).toContain("~$4.82");
    expect(card.getByTestId("with-children").textContent).toBe("~$49.97 with 2 child threads");
    expect(card.getByTestId("estimated").textContent).toBe("~ Estimated from list prices: this harness records no cost.");
  });

  it("says when its figures include discounts", async () => {
    const slot = await renderChip(backend(), { discount: 16 });
    const card = await openCard(slot);
    expect(card.getByTestId("discounted").textContent).toBe("After the discounts in Burn's settings.");
  });

  it("says nothing of discounts when none is set", async () => {
    const slot = await renderChip(backend());
    const card = await openCard(slot);
    expect(card.queryByTestId("discounted")).toBeNull();
  });

  it("refetches only on signals, never on a timer, even for figures from a session log", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const server = backend(() => answer({ source: "log" }));
    const slot = await renderChip(server);
    await chipButton(slot);
    await openCard(slot);
    expect(interval.mock.calls.map(([, ms]) => ms)).not.toContain(60_000);
    expect(server.callsTo("usage")).toHaveLength(1);
    interval.mockRestore();
  });

  it("explains the wait before the first model call", async () => {
    const slot = await renderChip(backend(() => answer({ report: null, reportedAt: null })));
    fireEvent.click(await slot.findByRole("button", { name: /waiting for the first model call/ }));
    const card = within(await slot.findByRole("dialog"));
    expect(card.getByTestId("waiting").textContent).toContain("Waiting for the first model call");
    expect(card.getByTestId("waiting").textContent).toContain(
      "from pi's session log in pi threads, from opencode's database in OpenCode threads, and from the usage bb records for other harnesses. Claude Code reports as each turn ends.",
    );
    expect(card.getByTestId("waiting").textContent).not.toMatch(/restart/i);
  });

  it("shows the call under the pointer in the per-call chart", async () => {
    const slot = await renderChip(backend());
    const card = await openCard(slot);
    const bar = card.getByTestId("per-call").querySelector('[data-call="1"]');
    if (!bar) throw new Error("no hit area for the second call");
    fireEvent.mouseEnter(bar);
    expect(card.getByRole("status").textContent).toBe("Turn 2 · call 3/3 · $0.62 · total $4.51");
  });

  it("notes a run Burn stopped at the budget", async () => {
    const stoppedAt = new Date(2026, 9, 18, 13, 2).getTime();
    const slot = await renderChip(backend(() => answer({ report: sampleReport({ stoppedAt }), budget: { amount: 10, source: "thread" } })));
    const card = await openCard(slot);
    expect(card.getByRole("note").textContent).toBe("Burn stopped a run at the $10 budget at 13:02. Send another prompt to keep going.");
  });

  it("edits the budget inline: validates with parseBudget, saves, uses the default and clears", async () => {
    const server = backend();
    const slot = await renderChip(server, { threadBudget: 10 });
    const card = await openCard(slot);
    expect(card.getByText("No budget")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "Set budget" }));
    const input = card.getByRole("textbox", { name: "Budget in dollars" });
    expect(document.activeElement).toBe(input);
    expect(card.getByTestId("budget-editor").textContent).toContain("Use default follows the Thread budget setting ($10)");

    fireEvent.change(input, { target: { value: "lots" } });
    fireEvent.click(card.getByRole("button", { name: "Save" }));
    expect(card.getByRole("alert").textContent).toBe("Enter dollars, such as 10 or 7.50.");
    expect(server.callsTo("setBudget")).toEqual([]);

    const closed = () => vi.waitFor(() => expect(card.queryByTestId("budget-editor")).toBeNull());
    fireEvent.change(input, { target: { value: "$7.50" } });
    fireEvent.click(card.getByRole("button", { name: "Save" }));
    await closed();
    fireEvent.click(card.getByRole("button", { name: "Set budget…" }));
    fireEvent.click(card.getByRole("button", { name: "Use default" }));
    await closed();
    fireEvent.click(card.getByRole("button", { name: "Set budget…" }));
    fireEvent.click(card.getByRole("button", { name: "Clear" }));
    await closed();
    expect(server.callsTo("setBudget").map((c) => (c.input as { budget: unknown }).budget)).toEqual([7.5, "default", null]);
  });

  it("opens the Burn tab and copies the summary", async () => {
    const slot = await renderChip(backend());
    let card = await openCard(slot);
    const actions = card.getByRole("toolbar", { name: "Burn actions" });
    expect([...actions.querySelectorAll("button")].map((b) => [b.textContent, b.querySelector("svg") !== null])).toEqual([
      ["Open details", true],
      ["Set budget…", true],
      ["Copy summary", true],
    ]);
    fireEvent.click(card.getByRole("button", { name: "Copy summary" }));
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied the cost summary"));
    await vi.waitFor(() => expect(card.getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(slot.inspection.experimental_clipboardWrites[0]?.text).toContain("### Cost of “burn UX polish”");

    fireEvent.click(card.getByRole("button", { name: "Open details" }));
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "openThreadPanel", options: { actionId: "burn" } });
    await vi.waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    card = await openCard(slot);
    expect(card.getByText("Open details")).toBeTruthy();
  });
});

it("uses the server's family delta without changing the chip's own total", () => {
 const a=answer();a.family.lastTurnCost=3.25;
 const view=chipView(a,{now:Date.now(),fresh:true,chipShows:'delta'});
 expect(view.suffix?.text).toBe('+$3.25');
 expect(view.value).toBe('$4.82');
});

it("refreshes and animates the family delta when only a known child reports", async () => {
 const current=answer();
 current.family.childCount=1;
 current.family.reportedChildCount=1;
 current.family.children=[{threadId:'thr_child000',title:'Worker',cost:1,calls:1,running:false,model:null,estimated:false}];
 current.family.total=5.82;
 const server=backend(()=>current);
 const slot=await renderChip(server);
 const chip=await slot.findByRole('button',{name:/Thread cost/});
 current.family={...current.family,total:6.82,lastTurnCost:2.31};
 await slot.behavior.emitRealtime('usage',{threadId:'thr_child000'});
 await vi.waitFor(()=>expect(chip.textContent).toContain('+$2.31'));
 expect(server.callsTo('usage')).toHaveLength(2);
});

it("opens the own-thread calculation explicitly inside the chip popover", async () => {
 const current = answer();
 current.report!.agents={coverage:'available',rows:[{id:'native',calls:1,cost:{input:1,output:0,cacheRead:0,cacheWrite:0,total:1},estimated:false}]};
 const slot = await renderChip(backend(()=>current));
 const card = await openCard(slot);
 const calculation = card.getByRole('button', {name:'Cost calculation'});
 await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
 expect(card.queryByRole('tooltip')).toBeNull();
 fireEvent.focus(calculation);
 expect(card.getByRole('tooltip').textContent).toContain('This thread$4.82');
 fireEvent.keyDown(calculation, {key:'Escape'});
 expect(card.queryByRole('tooltip')).toBeNull();
 expect(card.getByTestId('agents-line').textContent).not.toContain('children');
});
