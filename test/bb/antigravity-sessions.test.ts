import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravityAppDataDir,
  antigravityBrainDir,
  catalogRatesOf,
  createAntigravitySessions,
  createBrainDirs,
  extractAntigravityPrompt,
  stripEffortSuffix,
} from "../../extensions/bb/host/antigravity-sessions.js";
import { createHostEntry } from "../../extensions/bb/host/entry.js";
import { harnessName, harnessOf } from "../../extensions/bb/harnesses.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TS = "2026-11-23T11:29:07.000Z";
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

function userInput(content: string, created_at = TS, step_index = 0) {
  return { step_index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at, content };
}

function planner(
  opts: {
    model?: string;
    input?: number;
    cacheRead?: number;
    output?: number;
    status?: string;
    error?: string;
    tools?: string[];
    created_at?: string;
    step?: number;
  } = {},
) {
  return {
    step_index: opts.step ?? 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: opts.status ?? "DONE",
    created_at: opts.created_at ?? TS,
    model: opts.model ?? "gemini-4-hydrogen-high",
    input_tokens: opts.input ?? 1000,
    cache_read_tokens: opts.cacheRead ?? 2000,
    output_tokens: opts.output ?? 500,
    ...(opts.error !== undefined ? { error: opts.error } : {}),
    ...(opts.tools ? { tool_calls: opts.tools.map((name) => ({ name, args: {} })) } : {}),
  };
}

function setup(opts: { withCatalog?: boolean } = {}) {
  const base = mkdtempSync(join(tmpdir(), "burn-agy-"));
  dirs.push(base);
  const dir = join(base, "brain");
  mkdirSync(dir, { recursive: true });
  const modelsPath = join(base, "models.json");
  if (opts.withCatalog !== false) {
    writeFileSync(
      modelsPath,
      JSON.stringify({
        google: {
          models: {
            "gemini-4-hydrogen": { cost: { input: 1.5, output: 7.5, cache_read: 0.075 } },
            "gemini-4-neon": { cost: { input: 3, output: 15, cache_read: 0.15 } },
          },
        },
      }),
    );
  }
  const writeSession = (sessionId: string, rows: unknown[], mtimeSec?: number) => {
    const logs = join(dir, sessionId, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, "transcript.jsonl");
    writeFileSync(file, rows.map(line).join(""));
    if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
    return file;
  };
  return { base, dir, modelsPath, writeSession, reader: createAntigravitySessions({ dir, modelsPath }) };
}

/** Writes `rows` to a conversation's transcript as agy does: to a new file that replaces the old one. */
function rewrite(file: string, rows: unknown[]): void {
  writeFileSync(`${file}.tmp`, rows.map(line).join(""));
  renameSync(`${file}.tmp`, file);
}

describe("antigravity prompt and model helpers", () => {
  it("extracts USER_REQUEST and strips system_instructions", () => {
    const raw =
      "<USER_REQUEST>\n<system_instructions>\nInternal rules\n</system_instructions>\nCheck  Burn\nstatus\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>";
    expect(extractAntigravityPrompt(raw)).toBe("Check Burn status");
    expect(extractAntigravityPrompt("plain   prompt")).toBe("plain prompt");
  });

  it("strips effort suffixes from Antigravity model names", () => {
    expect(stripEffortSuffix("gemini-4-hydrogen-high")).toBe("gemini-4-hydrogen");
    expect(stripEffortSuffix("gemini-4-neon-medium")).toBe("gemini-4-neon");
    expect(stripEffortSuffix("gemini-4-neon-low")).toBe("gemini-4-neon");
    expect(stripEffortSuffix("gemini-4-hydrogen-xhigh")).toBe("gemini-4-hydrogen");
    expect(stripEffortSuffix("gemini-4-hydrogen-max")).toBe("gemini-4-hydrogen");
    expect(stripEffortSuffix("gemini-4-argon")).toBe("gemini-4-argon");
  });

  it("locates brain dir under ~/.gemini/antigravity-cli/brain", () => {
    expect(antigravityBrainDir("/home/me")).toBe("/home/me/.gemini/antigravity-cli/brain");
  });
});

describe("createAntigravitySessions", () => {
  it("prices models by stripping effort suffix against models.dev catalog and counts tools and turns", async () => {
    const s = setup();
    s.writeSession(
      "ses-uuid-1",
      [
        userInput("<USER_REQUEST>\n<system_instructions>skip</system_instructions>Inspect Burn\n</USER_REQUEST>"),
        planner({ model: "gemini-4-hydrogen-high", input: 1_000_000, cacheRead: 2_000_000, output: 100_000, tools: ["read_file", "read_file", "run_command"] }),
        { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: TS, content: "tool output" },
      ],
      1_700_000_000,
    );
    const got = await s.reader.reportOf(["ses-uuid-1", "thr_fallback"], "UTC");
    expect(got?.at).toBe(1_700_000_000_000);
    expect(got?.report.calls).toBe(1);
    expect(got?.report.turnCount).toBe(1);
    expect(got?.report.estimated).toBe(true);
    expect(got?.report.tokens).toMatchObject({ input: 1_000_000, cacheRead: 2_000_000, output: 100_000, cacheWrite: 0 });
    // 1M * 1.5 + 2M * 0.075 + 0.1M * 7.5 = 1.5 + 0.15 + 0.75 = 2.40
    expect(got?.report.cost.total).toBeCloseTo(2.4, 9);
    expect(got?.report.byModel).toMatchObject([{ key: "acp-antigravity/gemini-4-hydrogen-high", calls: 1 }]);
    expect(got?.report.turns[0]).toMatchObject({
      n: 1,
      prompt: "Inspect Burn",
      calls: 1,
      tools: [
        { name: "read_file", count: 2 },
        { name: "run_command", count: 1 },
      ],
    });
  });

  it("falls back to priceOverrides by exact model id, and shows tokens without cost when unpriced", async () => {
    const s = setup({ withCatalog: false });
    s.writeSession("ses-uuid-2", [
      userInput("Hello"),
      planner({ model: "custom-priced-high", input: 1_000_000, cacheRead: 0, output: 100_000 }),
      planner({ model: "custom-unpriced-medium", input: 500, cacheRead: 0, output: 200, step: 2 }),
    ]);

    const unpriced = await s.reader.reportOf(["ses-uuid-2"], "UTC");
    expect(unpriced?.report.calls).toBe(2);
    expect(unpriced?.report.tokens).toMatchObject({ input: 1_000_500, output: 100_200 });
    expect(unpriced?.report.cost.total).toBe(0);
    expect(unpriced?.report.estimated).toBe(false);

    const overridden = await s.reader.reportOf(["ses-uuid-2"], "UTC", {
      prices: { "custom-priced-high": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } },
    });
    // 1M * 2 + 0.1M * 10 = 3.0; custom-unpriced-medium stays 0
    expect(overridden?.report.cost.total).toBeCloseTo(3, 9);
    expect(overridden?.report.estimated).toBe(true);
  });

  it("counts failed PLANNER_RESPONSE calls and ignores GENERIC tool errors", async () => {
    const s = setup();
    s.writeSession("ses-err", [
      userInput("Run check"),
      planner({ model: "gemini-4-neon-medium", input: 0, cacheRead: 0, output: 0, status: "ERROR", error: "quota exceeded" }),
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "ERROR", error: "file does not exist", created_at: TS },
    ]);
    const got = await s.reader.reportOf(["ses-err"], "UTC");
    expect(got?.report.calls).toBe(1);
    expect(got?.report.cost.total).toBe(0);
  });

  it("returns null for missing logs, thread-id fallbacks, and traversal ids", async () => {
    const s = setup();
    expect(await s.reader.reportOf(["missing-id"], "UTC")).toBeNull();
    expect(await s.reader.reportOf(["thr_only"], "UTC")).toBeNull();
    expect(await s.reader.reportOf(["../escape"], "UTC")).toBeNull();
  });

  it("reads appended lines incrementally including split UTF-8 characters", async () => {
    const s = setup();
    const file = s.writeSession("ses-inc", [userInput("First")]);
    appendFileSync(file, line(planner({ model: "gemini-4-neon-low", input: 1_000_000, cacheRead: 0, output: 0 })));
    expect((await s.reader.reportOf(["ses-inc"], "UTC"))?.report.cost.total).toBeCloseTo(3, 9);

    const next = line(userInput("Привет 🔥", TS, 2)) + line(planner({ model: "gemini-4-neon-low", input: 1_000_000, cacheRead: 0, output: 0, step: 3 }));
    const bytes = Buffer.from(next);
    const cut = bytes.indexOf(0xf0) + 2;
    appendFileSync(file, bytes.subarray(0, cut));
    expect((await s.reader.reportOf(["ses-inc"], "UTC"))?.report.calls).toBe(1);

    appendFileSync(file, bytes.subarray(cut));
    const after = await s.reader.reportOf(["ses-inc"], "UTC");
    expect(after?.report.calls).toBe(2);
    expect(after?.report.cost.total).toBeCloseTo(6, 9);
    expect(after?.report.turns.at(-1)?.prompt).toBe("Привет 🔥");
  });

  it("serves Antigravity reports through the Burn host entry", async () => {
    const s = setup();
    s.writeSession("ses-host", [
      userInput("Via host"),
      planner({ model: "gemini-4-hydrogen-high", input: 1_000_000, cacheRead: 0, output: 0 }),
    ]);
    const entry = createHostEntry({ antigravityDir: s.dir, opencodeModels: s.modelsPath });
    const h = experimental_createHostEntryHarness(entry, { experimental_watch: () => ({ dispose: async () => undefined }) });
    const res = await h.experimental_call("reports", {
      harness: "antigravity",
      timeZone: "UTC",
      threads: [{ threadId: "thr_aaaaaaaa", sessionIds: ["ses-host", "thr_aaaaaaaa"] }],
    });
    expect(res.dir).toBe(s.dir);
    expect(res.reports[0]?.report?.calls).toBe(1);
    expect(res.reports[0]?.report?.cost.total).toBeCloseTo(1.5, 9);
    await h.experimental_dispose();
  });
});

describe("catalog pricing cache and override precedence", () => {
  it("lets priceOverrides win over models.dev, like Claude and Codex", async () => {
    const s = setup();
    s.writeSession("ses-override", [
      userInput("Hi"),
      planner({ model: "gemini-4-hydrogen-high", input: 1_000_000, cacheRead: 0, output: 100_000 }),
    ]);
    const got = await s.reader.reportOf(["ses-override"], "UTC", {
      prices: { "gemini-4-hydrogen-high": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 } },
    });
    // 1M * 2 + 0.1M * 10 = 3.0, not the catalog's 1.5 + 0.75.
    expect(got?.report.cost.total).toBeCloseTo(3, 9);
    expect(got?.report.estimated).toBe(true);
  });

  it("looks a model up in the catalog once per cache", () => {
    let scans = 0;
    const catalog = new Proxy(
      { other: { models: { "gemini-pro-orchestrator-neon": { cost: { input: 1, output: 2, cache_read: 0 } } } } },
      { ownKeys(target) { scans += 1; return Reflect.ownKeys(target); } },
    );
    const cache = new Map<string, ReturnType<typeof catalogRatesOf>>();
    expect(catalogRatesOf(catalog, "gemini-pro-orchestrator-neon", cache)).not.toBeNull();
    expect(catalogRatesOf(catalog, "gemini-pro-orchestrator-neon", cache)).not.toBeNull();
    expect(scans).toBe(1);
    expect(catalogRatesOf(catalog, "gemini-pro-orchestrator-neon", new Map())).not.toBeNull();
    expect(scans).toBe(2);
  });
});

const parent = "00000000-0000-0000-0000-000000000001";
const child = "00000000-0000-0000-0000-000000000002";
const rate = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };

describe("built-in Antigravity list prices", () => {
  it("prices Gemini and Claude at built-in list prices without a catalog, and lets the catalog and overrides win", async () => {
    const s = setup({ withCatalog: false });
    s.writeSession(parent, [
      userInput("Hi"),
      planner({ model: "gemini-4-neon-high", input: 1_000_000, cacheRead: 0, output: 0 }),
      planner({ model: "claude-sonnet-5-5-high", input: 0, cacheRead: 0, output: 1_000_000, step: 2 }),
    ]);
    const builtIn = await s.reader.reportOf([parent], "UTC");
    expect(builtIn?.report.coverage).not.toBe("partial");
    expect(builtIn?.report.estimated).toBe(true);
    expect(builtIn?.report.cost.total).toBeCloseTo(3 + 10, 9);
    // An override for the exact model id comes before one for the model without its effort suffix.
    const overridden = await s.reader.reportOf([parent], "UTC", {
      prices: { "gemini-4-neon": { ...rate, input: 4 }, "gemini-4-neon-high": { ...rate, input: 5 } },
    });
    expect(overridden?.report.cost.total).toBeCloseTo(5 + 10, 9);

    const c = setup();
    writeFileSync(c.modelsPath, JSON.stringify({ google: { models: { "gemini-4-neon": { cost: { input: 2, output: 12 } } } } }));
    c.writeSession(parent, [userInput("Hi"), planner({ model: "gemini-4-neon-high", input: 1_000_000, cacheRead: 0, output: 0 })]);
    expect((await c.reader.reportOf([parent], "UTC"))?.report.cost.total).toBeCloseTo(2, 9);
  });

  it("prices Gemini 3.1 Pro's long prompts at its tier above 200k input tokens", async () => {
    const s = setup({ withCatalog: false });
    s.writeSession(parent, [
      userInput("Hi"),
      planner({ model: "gemini-3.1-pro-preview", input: 200_000, cacheRead: 0, output: 0 }),
      planner({ model: "gemini-3.1-pro-preview", input: 300_000, cacheRead: 0, output: 0, step: 2 }),
    ]);
    // 200k at the base $2/M, 300k at the tier's $4/M.
    expect((await s.reader.reportOf([parent], "UTC"))?.report.cost.total).toBeCloseTo(0.4 + 1.2, 9);
  });

  it("prices Antigravity Orchestrator planner and executor aliases via built-in prices, models.dev, and overrides", async () => {
    const s = setup({ withCatalog: false });
    s.writeSession(parent, [
      userInput("Hi"),
      planner({ model: "gemini-pro-orchestrator", input: 1_000_000, cacheRead: 1_000_000, output: 100_000 }),
      planner({ model: "gemini-pro-orchestrator-neon", input: 1_000_000, cacheRead: 0, output: 0, step: 2 }),
      planner({ model: "gemini-pro-orchestrator-argon", input: 1_000_000, cacheRead: 0, output: 0, step: 3 }),
      planner({ model: "gemini-flash-worker-agy", input: 1_000_000, cacheRead: 1_000_000, output: 100_000, step: 4 }),
    ]);
    const builtIn = await s.reader.reportOf([parent], "UTC");
    expect(builtIn?.report.estimated).toBe(true);
    // Carbon: $4 + $0.2 + $2 = $6.2; Neon: $3; Argon: $4; Hydrogen: $1.5 + $0.075 + $0.75 = $2.325
    expect(builtIn?.report.cost.total).toBeCloseTo(6.2 + 3 + 4 + 2.325, 9);

    // An override for the underlying Gemini 4 model applies, while an exact alias override wins first.
    const underlyingOverride = await s.reader.reportOf([parent], "UTC", {
      prices: { "gemini-4-carbon": { input: 5, output: 25, cacheRead: 0.25, cacheWrite: 0 } },
    });
    expect(underlyingOverride?.report.cost.total).toBeCloseTo((5 + 0.25 + 2.5) + 3 + 4 + 2.325, 9);

    const exactOverride = await s.reader.reportOf([parent], "UTC", {
      prices: {
        "gemini-4-carbon": { input: 5, output: 25, cacheRead: 0.25, cacheWrite: 0 },
        "gemini-pro-orchestrator": { input: 6, output: 30, cacheRead: 0.3, cacheWrite: 0 },
      },
    });
    expect(exactOverride?.report.cost.total).toBeCloseTo((6 + 0.3 + 3) + 3 + 4 + 2.325, 9);

    // A models.dev catalog entry for gemini-4-carbon / gemini-4-hydrogen prices Orchestrator steps too.
    const c = setup();
    writeFileSync(
      c.modelsPath,
      JSON.stringify({
        google: {
          models: {
            "gemini-4-carbon": { cost: { input: 2, output: 10, cache_read: 0.1 } },
            "gemini-4-hydrogen": { cost: { input: 1, output: 5, cache_read: 0.05 } },
          },
        },
      }),
    );
    c.writeSession(parent, [
      userInput("Hi"),
      planner({ model: "gemini-pro-orchestrator", input: 1_000_000, cacheRead: 0, output: 0 }),
      planner({ model: "gemini-flash-worker-agy", input: 1_000_000, cacheRead: 0, output: 0, step: 2 }),
    ]);
    expect((await c.reader.reportOf([parent], "UTC"))?.report.cost.total).toBeCloseTo(3, 9);
  });
});

describe("agy steps and compaction", () => {
  it("counts a step written twice once, with its last line", async () => {
    const s = setup();
    s.writeSession(parent, [
      userInput("Hi"),
      planner({ input: 1_000_000, cacheRead: 0, output: 0 }),
      planner({ input: 1_000_000, cacheRead: 0, output: 0 }),
      planner({ input: 2_000_000, cacheRead: 0, output: 0, step: 3 }),
      planner({ input: 1_000_000, cacheRead: 0, output: 0, step: 3 }),
    ]);
    const got = await s.reader.reportOf([parent, parent], "UTC");
    expect(got?.report).toMatchObject({ calls: 2, tokens: { input: 2_000_000 } });
  });

  it("keeps steps agy compacted away after Burn read them, and says so when it never did", async () => {
    const s = setup();
    const call = (step: number) => planner({ input: 1_000_000, cacheRead: 0, output: 0, step, model: "gemini-4-neon-high" });
    const file = s.writeSession(parent, [userInput("Hi"), call(1), call(2)]);
    expect((await s.reader.reportOf([parent], "UTC"))?.report.calls).toBe(2);
    appendFileSync(file, line(call(3)));
    // Compaction replaces the transcript with one that starts after the steps it summarised.
    rewrite(file, [{ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", created_at: TS, content: "summary" }, call(4), call(5)]);
    const got = await s.reader.reportOf([parent], "UTC");
    expect(got?.report).toMatchObject({ calls: 4, tokens: { input: 4_000_000 } });
    expect(got?.report.cost.total).toBeCloseTo(12, 9);
    expect(got?.report.coverage).not.toBe("partial");
    expect(got?.report.turns).toHaveLength(1);

    const fresh = createAntigravitySessions({ dir: s.dir, modelsPath: s.modelsPath });
    const after = await fresh.reportOf([parent], "UTC");
    expect(after?.report).toMatchObject({ calls: 2, coverage: "partial", coverageNote: expect.stringContaining("compacted") });
  });
});

describe("Antigravity Provider +, profiles and forks", () => {
  it("names models after the thread's own provider", async () => {
    const s = setup();
    s.writeSession(parent, [userInput("Hi"), planner({ model: "gemini-4-neon-high" })]);
    const acp = await s.reader.reportOf([parent], "UTC");
    expect(acp?.report.byModel).toMatchObject([{ key: "acp-antigravity/gemini-4-neon-high" }]);
    const plus = await s.reader.reportOf([parent], "UTC", { provider: "antigravity-plus" });
    expect(plus?.report.byModel).toMatchObject([{ key: "antigravity-plus/gemini-4-neon-high" }]);
    for (const providerId of ["acp-antigravity", "antigravity-plus"]) expect(harnessOf(providerId).reader).toBe("antigravity-log");
    expect(harnessName("antigravity-plus")).not.toBe(harnessName("acp-antigravity"));
  });

  it("leaves out the steps a fork copied from its parent and keeps new ones made in the same second", async () => {
    const s = setup();
    const copied = [userInput("Hi"), planner({ input: 1_000_000, cacheRead: 0, output: 0 })];
    s.writeSession(parent, copied);
    s.writeSession(child, [...copied, planner({ input: 2_000_000, cacheRead: 0, output: 0, step: 2 })]);
    const got = await s.reader.reportOf([child], "UTC", { since: Date.parse(TS) + 123, parentSessionIds: [parent] });
    expect(got?.report).toMatchObject({ calls: 1, tokens: { input: 2_000_000 } });
    expect(got?.report.coverage).not.toBe("partial");
    // A later fork leaves out everything before it.
    const later = await s.reader.reportOf([child], "UTC", { since: Date.parse(TS) + 5000, parentSessionIds: [parent] });
    expect(later).toBeNull();
  });

  it("finds a conversation where Antigravity Provider + bound it, then in the host's profiles", async () => {
    const s = setup();
    const home = join(s.base, "home");
    const other = join(s.base, "work-profile");
    const bindingsPath = join(s.base, "profile-bindings.json");
    const put = (brain: string, id: string) => {
      const logs = join(brain, id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), [userInput("Hi"), planner()].map(line).join(""));
    };
    put(join(other, "brain"), parent);
    put(join(home, ".gemini", "antigravity-cli", "brain"), child);
    writeFileSync(bindingsPath, JSON.stringify({ version: 1, bindings: [{ threadId: "thr_a", appDataDir: other, sessionIds: [parent] }] }));
    const sessions = createAntigravitySessions({ dir: createBrainDirs({ env: {}, home, bindingsPath }), modelsPath: s.modelsPath });
    expect((await sessions.reportOf([parent], "UTC"))?.report.calls).toBe(1);
    expect((await sessions.reportOf([child], "UTC"))?.report.calls).toBe(1);
    expect(sessions.dirs).toEqual([join(home, ".gemini", "antigravity-cli", "brain")]);
  });

  it("follows agy's directory rules for the profile variables", () => {
    const home = "/home/me";
    expect(antigravityAppDataDir({}, home)).toBe(join(home, ".gemini", "antigravity-cli"));
    expect(antigravityAppDataDir({ BB_ANTIGRAVITY_GEMINI_DIR: ".gemini-work", BB_ANTIGRAVITY_APP_DATA_DIR: "agy" }, home)).toBe(join(home, ".gemini-work", "agy"));
    expect(antigravityAppDataDir({ BB_ANTIGRAVITY_GEMINI_DIR: "/srv/g", BB_ANTIGRAVITY_APP_DATA_DIR: " " }, home)).toBe(join("/srv/g", "antigravity-cli"));
    expect(antigravityAppDataDir({ BB_ANTIGRAVITY_APP_DATA_DIR: "/srv/abs" }, home)).toBe("/srv/abs");
    expect(antigravityBrainDir(home, { BB_ANTIGRAVITY_APP_DATA_DIR: "/srv/abs" })).toBe(join("/srv/abs", "brain"));
  });

  it("passes the thread's provider and fork through the Burn host entry", async () => {
    const s = setup();
    s.writeSession(parent, [userInput("Hi"), planner({ model: "gemini-4-neon-high" })]);
    const entry = createHostEntry({ antigravityDir: s.dir, opencodeModels: s.modelsPath });
    const h = experimental_createHostEntryHarness(entry, { experimental_watch: () => ({ dispose: async () => undefined }) });
    const res = await h.experimental_call("reports", {
      harness: "antigravity",
      timeZone: "UTC",
      threads: [
        { threadId: "thr_aaaaaaaa", sessionIds: [parent], providerId: "antigravity-plus" },
        { threadId: "thr_bbbbbbbb", sessionIds: [parent], since: Date.parse(TS) + 5000, parentSessionIds: [child] },
      ],
    });
    expect(res.reports[0]?.report?.byModel).toMatchObject([{ key: "antigravity-plus/gemini-4-neon-high" }]);
    expect(res.reports[1]?.report).toBeNull();
    await h.experimental_dispose();
  });
});
