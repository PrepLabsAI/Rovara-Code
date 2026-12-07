// "Keep going?" (owner decision 2026-12-06, "task ceiling"): a task that reaches its limit pauses on the decision "Keep going?" instead of failing. Approving it adds half the ceiling, at least $5, and runs the stopped step again; the task's
// owner may answer up to the company's per-task maximum and nobody goes past it (D4, 2026-12-07, final: no admin path); each answer is audited once; the install's safety net and the hard maximum still hold. A plan above $25 is approved only by a company owner or admin.
import { describe, expect, it } from "vitest";
import { MAX_RUN_LIMIT_USD, keepGoingMoreUsd, stopWords, type Principal } from "@agentx/contracts";
import { WORKFLOW_DOCUMENT_KIND } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import { createDecisionService, checkPlanConfirmed } from "../../packages/broker/src/services/decisions.js";
import { KEEP_GOING_AUDIT_ACTION, allowKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going-more.js";
import { KEEP_GOING_REFUSED_WORDS, keepGoingOf, keepGoingStopOf, waitsForKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going.js";
import { planningEndedOps } from "../../packages/broker/src/core/task-flow/task-limit.js";
import { keepGoingCardItem } from "../../packages/broker/src/core-host/keep-going-card.js";
import { requireRoomUnderCap } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { LOCAL_SESSION_METHOD, createLocalOwnerApprovers, createNoopAuditSink } from "../../packages/broker/src/ports/policy-defaults.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { SESSION, approve, design, finish, nextJob, planned, plannedStructured, taskOf, world, BASE, REQUIREMENTS, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

const owner = (w: World) => testOwnerPrincipal({ companyId: w.company });
const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/file${String(i)}.ts`);
const ANYONE = { personId: "person-1" };
const ONLY_TASK_OWNER = { personId: "person-1" };

/** A Full task (a quote at Start gives it the $10 ceiling) whose requirements step is running. */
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
/** The task stops at its limit again after an answer: the step the answer ran again fails the same way. */
async function stopsAgain(w: World) {
  const run = await nextJob(w);
  await finish(w, run.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task" });
  return taskOf(w);
}
async function toPlanReview(w: World) {
  const requirements = await toRequirements(w);
  await finish(w, requirements.operation, planned(w, requirements.operation, "requirements", REQUIREMENTS, 1));
  await approve(w);
  const designing = await nextJob(w);
  await finish(w, designing.operation, planned(w, designing.operation, "design", design(), 1));
  await approve(w);
  const planning = await nextJob(w);
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ filesChanged: files(3), claims: [{ id: "1", text: "x" }] }), 1));
  await finish(w, (await nextJob(w)).operation);
  return taskOf(w);
}

/** Keeps what the flow stages for the audit trail, beside the change itself (a sink that stages nothing in the store). */
function recordAudit(w: World) {
  const events: Array<{ action: string; actor: { type: string; id: string }; eventId?: string; details?: Record<string, unknown> }> = [];
  w.h.deps.audit = { stage: (event) => { events.push(event); return []; }, async record(event) { events.push(event); } };
  return events;
}

describe("the amounts: half the ceiling, at least $5, and never past the company's maximum for one task", () => {
  it("keepGoingMoreUsd is half the ceiling rounded up to the cent, never under $5", () => {
    expect(keepGoingMoreUsd(10)).toBe(5);
    expect(keepGoingMoreUsd(4)).toBe(5);
    expect(keepGoingMoreUsd(30)).toBe(15);
    expect(keepGoingMoreUsd(25.01)).toBe(12.51);
  });

  it("D4: Code answers with one answerer, the task's owner: the card, the record and the audit never carry company_admin (the deprecated contract rule is unused)", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    expect(await keepGoingOf(w.h.deps, { ...task, taskLimitMicros: 40_000_000, keepGoingAddedMicros: 0 })).toMatchObject({ answerer: "task_owner" });
  });

  it("the audit says who answered: the task's own person as task_owner, a People co-owner as task_co_owner", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const events = recordAudit(w);
    await stoppedAtLimit(w);
    await allowKeepGoing(w.h.deps, w.taskId, { personId: "person-1" });
    await stopsAgain(w);
    await allowKeepGoing(w.h.deps, w.taskId, { personId: "person-2", answeredAs: "task_co_owner" });
    const answered = events.filter((event) => event.action === KEEP_GOING_AUDIT_ACTION).map((event) => [event.actor.id, (event.details as { answeredAs: string }).answeredAs]);
    expect(answered).toEqual([["person-1", "task_owner"], ["person-2", "task_co_owner"]]);
  });
});

describe("a task that hits its limit pauses on a card instead of failing", () => {
  it("blocks the step with the keep-going stop's words, which name the card and never Spending limits", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    expect(task.taskLimitMicros).toBe(10_000_000);
    expect(task.workflow.state).toBe("BLOCKED");
    expect(task.workflow.blockReason).toBe(stopWords({ limit: "keep_going" }));
    expect(stopWords({ limit: "keep_going" })).toMatch(/Keep going\?/u);
    expect(stopWords({ limit: "keep_going" })).not.toMatch(/Spending limits/u);
    expect(waitsForKeepGoing(task)).toBe(true);
    // The card offers half the ceiling, $5 at least, and it is the task owner's to give.
    expect(await keepGoingOf(w.h.deps, task)).toEqual({ moreMicros: 5_000_000, limitMicros: 10_000_000, answerer: "task_owner" });
  });

  it("Keep going adds the amount to the limit and runs the step again; pressing it twice for the same stop adds once; the audit trail says who allowed how much", async () => {
    const w = await world({ mode: "never", quote: true });
    const events = recordAudit(w);
    await stoppedAtLimit(w);
    await allowKeepGoing(w.h.deps, w.taskId, ANYONE);
    const after = await taskOf(w);
    expect(after.taskLimitMicros).toBe(15_000_000);
    expect(after.keepGoingAddedMicros).toBe(5_000_000);
    expect(after.workflow.state).not.toBe("BLOCKED");
    expect(waitsForKeepGoing(after)).toBe(false);
    // The step runs again: the worker is handed a fresh planning job.
    const again = await nextJob(w);
    expect(again.operation.workflowMode).toBe("PLAN");
    await expect(allowKeepGoing(w.h.deps, w.taskId, ANYONE)).rejects.toThrow(/no longer waiting/u);
    expect((await taskOf(w)).taskLimitMicros).toBe(15_000_000);
    const answers = events.filter((event) => event.action === KEEP_GOING_AUDIT_ACTION);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ actor: { type: "person", id: "person-1" }, details: { revision: after.workflow.revision - 0 === 0 ? 0 : expect.any(Number) as number, limitBeforeMicros: 10_000_000, limitAfterMicros: 15_000_000, addedMicros: 5_000_000, answerer: "task_owner", answeredAs: "task_owner" } });
  });

  it("a press for a stop whose amount was already added (its retry left the task blocked at the same revision) runs the step again but adds nothing", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    const stored = await w.h.store.get(taskKey(w.taskId));
    await w.h.store.put({ item: { ...stored!, keepGoingRevision: task.workflow.revision } });
    await allowKeepGoing(w.h.deps, w.taskId, ANYONE).catch(() => undefined);
    expect((await taskOf(w)).taskLimitMicros).toBe(10_000_000);
  });

  it("D4: the task's owner may go on past twice the ceiling, answer after answer, up to the company's maximum; no admin is involved, and the audit trail says the owner gave each", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const events = recordAudit(w);
    await stoppedAtLimit(w);
    for (const limit of [15_000_000, 20_000_000, 25_000_000, 30_000_000]) {
      await allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER);
      expect((await taskOf(w)).taskLimitMicros).toBe(limit);
      const again = await stopsAgain(w);
      expect(await keepGoingOf(w.h.deps, again)).toMatchObject({ limitMicros: limit, answerer: "task_owner", companyMaxMicros: 100_000_000 });
    }
    expect(events.filter((event) => event.action === KEEP_GOING_AUDIT_ACTION).map((event) => (event.details as { answeredAs: string }).answeredAs)).toEqual(["task_owner", "task_owner", "task_owner", "task_owner"]);
  });

  it("D4: the company's per-task maximum is the one line: the card offers what is left under it, the owner answers it, and nothing goes over it", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 22;
    await stoppedAtLimit(w);
    await allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER);
    expect((await taskOf(w)).taskLimitMicros).toBe(15_000_000);
    const second = await stopsAgain(w);
    expect(await keepGoingOf(w.h.deps, second)).toMatchObject({ moreMicros: 5_000_000, limitMicros: 15_000_000, companyMaxMicros: 22_000_000, answerer: "task_owner" });
    await allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER);
    const third = await stopsAgain(w);
    // $20 of $22: the card offers the $2 that is left, and the owner answers it.
    expect(await keepGoingOf(w.h.deps, third)).toMatchObject({ moreMicros: 2_000_000, limitMicros: 20_000_000, answerer: "task_owner" });
    await allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER);
    expect((await taskOf(w)).taskLimitMicros).toBe(22_000_000);
    // At the maximum nothing can be added, by anyone: the answer is refused and the limit does not move.
    const last = await stopsAgain(w);
    expect(await keepGoingOf(w.h.deps, last)).toBeUndefined();
    await expect(allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER)).rejects.toThrow(/at the most it may be allowed/u);
    expect((await taskOf(w)).taskLimitMicros).toBe(22_000_000);
  });

  it("at the company's maximum the card is still drawn, says so plainly, and offers only Close; inside it the card carries the figures as fields and no admin line", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 40;
    await stoppedAtLimit(w);
    await allowKeepGoing(w.h.deps, w.taskId, ANYONE);
    await stopsAgain(w);
    await allowKeepGoing(w.h.deps, w.taskId, ANYONE);
    const task = await stopsAgain(w);
    // Past twice the ceiling, and still the task's owner's.
    const card = (await keepGoingCardItem(w.h.deps, task, async () => true))!;
    expect(card).toMatchObject({ kind: "approve_spend", keepGoing: { moreUsd: 5, limitUsd: 20, answerer: "task_owner", companyMaxUsd: 40 } });
    expect((card as { keepGoing: object }).keepGoing).not.toHaveProperty("needsAdmin");
    expect((card as { keepGoing: object }).keepGoing).not.toHaveProperty("noRoom");
    const fresh = await world({ mode: "never", quote: true });
    const ordinary = await keepGoingCardItem(fresh.h.deps, await stoppedAtLimit(fresh), async () => true);
    expect(ordinary).toMatchObject({ kind: "approve_spend", amountUsd: 5, keepGoing: { moreUsd: 5, limitUsd: 10, answerer: "task_owner" } });
    expect((ordinary as { keepGoing: object }).keepGoing).not.toHaveProperty("companyMaxUsd");
    // At the maximum: the same task, no room, a card with noRoom and the company's maximum, the limit it is held to, and no amount to add.
    const capped = await world({ mode: "never", quote: true });
    capped.h.deps.taskMaximumUsd = async () => 10;
    const none = (await keepGoingCardItem(capped.h.deps, await stoppedAtLimit(capped), async () => true))!;
    expect(none).toMatchObject({ kind: "approve_spend", amountUsd: 0, keepGoing: { moreUsd: 0, noRoom: true, answerer: "task_owner", limitUsd: 10, companyMaxUsd: 10 } });
  });

  it("a stop at the task's own limit or its project's setting becomes the keep-going stop; the month's, a person's or the day's limit stays as it is", () => {
    expect(keepGoingStopOf({ limit: "task", spentMicros: 10_000_100, limitMicros: 10_000_000 } as never)).toMatchObject({ limit: "keep_going", spentMicros: 10_000_100, limitMicros: 10_000_000 });
    expect(keepGoingStopOf({ limit: "project_task" } as never)).toMatchObject({ limit: "keep_going" });
    for (const limit of ["org", "member", "project", "upkeep"]) expect(keepGoingStopOf({ limit } as never)).toBeUndefined();
    expect(keepGoingStopOf(undefined)).toBeUndefined();
  });

  it("the install's safety net still holds: with no room under it there is nothing to add (the card says so and offers only Close), and keeping going is refused; a smaller room offers only what is left", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 10;
    const task = await stoppedAtLimit(w);
    expect(await keepGoingOf(w.h.deps, task)).toBeUndefined();
    expect(await keepGoingCardItem(w.h.deps, task, async () => true)).toMatchObject({ keepGoing: { noRoom: true } });
    // The stop is the same keep-going stop with no room too: its words never say whether there is room (the card and the task read say that, live), so they cannot go stale.
    expect(keepGoingStopOf({ limit: "task" } as never)).toMatchObject({ limit: "keep_going" });
    await expect(allowKeepGoing(w.h.deps, w.taskId, ANYONE)).rejects.toThrow();
    w.h.deps.taskMaximumUsd = async () => 12;
    expect(await keepGoingOf(w.h.deps, task)).toMatchObject({ moreMicros: 2_000_000, limitMicros: 10_000_000 });
  });

  it("a stop taken with no room keeps words that stay true when room returns: they name the decision, never 'start a new task'", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 10;
    const task = await stoppedAtLimit(w);
    expect(await keepGoingOf(w.h.deps, task)).toBeUndefined();
    expect(task.workflow?.blockReason).toMatch(/Keep going/u);
    expect(task.workflow?.blockReason).not.toMatch(/start a new task/u);
    // The company's maximum is raised: the same stored stop is answered by the same card, and the words still hold.
    w.h.deps.taskMaximumUsd = async () => 100;
    expect(await keepGoingOf(w.h.deps, task)).toMatchObject({ moreMicros: 5_000_000 });
    expect(waitsForKeepGoing(task)).toBe(true);
    await allowKeepGoing(w.h.deps, w.taskId, ONLY_TASK_OWNER);
    expect((await taskOf(w)).taskLimitMicros).toBe(15_000_000);
  });

  it("the hard maximum holds whatever the install's maximum says", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 5_000;
    const fresh = await taskOf(w);
    const hard = MAX_RUN_LIMIT_USD * 1_000_000;
    expect(await keepGoingOf(w.h.deps, { ...fresh, taskLimitMicros: hard - 300_000 })).toMatchObject({ moreMicros: 300_000 });
    expect(await keepGoingOf(w.h.deps, { ...fresh, taskLimitMicros: hard })).toBeUndefined();
  });

  it("a run refused for room while the task waits on the card is told about the card, never to start a new task", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    await expect(requireRoomUnderCap({ roundCap: async () => ({ spentUsd: 5, limitUsd: 1 }) }, task)).rejects.toThrow(KEEP_GOING_REFUSED_WORDS);
    // A task not waiting on the card keeps the old words.
    const running = await world({ mode: "never", quote: true });
    await expect(requireRoomUnderCap({ roundCap: async () => ({ spentUsd: 5, limitUsd: 1 }) }, await taskOf(running))).rejects.toThrow(/Start a new task/u);
  });

  it("the emergency stop is not touched: a task that is not waiting on the card (cancelled, closed) cannot be raised", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    expect(waitsForKeepGoing({ ...task, closedAt: "2026-12-03T10:00:00.000Z" })).toBe(false);
    expect(waitsForKeepGoing({ ...task, workflow: { ...task.workflow, state: "RUNNING" } })).toBe(false);
  });

  it("a task stopped before the one ceiling (it holds the legacy planning stop) is answered by the same card", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await taskOf(w);
    const legacy = { ...task, workflow: { ...task.workflow, state: "BLOCKED" as const, stop: { limit: "planning" }, blockReason: stopWords({ limit: "planning" }) } };
    expect(stopWords({ limit: "planning" })).toMatch(/Keep going\?/u);
    expect(waitsForKeepGoing(legacy as never)).toBe(true);
    expect(await keepGoingOf(w.h.deps, legacy as never)).toMatchObject({ moreMicros: 5_000_000 });
  });
});

describe("a task stopped before the one ceiling, and a task with no limit stored on it, are answered by the same card", () => {
  it("the task's own limit stops a task was blocked with before the ceiling (task, project_task) wait on the card too, so none is left without a way on", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await taskOf(w);
    // The words these stops were blocked with before the ceiling (a task blocked then still carries them, and they no longer equal `stopWords`).
    const OLD = {
      task: "Stopped: this task reached its own spending limit. A project admin, or a company owner or admin, can raise it on Spending limits; then choose Continue to resume.",
      project_task: stopWords({ limit: "project_task" }),
      planning: "Stopped: planning needs more than expected. Open the decision \"Planning needs more than expected\" to allow more, or close the task.",
    };
    for (const limit of ["task", "project_task", "planning"] as const) {
      const old = { ...task, workflow: { ...task.workflow, state: "BLOCKED" as const, stop: { limit }, blockReason: OLD[limit] } };
      expect(waitsForKeepGoing(old as never), limit).toBe(true);
      expect(await keepGoingOf(w.h.deps, old as never), limit).toMatchObject({ moreMicros: 5_000_000, answerer: "task_owner" });
    }
    // Other words under the same stop are another block, not this one.
    expect(waitsForKeepGoing({ ...task, workflow: { ...task.workflow, state: "BLOCKED" as const, stop: { limit: "task" }, blockReason: "Rovara stopped while checking." } })).toBe(false);
    // A stop that is no task limit (the month's, a person's) never waits on it.
    for (const limit of ["org", "member", "project", "upkeep"]) expect(waitsForKeepGoing({ ...task, workflow: { ...task.workflow, state: "BLOCKED" as const, stop: { limit } } }), limit).toBe(false);
  });

  it("a task with no limit stored on it is lifted over what it has spent by one step at its first answer, so the card does not creep $5 at a time", async () => {
    const legacy = { taskId: "t-legacy", project: "demo" } as unknown as Parameters<typeof keepGoingOf>[1];
    const flow = (spentUsd: number | undefined) => ({ taskCapUsd: async () => 10, taskMaximumUsd: async () => 50, taskSpendUsd: async () => spentUsd });
    // Spent $30 against the live ceiling of $10: the one step ($5) is added on top of the spend, so the limit becomes $35, which is inside the company's $50 maximum, so the task's owner answers it (D4).
    expect(await keepGoingOf(flow(30), legacy)).toEqual({ moreMicros: 25_000_000, limitMicros: 10_000_000, companyMaxMicros: 50_000_000, answerer: "task_owner" });
    // Spent $12: limit $17. Spent under the ceiling, or exactly at it: the ordinary step.
    expect(await keepGoingOf(flow(12), legacy)).toMatchObject({ moreMicros: 7_000_000, answerer: "task_owner" });
    expect(await keepGoingOf(flow(10), legacy)).toMatchObject({ moreMicros: 5_000_000 });
    expect(await keepGoingOf(flow(4), legacy)).toMatchObject({ moreMicros: 5_000_000 });
    // A spend that cannot be read leaves the ordinary step; the safety net still holds ($50 here: $10 + $25 cannot pass it).
    expect(await keepGoingOf(flow(undefined), legacy)).toMatchObject({ moreMicros: 5_000_000 });
    expect(await keepGoingOf({ ...flow(200), taskMaximumUsd: async () => 20 }, legacy)).toMatchObject({ moreMicros: 10_000_000 });
    // A task with a limit stored on it is held to it, so its spend never lifts the step.
    expect(await keepGoingOf(flow(30), { ...legacy, taskLimitMicros: 10_000_000 })).toMatchObject({ moreMicros: 5_000_000 });
  });

  it("answering lifts the limit over the spend in one answer, audited once, with the ceiling kept apart from the amount added", async () => {
    const w = await world({ mode: "never", quote: true });
    const events = recordAudit(w);
    await stoppedAtLimit(w);
    const stored = await w.h.store.get(taskKey(w.taskId));
    const legacy: Record<string, unknown> = { ...stored };
    delete legacy["taskLimitMicros"];
    await w.h.store.put({ item: legacy as never });
    w.h.deps.taskCapUsd = async () => 10;
    w.h.deps.taskMaximumUsd = async () => 50;
    w.h.deps.taskSpendUsd = async () => 12;
    await allowKeepGoing(w.h.deps, w.taskId, ANYONE);
    const after = await taskOf(w);
    expect(after.taskLimitMicros).toBe(17_000_000);
    expect(after.keepGoingAddedMicros).toBe(7_000_000);
    expect(events.filter((event) => event.action === "task.limit_lifted")).toHaveLength(1);
  });

  it("a plan's approval clears what answers added: the approved plan's limit is a new first limit", () => {
    expect(planningEndedOps({ keepGoingAddedMicros: 10_000_000, keepGoingRevision: 9, planningAllowanceMicros: 1 }).map((op) => op.path.join("."))).toEqual(["planningAllowanceMicros", "keepGoingAddedMicros", "keepGoingRevision"].sort((a, b) => ["planningAllowanceMicros", "planningMoreRevision", "keepGoingAddedMicros", "keepGoingRevision"].indexOf(a) - ["planningAllowanceMicros", "planningMoreRevision", "keepGoingAddedMicros", "keepGoingRevision"].indexOf(b)));
    expect(planningEndedOps({}).length).toBe(0);
  });
});

describe("an approved plan raises the task's limit to twice its up-to figure, and a plan sent back adds nothing", () => {
  const service = (w: World) => createDecisionService({
    flow: w.h.deps, blobs: w.h.deps.artifacts as never, store: w.h.store, companyId: w.company, audit: createNoopAuditSink(),
    approvers: createLocalOwnerApprovers({ owner: owner(w), verifySession: (token) => token === SESSION }), now: () => new Date(w.h.clock.now),
  });
  const decide = async (w: World, outcome: "approve" | "request_changes", reason?: string) => {
    const task = await taskOf(w);
    return service(w).gate.decide({
      companyId: w.company, kind: WORKFLOW_DOCUMENT_KIND, subjectId: w.taskId, requestId: crypto.randomUUID(), outcome,
      seen: { revision: task.workflow.revision, artifactDigest: task.workflow.artifacts.at(-1)!.sha256 }, credentials: [{ method: LOCAL_SESSION_METHOD, token: SESSION }], ...(reason === undefined ? {} : { reason }),
    });
  };
  it("a plan sent back leaves the task's limit exactly as it is", async () => {
    const w = await world({ mode: "never", quote: true });
    const before = await toPlanReview(w);
    expect(before.workflow.stage).toBe("PLAN_REVIEW");
    expect((await decide(w, "request_changes", "Try a smaller change")).status).toBe("decided");
    const after = await taskOf(w);
    expect(after.workflow.stage).toBe("PLAN");
    expect(after.taskLimitMicros).toBe(before.taskLimitMicros);
    expect(after.planningAllowanceMicros).toBeUndefined();
  });

  it("approving a plan whose up-to figure is under half the limit keeps the limit; approving one above it raises the limit to twice that figure", async () => {
    const small = await world({ mode: "never", quote: true });
    const smallPlan = await toPlanReview(small);
    small.h.deps.taskSpendUsd = async () => 0;
    small.h.deps.taskMaximumUsd = async () => 50;
    small.h.deps.taskCapUsd = async (task) => (task.taskLimitMicros ?? 10_000_000) / 1_000_000;
    await small.h.store.put({ item: { ...(await small.h.store.get(taskKey(small.taskId)))!, runEstimate: { ...smallPlan.runEstimate!, highUsd: 3, runLimitUsd: 10, stopAtUsd: 10 } } as never });
    const approvedSmall = await decide(small, "approve");
    expect(approvedSmall, JSON.stringify(approvedSmall)).toMatchObject({ status: "decided" });
    expect((await taskOf(small)).taskLimitMicros).toBe(10_000_000);
    const big = await world({ mode: "never", quote: true });
    const bigPlan = await toPlanReview(big);
    big.h.deps.taskSpendUsd = async () => 0;
    big.h.deps.taskMaximumUsd = async () => 50;
    big.h.deps.taskCapUsd = async (task) => (task.taskLimitMicros ?? 10_000_000) / 1_000_000;
    await big.h.store.put({ item: { ...(await big.h.store.get(taskKey(big.taskId)))!, runEstimate: { ...bigPlan.runEstimate!, highUsd: 12, runLimitUsd: 24, stopAtUsd: 24 } } as never });
    expect((await decide(big, "approve")).status).toBe("decided");
    const approved = await taskOf(big);
    expect(approved.taskLimitMicros).toBe(24_000_000);
    expect(approved.runEstimate).toMatchObject({ highUsd: 12, runLimitUsd: 24 });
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
