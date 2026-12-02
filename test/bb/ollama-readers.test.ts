import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createDshSessions, dshSessionsDir } from "../../extensions/bb/host/dsh-sessions.js";
import { createHostEntry } from "../../extensions/bb/host/entry.js";
import { createHermesSessions, hermesDir } from "../../extensions/bb/host/hermes-sessions.js";
import { createMinimaxSessions, minimaxDbPath, minimaxPaths } from "../../extensions/bb/host/minimax-sessions.js";
import { createMirrorSessions, mirrorDbPath } from "../../extensions/bb/host/mirror-sessions.js";
import { ollamaCost } from "../../extensions/bb/host/ollama-prices.js";
import { createZcodeSessions, zcodePaths } from "../../extensions/bb/host/zcode-sessions.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp() { const d = mkdtempSync(join(tmpdir(), "burn-ollama-")); dirs.push(d); return d; }
const tokens = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 };

it("resolves harness data directories from environment overrides before home defaults", () => {
  expect(dshSessionsDir({ DSH_HOME: " /custom/dsh " }, "/home/me")).toBe("/custom/dsh/sessions");
  expect(dshSessionsDir({}, "/home/me")).toBe("/home/me/.dsh/sessions");

  expect(zcodePaths({ ZCODE_HOME: "/custom/zcode", ZCODE_DATA_BASE_DIR: "/ignored" }, "/home/me")).toEqual({
    mapping: "/custom/zcode/v2/acp-lazy-sessions.json",
    database: "/custom/zcode/cli/db/db.sqlite",
  });
  expect(zcodePaths({ ZCODE_DATA_BASE_DIR: "/alt/zcode" }, "/home/me")).toEqual({
    mapping: "/alt/zcode/v2/acp-lazy-sessions.json",
    database: "/alt/zcode/cli/db/db.sqlite",
  });
  expect(zcodePaths({}, "/home/me")).toEqual({
    mapping: "/home/me/.zcode/v2/acp-lazy-sessions.json",
    database: "/home/me/.zcode/cli/db/db.sqlite",
  });

  expect(mirrorDbPath({ MIRROR_STATE_DB: " /custom/mirror.db " }, "/home/me")).toBe("/custom/mirror.db");
  expect(mirrorDbPath({}, "/home/me")).toBe("/home/me/.mirror/state.db");

  expect(minimaxPaths({ MINIMAX_DATA_DIR: "/custom/minimax", MAVIS_DATA_DIR: "/ignored" }, "/home/me")).toEqual({
    database: "/custom/minimax/v2/sqlite/runtime-state.sqlite",
    sessionsDir: "/custom/minimax/v2/sessions",
  });
  expect(minimaxDbPath({ MAVIS_DATA_DIR: "/custom/mavis" }, "/home/me")).toBe("/custom/mavis/v2/sqlite/runtime-state.sqlite");
  expect(minimaxDbPath({}, "/home/me")).toBe("/home/me/.minimax/v2/sqlite/runtime-state.sqlite");

  expect(hermesDir({ HERMES_HOME: " /custom/hermes " }, "/home/me")).toBe("/custom/hermes");
  expect(hermesDir({}, "/home/me")).toBe("/home/me/.hermes");
  expect(hermesDir({})).toBe(join(homedir(), ".hermes"));
});

it("prices Ollama Cloud models accurately, applies DeepSeek UTC off-peak, and respects overrides", () => {
  const peak = Date.parse("2026-11-16T14:00:00Z"), weekend = Date.parse("2026-11-14T14:00:00Z");
  expect(ollamaCost("ollama-cloud", "deepseek-v4.1-flash", tokens, peak).cost.total).toBeCloseTo(1.506);
  expect(ollamaCost("ollama-cloud", "deepseek-v4.1-flash", tokens, weekend).cost.total).toBeCloseTo(0.753);
  expect(ollamaCost("ollama-cloud", "nemotron-3-ultra", tokens, peak).cost).toMatchObject({ input: 0.1, cacheRead: 0.1, output: 3, total: 3.2 });
  expect(ollamaCost("ollama-cloud", "gemma4", tokens, peak).cost.total).toBeCloseTo(0.59);
  expect(ollamaCost("ollama-cloud", "hy4", tokens, peak).cost.total).toBeCloseTo(3.377);
  expect(ollamaCost("other", "deepseek-v4.1-flash", tokens, peak).priced).toBe(false);
  expect(ollamaCost("other", "custom-model", tokens, peak, { "other/custom-model": { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } })).toMatchObject({
    priced: true,
    partial: false,
    cost: { total: 6 },
  });
  expect(ollamaCost("ollama-cloud", "unknown", tokens, peak).partial).toBe(true);
});

it("reads exact DSH compressed frames and joins history and unpriced coverage notes", async () => {
  const d = tmp(), p = join(d, "work", "session_a"); mkdirSync(p, { recursive: true });
  const row = { type: "assistant/message", time: Date.parse("2026-11-16T14:00:00Z"),
    data: { usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20 }, message: { source: { provider: "ollama-cloud", model: "deepseek-v4.1-flash" } } } };
  const unknownRow = { type: "assistant/message", time: Date.parse("2026-11-16T14:01:00Z"),
    data: { usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0 }, message: { source: { provider: "other", model: "custom" } } } };
  const frames = [{ type: "session" }, row].map(x => zstdCompressSync(Buffer.from(JSON.stringify(x) + "\n")));
  writeFileSync(join(p, "session.v3.jsonl.zstd"), Buffer.concat(frames));
  const result = await createDshSessions({ dir: d }).reportOf(["session_a", "thr_bb"], "UTC");
  expect(result?.report.calls).toBe(1);
  expect(result?.report.tokens).toMatchObject({ input: 100, cacheRead: 20, output: 10 });
  expect(result?.report.cost.total).toBeCloseTo((100 * 0.3 + 20 * 0.006 + 10 * 1.2) / 1e6);

  writeFileSync(join(p, "session.v3.jsonl.zstd"), Buffer.concat([{ type: "session" }, row, unknownRow].map(x => zstdCompressSync(Buffer.from(JSON.stringify(x) + "\n")))));
  const combined = await createDshSessions({ dir: d }).reportOf(["session_a", "session_missing"], "UTC");
  expect(combined?.report.calls).toBe(2);
  expect(combined?.report.coverage).toBe("partial");
  expect(combined?.report.coverageNote).toContain("Partial DSH history");
  expect(combined?.report.coverageNote).toContain("no known Ollama price");
});

it("maps BB ZCode sessions to usage rows, excludes cached input, and joins coverage notes", async () => {
  const d = tmp(), path = join(d, "db.sqlite"), mapping = join(d, "sessions.json");
  writeFileSync(mapping, JSON.stringify({ abc: { zcodeSid: "sess_a" } }));
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE model_usage(session_id TEXT, provider_id TEXT, model_id TEXT, status TEXT, started_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER); CREATE TABLE session_task_link(parent_session_id TEXT)");
  db.prepare("INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess_a", "ollama-cloud", "glm-5.3-flash", "completed", Date.parse("2026-11-16T14:00:00Z"), 100, 10, 80, 0);
  db.prepare("INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("sess_a", "other", "unpriced", "completed", Date.parse("2026-11-16T14:01:00Z"), 50, 5, 0, 0);
  db.prepare("INSERT INTO session_task_link VALUES (?)").run("sess_a");
  db.close();
  const result = await createZcodeSessions({ mapping, database: path }).reportOf(["abc", "thr_bb"], "UTC");
  expect(result?.report.tokens).toMatchObject({ input: 70, cacheRead: 80, output: 15 });
  expect(result?.report.cost.total).toBeCloseTo((20 * 0.15 + 80 * 0.03 + 10 * 0.5) / 1e6);
  expect(result?.report.coverageNote).toContain("Partial ZCode history");
  expect(result?.report.coverageNote).toContain("no known Ollama price");
});

const variable = (n: number): Buffer => { const a = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; a.push(b); } while (n); return Buffer.from(a); };
const vint = (key: number, value: number) => Buffer.concat([variable(key * 8), variable(value)]);
const data = (key: number, value: Buffer | string) => { const b = Buffer.from(value); return Buffer.concat([variable(key * 8 + 2), variable(b.length), b]); };

it("reads Mirror protobuf usage only when its inference host is Ollama and keeps both partial notes", async () => {
  const d = tmp(), path = join(d, "state.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE react_session(id TEXT); CREATE TABLE react_entry(session_id TEXT, sequence INTEGER, payload BLOB)");
  db.prepare("INSERT INTO react_session VALUES (?)").run("session_a");
  const usage = Buffer.concat([vint(1, 100), vint(2, 10), vint(3, 80)]);
  const stamp = vint(1, 1794837600);
  const config = Buffer.concat([data(1, "beam"), data(3, "https://ollama.com/v1")]);
  const msg = Buffer.concat([data(3, stamp), data(4, data(5, usage)), data(8, config)]);
  db.prepare("INSERT INTO react_entry VALUES (?, ?, ?)").run("session_a", 1, msg);
  const nonOllama = Buffer.concat([data(3, stamp), data(4, data(5, usage)), data(8, Buffer.concat([data(1, "other-m"), data(3, "https://api.openai.com/v1")]))]);
  db.prepare("INSERT INTO react_entry VALUES (?, ?, ?)").run("session_a", 2, nonOllama);
  db.close();
  const result = await createMirrorSessions({ path }).reportOf(["session_a", "session_missing"], "UTC");
  expect(result?.report.calls).toBe(2);
  expect(result?.report.tokens).toMatchObject({ input: 40, cacheRead: 160, output: 20 });
  expect(result?.report.cost.total).toBeCloseTo((20 * 0.125 + 80 * 0.015 + 10 * 0.4) / 1e6);
  expect(result?.report.coverageNote).toContain("Partial Mirror history");
  expect(result?.report.coverageNote).toContain("no known Ollama price");
});

it("reads MiniMax v2 messages.jsonl and falls back to legacy SQLite rows while keeping non-Ollama calls", async () => {
  const d = tmp();
  const dbDir = join(d, "v2", "sqlite");
  const sessionsDir = join(d, "v2", "sessions");
  const relDir = "2026/11/16/14-00-00-000-session_a";
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(join(sessionsDir, relDir), { recursive: true });
  const path = join(dbDir, "runtime-state.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE local_runtime_sessions(session_id TEXT, history_relative_dir TEXT); CREATE TABLE local_runtime_pi_history_rows(id INTEGER, session_id TEXT, created_at_ms INTEGER, data_json TEXT); CREATE TABLE local_runtime_token_usage(session_id TEXT)");
  db.prepare("INSERT INTO local_runtime_sessions VALUES (?, ?)").run("mvs_v2", relDir);
  db.prepare("INSERT INTO local_runtime_sessions VALUES (?, ?)").run("mvs_legacy", "");
  db.prepare("INSERT INTO local_runtime_sessions VALUES (?, ?)").run("mvs_escape", "../../outside");
  const ts = Date.parse("2026-11-16T14:00:00Z");
  writeFileSync(
    join(sessionsDir, relDir, "messages.jsonl"),
    [
      JSON.stringify({ message_id: "u1", turn_id: "t1", message: { role: "user", timestamp: ts - 5, content: "Check prices" } }),
      JSON.stringify({ message_id: "a1", turn_id: "t1", message: { role: "assistant", timestamp: ts, provider: "custom_provider:ollama-cloud-minimax", model: "minimax-m3.1-flash", usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 0 } } }),
      JSON.stringify({ message_id: "a2", turn_id: "t1", message: { role: "assistant", timestamp: ts + 10, provider: "minimax", model: "minimax-m3", usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } } }),
    ].join("\n") + "\n",
  );
  const legacyMsg = { role: "assistant", provider: "ollama-cloud", model: "minimax-m3", usage: { input: 100, output: 10, cacheRead: 20, cacheWrite: 0 } };
  db.prepare("INSERT INTO local_runtime_pi_history_rows VALUES (?, ?, ?, ?)").run(1, "mvs_legacy", ts + 20, JSON.stringify(legacyMsg));
  db.close();

  const v2 = await createMinimaxSessions({ path, sessionsDir }).reportOf(["mvs_v2", "mvs_missing"], "UTC");
  expect(v2?.report.calls).toBe(2);
  expect(v2?.report.turnCount).toBe(1);
  expect(v2?.report.turns[0]?.prompt).toBe("Check prices");
  expect(v2?.report.tokens).toMatchObject({ input: 150, output: 15, cacheRead: 20 });
  expect(v2?.report.cost.total).toBeCloseTo((100 * 0.15 + 20 * 0.015 + 10 * 0.6) / 1e6);
  expect(v2?.report.coverageNote).toContain("Partial MiniMax history");
  expect(v2?.report.coverageNote).toContain("no known Ollama price");

  const legacy = await createMinimaxSessions({ path }).reportOf(["mvs_legacy"], "UTC");
  expect(legacy?.report.calls).toBe(1);
  expect(legacy?.report.cost.total).toBeCloseTo((100 * 0.6 + 20 * 0.12 + 10 * 2.4) / 1e6);
  expect(await createMinimaxSessions({ path, sessionsDir }).reportOf(["mvs_escape"], "UTC")).toBeNull();
});

it("keeps mixed-provider Hermes sessions instead of returning null and joins coverage notes", async () => {
  const d = tmp(), path = join(d, "state.db"), db = new DatabaseSync(path);
  db.exec("CREATE TABLE sessions(id TEXT); CREATE TABLE session_model_usage(session_id TEXT,model TEXT,billing_provider TEXT,billing_base_url TEXT,api_call_count INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,first_seen REAL,last_seen REAL)");
  db.prepare("INSERT INTO sessions VALUES (?)").run("session_a");
  db.prepare("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("session_a", "minimax-m3", "ollama-cloud", "https://ollama.com/v1", 3, 100, 10, 20, 0, 1794837600, 1794837900);
  db.prepare("INSERT INTO session_model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("session_a", "gpt-6-luna", "openai-codex", "https://chatgpt.com/backend-api/codex", 2, 50, 5, 0, 0, 1794837601, 1794837901);
  db.close();
  const got = await createHermesSessions({ dir: d }).reportOf(["session_a"], "UTC");
  expect(got?.report.calls).toBe(5);
  expect(got?.report.tokens).toMatchObject({ input: 150, output: 15, cacheRead: 20 });
  expect(got?.report.coverage).toBe("partial");
  expect(got?.report.cost.total).toBeCloseTo((100 * 0.6 + 20 * 0.12 + 10 * 2.4) / 1e6);
  expect(got?.report.coverageNote).toContain("Partial Hermes history");
  expect(got?.report.coverageNote).toContain("no known Ollama price");
});

it("routes all five Ollama harnesses through the host RPC contract", async () => {
  const d = tmp();
  const h = experimental_createHostEntryHarness(createHostEntry({
    piDirs: () => [d],
    dshDir: d,
    zcodeMapping: join(d, "missing.json"),
    zcodeDatabase: join(d, "missing.sqlite"),
    mirrorDb: join(d, "missing-mirror.db"),
    minimaxDb: join(d, "missing-minimax.sqlite"),
    hermesDir: d,
  }));
  for (const harness of ["dsh", "zcode", "mirror", "minimax", "hermes"] as const) {
    const res = await h.experimental_call("reports", { harness, timeZone: "UTC", threads: [{ threadId: "thr_00000001", sessionIds: ["session_missing"] }] });
    expect(res.reports[0]?.report).toBeNull();
  }
  await h.experimental_dispose();
});
