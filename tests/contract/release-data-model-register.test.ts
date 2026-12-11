// The model policy (plan 8.6, 12; M5a; owner pick 4, 2026-12-11): one file, the same on every environment. The built-in lists derive from it, it keeps its own rules, it seeds from today's hold list and the flat-price list (#2052),
// and it is what scripts/model-gateway-release/context.ts sends as the disabled list.
import { describe, expect, it } from "vitest";
import { ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../infra/lib/model-gateway.js";
import { FLAT_CONTEXT_PRICED_MODELS } from "../../packages/model-gateway/src/flat-priced-models.js";
import { MODEL_GATEWAY_ROVARA_AI_DISABLED, modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { RELEASE_MODEL_REGISTER } from "../../packages/contracts/src/release-model-register.js";
import { REGISTER_STEPS, heldModelList, loadModelRegister, offeredModelIds, registerProblems, type ModelRegister } from "../../scripts/release-data/model-register.js";

const register = loadModelRegister();
interface Row { id: string; price: { status: string }; qualification: { status: string; runId?: string }; hold?: string }
interface Editable { models: Row[]; defaults: Record<string, string> }
const edit = (change: (r: Editable) => void): string[] => {
  const copy = structuredClone(RELEASE_MODEL_REGISTER) as unknown as Editable;
  change(copy);
  return registerProblems(copy as unknown as ModelRegister);
};
const model = (r: Editable, id: string): Row => r.models.find((m) => m.id === id)!;

describe("the policy against the built-in lists", () => {
  const pairs = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`.split(",").map((pair) => pair.split("=") as [string, string]);
  const heldPairs = (p: Array<[string, string]>) => p;

  it("holds exactly the built-in list, in list order, with the same Bedrock id for each name (the lists are derived from it)", () => {
    expect([...register.models.filter((m) => /\.anthropic\.claude-/u.test(m.bedrockId)), ...register.models.filter((m) => !/\.anthropic\.claude-/u.test(m.bedrockId))].map((m) => [m.id, m.bedrockId])).toEqual(heldPairs(pairs));
  });

  it("is valid", () => {
    expect(registerProblems(register)).toEqual([]);
  });

  it("derives the disabled list context.ts sends: today's hold list, the same on every environment", () => {
    const held = "claude-fable-5-2,us.openai.gpt-6.1-terra,us.openai.gpt-6.2-sol,us.openai.gpt-6-luna";
    expect(MODEL_GATEWAY_ROVARA_AI_DISABLED).toBe(held);
    expect(heldModelList(register)).toBe(held);
    for (const env of ["beta", "production"] as const) expect(modelGatewayCdkContext(env, "us-east-1", "a".repeat(40)).rovaraModelGatewayRovaraAiDisabled).toBe(held);
  });

  it("offers everything else, and Opus 5.5 and Sonnet 5.5 are offered", () => {
    const offered = offeredModelIds(register);
    expect(offered).toHaveLength(pairs.length - 4);
    expect(offered).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]));
    expect(offered).not.toContain("claude-fable-5-2");
  });
});

describe("the seeds", () => {
  it("price status flat is exactly the flat-price list of #2052", () => {
    const flat = register.models.filter((m) => m.price.status === "flat").map((m) => m.id).sort();
    expect(flat).toEqual([...FLAT_CONTEXT_PRICED_MODELS.get("bedrock")!].sort());
    expect(flat).toEqual([...FLAT_CONTEXT_PRICED_MODELS.get("anthropic")!].sort());
  });

  it("every held model carries its reason (the same on every environment)", () => {
    const held = register.models.filter((m) => m.qualification.status === "held");
    expect(held.map((m) => m.id)).toEqual(["claude-fable-5-2", "us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "us.openai.gpt-6-luna"]);
    for (const m of held) expect((m.hold ?? "").trim()).not.toBe("");
    expect(register.models.filter((m) => m.hold !== undefined).map((m) => m.id)).toEqual(held.map((m) => m.id));
  });

  it("no model is qualified yet (no run has qualified one), so no row claims a run it does not have", () => {
    expect(register.models.filter((m) => m.qualification.status === "qualified")).toEqual([]);
  });

  it("the defaults are the owner's provisional set (D3), one set for every environment", () => {
    expect(register.defaults).toEqual({ plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5", security_review: "claude-sonnet-5-5", plan_check: "claude-haiku-5-5", code_review: "claude-haiku-5-5" });
  });

  it("has no per-environment row anywhere: no model carries an environments table", () => {
    for (const m of register.models) expect(Object.keys(m)).not.toContain("environments");
    expect(Object.keys(register)).not.toContain("environments");
  });
});

describe("the rules", () => {
  it("an unqualified model cannot be a default", () => {
    expect(edit((r) => { r.defaults.build = "claude-opus-5-5"; })).toEqual(["default build: claude-opus-5-5 is unqualified; a default must be qualified or provisional"]);
  });

  it("a held model cannot be a default", () => {
    const problems = edit((r) => { r.defaults.plan = "claude-fable-5-2"; });
    expect(problems.join("\n")).toMatch(/not offered/u);
    expect(problems.join("\n")).toMatch(/is held/u);
  });

  it("a default needs complete or flat prices", () => {
    const problems = edit((r) => { model(r, "claude-haiku-4-5").qualification.status = "provisional"; r.defaults.code_review = "claude-haiku-4-5"; });
    expect(problems).toEqual(["default code_review: claude-haiku-4-5 has unchecked prices; a default needs complete or flat"]);
  });

  it("a default must be in the policy", () => {
    expect(edit((r) => { r.defaults.plan = "not-a-model"; })).toEqual(["default plan: not-a-model is not in the register"]);
  });

  it("qualified needs the run that qualified it", () => {
    expect(edit((r) => { model(r, "claude-haiku-5-5").qualification.status = "qualified"; })).toEqual(["claude-haiku-5-5: qualified needs the runId of the run that qualified it"]);
    expect(edit((r) => { Object.assign(model(r, "claude-haiku-5-5").qualification, { status: "qualified", runId: "run-1" }); })).toEqual([]);
  });

  it("a hold needs a reason, and a model whose qualification is held cannot be offered", () => {
    expect(edit((r) => { model(r, "zai.glm-5").hold = " "; })).toEqual(["zai.glm-5: not offered without a hold reason"]);
    expect(edit((r) => { delete model(r, "claude-fable-5-2").hold; })).toEqual(["claude-fable-5-2: held, yet offered"]);
  });

  it("a duplicate id and an unknown status are named", () => {
    expect(edit((r) => { r.models.push({ ...model(r, "zai.glm-5") }); })).toContain("zai.glm-5 is listed twice");
    expect(edit((r) => { model(r, "zai.glm-5").price.status = "cheap"; })[0]).toMatch(/price.status cheap/u);
  });

  it("every step has a default", () => {
    expect(Object.keys(register.defaults).sort()).toEqual([...REGISTER_STEPS].sort());
  });
});

describe("the policy hides a model", () => {
  it("a hold on an offered model puts it on the disabled list and takes it out of the offered names; taking the hold off brings it back", () => {
    const held = structuredClone(RELEASE_MODEL_REGISTER) as unknown as Editable;
    model(held, "zai.glm-5").hold = "Held for the test";
    const edited = held as unknown as ModelRegister;
    expect(heldModelList(edited)?.split(",")).toContain("zai.glm-5");
    expect(offeredModelIds(edited)).not.toContain("zai.glm-5");
    delete model(held, "zai.glm-5").hold;
    expect(offeredModelIds(edited)).toContain("zai.glm-5");
  });
});
