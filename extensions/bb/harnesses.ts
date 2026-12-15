import { ANTHROPIC_PRICES, GROK_PRICES, OLLAMA_KIMI_PRICES, OPENAI_CODEX_PRICES, type PriceOverrides, type PriceTable, withPrices } from "../../src/prices.js";

/** How Burn reads one bb provider's threads. */
export interface Harness {
  /** "pi-log": the host entry reads pi's session logs; "opencode-db": opencode's own database; "antigravity-log": agy's transcript logs; "kimi-log": Kimi Code logs; "grok-usage": Grok Build's persisted usage; "events": the usage bb records. */
  reader: "pi-log" | "omp-log" | "opencode-db" | "claude-log" | "antigravity-log" | "kimi-log" | "grok-usage" | "events";
  /** The list prices for tokens of a session that records no cost; null to show tokens. */
  prices: PriceTable | null;
  /** Whether inputTokens includes cached and cache-write tokens; null when unknown. */
  cacheInInput: boolean | null;
  // Each usage event is one model call, so price tiers and the stop apply.
  perCall: boolean;
  /** The bridge reuses the parent provider id for native child usage counters. */
  separateChildCounters?: boolean;
}

const HARNESSES: Readonly<Record<string, Harness>> = {
  pi: { reader: "pi-log", prices: null, cacheInInput: false, perCall: true },
  "acp-omp": { reader: "omp-log", prices: null, cacheInInput: false, perCall: true },
  "acp-opencode": { reader: "opencode-db", prices: null, cacheInInput: false, perCall: true },
  // bb-plugin-opencode2 runs OpenCode v2 itself and keeps the same database
  // (session_message / session_v2), which the opencode-db reader already reads.
  opencode2: { reader: "opencode-db", prices: null, cacheInInput: false, perCall: true },
  // Antigravity providers (built-in ACP, official ACP registry `antigravity-acp`, and Antigravity Provider +)
  // all run agy, which keeps one transcript per conversation on the host that ran it.
  "acp-antigravity": { reader: "antigravity-log", prices: {}, cacheInInput: false, perCall: true },
  "acp-antigravity-acp": { reader: "antigravity-log", prices: {}, cacheInInput: false, perCall: true },
  "antigravity-plus": { reader: "antigravity-log", prices: {}, cacheInInput: false, perCall: true },
  "acp-grok": { reader: "grok-usage", prices: GROK_PRICES, cacheInInput: true, perCall: false },
  codex: { reader: "events", prices: OPENAI_CODEX_PRICES, cacheInInput: true, perCall: true, separateChildCounters: true },
  "acp-kimi-code": { reader: "kimi-log", prices: OLLAMA_KIMI_PRICES, cacheInInput: false, perCall: true },
  "claude-code": { reader: "claude-log", prices: ANTHROPIC_PRICES, cacheInInput: false, perCall: false },
};

const OTHER: Harness = { reader: "events", prices: null, cacheInInput: null, perCall: false };

const NAMES: Readonly<Record<string, string>> = { pi: "pi", "acp-omp": "OMP", "acp-opencode": "OpenCode", opencode2: "OpenCode v2", "acp-antigravity": "Antigravity", "acp-antigravity-acp": "Antigravity", "antigravity-plus": "Antigravity Provider +", "acp-grok": "Grok Build", codex: "Codex", "claude-code": "Claude Code", "acp-kimi-code": "Kimi Code" };

/** A bb provider's name for people; one Burn does not know reads as its id. */
export const harnessName = (providerId: string): string => (Object.hasOwn(NAMES, providerId) ? (NAMES[providerId] as string) : providerId);

export const harnessOf = (providerId: string): Harness => (Object.hasOwn(HARNESSES, providerId) ? (HARNESSES[providerId] as Harness) : OTHER);

/** The harness with the settings' price overrides laid over its list prices. */
export function harnessWithPrices(providerId: string, overrides: PriceOverrides = {}): Harness {
  const harness = harnessOf(providerId);
  return harness.prices === null ? harness : { ...harness, prices: withPrices(harness.prices, overrides) };
}
