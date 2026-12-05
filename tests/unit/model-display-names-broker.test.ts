// Friendly model names where Code returns model lists and step models to the website: the company's step models page (`offered`, each step's `effective`, each choice in `models`) and the company AI reads
// (engine and learning model) carry `displayName` beside the id. The gateway's own name wins; a list from a gateway older than this change is named by Code's prettifier. The id is still the key.
import { describe, expect, it } from "vitest";
import { OfferedAgentModelsSchema, ModelSelectionStateSchema, CompanyEngineModelViewSchema, agentModelIdentity, agentModelName, type OrgId, type Principal } from "@agentx/contracts";
import { createAgentModelChoice, createOfferedModelsView } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { displayNamesOf, offeredEngineModelList } from "../../packages/broker/src/core-host/company-engine-model.js";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { createHarness } from "../support/task-flow-harness.js";

const LIST = { version: 1, models: [
  { model: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" },
  { model: "us.amazon.ergo-1.0" },
  { model: "qwen.qwen3-coder-480b-a35b-v1:0", displayName: "Qwen3 Coder 480B A35B Instruct" },
  { model: "zai.glm-4.7" },
] };

describe("the offered list names every model", () => {
  const company = "org_namesaaaaaaaaaaaaaaa" as OrgId;
  const view = (answer: unknown) => createOfferedModelsView({ reader: { offered: async () => answer }, companyId: company, now: () => 1 });

  it("keeps the gateway's own name and names the rest from the id", async () => {
    const models = await view(LIST).list();
    expect(models.map((m) => [m.model, m.displayName])).toEqual([
      ["claude-sonnet-5-5", "Claude Sonnet 5.5"], ["us.amazon.ergo-1.0", "Ergo 1.0"], ["qwen.qwen3-coder-480b-a35b-v1:0", "Qwen3 Coder 480B A35B Instruct"], ["zai.glm-4.7", "GLM 4.7"],
    ]);
  });
  it("names the list of a gateway older than the field (none sent) the same way, and takes the contract with or without the field", async () => {
    const old = await view({ version: 1, models: LIST.models.map(({ model }) => ({ model })) }).list();
    expect(old.map((m) => m.displayName)).toEqual(["Claude Sonnet 5.5", "Ergo 1.0", "Qwen3 Coder 480B", "GLM 4.7"]);
    expect(OfferedAgentModelsSchema.safeParse(LIST).success).toBe(true);
    expect(OfferedAgentModelsSchema.safeParse({ version: 1, models: [{ model: "zai.glm-4.7", displayName: "" }] }).success).toBe(false);
    expect(OfferedAgentModelsSchema.safeParse({ version: 1, models: [{ model: "zai.glm-4.7", displayName: "bad\u0007" }] }).success).toBe(false);
  });
});

describe("the company's step models page", () => {
  async function world(answer: unknown) {
    const h = createHarness();
    const company = h.deps.companyId;
    const choice = createAgentModelChoice({ store: h.store, companyId: company, audit: h.deps.audit, approvers: createLocalOwnerApprovers({ owner: testOwnerPrincipal({ companyId: company }), now: () => new Date(h.clock.now) }),
      reader: { offered: async () => answer }, defaultModel: async () => "claude-sonnet-5-5", now: () => h.clock.now });
    const owner = { ...testOwnerPrincipal({ companyId: company }), authTime: new Date(h.clock.now).toISOString() } as Principal;
    return { choice, owner };
  }
  it("carries displayName on the offered list, on every model of the picker and on each step's effective model, beside the id, and still reads as the contract", async () => {
    const w = await world(LIST);
    const offered = await w.choice.offered();
    expect(offered.map((m) => m.displayName)).toEqual(["Claude Sonnet 5.5", "Ergo 1.0", "Qwen3 Coder 480B A35B Instruct", "GLM 4.7"]);
    // A model a step is set to is a choice of the picker too (the picker holds what the install can call now and what is chosen).
    expect(await w.choice.service().apply(w.owner, { action: "set", stage: "build", choice: { model: agentModelIdentity("qwen.qwen3-coder-480b-a35b-v1:0") }, expectedRevision: 0 }, { fresh: true })).toMatchObject({ ok: true });
    const state = await w.choice.service().state();
    expect(ModelSelectionStateSchema.safeParse(state).success).toBe(true);
    for (const entry of state.models) expect(entry.displayName, entry.label).toBeTruthy();
    const nameOfModel = (name: string) => state.models.find((m) => agentModelName(m.model) === name)!.displayName;
    expect(nameOfModel("qwen.qwen3-coder-480b-a35b-v1:0")).toBe("Qwen3 Coder 480B A35B Instruct");
    expect(nameOfModel("claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
    expect(state.steps.find((step) => step.stage === "build")!.effective!.displayName).toBe("Qwen3 Coder 480B A35B Instruct");
    const effective = state.steps.map((step) => step.effective).filter((e) => e !== undefined);
    expect(effective.length).toBeGreaterThan(0);
    for (const e of effective) expect(e.displayName).toBeTruthy();
    // The id is still the key: every model of the picker is an offered id.
    for (const m of state.models) expect(offered.map((o) => o.model)).toContain(agentModelName(m.model));
  });
});

describe("the company's engine model read", () => {
  it("names every id of the view by its id, from the gateway's name or Code's reading of the id", async () => {
    const company = "org_namesaaaaaaaaaaaaaaa" as OrgId;
    const list = await offeredEngineModelList(async () => LIST, company);
    expect(list.ids).toEqual(LIST.models.map((m) => m.model));
    const names = displayNamesOf(["claude-sonnet-5-5", "us.amazon.ergo-1.0", null, undefined, "zai.glm-5"], list.names);
    expect(names).toEqual({ "claude-sonnet-5-5": "Claude Sonnet 5.5", "us.amazon.ergo-1.0": "Ergo 1.0", "zai.glm-5": "GLM 5" });
    const view = { model: "claude-sonnet-5-5", source: "install", offered: list.ids, preselect: "claude-sonnet-5-5", displayNames: displayNamesOf(list.ids, list.names) };
    expect(CompanyEngineModelViewSchema.safeParse(view).success).toBe(true);
    // A view from a Code without names still reads.
    expect(CompanyEngineModelViewSchema.safeParse({ ...view, displayNames: undefined }).success).toBe(true);
  });
});
