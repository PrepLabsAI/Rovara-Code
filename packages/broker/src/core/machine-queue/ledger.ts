import { isPublicCompany, PUBLIC_WORKERS } from "../public-compute.js";
// The task queue's ledger (TASK-QUEUE-DESIGN.md sections 3.2 and 3.3): who holds a machine slot, and who waits for one.
//
// The same pattern as the open-task limits (core/task-flow/limits.ts): a counter per scope and a marker per workspace written with "absent", so a repeat can never count twice. Three kinds of row:
//   - the company's counter (`MACHINE_SLOTS/COUNT` in its own partition): machines running (`count`), their vCPUs, and runs waiting (`waiting`);
//   - the install's counter (`MACHINE_SLOTS/INSTALL`, install-wide like the open-task counters' person partition): vCPUs in use, runs waiting for the install's room (`blocked`), and the hold that keeps the cap down for a few
//     minutes after EC2 refused a launch;
//   - a marker per workspace (`SLOT#<workspace>`): the slot a workspace holds, `granted` until a dispatch takes it up, then `running`;
//   - a wait row per run (`MACHINE_WAIT/<operation>`): a run that asked for a machine and was put in line.
// A counter is only ever changed in the transaction that writes or deletes its marker or row, and the reconcile (`reconcile.ts`) sets the counters back from the markers, so a leak is bounded to a minute.
import { WORKFLOW_DISPATCH_DUE_INDEX, change, companyScoped, when, type Condition, type DocumentKey, type StoredDocument, type TransactItem } from "@agentx/contracts";
import type { WaitClass, WaitReason } from "./pick-next.js";

/** What one machine weighs against the install's vCPU room until sized launches report their own (m6i.large). */
export const MACHINE_VCPUS = 2;
/**
 * What a run weighs against the install's room: its machine's vCPUs, but never more than the operator's whole cap. A machine larger than the cap (a 32 vCPU size under a 28 vCPU cap) could otherwise never be granted and would
 * wait its whole time; weighed as the whole cap it runs alone, when the install's room is empty. With no cap, or a cap below one default machine (the operator's way to run nothing), its own vCPUs.
 */
export const roomWeight = (vcpu: number, installVcpu: number | undefined): number => (installVcpu === undefined || installVcpu < MACHINE_VCPUS ? vcpu : Math.min(vcpu, installVcpu));
/** The longest a run waits in line: a person's start 6 hours, background work 24 hours (design 3.5). */
export const MAX_WAIT_MS: Readonly<Record<WaitClass, number>> = { interactive: 6 * 3_600_000, background: 24 * 3_600_000 };
/** The words a run ends with when it waited its whole time. */
export const NO_MACHINE_IN_TIME = "Rovara could not get a machine for this in time. Try again.";
/** The reason a run is ended with when its machine never became usable (the dispatch's budget of tries ran out). */
export const DISPATCH_EXHAUSTED_ERROR = "the worker machine did not become ready in time";
/** Whether an ended run's error says it never got a machine (it waited its whole time in the line, or the dispatch gave up on a machine that never came): the repository was never touched. */
export const neverGotMachine = (error: string | undefined): boolean => error === NO_MACHINE_IN_TIME || error === DISPATCH_EXHAUSTED_ERROR;

export const PUBLIC_SLOTS_KEY: DocumentKey = { pk: "MACHINE_SLOTS", sk: "PUBLIC" };
export const INSTALL_SLOTS_KEY: DocumentKey = { pk: "MACHINE_SLOTS", sk: "INSTALL" };
/** The partition of the sparse index that holds the runs the install's room keeps waiting (every company's). */
export const INSTALL_WAIT_PARTITION = "MACHINE_WAIT#INSTALL";
export const SLOT_MARKER_PREFIX = "SLOT#";

export const slotPartition = (companyId: string): string => companyScoped(companyId, "MACHINE_SLOTS");
export const waitPartition = (companyId: string): string => companyScoped(companyId, "MACHINE_WAIT");
export const companySlotsKey = (companyId: string): DocumentKey => ({ pk: slotPartition(companyId), sk: "COUNT" });
export const slotMarkerKey = (companyId: string, workspaceId: string): DocumentKey => ({ pk: slotPartition(companyId), sk: `${SLOT_MARKER_PREFIX}${workspaceId}` });
export const waitRowKey = (companyId: string, operationId: string): DocumentKey => ({ pk: waitPartition(companyId), sk: `WAIT#${operationId}` });

export interface SlotMarker {
  workspaceId: string;
  operationId: string;
  companyId: string;
  personId: string;
  vcpu: number;
  /** `granted`: the pump or the fast path gave it and no dispatch has taken it up yet. `running`: a dispatch went on with it. */
  state: "granted" | "running";
  grantedAt: number;
  /** Last time a dispatch used the slot (the reconcile leaves a young one alone). */
  seenAt: number;
  /** When the run first asked for a machine: a run sent back by an EC2 shortage keeps this, so it keeps its place. */
  waitedSince: number;
}

export interface WaitRow {
  workspaceId: string;
  operationId: string;
  companyId: string;
  personId: string;
  class: WaitClass;
  enqueuedAt: number;
  reason: WaitReason;
  vcpu: number;
  kind: string;
  /** The company's cap when the row was last judged: another company's pump uses it to share the install's room fairly. */
  companyCap: number;
  /** Set (to the time of the claim) once a pass has claimed the row to end its run for waiting its whole time. Every reader treats such a row as already expired: it is not in line, and the counters no longer count it. */
  expiring?: number;
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const textOf = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

export function markerOf(item: StoredDocument | undefined): SlotMarker | undefined {
  if (item === undefined || item["entityType"] !== "MACHINE_SLOT") return undefined;
  const state = item["state"] === "granted" ? "granted" : "running";
  return {
    workspaceId: textOf(item["workspaceId"]), operationId: textOf(item["operationId"]), companyId: textOf(item["companyId"]), personId: textOf(item["personId"], "system"), vcpu: numberOf(item["vcpu"]) || MACHINE_VCPUS, state,
    grantedAt: numberOf(item["grantedAt"]), seenAt: numberOf(item["seenAt"]), waitedSince: numberOf(item["waitedSince"]) || numberOf(item["grantedAt"]),
  };
}

export function waitRowOf(item: StoredDocument | undefined): WaitRow | undefined {
  if (item === undefined || item["entityType"] !== "MACHINE_WAIT") return undefined;
  const reason = item["reason"] === "INSTALL" || item["reason"] === "AWS_CAPACITY" ? item["reason"] : "COMPANY";
  return {
    workspaceId: textOf(item["workspaceId"]), operationId: textOf(item["operationId"]), companyId: textOf(item["companyId"]), personId: textOf(item["personId"], "system"), class: item["class"] === "background" ? "background" : "interactive",
    enqueuedAt: numberOf(item["enqueuedAt"]), reason, vcpu: numberOf(item["vcpu"]) || MACHINE_VCPUS, kind: typeof item["kind"] === "string" ? item["kind"] : "task", companyCap: numberOf(item["companyCap"]),
    ...(item["expiring"] === undefined || item["expiring"] === null ? {} : { expiring: numberOf(item["expiring"]) }),
  };
}

/** A wait row that is in line: present and not claimed for expiry (a claimed row counts as already expired for every reader). */
export const inLine = (row: WaitRow | undefined): row is WaitRow => row !== undefined && row.expiring === undefined;

/** Whether a reason is the install's (its rows sit in the install-wide index). */
export const installBound = (reason: WaitReason): boolean => reason !== "COMPANY";

const dueSort = (row: Pick<WaitRow, "enqueuedAt" | "companyId" | "operationId">): string => `${String(Math.max(0, Math.trunc(row.enqueuedAt))).padStart(15, "0")}#${row.companyId}#${row.operationId}`;

/** The stored form of a wait row. A row bound by the install also sits in the install-wide index. */
export function waitRowDocument(row: WaitRow): StoredDocument {
  return {
    ...waitRowKey(row.companyId, row.operationId), entityType: "MACHINE_WAIT", workspaceId: row.workspaceId, operationId: row.operationId, companyId: row.companyId, personId: row.personId, class: row.class,
    enqueuedAt: row.enqueuedAt, reason: row.reason, vcpu: row.vcpu, kind: row.kind, companyCap: row.companyCap, ...installIndexFields(row),
  };
}

/** The index attributes of a row bound by the install: set them, or (for a row the company binds) none. */
export function installIndexFields(row: Pick<WaitRow, "reason" | "enqueuedAt" | "companyId" | "operationId">): Record<string, string> {
  return installBound(row.reason) ? { [WORKFLOW_DISPATCH_DUE_INDEX.partitionKey]: INSTALL_WAIT_PARTITION, [WORKFLOW_DISPATCH_DUE_INDEX.sortKey]: dueSort(row) } : {};
}

export function indexOps(row: Pick<WaitRow, "reason" | "enqueuedAt" | "companyId" | "operationId">) {
  return installBound(row.reason)
    ? [change.set(WORKFLOW_DISPATCH_DUE_INDEX.partitionKey, INSTALL_WAIT_PARTITION), change.set(WORKFLOW_DISPATCH_DUE_INDEX.sortKey, dueSort(row))]
    : [change.remove(WORKFLOW_DISPATCH_DUE_INDEX.partitionKey), change.remove(WORKFLOW_DISPATCH_DUE_INDEX.sortKey)];
}

/** What the install's counter says about the cap now: the operator's number, lowered while a hold from an EC2 shortage lasts. */
export interface InstallCap { cap: number; held: boolean }
export function installCapOf(installVcpu: number | undefined, install: StoredDocument | undefined, now: number): InstallCap | undefined {
  const holdUntil = numberOf(install?.["holdUntil"]);
  const held = holdUntil > now && typeof install?.["holdCap"] === "number";
  if (!held) return installVcpu === undefined ? undefined : { cap: installVcpu, held: false };
  const holdCap = numberOf(install?.["holdCap"]);
  return { cap: installVcpu === undefined ? holdCap : Math.min(installVcpu, holdCap), held: true };
}

const noWaiters = (attribute: string): Condition => when.or(when.notExists(attribute), when.lte(attribute, 0));
// A counter row that is not there yet counts as nothing in use: it has room only when the cap itself leaves room for one.
const hasRoom = (cap: number): Condition => (cap > 0 ? when.or(when.notExists("count"), when.lt("count", cap)) : when.lt("count", cap));
const installRoom = (cap: InstallCap, vcpu: number): Condition => (cap.cap >= vcpu ? when.or(when.notExists("vcpu"), when.lte("vcpu", cap.cap - vcpu)) : when.lte("vcpu", cap.cap - vcpu));

export interface TakeInput {
  companyId: string;
  marker: SlotMarker;
  companyCap: number;
  install: InstallCap | undefined;
}

/**
 * The steps that give a workspace a slot: the company's counter and the install's rise and the marker is written once. `fast` is a start nobody queued ahead of: it also needs the company's line and the install's line
 * to be empty, so it never jumps ahead of a run that is waiting. The pump's grant does not (it chooses the order itself).
 */
export function takeItems(input: TakeInput, options: { fast: boolean; fromWait?: Pick<WaitRow, "reason">; /** The operator's drain: the slot is counted but no cap is asked. */ unlimited?: boolean }): TransactItem[] {
  const { marker, companyId, install } = input;
  const publicWork = isPublicCompany(companyId);
  const unlimited = !publicWork && options.unlimited === true;
  const fastCompany: Condition[] = options.fast ? [noWaiters("waiting")] : [];
  const fastInstall: Condition[] = options.fast ? [noWaiters("blocked")] : [];
  const left = options.fromWait;
  const companyConditions = unlimited ? [] : [hasRoom(publicWork ? Math.min(1, input.companyCap) : input.companyCap), ...fastCompany];
  const installConditions = unlimited ? [] : [...(install === undefined ? [] : [installRoom(install, marker.vcpu)]), ...fastInstall];
  return [
    { kind: "update", key: companySlotsKey(companyId), ops: [change.add("count", 1), change.add("vcpu", marker.vcpu), ...(left === undefined ? [] : [change.add("waiting", -1)]), change.set("entityType", "MACHINE_SLOT_COUNT")], ...(companyConditions.length === 0 ? {} : { condition: when.and(...companyConditions) }) },
    { kind: "update", key: INSTALL_SLOTS_KEY, ops: [change.add("vcpu", marker.vcpu), ...(left !== undefined && installBound(left.reason) ? [change.add("blocked", -1)] : []), change.set("entityType", "MACHINE_SLOT_COUNT")], ...(installConditions.length === 0 ? {} : { condition: when.and(...installConditions) }) },
    { kind: "put", item: markerDocument(marker), condition: when.absent() },
    ...(publicWork ? [{ kind: "update" as const, key: PUBLIC_SLOTS_KEY, ops: [change.add("count", 1)],
      condition: when.or(when.absent(), when.and(when.gte("count", 0), when.lt("count", PUBLIC_WORKERS))) }] : []),
  ];
}

export function markerDocument(marker: SlotMarker): StoredDocument {
  return { ...slotMarkerKey(marker.companyId, marker.workspaceId), entityType: "MACHINE_SLOT", workspaceId: marker.workspaceId, operationId: marker.operationId, companyId: marker.companyId, personId: marker.personId, vcpu: marker.vcpu, state: marker.state, grantedAt: marker.grantedAt, seenAt: marker.seenAt, waitedSince: marker.waitedSince };
}

/**
 * The steps that give a slot back, once: the marker must still be there (and, for the reconcile, still the one it read: a dispatch that used the slot since changed `seenAt`). A counter that drifted is set right by the reconcile,
 * never by failing a release.
 */
export function releaseItems(marker: SlotMarker, options: { unusedSince?: boolean } = {}): TransactItem[] {
  return [
    { kind: "update", key: companySlotsKey(marker.companyId), ops: [change.add("count", -1), change.add("vcpu", -marker.vcpu)] },
    { kind: "update", key: INSTALL_SLOTS_KEY, ops: [change.add("vcpu", -marker.vcpu)] },
    ...(isPublicCompany(marker.companyId) ? [{ kind: "update" as const, key: PUBLIC_SLOTS_KEY, ops: [change.add("count", -1)], condition: when.gte("count", 1) }] : []),
    { kind: "delete", key: slotMarkerKey(marker.companyId, marker.workspaceId), condition: options.unusedSince === true ? when.and(when.present(), when.eq("seenAt", marker.seenAt)) : when.present() },
  ];
}

/** The steps that put a run in line: its row, and the counters of the line it joins. */
export function joinItems(row: WaitRow): TransactItem[] {
  return [
    { kind: "put", item: waitRowDocument(row), condition: when.absent() },
    { kind: "update", key: companySlotsKey(row.companyId), ops: [change.add("waiting", 1), change.set("entityType", "MACHINE_SLOT_COUNT")] },
    ...(installBound(row.reason) ? [{ kind: "update" as const, key: INSTALL_SLOTS_KEY, ops: [change.add("blocked", 1), change.set("entityType", "MACHINE_SLOT_COUNT")] }] : []),
  ];
}

/** The row is still there AND still in the line it was read in: a pump pass that moved it to another line (changing the install's `blocked`) since makes a leave or a grant that read the old line fail, and it is tried again. */
export const whileInLine = (row: Pick<WaitRow, "reason">): Condition => when.and(when.present(), when.eq("reason", row.reason));

/** What a grant's delete of the row needs: in its line, and not claimed by an expiry (the pump sets `expiring` before it ends a run, so a grant and an expiry of one row cannot both apply). */
export const grantable = (row: Pick<WaitRow, "reason">): Condition => when.and(whileInLine(row), when.notExists("expiring"));

/** The counter steps of a run leaving line: the company's `waiting` and, for an install-bound row, the install's `blocked`, each down one. */
const leaveCounters = (row: Pick<WaitRow, "companyId" | "reason">): TransactItem[] => [
  { kind: "update", key: companySlotsKey(row.companyId), ops: [change.add("waiting", -1)] },
  ...(installBound(row.reason) ? [{ kind: "update" as const, key: INSTALL_SLOTS_KEY, ops: [change.add("blocked", -1)] }] : []),
];

/**
 * The steps that claim a row for expiry: it is marked `expiring` (still in its line, not already claimed) and leaves the counters in the same transaction, so a row that is being ended is not counted as waiting.
 * The leave that follows (`leaveItems` of a claimed row) only deletes the row.
 */
export function claimItems(row: WaitRow, now: number): TransactItem[] {
  return [
    { kind: "update", key: waitRowKey(row.companyId, row.operationId), ops: [change.set("expiring", now)], condition: when.and(whileInLine(row), when.notExists("expiring")) },
    ...leaveCounters(row),
  ];
}

/**
 * The steps that take a run out of line without a grant (it was closed, or its time ran out): the row must still be there. A claimed row already left the counters when it was claimed, so only its row goes.
 * A leave that read the row unclaimed also needs it to still be unclaimed: a claim that landed since already took the counters down, so this leave fails and is read again (and then deletes only the row).
 */
export function leaveItems(row: WaitRow): TransactItem[] {
  return [
    { kind: "delete", key: waitRowKey(row.companyId, row.operationId), condition: row.expiring === undefined ? when.and(whileInLine(row), when.notExists("expiring")) : whileInLine(row) },
    ...(row.expiring === undefined ? leaveCounters(row) : []),
  ];
}

/** The steps that move a waiting run to another line (the cap that holds it changed). */
export function moveItems(row: WaitRow, to: WaitReason): TransactItem[] {
  const moved = { ...row, reason: to };
  const blocked = installBound(row.reason) === installBound(to) ? 0 : installBound(to) ? 1 : -1;
  return [
    { kind: "update", key: waitRowKey(row.companyId, row.operationId), ops: [change.set("reason", to), change.set("companyCap", row.companyCap), ...indexOps(moved)], condition: when.and(when.eq("reason", row.reason), when.notExists("expiring")) },
    ...(blocked === 0 ? [] : [{ kind: "update" as const, key: INSTALL_SLOTS_KEY, ops: [change.add("blocked", blocked)] }]),
  ];
}
