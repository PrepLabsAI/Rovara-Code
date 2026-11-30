// PR-SYNC-1: the rules that say WHEN Rovara may merge a base branch into a pull request, beside the decisions of branch-sync.ts (whether a sync is needed at all). One pure function, `holdOnSync`, answers "not now, and why".
// Owner decisions 2026-11-30 (PR-SYNC-DESIGN-FABLE-REVIEW.md): update only onto a base whose checks pass; leave a branch that is merely behind alone when the base uses a merge queue (a conflict is still fixed);
// pause a pull request nobody (a person) has touched for 3 days; wait for 15 quiet minutes on the base before fixing a conflict; at most 2 updates running in one repository.
// Round 2 (review 2026-11-30): a person's own ask (the Merge press, a conflict Retry or go-ahead) is never held by an automatic wait (idle, quiet time, a running base, a full repository, an optional red check); it is held only
// by a base whose REQUIRED checks fail (or a merge queue, which makes the update unneeded). No automatic wait lasts for ever: a running base head is waited on for 10 minutes after its commit, and the other waits end 2 hours
// after they were first said. A base that cannot be read is not a reason to hold. Every hold is said once on the task (branch-sync.ts), not only logged.
import {
  BRANCH_SYNC_ASK_MINUTES, BRANCH_SYNC_HOLD_MAX_HOURS, BRANCH_SYNC_IDLE_DAYS, BRANCH_SYNC_PENDING_WAIT_MINUTES, BRANCH_SYNC_QUIET_MINUTES, BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX, prHeadKey, queryAll,
  type BaseBranchState, type BranchSyncReason, type DocumentStore, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { prHeadItems, taskRecordKey } from "../merge/store.js";

/** Why a sync is not started now. Fixed words for the log and for the line said on the task. */
export type SyncHold = "merge_queue" | "idle" | "base_failing" | "base_action_required" | "base_pending" | "base_busy" | "repository_busy";

/** The holds that end by themselves after `SYNC_HOLD_MAX_MS` from the first time they were said. The others end when their cause does (a touch, a green base) or are not a wait at all (a queue). */
export const BOUNDED_HOLDS: readonly SyncHold[] = ["base_pending", "base_busy", "repository_busy"];

/** What the pass read of the base branch, in the shapes the rules compare. */
export interface BaseFacts {
  checks: BaseBranchState["checks"];
  /** Whether `checks` is the verdict of the branch's required checks or of every check. Absent: every check. */
  basis?: "required" | "all" | undefined;
  /** When the base's head commit was made (ms), when the host said. */
  committedAt?: number | undefined;
  mergeQueue?: boolean | undefined;
}

/** The host's answer as facts; a base that could not be read is `undefined` (not known: never a reason to hold). */
export function baseFactsOf(state: BaseBranchState | undefined): BaseFacts | undefined {
  if (state === undefined) return undefined;
  const committed = state.committedAt === undefined ? undefined : Date.parse(state.committedAt);
  return {
    checks: state.checks, ...(state.checksBasis === undefined ? {} : { basis: state.checksBasis }),
    ...(committed === undefined || !Number.isFinite(committed) ? {} : { committedAt: committed }), ...(state.mergeQueue === undefined ? {} : { mergeQueue: state.mergeQueue }),
  };
}

export const SYNC_IDLE_MS = BRANCH_SYNC_IDLE_DAYS * 86_400_000;
export const SYNC_QUIET_MS = BRANCH_SYNC_QUIET_MINUTES * 60_000;
export const SYNC_PENDING_WAIT_MS = BRANCH_SYNC_PENDING_WAIT_MINUTES * 60_000;
export const SYNC_HOLD_MAX_MS = BRANCH_SYNC_HOLD_MAX_HOURS * 3_600_000;
export const SYNC_ASK_MS = BRANCH_SYNC_ASK_MINUTES * 60_000;

/** Whether nobody has touched the pull request for the idle time. No known touch is not idle: the pass seeds the clock the first time it sees a task. */
export const isIdle = (activityAt: number | undefined, now: number): boolean => activityAt !== undefined && now - activityAt >= SYNC_IDLE_MS;

/** Whether a person's ask (a Merge press) is still standing. */
export const isAsked = (askedAt: number | undefined, now: number): boolean => askedAt !== undefined && now - askedAt >= 0 && now - askedAt <= SYNC_ASK_MS;

type HoldInput = {
  reason: BranchSyncReason; now: number; activityAt: number | undefined; base: BaseFacts | undefined; runningInRepository: number;
  /** A person asked for this update (the Merge press, a conflict Retry or go-ahead). */
  asked?: boolean | undefined;
  heldMs?: Partial<Record<SyncHold, number>> | undefined;
};

/** The holds that come from the base branch's state. A base that could not be read holds nothing. */
function baseHold(input: HoldInput, base: BaseFacts, over: (hold: SyncHold) => boolean): SyncHold | undefined {
  const asked = input.asked === true;
  if (base.checks === "failing" && (!asked || base.basis === "required")) return "base_failing";
  if (asked) return undefined;
  if (base.checks === "action_required") return "base_action_required";
  const age = base.committedAt === undefined ? undefined : input.now - base.committedAt;
  if (base.checks === "pending" && age !== undefined && age < SYNC_PENDING_WAIT_MS && !over("base_pending")) return "base_pending";
  if (input.reason === "conflict" && age !== undefined && age < SYNC_QUIET_MS && !over("base_busy")) return "base_busy";
  return undefined;
}

/**
 * The first rule that says "not now", or undefined when a sync may start.
 * - `merge_queue`: the base merges through a queue, which tests the merge itself: a branch that is only behind is left alone (a conflict is still fixed). Even a person's ask is not served: the update is not needed.
 * - `idle`: no person has touched the pull request for 3 days; any touch resumes it, and an ask is one.
 * - `base_failing`: the base's required checks fail (when the host does not say which are required, any check failing). A person's ask is held only when it is the REQUIRED checks that fail.
 * - `base_action_required`: a check on the base waits for someone to approve it. Not held for a person's ask.
 * - `base_pending`: the base head's checks are still running, for 10 minutes after its commit (a head with no known commit time is not waited on). Not held for a person's ask.
 * - `base_busy`: a conflict waits until the base has had no new commit for 15 minutes. Not held for a person's ask.
 * - `repository_busy`: two updates already run in this repository. Not held for a person's ask.
 * A base that could not be read (`base` undefined or `unknown`) holds nothing. `heldMs` is how long each hold has been standing (from the first time it was said); a bounded hold older than 2 hours is over.
 */
export function holdOnSync(input: HoldInput): SyncHold | undefined {
  const asked = input.asked === true;
  const over = (hold: SyncHold): boolean => (input.heldMs?.[hold] ?? 0) >= SYNC_HOLD_MAX_MS;
  if (input.reason === "behind" && input.base?.mergeQueue === true) return "merge_queue";
  if (!asked && isIdle(input.activityAt, input.now)) return "idle";
  const fromBase = input.base === undefined ? undefined : baseHold(input, input.base, over);
  if (fromBase !== undefined) return fromBase;
  return !asked && input.runningInRepository >= BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX && !over("repository_busy") ? "repository_busy" : undefined;
}

// ---- the updates running in one repository

/** How long a running update is believed without its marker being checked again: a crashed one frees its place after this. */
const RUNNING_LEASE_MS = 2 * 3_600_000;
const RUNNING_PREFIX = "sync:";

/**
 * The row that says "an update started here": an entry of the repository's pull request index (`prHeadItems`, the family that already holds a row for each head), keyed `sync:<task>:<number>`, with the time it started.
 * No new record family. Written in the transaction that starts the sync.
 */
export function runningSyncItem(input: { orgId: OrgId; repositoryKey: string; taskId: string; repositoryId: string; number: number; now: number; ttlAttribute?: string | undefined }): TransactItem {
  const [row] = prHeadItems({ orgId: input.orgId, repositoryKey: input.repositoryKey, headSha: `${RUNNING_PREFIX}${input.taskId}:${String(input.number)}`, taskId: input.taskId, repositoryId: input.repositoryId, number: input.number }, input.now, input.ttlAttribute);
  if (row?.kind !== "put") throw new Error("the pull request index row is a put");
  return { ...row, item: { ...row.item, syncStartedAt: input.now } };
}

/** How many OTHER tasks have an update running in the repository now: a row of the index whose task still holds a merge marker, and which started within the lease. A row that no longer matches is simply not counted. */
export async function countRunningSyncs(store: Pick<DocumentStore, "query" | "get">, input: { orgId: OrgId; repositoryKey: string; exceptTaskId: string; now: number }): Promise<number> {
  const { pk } = prHeadKey(input.orgId, input.repositoryKey.toLowerCase(), "x");
  const rows = await queryAll(store, { pk, sk: { op: "beginsWith", prefix: RUNNING_PREFIX } });
  const repositories = new Map<string, unknown>();
  for (const row of rows) {
    const started = row["syncStartedAt"];
    if (row["orgId"] !== input.orgId || typeof row["taskId"] !== "string" || row["taskId"] === input.exceptTaskId || typeof started !== "number" || input.now - started > RUNNING_LEASE_MS) continue;
    repositories.set(row["taskId"], row["repositoryId"]);
  }
  let running = 0;
  for (const taskId of repositories.keys()) {
    const task = await store.get(taskRecordKey(taskId));
    const marker = (task?.["workflow"] as { branchSync?: { repositoryId?: unknown } } | undefined)?.branchSync;
    // The marker must be for the repository of this row (a task with pull requests in two repositories counts in the one it is updating).
    if (task?.["companyId"] === input.orgId && marker !== undefined && (marker.repositoryId === undefined || marker.repositoryId === repositories.get(taskId))) running += 1;
  }
  return running;
}
