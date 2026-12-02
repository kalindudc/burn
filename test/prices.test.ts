import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { describe, expect, it } from "vitest";
import { ANTIGRAVITY_PRICES, ANTHROPIC_PRICES, GOOGLE_GEMINI_PRICES, listCost, OPENAI_CODEX_PRICES, parsePriceOverrides, priceOf, withPrices } from "../src/prices.js";

const chatCosts = (models: Record<string, { id: string; type?: string; cost: unknown }>) =>
  Object.fromEntries(
    Object.values(models)
      .filter((m) => m.type === "chat")
      .map((m) => [m.id, m.cost]),
  );

const tokens = (over: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>) => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  ...over,
});

describe("price lists", () => {
  it("match pi's list prices for every Anthropic and OpenAI Codex chat model", () => {
    expect(ANTHROPIC_PRICES).toMatchObject(chatCosts(ANTHROPIC_MODELS));
    expect(OPENAI_CODEX_PRICES).toMatchObject(chatCosts(OPENAI_CODEX_MODELS));
  });

  it("keep the last price of a model pi has dropped", () => {
    expect(chatCosts(OPENAI_CODEX_MODELS)).not.toHaveProperty("gpt-5.5");
    expect(priceOf(OPENAI_CODEX_PRICES, "gpt-5.5")).toMatchObject({ input: 5, output: 30 });
  });
});

describe("priceOf", () => {
  it("finds a model by id, or by its id without a trailing bracket", () => {
    expect(priceOf(ANTHROPIC_PRICES, "claude-opus-5-5")).toBe(ANTHROPIC_PRICES["claude-opus-5-5"]);
    expect(priceOf(ANTHROPIC_PRICES, "claude-opus-5-5[1m]")).toBe(ANTHROPIC_PRICES["claude-opus-5-5"]);
    expect(priceOf(OPENAI_CODEX_PRICES, "shopify/auto")).toBeNull();
  });
});

describe("price overrides", () => {
  it("reads model rates from JSON, defaulting cache rates to 0", () => {
    expect(parsePriceOverrides("")).toEqual({});
    expect(parsePriceOverrides('{"shop/auto":{"input":1,"output":2}}')).toEqual({
      "shop/auto": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("rejects anything that is not a complete rate object", () => {
    for (const text of ["x", "[]", '{"m":{"input":1}}', '{"m":{"input":-1,"output":2}}', '{"m":{"input":1,"output":"2"}}', '{"":{"input":1,"output":2}}']) {
      expect(parsePriceOverrides(text), text).toBeNull();
    }
  });

  it("lays overrides over a list and leaves the other models alone", () => {
    const table = withPrices(ANTHROPIC_PRICES, { "claude-opus-5-5": { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } });
    expect(priceOf(table, "claude-opus-5-5")).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
    expect(priceOf(table, "claude-sonnet-5")).toBe(ANTHROPIC_PRICES["claude-sonnet-5"]);
    expect(withPrices(ANTHROPIC_PRICES, {})).toBe(ANTHROPIC_PRICES);
  });
});

describe("listCost", () => {
  it("prices tokens in dollars per million", () => {
    const row = priceOf(ANTHROPIC_PRICES, "claude-opus-5-5")!;
    const cost = listCost(row, tokens({ input: 1_000_000, output: 1_000_000 }), { tiers: true });
    expect(cost).toEqual({ input: 4, output: 20, cacheRead: 0, cacheWrite: 0, total: 24 });
  });

  it("uses a price tier only when tiers are allowed", () => {
    const row = priceOf(OPENAI_CODEX_PRICES, "gpt-5.5")!;
    expect(listCost(row, tokens({ input: 300_000 }), { tiers: true }).input).toBeCloseTo(3);
    expect(listCost(row, tokens({ input: 300_000 }), { tiers: false }).input).toBeCloseTo(1.5);
  });

  it("counts cached tokens toward a tier, and stays below it at the threshold", () => {
    const row = priceOf(OPENAI_CODEX_PRICES, "gpt-5.5")!;
    expect(listCost(row, tokens({ input: 200_000, cacheRead: 100_000 }), { tiers: true }).input).toBeCloseTo(2);
    expect(listCost(row, tokens({ input: 272_000 }), { tiers: true }).input).toBeCloseTo(1.36);
  });
});

describe("GPT-6.2 pricing", () => {
  it.each([
    ["gpt-6.2-sol", 2, 0.1, 2.5, 10],
    ["gpt-6.2-astra", 8, 0.4, 10, 40],
  ] as const)("prices %s at standard and long-context rates", (model, input, cacheRead, cacheWrite, output) => {
    const price = priceOf(OPENAI_CODEX_PRICES, model)!;
    expect(price).toMatchObject({ input, cacheRead, cacheWrite, output });
    const atThreshold = tokens({ input: 172_000, cacheRead: 100_000, output: 1000 });
    const overThreshold = tokens({ ...atThreshold, input: 172_001 });
    expect(listCost(price, atThreshold, { tiers: true }).output).toBeCloseTo(output * 1000 / 1e6);
    const cost = listCost(price, overThreshold, { tiers: true });
    expect(cost.input).toBeCloseTo(input * 2 * 172_001 / 1e6);
    expect(cost.cacheRead).toBeCloseTo(cacheRead * 2 * 100_000 / 1e6);
    expect(cost.output).toBeCloseTo(output * 1.5 * 1000 / 1e6);
    expect(listCost(price, overThreshold, { tiers: false }).input).toBeCloseTo(input * 172_001 / 1e6);
  });
});

describe("Antigravity and Gemini pricing", () => {
  it.each([
    ["gemini-4-neon", 3, 15, 0.15],
    ["gemini-4-carbon", 4, 20, 0.2],
    ["gemini-4-argon", 4, 20, 0.2],
    ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
    ["gemini-3.8-flash", 0.75, 3.75, 0.075],
    ["gemini-3.7-flash", 0.75, 3.75, 0.075],
    ["gemini-3.6-flash", 0.75, 3.75, 0.075],
  ] as const)("prices %s at Gemini API Standard Paid Tier rates", (model, input, output, cacheRead) => {
    expect(priceOf(GOOGLE_GEMINI_PRICES, model)).toEqual({ input, output, cacheRead, cacheWrite: 0 });
  });

  it("maps Antigravity Orchestrator aliases to the Gemini 4 models they run", () => {
    expect(priceOf(ANTIGRAVITY_PRICES, "gemini-pro-orchestrator")).toEqual(GOOGLE_GEMINI_PRICES["gemini-4-carbon"]);
    expect(priceOf(ANTIGRAVITY_PRICES, "gemini-pro-orchestrator-neon")).toEqual(GOOGLE_GEMINI_PRICES["gemini-4-neon"]);
    expect(priceOf(ANTIGRAVITY_PRICES, "gemini-pro-orchestrator-argon")).toEqual(GOOGLE_GEMINI_PRICES["gemini-4-argon"]);
    expect(priceOf(ANTIGRAVITY_PRICES, "gemini-flash-worker-agy")).toEqual(GOOGLE_GEMINI_PRICES["gemini-4-hydrogen"]);
  });
});
