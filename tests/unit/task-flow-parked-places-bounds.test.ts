// What bounds a person who parks and resumes tasks (G1204-81): a task that waits on a person ALWAYS gives its place back (no cap on how many may), what is bounded is the volumes parked tasks keep (task-flow-parked-volumes.test.ts), a place is counted once under races, and the machine queue (not the open-task count) decides how many machines run when parked tasks resume together.
import { describe, expect, it } from "vitest";
import { change, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { PARKED_VOLUMES_MAX, parkedRowKey, syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { placeForResume } from "../../packages/broker/src/core/task-flow/resume-line.js";
import { readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import { releaseFinishedPlace } from "../../packages/broker/src/core/task-flow/finished-slots.js";
import type { TransactItem } from "@agentx/contracts";
import { companySlotsKey } from "../../packages/broker/src/core/machine-queue/ledger.js";

const MEMBER = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" };
const counter = async (h: Harness): Promise<number | undefined> => (await h.store.get(MEMBER))?.count as number | undefined;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
/** The run the task is waiting to dispatch (its first one): what the dispatch asks `placeForResume` about. */
const runOf = async (h: Harness, taskId: string) => {
  const task = (await readTask(h.deps, taskId))!;
  return (await readOperation(h.deps, task.workspaceId, (await h.flow.get(h.owner, taskId)).operations[0]!.id))!;
};
const blocked = { stage: "PLAN", state: "BLOCKED", blockReason: "the plan was not in the expected format" };
const running = { stage: "IMPLEMENT", state: "RUNNING" };

describe("every task that waits on a person is parked, however many are parked", () => {
  it(`parks past ${String(PARKED_VOLUMES_MAX)} tasks too: no waiting task keeps its place, so a new start is never queued behind them`, async () => {
    const total = PARKED_VOLUMES_MAX + 5;
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const ids: string[] = [];
    for (let n = 0; n < total; n += 1) ids.push((await start(h, `task ${String(n)}`)).task.taskId);
    for (const id of ids) await setWorkflow(h, id, blocked);
    const charge = (await readTask(h.deps, ids[0]!))!.charge;
    // Every one of them gives its place back: the old cap left the ones past 25 holding places, silently.
    expect(await syncParkedPlaces(h.deps, charge)).toBe(total);
    expect(await counter(h)).toBe(0);
    expect(await syncParkedPlaces(h.deps, charge)).toBe(0);
    for (const id of ids) expect((await readTask(h.deps, id))?.placeParkedAt, id).toBeDefined();
    // A task closed from the parked set leaves nothing to give back twice.
    await h.flow.close(h.owner, ids[0]!);
    expect(await syncParkedPlaces(h.deps, charge)).toBe(0);
    expect(await counter(h)).toBe(0);
  });

  it("30 tasks wait on a person with a limit of 20 each: a new start begins at once and the count is exact (the beta case)", async () => {
    const h = createHarness({ limits: { member: 20, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const waiting: string[] = [];
    for (let n = 0; n < 30; n += 1) {
      const started = await start(h, `waiting ${String(n)}`);
      expect(started.queued, `waiting task ${String(n)} starts at once`).toBeUndefined();
      await setWorkflow(h, started.task.taskId, blocked);
      await syncParkedPlaces(h.deps, (await readTask(h.deps, started.task.taskId))!.charge);
      waiting.push(started.task.taskId);
    }
    expect(await counter(h)).toBe(0);
    const fresh = await start(h, "a new task while thirty wait");
    expect(fresh.queued, "it is not queued behind the waiting tasks").toBeUndefined();
    expect((await readTask(h.deps, fresh.task.taskId))?.queued).toBeUndefined();
    expect(await counter(h)).toBe(1);
    expect(await h.store.get({ pk: MEMBER.pk, sk: `TASK#${fresh.task.taskId}` })).toBeDefined();
    // The company's counter is the same count: the thirty hold no place in it either.
    expect((await h.store.get((await readTask(h.deps, fresh.task.taskId))!.charge.organization))?.["count"]).toBe(1);
    for (const id of waiting) expect((await readTask(h.deps, id))?.closedAt, "they stay open and visible").toBeUndefined();
  });
});

describe("a place is counted once, whatever order the moves come in", () => {
  it("passes made at the same moment park one task once and take no place twice", async () => {
    const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "parked at once");
    await start(h, "stays");
    await setWorkflow(h, a.task.taskId, blocked);
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    const freed = await Promise.all([1, 2, 3, 4].map(() => syncParkedPlaces(h.deps, charge)));
    expect(freed.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(await counter(h)).toBe(1);
    await setWorkflow(h, a.task.taskId, running);
    // The place is taken when the run asks for it (a pass of the count does not take it), once, however many ask at the same moment.
    await Promise.all([1, 2, 3, 4].map(() => syncParkedPlaces(h.deps, charge)));
    expect(await counter(h)).toBe(1);
    const answers = await Promise.all([1, 2, 3, 4].map(async () => placeForResume(h.deps, await runOf(h, a.task.taskId))));
    expect(answers).toEqual(["go", "go", "go", "go"]);
    expect(await counter(h)).toBe(2);
    expect(await h.store.get(parkedRowKey(charge, a.task.taskId))).toBeUndefined();
  });

  it("a close racing the parking leaves the count at zero, never below", async () => {
    const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "closing while parking");
    await setWorkflow(h, a.task.taskId, blocked);
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    await Promise.all([syncParkedPlaces(h.deps, charge), h.flow.close(h.owner, a.task.taskId).catch(() => undefined)]);
    await h.flow.close(h.owner, a.task.taskId).catch(() => undefined);
    await syncParkedPlaces(h.deps, charge);
    expect((await readTask(h.deps, a.task.taskId))?.closedAt).toBeDefined();
    expect(await counter(h)).toBe(0);
    expect(await h.store.get(parkedRowKey(charge, a.task.taskId))).toBeUndefined();
  });

  it("a parked task whose work ends (merged) does not give a place back again, and its parked row goes", async () => {
    const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "waits for merge");
    await start(h, "stays");
    await setWorkflow(h, a.task.taskId, { stage: "WAIT_FOR_MERGE", state: "WAITING" });
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    await syncParkedPlaces(h.deps, charge);
    expect(await counter(h)).toBe(1);
    await setWorkflow(h, a.task.taskId, { stage: "MERGED", state: "COMPLETE", outcome: "MERGED" });
    await syncParkedPlaces(h.deps, charge);
    expect(await counter(h)).toBe(1);
    expect(await h.store.get(parkedRowKey(charge, a.task.taskId))).toBeUndefined();
  });
});

/** Runs `between` once, just before the first transaction `matches` picks goes to the store: the other move lands between that write's read and its commit. */
function interleave(h: Harness, matches: (items: readonly TransactItem[]) => boolean, between: () => Promise<void>): void {
  const original = h.store.transact.bind(h.store);
  let fired = false;
  h.store.transact = async (items) => {
    if (!fired && matches(items)) { fired = true; await between(); }
    return original(items);
  };
}
const touches = (items: readonly TransactItem[], key: { pk: string; sk: string }, word: string): boolean => items.some((item) => "key" in item && item.key.pk === key.pk && item.key.sk === key.sk && JSON.stringify(item).includes(word));

describe("a resume racing a close or the end of the work takes no place it keeps for ever", () => {
  it("a close read while the task was parked, committed after it resumed into a place, does not leave that place held", async () => {
    const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "resumes while closing");
    await setWorkflow(h, a.task.taskId, blocked);
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    await syncParkedPlaces(h.deps, charge);
    expect(await counter(h)).toBe(0);
    await setWorkflow(h, a.task.taskId, running);
    // The close has read "no marker" (parked); a start's pass takes the place back before the close commits.
    interleave(h, (items) => touches(items, taskKey(a.task.taskId), "closedAt"), async () => { await syncParkedPlaces(h.deps, charge); });
    await h.flow.close(h.owner, a.task.taskId);
    expect((await readTask(h.deps, a.task.taskId))?.closedAt).toBeDefined();
    expect(await counter(h)).toBe(0);
    expect(await h.store.get({ pk: MEMBER.pk, sk: `TASK#${a.task.taskId}` })).toBeUndefined();
  });

  it("a resume read before the work ended, committed after it ended, takes no place for the ended task", async () => {
    const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "ends while resuming");
    await setWorkflow(h, a.task.taskId, { stage: "WAIT_FOR_MERGE", state: "WAITING" });
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    await syncParkedPlaces(h.deps, charge);
    await setWorkflow(h, a.task.taskId, running);
    const run = await runOf(h, a.task.taskId);
    // The run judged the task resumed; before its take commits, the work ends (merged) and the finish finds no place to give back.
    interleave(h, (items) => touches(items, parkedRowKey(charge, a.task.taskId), "delete") && items.length > 1, async () => {
      await setWorkflow(h, a.task.taskId, { stage: "MERGED", state: "COMPLETE", outcome: "MERGED" });
      expect(await releaseFinishedPlace(h.deps, a.task.taskId)).toBe(false);
    });
    expect(await placeForResume(h.deps, run)).toBe("go");
    await syncParkedPlaces(h.deps, charge);
    expect(await counter(h)).toBe(0);
    expect(await h.store.get({ pk: MEMBER.pk, sk: `TASK#${a.task.taskId}` })).toBeUndefined();
    expect(await h.store.get(parkedRowKey(charge, a.task.taskId))).toBeUndefined();
    expect((await readTask(h.deps, a.task.taskId))?.placeWaiting).toBeUndefined();
  });
});

describe("what runs at once is bounded by the open-task limit and the machine queue", () => {
  it("parked tasks that resume together are none refused: they wait in line for a place, and of the runs that hold one only the company's machines start", async () => {
    const company = 1;
    const h = createHarness({
      limits: { member: 2, organization: 20 }, understandFirst: true, machines: { startingChecks: 0 },
      extra: () => ({ capacity: { limits: async () => ({ company }) } }),
    });
    await h.registerProject();
    const first = await start(h, "first");
    const second = await start(h, "second");
    for (const id of [first.task.taskId, second.task.taskId]) await setWorkflow(h, id, blocked);
    // Two new starts are let in on the places the parked tasks gave back.
    const third = await start(h, "third");
    const fourth = await start(h, "fourth");
    expect(third.queued).toBeUndefined();
    expect(fourth.queued).toBeUndefined();
    for (const id of [first.task.taskId, second.task.taskId]) await setWorkflow(h, id, running);
    // The two resumed runs find the person full: they wait in line for a place (the count never stands above the limit). The other two ask the machine queue: with a cap of one machine, one starts and one waits.
    expect(await h.flow.dispatchOnce({ maxMessages: 4 })).toMatchObject({ delivered: 1, queued: 3 });
    expect(await counter(h)).toBe(2);
    expect(((await h.store.get(companySlotsKey(h.deps.companyId)))?.["count"] as number | undefined) ?? 0).toBe(1);
  });
});
