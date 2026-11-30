// Task queue, slice Q1: the line in front of the worker machine (core/machine-queue). A task always starts at once; what waits is the request for a machine, and it is told in the task's own records.
// Fake adapters only: the in-memory store and queue, the fake worker machines, a clock the test moves.
import { describe, expect, it } from "vitest";
import { MachineError, change, type DocumentStore, type OrgId } from "@agentx/contracts";
import { MemoryQueueService } from "../../packages/broker/src/ports/memory-queue.js";
import { COMPANY_A_ID, COMPANY_B_ID } from "../../packages/testing/src/isolation/two-company.js";
import { INSTALL_SLOTS_KEY, NO_MACHINE_IN_TIME, companySlotsKey, slotMarkerKey, waitRowKey } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { queuePlaceOf } from "../../packages/broker/src/core/machine-queue/queue.js";
import { SLOT_GRACE_MS } from "../../packages/broker/src/core/machine-queue/pump.js";
import { readOperation, recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { sweepPreparations } from "../../packages/broker/src/core/task-flow/prepare-watch.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import type { FakeWorkerMachinesOptions } from "../../packages/broker/src/ports/fake-worker-machines.js";

const A = COMPANY_A_ID as OrgId;
const B = COMPANY_B_ID as OrgId;
const num = async (h: Harness, key: { pk: string; sk: string }, field: string): Promise<number> => ((await h.store.get(key))?.[field] as number | undefined) ?? 0;

interface Caps { company: number; installVcpu?: number }
function caps(initial: Caps): { current: Caps; seam: { limits: () => Promise<Caps> } } {
  const state = { current: initial, seam: { limits: async () => ({ ...state.current }) } };
  return state;
}

function world(initial: Caps, options: { companyId?: OrgId; store?: DocumentStore; machines?: FakeWorkerMachinesOptions } = {}) {
  const limits = caps(initial);
  const h = createHarness({
    ...(options.companyId === undefined ? {} : { companyId: options.companyId }), machines: { startingChecks: 0, ...options.machines }, limits: { member: 50, organization: 100 },
    ...(options.store === undefined ? {} : { backend: (clock: { now: number }) => ({ store: options.store!, queues: new MemoryQueueService({ now: () => clock.now }) }) }),
    extra: () => ({ capacity: limits.seam }),
  });
  return { h, limits };
}

async function begin(h: Harness, text = "Add a retry flag") {
  await h.registerProject();
  const result = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: text });
  const view = await h.flow.get(h.owner, result.task.taskId);
  return { taskId: result.task.taskId, workspaceId: result.task.workspaceId, prepareId: view.operations[0]!.id };
}
const startAnother = async (h: Harness, text: string) => {
  const result = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: text });
  const view = await h.flow.get(h.owner, result.task.taskId);
  return { taskId: result.task.taskId, workspaceId: result.task.workspaceId, prepareId: view.operations[0]!.id };
};
const hasMachine = async (h: Harness, workspaceId: string): Promise<boolean> => (await readWorkspace(h.deps, workspaceId))?.machine !== undefined;
const status = async (h: Harness, task: { workspaceId: string; prepareId: string }): Promise<string> => (await readOperation(h.deps, task.workspaceId, task.prepareId))!.status;

describe("a start under every cap", () => {
  it("gets its machine at once, holds one slot, and never waits", async () => {
    const { h } = world({ company: 3, installVcpu: 10 });
    const task = await begin(h);
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(await hasMachine(h, task.workspaceId)).toBe(true);
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
    expect(await num(h, INSTALL_SLOTS_KEY, "vcpu")).toBe(2);
    expect(await h.store.get(waitRowKey(h.deps.companyId, task.prepareId))).toBeUndefined();
    expect(await queuePlaceOf(h.deps, task.prepareId)).toBeUndefined();
  });

  it("a company whose cap is zero runs nothing: even its first start waits", async () => {
    const { h } = world({ company: 0 });
    const task = await begin(h);
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1, delivered: 0 });
    expect(await hasMachine(h, task.workspaceId)).toBe(false);
    expect(await queuePlaceOf(h.deps, task.prepareId)).toMatchObject({ reason: "COMPANY", running: 0, maximum: 0 });
  });

  it("an install whose vCPU cap is below one machine runs nothing", async () => {
    const { h } = world({ company: 5, installVcpu: 1 });
    await begin(h);
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1, delivered: 0 });
  });

  it("a flow with no queue configured starts every machine at once, as it always did", async () => {
    const h = createHarness({ machines: { startingChecks: 0 } });
    await h.registerProject();
    for (const text of ["a", "b", "c"]) await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: text });
    expect(await h.flow.dispatchOnce({ maxMessages: 3 })).toMatchObject({ delivered: 3 });
    expect(await h.flow.machineQueueOnce()).toEqual({ skipped: "no_capacity_seam" });
  });
});

describe("a start past the company's cap", () => {
  it("is put in line with its place and the cap that holds it, its message acknowledged, and no machine started for it", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    const third = await startAnother(h, "third");
    // The runs ask for a machine one after another, a moment apart.
    const reports = [];
    for (let run = 0; run < 3; run += 1) { reports.push(await h.flow.dispatchOnce({ maxMessages: 1 })); h.clock.advance(1); }
    expect(reports[0]).toMatchObject({ delivered: 1 });
    expect(reports[1]).toMatchObject({ queued: 1, retried: 0 });
    expect(reports[2]).toMatchObject({ queued: 1, retried: 0 });
    expect(await hasMachine(h, first.workspaceId)).toBe(true);
    expect(await hasMachine(h, second.workspaceId)).toBe(false);
    expect(await hasMachine(h, third.workspaceId)).toBe(false);
    expect(await queuePlaceOf(h.deps, second.prepareId)).toMatchObject({ position: 1, reason: "COMPANY", running: 1, maximum: 1 });
    expect(await queuePlaceOf(h.deps, third.prepareId)).toMatchObject({ position: 2, reason: "COMPANY" });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(2);
    // The messages were acknowledged: waiting spends none of the run's receives, and nothing comes back by itself.
    h.clock.advance(3_600);
    expect(await h.flow.dispatchOnce({ maxMessages: 3 })).toMatchObject({ received: 0 });
    expect(await status(h, second)).toBe("ACCEPTED");
  });

  it("a run that is told the same message twice joins the line once", async () => {
    const { h } = world({ company: 1 });
    await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    const queue = await h.queues.queue("task-dispatch");
    await queue.enqueue({ body: { v: 1, companyId: h.deps.companyId, workspaceId: second.workspaceId, operationId: second.prepareId } });
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(1);
  });

  it("gets its machine when a slot frees: the pump grants it and its dispatch message is sent again", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.flow.close(h.owner, first.taskId);
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(0);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 1, waiting: 1 });
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect((await h.store.get(slotMarkerKey(h.deps.companyId, second.workspaceId)))?.["state"]).toBe("granted");
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(await hasMachine(h, second.workspaceId)).toBe(true);
    expect((await h.store.get(slotMarkerKey(h.deps.companyId, second.workspaceId)))?.["state"]).toBe("running");
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("a later start never jumps ahead of a run that is already waiting, even when a slot has just freed", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.flow.close(h.owner, first.taskId);
    // The slot is free and the pump has not run; a new start arrives a moment later.
    h.clock.advance(1);
    const late = await startAnother(h, "late");
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1, delivered: 0 });
    expect(await hasMachine(h, late.workspaceId)).toBe(false);
    await h.flow.machineQueueOnce();
    expect(await h.store.get(slotMarkerKey(h.deps.companyId, second.workspaceId))).toBeDefined();
    expect(await h.store.get(slotMarkerKey(h.deps.companyId, late.workspaceId))).toBeUndefined();
  });

  it("a task closed while it waits leaves the line and is never granted", async () => {
    const { h } = world({ company: 1 });
    await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.flow.close(h.owner, second.taskId);
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 0, waiting: 0 });
  });

  it("a run that waits its whole time ends with words for the person, and leaves the line", async () => {
    const { h } = world({ company: 1 });
    await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(6 * 3_600 + 1);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ expired: 1 });
    expect(await readOperation(h.deps, second.workspaceId, second.prepareId)).toMatchObject({ status: "FAILED", error: NO_MACHINE_IN_TIME });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("the clock of a waiting preparation starts at its grant, not at its start", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(55 * 60);
    await sweepPreparations(h.deps, {});
    expect(await status(h, second)).toBe("ACCEPTED");
    await h.flow.close(h.owner, first.taskId);
    await h.flow.machineQueueOnce();
    h.clock.advance(40 * 60);
    await sweepPreparations(h.deps, {});
    expect(await status(h, second)).toBe("ACCEPTED");
    h.clock.advance(11 * 60);
    await sweepPreparations(h.deps, {});
    expect(await status(h, second)).toBe("FAILED");
  });
});

describe("the install's room", () => {
  it("holds a start when the install's vCPUs are used, whatever the company's own cap says", async () => {
    const { h } = world({ company: 10, installVcpu: 2 });
    await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    expect(await queuePlaceOf(h.deps, second.prepareId)).toMatchObject({ position: 1, reason: "INSTALL" });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
    expect((await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))?.["dispatchDuePk"]).toBe("MACHINE_WAIT#INSTALL");
  });

  it("raising the cap lets the pump grant the waiting run", async () => {
    const { h, limits } = world({ company: 10, installVcpu: 2 });
    await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    limits.current = { company: 10, installVcpu: 4 };
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 1 });
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(await hasMachine(h, second.workspaceId)).toBe(true);
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
  });

  it("lowering a cap below what runs stops nothing and grants nothing until the count falls", async () => {
    const { h, limits } = world({ company: 3 });
    const first = await begin(h);
    await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    limits.current = { company: 1 };
    const third = await startAnother(h, "third");
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1 });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 0 });
    expect(await hasMachine(h, first.workspaceId)).toBe(true);
    expect(await hasMachine(h, third.workspaceId)).toBe(false);
  });

  it("shares the install's last room by each company's share of its own cap, not by who asked first", async () => {
    const left = world({ company: 3, installVcpu: 4 }, { companyId: A });
    const right = world({ company: 3, installVcpu: 4 }, { companyId: B, store: left.h.store });
    const a1 = await begin(left.h);
    const a2 = await startAnother(left.h, "a2");
    await left.h.flow.dispatchOnce({ maxMessages: 2 });
    expect(await hasMachine(left.h, a2.workspaceId)).toBe(true);
    const a3 = await startAnother(left.h, "a3");
    left.h.clock.advance(5);
    await left.h.flow.dispatchOnce();
    right.h.clock.now = left.h.clock.now;
    const b1 = await begin(right.h, "b1");
    await right.h.flow.dispatchOnce();
    expect(await queuePlaceOf(right.h.deps, b1.prepareId)).toMatchObject({ reason: "INSTALL" });
    // One machine ends; the older run is company A's, but company B runs nothing.
    await left.h.flow.close(left.h.owner, a1.taskId);
    expect(await left.h.flow.machineQueueOnce()).toMatchObject({ granted: 0 });
    expect(await right.h.flow.machineQueueOnce()).toMatchObject({ granted: 1 });
    expect(await right.h.store.get(slotMarkerKey(B, b1.workspaceId))).toBeDefined();
    expect(await left.h.store.get(slotMarkerKey(A, a3.workspaceId))).toBeUndefined();
  });
});

describe("a machine the provider could not give", () => {
  /** EC2 has no machine to give; the returned function gives it back. */
  const noCapacity = (h: Harness): (() => void) => {
    const original = h.machines.start.bind(h.machines);
    h.machines.start = async () => { throw new MachineError("unavailable", "no capacity", "capacity"); };
    return () => { h.machines.start = original; };
  };

  it("goes back in line at its own place, not failed, and holds the install's cap down for a few minutes", async () => {
    const { h } = world({ company: 5 });
    const first = await begin(h);
    h.clock.advance(5);
    const second = await startAnother(h, "second");
    const placedAt = Date.parse((await readOperation(h.deps, first.workspaceId, first.prepareId))!.createdAt);
    const restore = noCapacity(h);
    expect(await h.flow.dispatchOnce({ maxMessages: 2 })).toMatchObject({ queued: 2, failed: 0, retried: 0 });
    const row = await h.store.get(waitRowKey(h.deps.companyId, first.prepareId));
    expect(row).toMatchObject({ reason: "AWS_CAPACITY" });
    expect(row?.["enqueuedAt"] as number).toBeGreaterThanOrEqual(placedAt);
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(0);
    expect((await h.store.get(INSTALL_SLOTS_KEY))?.["holdUntil"]).toBeGreaterThan(h.clock.now);
    // The pump grants nothing while the hold lasts, then grants in the order they asked once EC2 has room again.
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 0, waiting: 2 });
    restore();
    h.clock.advance(121);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 2 });
    expect(await h.flow.dispatchOnce({ maxMessages: 2 })).toMatchObject({ delivered: 2 });
    expect(await status(h, second)).not.toBe("FAILED");
    expect(await hasMachine(h, first.workspaceId)).toBe(true);
  });

  it("a run that waited keeps its first time when it goes back in line", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    const enqueued = (await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))?.["enqueuedAt"];
    await h.flow.close(h.owner, first.taskId);
    await h.flow.machineQueueOnce();
    noCapacity(h);
    h.clock.advance(60);
    await h.flow.dispatchOnce();
    expect((await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))?.["enqueuedAt"]).toBe(enqueued);
  });
});

describe("keeping the ledger true", () => {
  it("gives back the slot of a machine that stopped (the idle reaper) once the grace has passed, and not before", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    await h.flow.dispatchOnce();
    const machineId = (await readWorkspace(h.deps, first.workspaceId))!.machine!.machineId;
    await h.machines.stop(machineId);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ reclaimed: 0 });
    h.clock.advance(SLOT_GRACE_MS / 1_000 + 1);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ reclaimed: 1 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(0);
    expect(await num(h, INSTALL_SLOTS_KEY, "vcpu")).toBe(0);
  });

  it("keeps the slot of a machine that still runs", async () => {
    const { h } = world({ company: 1 });
    await begin(h);
    await h.flow.dispatchOnce();
    h.clock.advance(SLOT_GRACE_MS / 1_000 + 1);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ reclaimed: 0 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
  });

  it("a stopped machine's next step asks for a slot again, and waits when the company filled up meanwhile", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    await h.flow.dispatchOnce();
    await h.machines.stop((await readWorkspace(h.deps, first.workspaceId))!.machine!.machineId);
    h.clock.advance(SLOT_GRACE_MS / 1_000 + 1);
    await h.flow.machineQueueOnce();
    const second = await startAnother(h, "second");
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect(await h.store.get(slotMarkerKey(h.deps.companyId, second.workspaceId))).toBeDefined();
    expect(await h.store.get(slotMarkerKey(h.deps.companyId, first.workspaceId))).toBeUndefined();
  });

  it("one company's pass never reads or changes another company's slots or line", async () => {
    const left = world({ company: 1 }, { companyId: A });
    const right = world({ company: 1 }, { companyId: B, store: left.h.store });
    await begin(left.h);
    const b1 = await begin(right.h, "b1");
    await right.h.flow.dispatchOnce();
    await right.h.machines.stop((await readWorkspace(right.h.deps, b1.workspaceId))!.machine!.machineId);
    const b2 = await startAnother(right.h, "b2");
    await right.h.flow.dispatchOnce();
    left.h.clock.advance(SLOT_GRACE_MS / 1_000 + 1);
    expect(await left.h.flow.machineQueueOnce()).toMatchObject({ reclaimed: 0, granted: 0, waiting: 0 });
    expect(await left.h.store.get(slotMarkerKey(B, b1.workspaceId))).toBeDefined();
    expect(await left.h.store.get(waitRowKey(B, b2.prepareId))).toBeDefined();
    right.h.clock.now = left.h.clock.now;
    expect(await right.h.flow.machineQueueOnce()).toMatchObject({ reclaimed: 1, granted: 1 });
  });

  it("sets a drifted counter right from the markers, and says so", async () => {
    const { h } = world({ company: 3 });
    await begin(h);
    await h.flow.dispatchOnce();
    await h.store.update({ key: companySlotsKey(h.deps.companyId), ops: [change.set("count", 9), change.set("vcpu", 18)] });
    await h.store.update({ key: INSTALL_SLOTS_KEY, ops: [change.set("vcpu", 18)] });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ corrected: 1 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
    expect(await num(h, INSTALL_SLOTS_KEY, "vcpu")).toBe(2);
  });

  it("a granted slot whose run ended before it could use it goes back at once, with the run", async () => {
    const { h } = world({ company: 1 });
    const first = await begin(h);
    const second = await startAnother(h, "second");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.flow.close(h.owner, first.taskId);
    await h.flow.machineQueueOnce();
    // The run is ended (a person stopped it) before its dispatch message is handled.
    const op = (await readOperation(h.deps, second.workspaceId, second.prepareId))!;
    await recordOperationResult(h.deps, { workspaceId: second.workspaceId, operationId: second.prepareId, fence: op.fence, status: "FAILED", error: "stopped" });
    await h.flow.dispatchOnce();
    h.clock.advance(SLOT_GRACE_MS / 1_000 + 1);
    await h.flow.machineQueueOnce();
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(0);
  });
});
