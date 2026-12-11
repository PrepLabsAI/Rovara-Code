// The model list has ONE source: the model policy (packages/contracts/src/release-model-register.ts). Every other list is derived from it and is held to it here: the gateway stack's built-in lists, the gateway process's
// (through the generated rovara-ai-models.ts), the disabled list a release sends, the flat-price list and both rating tables. The hand-kept copies are gone, and no file but the policy (and the file generated from it) names a seed.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RELEASE_MODEL_REGISTER, releaseFlatPricedModels, releaseHeldModels, releaseSeedLists, type ReleaseModelRegister } from "../../packages/contracts/src/release-model-register.js";
import { ratingFor, strengthOrderFor } from "../../packages/contracts/src/rating-book.js";
import { POLICY_FLAT_PRICED_MODELS, POLICY_HELD_MODELS, POLICY_RATINGS, POLICY_RATINGS_AS_OF, ROVARA_AI_US_CONVERSE_MODELS as CLIENT_CONVERSE, ROVARA_AI_US_MODELS as CLIENT_CLAUDE } from "../../packages/gateway-client/src/rovara-ai-models.js";
import { ROVARA_AI_US_CONVERSE_MODELS as GATEWAY_CONVERSE, ROVARA_AI_US_MODELS as GATEWAY_CLAUDE, standaloneBedrockModels, parseRovaraAiModels } from "../../packages/model-gateway/src/agent-ai.js";
import { FLAT_CONTEXT_PRICED_MODELS } from "../../packages/model-gateway/src/flat-priced-models.js";
import { ANTHROPIC_KEY_AGENT_MODELS, offeredModelsFor, parseDisabledAgentModels } from "../../packages/model-gateway/src/offered-models.js";
import { ROVARA_AI_US_CONVERSE_MODELS as INFRA_CONVERSE, ROVARA_AI_US_MODELS as INFRA_CLAUDE } from "../../infra/lib/model-gateway.js";
import { MODEL_GATEWAY_ROVARA_AI, MODEL_GATEWAY_ROVARA_AI_DISABLED, modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { installDefaultModel } from "../../scripts/release-data/model-register.js";
import { renderModelPolicySource, MODEL_POLICY_GENERATED_FILE } from "../../scripts/generate-model-policy.js";

const seeds = releaseSeedLists();

describe("every list derives from the one policy", () => {
  it("the file generated for the gateway equals what the policy renders now (run `npx tsx scripts/generate-model-policy.ts` after a change)", () => {
    expect(readFileSync(MODEL_POLICY_GENERATED_FILE, "utf8")).toBe(renderModelPolicySource());
  });

  it("the gateway stack's lists, the shared client's and the gateway process's are the policy's, in the policy's order", () => {
    for (const [name, claude, converse] of [["infra", INFRA_CLAUDE, INFRA_CONVERSE], ["client", CLIENT_CLAUDE, CLIENT_CONVERSE], ["gateway", GATEWAY_CLAUDE, GATEWAY_CONVERSE]] as const) {
      expect(claude, `${name} claude`).toBe(seeds.claude);
      expect(converse, `${name} converse`).toBe(seeds.converse);
    }
    expect(`${seeds.claude},${seeds.converse}`.split(",").map((pair) => pair.split("=")[0])).toEqual(expect.arrayContaining(RELEASE_MODEL_REGISTER.models.map((m) => m.id)));
    expect(`${seeds.claude},${seeds.converse}`.split(",")).toHaveLength(RELEASE_MODEL_REGISTER.models.length);
  });

  it("an own Anthropic key's list is the policy's Claude names, one per Bedrock id, and the policy's hold does not apply to a company's own key", () => {
    expect([...ANTHROPIC_KEY_AGENT_MODELS]).toEqual(["claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]);
    expect(seeds.claude.split(",").map((pair) => pair.split("=")[0])).toEqual(expect.arrayContaining([...ANTHROPIC_KEY_AGENT_MODELS]));
    expect([...ANTHROPIC_KEY_AGENT_MODELS]).toContain("claude-fable-5-2");
  });

  it("the disabled list a release sends, and the install default, are the policy's, and equal for beta and production", () => {
    expect(MODEL_GATEWAY_ROVARA_AI_DISABLED).toBe(releaseHeldModels());
    expect([...POLICY_HELD_MODELS].join(",")).toBe(releaseHeldModels());
    for (const env of ["beta", "production"] as const) {
      const context = modelGatewayCdkContext(env, "us-east-1", "a".repeat(40));
      expect(context["rovaraModelGatewayRovaraAiDisabled"]).toBe(releaseHeldModels());
      expect(context["rovaraModelGatewayRovaraAi"]).toBe(MODEL_GATEWAY_ROVARA_AI);
    }
    expect(installDefaultModel()).toBe(RELEASE_MODEL_REGISTER.defaults.build);
  });

  it("the flat-price list is the policy's flat rows, for both providers that read it", () => {
    expect([...POLICY_FLAT_PRICED_MODELS]).toEqual(releaseFlatPricedModels());
    for (const provider of ["bedrock", "anthropic"]) expect([...FLAT_CONTEXT_PRICED_MODELS.get(provider)!].sort()).toEqual(releaseFlatPricedModels().sort());
  });

  it("both rating tables are the policy's: the gateway's seed and the rows Code answers from when a gateway sent none", () => {
    expect(POLICY_RATINGS).toEqual(RELEASE_MODEL_REGISTER.ratings);
    expect(POLICY_RATINGS_AS_OF).toBe(RELEASE_MODEL_REGISTER.ratingsAsOf);
    // Code's own answer for a model the gateway sent nothing for is the policy row: sonnet 5.5 is full for security review, haiku 5.5 light, an unlisted model unrated.
    expect(ratingFor({ provider: "anthropic", modelId: "claude-sonnet-5-5" }, "security_review")).toEqual({ band: "full", source: "stop-gap", at: RELEASE_MODEL_REGISTER.ratingsAsOf });
    expect(ratingFor({ provider: "anthropic", modelId: "claude-haiku-5-5" }, "security_review")?.band).toBe("light");
    expect(strengthOrderFor({ provider: "anthropic", modelId: "claude-opus-5-5" })).toBe(1);
    expect(ratingFor({ provider: "anthropic", modelId: "no-such-model" }, "code_review")).toBeUndefined();
  });

  it("no hand-kept copy is left: no source file but the policy and the file generated from it names a seed pair, a rating table or a flat-price row", () => {
    const names = ["packages/model-gateway/src/agent-ai.ts", "packages/model-gateway/src/flat-priced-models.ts", "packages/model-gateway/src/model-rating-view.ts", "infra/lib/model-gateway.ts", "scripts/model-gateway-release/context.ts", "packages/contracts/src/rating-book.ts"];
    for (const file of names) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/qwen\.qwen3-coder-480b-a35b-v1:0=/u);
      expect(text, file).not.toMatch(/"claude-sonnet-5-5=us\.anthropic/u);
      expect(text, file).not.toMatch(/"gpt-6-2-sol"\s*:/u);
    }
    for (const gone of ["packages/model-gateway/src/model-rating-seed.ts", "packages/contracts/src/stop-gap-ratings.ts"]) expect(() => readFileSync(gone, "utf8"), gone).toThrow();
  });
});

describe("the policy decides what is offered from the lists", () => {
  const withHold = (id: string, hold: string | undefined): ReleaseModelRegister => ({ ...RELEASE_MODEL_REGISTER, models: RELEASE_MODEL_REGISTER.models.map((m) => (m.id === id ? { id: m.id, bedrockId: m.bedrockId, name: m.name, price: m.price, qualification: m.qualification, ...(hold === undefined ? {} : { hold }) } : m)) });
  const offered = (disabled: string | undefined): string[] => {
    const models = parseRovaraAiModels(`${seeds.claude},${seeds.converse}`, "us-east-1");
    const answer = offeredModelsFor("rovara", { models }, parseDisabledAgentModels(disabled));
    return answer.ok ? [...answer.models] : [];
  };

  it("a held model is on the disabled list and not offered; lifting the hold offers it again", () => {
    expect(offered(releaseHeldModels(withHold("zai.glm-5", "held for the test")))).not.toContain("zai.glm-5");
    expect(offered(releaseHeldModels(withHold("zai.glm-5", undefined)))).toContain("zai.glm-5");
    expect(offered(releaseHeldModels())).not.toContain("claude-fable-5-2");
    expect(offered(releaseHeldModels())).toContain("claude-opus-5-5");
  });

  it("a standalone install (no disabled list) still leaves out what the policy holds", () => {
    const models = standaloneBedrockModels("us-east-1");
    for (const id of RELEASE_MODEL_REGISTER.models.filter((m) => m.hold !== undefined && /anthropic/u.test(m.bedrockId)).map((m) => m.id)) expect(models.has(id), id).toBe(false);
    expect(models.get("claude-sonnet-5-5")).toBe("us.anthropic.claude-sonnet-5-5");
    expect(models.get("claude-haiku-4-5")).toBe("us.anthropic.claude-haiku-4-5-20251001-v1:0");
  });
});
