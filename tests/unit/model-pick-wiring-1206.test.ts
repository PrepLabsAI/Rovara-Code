// The wiring of the pick record (model system slice 4, the kept part): what a step is told about the task's own change, what a task shows of its picks, a person's change for one task (who may, what is written, what is
// audited), and the dispatcher's choice with that change.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { WorkflowSnapshotSchema, createWorkflowSnapshot, latestPicks, modelPickLines, pickLine, type ModelPick, type Principal } from "@agentx/contracts";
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
import { usePersonNames } from "../../packages/broker/src/core/model-selection/person-names.js";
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

const PICK: ModelPick = { job: "code_review", model: { provider: "fakeco", modelId: "full-b" }, source: "rovara", rule: "PINNED", by: "pin", who: { by: "Priya", at: "2026-12-03T09:00:00.000Z" }, ruleVersion: 1 };
const CHANGE = { mode: "one_job", job: "build", model: { provider: "fakeco", modelId: "full-c" }, by: "Priya", at: NOW };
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

describe("what a step is told about its task, and what it records", () => {
  it("a task with no change of a person's is told none; the choice's pick is kept on the operation's record", async () => {
    const h = await seeded();
    const choose = vi.fn(async () => okStep());
    const outcome = await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "REVIEW" }));
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ stage: "code_review", reference: undefined }));
    expect(outcome).toMatchObject({ ok: true, fresh: true, choice: { pick: PICK } });
  });
  it("reads a person's change for the task from the task, and passes it with the step (the tier of the change and an earlier pick are not told: nothing picks by them)", async () => {
    const h = await seeded({ modelChange: CHANGE });
    await putOperation(h, operation({ workflowMode: "IMPLEMENT", modelChoice: { stage: "build", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "BUILTIN_DEFAULT", pick: PICK } as never }));
    const choose = vi.fn(async () => okStep());
    await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "IMPLEMENT" }));
    expect(choose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "build", reference: undefined, change: CHANGE }));
    await chooseStepModel({ store: h.store, companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "REVIEW" }));
    expect(choose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "code_review", reference: PICK.model, change: CHANGE }));
  });
  it("a task that cannot be read has no change: the step is chosen as for any task", async () => {
    const choose = vi.fn(async () => okStep());
    await chooseStepModel({ store: new MemoryDocumentStore(), companyId: COMPANY, stepModels: { choose } }, operation({ workflowMode: "IMPLEMENT" }));
    expect(choose).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "build", reference: undefined }));
  });
});

describe("what a task shows of its picks", () => {
  it("the newest pick of each job in the page's order, with the words every surface shows; a record this build cannot read is no pick", async () => {
    const h = await seeded({ modelChange: CHANGE });
    const older = { ...PICK, model: { provider: "fakeco", modelId: "old" } };
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: older.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: older } as never }));
    await putOperation(h, operation({ workflowMode: "REVIEW", modelChoice: { stage: "code_review", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: PICK } as never }));
    await putOperation(h, operation({ workflowMode: "IMPLEMENT", modelChoice: { stage: "build", model: PICK.model, route: { alias: "a", api: "anthropic-messages", catalog: "m" }, reason: "x", pick: { rule: "FROM_THE_FUTURE" } } as never }));
    const task = (await readTask(h.deps, taskId))!;
    const picks = await picksOfTask(h.deps, task);
    expect(picks).toEqual([PICK]);
    const members = await modelMembersOf(h.deps, task);
    expect(members).toEqual({ modelPicks: [PICK], modelLines: [pickLine(PICK)], modelChange: task.modelChange });
    expect(pickLine(PICK)).toMatch(/^Code review: .+ \(pinned by Priya on 2026-12-03\)$/u);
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
      usePersonNames(COMPANY, async (id) => (id === "person-priya" ? "Priya Rao" : undefined));
      const lines = modelPickLines(await picksOfTask(h.deps, task));
      expect(lines.join("\n")).toContain("pinned by Priya Rao on 2026-12-03");
      expect(lines.join("\n")).toContain("changed for this task by Sam");
      expect(lines.join("\n")).not.toContain("person-priya");
      usePersonNames(COMPANY, async () => undefined);
      expect(modelPickLines(await picksOfTask(h.deps, task)).join("\n")).toContain("pinned by a company owner on 2026-12-03");
    } finally { usePersonNames(COMPANY, undefined); }
  });
});

describe("a person's change to the models for one task", () => {
  const asOwner: Principal = testOwnerPrincipal({ companyId: COMPANY });
  const caller = (extra: Record<string, unknown> = {}) => ({ principal: asOwner, companyRole: "admin", ...extra }) as never;

  it("a company admin sets it: it is kept on the task beside the workflow, with who and when, and audited; clearing goes back to the company's own settings", async () => {
    const h = await seeded();
    const model = { provider: "fakeco", modelId: "full-b" };
    const task = await setTaskModelChange(h.deps, caller(), taskId, { mode: "one_job", job: "code_review", model });
    expect(task.modelChange).toMatchObject({ mode: "one_job", job: "code_review", model, by: "Local owner" });
    expect((await readTask(h.deps, taskId))!.modelChange).toEqual(task.modelChange);
    expect(h.audit.at(-1)).toMatchObject({ action: "task.model_changed", subject: { type: "task", id: taskId }, details: { mode: "one_job", job: "code_review", model: "fakeco/full-b", from: "company settings" } });
    // A second change says what it replaced (from and to), and a clear says what it cleared.
    await setTaskModelChange(h.deps, caller(), taskId, { mode: "one_job", job: "build", model: { provider: "fakeco", modelId: "full-a" } });
    expect(h.audit.at(-1)!.details).toEqual({ mode: "one_job", job: "build", model: "fakeco/full-a", from: "code_review: fakeco/full-b" });
    const cleared = await setTaskModelChange(h.deps, caller(), taskId, { clear: true });
    expect(cleared.modelChange).toBeUndefined();
    expect(h.audit.at(-1)!.details).toEqual({ cleared: true, from: "build: fakeco/full-a" });
  });
  it("a reader who may not stop the task, a task of another company and a closed task are refused, and nothing is written", async () => {
    const h = await seeded();
    const body = { mode: "one_job", job: "build", model: { provider: "fakeco", modelId: "full-b" } };
    await expect(setTaskModelChange(h.deps, { principal: { ...asOwner, roles: [], personId: "local-owner" } }, taskId, body)).rejects.toThrow(MODEL_CHANGE_NOT_YOURS);
    expect(MODEL_CHANGE_NOT_YOURS).toBe("Only the task's owner or an admin can change the models for this task.");
    await expect(setTaskModelChange(h.deps, { principal: { ...asOwner, companyId: "org_someoneelse0000000000" } }, taskId, body)).rejects.toThrow();
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    const auditedBefore = h.audit.length;
    await h.store.update({ key: taskKey(taskId), ops: [{ op: "set", path: ["closedAt"], value: NOW }] });
    await expect(setTaskModelChange(h.deps, caller(), taskId, body)).rejects.toThrow(MODEL_CHANGE_CLOSED);
    expect((await readTask(h.deps, taskId))!.modelChange).toBeUndefined();
    expect(h.audit.length).toBe(auditedBefore);
  });
  it("a body that is not a change is refused in plain words; the changes of the rating rule are not offered", () => {
    for (const body of [{}, { mode: "cheaper" }, { mode: "one_job" }, { mode: "stronger_checks" }, { mode: "lower_cost" }, { mode: "lower_cost", job: "build" }, { mode: "one_job", job: "build", model: { provider: "fakeco", modelId: "x" }, extra: 1 }, { clear: false }, "x", null]) expect(() => readModelChangeBody(body)).toThrow(MODEL_CHANGE_NOT_VALID);
    expect(readModelChangeBody({ clear: true })).toEqual({ clear: true });
    expect(MODEL_CHANGE_NOT_VALID).toBe("That is not a change the model setting offers for a task. Choose a model for one job.");
  });
});

describe("the dispatcher's choice honours the task's change, and records a pin", () => {
  const ORG = "org_pickkeep0000000000" as OrgId;
  const NAMES = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];
  async function published() {
    const store = new MemoryDocumentStore();
    const reader = createFakeOfferedModels();
    reader.set(ORG, NAMES);
    const clock = Date.parse("2026-12-07T12:00:00.000Z");
    const owner = testOwnerPrincipal({ companyId: ORG });
    const choice = createAgentModelChoice({ store, companyId: ORG, audit: { stage: () => [], async record() {} }, approvers: createLocalOwnerApprovers({ owner, now: () => new Date(clock) }), reader, defaultModel: async () => "claude-sonnet-5-5", now: () => clock });
    // The company has pinned its build to Haiku (a saved record, version 2).
    await store.transact(policyWrite({ orgId: ORG, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: { build: { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, source: "rovara", by: "person-priya", at: "2026-12-06T00:00:00.000Z" } }, by: "person-priya", at: "2026-12-06T00:00:00.000Z" }));
    await choice.stepModels.choose({ stage: "build" });
    return { store, choice, now: () => clock };
  }
  const change = { mode: "one_job" as const, job: "build" as const, model: { provider: "anthropic", modelId: "claude-opus-5-5" }, by: "Sam", at: "2026-12-07T11:00:00.000Z" };
  it("the broker and the dispatcher run the pin without a change and the person's model with one, and both record who decided", async () => {
    const w = await published();
    const dispatcher = storedAgentModelChoice({ store: w.store, companyId: ORG, now: w.now });
    for (const choose of [w.choice.stepModels.choose, dispatcher.choose]) {
      expect(await choose({ stage: "build" })).toMatchObject({ ok: true, step: { model: { modelId: "claude-haiku-5-5" }, pick: { rule: "PINNED", by: "pin" } } });
      expect(await choose({ stage: "build", change })).toMatchObject({ ok: true, step: { model: { modelId: "claude-opus-5-5" }, pick: { rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: "Sam" } } } });
      // A model the company's list does not offer is not run, and the step has no model: the reason is said, never a quiet swap.
      expect(await choose({ stage: "build", change: { ...change, model: { provider: "fakeco", modelId: "not-offered-1" } } })).toMatchObject({ ok: false });
    }
  });
  it("a step nobody pinned has no record, and the dispatcher's list for the company is exactly what the broker validated", async () => {
    const w = await published();
    const unset = await storedAgentModelChoice({ store: w.store, companyId: ORG, now: w.now }).choose({ stage: "plan" });
    expect(unset).toMatchObject({ ok: true, step: { model: { modelId: "claude-sonnet-5-5" } } });
    expect(unset.ok && unset.step.pick).toBeUndefined();
    const dispatcher = dispatcherStoredAgentModelChoice({ store: w.store, companyId: ORG, now: w.now, defaultRoute: async () => undefined, log: () => undefined });
    expect(await dispatcher.choose({ stage: "build", change })).toMatchObject({ ok: true, step: { model: { modelId: "claude-opus-5-5" } } });
  });
});
