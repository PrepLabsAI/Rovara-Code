// PR-SYNC-1: the rules that say WHEN Rovara may merge a base branch into a pull request, beside the decisions of branch-sync.ts (whether a sync is needed at all). One pure function, `holdOnSync`, answers "not now, and why".
// Owner decisions 2026-11-30 (PR-SYNC-DESIGN-FABLE-REVIEW.md): update only onto a base whose own checks pass; leave a branch that is merely behind alone when the base uses a merge queue (a conflict is still fixed);
// pause a pull request nobody (a person) has touched for 3 days; wait for 15 quiet minutes on the base before fixing a conflict, but never before the sync a person's Merge press asks for; at most 2 updates
// running in one repository. A hold is only logged: the status words are the next step's.
import {
  BRANCH_SYNC_IDLE_DAYS, BRANCH_SYNC_QUIET_MINUTES, BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX, INDEX_EXPIRY_ATTRIBUTE, prHeadKey, queryAll,
  type BaseBranchState, type BranchSyncReason, type DocumentStore, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { plain, taskRecordKey } from "../merge/store.js";

/** Why a sync is not started now. Fixed words for the log (and, later, the status line). */
export type SyncHold = "merge_queue" | "idle" | "base_unknown" | "base_failing" | "base_pending" | "base_busy" | "repository_busy";

/** What the pass read of the base branch, in the shapes the rules compare. */
export interface BaseFacts {
  checks: BaseBranchState["checks"];
  /** When the base's head commit was made (ms), when the host said. */
  committedAt?: number | undefined;
  mergeQueue?: boolean | undefined;
}

/** The host's answer as facts; a base that could not be read is `undefined` (never "fine"). */
export function baseFactsOf(state: BaseBranchState | undefined): BaseFacts | undefined {
  if (state === undefined) return undefined;
  const committed = state.committedAt === undefined ? undefined : Date.parse(state.committedAt);
  return { checks: state.checks, ...(committed === undefined || !Number.isFinite(committed) ? {} : { committedAt: committed }), ...(state.mergeQueue === undefined ? {} : { mergeQueue: state.mergeQueue }) };
}

export const SYNC_IDLE_MS = BRANCH_SYNC_IDLE_DAYS * 86_400_000;
export const SYNC_QUIET_MS = BRANCH_SYNC_QUIET_MINUTES * 60_000;

/** Whether nobody has touched the pull request for the idle time. No known touch is not idle: the pass seeds the clock the first time it sees a task. */
export const isIdle = (activityAt: number | undefined, now: number): boolean => activityAt !== undefined && now - activityAt >= SYNC_IDLE_MS;

/**
 * The first rule that says "not now", or undefined when a sync may start.
 * - `merge_queue`: the base merges through a queue, which tests the merge itself: a branch that is only behind is left alone (a conflict is still fixed).
 * - `idle`: no person has touched the pull request for 3 days; any touch resumes it (the Merge press is one).
 * - `base_unknown`, `base_pending`, `base_failing`: update only onto a base whose checks passed (none at all counts as passing).
 * - `base_busy`: a conflict waits until the base has had no new commit for 15 minutes. Never asked of the sync a person's Merge press needs: that path is `reason: "behind"`, which has no such wait.
 * - `repository_busy`: two updates already run in this repository.
 */
export function holdOnSync(input: { reason: BranchSyncReason; now: number; activityAt: number | undefined; base: BaseFacts | undefined; runningInRepository: number }): SyncHold | undefined {
  const { base } = input;
  if (input.reason === "behind" && base?.mergeQueue === true) return "merge_queue";
  if (isIdle(input.activityAt, input.now)) return "idle";
  if (base === undefined || base.checks === "unknown") return "base_unknown";
  if (base.checks === "failing") return "base_failing";
  if (base.checks === "pending") return "base_pending";
  if (input.reason === "conflict" && base.committedAt !== undefined && input.now - base.committedAt < SYNC_QUIET_MS) return "base_busy";
  if (input.runningInRepository >= BRANCH_SYNCS_RUNNING_PER_REPOSITORY_MAX) return "repository_busy";
  return undefined;
}

// ---- the updates running in one repository

/** How long a running update is believed without its marker being checked again: a crashed one frees its place after this. */
const RUNNING_LEASE_MS = 2 * 3_600_000;
const RUNNING_RETENTION_SECONDS = 86_400;
const RUNNING_PREFIX = "sync:";

const runningKey = (orgId: OrgId, repositoryKey: string, taskId: string, number: number) => prHeadKey(orgId, repositoryKey.toLowerCase(), `${RUNNING_PREFIX}${taskId}:${String(number)}`);

/** The row that says "an update started here" (the repository's pull request index, as `sync:<task>:<number>`: no new record family). Written in the transaction that starts the sync. */
export function runningSyncItem(input: { orgId: OrgId; repositoryKey: string; taskId: string; repositoryId: string; number: number; now: number; ttlAttribute?: string | undefined }): TransactItem {
  return { kind: "put", item: plain({
    ...runningKey(input.orgId, input.repositoryKey, input.taskId, input.number), entityType: "PR_HEAD", orgId: input.orgId, taskId: input.taskId, repositoryId: input.repositoryId, number: input.number,
    syncStartedAt: input.now, [input.ttlAttribute ?? INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.now / 1000) + RUNNING_RETENTION_SECONDS,
  }) };
}

/** How many OTHER tasks have an update running in the repository now: a row of the index whose task still holds a merge marker, and which started within the lease. A row that no longer matches is simply not counted. */
export async function countRunningSyncs(store: Pick<DocumentStore, "query" | "get">, input: { orgId: OrgId; repositoryKey: string; exceptTaskId: string; now: number }): Promise<number> {
  const { pk } = runningKey(input.orgId, input.repositoryKey, "x", 1);
  const rows = await queryAll(store, { pk, sk: { op: "beginsWith", prefix: RUNNING_PREFIX } });
  const tasks = new Set<string>();
  for (const row of rows) {
    const started = row["syncStartedAt"];
    if (row["orgId"] !== input.orgId || typeof row["taskId"] !== "string" || row["taskId"] === input.exceptTaskId || typeof started !== "number" || input.now - started > RUNNING_LEASE_MS) continue;
    tasks.add(row["taskId"]);
  }
  let running = 0;
  for (const taskId of tasks) {
    const task = await store.get(taskRecordKey(taskId));
    const workflow = task?.["workflow"] as { branchSync?: unknown } | undefined;
    if (task?.["companyId"] === input.orgId && workflow?.branchSync !== undefined) running += 1;
  }
  return running;
}
