// Run slots: a start or a resume over the person's open-task limit waits in ONE first-in-first-out line and starts by itself, oldest first, when a place is given back (a close, a task finished, or a stuck task parked).
// A run resumed after its task waited on a person is never refused, failed or dropped, and never runs over the limit. The task says so in plain words and the task read returns its place in line.
import { describe, expect, it } from "vitest";
import { change, DeveloperTaskViewSchema, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { chargeMarkerKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { placeForResume } from "../../packages/broker/src/core/task-flow/resume-line.js";
import { readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { blockTaskWorkflow, readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { queueFields } from "../../packages/broker/src/core-host/app/task-view.js";
import { listQueue, ordinal, waitingWords } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { QUEUE_FULL_WORDS } from "../../packages/broker/src/core/task-flow/task-queue.js";

const counter = async (h: Harness, key = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }) => (await h.store.get(key))?.count;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
const hasPlace = async (h: Harness, taskId: string) => (await h.store.get(chargeMarkerKey((await readTask(h.deps, taskId))!.charge, taskId))) !== undefined;
const hasMachine = async (h: Harness, taskId: string) => (await readWorkspace(h.deps, (await readTask(h.deps, taskId))!.workspaceId))?.machine !== undefined;
const queueOf = async (h: Harness, taskId: string) => (await h.flow.get(h.owner, taskId)).queue;

/** Moves the task's workflow to a state, behind the flow's back: what a write at any of the flow's many places leaves. */
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
const blocked = { stage: "PLAN", state: "BLOCKED", blockReason: "the plan was not in the expected format" };
const running = { stage: "IMPLEMENT", state: "RUNNING" };

/**
 * `waiters` tasks that wait on a person, then `holders` tasks that hold the places (the parked tasks gave theirs back), then each waiter is answered (it is running again) and its run is delivered one at a time, so each joins the
 * line in order. The member limit is `holders`.
 */
async function lineOf(waiters: number, holders = 1, extra: { organization?: number } = {}) {
  const h = createHarness({ limits: { member: holders, organization: extra.organization ?? 50 }, understandFirst: true, machines: { startingChecks: 0 } });
  await h.registerProject();
  const parked: string[] = [];
  for (let n = 0; n < waiters; n += 1) {
    const task = await start(h, `will resume ${String(n)}`);
    await setWorkflow(h, task.task.taskId, blocked);
    parked.push(task.task.taskId);
  }
  const holding: string[] = [];
  for (let n = 0; n < holders; n += 1) holding.push((await start(h, `holder ${String(n)}`)).task.taskId);
  for (const taskId of parked) await setWorkflow(h, taskId, running);
  for (let n = 0; n < waiters; n += 1) { h.clock.advance(1); await h.flow.dispatchOnce({ maxMessages: 1 }); }
  return { h, parked, holding };
}

describe("the words and the place", () => {
  it("counts places the way a person says them", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st", "111th"]);
    expect(waitingWords(2)).toBe("Queued (2nd in line). Starts as soon as a place frees up.");
  });
});

describe("a start over the limit", () => {
  it("waits in line with the plain words and its place, and is never refused", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    await start(h, "holds the place");
    const second = await start(h, "second");
    const third = await start(h, "third");
    expect(second.queued).toMatchObject({ position: 1, words: "Queued (1st in line). Starts when your running task finishes." });
    expect(third.queued).toMatchObject({ position: 2, words: "Queued (2nd in line). Starts when your running task finishes.", aheadOf: ["second"] });
    expect(await queueOf(h, third.task.taskId)).toMatchObject({ position: 2, words: "Queued (2nd in line). Starts when your running task finishes." });
  });

  it("waits in line when the whole install is full too, instead of being refused", async () => {
    const h = createHarness({ limits: { member: 5, organization: 1 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const first = await start(h, "holds the only place");
    const second = await start(h, "waits for the install");
    expect(second.queued).toMatchObject({ position: 1 });
    await h.flow.close(h.owner, first.task.taskId);
    expect((await readTask(h.deps, second.task.taskId))?.queued).toBeUndefined();
    expect(await hasPlace(h, second.task.taskId)).toBe(true);
  });

  it("refuses beyond the line's length, in words", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    await start(h, "holds the place");
    for (let n = 0; n < 5; n += 1) expect((await start(h, `waits ${String(n)}`)).queued).toBeDefined();
    await expect(start(h, "one too many")).rejects.toThrow(QUEUE_FULL_WORDS);
  });
});

describe("a resume over the limit", () => {
  it("waits in line, in order, with the words and its place, and is not failed, dropped or run over the limit", async () => {
    const { h, parked, holding } = await lineOf(2);
    for (const taskId of parked) {
      expect(await hasPlace(h, taskId)).toBe(false);
      expect(await hasMachine(h, taskId)).toBe(false);
    }
    expect(await queueOf(h, parked[0]!)).toMatchObject({ position: 1, words: "Queued (1st in line). Starts when your running task finishes." });
    expect(await queueOf(h, parked[1]!)).toMatchObject({ position: 2, words: "Queued (2nd in line). Starts when your running task finishes.", aheadOf: ["will resume 0"] });
    // The holder is untouched and the count never stands above the limit.
    expect(await hasPlace(h, holding[0]!)).toBe(true);
    expect(await counter(h)).toBe(1);
    for (const taskId of parked) expect((await readTask(h.deps, taskId))?.closedAt).toBeUndefined();
  });

  it("starts the oldest by itself when a place is given back, then the next", async () => {
    const { h, parked, holding } = await lineOf(2);
    await h.flow.close(h.owner, holding[0]!);
    expect(await hasPlace(h, parked[0]!)).toBe(true);
    expect(await hasPlace(h, parked[1]!)).toBe(false);
    expect(await counter(h)).toBe(1);
    expect(await queueOf(h, parked[0]!)).toBeUndefined();
    expect(await queueOf(h, parked[1]!)).toMatchObject({ position: 1 });
    // The run goes to its machine on the message the grant sent, once.
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 1 });
    expect(await hasMachine(h, parked[0]!)).toBe(true);
    expect(await hasMachine(h, parked[1]!)).toBe(false);
    await h.flow.close(h.owner, parked[0]!);
    expect(await hasPlace(h, parked[1]!)).toBe(true);
    expect(await counter(h)).toBe(1);
  });

  it("goes on at once, and takes its place, when the person has room", async () => {
    const h = createHarness({ limits: { member: 2, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const a = await start(h, "will resume");
    await setWorkflow(h, a.task.taskId, blocked);
    await start(h, "holder");
    await setWorkflow(h, a.task.taskId, running);
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 2 });
    expect(await hasPlace(h, a.task.taskId)).toBe(true);
    expect(await counter(h)).toBe(2);
    expect(await queueOf(h, a.task.taskId)).toBeUndefined();
  });

  it("is never refused by the line's length: it waits behind the starts that wait", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const a = await start(h, "will resume");
    await setWorkflow(h, a.task.taskId, blocked);
    await start(h, "holds the place");
    for (let n = 0; n < 5; n += 1) await start(h, `waits ${String(n)}`);
    await setWorkflow(h, a.task.taskId, running);
    h.clock.advance(1);
    await h.flow.dispatchOnce({ maxMessages: 1 });
    expect(await queueOf(h, a.task.taskId)).toMatchObject({ position: 6, words: "Queued (6th in line). Starts when your running task finishes." });
    // A start still counts only the starts: the sixth is refused whatever resumes wait.
    await expect(start(h, "one too many")).rejects.toThrow(QUEUE_FULL_WORDS);
  });

  it("says the same run only once when its message arrives again", async () => {
    const { h, parked } = await lineOf(1);
    const task = (await readTask(h.deps, parked[0]!))!;
    expect(await listQueue(h.deps, task.developerId)).toHaveLength(1);
    await h.flow.dispatchOnce({ maxMessages: 10 });
    await h.flow.sweepOnce();
    expect(await listQueue(h.deps, task.developerId)).toHaveLength(1);
  });
});

describe("no double start", () => {
  it("two places freed at once start the two oldest, each exactly once", async () => {
    const { h, parked, holding } = await lineOf(3, 2);
    expect(await counter(h)).toBe(2);
    await Promise.all(holding.map((taskId) => h.flow.close(h.owner, taskId)));
    expect(await hasPlace(h, parked[0]!)).toBe(true);
    expect(await hasPlace(h, parked[1]!)).toBe(true);
    expect(await hasPlace(h, parked[2]!)).toBe(false);
    expect(await counter(h)).toBe(2);
    expect(await queueOf(h, parked[2]!)).toMatchObject({ position: 1 });
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 2 });
  });

  it("one place freed while several passes look at the line starts one run, once", async () => {
    const { h, parked, holding } = await lineOf(2);
    const charge = (await readTask(h.deps, holding[0]!))!.charge;
    await Promise.all([h.flow.close(h.owner, holding[0]!), h.flow.queueSweepOnce(), h.deps.afterPlaceFreed!(charge), h.deps.afterPlaceFreed!(charge)]);
    expect(await hasPlace(h, parked[0]!)).toBe(true);
    expect(await hasPlace(h, parked[1]!)).toBe(false);
    expect(await counter(h)).toBe(1);
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 1 });
  });
});

describe("a task closed while it waits leaves the line", () => {
  it("frees nothing and starts nothing, and the next in line moves up and takes the next place", async () => {
    const { h, parked, holding } = await lineOf(2);
    await h.flow.close(h.owner, parked[0]!);
    expect(await counter(h)).toBe(1);
    expect(await queueOf(h, parked[0]!)).toBeUndefined();
    expect(await queueOf(h, parked[1]!)).toMatchObject({ position: 1 });
    expect((await listQueue(h.deps, (await readTask(h.deps, parked[0]!))!.developerId)).map((entry) => entry.taskId)).toEqual([parked[1]]);
    await h.flow.close(h.owner, holding[0]!);
    expect(await hasPlace(h, parked[1]!)).toBe(true);
    expect(await hasPlace(h, parked[0]!)).toBe(false);
    expect(await counter(h)).toBe(1);
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 1 });
    expect(await hasMachine(h, parked[0]!)).toBe(false);
  });

  it("a close racing the grant leaves one run holding the place and the closed task holding none", async () => {
    const { h, parked, holding } = await lineOf(2);
    await Promise.all([h.flow.close(h.owner, parked[0]!), h.flow.close(h.owner, holding[0]!)]);
    expect((await readTask(h.deps, parked[0]!))?.closedAt).toBeDefined();
    expect(await hasPlace(h, parked[0]!)).toBe(false);
    expect(await hasPlace(h, parked[1]!)).toBe(true);
    expect(await counter(h)).toBe(1);
    expect(await listQueue(h.deps, (await readTask(h.deps, parked[1]!))!.developerId)).toHaveLength(0);
  });
});

describe("a stuck task giving back its place starts the next run", () => {
  it("parks the task that waits on a person and starts the oldest waiting resume", async () => {
    const { h, parked, holding } = await lineOf(1);
    const holder = (await readTask(h.deps, holding[0]!))!;
    await blockTaskWorkflow(h.deps, holding[0]!, holder.workflow!.revision, "the plan was not in the expected format");
    expect((await readTask(h.deps, holding[0]!))?.placeParkedAt).toBeDefined();
    expect(await hasPlace(h, parked[0]!)).toBe(true);
    expect(await counter(h)).toBe(1);
    await h.flow.dispatchOnce({ maxMessages: 10 });
    expect(await hasMachine(h, parked[0]!)).toBe(true);
  });

  it("starts a waiting new start the same way, and the sweep of the minute does too", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const first = await start(h, "will get stuck");
    const waiting = await start(h, "waiting");
    const task = (await readTask(h.deps, first.task.taskId))!;
    await blockTaskWorkflow(h.deps, first.task.taskId, task.workflow!.revision, "the plan was not in the expected format");
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeUndefined();
    expect(await hasPlace(h, waiting.task.taskId)).toBe(true);
  });
});

describe("a design review waiting for the owner", () => {
  /** The review's two waits that nothing runs for: the owner's cost choice, and the owner's answers to the planner's questions. */
  const designWaits: Record<string, Record<string, unknown>> = {
    "the owner's cost choice": { stage: "PLAN_CRITIQUE", state: "WAITING", path: "FULL", reviewPhase: "DESIGN", designReview: { status: "waiting_cost" } },
    "the owner's answers": { stage: "PLAN", state: "WAITING", path: "FULL", reviewPhase: "DESIGN", designReview: { status: "waiting_answers", waiting: { since: "2026-11-09T10:00:00.000Z" } } },
  };
  for (const [name, wait] of Object.entries(designWaits)) {
    it(`gives its place back while it waits for ${name}, so the person's next start is not held up by it`, async () => {
      const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
      await h.registerProject();
      const waiting = await start(h, "design review waits");
      await setWorkflow(h, waiting.task.taskId, wait);
      const next = await start(h, "starts at once");
      expect(next.queued).toBeUndefined();
      expect(await hasPlace(h, next.task.taskId)).toBe(true);
      expect(await hasPlace(h, waiting.task.taskId)).toBe(false);
      expect((await readTask(h.deps, waiting.task.taskId))?.placeParkedAt).toBeDefined();
      expect(await counter(h)).toBe(1);
    });
  }

  it("closes by hand without giving the place back a second time", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const waiting = await start(h, "design review waits");
    await setWorkflow(h, waiting.task.taskId, designWaits["the owner's cost choice"]!);
    const next = await start(h, "holds the place now");
    await h.flow.close(h.owner, waiting.task.taskId);
    expect((await readTask(h.deps, waiting.task.taskId))?.closedAt).toBeDefined();
    expect(await counter(h)).toBe(1);
    expect(await hasPlace(h, next.task.taskId)).toBe(true);
  });
});

describe("a long line", () => {
  it("keeps the task read inside the contract however many runs wait ahead", async () => {
    const { h, parked } = await lineOf(23);
    const read = await h.flow.get(h.owner, parked[22]!);
    expect(read.queue).toMatchObject({ position: 23 });
    // What the task read serves (`queueFields`): `queue` in the shape released clients parse strictly, the cause and the holders in fields of their own.
    expect(DeveloperTaskViewSchema.shape.queue.safeParse(queueFields(read.queue).queue).error?.issues ?? []).toEqual([]);
    expect(read.queue?.aheadOf).toHaveLength(20);
    // The titles kept are the ones nearest the task.
    expect(read.queue?.aheadOf.at(-1)).toBe("will resume 21");
  });
});

describe("a newer run of a task whose older run waits", () => {
  it("takes the older run's place in line instead of going on without a place", async () => {
    const { h, parked, holding } = await lineOf(1);
    const task = (await readTask(h.deps, parked[0]!))!;
    const [entry] = await listQueue(h.deps, task.developerId);
    const older = (await readOperation(h.deps, entry!.resume!.workspaceId, entry!.resume!.operationId))!;
    const newer: OperationRecord = { ...older, id: "operation-newer" };
    expect(await placeForResume(h.deps, newer)).toBe("waiting");
    expect(await hasPlace(h, parked[0]!)).toBe(false);
    expect(await counter(h)).toBe(1);
    const line = await listQueue(h.deps, task.developerId);
    expect(line).toHaveLength(1);
    expect(line[0]?.resume?.operationId).toBe("operation-newer");
    expect((await readTask(h.deps, parked[0]!))?.placeWaiting?.operationId).toBe("operation-newer");
    expect(await hasPlace(h, holding[0]!)).toBe(true);
  });
});

describe("final review: the line across people when the whole install is full", () => {
  const person = (h: Harness, personId: string): Harness["owner"] => ({ ...h.owner, principal: { ...h.owner.principal, personId, displayName: personId } });
  const startAs = (h: Harness, caller: Harness["owner"], instructions: string) => { h.clock.advance(1); return h.flow.start(caller, { requestId: newRequestId(), project: "payments", instructions }); };
  const waits = async (h: Harness, taskId: string) => (await readTask(h.deps, taskId))?.queued !== undefined;

  it("a freed place goes to the oldest waiting task of anyone, not back to the person who freed it", async () => {
    const h = createHarness({ limits: { member: 3, organization: 2 } });
    await h.registerProject();
    const a = person(h, "person-a"), z = person(h, "person-z");
    const a1 = await startAs(h, a, "a running");
    await startAs(h, z, "z running");
    const z2 = await startAs(h, z, "z waited first");
    const a2 = await startAs(h, a, "a waited second");
    expect([await waits(h, z2.task.taskId), await waits(h, a2.task.taskId)]).toEqual([true, true]);
    await h.flow.close(a, a1.task.taskId);
    expect(await waits(h, z2.task.taskId)).toBe(false);
    expect(await waits(h, a2.task.taskId)).toBe(true);
  });

  it("a person who keeps queueing never starves one who waited longer", async () => {
    const h = createHarness({ limits: { member: 3, organization: 2 } });
    await h.registerProject();
    const a = person(h, "person-a"), m = person(h, "person-m");
    let running = [(await startAs(h, a, "a running 0")).task.taskId, (await startAs(h, a, "a running 1")).task.taskId];
    const mWaiting = await startAs(h, m, "m waits");
    for (let round = 0; round < 3 && await waits(h, mWaiting.task.taskId); round += 1) {
      const next = await startAs(h, a, `a again ${String(round)}`);
      await h.flow.close(a, running[0]!);
      running = [running[1]!, next.task.taskId];
    }
    expect(await waits(h, mWaiting.task.taskId)).toBe(false);
  });

  it("the sweep of the minute starts the oldest across people first, whatever their ids sort as", async () => {
    const h = createHarness({ limits: { member: 3, organization: 1 } });
    await h.registerProject();
    const a = person(h, "person-a"), z = person(h, "person-z");
    const holder = await startAs(h, a, "holder");
    const zWaits = await startAs(h, z, "z waited first");
    const aWaits = await startAs(h, a, "a waited second");
    const original = h.deps.afterPlaceFreed!;
    h.deps.afterPlaceFreed = async () => undefined;
    await h.flow.close(a, holder.task.taskId);
    h.deps.afterPlaceFreed = original;
    await h.flow.queueSweepOnce();
    expect(await waits(h, zWaits.task.taskId)).toBe(false);
    expect(await waits(h, aWaits.task.taskId)).toBe(true);
  });
});

describe("final review: a close that raced the join", () => {
  it("leaves an entry the pump drops: the closed task takes no place and its run is never dispatched", async () => {
    const { h, parked, holding } = await lineOf(1);
    // The close read the task before the join wrote its mark, so it did not take the entry out: the state that race leaves.
    await h.store.update({ key: taskKey(parked[0]!), ops: [change.remove("placeWaiting")] });
    await h.flow.close(h.owner, parked[0]!);
    const developerId = (await readTask(h.deps, parked[0]!))!.developerId;
    expect(await listQueue(h.deps, developerId)).toHaveLength(1);
    await h.flow.close(h.owner, holding[0]!);
    expect(await listQueue(h.deps, developerId)).toHaveLength(0);
    expect(await hasPlace(h, parked[0]!)).toBe(false);
    expect(await counter(h)).toBe(0);
    await h.flow.dispatchOnce({ maxMessages: 10 });
    expect(await hasMachine(h, parked[0]!)).toBe(false);
  });
});
