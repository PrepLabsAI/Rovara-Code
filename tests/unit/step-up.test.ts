// Rovara starts a step on the setup's model and moves THAT ONE step to the company's Strong model only on evidence: the checks still failed after a fix round, a step could not write its answer in its format, or the
// change is High risk. Never for money, never to a source the company did not choose, never for a job a person changed for the task by hand (that job only), and each move is one line on the task.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, OrgIdSchema, STAGE_IDS, STEP_UP_TRIGGERS, pickLine, stepUpFor, type ModelIdentifier, type StageId, type StepUpFacts } from "@agentx/contracts";
import { chooseStepModel, stepUpFactsFor } from "../../packages/broker/src/core/task-flow/step-model.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { MINI, SOL, TERRA, key, ref, world } from "../support/model-setup-world.js";

const facts = (extra: Partial<StepUpFacts> = {}): (() => Promise<StepUpFacts>) => async () => ({ autoSendBacks: 0, formatFailed: false, highRisk: false, ...extra });
const NONE: StepUpFacts = { autoSendBacks: 0, formatFailed: false, highRisk: false };
const lowest = { setup: { pattern: "lowest_cost", slots: { strong: ref(SOL), fast: ref(TERRA) } } };
const balanced = { setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } };

describe("the three triggers, as a rule of facts", () => {
  it("each trigger moves its own step and no other: checks that still fail move the build, an unreadable answer the plan, a High risk change the two reviews", () => {
    const all: StepUpFacts = { autoSendBacks: 2, formatFailed: true, highRisk: true };
    const moved = Object.fromEntries(STAGE_IDS.map((stage) => [stage, stepUpFor(stage, all)]));
    expect(moved).toEqual({ understand: undefined, plan: "FORMAT", plan_check: undefined, build: "FAILED_CHECKS", code_review: "HIGH_RISK", security_review: "HIGH_RISK", pull_request: undefined });
    expect([...STEP_UP_TRIGGERS]).toEqual(["FAILED_CHECKS", "FORMAT", "HIGH_RISK"]);
  });

  it("the first fix round alone is not a trigger: only the next round, after one fix did not pass, moves the build", () => {
    expect(stepUpFor("build", { ...NONE, autoSendBacks: 1 })).toBeUndefined();
    expect(stepUpFor("build", { ...NONE, autoSendBacks: 2 })).toBe("FAILED_CHECKS");
  });

  it("nothing else is a fact: with every fact false no step moves, whatever else is true of the task", () => {
    for (const stage of STAGE_IDS) expect(stepUpFor(stage, { ...NONE, ...({ budgetLow: true, rating: "weak" } as object) })).toBeUndefined();
  });
});

describe("a step moves to the Strong model, once, and says why", () => {
  it("a build whose checks still fail after one fix round runs the next round on Strong, and the pick says so", async () => {
    const w = world();
    await w.saveOk(lowest);
    expect(await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 1 }) })).toMatchObject({ model: TERRA, pick: { rule: "SETUP" } });
    const moved = await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 2 }) });
    expect(moved).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_FAILED_CHECKS", by: "step_up", setup: { pattern: "lowest_cost", slot: "strong" } } });
    expect(pickLine(moved!.pick!)).toMatch(/^Build: .+ \(switched to your Strong model after the first fix did not pass the checks\)$/u);
  });

  it("a plan that could not be written in its format is written again on Strong", async () => {
    const w = world();
    await w.saveOk(lowest);
    const moved = await w.modelOf("plan", { stepUpFacts: facts({ formatFailed: true }) });
    expect(moved).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_FORMAT" } });
    expect(pickLine(moved!.pick!)).toMatch(/\(switched to your Strong model because the step could not write its answer in the required format\)$/u);
  });

  it("a High risk change gets both reviews on Strong, and says so", async () => {
    const w = world();
    await w.saveOk(lowest);
    for (const stage of ["code_review", "security_review"] as const) {
      const moved = await w.modelOf(stage, { stepUpFacts: facts({ highRisk: true }) });
      expect(moved, stage).toMatchObject({ model: SOL });
    }
    expect(await w.modelOf("code_review", { stepUpFacts: facts({ highRisk: true }) })).toMatchObject({ pick: { rule: "STEP_UP_HIGH_RISK" } });
  });

  it("with every fact true, exactly the steps a trigger names move, one each; the others stay where the pattern put them", async () => {
    const w = world();
    await w.saveOk(lowest);
    const every = facts({ autoSendBacks: 2, formatFailed: true, highRisk: true });
    const rules: Record<string, string | undefined> = Object.fromEntries(await Promise.all(STAGE_IDS.map(async (stage: StageId) => [stage, (await w.modelOf(stage, { stepUpFacts: every }))?.pick?.rule] as const)));
    expect(rules).toEqual({ understand: "SETUP", plan: "STEP_UP_FORMAT", plan_check: "SETUP", build: "STEP_UP_FAILED_CHECKS", code_review: "SETUP", security_review: "SETUP", pull_request: "SETUP" });
  });

  it("the build moved to Strong, so the code review is not moved onto the model it checks (it stays on Fast); a High risk change alone does move it", async () => {
    const w = world();
    await w.saveOk(lowest);
    const review = await w.modelOf("code_review", { stepUpFacts: facts({ autoSendBacks: 2, highRisk: true }) });
    expect(review).toMatchObject({ model: TERRA, pick: { rule: "SETUP" }, sameModelAsChecked: false });
    expect(await w.modelOf("code_review", { stepUpFacts: facts({ highRisk: true }) })).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_HIGH_RISK" } });
  });

  it("a step already on Strong does not move (no line, no change)", async () => {
    const w = world();
    await w.saveOk(balanced);
    expect(await w.modelOf("plan", { stepUpFacts: facts({ formatFailed: true }) })).toMatchObject({ model: SOL, pick: { rule: "SETUP" } });
    expect(await w.modelOf("code_review", { stepUpFacts: facts({ highRisk: true }) })).toMatchObject({ model: SOL, pick: { rule: "SETUP" } });
  });

  it("a company can turn it off, and a person's own change for the task is never overridden", async () => {
    const w = world();
    await w.saveOk({ setup: { ...lowest.setup, stepUp: false } });
    expect(await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 5 }) })).toMatchObject({ model: TERRA, pick: { rule: "SETUP" } });
    await w.saveOk({ setup: { ...lowest.setup, stepUp: true } });
    const change = { mode: "one_job" as const, job: "build" as const, model: ref(MINI), by: "Priya", at: "2026-12-07T09:00:00.000Z" };
    expect(await w.modelOf("build", { change, stepUpFacts: facts({ autoSendBacks: 5 }) })).toMatchObject({ model: MINI, pick: { rule: "CHANGED_FOR_TASK" } });
  });

  it("a person's change for one job of a task blocks step-up for that job only: the task's other jobs still move on evidence", async () => {
    const w = world();
    await w.saveOk(lowest);
    const change = { mode: "one_job" as const, job: "build" as const, model: ref(MINI), by: "Priya", at: "2026-12-07T09:00:00.000Z" };
    expect(await w.modelOf("build", { change, stepUpFacts: facts({ autoSendBacks: 5, highRisk: true }) })).toMatchObject({ model: MINI, pick: { rule: "CHANGED_FOR_TASK" } });
    expect(await w.modelOf("code_review", { change, stepUpFacts: facts({ autoSendBacks: 5, highRisk: true }) })).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_HIGH_RISK" } });
  });

  it("Customize with two models can step a step up too; Customize without them never does", async () => {
    const w = world();
    await w.saveOk({ pins: { build: { model: ref(TERRA) } }, setup: { pattern: "customize", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    expect(await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 3 }) })).toMatchObject({ model: SOL, pick: { rule: "STEP_UP_FAILED_CHECKS" } });
    await w.saveOk({ setup: { pattern: "customize" } });
    expect(await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 3 }) })).toMatchObject({ model: TERRA, pick: { rule: "PINNED" } });
  });

  it("a company with no setup never steps up, and does not pay to read the facts", async () => {
    const w = world();
    expect(await w.modelOf("build", { stepUpFacts: async () => { throw new Error("must not be read"); } })).toMatchObject({ model: SOL });
  });
});

describe("a step never crosses to a source the company did not choose, and money moves nothing", () => {
  it("when the Strong model cannot be called now the step stays on its own model: no refusal, no other source", async () => {
    const w = world();
    await w.saveOk(lowest);
    w.state.down.add(key(SOL));
    const stayed = await w.modelOf("build", { stepUpFacts: facts({ autoSendBacks: 2 }) });
    expect(stayed).toMatchObject({ model: TERRA, pick: { rule: "SETUP" } });
  });

  it("the move is to the company's own Strong slot: a model nobody put in the setup is never a target", async () => {
    const w = world({ servable: [SOL, TERRA, MINI] });
    await w.saveOk(lowest);
    for (const stage of STAGE_IDS) {
      const found = await w.modelOf(stage, { stepUpFacts: facts({ autoSendBacks: 9, formatFailed: true, highRisk: true }) });
      expect([key(SOL), key(TERRA)], stage).toContain(key(found!.model));
    }
  });

  it("a run limit held, and a facts reader that fails, move nothing: a missing fact is never a reason to spend more", async () => {
    const w = world({ cap: true });
    await w.saveOk(lowest);
    expect(await w.modelOf("build", { stepUpFacts: facts() })).toMatchObject({ model: TERRA, pick: { rule: "SETUP" } });
    expect(await w.modelOf("build", { stepUpFacts: async () => { throw new Error("unreadable"); } })).toMatchObject({ model: TERRA, pick: { rule: "SETUP" } });
  });
});

describe("the facts the broker reads of a task, and the choice it records", () => {
  const COMPANY = OrgIdSchema.parse(IMPLICIT_COMPANY_ID);
  const WORKSPACE = "11111111-1111-4111-8111-111111111111";
  const TASK = "22222222-2222-4222-8222-222222222222";
  const decision = (n: number) => ({ requestId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, workflowRevision: n + 1, decision: "REQUEST_CHANGES", actorId: "agentx", actorRole: "AGENTX", reason: "checks failed", source: "AUTO_FIX", at: "2026-12-07T10:00:00.000Z" });
  let counter = 0;
  const operation = (extra: Partial<OperationRecord> = {}): OperationRecord => {
    counter += 1;
    return { pk: workspaceKey(COMPANY, WORKSPACE).pk, sk: `OPERATION#${String(counter)}`, entityType: "OPERATION", companyId: COMPANY, eventSequence: 0, id: `00000000-0000-4000-8000-${String(counter + 100).padStart(12, "0")}`, workspaceId: WORKSPACE, status: "ACCEPTED", createdAt: "2026-12-07T10:00:00.000Z", dispatch: { kind: "task", payload: {} }, workflowMode: "IMPLEMENT", ...extra } as unknown as OperationRecord;
  };
  async function taskWorld(task: Record<string, unknown>) {
    const w = world();
    await w.saveOk(lowest);
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...workspaceKey(COMPANY, WORKSPACE), id: WORKSPACE, companyId: COMPANY } });
    await store.put({ item: { pk: workspaceKey(COMPANY, WORKSPACE).pk, sk: "DEVELOPER_TASK", taskId: TASK } });
    await store.put({ item: { ...taskKey(TASK), taskId: TASK, companyId: COMPANY, ...task } });
    const calls: unknown[] = [];
    const stepModels = { choose: async (input: Parameters<typeof w.selection.choose>[0]) => { calls.push(input); return w.selection.choose(input); } };
    return { deps: { store, companyId: COMPANY, stepModels }, calls };
  }

  it("the automatic send backs since the plan was approved are counted from the task's decisions, the round now starting included", async () => {
    const one = await taskWorld({ workflow: { decisions: [decision(1)] } });
    expect(await chooseStepModel(one.deps, operation())).toMatchObject({ ok: true, choice: { stage: "build", model: TERRA, pick: { rule: "SETUP" } } });
    const two = await taskWorld({ workflow: { decisions: [decision(1), decision(2)] } });
    const outcome = await chooseStepModel(two.deps, operation());
    expect(outcome).toMatchObject({ ok: true, choice: { stage: "build", model: SOL, pick: { rule: "STEP_UP_FAILED_CHECKS" } }, selection: { modelId: "acme-sol" } });
    // The move is recorded on the operation, so a repeat delivery keeps it.
    const held = outcome!.ok ? outcome!.choice : undefined;
    expect(await chooseStepModel(two.deps, operation(held === undefined ? {} : { modelChoice: held }))).toMatchObject({ ok: true, fresh: false, choice: { model: SOL } });
  });

  it("a plan the planner could not write in its format is read from the task", async () => {
    const task = await taskWorld({ planUnreadable: { workflowRevision: 3, errors: ["checks: x"], category: "checks-shape" } });
    expect(await chooseStepModel(task.deps, operation({ workflowMode: "PLAN" }))).toMatchObject({ ok: true, choice: { stage: "plan", model: SOL, pick: { rule: "STEP_UP_FORMAT" } } });
    const clean = await taskWorld({});
    expect(await chooseStepModel(clean.deps, operation({ workflowMode: "PLAN" }))).toMatchObject({ ok: true, choice: { model: TERRA, pick: { rule: "SETUP" } } });
  });

  it("a task with a tiny limit and no evidence moves nothing: the limit is not a fact the rule reads", async () => {
    const task = await taskWorld({ taskLimitMicros: 1, workflow: { decisions: [] } });
    for (const mode of ["IMPLEMENT", "PLAN", "REVIEW"] as const) expect(await chooseStepModel(task.deps, operation({ workflowMode: mode })), mode).toMatchObject({ ok: true, choice: { model: TERRA, pick: { rule: "SETUP" } } });
  });

  it("a change that cannot be read in full is not High risk (no diff reader here: unknown never spends more)", async () => {
    const task = await taskWorld({});
    const read = await stepUpFactsFor(task.deps, operation({ workflowMode: "REVIEW" }), "code_review", undefined)();
    expect(read).toEqual({ autoSendBacks: 0, formatFailed: false, highRisk: false });
  });

  it("an install with no setup chooses as it always did (the facts reader is offered and never used)", async () => {
    const w = world();
    const store = new MemoryDocumentStore();
    await store.put({ item: { ...workspaceKey(COMPANY, WORKSPACE), id: WORKSPACE, companyId: COMPANY } });
    const outcome = await chooseStepModel({ store, companyId: COMPANY, stepModels: w.selection }, operation());
    expect(outcome).toMatchObject({ ok: true, choice: { stage: "build", model: SOL } });
    expect((outcome as { choice: { pick?: unknown } }).choice.pick).toBeUndefined();
  });
});

describe("types", () => {
  it("a model identifier in a record is the company's own", () => {
    const model: ModelIdentifier = SOL;
    expect(model.provider).toBe("acme");
  });
});
