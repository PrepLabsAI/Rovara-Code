// Task queue, Opus review fixes (TASK-QUEUE-Q1-REVIEW.md, probes P1 to P4, flipped to the fixed behaviour) and the operator's drain.
import { describe, expect, it } from "vitest";
import { change, type DocumentKey, type TransactItem } from "@agentx/contracts";
import { INSTALL_SLOTS_KEY, companySlotsKey, joinItems, leaveItems, moveItems, slotMarkerKey, slotPartition, takeItems, waitRowKey, type WaitRow } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { hostedMachineCapacity } from "../../packages/broker/src/core-host/machine-capacity.js";
import { readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { NO_MACHINE_IN_TIME } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";

const num = async (h: Harness, key: DocumentKey, field: string): Promise<number> => ((await h.store.get(key))?.[field] as number | undefined) ?? 0;

function world(initial: { company: number; installVcpu?: number; drain?: boolean }) {
  const state = { current: initial };
  const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 }, extra: () => ({ capacity: { limits: async () => ({ ...state.current }) } }) });
  return { h, state };
}
async function start(h: Harness, text: string) {
  const result = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: text });
  const view = await h.flow.get(h.owner, result.task.taskId);
  return { taskId: result.task.taskId, workspaceId: result.task.workspaceId, prepareId: view.operations[0]!.id };
}
const row = (companyId: string): WaitRow => ({ workspaceId: "ws", operationId: "op", companyId, personId: "p", class: "interactive", enqueuedAt: 1, reason: "COMPANY", vcpu: 2, kind: "prepare", companyCap: 20 });

/** Lets `inject` see (and act before) each call of a store method. */
function around<K extends "get" | "query" | "transact">(h: Harness, method: K, before: (...args: unknown[]) => Promise<void>): () => void {
  const store = h.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = store[method]!.bind(store);
  store[method] = async (...args: unknown[]) => { await before(...args); return real(...args); };
  return () => { store[method] = real; };
}

describe("M2: the reconcile reads the counter before the markers", () => {
  it("a take that lands between its counter read and its marker query is never counted out", async () => {
    const { h } = world({ company: 5 });
    await h.registerProject();
    await start(h, "one");
    await h.flow.dispatchOnce();
    const key = companySlotsKey(h.deps.companyId);
    let counterRead = false;
    let taken = false;
    const undoGet = around(h, "get", async (arg) => { const at = arg as DocumentKey; if (at.pk === key.pk && at.sk === key.sk) counterRead = true; });
    const undoQuery = around(h, "query", async (arg) => {
      const request = arg as { pk: string; sk?: { prefix?: string } };
      if (!counterRead || taken || request.pk !== slotPartition(h.deps.companyId) || request.sk?.prefix !== "SLOT#") return;
      taken = true;
      const marker = { workspaceId: "ws-concurrent", operationId: "op-concurrent", companyId: h.deps.companyId, personId: "p", vcpu: 2, state: "running" as const, grantedAt: h.clock.now, seenAt: h.clock.now, waitedSince: h.clock.now };
      await h.store.transact(takeItems({ companyId: h.deps.companyId, marker, companyCap: 5, install: undefined }, { fast: true }));
    });
    const report = await h.flow.machineQueueOnce();
    undoGet(); undoQuery();
    expect(taken).toBe(true);
    expect(report).toMatchObject({ corrected: 0 });
    expect(await h.store.get(slotMarkerKey(h.deps.companyId, "ws-concurrent"))).toBeDefined();
    expect(await num(h, key, "count")).toBe(2);
  });

  it("sets the waiting counter from the wait rows", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.store.update({ key: companySlotsKey(h.deps.companyId), ops: [change.set("waiting", 9)] });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ corrected: 1 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(1);
  });
});

describe("M3: a leave or a grant checks the line it read", () => {
  it("a leave that read the row in the company's line fails once the pump moved it to the install's, and the install's count stays true", async () => {
    const { h } = world({ company: 1 });
    const waiting = row(h.deps.companyId);
    await h.store.transact(joinItems(waiting));
    await h.store.transact(moveItems(waiting, "INSTALL"));
    expect((await h.store.transact(leaveItems(waiting))).applied).toBe(false);
    expect(await h.store.get(waitRowKey(h.deps.companyId, "op"))).toBeDefined();
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
    // Read again, the leave applies and takes the count back down.
    expect((await h.store.transact(leaveItems({ ...waiting, reason: "INSTALL" }))).applied).toBe(true);
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
  });

  it("an install count left above zero with nobody waiting is set from the install's index, so the fast path comes back", async () => {
    const { h } = world({ company: 5 });
    await h.registerProject();
    await h.store.update({ key: INSTALL_SLOTS_KEY, ops: [change.set("blocked", 3), change.set("entityType", "MACHINE_SLOT_COUNT")] });
    await start(h, "one");
    // With the count stuck above zero the start queues although nobody is waiting.
    expect(await h.flow.dispatchOnce()).toMatchObject({ queued: 1, delivered: 0 });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ corrected: 1, granted: 1 });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
    await start(h, "two");
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 2 });
  });
});

describe("M1: the pump ends a run before it takes it out of line", () => {
  it("a run whose end could not be written stays in line and is ended by the next pass", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(6 * 3_600 + 1);
    let failed = false;
    const undo = around(h, "transact", async (arg) => {
      const items = arg as TransactItem[];
      if (!failed && items.some((item) => item.kind === "update" && item.key.sk === `OPERATION#${second.prepareId}`)) { failed = true; throw new Error("store unavailable"); }
    });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ failed: 1, expired: 0 });
    undo();
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeDefined();
    expect((await readOperation(h.deps, second.workspaceId, second.prepareId))!.status).toBe("ACCEPTED");
    expect(await h.flow.machineQueueOnce()).toMatchObject({ expired: 1, failed: 0 });
    expect(await readOperation(h.deps, second.workspaceId, second.prepareId)).toMatchObject({ status: "FAILED", error: NO_MACHINE_IN_TIME });
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("one bad run does not stop the company's pass", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    const first = await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    await h.flow.close(h.owner, first.taskId);
    // The second run's workspace cannot be read this pass.
    const undo = around(h, "get", async (arg) => { if ((arg as DocumentKey).pk.includes(second.workspaceId)) throw new Error("unreadable"); });
    const report = await h.flow.machineQueueOnce();
    undo();
    expect(report).toMatchObject({ failed: 1 });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 1, failed: 0 });
  });
});

describe("M5: the operator's drain", () => {
  it("empties the line in one pass whatever the caps say, and nothing new queues", async () => {
    const { h, state } = world({ company: 1, installVcpu: 2 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    const third = await start(h, "three");
    h.clock.advance(1);
    await h.flow.dispatchOnce({ maxMessages: 3 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(2);
    state.current = { company: 1, installVcpu: 2, drain: true };
    const report = await h.flow.machineQueueOnce();
    expect(report).toMatchObject({ granted: 2, waiting: 2 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
    const fourth = await start(h, "four");
    expect(await h.flow.dispatchOnce({ maxMessages: 4 })).toMatchObject({ delivered: 3 });
    for (const task of [second, third, fourth]) expect((await readWorkspace(h.deps, task.workspaceId))!.machine).toBeDefined();
    expect(await h.flow.machineQueueOnce()).toMatchObject({ waiting: 0 });
  });

  it("after a drain the runs go on with code that has no queue at all", async () => {
    const { h, state } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    state.current = { company: 1, drain: true };
    await h.flow.machineQueueOnce();
    delete (h.deps as { capacity?: unknown }).capacity;
    expect(await h.flow.dispatchOnce()).toMatchObject({ delivered: 1 });
    expect((await readWorkspace(h.deps, second.workspaceId))!.machine).toBeDefined();
  });

  it("is read from the operator's row, and a row it cannot read stops everything rather than granting", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const capacity = hostedMachineCapacity({ get: async () => store.get("row") as never });
    expect(await capacity.limits()).toEqual({ company: 20 });
    store.set("row", { drain: true });
    expect(await capacity.limits()).toEqual({ company: 20, drain: true });
    store.set("row", { installVcpu: 4, drain: false });
    expect(await capacity.limits()).toEqual({ company: 20, installVcpu: 4 });
    store.set("row", { drain: "yes" });
    await expect(capacity.limits()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});
