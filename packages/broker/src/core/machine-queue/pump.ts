// The pump and the reconcile of the task queue (TASK-QUEUE-DESIGN.md sections 3.3 and 3.5), run every minute for each company.
//
// The reconcile comes first: it sets the counters right from what is true (a workspace whose machine is stopped, gone, or whose task closed holds no slot), so a leak anywhere is bounded to about a minute.
// The pump then grants slots to waiting runs in the order `pickNext` gives, and sends each granted run's dispatch message again through the outbox in the grant's own transaction.
import { DocumentStoreError, WORKFLOW_DISPATCH_DUE_INDEX, change, queryAll, when, type StoredDocument, type TransactItem } from "@agentx/contracts";
import { readOperation, isTerminalStatus, recordOperationResult } from "../task-flow/results.js";
import { readWorkspace } from "../task-flow/stage-machine.js";
import type { DispatchMessage } from "../task-flow/accept.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { dispatchQueueName, iso, log } from "../task-flow/support.js";
import {
  INSTALL_SLOTS_KEY, INSTALL_WAIT_PARTITION, MAX_WAIT_MS, NO_MACHINE_IN_TIME, SLOT_MARKER_PREFIX, companySlotsKey, installCapOf, leaveItems, markerOf, moveItems, releaseItems, slotPartition, takeItems,
  waitPartition, waitRowKey, waitRowOf, type SlotMarker, type WaitRow,
} from "./ledger.js";
import { pickNext, type CompanyRoom, type Waiter } from "./pick-next.js";
import { restartPreparationWatch } from "./queue.js";

/** A slot a dispatch used less than this long ago is left alone by the reconcile: a granted run may not have reached `ensureSession` yet (design 3.3). */
export const SLOT_GRACE_MS = 3 * 60_000;
/** A grant nobody took up (its run ended, or its message was lost) is given back after this long. */
export const UNUSED_GRANT_MS = 10 * 60_000;
const PAGE = 200;

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export interface QueueReport {
  /** Slots given back because what held them was gone. */
  reclaimed: number;
  /** Counters set right from the markers. */
  corrected: number;
  granted: number;
  /** Waiting runs dropped because their task closed or moved on. */
  dropped: number;
  /** Runs that waited their whole time and were ended. */
  expired: number;
  waiting: number;
}

const isStale = (workspace: Awaited<ReturnType<typeof readWorkspace>>, operation: Awaited<ReturnType<typeof readOperation>>): boolean =>
  workspace === undefined || operation === undefined || workspace.status === "CLOSED" || workspace.status === "CLOSING" || workspace.activeOperationId !== operation.id || workspace.fence !== operation.fence || isTerminalStatus(operation.status) || operation.status !== "ACCEPTED";

/** Whether a machine port answer says the machine no longer holds a slot. An answer that says nothing (the broker cannot ping a ready machine) keeps the slot. */
async function machineIsGone(deps: TaskFlowDeps, machineId: string): Promise<boolean> {
  try {
    const state = (await deps.machines.health(machineId)).state;
    return state === "stopped" || state === "terminated" || state === "unhealthy";
  } catch {
    return false;
  }
}

/** Gives back the slots whose workspace is closed, whose machine is stopped or gone, or whose grant nobody took up; then sets the company's counters from the markers that remain. */
export async function reconcileSlots(deps: TaskFlowDeps, report: QueueReport): Promise<void> {
  const now = Date.parse(iso(deps));
  const items = await queryAll(deps.store, { pk: slotPartition(deps.companyId), sk: { op: "beginsWith", prefix: SLOT_MARKER_PREFIX } });
  const kept: SlotMarker[] = [];
  for (const marker of items.map((item) => markerOf(item)).filter((entry): entry is SlotMarker => entry !== undefined)) {
    if (now - marker.seenAt < SLOT_GRACE_MS || !(await slotIsFree(deps, marker, now))) { kept.push(marker); continue; }
    // Fenced on the marker's own `seenAt`: a dispatch that used the slot since it was read keeps it.
    const released = await deps.store.transact(releaseItems(marker, { unusedSince: true })).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
    if (released?.applied === true) { report.reclaimed += 1; log(deps, { event: "machine_queue.reclaimed", workspaceId: marker.workspaceId }); } else kept.push(marker);
  }
  const counter = await deps.store.get(companySlotsKey(deps.companyId));
  const count = kept.length;
  const vcpu = kept.reduce((sum, marker) => sum + marker.vcpu, 0);
  if (numberOf(counter?.["count"]) === count && numberOf(counter?.["vcpu"]) === vcpu) return;
  // The counters drifted (a crash between steps, a hand edit): set them from the markers, and move the install's by the difference. A take or a release that raced this read fails its condition and the next pass sets it.
  const applied = await deps.store.transact([
    { kind: "update", key: companySlotsKey(deps.companyId), ops: [change.set("count", count), change.set("vcpu", vcpu), change.set("entityType", "MACHINE_SLOT_COUNT")], condition: counter === undefined ? when.absent() : when.and(when.eq("count", numberOf(counter["count"])), when.eq("vcpu", numberOf(counter["vcpu"]))) },
    { kind: "update", key: INSTALL_SLOTS_KEY, ops: [change.add("vcpu", vcpu - numberOf(counter?.["vcpu"])), change.set("entityType", "MACHINE_SLOT_COUNT")] },
  ]).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
  if (applied?.applied === true) { report.corrected += 1; log(deps, { event: "machine_queue.corrected", count, vcpu }); }
}

/** Whether nothing holds this workspace's slot any more. */
async function slotIsFree(deps: TaskFlowDeps, marker: SlotMarker, now: number): Promise<boolean> {
  const workspace = await readWorkspace(deps, marker.workspaceId);
  if (workspace === undefined || workspace.status === "CLOSED" || workspace.status === "CLOSING") return true;
  if (marker.state === "granted") {
    // A grant whose run already ended, or that nobody took up in a long while.
    const operation = await readOperation(deps, marker.workspaceId, marker.operationId);
    return operation === undefined || isTerminalStatus(operation.status) || workspace.activeOperationId !== marker.operationId || now - marker.seenAt >= UNUSED_GRANT_MS;
  }
  return workspace.machine === undefined || await machineIsGone(deps, workspace.machine.machineId);
}

/** The company's room, as `pickNext` reads it: machines running now and who runs them. */
async function roomOf(deps: TaskFlowDeps, cap: number): Promise<CompanyRoom> {
  const markers = (await queryAll(deps.store, { pk: slotPartition(deps.companyId), sk: { op: "beginsWith", prefix: SLOT_MARKER_PREFIX } })).map((item) => markerOf(item)).filter((entry): entry is SlotMarker => entry !== undefined);
  const byPerson: Record<string, number> = {};
  for (const marker of markers) byPerson[marker.personId] = (byPerson[marker.personId] ?? 0) + 1;
  const counter = await deps.store.get(companySlotsKey(deps.companyId));
  return { running: Math.max(markers.length, numberOf(counter?.["count"])), cap, byPerson };
}

const waiterOf = (row: WaitRow): Waiter => ({ operationId: row.operationId, companyId: row.companyId, personId: row.personId, class: row.class, enqueuedAt: row.enqueuedAt, weight: row.vcpu });

/** Takes a waiting run out of line when its task closed or moved on, or when it waited its whole time (which also ends the run, in words). */
async function dropIfUnwanted(deps: TaskFlowDeps, row: WaitRow, now: number, report: QueueReport): Promise<boolean> {
  const workspace = await readWorkspace(deps, row.workspaceId);
  const operation = await readOperation(deps, row.workspaceId, row.operationId);
  const stale = isStale(workspace, operation);
  const expired = !stale && now - row.enqueuedAt >= MAX_WAIT_MS[row.class];
  if (!stale && !expired) return false;
  if (!(await deps.store.transact(leaveItems(row)).then((result) => result.applied, () => false))) return true;
  if (expired && operation !== undefined) {
    report.expired += 1;
    log(deps, { event: "machine_queue.expired", operationId: row.operationId });
    await recordOperationResult(deps, { workspaceId: row.workspaceId, operationId: row.operationId, fence: operation.fence, status: "FAILED", error: NO_MACHINE_IN_TIME }).catch(() => undefined);
  } else report.dropped += 1;
  return true;
}

/** One pass: reconcile, then grant. Never throws for one run's trouble (a fault in one grant leaves the others to the next pass). */
export async function runMachineQueue(deps: TaskFlowDeps): Promise<QueueReport | { skipped: "no_capacity_seam" }> {
  if (deps.capacity === undefined) return { skipped: "no_capacity_seam" };
  const report: QueueReport = { reclaimed: 0, corrected: 0, granted: 0, dropped: 0, expired: 0, waiting: 0 };
  await reconcileSlots(deps, report);
  const limits = await deps.capacity.limits();
  const now = Date.parse(iso(deps));
  const mine = (await queryAll(deps.store, { pk: waitPartition(deps.companyId) })).map((item: StoredDocument) => waitRowOf(item)).filter((entry): entry is WaitRow => entry !== undefined);
  const live: WaitRow[] = [];
  for (const row of mine) if (!(await dropIfUnwanted(deps, row, now, report))) live.push({ ...row, companyCap: limits.company });
  report.waiting = live.length;
  if (live.length === 0) return report;
  const installRow = await deps.store.get(INSTALL_SLOTS_KEY);
  const install = installCapOf(limits.installVcpu, installRow, now);
  // The other companies' runs the install's room keeps waiting: they take room ahead of this company's when their company uses a smaller share of its own cap.
  const others = (await deps.store.queryIndex({ index: WORKFLOW_DISPATCH_DUE_INDEX.name, partition: INSTALL_WAIT_PARTITION, limit: PAGE })).items
    .map((item) => waitRowOf(item)).filter((entry): entry is WaitRow => entry !== undefined && entry.companyId !== deps.companyId && entry.companyCap > 0);
  const companies = await companyRooms(deps, limits.company, others);
  const picked = pickNext({ waiters: [...live, ...others].map(waiterOf), companies, ...(install === undefined ? {} : { install: { used: numberOf(installRow?.["vcpu"]), cap: install.cap, held: install.held } }), now });
  const byId = new Map(live.map((row) => [row.operationId, row]));
  for (const grant of picked.grants) {
    const row = byId.get(grant.operationId);
    if (row !== undefined && await grantSlot(deps, row, limits.company, install, now)) report.granted += 1;
  }
  await moveBlocked(deps, picked.blocked, byId);
  return report;
}

/** The rooms `pickNext` reads: this company's (its markers and counter) and, from their rows, the other companies that wait for the install's room. */
async function companyRooms(deps: TaskFlowDeps, cap: number, others: readonly WaitRow[]): Promise<Record<string, CompanyRoom>> {
  const companies: Record<string, CompanyRoom> = {};
  companies[deps.companyId] = await roomOf(deps, cap);
  for (const row of others) {
    if (companies[row.companyId] !== undefined) continue;
    const counter = await deps.store.get(companySlotsKey(row.companyId));
    companies[row.companyId] = { running: numberOf(counter?.["count"]), cap: row.companyCap, byPerson: {} };
  }
  return companies;
}

/** A waiting run now held by another cap than the one on its row moves to that cap's line. */
async function moveBlocked(deps: TaskFlowDeps, blocked: ReadonlyArray<{ waiter: Waiter; by: WaitRow["reason"] }>, byId: ReadonlyMap<string, WaitRow>): Promise<void> {
  for (const { waiter, by } of blocked) {
    const row = byId.get(waiter.operationId);
    if (row !== undefined && row.reason !== by) await deps.store.transact(moveItems(row, by)).catch(() => undefined);
  }
}

/** The grant: counters, marker, the run's leave from line and its dispatch message, in one transaction. */
async function grantSlot(deps: TaskFlowDeps, row: WaitRow, companyCap: number, install: ReturnType<typeof installCapOf>, now: number): Promise<boolean> {
  const marker: SlotMarker = { workspaceId: row.workspaceId, operationId: row.operationId, companyId: row.companyId, personId: row.personId, vcpu: row.vcpu, state: "granted", grantedAt: now, seenAt: now, waitedSince: row.enqueuedAt };
  const message: DispatchMessage = { v: 1, companyId: deps.companyId, workspaceId: row.workspaceId, operationId: row.operationId };
  const outboxId = `${row.operationId}:slot:${now}`;
  const steps: TransactItem[] = [
    ...takeItems({ companyId: row.companyId, marker, companyCap, install }, { fast: false, fromWait: row }),
    { kind: "delete", key: waitRowKey(row.companyId, row.operationId), condition: when.present() },
    deps.outbox.stage({ id: outboxId, companyId: deps.companyId, queue: dispatchQueueName(deps), body: { ...message }, attributes: { kind: row.kind } }),
  ];
  const result = await deps.store.transact(steps).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
  if (result?.applied !== true) return false;
  log(deps, { event: "machine_queue.granted", via: "pump", operationId: row.operationId });
  const operation = await readOperation(deps, row.workspaceId, row.operationId);
  if (operation !== undefined) await restartPreparationWatch(deps, operation);
  await deps.outbox.relay({ companyId: deps.companyId, ids: [outboxId] }).catch((error: unknown) => log(deps, { event: "machine_queue.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}
