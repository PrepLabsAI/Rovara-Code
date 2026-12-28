// Port lane L7a: the merge core's state, on W0's document store. The keys are the ones Cloud uses (contracts `mergeTrackingKey`, `prHeadKey`, `mergeCommitIndexKey`; the task's own partition
// `DEVTASK#<taskId>`, a named exception to company scoping), so Cloud and Code share one layout (decision 45.6) and no data moves.
//
// Cloud wrote these with DynamoDB commands and expression strings. Here every write is a `TransactItem` of the port, with conditions as data; the callers add them to the transaction of the
// change that caused them, as before.
import { workflowWriteOps } from "../task-flow/flow-guard.js";
import {
  INDEX_EXPIRY_ATTRIBUTE, MergeTrackingItemSchema, ReadyHoldSchema, change, mergeTrackingKey, prHeadKey, queryAll, when,
  type Condition, type DocumentStore, type MergeTrackingItem, type OrgId, type ReadyHold, type StoredDocument, type TransactItem, type WorkflowSnapshot,
} from "@agentx/contracts";

/** A plain JSON document: no `undefined` member anywhere (the port refuses one). */
export function plain<T extends object>(value: T): StoredDocument {
  return JSON.parse(JSON.stringify(value)) as StoredDocument;
}

/** The key of the task's own record (the task-flow lane owns the record; the merge core writes only its `workflow` field, guarded by the workflow's revision). */
export const taskRecordKey = (taskId: string): { pk: string; sk: "META" } => ({ pk: `DEVTASK#${taskId}`, sk: "META" });
/** The sweep's row for a task: when it was last observed, and where a tracking pass that ran out of requests stopped. */
export const recoveryRowKey = (taskId: string): { pk: "WORKFLOW_MERGE_RECOVERY"; sk: string } => ({ pk: "WORKFLOW_MERGE_RECOVERY", sk: `TASK#${taskId}` });

// ---- the tracking items

const TRACKING_FIELDS = [
  "orgId", "taskId", "repositoryId", "number", "version", "headSha", "draft", "state", "baseBranch", "ci", "ciBasis", "ciNoneReason", "ciUnreadableSince", "ciMissingChecks", "ciMissingSince", "checksEverSeen", "failingChecks", "review", "approval",
  "branch", "hostHold", "headByRovara", "lastRovaraPushAt", "readyAt", "readyHold", "reviewersRequestedAt", "nudges", "syncs", "mergeClaim", "decisionDigest", "observedAt", "ciMarked", "ciMarkedSince", "ciEval", "ciEvalSince",
] as const;

/**
 * Rollback safety for `readyHold` (review of the no-company hold): the stored item is read strictly, so a hold reason an older build does not know would make that build read NO item and then fail to create one
 * (it exists): tracking stuck. A hold reason added after the first build that stored holds is therefore stored as one that build knows, with a fixed marker in `detail`, and read back here. An older build reads it as
 * "the autonomy could not be read" (true enough, and its own next pass writes its own hold). And a stored hold this build cannot read is dropped, never the whole item: the hold only picks the words of a refusal.
 */
const STORED_AS_UNREADABLE: ReadonlyArray<ReadyHold["reason"]> = ["autonomy_no_company"];
const storedHold = (hold: ReadyHold): ReadyHold => (STORED_AS_UNREADABLE.includes(hold.reason) ? { reason: "autonomy_unreadable", detail: hold.reason } : hold);
function readStoredHold(stored: unknown): ReadyHold | undefined {
  const parsed = ReadyHoldSchema.safeParse(stored);
  if (!parsed.success) return undefined;
  const marker = STORED_AS_UNREADABLE.find((reason) => parsed.data.reason === "autonomy_unreadable" && parsed.data.detail === reason);
  return marker === undefined ? parsed.data : { reason: marker };
}

/** A stored item as the schema reads it, or undefined (never an item of another org or task). */
export function trackingItemOf(stored: Record<string, unknown> | undefined, orgId: OrgId, taskId: string): MergeTrackingItem | undefined {
  if (stored === undefined || stored["orgId"] !== orgId || stored["taskId"] !== taskId) return undefined;
  const picked: Record<string, unknown> = {};
  for (const field of TRACKING_FIELDS) if (stored[field] !== undefined) picked[field] = stored[field];
  // Dual read (item C4): an item written before the host account id got its neutral name keeps the old spelling for the approval's account; it reads as `hostUserId` and is rewritten that way.
  const approval = picked["approval"];
  if (approval !== null && typeof approval === "object" && !Array.isArray(approval) && "githubUserId" in approval) {
    const { githubUserId, ...rest } = approval as Record<string, unknown>;
    picked["approval"] = "hostUserId" in rest ? rest : { ...rest, hostUserId: githubUserId };
  }
  if (picked["readyHold"] !== undefined) {
    const hold = readStoredHold(picked["readyHold"]);
    if (hold === undefined) delete picked["readyHold"]; else picked["readyHold"] = hold;
  }
  const parsed = MergeTrackingItemSchema.safeParse(picked);
  return parsed.success ? parsed.data : undefined;
}

/**
 * An item stored under this org and task that the schema cannot read (a value an older or newer build wrote, a field cut short): what is still safe to say about it. `trackingItemOf` reads it as nothing, so a
 * pass wrote a create (`when.absent()`) that never applied and the pull request stayed stuck. The pass now replaces it (`trackingWriteItem`'s `replacing`), keeping what the schema still reads of the parts only
 * other writers change: the merge claim (the guard against a second merge), the review nudges and the day's branch syncs. A merge claim that is stored but cannot be read is never dropped: `claimUnreadable`
 * says the item is left as it is (the pass fails and says why). An item of another org or task, and a readable item, are not this (undefined).
 */
export interface UnreadableTracking {
  /** The version as stored (the replacing write is conditioned on exactly this; undefined: the item has none). */
  version: unknown;
  /** The version the replacing item takes: one above the stored one when that is a count, else 1. */
  nextVersion: number;
  nudges?: MergeTrackingItem["nudges"];
  syncs?: MergeTrackingItem["syncs"];
  mergeClaim?: MergeTrackingItem["mergeClaim"];
  claimUnreadable: boolean;
}

export function unreadableTrackingOf(stored: Record<string, unknown> | undefined, orgId: OrgId, taskId: string): UnreadableTracking | undefined {
  if (stored === undefined || stored["orgId"] !== orgId || stored["taskId"] !== taskId || trackingItemOf(stored, orgId, taskId) !== undefined) return undefined;
  const nudges = MergeTrackingItemSchema.shape.nudges.safeParse(stored["nudges"]);
  const syncs = MergeTrackingItemSchema.shape.syncs.safeParse(stored["syncs"]);
  const claim = MergeTrackingItemSchema.shape.mergeClaim.safeParse(stored["mergeClaim"]);
  const version = stored["version"];
  return {
    version, nextVersion: typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version + 1 : 1,
    ...(nudges.success ? { nudges: nudges.data } : {}), ...(syncs.success ? { syncs: syncs.data } : {}),
    ...(claim.success && claim.data !== undefined ? { mergeClaim: claim.data } : {}),
    claimUnreadable: stored["mergeClaim"] !== undefined && !claim.success,
  };
}

export async function readTrackingItem(store: Pick<DocumentStore, "get">, taskId: string, repositoryId: string, number: number): Promise<Record<string, unknown> | undefined> {
  return store.get(mergeTrackingKey(taskId, repositoryId, number));
}

/** The task's tracking items, read from its partition and checked against the task's org; an item that does not read is left out. `mergeClaim` is included (the view drops it). */
export async function readMergeTracking(store: Pick<DocumentStore, "query">, taskId: string, orgId: OrgId): Promise<MergeTrackingItem[]> {
  const items: MergeTrackingItem[] = [];
  for (const stored of await queryAll(store, { pk: `DEVTASK#${taskId}`, sk: { op: "beginsWith", prefix: "MERGE_TRACKING#" } })) {
    const item = trackingItemOf(stored, orgId, taskId);
    if (item !== undefined) items.push(item);
  }
  return items.sort((left, right) => left.repositoryId.localeCompare(right.repositoryId) || left.number - right.number);
}

/** The item as the task view shows it: without the merge claim. */
export function publicTrackingItem(item: MergeTrackingItem): Omit<MergeTrackingItem, "mergeClaim" | "readyHold" | "hostHold"> {
  const { mergeClaim: _claim, readyHold: _hold, hostHold: _host, ...rest } = item; // eslint-disable-line @typescript-eslint/no-unused-vars -- left out on purpose
  return rest;
}

const OPTIONAL_FIELDS = ["hostHold", "ciNoneReason", "approval", "lastRovaraPushAt", "readyAt", "readyHold", "reviewersRequestedAt", "ciUnreadableSince", "ciMissingChecks", "ciMissingSince", "ciMarked", "ciMarkedSince", "ciEval", "ciEvalSince"] as const;

/** What a put of a tracking item that has no readable prior one requires: the key is free, or (`replacing`) the item stored there is still this org's and task's at exactly the version that was read. */
function createCondition(next: Pick<MergeTrackingItem, "orgId" | "taskId">, replacing: Pick<UnreadableTracking, "version"> | undefined): Condition {
  if (replacing === undefined) return when.absent();
  return when.and(when.eq("orgId", next.orgId), when.eq("taskId", next.taskId), replacing.version === undefined ? when.notExists("version") : when.eq("version", replacing.version as never));
}

/**
 * The write of the next tracking item: a create when there is no stored one, else an update conditioned on the version read. It never removes `mergeClaim`. `replacing` is the stored item the schema cannot read
 * (`unreadableTrackingOf`): it is replaced whole, only if it is still exactly the version read (a writer that got there first is not overwritten) and still this org's and task's; the caller has put the claim it
 * carried into `written`.
 */
export function trackingWriteItem(prior: MergeTrackingItem | undefined, written: MergeTrackingItem, replacing?: Pick<UnreadableTracking, "version">): TransactItem {
  const next = written.readyHold === undefined ? written : { ...written, readyHold: storedHold(written.readyHold) };
  const key = mergeTrackingKey(next.taskId, next.repositoryId, next.number);
  if (prior === undefined) return { kind: "put", item: plain({ ...key, entityType: "MERGE_TRACKING", ...next }), condition: createCondition(next, replacing) };
  const ops = [];
  for (const field of TRACKING_FIELDS) {
    if (field === "mergeClaim" || field === "orgId" || field === "taskId") continue;
    const value = next[field as keyof MergeTrackingItem];
    if (value === undefined) {
      if ((OPTIONAL_FIELDS as readonly string[]).includes(field)) ops.push(change.remove([field]));
    } else {
      ops.push(change.set([field], JSON.parse(JSON.stringify(value)) as never));
    }
  }
  return { kind: "update", key, ops, condition: when.and(when.eq("version", prior.version), when.eq("orgId", next.orgId), when.eq("taskId", next.taskId)) };
}

// ---- the head index

/** How long a head's index item lives after it was written (the store's expiry): a task's pull request does not outlive it. */
const HEAD_INDEX_RETENTION_SECONDS = 90 * 86_400;

/** The index items for a pull request's head and its branch: put with the change that records the head, in the same transaction. A later head is another item. */
export function prHeadItems(
  input: { orgId: OrgId; repositoryKey: string; headSha: string; taskId: string; repositoryId: string; number: number; branch?: string | undefined },
  now: number,
  ttlAttribute: string = INDEX_EXPIRY_ATTRIBUTE,
): TransactItem[] {
  const repositoryKey = input.repositoryKey.toLowerCase();
  const expires = Math.floor(now / 1_000) + HEAD_INDEX_RETENTION_SECONDS;
  const item = (sk: string): TransactItem => ({
    kind: "put",
    item: plain({ ...prHeadKey(input.orgId, repositoryKey, sk), entityType: "PR_HEAD", orgId: input.orgId, taskId: input.taskId, repositoryId: input.repositoryId, number: input.number, [ttlAttribute]: expires }),
  });
  return [item(input.headSha), ...(input.branch === undefined ? [] : [item(`branch:${input.branch}`)])];
}

// ---- the task's workflow

/** The write of the task's next workflow snapshot: only if the workflow is still at the revision the caller read and the task is not closed. */
export function workflowUpdateItem(taskId: string, next: WorkflowSnapshot, expectedRevision: number, read?: WorkflowSnapshot): TransactItem {
  // With the workflow the caller read, only the keys that differ are written and the stored `flow` is carried forward (see flow-guard.ts); without it the whole workflow is written.
  const write = workflowWriteOps(read, next, { ownsFlow: true });
  return {
    kind: "update", key: taskRecordKey(taskId), ops: [...write.ops, change.set(["updatedAt"], next.updatedAt)],
    condition: when.and(when.eq(["workflow", "revision"], expectedRevision), when.notExists("closedAt"), ...write.guard),
  };
}
