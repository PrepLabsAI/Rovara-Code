// Design review's SECOND decision point (owner 2026-12-11). The first is at Understand, from the request. The second is when the plan's requirements exist:
//   - a FULL task whose requirements are too many gets the review by itself as they are approved, before any design is written: no re-plan;
//   - a QUICK plan that looks bigger than Quick, or is high risk, offers "Design first": the person's choice, which re-plans (the offer says so), and starts the review;
//   - neither happens where the project is Off or the company forbids design review.
import { readFileSync } from "node:fs";
import { OrgIdSchema, DESIGN_FIRST_CHOSEN_WORDS } from "@agentx/contracts";
import { readTaskLog } from "../../packages/broker/src/core/task-log/store.js";
import { describe, expect, it } from "vitest";
import { TASK_VIEW_SECONDARY_MAX } from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts } from "../../packages/broker/src/core/task-view/index.js";
import { projectPlaybookKey, type ActionResult, type IntentAssessment, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { runDueDispatches } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { BIG_REQUIREMENTS_MIN } from "../../packages/broker/src/core/design-review/second-look.js";
import { TASK_ACTION_ENTRIES, actionsFor, describeAction, performRegistryAction, type ActionCaller, type ActionEnv, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { LOCAL_SESSION_METHOD } from "../../packages/broker/src/ports/policy-defaults.js";
import { BASE, SESSION, finish, makeGate, nextJob, plannedRequirements, plannedStructured, taskOf, world, type World } from "../support/design-review-flow-world.js";
import { COMPANY, newRequestId } from "../support/task-flow-harness.js";
import { planDocument } from "../support/plan-documents.js";

const ready = (patch: Partial<Extract<IntentAssessment, { kind: "ready" }>> = {}): IntentAssessment => ({ kind: "ready", path: "QUICK", restatement: "Retry timed-out payments once.", assumptions: [], design: { needed: false, reasons: [], note: "A change in one module" }, ...patch });
const workflowOf = async (w: World): Promise<WorkflowSnapshot> => (await taskOf(w)).workflow;
const claims = (count: number): PlanDocument["claims"] => Array.from({ length: count }, (_, index) => ({ id: String(index + 1), text: `Requirement ${String(index + 1)} holds.` }));

async function understood(w: World, assessment: IntentAssessment): Promise<void> {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment });
}

/** The waiting document decided through the real gate, as a person's approval (the second decision point rides this decision). */
async function approveWaiting(w: World): Promise<void> {
  const waiting = await workflowOf(w);
  const result = await makeGate(w).decide({
    companyId: COMPANY, kind: "workflow-document", subjectId: w.taskId, requestId: newRequestId(), outcome: "approve", seen: { revision: waiting.revision, artifactDigest: waiting.artifacts.at(-1)!.sha256 },
    credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], details: { via: "PAGE" },
  });
  expect(result).toMatchObject({ status: "decided" });
  await runDueDispatches(w.h.deps);
}

/** A Full task (Understand chose the Full path; nothing made it big) whose requirements, `count` numbered lines, wait for approval. */
async function fullTaskWithRequirements(options: Parameters<typeof world>[0], count: number): Promise<World> {
  const w = await world(options);
  await understood(w, ready({ path: "FULL" }));
  expect(await workflowOf(w)).toMatchObject({ path: "FULL", stage: "PLAN", reviewPhase: "REQUIREMENTS" });
  expect((await workflowOf(w)).designReview).toBeUndefined();
  const requirements = await nextJob(w);
  await finish(w, requirements.operation, plannedRequirements(w, requirements.operation, planDocument({ claims: claims(count), decisions: [] }), 1));
  expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "REQUIREMENTS" });
  return w;
}

describe("a Full task: too many requirements turn the review on as they are approved, with no re-plan", () => {
  it("a big set of requirements gets the review, and the design is the next step (the requirements are not written again)", async () => {
    const w = await fullTaskWithRequirements({ noSetting: true }, BIG_REQUIREMENTS_MIN);
    const before = await workflowOf(w);
    await approveWaiting(w);
    const after = await workflowOf(w);
    expect(after).toMatchObject({ path: "FULL", stage: "PLAN", reviewPhase: "DESIGN", designReview: { status: "estimating", decidedBy: "auto" } });
    // The requirements stay the approved document; nothing was thrown away, and the next job is the design.
    expect(after.artifacts.filter((artifact) => artifact.type === "requirements")).toHaveLength(1);
    expect(after.artifacts.map((artifact) => artifact.sha256)).toEqual(before.artifacts.map((artifact) => artifact.sha256));
    expect((await nextJob(w)).invocation.payload).toMatchObject({ workflowMode: "PLAN" });
    expect((await workflowOf(w)).reviewPhase).toBe("DESIGN");
  });

  it("a small set of requirements gets none, and goes to the design as it always did", async () => {
    const w = await fullTaskWithRequirements({ noSetting: true }, BIG_REQUIREMENTS_MIN - 1);
    await approveWaiting(w);
    expect(await workflowOf(w)).toMatchObject({ reviewPhase: "DESIGN", stage: "PLAN" });
    expect((await workflowOf(w)).designReview).toBeUndefined();
  });

  it("nested lines count: a few requirements with many numbered lines under them are big", async () => {
    const w = await world({ noSetting: true });
    await understood(w, ready({ path: "FULL" }));
    const requirements = await nextJob(w);
    const nested = [{ id: "1", text: "Payments are retried.", children: Array.from({ length: BIG_REQUIREMENTS_MIN }, (_, index) => ({ id: `1.${String(index + 1)}`, text: `Case ${String(index + 1)}.` })) }];
    await finish(w, requirements.operation, plannedRequirements(w, requirements.operation, planDocument({ claims: nested, decisions: [] }), 1));
    await approveWaiting(w);
    expect(await workflowOf(w)).toMatchObject({ designReview: { decidedBy: "auto" } });
  });

  it("a project set to Off gets none, however many requirements", async () => {
    const w = await fullTaskWithRequirements({ mode: "never" }, BIG_REQUIREMENTS_MIN + 5);
    await approveWaiting(w);
    expect((await workflowOf(w)).designReview).toBeUndefined();
    expect(await workflowOf(w)).toMatchObject({ reviewPhase: "DESIGN", stage: "PLAN" });
  });

  it("a company that forbids design review gets none, and so does an install where the stage is not switched on", async () => {
    const forbidden = await fullTaskWithRequirements({ noSetting: true }, BIG_REQUIREMENTS_MIN + 5);
    await forbidden.h.store.put({ item: { pk: `ORG#${COMPANY}`, sk: "DESIGNREVIEW#LOCK", revision: 1, lock: {}, policy: { allowed: false } } });
    await approveWaiting(forbidden);
    expect((await workflowOf(forbidden)).designReview).toBeUndefined();
    const off = await fullTaskWithRequirements({ noSetting: true, flag: false }, BIG_REQUIREMENTS_MIN + 5);
    await approveWaiting(off);
    expect((await workflowOf(off)).designReview).toBeUndefined();
  });

  it("a project whose stored setting cannot be read gets none (the review is never switched on from a setting nobody could read)", async () => {
    const w = await fullTaskWithRequirements({ noSetting: true }, BIG_REQUIREMENTS_MIN + 5);
    await w.h.store.put({ item: { ...projectPlaybookKey(COMPANY, "payments"), entityType: "PROJECT_PLAYBOOK", orgId: COMPANY, revision: 1, defaultProcess: { kind: "builtin" }, designReview: { mode: "sometimes" } } });
    await approveWaiting(w);
    expect((await workflowOf(w)).designReview).toBeUndefined();
  });

  it("a project that chose Always already has the review from Understand and is not touched here", async () => {
    const w = await world({ mode: "always" });
    await understood(w, ready({ path: "FULL" }));
    expect(await workflowOf(w)).toMatchObject({ designReview: { decidedBy: "always" } });
  });
});

// ---- the Quick plan's "Design first" button

const caller = (w: World): ActionCaller => ({ principal: w.h.owner.principal });
const host = (risk: "low" | "medium" | "high" = "low"): PlanHost => ({ facts: async () => ({ risk, riskReasons: [], reasonRequired: false }), decide: async () => ({ status: "decided" as const }) });
const envOf = (w: World, plan: PlanHost = host()): ActionEnv => ({ deps: w.h.deps, options: {}, plan });
const offeredIds = async (w: World, env = envOf(w)): Promise<string[]> => (await actionsFor(env, caller(w), await taskOf(w))).map((offer) => offer.id);

/** A Quick task whose plan waits for the person. `files` are the places the plan works in (a migration makes it bigger than Quick). */
async function quickPlanWaiting(options: Parameters<typeof world>[0], files: string[]): Promise<World> {
  const w = await world(options);
  await understood(w, ready());
  const planning = await nextJob(w);
  expect(planning.invocation.payload).toMatchObject({ workflowMode: "PLAN" });
  const evidence = files.map((path) => ({ kind: "code" as const, path, startLine: 1, endLine: 4 }));
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "Add refunds.", ...(evidence.length === 0 ? {} : { evidence }) }], decisions: [] }), 1));
  const critique = await nextJob(w);
  await finish(w, critique.operation, undefined, "FAILED", "The check could not run.");
  expect(await workflowOf(w)).toMatchObject({ path: "QUICK", stage: "PLAN_REVIEW", state: "WAITING" });
  return w;
}

describe("a Quick plan that looks bigger than Quick, or is high risk, offers Design first", () => {
  it("a plan with a migration offers it, saying it re-plans and what it costs; a small plan does not", async () => {
    const big = await quickPlanWaiting({ noSetting: true }, ["db/migrations/0042_refunds.sql"]);
    expect(await offeredIds(big)).toContain("design.first");
    const binding = (await actionsFor(envOf(big), caller(big), await taskOf(big))).find((offer) => offer.id === "design.first")!.binding;
    const described = await describeAction(envOf(big), caller(big), { actionId: "design.first", taskId: big.taskId, binding });
    expect(described).toMatchObject({ status: "ok", label: "Design first", confirm: { button: "Design first", danger: false } });
    const lines = described.status === "ok" ? described.confirm!.lines.join("\n") : "";
    expect(lines).toMatch(/starts again/u);
    expect(lines).toMatch(/costs a second round of planning/u);
    expect(lines).toMatch(/database/iu);
    const small = await quickPlanWaiting({ noSetting: true }, ["src/retry.ts"]);
    expect(await offeredIds(small)).not.toContain("design.first");
  });

  it("a small plan the plan card rates high risk offers it too", async () => {
    const small = await quickPlanWaiting({ noSetting: true }, ["src/retry.ts"]);
    expect(await offeredIds(small, envOf(small, host("high")))).toContain("design.first");
    expect(await offeredIds(small, envOf(small, host("medium")))).not.toContain("design.first");
  });

  it("pressing it re-plans with design review on, as the person's choice, and the Quick plan stays as history", async () => {
    const w = await quickPlanWaiting({ noSetting: true }, ["db/migrations/0042_refunds.sql"]);
    const task = await taskOf(w);
    const binding = (await actionsFor(envOf(w), caller(w), task)).find((offer) => offer.id === "design.first")!.binding;
    const described = await describeAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding });
    expect(described.status).toBe("ok");
    // No yes to the confirm: nothing is done.
    const unconfirmed = await performRegistryAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding, requestKey: "df-0", via: "web" });
    expect(unconfirmed).toMatchObject({ status: "refused" });
    expect((await workflowOf(w)).designReview).toBeUndefined();
    const pressed = await performRegistryAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding, confirmDigest: described.status === "ok" ? described.confirmDigest : undefined, requestKey: "df-1", via: "web" });
    expect(pressed).toMatchObject({ status: "started" });
    const after = await workflowOf(w);
    expect(after).toMatchObject({ path: "FULL", stage: "PLAN", reviewPhase: "REQUIREMENTS", designReview: { decidedBy: "person", status: "estimating", startedBy: { actorId: w.h.owner.principal.personId } } });
    expect(after.artifacts.filter((artifact) => artifact.type === "plan")).toHaveLength(1);
    // The planner writes the requirements next (the plan is written again, after the design).
    expect((await nextJob(w)).invocation.payload).toMatchObject({ workflowMode: "PLAN" });
    // The same press again is the same request: nothing more happens.
    const revision = (await workflowOf(w)).revision;
    const again = await performRegistryAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding, confirmDigest: described.status === "ok" ? described.confirmDigest : undefined, requestKey: "df-1", via: "web" });
    expect(["replayed", "refused"]).toContain(again.status);
    expect((await workflowOf(w)).revision).toBe(revision);
  });

  it("the choice is on the record with the move: a task-log line and an audit event naming who, the task and the reasons; a refused press leaves neither", async () => {
    const w = await quickPlanWaiting({ noSetting: true, audit: "recording" }, ["db/migrations/0042_refunds.sql"]);
    const binding = (await actionsFor(envOf(w), caller(w), await taskOf(w))).find((offer) => offer.id === "design.first")!.binding;
    const described = await describeAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding });
    const log = async () => (await readTaskLog(w.h.store, OrgIdSchema.parse(w.company), w.taskId)).filter((entry) => entry.kind === "design_first");
    const audit = () => w.h.audit.filter((event) => event.action === "design.first_chosen");
    // No yes to the confirm: refused, nothing written.
    expect((await performRegistryAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding, requestKey: "df-a0", via: "web" })).status).toBe("refused");
    expect(await log()).toEqual([]);
    expect(audit()).toEqual([]);
    const result = await performRegistryAction(envOf(w), caller(w), { actionId: "design.first", taskId: w.taskId, binding, confirmDigest: described.status === "ok" ? described.confirmDigest : undefined, requestKey: "df-a1", via: "web" });
    expect(result.status).toBe("started");
    const entries = await log();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "design_first", surface: "web" });
    expect(DESIGN_FIRST_CHOSEN_WORDS).toBe("Chose to write a design first");
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ actor: { type: "person", id: w.h.owner.principal.personId }, subject: { type: "task", id: w.taskId }, details: { project: "payments" } });
    expect((audit()[0]!.details as { reasons: string[] }).reasons).toContain("data_change");
    // The move and its record are one write: the workflow is on the Full path with the review on.
    expect(await workflowOf(w)).toMatchObject({ path: "FULL", designReview: { decidedBy: "person" } });
  });

  it("is not offered, and not taken, where the project is Off or the company forbids design review", async () => {
    const off = await quickPlanWaiting({ mode: "never" }, ["db/migrations/0042_refunds.sql"]);
    expect(await offeredIds(off)).not.toContain("design.first");
    const forbidden = await quickPlanWaiting({ noSetting: true }, ["db/migrations/0042_refunds.sql"]);
    const binding = (await actionsFor(envOf(forbidden), caller(forbidden), await taskOf(forbidden))).find((offer) => offer.id === "design.first")!.binding;
    await forbidden.h.store.put({ item: { pk: `ORG#${COMPANY}`, sk: "DESIGNREVIEW#LOCK", revision: 1, lock: {}, policy: { allowed: false } } });
    expect(await offeredIds(forbidden)).not.toContain("design.first");
    // A press that arrives after the company forbade it is refused and writes nothing.
    const late: ActionResult = await performRegistryAction(envOf(forbidden), caller(forbidden), { actionId: "design.first", taskId: forbidden.taskId, binding, requestKey: "df-late", via: "web" });
    expect(late.status).toBe("refused");
    expect((await workflowOf(forbidden)).designReview).toBeUndefined();
  });

  it("is not offered on a Full task, and is in the registry once", async () => {
    expect(TASK_ACTION_ENTRIES.filter((entry) => entry.id === "design.first")).toHaveLength(1);
    const w = await fullTaskWithRequirements({ noSetting: true }, 3);
    expect(await offeredIds(w)).not.toContain("design.first");
  });
});

describe("Reject never drops off the plan card", () => {
  const view = (offers: string[], critique?: unknown) => {
    const workflow = { path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", stage: "PLAN_REVIEW", state: "WAITING", ...(critique === undefined ? {} : { critique }) };
    const facts = { workflow, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false } as unknown as StandingFacts;
    return projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: offers.map((id) => ({ id, label: id, allowed: true })) as never[], readerIsOwner: true, project: "orders" });
  };
  const blocking = { status: "done", revisions: 0, critiques: [{ verdict: "revise", points: [{ id: "p0", severity: "blocking", text: "The migration drops the table." }], model: { provider: "p", modelId: "m", company: "other" } }] };

  it("four secondary moves fit, so Design first sits beside Ask for changes and Reject, and the Close every open task carries joins them", () => {
    expect(TASK_VIEW_SECONDARY_MAX).toBe(4);
    const open = view(["plan.approve", "plan.request-changes", "design.first", "plan.reject"]);
    expect(open.action?.id).toBe("plan.approve");
    expect(open.secondary?.map((entry) => entry.id)).toEqual(["plan.request-changes", "design.first", "plan.reject"]);
  });

  it("while problems lock Approve, Design first, Approve anyway and Reject are all there", () => {
    const locked = view(["plan.request-changes", "design.first", "plan.approve-anyway", "plan.reject"], blocking);
    expect(locked.action?.id).toBe("plan.request-changes");
    expect(locked.secondary?.map((entry) => entry.id)).toEqual(["design.first", "plan.approve-anyway", "plan.reject"]);
  });
});

describe("the wiring (a guard on the source, beside the behaviour above)", () => {
  it("the decision service hands every decision to the second decision point, and the design review seam answers what a review would run with", () => {
    expect(readFileSync(new URL("../../packages/broker/src/services/decisions.ts", import.meta.url), "utf8")).toContain("afterDecision: ({ task, before, after }) => designAtRequirements(flow,");
    expect(readFileSync(new URL("../../packages/broker/src/core/design-review/steps.ts", import.meta.url), "utf8")).toContain("async startFor(deps, task)");
  });
});
