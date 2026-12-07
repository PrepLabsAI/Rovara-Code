// The proposal measures its 60% and 50% lines on the maker's FULL price list (every model the maker sells), then takes the nearest model the company can reach at or below the price (owner decision, 2026-12-07).
// With today's real list prices: Anthropic gives Opus 5.5 + Sonnet 5.5 whether or not Fable is reachable, OpenAI gives Sol + Terra, and Haiku is never Strong where a dearer model is reachable.
import { describe, expect, it } from "vitest";
import { agentModelIdentity, callPriceOf, proposeSlots, type SlotCandidate } from "@agentx/contracts";
import { MAKER_REFERENCE_MODELS, makerReference } from "../../packages/broker/src/core-host/maker-reference.js";
import { setupViewWith } from "../../packages/broker/src/core-host/setup-view.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const REFERENCE = makerReference();
const priceOf = (name: string) => REFERENCE.find((entry) => entry.model.modelId === name)!.priceUsdPerMillion!;
/** The company can reach exactly these models, at their list prices. */
const reach = (...names: string[]): SlotCandidate[] => names.map((name) => ({ model: agentModelIdentity(name), priceUsdPerMillion: priceOf(name) }));
const pair = (list: readonly SlotCandidate[], reference: readonly SlotCandidate[] = REFERENCE) => {
  const proposed = proposeSlots(list, { nowMs: NOW, reference })!;
  return [proposed.slots.strong.modelId, proposed.slots.fast.modelId];
};

describe("the maker reference list", () => {
  it("prices every model it names, and its call prices are the doc's (Fable .128, Opus .068, Sonnet .034, Haiku .0019; Astra and Sol far above Terra and Luna)", () => {
    expect(REFERENCE.map((entry) => entry.model.modelId)).toEqual([...MAKER_REFERENCE_MODELS]);
    const call = (name: string) => callPriceOf(priceOf(name));
    expect(["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"].map((name) => Number(call(name).toFixed(4)))).toEqual([0.128, 0.068, 0.034, 0.0019]);
    expect(call("gpt-6.2-astra")).toBeGreaterThan(call("gpt-6.2-sol"));
    // Astra's cached input is $0.40 per million, the family ratio (5% of its $8 input, as Sol's $0.10 on $2): a call on the Rovara mix is $0.136.
    expect(priceOf("gpt-6.2-astra").cacheRead).toBe(0.4);
    expect(Number(call("gpt-6.2-astra").toFixed(4))).toBe(0.136);
    expect(call("gpt-6.2-sol")).toBeGreaterThan(call("gpt-6.1-terra") * 1.9);
    expect(call("gpt-6.1-terra")).toBeGreaterThan(call("gpt-6-luna") * 5);
  });
});

describe("a company that cannot reach a maker's top model still gets the maker's general pair", () => {
  it("Anthropic with every model reachable: Opus 5.5 + Sonnet 5.5, Fable 5.2 the step-up swap and Haiku 5.5 the cheaper one", () => {
    const proposed = proposeSlots(reach("claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"), { nowMs: NOW, reference: REFERENCE })!;
    expect([proposed.slots.strong.modelId, proposed.slots.fast.modelId, proposed.stepUp?.modelId, proposed.cheaper?.modelId]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"]);
  });

  it("Anthropic with Fable NOT reachable: the same Opus 5.5 + Sonnet 5.5 (the lines are measured against Fable), and no step-up swap since Opus is the best the company has", () => {
    const proposed = proposeSlots(reach("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"), { nowMs: NOW, reference: REFERENCE })!;
    expect([proposed.slots.strong.modelId, proposed.slots.fast.modelId, proposed.stepUp?.modelId, proposed.cheaper?.modelId]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", undefined, "claude-haiku-5-5"]);
    // Without the reference list the same company would be proposed Sonnet + Haiku: Opus would have been taken for the top.
    expect(pair(reach("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"), [])).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
  });

  it("OpenAI gives Sol + Terra, with Astra reachable or not (and Luna the cheaper swap)", () => {
    expect(pair(reach("gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"))).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(pair(reach("gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"))).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(proposeSlots(reach("gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"), { nowMs: NOW, reference: REFERENCE })!.cheaper?.modelId).toBe("gpt-6-luna");
  });

  it("when the pick is not reachable the company gets the nearest model of that maker at or below it in price, never a dearer one, and Haiku is never Strong while a dearer model is reachable", () => {
    // Opus is the pick for Strong and is not reachable: Sonnet (the dearest at or below Opus) stands in. Fast is Sonnet itself.
    expect(pair(reach("claude-sonnet-5-5", "claude-haiku-5-5"))).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    // Only Haiku is at or below Opus, and Haiku is in the Fast band (at or under 50% of Opus), so Strong looks above: Fable is Strong, Haiku is Fast.
    expect(pair(reach("claude-fable-5-2", "claude-haiku-5-5"))).toEqual(["claude-fable-5-2", "claude-haiku-5-5"]);
    // The same shape on OpenAI: Luna is the Fast band, so Astra is Strong and Luna is Fast.
    expect(pair(reach("gpt-6.2-astra", "gpt-6-luna"))).toEqual(["gpt-6.2-astra", "gpt-6-luna"]);
    for (const names of [["claude-opus-5-5", "claude-haiku-5-5"], ["claude-sonnet-5-5", "claude-haiku-5-5"], ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]]) {
      expect(pair(reach(...names))[0], names.join(",")).not.toBe("claude-haiku-5-5");
    }
    // A company that can reach nothing but Haiku has only Haiku to give (Strong is the nearest it can reach).
    expect(pair(reach("claude-haiku-5-5"))).toEqual(["claude-haiku-5-5", "claude-haiku-5-5"]);
  });

  it("a maker the company cannot reach is never proposed, whatever the reference says; the reference never adds a model to the list", () => {
    expect(proposeSlots(reach("gpt-6.2-sol", "gpt-6.1-terra"), { nowMs: NOW, reference: REFERENCE })!.slots.strong.modelId).toBe("gpt-6.2-sol");
    expect(proposeSlots([], { nowMs: NOW, reference: REFERENCE })).toBeUndefined();
    const claudeOnly = proposeSlots(reach("claude-sonnet-5-5"), { nowMs: NOW, reference: REFERENCE })!;
    expect([claudeOnly.slots.strong.modelId, claudeOnly.slots.fast.modelId]).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  });

  it("the doc's Google row (a maker with no reference rows) is as before: Carbon + Hydrogen, since Neon is 75% of Carbon and nothing sits between", () => {
    const row = (name: string, call: number): SlotCandidate => ({ model: agentModelIdentity(name), priceUsdPerMillion: { input: call * 500, output: call * 2_500 } });
    expect(pair([row("gemini-4-carbon", 0.064), row("gemini-4-neon", 0.048), row("gemini-4-hydrogen", 0.024)])).toEqual(["gemini-4-carbon", "gemini-4-hydrogen"]);
  });
});

describe("the page's read uses the catalog's reference list by itself", () => {
  const state = { setup: { pattern: null, stepUp: true } } as never;
  const offered = (...names: string[]) => names.map((name) => ({ model: name, price: { inputUsdPerMillion: priceOf(name).input, outputUsdPerMillion: priceOf(name).output } }));

  it("a company whose list has no Fable is proposed Opus + Sonnet; one whose list has no Astra, Sol + Terra", async () => {
    const claude = await setupViewWith({ state, offered: offered("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"), nowMs: NOW });
    expect([claude!.proposal!.slots.strong.modelId, claude!.proposal!.slots.fast.modelId]).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    const openai = await setupViewWith({ state, offered: offered("gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"), nowMs: NOW });
    expect([openai!.proposal!.slots.strong.modelId, openai!.proposal!.slots.fast.modelId]).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
  });
});
