// C-DISCOVER: the snapshot's shared definition (one module for the gateway and the broker): the call price on Rovara's own mix, the facts-only first two steps of the proposal rule, the strict wire reading and the
// plain-word messages. Each test is a promise to a company: a model it cannot call is never proposed, the price is the real one, a stored snapshot reads back as written, and a word never carries provider text.
import { describe, expect, it } from "vitest";
import { BEDROCK_DISCOVERY_ACTIONS, CALL_MIX_TOKENS, callPriceMicros, parseReachableModel, parseReachableSnapshot, proposalInput, reachableHasPromptCache, reachableMessage, reachableStale, REACHABLE_REASONS, REACHABLE_REFRESH_AFTER_MS, sourceMessage, SOURCE_REASONS,
  type ReachableModel, type ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { CALL_MIX } from "../../packages/broker/src/core/cost/token-profile.js";
import { modelHasPromptCache } from "../../packages/contracts/src/models-node.js";

const CID = `org_${"a".repeat(20)}`;
const NOW = Date.parse("2026-12-07T12:00:00Z");
const prices = (input: number, output: number, extra: Partial<ReachableModel["prices"] & object> = {}) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const, ...extra });
const model = (name: string, over: Partial<ReachableModel> = {}): ReachableModel => ({
  source: "openai", name, id: name, identity: name, availability: { state: "ready" }, toolUse: "passed", structuredOutput: "tool", prices: prices(1_000_000, 5_000_000), ...over,
});
/** The same model with no exact price (a model nothing priced is never checked or proposed). */
const unpriced = (m: ReachableModel): ReachableModel => { const copy = { ...m }; delete copy.prices; return copy; };

describe("the price of one call on Rovara's own mix", () => {
  it("is the broker's own mix, held equal by this test", () => { expect({ ...CALL_MIX_TOKENS }).toEqual({ ...CALL_MIX }); });
  it("charges input, output, cached input and cache writes, and falls back to the input price for a missing cache price", () => {
    // 4,000 in + 1,200 out + 40,000 cached + 4,000 written, per million tokens.
    expect(callPriceMicros({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, cacheReadMicrosPerMTok: 300_000, cacheWriteMicrosPerMTok: 3_750_000 }))
      .toBe(Math.round((4_000 * 3_000_000 + 1_200 * 15_000_000 + 40_000 * 300_000 + 4_000 * 3_750_000) / 1e6));
    expect(callPriceMicros({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 })).toBe(Math.round((4_000 * 3_000_000 + 1_200 * 15_000_000 + 40_000 * 3_000_000 + 4_000 * 3_000_000) / 1e6));
  });
  it("prices a model with no prompt cache at full input on the cached tokens, and a Claude model with its cache prices", () => {
    const listed = { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, cacheReadMicrosPerMTok: 300_000, cacheWriteMicrosPerMTok: 3_750_000 };
    const flat = Math.round((4_000 * 3_000_000 + 1_200 * 15_000_000 + 40_000 * 3_000_000 + 4_000 * 3_000_000) / 1e6);
    expect(callPriceMicros(listed, { source: "bedrock", id: "us.amazon.nova-pro-v1:0" })).toBe(flat);
    expect(callPriceMicros(listed, { source: "endpoint", id: "local-model" })).toBe(flat);
    const discounted = Math.round((4_000 * 3_000_000 + 1_200 * 15_000_000 + 40_000 * 300_000 + 4_000 * 3_750_000) / 1e6);
    expect(callPriceMicros(listed, { source: "anthropic", id: "claude-sonnet-4-6" })).toBe(discounted);
    // OpenAI and OpenRouter cache on their own and the gateway bills the cached tokens, so they keep the discount.
    expect(callPriceMicros(listed, { source: "openai", id: "gpt-5.2" })).toBe(discounted);
    expect(callPriceMicros(listed, { source: "openrouter", id: "anthropic/claude-sonnet-4-6" })).toBe(discounted);
  });
  it("names the same models as the broker's cache rule", () => {
    const cases = [["anthropic", "anthropic", "claude-sonnet-4-6"], ["bedrock", "amazon-bedrock", "us.anthropic.claude-sonnet-4-6"], ["bedrock", "amazon-bedrock", "us.amazon.nova-pro-v1:0"], ["openai", "openai", "gpt-5.2"], ["openrouter", "openrouter", "anthropic/claude-sonnet-4-6"], ["openrouter", "openrouter", "moonshotai/kimi-k2"], ["bedrock", "amazon-bedrock", "moonshot.kimi-k2-thinking"]] as const;
    for (const [source, provider, id] of cases) expect(reachableHasPromptCache({ source, id })).toBe(modelHasPromptCache({ provider, modelId: id }));
  });
});

describe("steps A and B of the proposal rule (facts only)", () => {
  const snapshot = (models: ReachableModel[]) => ({ models });
  it("keeps only models the company can call now, priced, checked, filling a shape, not shutting down within 60 days and with at least 200K context", () => {
    const day = 86_400_000;
    const out = proposalInput(snapshot([
      model("good"),
      model("not-ready", { availability: { state: "unavailable", reason: "not_switched_on" } }),
      model("unchecked-access", { availability: { state: "unchecked" } }),
      unpriced(model("no-price")),
      model("tool-failed", { toolUse: "failed" }), model("tool-unchecked", { toolUse: "unchecked" }),
      model("no-shape", { structuredOutput: "none" }), model("shape-unchecked", { structuredOutput: "unchecked" }),
      model("shuts-soon", { shutsDownAt: NOW + 59 * day }), model("shuts-later", { shutsDownAt: NOW + 61 * day }),
      model("small", { contextTokens: 199_999 }), model("big", { contextTokens: 200_000 }),
    ]), NOW);
    expect(out.candidates.map((c) => c.name).sort()).toEqual(["big", "good", "shuts-later"]);
    expect(Object.fromEntries(out.dropped.map((d) => [d.name, d.why]))).toEqual({
      "not-ready": "unavailable", "unchecked-access": "unchecked_access", "no-price": "no_price", "tool-failed": "tool_failed", "tool-unchecked": "tool_unchecked", "no-shape": "no_structured_output",
      "shape-unchecked": "no_structured_output", "shuts-soon": "shuts_down_soon", small: "context_too_small",
    });
  });
  it("gives each model its price on Rovara's call mix and orders dearest first, then by name (so a rule built on it repeats)", () => {
    const out = proposalInput(snapshot([model("b", { prices: prices(1_000_000, 5_000_000) }), model("a", { prices: prices(1_000_000, 5_000_000) }), model("dear", { prices: prices(15_000_000, 75_000_000) })]), NOW);
    expect(out.candidates.map((c) => c.name)).toEqual(["dear", "a", "b"]);
    expect(out.candidates[0]!.callPriceMicros).toBe(callPriceMicros(prices(15_000_000, 75_000_000)));
  });
  it("a model reached two ways keeps the cheaper way, and says the dearer one was dropped for that", () => {
    const out = proposalInput(snapshot([model("x-direct", { identity: "x", source: "openai", prices: prices(2_000_000, 8_000_000) }), model("x-routed", { identity: "x", source: "openrouter", prices: prices(1_000_000, 4_000_000) })]), NOW);
    expect(out.candidates.map((c) => c.name)).toEqual(["x-routed"]);
    expect(out.dropped).toEqual([{ source: "openai", name: "x-direct", why: "dearer_twin" }]);
  });
  it("an empty snapshot proposes nothing", () => { expect(proposalInput({ models: [] }, NOW)).toEqual({ candidates: [], dropped: [] }); });
});

describe("the wire", () => {
  const snap = (models: ReachableModel[] = [model("m1", { maker: "openai", displayName: "M One", checkedAt: NOW, checkedVersion: "m1", routing: "us", contextTokens: 400_000, maxOutputTokens: 64_000, launchedAt: NOW - 1, shutsDownAt: NOW + 1 })]): ReachableSnapshot =>
    ({ v: 1, companyId: CID, takenAt: NOW, sources: [{ source: "openai", state: "ok", checkedAt: NOW, models: models.length }], models });
  it("a stored snapshot reads back exactly as written", () => {
    const s = snap();
    expect(parseReachableSnapshot(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
  it("is refused whole when anything is off: a newer version, another company shape, an unknown source or reason, an unreadable price, a control character", () => {
    type Draft = { v: unknown; companyId: unknown; sources: Array<Record<string, unknown>>; models: Array<Record<string, unknown> & { prices: Record<string, unknown> }> };
    const base = JSON.parse(JSON.stringify(snap())) as Draft;
    const bad = (mutate: (s: Draft) => void): unknown => { const s = JSON.parse(JSON.stringify(base)) as Draft; mutate(s); return parseReachableSnapshot(s); };
    expect(bad((s) => { s.v = 2; })).toBeUndefined();
    expect(bad((s) => { s.companyId = "org_x"; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.source = "vertex"; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.availability = { state: "unavailable", reason: "because" }; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.prices.inputMicrosPerMTok = 0; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.prices.inputMicrosPerMTok = 1.5; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.toolUse = "maybe"; })).toBeUndefined();
    expect(bad((s) => { s.models[0]!.name = "a\u0000b"; })).toBeUndefined();
    expect(bad((s) => { s.sources[0]!.state = "weird"; })).toBeUndefined();
    expect(bad((s) => { s.models = Array.from({ length: 201 }, () => s.models[0]!); })).toBeUndefined();
    expect(parseReachableModel(null)).toBeUndefined();
  });
  it("is stale after a day, and when its time is in the future", () => {
    expect(reachableStale(snap(), NOW + REACHABLE_REFRESH_AFTER_MS - 1)).toBe(false);
    expect(reachableStale(snap(), NOW + REACHABLE_REFRESH_AFTER_MS)).toBe(true);
    expect(reachableStale(snap(), NOW - 120_000)).toBe(true);
    expect(reachableStale(undefined, NOW)).toBe(true);
  });
});

describe("the plain words", () => {
  it("tell a person what to do, name the model, and never carry anything but fixed text", () => {
    for (const reason of REACHABLE_REASONS) {
      const words = reachableMessage(reason, { model: "Claude Sonnet 5.5", region: "us-west-2" });
      expect(words).toContain("Claude Sonnet 5.5");
      expect(words).not.toMatch(/\bundefined\b|\[object|\$\{|arn:aws/u);
      expect(words.length).toBeGreaterThan(30);
    }
    for (const reason of SOURCE_REASONS) expect(sourceMessage(reason)).toMatch(/\.$/u);
  });
  it("a model that is not switched on says to open it once in the Amazon Bedrock model catalog (AWS removed the Model access page)", () => {
    const words = reachableMessage("not_switched_on", { model: "Claude Sonnet 5.5", region: "us-east-1" });
    expect(words).toMatch(/Amazon Bedrock model catalog/u);
    expect(words).not.toMatch(/Model access page/u);
    expect(words).toContain("Region us-east-1");
  });
  it("a role made before the lists existed is told to update it, with the exact three actions to add", () => {
    const words = sourceMessage("role_needs_update");
    for (const action of BEDROCK_DISCOVERY_ACTIONS) expect(words).toContain(action);
    expect(words).toMatch(/Update your Rovara role/u);
  });
});
