import { occupiedPublicHost } from "../public-pool.js";
import { isPublicCompany } from "../public-compute.js";
// The task queue in front of the worker machine (TASK-QUEUE-DESIGN.md sections 3.2 to 3.5). A task always starts at once; what waits is the request for a machine. `handleWorkerDispatch` asks for a slot just before
// it starts the machine (`requestSlot`):
//   - a workspace that holds a slot goes on at once (a task never waits between its own steps while its machine is warm);
//   - room under every cap, and nobody waiting: the slot is taken in one transaction and the dispatch goes on (the uncontended start is not slowed);
//   - otherwise the run is put in line (a wait row) and its message is acknowledged: waiting spends none of its 20 receives. The pump (`pump.ts`) grants slots in fair order and sends the run's dispatch message again
//     through the outbox, in the grant's own transaction, so a grant and its message can never part.
// Without `deps.capacity` (a laptop, a test that does not ask for it) none of this runs.
import { DocumentStoreError, MACHINE_SIZE_ROWS, queryAll, change, when, type MachineShortage, type StoredDocument } from "@agentx/contracts";
import { decideMachine } from "../test-env/machine-size.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import { readTask } from "../task-flow/reads.js";
import type { OperationRecord, TaskRecord, WorkspaceRecord } from "../task-flow/records.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { iso, log } from "../task-flow/support.js";
import { PREPARATION_TIMEOUT_MS, extendPrepareWatch } from "../task-flow/prepare-watch.js";
import {
  INSTALL_SLOTS_KEY, MACHINE_VCPUS, MAX_WAIT_MS, companySlotsKey, roomWeight, inLine, installBound, installCapOf, joinItems, leaveItems, markerOf, releaseItems, slotMarkerKey, takeItems, waitPartition, waitRowKey, waitRowOf,
  type SlotMarker, type WaitRow,
} from "./ledger.js";
import type { WaitClass, WaitReason } from "./pick-next.js";

/** What the install says about machines. `company` is the most machines the company runs at once; `installVcpu` (when the operator set one) is the most vCPUs the install runs. Throws when unreadable: nothing is then granted, never more than should be. */
export interface MachineCapacity {
  limits(): Promise<{ company: number; installVcpu?: number; /** The operator's drain (a rollback is coming): nothing new queues and every waiting run is granted whatever the caps say. Absent: the queue is on. */ drain?: boolean }>;
  /** Told, once per pass, how many runs wait for a machine and how long the oldest has waited (counts and seconds only): the host turns it into a metric an alarm reads. A fault in it never stops the pass. */
  observe?(sample: { waiting: number; oldestWaitSeconds: number }): void;
}

/** Runs of these origins are system work: they wait behind a person's start (design 3.4). */
const BACKGROUND_ORIGINS: ReadonlySet<string> = new Set(["nightly", "schedule", "automatic", "event"]);

export type SlotAnswer = { kind: "held" } | { kind: "queued"; reason: WaitReason };

interface Who { personId: string; class: WaitClass }

/** Who a run is for and how soon it is wanted: a person's own start is interactive; a night's run, a wiki build and a workspace with no task (a check, an eval health run, a rebuild) are background. */
async function whoOf(deps: TaskFlowDeps, operation: OperationRecord, workspace: WorkspaceRecord): Promise<Who> {
  const pointer = await deps.store.get((await workspaceKeys(deps, workspace.id)).taskPointerKey());
  const task: TaskRecord | undefined = typeof pointer?.["taskId"] === "string" ? await readTask(deps, pointer["taskId"]) : undefined;
  const requester = pointer?.["requester"] as { developerId?: unknown } | undefined;
  const personId = typeof requester?.developerId === "string" ? requester.developerId : operation.requester?.personId ?? "system";
  const background = task === undefined || task.purpose === "wiki_build" || (task.origin !== undefined && BACKGROUND_ORIGINS.has(task.origin));
  return { personId, class: background ? "background" : "interactive" };
}

/**
 * What the machine this run starts weighs against the room: the vCPUs of the size its project's pick gives (the same pick the launch asks for: the project's own choice, its measured runs, the default), so a run on a larger machine
 * takes the room of the larger machine. Any fault reads as `MACHINE_VCPUS`: the weight is never a reason a run cannot ask for a slot.
 */
export async function machineVcpusOf(deps: TaskFlowDeps, workspace: Pick<WorkspaceRecord, "projectName">): Promise<number> {
  if (isPublicCompany(deps.companyId)) return MACHINE_VCPUS;
  try {
    const picked = await decideMachine({ store: deps.store, now: () => Date.parse(iso(deps)) }, deps.companyId, workspace.projectName);
    return MACHINE_SIZE_ROWS.find((row) => row.id === picked.rowId)?.vcpu ?? MACHINE_VCPUS;
  } catch {
    return MACHINE_VCPUS;
  }
}

const conflict = (error: unknown): boolean => error instanceof DocumentStoreError && error.code === "conflict";

/**
 * The slot a dispatch needs before it starts the machine. `held`: go on. `queued`: the run is in line and its message must be acknowledged by the caller (the pump sends it again at the grant).
 * A fault (the limits cannot be read, the store is down) throws: the message comes back and nothing is granted.
 */
export async function requestSlot(deps: TaskFlowDeps, operation: OperationRecord, workspace: WorkspaceRecord, options: { waitedSince?: number } = {}): Promise<SlotAnswer> {
  const capacity = deps.capacity!;
  const company = deps.companyId;
  const now = Date.parse(iso(deps));
  const held = markerOf(await deps.store.get(slotMarkerKey(company, workspace.id)));
  if (held !== undefined) {
    await touchMarker(deps, held, now);
    return { kind: "held" };
  }
  const already = waitRowOf(await deps.store.get(waitRowKey(company, operation.id)));
  if (already !== undefined) return { kind: "queued", reason: already.reason };
  const limits = await capacity.limits();
  const [who, machineVcpus] = await Promise.all([whoOf(deps, operation, workspace), machineVcpusOf(deps, workspace)]);
  const vcpu = roomWeight(machineVcpus, limits.installVcpu);
  const [companyRow, installRow] = await Promise.all([deps.store.get(companySlotsKey(company)), deps.store.get(INSTALL_SLOTS_KEY)]);
  const install = installCapOf(limits.installVcpu, installRow, now);
  const marker: SlotMarker = { workspaceId: workspace.id, operationId: operation.id, companyId: company, personId: who.personId, vcpu, state: "running", grantedAt: now, seenAt: now, waitedSince: options.waitedSince ?? now };
  const occupied = await occupiedPublicHost(deps.store, company);
  const taken = occupied !== undefined && occupied !== workspace.id ? undefined : await deps.store.transact(takeItems({ companyId: company, marker, companyCap: limits.company, install }, { fast: true, unlimited: limits.drain === true })).catch((error: unknown) => { if (conflict(error)) return undefined; throw error; });
  if (taken?.applied === true) {
    log(deps, { event: "machine_queue.granted", via: "fast", operationId: operation.id });
    return { kind: "held" };
  }
  // A concurrent delivery of this very run took the slot first. With the drain on nothing queues, whatever happened.
  if ((!isPublicCompany(company) && limits.drain === true) || markerOf(await deps.store.get(slotMarkerKey(company, workspace.id))) !== undefined) return { kind: "held" };
  const reason = holdingReason(limits.company, companyRow, installRow, install, vcpu);
  const row: WaitRow = { workspaceId: workspace.id, operationId: operation.id, companyId: company, personId: who.personId, class: who.class, enqueuedAt: options.waitedSince ?? now, reason, vcpu, kind: operation.kind, companyCap: limits.company };
  const joined = await deps.store.transact(joinItems(row)).catch((error: unknown) => { if (conflict(error)) return undefined; throw error; });
  if (joined === undefined) throw new Error("the line could not be joined just now");
  if (joined.applied) {
    log(deps, { event: "machine_queue.queued", operationId: operation.id, reason, class: who.class });
    await keepPreparationWatching(deps, operation);
  }
  return { kind: "queued", reason };
}

/** What holds a run that found no room: its company when the company is full, else the install's room (or EC2, while the cap is held down). A run that only queued behind others of its company reads as its company's. */
function holdingReason(companyCap: number, companyRow: StoredDocument | undefined, installRow: StoredDocument | undefined, install: ReturnType<typeof installCapOf>, vcpu: number): WaitReason {
  if (numberOf(companyRow?.["count"]) >= companyCap) return "COMPANY";
  const installFull = install !== undefined && (numberOf(installRow?.["vcpu"]) + vcpu > install.cap || numberOf(installRow?.["blocked"]) > 0);
  if (!installFull) return "COMPANY";
  return install.held ? "AWS_CAPACITY" : "INSTALL";
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A dispatch used the slot: a granted slot is now running, and the reconcile sees it was used just now. */
async function touchMarker(deps: TaskFlowDeps, marker: SlotMarker, now: number): Promise<void> {
  if (marker.state === "running" && now - marker.seenAt < 30_000) return;
  await deps.store.update({ key: slotMarkerKey(marker.companyId, marker.workspaceId), ops: [change.set("state", "running"), change.set("seenAt", now)], condition: when.present() }).catch(() => undefined);
}

/**
 * A preparation that waits in line is not running: the watch that ends a stalled preparation (50 minutes from its start) must not count the wait. Its limit is lengthened to cover the longest wait; the grant sets it
 * to 50 minutes from the grant (`restartPreparationWatch`).
 */
async function keepPreparationWatching(deps: TaskFlowDeps, operation: OperationRecord): Promise<void> {
  if (operation.kind !== "prepare") return;
  await extendPrepareWatch(deps, operation, PREPARATION_TIMEOUT_MS + MAX_WAIT_MS.background);
}

/** Gives a workspace's slot back (once), and says whether it held one. `onlyGranted`: only a slot no dispatch took up (a run that ended before it could use its grant). */
export async function releaseSlot(deps: TaskFlowDeps, workspaceId: string, options: { onlyGranted?: boolean; operationId?: string } = {}): Promise<boolean> {
  if (deps.capacity === undefined) return false;
  const marker = markerOf(await deps.store.get(slotMarkerKey(deps.companyId, workspaceId)));
  if (marker === undefined || (options.onlyGranted === true && marker.state !== "granted") || (options.operationId !== undefined && marker.operationId !== options.operationId)) return false;
  const released = await deps.store.transact(releaseItems(marker)).catch((error: unknown) => { if (conflict(error)) return undefined; throw error; });
  if (released?.applied === true) log(deps, { event: "machine_queue.released", workspaceId });
  return released?.applied === true;
}

/**
 * The steps a close adds to its own transaction: the workspace's slot goes back, and a run still in line leaves it. Read here (consistent), applied with the close, so a closed task never holds a place.
 */
export async function closeSlotItems(deps: TaskFlowDeps, workspaceId: string, activeOperationId: string | null | undefined) {
  if (deps.capacity === undefined) return [];
  const marker = markerOf(await deps.store.get(slotMarkerKey(deps.companyId, workspaceId)));
  const row = activeOperationId == null ? undefined : waitRowOf(await deps.store.get(waitRowKey(deps.companyId, activeOperationId)));
  return [...(marker === undefined ? [] : releaseItems(marker)), ...(row === undefined ? [] : leaveItems(row))];
}

/** A machine started for a run had no capacity (the provider's or the account's): the run goes back in line at its own place, and the install's cap is held down for a few minutes so the next runs do not try at once. */
export async function backOffForShortage(deps: TaskFlowDeps, operation: OperationRecord, workspace: WorkspaceRecord, shortage?: MachineShortage): Promise<SlotAnswer> {
  const company = deps.companyId;
  const now = Date.parse(iso(deps));
  const marker = markerOf(await deps.store.get(slotMarkerKey(company, workspace.id)));
  const installRow = await deps.store.get(INSTALL_SLOTS_KEY);
  const used = numberOf(installRow?.["vcpu"]);
  const holdMs = Math.min(10 * 60_000, Math.max(2 * 60_000, numberOf(installRow?.["holdMs"]) * 2));
  // The cap falls to what the install runs now, less the run that was just refused (it had a slot but no machine).
  const holdCap = Math.max(0, used - (marker?.vcpu ?? 0));
  await deps.store.update({ key: INSTALL_SLOTS_KEY, ops: [change.set("holdUntil", now + holdMs), change.set("holdCap", holdCap), change.set("holdMs", holdMs), change.set("entityType", "MACHINE_SLOT_COUNT")] });
  log(deps, { event: "machine_queue.shortage", operationId: operation.id, holdMs, ...(shortage === undefined ? {} : { kind: shortage }) });
  const waitedSince = marker?.waitedSince;
  if (marker !== undefined) await deps.store.transact(releaseItems(marker));
  const limits = await deps.capacity!.limits();
  const [who, machineVcpus] = await Promise.all([whoOf(deps, operation, workspace), marker === undefined ? machineVcpusOf(deps, workspace) : marker.vcpu]);
  const vcpu = roomWeight(machineVcpus, limits.installVcpu);
  const row: WaitRow = { workspaceId: workspace.id, operationId: operation.id, companyId: company, personId: who.personId, class: who.class, enqueuedAt: waitedSince ?? now, reason: "AWS_CAPACITY", vcpu, kind: operation.kind, companyCap: limits.company };
  if ((await deps.store.transact(joinItems(row))).applied) await keepPreparationWatching(deps, operation);
  return { kind: "queued", reason: "AWS_CAPACITY" };
}

/** Where a waiting run stands: its place in line, what holds it, and the room it waits for. For the task view (a later slice serves it); undefined when the run is not in line. */
export interface QueuePlace { position: number; reason: WaitReason; since: string; running: number; maximum: number }

export async function queuePlaceOf(deps: TaskFlowDeps, operationId: string): Promise<QueuePlace | undefined> {
  if (deps.capacity === undefined) return undefined;
  const line = await linePlaceOf(deps, operationId);
  if (line === undefined) return undefined;
  const limits = await deps.capacity.limits();
  const counter = await deps.store.get(companySlotsKey(deps.companyId));
  return { ...line, running: numberOf(counter?.["count"]), maximum: limits.company };
}

/** A run's place in the machine line from the line alone (no limits read): the place (1 is next), what holds it, and since when. Undefined when the run is not in line. The task view reads this. */
export async function linePlaceOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, operationId: string): Promise<{ position: number; reason: WaitReason; since: string } | undefined> {
  const row = waitRowOf(await deps.store.get(waitRowKey(deps.companyId, operationId)));
  if (!inLine(row)) return undefined;
  const mine = (await queryAll(deps.store, { pk: waitPartition(deps.companyId) })).map((item: StoredDocument) => waitRowOf(item)).filter((entry): entry is WaitRow => inLine(entry));
  const ahead = mine.filter((entry) => installBound(entry.reason) === installBound(row.reason) && (entry.enqueuedAt < row.enqueuedAt || (entry.enqueuedAt === row.enqueuedAt && entry.operationId < row.operationId))).length;
  return { position: ahead + 1, reason: row.reason, since: new Date(row.enqueuedAt).toISOString() };
}

/** The grant of a preparation's slot starts its 50 minutes: the watch's limit is what it takes to reach 50 minutes from now. */
export async function restartPreparationWatch(deps: TaskFlowDeps, operation: OperationRecord): Promise<void> {
  if (operation.kind !== "prepare") return;
  await extendPrepareWatch(deps, operation, Date.parse(iso(deps)) - Date.parse(operation.createdAt) + PREPARATION_TIMEOUT_MS);
}
