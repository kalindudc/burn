import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { UsageReport } from "../../src/report.js";
import { REMOVED_PREFIX, removedKey } from "./keys.js";
import { usageReportSchema } from "./schema.js";

const removedSchema = z.object({ projectId: z.string(), providerId: z.string(), report: usageReportSchema });
export type Removed = z.infer<typeof removedSchema>;

const tokensOf = (r: UsageReport): number => r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite;

/** The report with the most use, then the most cost: a later or partial read can hold less than an earlier one. */
export function fullest(...reports: (UsageReport | null | undefined)[]): UsageReport | null {
  let best: UsageReport | null = null;
  for (const r of reports) {
    if (r && (!best || tokensOf(r) > tokensOf(best) || (tokensOf(r) === tokensOf(best) && r.cost.total > best.cost.total))) best = r;
  }
  return best;
}

/**
 * What a thread bb no longer has had spent: the money is gone whether or not the
 * thread is, and bb removes a thread both when it is deleted and when thread
 * retention moves it to cold storage. Only figures are kept, never its title or
 * anything typed in it.
 */
export function createRemovedSpend(bb: BbPluginApi) {
  let held: Promise<Map<string, Removed>> | null = null;

  async function load(): Promise<Map<string, Removed>> {
    const keys = await bb.storage.kv.list(REMOVED_PREFIX);
    const out = new Map<string, Removed>();
    // A few at a time: there is one key per thread ever removed.
    for (let i = 0; i < keys.length; i += 32) {
      await Promise.all(
        keys.slice(i, i + 32).map(async (key) => {
          const parsed = removedSchema.safeParse(await bb.storage.kv.get<unknown>(key));
          if (parsed.success) out.set(key.slice(REMOVED_PREFIX.length), parsed.data);
        }),
      );
    }
    return out;
  }

  const all = (): Promise<Map<string, Removed>> =>
    (held ??= load().catch((err: unknown) => {
      held = null;
      throw err;
    }));

  return {
    all,
    async keep(threadId: string, thread: { projectId: string; providerId: string }, report: UsageReport): Promise<void> {
      if (report.calls === 0 && report.cost.total === 0 && tokensOf(report) === 0) return;
      // A thread restored and removed again may only be partly read the second time.
      const held = (await all()).get(threadId)?.report;
      if (held && fullest(report, held) === held) return;
      // Priced as last read: a price added later does not reprice it.
      const { agents: _agents, coverageNote: _note, ...figures } = report;
      const kept: Removed = {
        projectId: thread.projectId,
        providerId: thread.providerId,
        report: { ...figures, series: [], turns: [], context: null, running: false, budget: null, stoppedAt: null },
      };
      await bb.storage.kv.set(removedKey(threadId), kept);
      (await all()).set(threadId, kept);
    },
  };
}
