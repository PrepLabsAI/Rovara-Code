// Planning that hits its allowance asks to allow more (owner decision 2026-12-03, "Ask to allow more"): the task pauses on the decision "Planning needs more than expected", whose approval adds one planning allowance and goes on and whose
// close ends the task; each plan sent back, and each re-plan the plan check asks for, adds one allowance by itself; the task's maximum and the emergency stop still hold; a plan above $25 is approved only by a company owner or admin.
import { describe, expect, it } from "vitest";
import { PLAN_CRITIQUE_ARTIFACT_NAME } from "../../packages/broker/src/core/plan/check.js";
import { MAX_RUN_LIMIT_USD, PLAN_CRITIQUE_INFO_STRING, stopWords, type Principal } from "@agentx/contracts";
import { WORKFLOW_DOCUMENT_KIND } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { createDecisionService } from "../../packages/broker/src/services/decisions.js";
import { checkPlanConfirmed } from "../../packages/broker/src/services/decisions.js";
import { allowMorePlanning } from "../../packages/broker/src/core/task-flow/planning-more.js";
import { PLANNING_REFUSED_WORDS, inPlanningPhase, planningAddOps, planningMoreMicros, waitsForPlanningMore } from "../../packages/broker/src/core/task-flow/planning-allowance.js";
import { requireRoomUnderCap } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { LOCAL_SESSION_METHOD, createLocalOwnerApprovers, createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { SESSION, approve, design, finish, nextJob, planned, plannedStructured, sha, taskOf, world, BASE, REQUIREMENTS, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

const PERSON = { personId: "person-1" };
const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/file${String(i)}.ts`);

/** A Full task (a quote at Start gives it its planning allowance) whose requirements step is running. */
async function toRequirements(w: World) {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
  return nextJob(w);
}
/** The same task, whose planning step ran up to the task's limit. */
async function stoppedAtLimit(w: World) {
  const requirements = await toRequirements(w);
  await finish(w, requirements.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task" });
  return taskOf(w);
}
/** The plan check's answer, as the worker leaves it: the text under its digest, named as the check's artifact on the workspace. */
async function checkAnswered(w: World, operation: { id: string }, answer: string | undefined) {
  if (answer !== undefined) {
    const objectKey = `critique/${operation.id}.md`;
    w.blobs.set(objectKey, answer);
    await w.h.store.put({ item: { pk: workspaceKey(w.company, w.workspaceId).pk, sk: `ARTIFACT#${operation.id}#critique`, name: PLAN_CRITIQUE_ARTIFACT_NAME, objectKey, sha256: sha(answer) } });
  }
  await finish(w, operation as never);
}
/** A Full task whose plan was written and checked, and waits for a person. */
async function toPlanReview(w: World) {
  const requirements = await toRequirements(w);
  await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
  await approve(w);
  const designing = await nextJob(w);
  await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
  await approve(w);
  const planning = await nextJob(w);
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ filesChanged: files(3), claims: [{ id: "1", text: "x" }] }), 1));
  const check = await nextJob(w);
  await checkAnswered(w, check.operation, undefined);
  return taskOf(w);
}
const owner = (w: World) => testOwnerPrincipal({ companyId: w.company });

describe("planning that hits its allowance pauses on a card instead of failing", () => {
  it("blocks the step with the planning stop's words, which name the card and never Spending limits", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    expect(task.planningAllowanceMicros).toBeGreaterThanOrEqual(1_000_000);
    expect(task.workflow.state).toBe("BLOCKED");
    expect(task.workflow.blockReason).toBe(stopWords({ limit: "planning" }));
    expect(stopWords({ limit: "planning" })).toMatch(/Planning needs more than expected/u);
    expect(stopWords({ limit: "planning" })).not.toMatch(/Spending limits/u);
    expect(waitsForPlanningMore(task)).toBe(true);
    // The card offers exactly one more allowance.
    expect(await planningMoreMicros(w.h.deps, task)).toBe(task.planningAllowanceMicros);
  });

  it("Allow more raises the limit by one allowance and runs the step again; pressing it twice for the same stop raises it once", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    const limit = task.taskLimitMicros!;
    await allowMorePlanning(w.h.deps, w.taskId, PERSON);
    const after = await taskOf(w);
    expect(after.taskLimitMicros).toBe(limit + task.planningAllowanceMicros!);
    expect(after.workflow.state).not.toBe("BLOCKED");
    expect(waitsForPlanningMore(after)).toBe(false);
    // The step runs again: the worker is handed a fresh requirements job.
    const again = await nextJob(w);
    expect(again.operation.workflowMode).toBe("PLAN");
    await expect(allowMorePlanning(w.h.deps, w.taskId, PERSON)).rejects.toThrow(/no longer waiting/u);
    expect((await taskOf(w)).taskLimitMicros).toBe(limit + task.planningAllowanceMicros!);
  });

  it("a press for a stop whose allowance was already added (its retry left the task blocked at the same revision) runs the step again but adds nothing", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    const limit = task.taskLimitMicros!;
    // The first press added its allowance and then its retry did not move the task on: the mark names this very revision.
    const stored = await w.h.store.get(taskKey(w.taskId));
    await w.h.store.put({ item: { ...stored!, planningMoreRevision: task.workflow.revision } });
    await allowMorePlanning(w.h.deps, w.taskId, PERSON).catch(() => undefined);
    expect((await taskOf(w)).taskLimitMicros).toBe(limit);
  });

  it("a stop at the planning limit a second time asks again, once more for one allowance", async () => {
    const w = await world({ mode: "never", quote: true });
    const first = await stoppedAtLimit(w);
    await allowMorePlanning(w.h.deps, w.taskId, PERSON);
    const run = await nextJob(w);
    await finish(w, run.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task" });
    const second = await taskOf(w);
    expect(waitsForPlanningMore(second)).toBe(true);
    await allowMorePlanning(w.h.deps, w.taskId, PERSON);
    expect((await taskOf(w)).taskLimitMicros).toBe(first.taskLimitMicros! + 2 * first.planningAllowanceMicros!);
  });

  it("the task's maximum still holds: with no room under it there is no card, the stop stays the task's real limit, and allowing more is refused", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 0.5;
    const task = await stoppedAtLimit(w);
    expect(task.workflow.blockReason).not.toBe(stopWords({ limit: "planning" }));
    expect(waitsForPlanningMore(task)).toBe(false);
    expect(await planningMoreMicros(w.h.deps, task)).toBeUndefined();
    await expect(allowMorePlanning(w.h.deps, w.taskId, PERSON)).rejects.toThrow();
    // A smaller room than one allowance offers only what is left, never past the maximum.
    const w2 = await world({ mode: "never", quote: true });
    const fresh = await taskOf(w2);
    const limit = fresh.taskLimitMicros!;
    w2.h.deps.taskMaximumUsd = async () => (limit + 400_000) / 1_000_000;
    expect(await planningMoreMicros(w2.h.deps, fresh)).toBe(400_000);
  });

  it("the hard ceiling holds whatever the maximum says", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 5_000;
    const fresh = await taskOf(w);
    const ceiling = MAX_RUN_LIMIT_USD * 1_000_000;
    const nearCeiling = { ...fresh, taskLimitMicros: ceiling - 300_000, planningAllowanceMicros: 1_000_000 };
    expect(await planningMoreMicros(w.h.deps, nearCeiling)).toBe(300_000);
    expect(await planningMoreMicros(w.h.deps, { ...nearCeiling, taskLimitMicros: ceiling })).toBeUndefined();
  });

  it("a run refused for room before the plan is approved is told about the card, never to start a new task", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await taskOf(w);
    expect(inPlanningPhase(task)).toBe(true);
    await expect(requireRoomUnderCap({ roundCap: async () => ({ spentUsd: 5, limitUsd: 1 }) }, task)).rejects.toThrow(PLANNING_REFUSED_WORDS);
    // Past its planning the old words stand.
    await expect(requireRoomUnderCap({ roundCap: async () => ({ spentUsd: 5, limitUsd: 1 }) }, { ...task, workflow: { ...task.workflow, stage: "IMPLEMENT" } })).rejects.toThrow(/Start a new task/u);
  });

  it("the emergency stop is not touched: a task that is not waiting on the planning card (cancelled, closed) cannot be raised", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    expect(waitsForPlanningMore({ ...task, closedAt: "2026-12-03T10:00:00.000Z" })).toBe(false);
    expect(waitsForPlanningMore({ ...task, workflow: { ...task.workflow, state: "RUNNING" } })).toBe(false);
  });
});

describe("each plan sent back, and each re-plan the plan check asks for, adds one planning allowance", () => {
  const service = (w: World, extra: Record<string, unknown> = {}) => createDecisionService({
    flow: w.h.deps, blobs: w.h.deps.artifacts as never, store: w.h.store, companyId: w.company, audit: createNoopAuditSink(),
    approvers: createLocalOwnerApprovers({ owner: owner(w), verifySession: (token) => token === SESSION }), now: () => new Date(w.h.clock.now), ...extra,
  });
  const decide = async (w: World, outcome: "approve" | "request_changes", reason?: string) => {
    const task = await taskOf(w);
    const artifactDigest = task.workflow.artifacts.at(-1)!.sha256;
    return service(w).gate.decide({
      companyId: w.company, kind: WORKFLOW_DOCUMENT_KIND, subjectId: w.taskId, requestId: crypto.randomUUID(), outcome,
      seen: { revision: task.workflow.revision, artifactDigest }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], ...(reason === undefined ? {} : { reason }),
    });
  };

  it("a plan sent back adds one allowance; the task's own limit is not otherwise changed", async () => {
    const w = await world({ mode: "never", quote: true });
    const before = await toPlanReview(w);
    expect(before.workflow.stage).toBe("PLAN_REVIEW");
    const result = await decide(w, "request_changes", "Try a smaller change");
    expect(result, JSON.stringify(result)).toMatchObject({ status: "decided" });
    const after = await taskOf(w);
    expect(after.workflow.stage).toBe("PLAN");
    expect(after.taskLimitMicros).toBe(before.taskLimitMicros! + before.planningAllowanceMicros!);
    expect(after.planningAllowanceMicros).toBe(before.planningAllowanceMicros);
  });

  it("a plan sent back does not add past the task's maximum", async () => {
    const w = await world({ mode: "never", quote: true });
    const before = await toPlanReview(w);
    w.h.deps.taskMaximumUsd = async () => before.taskLimitMicros! / 1_000_000;
    expect((await decide(w, "request_changes", "Try again")).status).toBe("decided");
    expect((await taskOf(w)).taskLimitMicros).toBe(before.taskLimitMicros);
  });

  it("a re-plan the plan check asks for adds one allowance in the same write that sends the plan back", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
    await approve(w);
    const designing = await nextJob(w);
    await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
    await approve(w);
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ filesChanged: files(3), claims: [{ id: "1", text: "x" }] }), 1));
    const before = await taskOf(w);
    const check = await nextJob(w);
    const answer = ["Looks wrong.", "```" + PLAN_CRITIQUE_INFO_STRING, JSON.stringify({ verdict: "revise", points: [{ id: "p1", severity: "blocking", text: "Bound the retries." }] }), "```"].join("\n");
    await checkAnswered(w, check.operation, answer);
    const after = await taskOf(w);
    expect(after.workflow.stage).toBe("PLAN");
    expect(after.taskLimitMicros).toBe(before.taskLimitMicros! + before.planningAllowanceMicros!);
  });

  it("planningAddOps adds exactly one allowance for the plan check's re-plan, and nothing once the plan is approved", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await taskOf(w);
    const ops = await planningAddOps(w.h.deps, task);
    expect(JSON.stringify(ops)).toContain(String(task.taskLimitMicros! + task.planningAllowanceMicros!));
    // Past the plan's approval the limit is the plan's, and the allowance is gone.
    const { planningEndedOps } = await import("../../packages/broker/src/core/task-flow/task-limit.js");
    expect(planningEndedOps(task as unknown as Record<string, unknown>).map((op) => (op as { path: unknown }).path)).toContainEqual(["planningAllowanceMicros"]);
    const { planningAllowanceMicros: _gone, ...bare } = task;
    void _gone;
    expect(await planningAddOps(w.h.deps, bare)).toEqual([]);
    expect(await planningAddOps(w.h.deps, { ...task, workflow: { ...task.workflow, stage: "IMPLEMENT" } })).toEqual([]);
  });
});

describe("a plan above $25 is approved only by a company owner or admin", () => {
  const person = (roles: string[], personId = "p"): Principal => ({ companyId: "org_00000000000000000000", personId, displayName: personId, roles, provider: "test" });
  const roleOf = async (approver: Principal) => (approver.roles.includes("owner") ? "owner" : approver.roles.includes("admin") ? "admin" : approver.roles.includes("member") ? "member" : undefined);
  const task = (highUsd: number | undefined) => ({ runEstimate: highUsd === undefined ? undefined : { lowUsd: 1, highUsd, runLimitUsd: highUsd * 2, stopAtUsd: highUsd * 2, basis: "default", samples: 0 } });

  it("at $25 or below anyone who may approve can; above it only an owner or admin can", async () => {
    await expect(checkPlanConfirmed(task(25), [person(["member"])], roleOf)).resolves.toBeUndefined();
    await expect(checkPlanConfirmed(task(2), [person(["member"])], roleOf)).resolves.toBeUndefined();
    await expect(checkPlanConfirmed(task(undefined), [person(["member"])], roleOf)).resolves.toBeUndefined();
    await expect(checkPlanConfirmed(task(25.01), [person(["member"])], roleOf)).rejects.toMatchObject({ code: "needs_admin", message: expect.stringMatching(/only a company owner or admin can approve/u) as unknown });
    for (const role of ["owner", "admin"]) await expect(checkPlanConfirmed(task(40), [person([role])], roleOf)).resolves.toBeUndefined();
  });

  it("refuses when every approver the decision names must be an owner or admin, when the role cannot be read, and when the person is no member", async () => {
    await expect(checkPlanConfirmed(task(30), [person(["owner"]), person(["member"], "q")], roleOf)).rejects.toMatchObject({ code: "needs_admin" });
    await expect(checkPlanConfirmed(task(30), [person(["owner"])], async () => { throw new Error("down"); })).rejects.toMatchObject({ code: "needs_admin" });
    await expect(checkPlanConfirmed(task(30), [person([])], roleOf)).rejects.toMatchObject({ code: "needs_admin" });
  });

  it("through the decision service: a plain approver is refused with clear words and nothing is decided; the owner approves", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskSpendUsd = async () => 0;
    await toPlanReview(w);
    const stored = await taskOf(w);
    await w.h.store.put({ item: { ...(await w.h.store.get(taskKey(w.taskId)))!, runEstimate: { ...stored.runEstimate!, highUsd: 40, runLimitUsd: 80, stopAtUsd: 50 } } as never });
    const digest = stored.workflow.artifacts.at(-1)!.sha256;
    const attempt = () => ({ companyId: w.company, kind: WORKFLOW_DOCUMENT_KIND, subjectId: w.taskId, requestId: crypto.randomUUID(), outcome: "approve" as const, seen: { revision: stored.workflow.revision, artifactDigest: digest }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }] });
    const make = (roles: string[]) => createDecisionService({
      flow: w.h.deps, blobs: w.h.deps.artifacts as never, store: w.h.store, companyId: w.company, audit: createNoopAuditSink(),
      approvers: createLocalOwnerApprovers({ owner: { ...owner(w), roles }, verifySession: (token) => token === SESSION }), now: () => new Date(w.h.clock.now),
      // The host's live owner rule: whoever is the task's person may decide it, whatever their company role (the role rule under test is the plan's own).
      workflowSubject: { ownerActing: async (_entry, _task, workflow) => ({ actorId: workflow.ownerId }) },
    });
    const refused = await make(["member"]).gate.decide(attempt());
    expect(refused, JSON.stringify(refused)).toMatchObject({ status: "refused", reason: "needs_admin" });
    expect((refused as { detail: string }).detail).toMatch(/only a company owner or admin can approve it/u);
    expect((await taskOf(w)).workflow.stage).toBe("PLAN_REVIEW");
    const approved = await make(["owner"]).gate.decide(attempt());
    expect(approved, JSON.stringify(approved)).toMatchObject({ status: "decided" });
    expect((await taskOf(w)).workflow.stage).toBe("IMPLEMENT");
  });
});
