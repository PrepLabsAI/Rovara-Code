// Task queue, Opus review fixes (TASK-QUEUE-Q1-REVIEW.md, probes P1 to P4, flipped to the fixed behaviour) and the operator's drain.
import { describe, expect, it } from "vitest";
import { WORKFLOW_DISPATCH_DUE_INDEX, change, queryAll, type DocumentKey, type TransactItem } from "@agentx/contracts";
import { INSTALL_SLOTS_KEY, claimItems, companySlotsKey, grantable, joinItems, leaveItems, markerOf, moveItems, slotMarkerKey, slotPartition, takeItems, waitPartition, waitRowKey, waitRowOf, type WaitRow } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { hostedMachineCapacity } from "../../packages/broker/src/core-host/machine-capacity.js";
import { readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { NO_MACHINE_IN_TIME } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { queuePlaceOf } from "../../packages/broker/src/core/machine-queue/queue.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";

describe("SF-1: a close that races an expiry claim does not take the counts down twice", () => {
  it("a close whose read of the row is older than a claim fails and is read again, so waiting is taken down once", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    const one = await start(h, "one");
    h.clock.advance(1);
    const two = await start(h, "two");
    h.clock.advance(1);
    const three = await start(h, "three");
    h.clock.advance(1);
    await h.flow.dispatchOnce({ maxMessages: 3 });
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(2);
    const waiting = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, two.prepareId)))!;
    // A pump pass claims run two between the close's read of the row and the close's commit.
    let fired = false;
    const undo = around(h, "transact", async (arg) => {
      const items = arg as TransactItem[];
      if (fired || !items.some((item) => item.kind === "delete" && item.key.sk === waitRowKey(h.deps.companyId, two.prepareId).sk)) return;
      fired = true;
      expect((await h.store.transact(claimItems(waiting, h.clock.now))).applied).toBe(true);
    });
    await h.flow.close(h.owner, two.taskId);
    undo();
    expect(fired).toBe(true);
    expect(waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, two.prepareId)))).toBeUndefined();
    // Run three still waits, and the count says so.
    expect(waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, three.prepareId)))).toBeDefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(1);
    // Run one ends: a brand-new run does not jump run three.
    await h.flow.close(h.owner, one.taskId);
    h.clock.advance(1);
    const four = await start(h, "four");
    await h.flow.dispatchOnce({ maxMessages: 5 });
    await h.flow.machineQueueOnce();
    const holders = (await queryAll(h.store, { pk: slotPartition(h.deps.companyId) })).filter((item) => String(item["sk"]).startsWith("SLOT#")).map((item) => item["operationId"]);
    expect(holders).toEqual([three.prepareId]);
    expect(holders).not.toContain(four.prepareId);
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
  });

  it("an unclaimed leave is refused once the row is claimed, and a leave of the claimed row deletes only the row", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const two = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    const waiting = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, two.prepareId)))!;
    expect((await h.store.transact(claimItems(waiting, h.clock.now))).applied).toBe(true);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    expect((await h.store.transact(leaveItems(waiting))).applied).toBe(false);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    const claimed = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, two.prepareId)))!;
    expect((await h.store.transact(leaveItems(claimed))).applied).toBe(true);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });
});

const num = async (h: Harness, key: DocumentKey, field: string): Promise<number> => ((await h.store.get(key))?.[field] as number | undefined) ?? 0;

function world(initial: { company: number; installVcpu?: number; drain?: boolean }) {
  const state = { current: initial };
  const logs: Array<Record<string, unknown>> = [];
  const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 }, extra: () => ({ capacity: { limits: async () => ({ ...state.current }) }, log: (entry) => { logs.push(entry); } }) });
  return { h, state, logs };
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

describe("SF-A: an expiry never ends a run another pass just granted", () => {
  /** Waits for the second run's operation reads; `onRead` runs just before the read number `at` and may grant the row from "another pass". */
  async function raced(at: number) {
    const { h, logs } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    const waiting = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))!;
    h.clock.advance(6 * 3_600 + 1);
    const opKey = (await workspaceKeys(h.deps, second.workspaceId)).operationKey(second.prepareId);
    let reads = 0;
    let grant: boolean | undefined;
    const undo = around(h, "get", async (arg) => {
      const key = arg as DocumentKey;
      if (key.pk !== opKey.pk || key.sk !== opKey.sk) return;
      reads += 1;
      if (reads !== at || grant !== undefined) return;
      // An overlapping pass (its clock just under the 6 hour edge) grants the row.
      const marker = { workspaceId: waiting.workspaceId, operationId: waiting.operationId, companyId: waiting.companyId, personId: waiting.personId, vcpu: 2, state: "granted" as const, grantedAt: h.clock.now, seenAt: h.clock.now, waitedSince: waiting.enqueuedAt };
      const result = await h.store.transact([...takeItems({ companyId: waiting.companyId, marker, companyCap: 1, install: undefined }, { fast: false, fromWait: waiting, unlimited: true }), { kind: "delete", key: waitRowKey(waiting.companyId, waiting.operationId), condition: grantable(waiting) }] as TransactItem[]).catch(() => ({ applied: false }));
      grant = result.applied;
    });
    const report = await h.flow.machineQueueOnce();
    undo();
    return { h, second, report, grant, logs };
  }
  const marker = async (h: Harness, workspaceId: string) => markerOf(await h.store.get(slotMarkerKey(h.deps.companyId, workspaceId)));

  it("a grant that lands before the expiry claims the row leaves the granted run alone", async () => {
    const { h, second, report, grant, logs } = await raced(1);
    expect(grant).toBe(true);
    // The claim lost the race: one structured event, ids only.
    expect(logs.filter((entry) => entry["event"] === "machine_queue.expire_lost")).toEqual([expect.objectContaining({ operationId: second.prepareId, workspaceId: second.workspaceId })]);
    expect((await readOperation(h.deps, second.workspaceId, second.prepareId))!.status).toBe("ACCEPTED");
    expect(report).toMatchObject({ expired: 0, failed: 0 });
    expect((await marker(h, second.workspaceId))?.state).toBe("granted");
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
  });

  it("a grant that tries after the expiry claimed the row is refused, and the run is ended with no slot", async () => {
    const { h, second, report, grant } = await raced(2);
    expect(grant).toBe(false);
    expect(report).toMatchObject({ expired: 1, failed: 0 });
    expect((await readOperation(h.deps, second.workspaceId, second.prepareId))).toMatchObject({ status: "FAILED", error: NO_MACHINE_IN_TIME });
    expect(await marker(h, second.workspaceId)).toBeUndefined();
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "count")).toBe(1);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("a claimed row whose end failed is not granted, and the next pass ends it", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    const first = await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(6 * 3_600 + 1);
    let failed = false;
    const undo = around(h, "transact", async (arg) => {
      if (!failed && (arg as TransactItem[]).some((item) => item.kind === "update" && item.key.sk === `OPERATION#${second.prepareId}`)) { failed = true; throw new Error("store unavailable"); }
    });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ failed: 1, expired: 0 });
    undo();
    // Room appears, but the claimed row is not granted: the next pass ends it instead.
    await h.flow.close(h.owner, first.taskId);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ expired: 1, granted: 0, failed: 0 });
    expect((await readOperation(h.deps, second.workspaceId, second.prepareId))!.status).toBe("FAILED");
    expect(await marker(h, second.workspaceId)).toBeUndefined();
  });
});

describe("SF-B: the install's blocked count and the index's lag", () => {
  /** Makes the install-wide index answer as if it had not caught up: no rows. */
  function laggingIndex(h: Harness): () => void {
    const store = h.store as unknown as { queryIndex: (...args: unknown[]) => Promise<unknown> };
    const real = store.queryIndex.bind(store);
    store.queryIndex = async (...args: unknown[]) => {
      const request = args[0] as { index?: string };
      return request.index === WORKFLOW_DISPATCH_DUE_INDEX.name ? { items: [] } : real(...args);
    };
    return () => { store.queryIndex = real; };
  }

  it("this company's own waiting rows are counted from its partition, so an index that lags does not undercount them", async () => {
    const { h } = world({ company: 5, installVcpu: 2 });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
    const undo = laggingIndex(h);
    const report = await h.flow.machineQueueOnce();
    undo();
    expect(report).toMatchObject({ corrected: 0 });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
  });

  it("another company's row the index has not shown yet is counted by the next pass (the count is corrected within a minute)", async () => {
    const { h } = world({ company: 5, installVcpu: 2 });
    await h.registerProject();
    const other = { ...row("other-company"), reason: "INSTALL" as const };
    await h.store.transact(joinItems(other));
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
    const undo = laggingIndex(h);
    await h.flow.machineQueueOnce();
    undo();
    // The lag made the count one low for this pass only.
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
    expect(await h.flow.machineQueueOnce()).toMatchObject({ corrected: 1 });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
  });
});

describe("SF-A follow-ups: a claimed row counts as already expired, and a lost race is logged", () => {
  it("a claimed row whose end failed is not counted as waiting, and the run has no place in line", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(6 * 3_600 + 1);
    let failed = false;
    const undo = around(h, "transact", async (arg) => {
      if (!failed && (arg as TransactItem[]).some((item) => item.kind === "update" && item.key.sk === `OPERATION#${second.prepareId}`)) { failed = true; throw new Error("store unavailable"); }
    });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ failed: 1, expired: 0 });
    undo();
    const claimed = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)));
    expect(claimed?.expiring).toBeDefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    expect(await queuePlaceOf(h.deps, second.prepareId)).toBeUndefined();
    // The reconcile of the next pass does not count it back in; the pass ends the run and removes the row, and the counter stays at 0.
    expect(await h.flow.machineQueueOnce()).toMatchObject({ corrected: 0, expired: 1, failed: 0 });
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("a claimed row is expired for the pass that reads it even when that pass's clock is before the edge", async () => {
    const { h } = world({ company: 1 });
    await h.registerProject();
    await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    const waiting = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))!;
    // Another pass, whose clock ran ahead, claimed the row and died before it ended the run.
    expect((await h.store.transact(claimItems(waiting, h.clock.now + 7 * 3_600_000))).applied).toBe(true);
    const report = await h.flow.machineQueueOnce();
    expect(report).toMatchObject({ expired: 1, granted: 0, failed: 0 });
    expect((await readOperation(h.deps, second.workspaceId, second.prepareId))).toMatchObject({ status: "FAILED", error: NO_MACHINE_IN_TIME });
    expect(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId))).toBeUndefined();
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
  });

  it("a claimed install-bound row is not counted in the install's blocked count, and is not a rival for other companies", async () => {
    const { h } = world({ company: 5, installVcpu: 2 });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(1);
    const waiting = (await queryAll(h.store, { pk: waitPartition(h.deps.companyId) })).map((item) => waitRowOf(item)).find((entry) => entry !== undefined)!;
    expect((await h.store.transact(claimItems(waiting, h.clock.now))).applied).toBe(true);
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
    expect(await num(h, companySlotsKey(h.deps.companyId), "waiting")).toBe(0);
    // A claim of a claimed row does nothing, and no pass moves or counts it again.
    expect((await h.store.transact(claimItems(waiting, h.clock.now))).applied).toBe(false);
    await h.flow.machineQueueOnce();
    expect(await num(h, INSTALL_SLOTS_KEY, "blocked")).toBe(0);
  });

  it("a grant that is refused logs the lost race with ids only", async () => {
    const { h, logs } = world({ company: 1 });
    await h.registerProject();
    const first = await start(h, "one");
    const second = await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    // Room appears, and the row is claimed by another pass between this pass's read and its grant.
    await h.flow.close(h.owner, first.taskId);
    const waiting = waitRowOf(await h.store.get(waitRowKey(h.deps.companyId, second.prepareId)))!;
    const undo = around(h, "transact", async (arg) => {
      if (!(arg as TransactItem[]).some((item) => item.kind === "put" && item.item["entityType"] === "MACHINE_SLOT")) return;
      undo();
      await h.store.transact(claimItems(waiting, h.clock.now));
    });
    expect(await h.flow.machineQueueOnce()).toMatchObject({ granted: 0 });
    const lost = logs.filter((entry) => entry["event"] === "machine_queue.grant_lost");
    expect(lost).toEqual([expect.objectContaining({ operationId: second.prepareId, workspaceId: second.workspaceId })]);
    expect(JSON.stringify(lost)).not.toMatch(/token|secret|password/i);
  });
});

describe("PLATFORM-SAFETY: the pump tells the host how long the line is", () => {
  it("reports the waiting count and the oldest wait in seconds once per pass, and a fault in the report never stops the pass", async () => {
    const samples: Array<{ waiting: number; oldestWaitSeconds: number }> = [];
    let broken = false;
    const h = createHarness({ machines: { startingChecks: 0 }, limits: { member: 50, organization: 100 }, extra: () => ({ capacity: { limits: async () => ({ company: 1 }), observe: (sample: { waiting: number; oldestWaitSeconds: number }) => { if (broken) throw new Error("metric sink down"); samples.push(sample); } } }) });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    await h.flow.dispatchOnce({ maxMessages: 2 });
    h.clock.advance(3_000);
    await h.flow.machineQueueOnce();
    expect(samples.at(-1)?.waiting).toBe(1);
    expect(samples.at(-1)!.oldestWaitSeconds).toBeGreaterThanOrEqual(3);
    broken = true;
    await expect(h.flow.machineQueueOnce()).resolves.toMatchObject({ waiting: 1 });
  });
});
