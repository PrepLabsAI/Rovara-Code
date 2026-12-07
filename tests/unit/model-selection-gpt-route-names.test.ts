// PR #1945: Rovara's AI offers OpenAI's GPT-6 models as `us.openai.gpt-6.*` Bedrock ids, and a company can also use them on its own OpenAI key (`gpt-6.1-terra`). `canonicalModelName` gives both routes ONE name
// BY DESIGN (a budget, a forbidden-model rule or a price list written once matches every route). This file pins each use that is keyed by that name, so a company with its own OpenAI key plus Rovara's AI is never
// blocked by one source's state.
import { describe, expect, it } from "vitest";
import { canonicalModelName, forbiddenModelMatcher, sameModelOrUnrecognised, type ModelIdentifier } from "@agentx/contracts";
import { modelsNotEnabled } from "../../packages/broker/src/core/model-selection/learn-not-enabled.js";
import { withoutUnusable } from "../../packages/broker/src/core/model-selection/usable-models.js";

const PAIRS: Array<[string, string]> = [["us.openai.gpt-6.1-terra", "gpt-6.1-terra"], ["us.openai.gpt-6.2-sol", "gpt-6.2-sol"], ["us.openai.gpt-6-luna", "gpt-6-luna"]];
const bedrock = (modelId: string): ModelIdentifier => ({ provider: "amazon-bedrock", modelId });
const openai = (modelId: string): ModelIdentifier => ({ provider: "openai", modelId });

describe.each(PAIRS)("%s and OpenAI's %s: one canonical name, each keyed use safe for a company on both routes", (bedrockId, openaiId) => {
  it("the two routes are one model to the ranking, the price list and the forbidden-model rule (the intended design); the Global profile and a bare id read the same", () => {
    expect(canonicalModelName(bedrock(bedrockId))).toBe(canonicalModelName(openai(openaiId)));
    expect(canonicalModelName(bedrock(bedrockId.replace(/^us\./u, "global.")))).toBe(canonicalModelName(openai(openaiId)));
    // A company that forbids the model forbids every route to it; one that forbids another model does not forbid this one.
    expect(forbiddenModelMatcher([openai(openaiId)])(bedrock(bedrockId))).toBe(true);
    expect(forbiddenModelMatcher([bedrock(bedrockId)])(openai(openaiId))).toBe(true);
    expect(forbiddenModelMatcher([openai("gpt-6.2-astra")])(bedrock(bedrockId))).toBe(false);
  });
  it("the same-model checker rule: a build on one route and a check on the other IS the same model (correctly not an independent review); a different GPT model is not", () => {
    expect(sameModelOrUnrecognised(openai(openaiId), bedrock(bedrockId))).toBe(true);
    expect(sameModelOrUnrecognised(openai("gpt-6.2-astra"), bedrock(bedrockId))).toBe(false);
  });
  it("usable-models: only a refusal on Rovara's own route is learned; a failure on the company's own OpenAI key (its own source id) is never marked, so the shared name is not held out by it", () => {
    const refused = "the model call failed: key-rejected ModelNotEnabled HTTP 403";
    expect(modelsNotEnabled({ model: bedrock(bedrockId), modelRoute: { sourceId: "rovara" } }, "FAILED", refused, undefined)).toEqual([bedrock(bedrockId)]);
    expect(modelsNotEnabled({ model: openai(openaiId), modelRoute: { sourceId: "src_company_openai" } }, "FAILED", refused, undefined)).toEqual([]);
  });
  it("a mark learned on Rovara's route is advice for DEFAULT choices only for a short while: it never empties a list, and the model stays pickable on the company's own key (the list stands when it would leave nothing)", () => {
    const unusable = new Set([canonicalModelName(bedrock(bedrockId))]);
    const other = openai("gpt-6.2-astra");
    expect(withoutUnusable([openai(openaiId), other], unusable)).toEqual([other]);
    expect(withoutUnusable([openai(openaiId)], unusable)).toEqual([openai(openaiId)]);
  });
});
