// The pick rule's wiring (model system slice 4): the facts the rule reads from the offered list, what a step is told about its change (tier, documents only, the pick it already made, a person's change), what a task shows of
// its picks, and a person's change for one task (who may, what is written, what is audited).
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot, latestPicks, modelPickLines, pickLine, pickWords, type ModelPick, type OfferedAgentModel, type Principal } from "@agentx/contracts";
import { pickFactsOf } from "../../packages/broker/src/core/model-selection/pick-facts.js";
import { chooseStepModel } from "../../packages/broker/src/core/task-flow/step-model.js";
import { MODEL_CHANGE_CLOSED, MODEL_CHANGE_NOT_VALID, MODEL_CHANGE_NOT_YOURS, readModelChangeBody, setTaskModelChange } from "../../packages/broker/src/core/task-flow/model-change.js";
import { modelMembersOf, picksOfTask } from "../../packages/broker/src/core/task-flow/model-picks.js";
import { developerCharge, operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import type { StepChoice } from "../../packages/broker/src/core/model-selection/service.js";
import { createAgentModelChoice } from "../../packages/broker/src/core-host/gateway-model-selection.js";
import { dispatcherStoredAgentModelChoice, storedAgentModelChoice } from "../../packages/broker/src/core-host/stored-agent-model-choice.js";
import { policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { useAcceptNames } from "../../packages/broker/src/core/model-selection/company-accepts.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createFakeOfferedModels } from "../support/offered-models-fake.js";
import { DEFAULT_MODEL_RULES, type OrgId } from "@agentx/contracts";
import { createLocalOwnerApprovers } from "../../packages/broker/src/ports/policy-defaults.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "5a1f2c3b-4a59-4687-8695-a4b3c2d1e0f1";
const workspaceId = "0f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";

const entry = (model: string, extra: Partial<OfferedAgentModel> = {}): OfferedAgentModel => ({ model, ...extra });
const price = (input: number, output: number) => ({ inputUsdPerMillion: input, outputUsdPerMillion: output });

describe("the facts the rule reads from the offered list", () => {
  it("orders each job's cost among the priced models; a model with no exact price has no cost; works, retirement and own key come from the list", () => {
    const facts = pickFactsOf({
      models: [
        entry("claude-sonnet-5-5", { price: price(3, 15), maker: "Anthropic" }),
        entry("zai.glm-5", { price: price(1, 3), status: { state: "failed_check", reason: "x" } as never, lifecycle: { state: "retiring", endOfLifeAt: "2026-12-10T00:00:00.000Z" } as never }),
        entry("gpt-5-mini", { price: price(0.25, 2) }),
        entry("mystery-model-1"),
      ],
      reviewerAccess: { models: [{ model: "gpt-5-mini", ownKey: true }] },
    });
    const byName = (name: string) => facts.find((fact) => fact.model.modelId === name || fact.model.modelId.endsWith(name))!;
    const sonnet = byName("claude-sonnet-5-5"), glm = byName("zai.glm-5"), mini = byName("gpt-5-mini"), mystery = byName("mystery-model-1");
    expect(mini.cost!.doing).toBeLessThan(glm.cost!.doing + 1);
    expect(glm.cost!.doing).toBeLessThan(sonnet.cost!.doing);
    expect(mystery.cost).toBeUndefined();
    expect(glm.works).toBe(false);
    expect(glm.endOfLifeAt).toBe("2026-12-10T00:00:00.000Z");
    expect(sonnet.maker).toBe("Anthropic");
    expect(mini.ownKey).toBe(true);
    expect(mini.source).toBe(mini.model.provider);
    expect(sonnet.source).toBe("rovara");
    // A price is only an ORDER here: no dollar amount is kept.
    expect(JSON.stringify(facts)).not.toContain("UsdPerMillion");
  });
  it("a model the company's call was refused for is marked, and a list with nothing priced has no cost for anyone", () => {
    const facts = pickFactsOf({ models: [entry("a-model-1"), entry("b-model-1")] }, new Set(["a-model-1"]));
    expect(facts.find((fact) => fact.model.modelId.includes("a-model"))!.refused).toBe(true);
    expect(facts.every((fact) => fact.cost === undefined)).toBe(true);
  });
});

async function seeded(extra: Record<string, unknown> = {}): Promise<Harness> {
  const h = createHarness({ companyId: COMPANY, audit: "recording" });
  await h.registerProject();
  const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "WAITING" });
  await h.store.put({ item: {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "local-owner", provider: "local-owner", developerName: "Local owner", client: "test", project: "payments", title: "Fix the route",
    workspaceId, ownerKey: "local-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "local-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow), ...extra,
  } });
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "local-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
    workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
  await h.store.put({ item: { pk: workspaceKey(COMPANY, workspaceId).pk, sk: "DEVELOPER_TASK", entityType: "DEVELOPER_TASK_POINTER", taskId, companyId: COMPANY } });
  return h;
}

const PICK: ModelPick = { job: "code_review", model: { provider: "fakeco", modelId: "full-b" }, source: "rovara", tier: "standard", reasons: [], rule: "STRONGER_THAN_BUILDER", band: "full", by: "rovara", ruleVersion: 1 };
let counter = 0;
const operation = (extra: Partial<OperationRecord> = {}): OperationRecord => {
  counter += 1;
  return {
    pk: workspaceKey(COMPANY, workspaceId).pk, sk: `OPERATION#${String(counter)}`, entityType: "OPERATION", companyId: COMPANY, eventSequence: 0, id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`, workspaceId,
    requestId: "r", payloadHash: "h", status: "ACCEPTED", fence: counter, createdAt: new Date(Date.UTC(2026, 11, 6, 10, 0, counter)).toISOString(), updatedAt: NOW,
    dispatch: { kind: "task", payload: {} }, workflowMode: "REVIEW", ...extra,
  } as unknown as OperationRecord;
};
const putOperation = async (h: Harness, op: OperationRecord) => h.store.put({ item: { ...operationKey(COMPANY, workspaceId, op.id), ...(op as unknown as Record<string, never>) } });
const okStep = (): StepChoice => ({ ok: true, step: { model: { provider: "fakeco", modelId: "full-b" }, thinkingLevel: null, reason: "BUILTIN_DEFAULT", sameModelAsChecked: false, route: { alias: "fakeco/full-b", api: "anthropic-messages", catalog: "full-b" }, pick: PICK } });

describe("what a step is told about its change, and what it records", () => {
  it("a task with no tier is a standard change; the choice's pick is kept on the operation's record", async () => {
    const h = await seeded();
    const choose = vi.fn(async () => okStep());
    const outcome = await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "REVIEW" }));
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ stage: "code_review", pick: { tier: "standard", reasons: [], docsOnly: false } }));
    expect(outcome).toMatchObject({ ok: true, fresh: true, choice: { pick: PICK } });
  });
  it("reads the task's tier and reasons, whether it is documents only, the pick the job already made and a person's change for the task", async () => {
    const change = { mode: "stronger_checks", by: "Priya", at: NOW };
    const h = await seeded({ modelChange: change });
    const tier = { level: "risky", kinds: ["code_config"], source: "diff", reasons: [{ code: "sensitive_path", path: "billing/charge.ts" }, { code: "large_change" }], at: NOW };
    await h.store.update({ key: taskKey(taskId), ops: [{ op: "set", path: ["workflow", "flow"], value: { rulesVersion: 1, tier } }] });
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "BUILTIN_DEFAULT", pick: PICK } as never }));
    const choose = vi.fn(async () => okStep());
    await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "REVIEW" }));
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ pick: { tier: "risky", reasons: [{ code: "sensitive_path", path: "billing/charge.ts" }, { code: "large_change" }], docsOnly: false, earlier: PICK, change } }));
    // A small documents-only change says so.
    await h.store.update({ key: taskKey(taskId), ops: [{ op: "set", path: ["workflow", "flow"], value: { rulesVersion: 1, tier: { ...tier, level: "small", kinds: ["docs"], reasons: [] } } }] });
    await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "IMPLEMENT" }));
    expect(choose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "build", pick: { tier: "small", reasons: [], docsOnly: true, earlier: undefined, change } }));
  });
});

describe("what a task shows of its picks", () => {
  it("the newest pick of each job in the page's order, with the words every surface shows; a record this build cannot read is no pick", async () => {
    const h = await seeded({ modelChange: { mode: "lower_cost", by: "Priya", at: NOW } });
    const older = { ...PICK, model: { provider: "fakeco", modelId: "old" } };
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: older.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: older } as never }));
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: PICK } as never }));
    await putOperation(h, operation({ workflowMode: "IMPLEMENT", modelChoice: { stage: "build", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: { rule: "FROM_THE_FUTURE" } } as never }));
    const task = (await readTask(h.deps, taskId))!;
    const picks = await picksOfTask(h.deps, task);
    expect(picks).toEqual([PICK]);
    const members = await modelMembersOf(h.deps, task);
    expect(members).toEqual({ modelPicks: [PICK], modelLines: [pickLine(PICK)], modelChange: task.modelChange });
    expect(pickLine(PICK)).toMatch(/^Code review: .+ \(a different model that scores higher than the builder\)$/u);
    expect(latestPicks([PICK, { nope: true }, null])).toEqual([PICK]);
    expect(modelPickLines([PICK])).toEqual([pickLine(PICK)]);
  });
  it("a pin's person is shown as the name the company shows for them, never their id; a task change already holds a name", async () => {
    const h = await seeded();
    const pinned: ModelPick = { ...PICK, rule: "PINNED", by: "pin", who: { by: "person-priya", at: "2026-12-03T09:00:00.000Z" } };
    const changed: ModelPick = { ...PICK, job: "build", rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: "Sam", at: NOW } };
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: pinned.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: pinned } as never }));
    await putOperation(h, operation({ workflowMode: "IMPLEMENT", modelChoice: { stage: "build", model: changed.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: changed } as never }));
    const task = (await readTask(h.deps, taskId))!;
    try {
      useAcceptNames(COMPANY, async (id) => (id === "person-priya" ? "Priya Rao" : undefined));
      const lines = modelPickLines(await picksOfTask(h.deps, task));
      expect(lines.join("\n")).toContain("pinned by Priya Rao on 2026-12-03");
      expect(lines.join("\n")).toContain("changed for this task by Sam");
      expect(lines.join("\n")).not.toContain("person-priya");
      useAcceptNames(COMPANY, async () => undefined);
      expect(modelPickLines(await picksOfTask(h.deps, task)).join("\n")).toContain("pinned by a company owner on 2026-12-03");
    } finally { useAcceptNames(COMPANY, undefined); }
  });
  it("every rule has its words, with the person and the day for a pin, an accept and a change", () => {
    const who = { by: "Priya", at: "2026-12-03T09:00:00.000Z" };
    expect(pickWords({ rule: "PINNED", reasons: [], who })).toBe("pinned by Priya on 2026-12-03");
    expect(pickWords({ rule: "BELOW_BAR_ACCEPTED", reasons: [], who })).toBe("below Rovara's bar, accepted by Priya on 2026-12-03");
    expect(pickWords({ rule: "CHANGED_FOR_TASK", reasons: [], who })).toBe("changed for this task by Priya");
    expect(pickWords({ rule: "STRONGEST_RISKY", reasons: [{ code: "sensitive_path", path: "billing/charge.ts" }] })).toBe("strongest rated checker, because this change touches a sensitive path (billing/charge.ts)");
    expect(pickWords({ rule: "ROVARA_AI_FALLBACK", reasons: [], ownSource: "openai" })).toBe("on Rovara's AI: no model on openai is rated for this job");
  });
});

describe("a person's change to the models for one task", () => {
  const asOwner: Principal = testOwnerPrincipal({ companyId: COMPANY });
  const caller = (extra: Record<string, unknown> = {}) => ({ principal: asOwner, companyRole: "admin", ...extra }) as never;

  it("a company admin sets it: it is kept on the task beside the workflow, with who and when, and audited", async () => {
    const h = await seeded();
    const task = await setTaskModelChange(h.deps, caller(), taskId, { mode: "stronger_checks" });
    expect(task.modelChange).toMatchObject({ mode: "stronger_checks", by: "Local owner" });
    expect((await readTask(h.deps, taskId))!.modelChange).toEqual(task.modelChange);
    const event = h.audit.at(-1)!;
    expect(event).toMatchObject({ action: "task.model_changed", subject: { type: "task", id: taskId }, details: { mode: "stronger_checks" } });
    // One model for one job names both; clearing goes back to what Rovara picks.
    const one = await setTaskModelChange(h.deps, caller(), taskId, { mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "full-b" } });
    expect(one.modelChange).toMatchObject({ mode: "one_job", job: "code_review", model: { provider: "fakeco", modelId: "full-b" } });
    expect(h.audit.at(-1)!.details).toMatchObject({ model: "fakeco/full-b", job: "code_review" });
    const cleared = await setTaskModelChange(h.deps, caller(), taskId, { clear: true });
    expect(cleared.modelChange).toBeUndefined();
    expect(h.audit.at(-1)!.details).toEqual({ cleared: true });
  });
  it("a reader who may not stop the task, a task of another company and a closed task are refused, and nothing is written", async () => {
    const h = await seeded();
    await expect(setTaskModelChange(h.deps, { principal: { ...asOwner, roles: [], personId: "local-owner" } }, taskId, { mode: "lower_cost" })).rejects.toThrow(MODEL_CHANGE_NOT_YOURS);
    await expect(setTaskModelChange(h.deps, { principal: { ...asOwner, companyId: "org_someoneelse0000000000" } }, taskId, { mode: "lower_cost" })).rejects.toThrow();
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    await h.store.update({ key: taskKey(taskId), ops: [{ op: "set", path: ["closedAt"], value: NOW }] });
    await expect(setTaskModelChange(h.deps, caller(), taskId, { mode: "lower_cost" })).rejects.toThrow(MODEL_CHANGE_CLOSED);
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
  });
  it("a body that is not a change is refused in plain words", () => {
    for (const body of [{}, { mode: "cheaper" }, { mode: "one_job" }, { mode: "lower_cost", job: "build" }, { mode: "lower_cost", extra: 1 }, { clear: false }, "x", null]) expect(() => readModelChangeBody(body)).toThrow(MODEL_CHANGE_NOT_VALID);
    expect(readModelChangeBody({ clear: true })).toEqual({ clear: true });
  });
});

describe("the dispatcher picks from the facts the broker kept beside the validated list", () => {
  const ORG = "org_pickfacts000000000" as OrgId;
  const NAMES = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];
  async function published() {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, NAMES);
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const owner = testOwnerPrincipal({ companyId: ORG });
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    // The company has saved its record (version 2, nothing pinned): the pick applies.
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    const chosen = await choice.stepModels.choose({ stage: "code_review", pick: { tier: "risky", reasons: [{ code: "sensitive_path", path: "billing/charge.ts" }], docsOnly: false } });
    return { store, chosen, now: () => clock, tick: (ms: number) => { clock += ms; } };
  }
  it("the broker's pick is the dispatcher's pick, from the facts kept for the revision it validated", async () => {
    const w = await published();
    expect(w.chosen).toMatchObject({ ok: true, step: { pick: { job: "code_review", tier: "risky", rule: "STRONGEST_RISKY" } } });
    const stored = await storedAgentModelChoice({ store: w.store, companyId: ORG, now: w.now }).choose({ stage: "code_review", pick: { tier: "risky", reasons: [], docsOnly: false } });
    expect(stored).toMatchObject({ ok: true, step: { pick: { job: "code_review", rule: "STRONGEST_RISKY" } } });
    if (!w.chosen.ok || !stored.ok) throw new Error("not chosen");
    expect(stored.step.model).toEqual(w.chosen.step.model);
    const dispatcher = dispatcherStoredAgentModelChoice({ store: w.store, companyId: ORG, now: w.now, defaultRoute: async () => undefined, log: () => undefined });
    expect(await dispatcher.choose({ stage: "code_review", pick: { tier: "risky", reasons: [], docsOnly: false } })).toMatchObject({ ok: true, step: { model: w.chosen.step.model } });
  });
  it("a company that has not saved its record is not picked for, by the broker or the dispatcher: nothing moves until an admin saves", async () => {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, NAMES);
    const clock = Date.parse("2026-12-06T12:00:00.000Z");
    const owner = testOwnerPrincipal({ companyId: ORG });
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "claude-haiku-5-5", now: () => clock });
    const ask = { stage: "build" as const, pick: { tier: "risky" as const, reasons: [], docsOnly: false } };
    expect(await choice.stepModels.choose(ask)).toMatchObject({ ok: true, step: { model: { modelId: "claude-haiku-5-5" } } });
    const broker = await choice.stepModels.choose(ask);
    expect(broker.ok && broker.step.pick).toBeFalsy();
    const stored = await storedAgentModelChoice({ store, companyId: ORG, now: () => clock }).choose(ask);
    expect(stored).toMatchObject({ ok: true, step: { model: { modelId: "claude-haiku-5-5" } } });
    expect(stored.ok && stored.step.pick).toBeFalsy();
  });
});
