import { listCost, OLLAMA_MODEL_PRICES, type PriceOverrides, type PriceRow, type PriceTable } from "../../../src/prices.js";
import type { CostParts, TokenParts } from "../../../src/report.js";

/** Re-export for compatibility with callers expecting OLLAMA_PRICES from host/ollama-prices. */
export const OLLAMA_PRICES: PriceTable = OLLAMA_MODEL_PRICES;

const aliases: Record<string, string> = {
  "deepseek-v4-pro:0813": "deepseek-v4-pro",
  "deepseek-v4.1-flash:1017": "deepseek-v4.1-flash",
};
const zero = (): CostParts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

const overrideFor = (overrides: PriceOverrides, provider: string, model: string): PriceRow | undefined => {
  const qualified = provider ? `${provider}/${model}` : model;
  if (Object.hasOwn(overrides, qualified)) return overrides[qualified];
  if (provider === "ollama-cloud" && Object.hasOwn(overrides, model)) return overrides[model];
  return undefined;
};

/** Price a call at its UTC time: user overrides apply to their named provider/model; Ollama Cloud rates apply only when provider is `ollama-cloud`. */
export function ollamaCost(provider: string, model: string, tokens: TokenParts, at: number, overrides: PriceOverrides = {}):
  { cost: CostParts; priced: boolean; partial: boolean } {
  const custom = overrideFor(overrides, provider, model);
  if (custom) return { cost: listCost(custom, tokens, { tiers: true }), priced: true, partial: false };
  if (provider !== "ollama-cloud") return { cost: zero(), priced: false, partial: true };
  const base = OLLAMA_MODEL_PRICES[aliases[model] ?? model];
  if (!base) return { cost: zero(), priced: false, partial: true };
  const d = new Date(at);
  const utcDay = d.getUTCDay(), h = d.getUTCHours();
  const offPeak = (model.startsWith("deepseek-v4.1-flash") || model.startsWith("deepseek-v4-pro")) &&
    (utcDay === 0 || utcDay === 6 || h < 12 || h >= 18);
  const price = offPeak ? { ...base, input: base.input / 2, output: base.output / 2, cacheRead: base.cacheRead / 2 } : base;
  return { cost: listCost(price, tokens, { tiers: true }), priced: true, partial: tokens.cacheWrite > 0 };
}
