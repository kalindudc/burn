import type { CostParts, TokenParts } from "./report.js";

/** Dollars per million tokens. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface PriceRow extends Rates {
  tiers?: readonly (Rates & { inputTokensAbove: number })[];
}

export type PriceTable = Readonly<Record<string, PriceRow>>;

/** Ollama Cloud's published USD per million tokens, checked 2026-12-01 (https://ollama.com/pricing).
 * Only fully qualified `ollama-cloud/*` model IDs are priced automatically; the same model on another
 * provider can cost differently. Ollama does not publish a separate cache-write rate.
 */
export const OLLAMA_MODEL_PRICES: PriceTable = {
  beam: { input: 0.125, cacheRead: 0.015, output: 0.4, cacheWrite: 0 },
  "deepseek-v4.1-flash": { input: 0.3, cacheRead: 0.006, output: 1.2, cacheWrite: 0 },
  "deepseek-v4-pro": { input: 1.32, cacheRead: 0.044, output: 3.96, cacheWrite: 0 },
  gemma4: { input: 0.14, cacheRead: 0.05, output: 0.4, cacheWrite: 0 },
  "gemma4:31b": { input: 0.14, cacheRead: 0.05, output: 0.4, cacheWrite: 0 },
  "glm-5.3": { input: 1.4, cacheRead: 0.26, output: 4.4, cacheWrite: 0 },
  "glm-5.3-flash": { input: 0.15, cacheRead: 0.03, output: 0.5, cacheWrite: 0 },
  "glm-5.2": { input: 1.4, cacheRead: 0.26, output: 4.4, cacheWrite: 0 },
  "gpt-oss:120b": { input: 0.15, cacheRead: 0.014, output: 0.6, cacheWrite: 0 },
  "gpt-oss:20b": { input: 0.07, cacheRead: 0.035, output: 0.3, cacheWrite: 0 },
  hy4: { input: 0.834, cacheRead: 0.042, output: 2.501, cacheWrite: 0 },
  "inkling-2-small": { input: 0.3, cacheRead: 0.03, output: 1, cacheWrite: 0 },
  "kimi-k3.1-pro": { input: 2, cacheRead: 0.2, output: 10, cacheWrite: 0 },
  "kimi-k3": { input: 3, cacheRead: 0.3, output: 15, cacheWrite: 0 },
  "kimi-k2.7-code": { input: 0.95, cacheRead: 0.19, output: 4, cacheWrite: 0 },
  "kimi-k2.6": { input: 0.95, cacheRead: 0.16, output: 4, cacheWrite: 0 },
  "mimo-v2.6-flash": { input: 0.14, cacheRead: 0.0028, output: 0.28, cacheWrite: 0 },
  "mimo-v2.6-pro": { input: 0.435, cacheRead: 0.0036, output: 0.87, cacheWrite: 0 },
  "minimax-m3.1-flash": { input: 0.15, cacheRead: 0.015, output: 0.6, cacheWrite: 0 },
  "minimax-m3": { input: 0.6, cacheRead: 0.12, output: 2.4, cacheWrite: 0 },
  "mistral-large-4": { input: 0.7, cacheRead: 0.07, output: 2.1, cacheWrite: 0 },
  "muse-spark-open": { input: 1.25, cacheRead: 0.15, output: 4.25, cacheWrite: 0 },
  "nemotron-3-super": { input: 0.015, cacheRead: 0.015, output: 0.6, cacheWrite: 0 },
  "nemotron-3-ultra": { input: 0.1, cacheRead: 0.1, output: 3, cacheWrite: 0 },
};

export const OLLAMA_KIMI_PRICES: PriceTable = {
  "ollama-cloud/kimi-k3.1-pro": OLLAMA_MODEL_PRICES["kimi-k3.1-pro"]!,
  "ollama-cloud/kimi-k3": OLLAMA_MODEL_PRICES["kimi-k3"]!,
  "ollama-cloud/kimi-k2.7-code": OLLAMA_MODEL_PRICES["kimi-k2.7-code"]!,
  "ollama-cloud/kimi-k2.6": OLLAMA_MODEL_PRICES["kimi-k2.6"]!,
};

export const OLLAMA_CLOUD_PRICES: PriceTable = {
  ...Object.fromEntries(Object.entries(OLLAMA_MODEL_PRICES).map(([id, row]) => [`ollama-cloud/${id}`, row])),
  "ollama-cloud/deepseek-v4-pro:0813": OLLAMA_MODEL_PRICES["deepseek-v4-pro"]!,
  "ollama-cloud/deepseek-v4.1-flash:1017": OLLAMA_MODEL_PRICES["deepseek-v4.1-flash"]!,
};

// Copied from pi-ai 1.5.2's ANTHROPIC_MODELS and OPENAI_CODEX_MODELS; test/prices.test.ts fails when pi's prices change.
// Models pi has since dropped keep their last price, so older threads still cost what they did.
export const ANTHROPIC_PRICES: PriceTable = {
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  },
  "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-5-20251101": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-5-20250929": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};

export const OPENAI_CODEX_PRICES: PriceTable = {
  "gpt-5.3-codex-spark": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.5": {
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 272000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 }],
  },
  "gpt-5.6-luna": {
    input: 0.2,
    output: 1.2,
    cacheRead: 0.02,
    cacheWrite: 0.25,
    tiers: [{ inputTokensAbove: 272000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }],
  },
  "gpt-5.6-sol": {
    input: 4,
    output: 20,
    cacheRead: 0.4,
    cacheWrite: 5,
    tiers: [{ inputTokensAbove: 272000, input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }],
  },
  "gpt-5.6-terra": {
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }],
  },
  "gpt-6-astra": {
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
    tiers: [{ inputTokensAbove: 272000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
  },
  "gpt-6-luna": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 272000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  },
  "gpt-6-sol": {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }],
  },
  // OpenAI API standard prices: https://developers.openai.com/api/docs/models/gpt-6.2-sol
  "gpt-6.2-sol": {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  "gpt-6.2-astra": {
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    tiers: [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  "gpt-6.1-sol": {
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  "gpt-6.1-terra": {
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    tiers: [{ inputTokensAbove: 272000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  },
};

// Google's Gemini API list prices as models.dev records them (provider "google", read 2026-11-29),
// the models Antigravity serves: https://ai.google.dev/gemini-api/docs/pricing, https://models.dev. Gemini bills no cache writes, only storage, which a transcript does not show.
export const GOOGLE_GEMINI_PRICES: PriceTable = {
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  "gemini-4-carbon": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "gemini-4-argon": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-3.5-flash": { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini-3.1-pro-preview": {
    input: 2,
    output: 12,
    cacheRead: 0.2,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 200000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
  },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
};

/**
 * What Antigravity's models cost at their makers' list prices: Gemini, the Claude models it also
 * serves, and GPT-OSS 120B at Vertex AI's rate (models.dev "google-vertex", openai/gpt-oss-120b-maas;
 * https://cloud.google.com/vertex-ai/generative-ai/pricing).
 */
export const ANTIGRAVITY_PRICES: PriceTable = {
  ...ANTHROPIC_PRICES,
  ...GOOGLE_GEMINI_PRICES,
  "gpt-oss-120b": { input: 0.09, output: 0.36, cacheRead: 0, cacheWrite: 0 },
};

/** Per-model rates from Burn's settings, laid over the built-in table. */
export type PriceOverrides = Readonly<Record<string, PriceRow>>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100_000;

/**
 * The JSON in the Price overrides setting: model id to dollars per million tokens.
 * Input and output are required; cache reads and writes default to 0. Empty text is no overrides; null is invalid.
 */
export function parsePriceOverrides(text: string): PriceOverrides | null {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const out: Record<string, PriceRow> = {};
  for (const [id, row] of Object.entries(value)) {
    if (id === "" || id.length > 200 || !isRecord(row)) return null;
    const { input, output, cacheRead = 0, cacheWrite = 0 } = row;
    if (!rate(input) || !rate(output) || !rate(cacheRead) || !rate(cacheWrite)) return null;
    out[id] = { input, output, cacheRead, cacheWrite };
  }
  return out;
}

/** `table` with the settings' rates in place of its own, for the models they name. */
export function withPrices(table: PriceTable, overrides: PriceOverrides): PriceTable {
  return Object.keys(overrides).length === 0 ? table : { ...table, ...overrides };
}

/** A model's prices: by its id, else by its id without a trailing bracket such as "claude-opus-5-5[1m]". */
export function priceOf(table: PriceTable, model: string): PriceRow | null {
  for (const id of [model, model.replace(/\[[^\]]*\]$/, "")]) if (Object.hasOwn(table, id)) return table[id] as PriceRow;
  return null;
}

/**
 * What pi-ai's calculateCost charges, without its one-hour cache-write surcharge:
 * with tiers, the tier with the highest threshold below the prompt's tokens
 * replaces the base rates.
 */
export function listCost(row: PriceRow, tokens: TokenParts, opts: { tiers: boolean }): CostParts {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  let rates: Rates = row;
  let above = -1;
  if (opts.tiers) {
    for (const tier of row.tiers ?? []) {
      if (prompt > tier.inputTokensAbove && tier.inputTokensAbove > above) {
        rates = tier;
        above = tier.inputTokensAbove;
      }
    }
  }
  const input = (rates.input * tokens.input) / 1_000_000;
  const output = (rates.output * tokens.output) / 1_000_000;
  const cacheRead = (rates.cacheRead * tokens.cacheRead) / 1_000_000;
  const cacheWrite = (rates.cacheWrite * tokens.cacheWrite) / 1_000_000;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
