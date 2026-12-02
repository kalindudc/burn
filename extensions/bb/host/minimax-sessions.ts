import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PriceOverrides } from "../../../src/prices.js";
import { buildReport, promptExcerpt, type EntryLike, type UsageReport } from "../../../src/report.js";
import { ollamaCost } from "./ollama-prices.js";

export const minimaxPaths = (env: NodeJS.ProcessEnv = process.env, home = homedir()) => {
  const root = env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim() || join(home, ".minimax");
  return {
    database: join(root, "v2", "sqlite", "runtime-state.sqlite"),
    sessionsDir: join(root, "v2", "sessions"),
  };
};
export const minimaxDbPath = (env: NodeJS.ProcessEnv = process.env, home = homedir()) => minimaxPaths(env, home).database;

const FILE_LIMIT = 64 * 1024 * 1024;
const ROW_LIMIT = 20_000;
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
const object = (v: unknown): Record<string, any> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, any> : null;
const valid = (s: string) => /^[A-Za-z0-9_-]+$/.test(s) && !s.startsWith("thr_");

function safeMessagesPath(sessionsDir: string, relDir: string): string | null {
  const trimmed = relDir.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) return null;
  const base = resolve(sessionsDir);
  const target = resolve(base, trimmed, "messages.jsonl");
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return target;
}

export function createMinimaxSessions(opts: { path: string; sessionsDir?: string }) {
  const sessionsDir = opts.sessionsDir ?? join(dirname(dirname(opts.path)), "sessions");
  return {
    async reportOf(sessionIds: readonly string[], timeZone: string, own: { since?: number; prices?: PriceOverrides } = {}): Promise<{ report: UsageReport; at: number } | null> {
      let info;
      try { info = await stat(opts.path); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
      const db = new DatabaseSync(opts.path, { readOnly: true }), entries: EntryLike[] = [];
      let found = 0, missing = 0, partial = own.since !== undefined, unpriced = false, at = info.mtimeMs;
      const pushRecord = (raw: Record<string, any>, fallbackTs: number): { assistant: boolean } => {
        const msg = object(raw.message) ?? raw;
        const role = msg.role;
        const ts = num(msg.timestamp) || num(raw.timestamp) || num(raw.created_at_ms) || fallbackTs;
        if (!ts || ts > 8.64e15 || (own.since !== undefined && ts < own.since)) return { assistant: false };
        if (role === "user") {
          const content = msg.content;
          if (typeof content === "string" || Array.isArray(content)) {
            entries.push({ type: "message", timestamp: new Date(ts).toISOString(), message: { role: "user", content: promptExcerpt(content) } } as EntryLike);
          }
          return { assistant: false };
        }
        if (role !== "assistant") return { assistant: false };
        const usage = object(msg.usage);
        if (!usage) return { assistant: false };
        const provider = typeof msg.provider === "string" ? msg.provider : "";
        const model = typeof msg.model === "string" ? msg.model : "";
        const cloud = provider === "ollama-cloud" || provider === "custom_provider:ollama-cloud-minimax";
        const priced = ollamaCost(cloud ? "ollama-cloud" : provider, model, {
          input: num(usage.input), output: num(usage.output), cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite),
        }, ts, own.prices);
        unpriced ||= priced.partial;
        entries.push({
          type: "message", timestamp: new Date(ts).toISOString(),
          message: { role: "assistant", provider: provider || "unknown", model: model || "unknown",
            usage: { input: num(usage.input), output: num(usage.output), cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite), cost: priced.cost, estimated: priced.priced } },
        } as EntryLike);
        at = Math.max(at, ts);
        return { assistant: true };
      };
      try {
        const hasRelDir = db.prepare("SELECT 1 FROM pragma_table_info('local_runtime_sessions') WHERE name = 'history_relative_dir'").get() !== undefined;
        const hasHistoryRows = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_runtime_pi_history_rows'").get() !== undefined;
        const hasTokenUsage = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'local_runtime_token_usage'").get() !== undefined;
        for (const id of new Set(sessionIds.filter(valid))) {
          const sessionRow = (hasRelDir
            ? db.prepare("SELECT history_relative_dir FROM local_runtime_sessions WHERE session_id = ?").get(id)
            : db.prepare("SELECT 1 FROM local_runtime_sessions WHERE session_id = ?").get(id)) as { history_relative_dir?: unknown } | undefined;
          if (!sessionRow) { missing++; continue; }
          found++;
          let assistantCount = 0;
          if (hasRelDir && typeof sessionRow.history_relative_dir === "string") {
            const msgPath = safeMessagesPath(sessionsDir, sessionRow.history_relative_dir);
            if (msgPath) {
              let msgStat;
              try { msgStat = await stat(msgPath); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
              if (msgStat) {
                at = Math.max(at, msgStat.mtimeMs);
                if (msgStat.size > FILE_LIMIT) {
                  partial = true;
                } else if (msgStat.size > 0) {
                  const lines = (await readFile(msgPath, "utf8")).split("\n").filter(Boolean);
                  const sliced = lines.length > ROW_LIMIT ? (partial = true, lines.slice(-ROW_LIMIT)) : lines;
                  for (const line of sliced) {
                    try {
                      const raw = object(JSON.parse(line));
                      if (!raw) { partial = true; continue; }
                      if (pushRecord(raw, msgStat.mtimeMs).assistant) assistantCount++;
                    } catch { partial = true; }
                  }
                }
              }
            }
          }
          // Fall back to legacy SQLite pi-history rows when file-based messages.jsonl has no assistant history.
          if (assistantCount === 0 && hasHistoryRows) {
            const rows = db.prepare("SELECT created_at_ms, data_json FROM local_runtime_pi_history_rows WHERE session_id = ? ORDER BY id DESC LIMIT 20001").all(id);
            if (rows.length > ROW_LIMIT) { rows.pop(); partial = true; }
            for (const row of rows.reverse()) {
              try {
                const raw = object(JSON.parse(String(row.data_json)));
                if (!raw) { partial = true; continue; }
                if (pushRecord(raw, num(row.created_at_ms)).assistant) assistantCount++;
              } catch { partial = true; }
            }
          }
          // A usage ledger without message history cannot be priced safely by provider.
          if (assistantCount === 0 && hasTokenUsage && db.prepare("SELECT 1 FROM local_runtime_token_usage WHERE session_id = ? LIMIT 1").get(id)) partial = true;
        }
      } finally { db.close(); }
      if (!found || !entries.some(e => (e as EntryLike & { message?: { role?: string } }).message?.role === "assistant")) return null;
      const report = buildReport(entries.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)), null, { timeZone });
      const historyPartial = partial || missing > 0;
      if (historyPartial || unpriced) {
        report.coverage = "partial";
        const notes: string[] = [];
        if (historyPartial) notes.push("Partial MiniMax history: some sessions or provider identities may be unavailable.");
        if (unpriced) notes.push("Partial estimate: some models or cache writes have no known Ollama price.");
        report.coverageNote = notes.join(" ");
      }
      return { report, at };
    },
  };
}
