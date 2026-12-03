import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, expect, it } from "vitest";
import { createGrokSessions } from "../../extensions/bb/host/grok-sessions.js";
import { createHostEntry } from "../../extensions/bb/host/entry.js";

const session = "01111111-1111-7111-8111-111111111111";
const second = "02222222-2222-7222-8222-222222222222";
const endedAt = "2026-12-01T21:10:00Z";
const usage = {
  inputTokens: 24955, outputTokens: 42, cachedReadTokens: 1664, cacheCreationTokens: 10,
  reasoningTokens: 38, modelCalls: 3, costUsdTicks: 476660000,
};
const turn = { ...usage, turnNumber: 1, endedAt, primaryModelId: "grok-4.7-build", modelUsage: { "grok-4.7-build": usage } };

const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "burn-grok-"));
  temp.push(dir);
  const write = (id: string, turns: unknown[], workspace = "%2Ftmp%2Fworkspace") => {
    const path = join(dir, workspace, id);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "usage.json"), JSON.stringify({ sessionId: id, session: { ...usage, turnCount: turns.length }, turns }));
  };
  return { dir, write, sessions: createGrokSessions(dir) };
}

it("reports Grok's cost, tokens and model calls through the BB host contract", async () => {
  const { dir, write } = setup();
  write(session, [turn], "C%3A%5CUsers%5Cworkspace");
  const host = experimental_createHostEntryHarness(createHostEntry({ grokDir: dir }));
  const result = await host.experimental_call("reports", {
    harness: "grok", timeZone: "Europe/Moscow",
    threads: [{ threadId: "thr_groktest", sessionIds: [session, session, "thr_groktest"] }],
  });
  expect(result).toMatchObject({
    dir,
    reports: [{ report: {
      calls: 3,
      turnCount: 1,
      lastTurnCost: 0.047666,
      cost: { total: 0.047666 },
      tokens: { input: 23281, output: 42, cacheRead: 1664, cacheWrite: 10, reasoning: 38 },
      possiblyUnpriced: false,
      estimated: false,
      byModel: [{ key: "acp-grok/grok-4.7-build", calls: 3, cost: 0.047666, tokens: 24997 }],
      turns: [{ calls: 3, cost: 0.047666, callCosts: [], prompt: "" }],
      days: [{ day: "2026-12-02", calls: 3, prompts: 1 }],
      utcDays: [{ day: "2026-12-01", calls: 3 }],
      hours: [{ calls: 3 }],
    } }],
  });
});

it("excludes inherited turns and marks missing session history or costs", async () => {
  const { write, sessions } = setup();
  const unstamped = { ...turn, endedAt: "2026-12-02T08:00:00Z", turnNumber: 2, primaryModelId: "grok-unknown-preview", costUsdTicks: undefined, modelUsage: undefined };
  write(session, [turn, unstamped]);
  const got = await sessions.reportOf([session, second], "UTC", Date.parse("2026-12-02"));
  expect(got?.report).toMatchObject({
    calls: 3, turnCount: 1, cost: { total: 0 }, coverage: "partial", possiblyUnpriced: true,
    coverageNote: "Some Grok Build usage history is unavailable. Grok Build did not report a complete cost for every call.",
  });
});

it("keeps the aggregate turn cost when the per-model rows do not cover it", async () => {
  const { write, sessions } = setup();
  const secondUsage = { ...usage, costUsdTicks: undefined };
  write(session, [{ ...turn, modelUsage: { "grok-4.7-build": secondUsage } }]);
  const got = await sessions.reportOf([session], "UTC");
  expect(got?.report).toMatchObject({
    calls: 3, cost: { total: 0.047666 },
    byModel: [{ key: "acp-grok/grok-4.7-build", cost: 0.047666 }],
  });
});

it("estimates cache-creation tokens at the input rate, matching Grok's recorded cost", async () => {
  const { write, sessions } = setup();
  const { costUsdTicks, ...noTicks } = usage;
  write(session, [{ ...turn, ...noTicks, costUsdTicks: undefined, modelUsage: { "grok-4.7-build": noTicks } }]);
  const got = await sessions.reportOf([session], "UTC");
  expect(got?.report).toMatchObject({ estimated: true, possiblyUnpriced: false, tokens: { cacheWrite: 10 } });
  expect(got?.report.cost.cacheWrite).toBeCloseTo(0.00002, 12);
  expect(got?.report.cost.total).toBeCloseTo(costUsdTicks / 10_000_000_000, 12);
});

it("reads agent-host usage.json without costUsdTicks and estimates cost from GROK_PRICES", async () => {
  const { dir } = setup();
  const sessionDir = join(dir, "agent-host", "sessions", session);
  mkdirSync(sessionDir, { recursive: true });
  const noCost = {
    inputTokens: 11709557, outputTokens: 117994, cachedReadTokens: 11325056, cacheCreationTokens: 0,
    reasoningTokens: 59472, modelCalls: 76,
  };
  const turn1097 = { ...noCost, turnNumber: 1, endedAt, primaryModelId: "grok-4.7", modelUsage: { "grok-4.7": noCost } };
  writeFileSync(join(sessionDir, "usage.json"), JSON.stringify({ sessionId: session, session: { turnCount: 1 }, turns: [turn1097] }));

  const host = experimental_createHostEntryHarness(createHostEntry({ grokDir: dir }));
  const result = await host.experimental_call("reports", {
    harness: "grok", timeZone: "UTC",
    threads: [{ threadId: "thr_grok1097", sessionIds: [session] }],
  });
  // Uncached input: 384,501 * $2/1M = 0.769002; cacheRead: 11,325,056 * $0.5/1M = 5.662528; output: 117,994 * $6/1M = 0.707964.
  const expectedTotal = 0.769002 + 5.662528 + 0.707964;
  expect(result).toMatchObject({
    dir,
    reports: [{ report: {
      calls: 76,
      turnCount: 1,
      estimated: true,
      possiblyUnpriced: false,
      tokens: { input: 384501, output: 117994, cacheRead: 11325056, cacheWrite: 0, reasoning: 59472 },
      byModel: [{ key: "acp-grok/grok-4.7", calls: 76 }],
    } }],
  });
  const got = (result.reports[0] as { report: { cost: { total: number }; coverageNote?: string } }).report;
  expect(got.cost.total).toBeCloseTo(expectedTotal, 9);
  expect(got.coverageNote).toBeUndefined();
});

it("prefers Burn priceOverrides over built-in Grok rates when costUsdTicks is absent", async () => {
  const { dir } = setup();
  const sessionDir = join(dir, session);
  mkdirSync(sessionDir, { recursive: true });
  const noCost = { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 500_000, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 2 };
  const flatTurn = { ...noCost, turnNumber: 1, endedAt, primaryModelId: "grok-4.7", modelUsage: { "grok-4.7": noCost } };
  writeFileSync(join(sessionDir, "usage.json"), JSON.stringify({ sessionId: session, session: { turnCount: 1 }, turns: [flatTurn] }));

  const host = experimental_createHostEntryHarness(createHostEntry({ grokDir: dir }));
  const result = await host.experimental_call("reports", {
    harness: "grok", timeZone: "UTC",
    prices: { "grok-4.7": { input: 10, output: 20, cacheRead: 1, cacheWrite: 0 } },
    threads: [{ threadId: "thr_grokoverride", sessionIds: [session] }],
  });
  // Uncached input: 500k * $10/1M = 5; cacheRead: 500k * $1/1M = 0.5; output: 100k * $20/1M = 2 => 7.5.
  expect(result.reports[0]).toMatchObject({
    report: {
      calls: 2,
      estimated: true,
      possiblyUnpriced: false,
      cost: { input: 5, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 7.5 },
    },
  });
});
