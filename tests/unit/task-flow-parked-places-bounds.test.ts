// What bounds a person who parks and resumes tasks (G1204-81): at most 25 parked tasks, a place counted once under races, and the machine queue (not the open-task count) deciding how many machines run when parked tasks resume together.
import { describe, expect, it } from "vitest";
import { change, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { PARKED_PER_PERSON_MAX, parkedRowKey, syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { companySlotsKey } from "../../packages/broker/src/core/machine-queue/ledger.js";

const MEMBER = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" };
const counter = async (h: Harness): Promise<number | undefined> => (await h.store.get(MEMBER))?.count as number | undefined;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
const blocked = { stage: "PLAN", state: "BLOCKED", blockReason: "the plan was not in the expected format" };
const running = { stage: "IMPLEMENT", state: "RUNNING" };

describe("parked tasks are capped per person", () => {
  it(`parks at most ${String(PARKED_PER_PERSON_MAX)} tasks; the rest that wait on a person keep their places`, async () => {
    const total = PARKED_PER_PERSON_MAX + 3;
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const ids: string[] = [];
    for (let n = 0; n < total; n += 1) ids.push((await start(h, `task ${String(n)}`)).task.taskId);
    for (const id of ids) await setWorkflow(h, id, blocked);
    const charge = (await readTask(h.deps, ids[0]!))!.charge;
    expect(await syncParkedPlaces(h.deps, charge)).toBe(PARKED_PER_PERSON_MAX);
    expect(await counter(h)).toBe(total - PARKED_PER_PERSON_MAX);
    // A second pass parks no more, and a task closed from the parked set frees room for one of the held ones.
    expect(await syncParkedPlaces(h.deps, charge)).toBe(0);
    const parkedIds: string[] = [];
    for (const id of ids) if ((await readTask(h.deps, id))?.placeParkedAt !== undefined) parkedIds.push(id);
    expect(parkedIds).toHaveLength(PARKED_PER_PERSON_MAX);
    await h.flow.close(h.owner, parkedIds[0]!);
    expect(await syncParkedPlaces(h.deps, charge)).toBe(1);
    expect(await counter(h)).toBe(total - PARKED_PER_PERSON_MAX - 1);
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
    await Promise.all([1, 2, 3, 4].map(() => syncParkedPlaces(h.deps, charge)));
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

describe("what runs at once is bounded by the machine queue, not by the open-task count", () => {
  it("parked tasks that resume together take their places (none refused) but only the company's machines start; the rest wait in line", async () => {
    const company = 1;
    const h = createHarness({
      limits: { member: 2, organization: 20 }, understandFirst: true, machines: { startingChecks: 0 },
      extra: () => ({ capacity: { limits: async () => ({ company }) } }),
    });
    await h.registerProject();
    const first = await start(h, "first");
    const second = await start(h, "second");
    for (const id of [first.task.taskId, second.task.taskId]) await setWorkflow(h, id, blocked);
    // Two new starts are let in on the places the parked tasks gave back: four open tasks on a limit of two.
    const third = await start(h, "third");
    const fourth = await start(h, "fourth");
    expect(third.queued).toBeUndefined();
    expect(fourth.queued).toBeUndefined();
    for (const id of [first.task.taskId, second.task.taskId]) await setWorkflow(h, id, running);
    const charge = (await readTask(h.deps, first.task.taskId))!.charge;
    await syncParkedPlaces(h.deps, charge);
    expect(await counter(h)).toBe(4);
    // Every run asks the machine queue for a slot: with a cap of one machine, one starts and three wait.
    expect(await h.flow.dispatchOnce({ maxMessages: 4 })).toMatchObject({ delivered: 1, queued: 3 });
    expect(((await h.store.get(companySlotsKey(h.deps.companyId)))?.["count"] as number | undefined) ?? 0).toBe(1);
  });
});
