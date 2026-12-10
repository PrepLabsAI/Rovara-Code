// A queued task is visible with its cause: the block a list row carries (`queueBlockOf`: place, cause, sentence, the tasks that hold the person's places), the task read's `reason`, and the status line's cause, for a start that waits
// (the person's own limit, or the company's) and for a run resumed after its task waited on a person.
import { describe, expect, it } from "vitest";
import { DeveloperTaskListQueueSchema, change, taskStatusText, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { PLACE_HOLDERS_MAX } from "../../packages/broker/src/core/task-flow/place-holders.js";
import { queueBlockOf } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { standingFactsOf, stateOf } from "../../packages/broker/src/core/task-view/index.js";
import { developerTaskView, readsOwnQueue } from "../../packages/broker/src/core-host/app/task-view.js";

const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
const needsYou = (h: Harness, taskId: string) => h.store.update({ key: taskKey(taskId), ops: [change.set("personStop", { at: "2026-11-09T10:00:00.000Z" })] });
const blockOf = async (h: Harness, taskId: string) => queueBlockOf(h.deps, (await readTask(h.deps, taskId))!);

/** The task's workflow moved to a state behind the flow's back, as the run-slot tests do. */
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}

describe("a start that waits for the person's own places", () => {
  it("says all their open tasks wait on them, and names those tasks", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "first stuck");
    const b = await start(h, "second stuck");
    await needsYou(h, a.task.taskId);
    await needsYou(h, b.task.taskId);
    const waiting = await start(h, "has to wait");
    const block = (await blockOf(h, waiting.task.taskId))!;
    expect(block).toMatchObject({ position: 1, reason: "all_need_you", words: "Queued (1st in line). Your 2 open tasks are all waiting on you. Approve, merge or close one and this starts." });
    expect(block.holders.map((holder) => holder.title).sort()).toEqual(["first stuck", "second stuck"]);
    expect(block.holders.every((holder) => holder.needsPerson)).toBe(true);
    // The block is what the list's schema holds.
    expect(DeveloperTaskListQueueSchema.safeParse(block).success).toBe(true);
    // The start's own answer says the same.
    expect(waiting.queued).toMatchObject({ position: 1, words: block.words, why: { reason: "all_need_you", open: 2 } });
  });

  it("says some are running, counts those that wait on the person, and lists the holders that need them first", async () => {
    const h = createHarness({ limits: { member: 3, organization: 20 }, understandFirst: true });
    await h.registerProject();
    await start(h, "running one");
    await start(h, "running two");
    const stuck = await start(h, "stuck one");
    await needsYou(h, stuck.task.taskId);
    const waiting = await start(h, "has to wait");
    const block = (await blockOf(h, waiting.task.taskId))!;
    expect(block.reason).toBe("some_running");
    expect(block.words).toBe("Queued (1st in line). Starts when one of your 2 running tasks finishes, or when you approve, merge or close the one waiting on you.");
    expect(block.holders.map((holder) => [holder.title, holder.needsPerson])).toEqual([["stuck one", true], ["running one", false], ["running two", false]]);
  });

  it("says only that it starts when one of the running tasks finishes when none waits on the person", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, understandFirst: true });
    await h.registerProject();
    await start(h, "running");
    const second = await start(h, "second");
    const third = await start(h, "third");
    expect((await blockOf(h, second.task.taskId))?.words).toBe("Queued (1st in line). Starts when your running task finishes.");
    expect((await blockOf(h, third.task.taskId))).toMatchObject({ position: 2, reason: "some_running", words: "Queued (2nd in line). Starts when your running task finishes." });
  });

  it("caps the holders as the place holders are capped", async () => {
    const h = createHarness({ limits: { member: PLACE_HOLDERS_MAX + 2, organization: 100 }, understandFirst: true });
    await h.registerProject();
    for (let n = 0; n < PLACE_HOLDERS_MAX + 2; n += 1) await start(h, `holder ${String(n)}`);
    const waiting = await start(h, "has to wait");
    const block = (await blockOf(h, waiting.task.taskId))!;
    expect(block.holders).toHaveLength(PLACE_HOLDERS_MAX);
    expect(DeveloperTaskListQueueSchema.safeParse(block).success).toBe(true);
    // The words count every place the person holds, not the holders listed.
    expect(block.words).toBe("Queued (1st in line). Starts when one of your 22 running tasks finishes.");
  });

  it("counts every open task from the counter when the limit is over the holders listed, and says all wait on the person", async () => {
    const total = PLACE_HOLDERS_MAX + 5;
    const h = createHarness({ limits: { member: total, organization: 200 }, understandFirst: true });
    await h.registerProject();
    for (let n = 0; n < total; n += 1) await needsYou(h, (await start(h, `stuck ${String(n)}`)).task.taskId);
    const waiting = await start(h, "has to wait");
    const block = (await blockOf(h, waiting.task.taskId))!;
    expect(block).toMatchObject({ reason: "all_need_you", words: "Queued (1st in line). Your 25 open tasks are all waiting on you. Approve, merge or close one and this starts." });
    expect(block.holders).toHaveLength(PLACE_HOLDERS_MAX);
    expect(block.holders.every((holder) => holder.needsPerson)).toBe(true);
  });
});

describe("a start that waits because the company is full", () => {
  it("says the company limit and that an admin can raise it in Settings", async () => {
    const h = createHarness({ limits: { member: 5, organization: 2 }, understandFirst: true });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    const waiting = await start(h, "company is full");
    const block = (await blockOf(h, waiting.task.taskId))!;
    expect(block).toMatchObject({ position: 1, reason: "company_full", words: "Queued (1st in line). Your company has reached its limit of 2 open tasks; an admin can raise it in Settings." });
    expect(taskStatusText(stateOf(await standingFactsOf(h.deps, (await readTask(h.deps, waiting.task.taskId))!)).status)).toContain("an admin can raise it in Settings");
  });
});

describe("a block exists only for a task that waits", () => {
  it("is absent for a task that started, and for a closed task", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const first = await start(h, "starts");
    const second = await start(h, "waits");
    expect(await blockOf(h, first.task.taskId)).toBeUndefined();
    expect(await blockOf(h, second.task.taskId)).toBeDefined();
    await h.flow.close(h.owner, first.task.taskId);
    // Closing the holder gave its place to the waiting task: it started.
    expect(await blockOf(h, second.task.taskId)).toBeUndefined();
  });
});

describe("a run resumed after its task waited on a person, when the person is full", () => {
  it("carries a block with its place and cause too", async () => {
    const h = createHarness({ limits: { member: 1, organization: 50 }, understandFirst: true, machines: { startingChecks: 0 } });
    await h.registerProject();
    const waiter = await start(h, "will resume");
    await setWorkflow(h, waiter.task.taskId, { stage: "PLAN", state: "BLOCKED", blockReason: "the plan was not in the expected format" });
    await start(h, "holds the place");
    await setWorkflow(h, waiter.task.taskId, { stage: "IMPLEMENT", state: "RUNNING" });
    h.clock.advance(1);
    await h.flow.dispatchOnce({ maxMessages: 1 });
    const block = (await blockOf(h, waiter.task.taskId))!;
    expect(block).toMatchObject({ position: 1, reason: "some_running", words: "Queued (1st in line). Starts when your running task finishes." });
    expect(block.holders.map((holder) => holder.title)).toEqual(["holds the place"]);
  });
});

describe("the task read", () => {
  it("carries the cause for everyone, the owner's sentence only for the owner, and the holders only for the owner", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "first stuck");
    const b = await start(h, "second stuck");
    await needsYou(h, a.task.taskId);
    await needsYou(h, b.task.taskId);
    const waiting = await start(h, "has to wait");
    const record = (await readTask(h.deps, waiting.task.taskId))!;
    const view = await taskViewOf(h.deps, record);
    expect(view.queue).toMatchObject({ position: 1, reason: "all_need_you", words: "Queued (1st in line). Your 2 open tasks are all waiting on you. Approve, merge or close one and this starts." });
    const blobs = {} as never;
    const ownerView = await developerTaskView(record, view, blobs, undefined, undefined, false, readsOwnQueue(record, h.owner.principal));
    // `queue` keeps the shape released clients parse strictly: no cause and no session in it. The cause and the holders with their sessions are fields of their own.
    expect(ownerView["queue"]).toMatchObject({ position: 1, words: view.queue?.words, holding: [{ needsPerson: true }, { needsPerson: true }] });
    expect(ownerView["queue"]).not.toHaveProperty("reason");
    expect((ownerView["queue"] as { holding: Array<Record<string, unknown>> }).holding.every((holder) => !("sessionId" in holder))).toBe(true);
    expect(ownerView["queueReason"]).toBe("all_need_you");
    expect(ownerView["queueHolders"]).toMatchObject([{ needsPerson: true, sessionId: expect.stringMatching(/^ses_[0-9a-f]{20}$/u) as unknown }, { needsPerson: true }]);
    const otherView = await developerTaskView(record, view, blobs, undefined, undefined, true, readsOwnQueue(record, { personId: "someone-else", provider: record.provider }));
    expect(otherView["queue"]).toEqual({ position: 1, words: "Queued (1st in line). The task owner's open tasks are all waiting on them.", aheadOf: [] });
    expect(otherView["queueReason"]).toBe("all_need_you");
    expect(otherView).not.toHaveProperty("queueHolders");
  });

  it("puts the cause in the status line anyone reads", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const stuck = await start(h, "stuck");
    await needsYou(h, stuck.task.taskId);
    const waiting = await start(h, "has to wait");
    const status = stateOf(await standingFactsOf(h.deps, (await readTask(h.deps, waiting.task.taskId))!)).status;
    expect(taskStatusText(status)).toBe("Queued: 1st in line. All the open tasks of the owner are waiting on a person");
    expect(status.next).toBe("Approve, merge or close one of your open tasks and this starts. You can also cancel it.");
  });
});
