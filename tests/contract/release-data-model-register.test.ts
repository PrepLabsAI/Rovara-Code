// The model register (plan 8.6, 12; M5a): the data file equals the gateway's built-in lists, keeps its own rules, seeds from today's hold list and the flat-price list (#2052), and is what
// scripts/model-gateway-release/context.ts sends as the disabled list.
import { describe, expect, it } from "vitest";
import { ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../infra/lib/model-gateway.js";
import { FLAT_CONTEXT_PRICED_MODELS } from "../../packages/model-gateway/src/flat-priced-models.js";
import { MODEL_GATEWAY_ROVARA_AI_DISABLED, modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { RELEASE_MODEL_REGISTER } from "../../packages/contracts/src/release-model-register.js";
import { REGISTER_ENVIRONMENTS, REGISTER_STEPS, heldModelList, loadModelRegister, offeredModelIds, registerProblems, type ModelRegister } from "../../scripts/release-data/model-register.js";

const register = loadModelRegister();
interface Row { id: string; price: { status: string }; qualification: { status: string; runId?: string }; environments: Record<string, { offered: boolean; hold?: string }> }
interface Editable { models: Row[]; defaults: Record<string, Record<string, string>> }
const edit = (change: (r: Editable) => void): string[] => {
  const copy = structuredClone(RELEASE_MODEL_REGISTER) as unknown as Editable;
  change(copy);
  return registerProblems(copy as unknown as ModelRegister);
};
const model = (r: Editable, id: string): Row => r.models.find((m) => m.id === id)!;

describe("the register against the built-in lists", () => {
  const pairs = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`.split(",").map((pair) => pair.split("=") as [string, string]);

  it("holds exactly the built-in list, in list order, with the same Bedrock id for each name", () => {
    expect(register.models.map((m) => [m.id, m.bedrockId])).toEqual(pairs);
  });

  it("is valid", () => {
    expect(registerProblems(register)).toEqual([]);
  });

  it("derives the disabled lists context.ts sends: today's hold list, both environments, unchanged order", () => {
    const held = "claude-fable-5-2,us.openai.gpt-6.1-terra,us.openai.gpt-6.2-sol,us.openai.gpt-6-luna";
    expect(MODEL_GATEWAY_ROVARA_AI_DISABLED).toEqual({ beta: held, production: held });
    for (const env of REGISTER_ENVIRONMENTS) {
      expect(heldModelList(env, register)).toBe(held);
      expect(modelGatewayCdkContext(env, "us-east-1", "a".repeat(40)).rovaraModelGatewayRovaraAiDisabled).toBe(held);
    }
  });

  it("offers everything else, and Opus 5.5 and Sonnet 5.5 are offered on production", () => {
    const offered = offeredModelIds("production", register);
    expect(offered).toHaveLength(pairs.length - 4);
    expect(offered).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]));
    expect(offered).not.toContain("claude-fable-5-2");
  });
});

describe("the seeds", () => {
  it("price status flat is exactly the flat-price list of #2052", () => {
    const flat = register.models.filter((m) => m.price.status === "flat").map((m) => m.id).sort();
    expect(flat).toEqual([...FLAT_CONTEXT_PRICED_MODELS.get("bedrock")!].sort());
  });

  it("every held model is marked held with its reason, on both environments", () => {
    const held = register.models.filter((m) => m.qualification.status === "held");
    expect(held.map((m) => m.id)).toEqual(["claude-fable-5-2", "us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "us.openai.gpt-6-luna"]);
    for (const m of held) for (const env of REGISTER_ENVIRONMENTS) {
      expect(m.environments[env].offered).toBe(false);
      expect((m.environments[env].hold ?? "").trim()).not.toBe("");
    }
  });

  it("no model is qualified yet (no run has qualified one), so no row claims a run it does not have", () => {
    expect(register.models.filter((m) => m.qualification.status === "qualified")).toEqual([]);
  });

  it("the defaults are the owner's provisional set (D3), on both environments", () => {
    for (const env of REGISTER_ENVIRONMENTS) {
      expect(register.defaults[env]).toEqual({ plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5", security_review: "claude-sonnet-5-5", plan_check: "claude-haiku-5-5", code_review: "claude-haiku-5-5" });
    }
  });
});

describe("the rules", () => {
  it("an unqualified model cannot be a default", () => {
    expect(edit((r) => { r.defaults.production!.build = "claude-opus-5-5"; })).toEqual(["default production/build: claude-opus-5-5 is unqualified; a default must be qualified or provisional"]);
  });

  it("a held model cannot be a default, and neither can one that is not offered", () => {
    const problems = edit((r) => { r.defaults.beta!.plan = "claude-fable-5-2"; });
    expect(problems.join("\n")).toMatch(/not offered on beta/u);
    expect(problems.join("\n")).toMatch(/is held/u);
  });

  it("a default needs complete or flat prices", () => {
    const problems = edit((r) => { model(r, "claude-haiku-4-5").qualification.status = "provisional"; r.defaults.beta!.code_review = "claude-haiku-4-5"; });
    expect(problems).toEqual(["default beta/code_review: claude-haiku-4-5 has unchecked prices; a default needs complete or flat"]);
  });

  it("a default must be in the register", () => {
    expect(edit((r) => { r.defaults.beta!.plan = "not-a-model"; })).toEqual(["default beta/plan: not-a-model is not in the register"]);
  });

  it("qualified needs the run that qualified it", () => {
    expect(edit((r) => { model(r, "claude-haiku-5-5").qualification.status = "qualified"; })).toEqual(["claude-haiku-5-5: qualified needs the runId of the run that qualified it"]);
    expect(edit((r) => { Object.assign(model(r, "claude-haiku-5-5").qualification, { status: "qualified", runId: "run-1" }); })).toEqual([]);
  });

  it("not offered needs a reason, offered carries none, and held cannot be offered", () => {
    expect(edit((r) => { model(r, "zai.glm-5").environments.beta = { offered: false }; })).toEqual(["zai.glm-5: not offered on beta without a hold reason"]);
    expect(edit((r) => { model(r, "zai.glm-5").environments.beta = { offered: true, hold: "x" }; })).toEqual(["zai.glm-5: offered on beta but carries a hold reason"]);
    expect(edit((r) => { model(r, "claude-fable-5-2").environments.beta = { offered: true }; })).toEqual(["claude-fable-5-2: held, yet offered"]);
  });

  it("a duplicate id and an unknown status are named", () => {
    expect(edit((r) => { r.models.push({ ...model(r, "zai.glm-5") }); })).toContain("zai.glm-5 is listed twice");
    expect(edit((r) => { model(r, "zai.glm-5").price.status = "cheap"; })[0]).toMatch(/price.status cheap/u);
  });

  it("every step has a default on every environment", () => {
    for (const env of REGISTER_ENVIRONMENTS) expect(Object.keys(register.defaults[env]).sort()).toEqual([...REGISTER_STEPS].sort());
  });
});
