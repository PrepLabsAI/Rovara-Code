import { isPublicCompany } from "../public-compute.js";
import { occupiedPublicHost } from "../public-pool.js";
// The pump and the reconcile of the task queue (TASK-QUEUE-DESIGN.md sections 3.3 and 3.5), run every minute for each company.
//
// The reconcile comes first: it sets the counters right from what is true (a workspace whose machine is stopped, gone, or whose task closed holds no slot), so a leak anywhere is bounded to about a minute.
// The pump then grants slots to waiting runs in the order `pickNext` gives, and sends each granted run's dispatch message again through the outbox in the grant's own transaction.
import { DocumentStoreError, WORKFLOW_DISPATCH_DUE_INDEX, change, queryAll, queryIndexAll, when, type StoredDocument, type TransactItem } from "@agentx/contracts";
import { readOperation, isTerminalStatus, recordOperationResult } from "../task-flow/results.js";
import { readWorkspace } from "../task-flow/stage-machine.js";
import type { DispatchMessage } from "../task-flow/accept.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { dispatchQueueName, iso, log } from "../task-flow/support.js";
import {
  INSTALL_SLOTS_KEY, INSTALL_WAIT_PARTITION, MAX_WAIT_MS, NO_MACHINE_IN_TIME, SLOT_MARKER_PREFIX, claimItems, companySlotsKey, grantable, inLine, installBound, installCapOf, leaveItems, markerOf, moveItems, releaseItems, roomWeight, slotPartition, takeItems,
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
  /** Steps of the pass that failed and were left to the next pass. */
  failed: number;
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

const markersOf = async (deps: TaskFlowDeps): Promise<SlotMarker[]> =>
  (await queryAll(deps.store, { pk: slotPartition(deps.companyId), sk: { op: "beginsWith", prefix: SLOT_MARKER_PREFIX } })).map((item) => markerOf(item)).filter((entry): entry is SlotMarker => entry !== undefined);

/** A counter attribute that holds `value` (an absent one holds 0). */
const holds = (attribute: string, value: number) => (value === 0 ? when.or(when.notExists(attribute), when.eq(attribute, 0)) : when.eq(attribute, value));

/**
 * Gives back the slots whose workspace is closed, whose machine is stopped or gone, or whose grant nobody took up; then sets the company's counters from what is there. The order matters: this pass's own releases come first, then
 * the counter is read, THEN the markers and the wait rows, and the counter is set conditioned on what was read first, so a take, a release, a join or a leave that lands in between changes the counter and fails the condition (the
 * next pass sets it) instead of being counted out.
 */
export async function reconcileSlots(deps: TaskFlowDeps, report: QueueReport): Promise<void> {
  const now = Date.parse(iso(deps));
  for (const marker of await markersOf(deps)) {
    if (now - marker.seenAt < SLOT_GRACE_MS || !(await slotIsFree(deps, marker, now))) continue;
    // Fenced on the marker's own `seenAt`: a dispatch that used the slot since it was read keeps it.
    const released = await deps.store.transact(releaseItems(marker, { unusedSince: true })).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
    if (released?.applied === true) { report.reclaimed += 1; log(deps, { event: "machine_queue.reclaimed", workspaceId: marker.workspaceId }); }
  }
  const counter = await deps.store.get(companySlotsKey(deps.companyId));
  const kept = await markersOf(deps);
  const waiting = (await queryAll(deps.store, { pk: waitPartition(deps.companyId) })).filter((item) => inLine(waitRowOf(item))).length;
  const count = kept.length;
  const vcpu = kept.reduce((sum, marker) => sum + marker.vcpu, 0);
  if (numberOf(counter?.["count"]) !== count || numberOf(counter?.["vcpu"]) !== vcpu || numberOf(counter?.["waiting"]) !== waiting) {
    // The counters drifted (a crash between steps, a hand edit): set them from the markers and rows, and move the install's by the difference.
    const applied = await deps.store.transact([
      { kind: "update", key: companySlotsKey(deps.companyId), ops: [change.set("count", count), change.set("vcpu", vcpu), change.set("waiting", waiting), change.set("entityType", "MACHINE_SLOT_COUNT")],
        condition: counter === undefined ? when.absent() : when.and(holds("count", numberOf(counter["count"])), holds("vcpu", numberOf(counter["vcpu"])), holds("waiting", numberOf(counter["waiting"]))) },
      { kind: "update", key: INSTALL_SLOTS_KEY, ops: [change.add("vcpu", vcpu - numberOf(counter?.["vcpu"])), change.set("entityType", "MACHINE_SLOT_COUNT")] },
    ]).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
    if (applied?.applied === true) { report.corrected += 1; log(deps, { event: "machine_queue.corrected", count, vcpu, waiting }); }
  }
  await reconcileBlocked(deps, report);
}

/** The install's count of runs held by its room is set from the install-wide index (the rows themselves), so a leave that raced a move cannot leave it above zero for good and turn every company's fast path off. */
async function reconcileBlocked(deps: TaskFlowDeps, report: QueueReport): Promise<void> {
  const install = await deps.store.get(INSTALL_SLOTS_KEY);
  // This company's rows are read from its own partition (a consistent read), the others' from the index, which can lag by about a minute: a join or move of another company that the index has not shown yet is counted by that company's own pass, and this count is corrected by the next pass.
  const own = (await queryAll(deps.store, { pk: waitPartition(deps.companyId) })).map((item) => waitRowOf(item)).filter((entry): entry is WaitRow => inLine(entry) && installBound(entry.reason)).length;
  const rows = await queryIndexAll(deps.store, { index: WORKFLOW_DISPATCH_DUE_INDEX.name, partition: INSTALL_WAIT_PARTITION });
  const blocked = own + rows.map((item) => waitRowOf(item)).filter((entry) => inLine(entry) && entry.companyId !== deps.companyId).length;
  if (numberOf(install?.["blocked"]) === blocked) return;
  const applied = await deps.store.update({ key: INSTALL_SLOTS_KEY, ops: [change.set("blocked", blocked), change.set("entityType", "MACHINE_SLOT_COUNT")], condition: install === undefined ? when.absent() : holds("blocked", numberOf(install["blocked"])) }).then((result) => result.applied, () => false);
  if (applied) { report.corrected += 1; log(deps, { event: "machine_queue.blocked_corrected", blocked }); }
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

/**
 * Takes a waiting run out of line when its task closed or moved on, or when it waited its whole time. A run that waited its whole time is ENDED FIRST, and leaves the line only once that end is written: an end that fails
 * leaves the row for the next pass, never an ACCEPTED run with no row and no message. Throws on a fault; the caller counts it against that row alone.
 */
async function dropIfUnwanted(deps: TaskFlowDeps, row: WaitRow, now: number, report: QueueReport): Promise<boolean> {
  const workspace = await readWorkspace(deps, row.workspaceId);
  const operation = await readOperation(deps, row.workspaceId, row.operationId);
  const stale = isStale(workspace, operation);
  // A row a pass already claimed for expiry (it died or failed before the end was written) is expired for every reader, whatever the clock of this pass says.
  const expired = !stale && (row.expiring !== undefined || now - row.enqueuedAt >= MAX_WAIT_MS[row.class]);
  if (!stale && !expired) return false;
  if (expired && operation !== undefined) {
    // Claim the row first (still in its line, and `expiring` set): a grant's delete refuses a claimed row, so an overlapping pass can never grant a run this pass is ending, and this pass never ends a run another pass just granted.
    // A row already claimed by an earlier pass whose end did not get written is not claimed again (its counters left when it was claimed).
    if (row.expiring === undefined && !(await claimForExpiry(deps, row, now))) return true;
    await recordOperationResult(deps, { workspaceId: row.workspaceId, operationId: row.operationId, fence: operation.fence, status: "FAILED", error: NO_MACHINE_IN_TIME });
    report.expired += 1;
    log(deps, { event: "machine_queue.expired", operationId: row.operationId });
  } else report.dropped += 1;
  // The leave of a row this pass just claimed is the claimed row's (its counters already left in the claim).
  await deps.store.transact(leaveItems(expired && operation !== undefined ? { ...row, expiring: row.expiring ?? now } : row));
  return true;
}

/** Marks the row as being expired, only while it is still in the line it was read in. False when it is gone or moved (another pass granted, moved or closed it): the caller then leaves the run alone. */
async function claimForExpiry(deps: TaskFlowDeps, row: WaitRow, now: number): Promise<boolean> {
  const claimed = await deps.store.transact(claimItems(row, now)).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
  if (claimed?.applied === true) return true;
  log(deps, { event: "machine_queue.expire_lost", operationId: row.operationId, workspaceId: row.workspaceId });
  return false;
}

/** Runs one step of a pass on its own: a fault in it is logged and counted, and never stops the rest of the company's pass (the next pass tries again). */
async function alone<T>(deps: TaskFlowDeps, report: QueueReport, step: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    report.failed += 1;
    log(deps, { event: "machine_queue.step_failed", step, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/** The waiting runs that stay in line: the others (closed, moved on, expired) are dropped, each on its own. */
async function liveRows(deps: TaskFlowDeps, rows: readonly WaitRow[], companyCap: number, now: number, report: QueueReport): Promise<WaitRow[]> {
  const live: WaitRow[] = [];
  for (const row of rows) {
    const dropped = await alone(deps, report, "drop", () => dropIfUnwanted(deps, row, now, report));
    if (dropped === false) live.push({ ...row, companyCap });
  }
  return live;
}

/** The operator's drain: every live run is granted whatever the caps say, in the order it asked. */
async function drainLine(deps: TaskFlowDeps, live: readonly WaitRow[], companyCap: number, now: number, report: QueueReport): Promise<QueueReport> {
  for (const row of [...live].sort((left, right) => left.enqueuedAt - right.enqueuedAt)) {
    if (await alone(deps, report, "grant", () => grantSlot(deps, row, companyCap, undefined, now, true)) === true) report.granted += 1;
  }
  return report;
}

/**
 * One pass: reconcile, then grant. A fault in one step, one waiting run or one grant is counted in `failed` and leaves the others to go on. With the operator's drain on (`SETTINGS/MACHINE_CAPACITY.drain`), every live run is granted
 * whatever the caps say, in the order it asked, so the line empties before a rollback.
 */
export async function runMachineQueue(deps: TaskFlowDeps): Promise<QueueReport | { skipped: "no_capacity_seam" }> {
  if (deps.capacity === undefined) return { skipped: "no_capacity_seam" };
  const report: QueueReport = { reclaimed: 0, corrected: 0, granted: 0, dropped: 0, expired: 0, waiting: 0, failed: 0 };
  await alone(deps, report, "reconcile", () => reconcileSlots(deps, report));
  const limits = await deps.capacity.limits();
  const now = Date.parse(iso(deps));
  const mine = (await queryAll(deps.store, { pk: waitPartition(deps.companyId) })).map((item: StoredDocument) => waitRowOf(item)).filter((entry): entry is WaitRow => entry !== undefined);
  // Each run weighs at most the operator's whole cap (`roomWeight`): a row written before the cap was lowered, or by a company's older code, can still be granted.
  const live = (await liveRows(deps, mine, limits.company, now, report)).map((row) => ({ ...row, vcpu: roomWeight(row.vcpu, limits.installVcpu) }));
  report.waiting = live.length;
  if (live.length === 0) return report;
  try { deps.capacity.observe?.({ waiting: live.length, oldestWaitSeconds: Math.max(0, Math.round((now - Math.min(...live.map((row) => row.enqueuedAt))) / 1000)) }); } catch { /* a metric never stops the pass */ }
  const occupied = await occupiedPublicHost(deps.store, deps.companyId);
  if (limits.drain === true && !isPublicCompany(deps.companyId)) return drainLine(deps, live, limits.company, now, report);
  const installRow = await deps.store.get(INSTALL_SLOTS_KEY);
  const install = installCapOf(limits.installVcpu, installRow, now);
  // The other companies' runs the install's room keeps waiting: they take room ahead of this company's when their company uses a smaller share of its own cap.
  const others = (await deps.store.queryIndex({ index: WORKFLOW_DISPATCH_DUE_INDEX.name, partition: INSTALL_WAIT_PARTITION, limit: PAGE })).items
    .map((item) => waitRowOf(item)).filter((entry): entry is WaitRow => inLine(entry) && entry.companyId !== deps.companyId && entry.companyCap > 0 && (isPublicCompany(deps.companyId) || !isPublicCompany(entry.companyId))).map((row) => ({ ...row, vcpu: roomWeight(row.vcpu, limits.installVcpu) }));
  const companies = await companyRooms(deps, limits.company, others);
  // Public waiters cannot consume the last pilot slot, even in the forecast.
  const eligible = occupied === undefined ? live : live.filter((row) => row.workspaceId === occupied);
  const picked = pickNext({ waiters: [...eligible, ...others].map(waiterOf), companies, ...(install === undefined ? {} : { install: { used: numberOf(installRow?.["vcpu"]), cap: install.cap, held: install.held } }), now });
  const byId = new Map(live.map((row) => [row.operationId, row]));
  for (const grant of picked.grants) {
    const row = byId.get(grant.operationId);
    if (row !== undefined && await alone(deps, report, "grant", () => grantSlot(deps, row, limits.company, install, now)) === true) report.granted += 1;
  }
  await alone(deps, report, "move", () => moveBlocked(deps, picked.blocked, byId));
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
async function grantSlot(deps: TaskFlowDeps, row: WaitRow, companyCap: number, install: ReturnType<typeof installCapOf>, now: number, unlimited = false): Promise<boolean> {
  const marker: SlotMarker = { workspaceId: row.workspaceId, operationId: row.operationId, companyId: row.companyId, personId: row.personId, vcpu: row.vcpu, state: "granted", grantedAt: now, seenAt: now, waitedSince: row.enqueuedAt };
  const message: DispatchMessage = { v: 1, companyId: deps.companyId, workspaceId: row.workspaceId, operationId: row.operationId };
  const outboxId = `${row.operationId}:slot:${now}`;
  const steps: TransactItem[] = [
    ...takeItems({ companyId: row.companyId, marker, companyCap, install }, { fast: false, fromWait: row, unlimited }),
    { kind: "delete", key: waitRowKey(row.companyId, row.operationId), condition: grantable(row) },
    deps.outbox.stage({ id: outboxId, companyId: deps.companyId, queue: dispatchQueueName(deps), body: { ...message }, attributes: { kind: row.kind } }),
  ];
  const result = await deps.store.transact(steps).catch((error: unknown) => { if (error instanceof DocumentStoreError && error.code === "conflict") return undefined; throw error; });
  if (result?.applied !== true) {
    // The row was claimed, moved or closed, or a cap filled, since this pass read it: the next pass looks again.
    log(deps, { event: "machine_queue.grant_lost", operationId: row.operationId, workspaceId: row.workspaceId });
    return false;
  }
  log(deps, { event: "machine_queue.granted", via: "pump", operationId: row.operationId });
  const operation = await readOperation(deps, row.workspaceId, row.operationId);
  if (operation !== undefined) await restartPreparationWatch(deps, operation);
  await deps.outbox.relay({ companyId: deps.companyId, ids: [outboxId] }).catch((error: unknown) => log(deps, { event: "machine_queue.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}
