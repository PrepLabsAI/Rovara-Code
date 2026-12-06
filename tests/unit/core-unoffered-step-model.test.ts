// A company whose saved step model is no longer offered (an OpenAI model the gateway stopped offering, such as gpt-5-codex, which OpenAI serves only on its Responses API) must not keep failing: the step runs on the
// source's default (gpt-5), the saved setting is left as saved, the models screen's step says "no longer available, using gpt-5" through the contract's fallback note, and the log says it once.
import { describe, expect, it } from "vitest";
import { agentModelIdentity, type Approvers, type AuditSink, type OrgId, type Principal } from "@agentx/contracts";
import { OFFERED_MODELS_TTL_MS, createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice, storedAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { noLongerOfferedNote, withoutUnofferedModels } from "../../packages/broker/src/core-host/unoffered-step-models.js";
import { modelSelectionPolicyKey } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const ORG = "org_unofferedstep0000a" as OrgId;
const OTHER = "org_unofferedstep0000b" as OrgId;
/** The log says it once per process, so the test that counts the log has a company of its own. */
const LOGGED = "org_unofferedstep0000c" as OrgId;
const WITH_CODEX = ["gpt-5", "gpt-5-mini", "gpt-5-codex"];
const WITHOUT_CODEX = ["gpt-5", "gpt-5-mini"];
const owner = (companyId: OrgId): Principal => testOwnerPrincipal({ companyId });
const GPT5 = agentModelIdentity("gpt-5");
const CODEX = agentModelIdentity("gpt-5-codex");
const NOTE = { stage: "build", used: "openai/gpt-5", wanted: "openai/gpt-5-codex", reasonCode: "DEFAULT_MODEL_UNAVAILABLE" };

function world() {
  const store = new MemoryDocumentStore();
  const reader = createFakeOfferedModels();
  reader.set(ORG, WITH_CODEX);
  reader.set(OTHER, WITH_CODEX);
  reader.set(LOGGED, WITH_CODEX);
  const logs: Array<Record<string, unknown>> = [];
  const audit: AuditSink = { stage: () => [], async record() {} };
  const approvers: Approvers = { async requirement() { return { methods: ["local-session"], minApprovers: 1, selfApprovalAllowed: true }; }, async verify() { return { approved: false, reason: "unused" }; } };
  let clock = 1_000_000;
  const choiceFor = (companyId: OrgId) => createAgentModelChoice({ store, companyId, audit, approvers, reader, defaultModel: async () => "gpt-5", now: () => clock, readTimeoutMs: 25, log: (entry) => logs.push(entry) });
  return { store, reader, logs, choiceFor, tick: (ms: number) => { clock += ms; }, now: () => clock };
}
/** The company saved gpt-5-codex for its build step while it was offered; then the gateway stopped offering it. */
async function savedThenWithdrawn(companyId: OrgId = ORG) {
  const w = world();
  const choice = w.choiceFor(companyId);
  const revision = (await choice.service().state()).revision;
  expect(await choice.service().apply(owner(companyId), { action: "set", stage: "build", choice: { model: CODEX }, expectedRevision: revision }, { fresh: true })).toMatchObject({ ok: true });
  expect(await choice.stepModels.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: CODEX } });
  w.reader.set(companyId, WITHOUT_CODEX);
  w.tick(OFFERED_MODELS_TTL_MS);
  return { w, choice };
}

describe("withoutUnofferedModels", () => {
  const names = new Set(WITHOUT_CODEX);
  it("leaves out an unoffered model and says which step lost it; the input is not changed", () => {
    const input = { build: { model: CODEX, thinkingLevel: "high" }, plan: { model: GPT5 } };
    const copy = JSON.parse(JSON.stringify(input)) as typeof input;
    const { overrides, dropped } = withoutUnofferedModels(input, names);
    expect(overrides).toEqual({ build: { thinkingLevel: "high" }, plan: { model: GPT5 } });
    expect(dropped).toEqual([{ stage: "build", wanted: CODEX }]);
    expect(input).toEqual(copy);
  });
  it("with nothing to leave out the answer deep-equals the input", () => {
    const input = { build: { model: GPT5, fallbackModel: agentModelIdentity("gpt-5-mini"), locked: false } };
    expect(withoutUnofferedModels(input, names)).toEqual({ overrides: input, dropped: [] });
  });
  it("a setting left with nothing in it is left out whole; an offered backup stands in for an unoffered model; an unoffered backup alone is left out and the model stands", () => {
    expect(withoutUnofferedModels({ build: { model: CODEX } }, names).overrides).toEqual({});
    expect(withoutUnofferedModels({ build: { model: CODEX, fallbackModel: GPT5 } }, names)).toEqual({ overrides: { build: { model: GPT5 } }, dropped: [{ stage: "build", wanted: CODEX }] });
    expect(withoutUnofferedModels({ build: { model: GPT5, fallbackModel: CODEX } }, names)).toEqual({ overrides: { build: { model: GPT5 } }, dropped: [] });
  });
  it("a LOCKED setting is a company rule and is never left out", () => {
    const input = { build: { model: CODEX, thinkingLevel: null, locked: true } };
    expect(withoutUnofferedModels(input, names)).toEqual({ overrides: input, dropped: [] });
  });
  it("names the model the saved one was replaced by in the contract's fallback note", () => {
    expect(noLongerOfferedNote("build", CODEX, GPT5)).toEqual(NOTE);
  });
});

describe("a saved step model that is no longer offered", () => {
  it("the step runs on the source's default with the fallback note, instead of failing; the saved setting is untouched", async () => {
    const { w, choice } = await savedThenWithdrawn();
    const before = await w.store.get(modelSelectionPolicyKey(ORG));
    expect(await choice.stepModels.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: GPT5, route: { alias: "gpt-5" }, fallback: NOTE } });
    // A step with no saved setting is as before.
    expect(await choice.stepModels.choose({ stage: "plan" })).toMatchObject({ ok: true, step: { model: GPT5 } });
    expect((await choice.stepModels.choose({ stage: "plan" }) as { step: { fallback?: unknown } }).step.fallback).toBeUndefined();
    const after = await w.store.get(modelSelectionPolicyKey(ORG));
    expect(after?.["pins"]).toEqual(before?.["pins"]);
    expect(after?.["pins"]).toMatchObject({ build: { model: CODEX } });
    expect(after?.["revision"]).toBe(before?.["revision"]);
  });

  it("the models screen's state shows the saved model as saved and the step on gpt-5 with the fallback note (no refusal)", async () => {
    const { choice } = await savedThenWithdrawn();
    const state = await choice.service().state();
    const build = state.steps.find((step) => step.stage === "build")!;
    expect(build.setting).toMatchObject({ model: CODEX });
    expect(build.effective).toMatchObject({ model: GPT5, fallback: NOTE });
    expect(build.refusal).toBeUndefined();
    const plan = state.steps.find((step) => step.stage === "plan")!;
    expect(plan.setting).toBeNull();
    expect(plan.effective?.fallback).toBeUndefined();
  });

  it("is logged once per company, step and model, however many steps ask", async () => {
    const { w, choice } = await savedThenWithdrawn(LOGGED);
    for (let index = 0; index < 4; index += 1) await choice.stepModels.choose({ stage: "build" });
    const told = w.logs.filter((entry) => entry["event"] === "core_engine.step_model_no_longer_offered");
    expect(told).toEqual([{ component: "model_choice", event: "core_engine.step_model_no_longer_offered", companyId: LOGGED, stage: "build", wanted: "openai/gpt-5-codex", used: "openai/gpt-5" }]);
  });

  it("the dispatcher's stored validated choice takes the same default with the same note, and logs once", async () => {
    const { w, choice } = await savedThenWithdrawn();
    await choice.stepModels.choose({ stage: "build" });
    expect(await storedAgentModelChoice({ store: w.store, companyId: ORG, now: w.now }).choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: GPT5, fallback: NOTE } });
    const log: Array<Record<string, unknown>> = [];
    const dispatcher = dispatcherStoredAgentModelChoice({ store: w.store, companyId: ORG, now: w.now, defaultRoute: async () => undefined, log: (entry) => log.push(entry) });
    expect(await dispatcher.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: GPT5, fallback: NOTE } });
    // A step with no saved setting is unchanged.
    expect(await dispatcher.choose({ stage: "plan" })).toMatchObject({ ok: true, step: { model: GPT5 } });
    expect(log.filter((entry) => entry["event"] === "core_engine.step_model_no_longer_offered").length).toBeLessThanOrEqual(1);
  });

  it("an edited saved row is still refused by the dispatcher (the validated choice must be exactly the row minus the withdrawn models)", async () => {
    const { w, choice } = await savedThenWithdrawn();
    await choice.stepModels.choose({ stage: "build" });
    const key = modelSelectionPolicyKey(ORG);
    const row = (await w.store.get(key))!;
    await w.store.put({ item: { ...row, ...key, pins: { ...(row["pins"] as object), plan: { model: agentModelIdentity("gpt-5-mini"), source: "rovara", by: "someone", at: "2026-12-06T00:00:00.000Z" } } } });
    expect(await storedAgentModelChoice({ store: w.store, companyId: ORG, now: w.now }).choose({ stage: "build" })).toMatchObject({ ok: false, code: "MODEL_STALE" });
  });

  it("a LOCKED saved model that is no longer offered still refuses (a company rule is not rewritten)", async () => {
    const w = world();
    const key = modelSelectionPolicyKey(ORG);
    w.reader.set(ORG, WITHOUT_CODEX);
    await w.store.put({ item: { ...key, entityType: "MODEL_SELECTION_POLICY", orgId: ORG, version: 1, revision: 1, rankingVersion: "g3-v1", stepOverrides: { build: { model: CODEX, thinkingLevel: null, locked: true } }, updatedAt: "2026-12-03T00:00:00.000Z", updatedBy: "test" } });
    expect(await w.choiceFor(ORG).stepModels.choose({ stage: "build" })).toMatchObject({ ok: false });
  });

  it("another company's saved model is its own: a company whose list still offers it keeps it", async () => {
    const { w, choice } = await savedThenWithdrawn();
    const other = w.choiceFor(OTHER);
    const revision = (await other.service().state()).revision;
    await other.service().apply(owner(OTHER), { action: "set", stage: "build", choice: { model: CODEX }, expectedRevision: revision }, { fresh: true });
    expect(await other.stepModels.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: CODEX } });
    expect((await other.stepModels.choose({ stage: "build" }) as { step: { fallback?: unknown } }).step.fallback).toBeUndefined();
    expect(await choice.stepModels.choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: GPT5 } });
  });

  it("a list that cannot be read is not 'no longer offered': nothing runs, as before", async () => {
    const { w, choice } = await savedThenWithdrawn();
    w.reader.fail();
    w.tick(OFFERED_MODELS_TTL_MS);
    expect(await choice.stepModels.choose({ stage: "build" })).toMatchObject({ ok: false });
    expect(w.logs.filter((entry) => entry["event"] === "core_engine.step_model_no_longer_offered")).toEqual([]);
  });
});
