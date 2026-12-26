import { currentPublicationFence, publicationFenceBinding, assertCurrentPublicationFence, publicationTaskCheck, holdCurrentPublication, runNotEndedCheck, PUBLICATION_HOLD_ATTEMPTS, type PublicationFenceBinding } from "../e2e/publication-fence.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
// Lane L10, the build step: changes to a pull request Rovara already opened. Two moves, both a `maintain` operation on the task's own branch, onto the head the workflow recorded:
//  - APPEND: the fix of a round (failing CI, a conflict) whose checks and reviews passed is pushed as exactly the reviewed tree on the task's pinned base (Cloud's
//    `startTaskWorkflowPullRequestUpdate`, `reconcilePullRequestUpdate`, `completedPullRequestUpdateItems`);
//  - SYNC: the base branch is merged into the pull request's branch (`git merge --no-ff`, never a rebase, never a force-push), when merge tracking asked for it (Cloud's
//    `startTaskWorkflowBranchSyncFromSystem`, `completedBranchSyncItems`; what a finished merge is lives in `core/branch-sync`).
// As in Cloud, the code host, not the worker, says what the branch holds afterwards, and a head that moved (a person's push) is never overwritten.
//
// Left out: the rewrite of the pull request's description with the feedback fixes (feedback rounds are not in Code's wave 1), the merged-state bookkeeping that a merge found here would
// also settle (merge tracking finds a merge on its own pass), and Cloud's autonomy re-read before a paid conflict round (the decider already read it when it asked for the merge).
import {
  BASE_MERGED_NEEDS_YOU_MILESTONE, BASE_MERGED_RECHECKING_MILESTONE, PullRequestLifecycleResultSchema, WORKFLOW_BLOCK_REASONS, WORKFLOW_FIX_DROPS_BASE_CHANGES, WORKFLOW_PULL_REQUEST_UPDATE_WORKER_OUTDATED, agentXError, SYNC_FAILURES_MAX, blockWorkflowBranchSync, blockWorkflowPullRequestUpdate, branchSyncGiveUpMessage, change, endWorkflowBranchSync,
  WorkflowSnapshotSchema, nextWorkflowPullRequestUpdate, observeWorkflowPullRequestMergedWithFix, recordWorkflowBranchSync, recordWorkflowPullRequestUpdate, startWorkflowBranchSyncRun, startWorkflowPullRequestUpdate, when,
  workflowRequestId, WorkflowTransitionError, lockfileCommandOf, holdWorkflowCandidateOnPullRequests,
  type CodeHost, type TransactItem, type WorkflowPullRequestUpdateCause, type WorkflowSnapshot,
  COMMIT_ID_PATTERN,
} from "@agentx/contracts";
import { codeHostForRecord, providerOf } from "../../plugins/routing.js";
import { branchSyncRequestId, keepRoundOrStop, planBranchSyncOutcome, type BranchSyncGithub } from "../branch-sync/branch-sync.js";
import { noteConflictFiles } from "../branch-sync/branch-note.js";
import { hasNewerRun } from "./newer-run.js";
import { conflictRunsFor, removeConflictRun } from "../branch-sync/conflict-progress.js";
import { linkedChangeRequestKey } from "../proof/revert/linked-change-requests.js";
import { recordPublishedDiff, riskFromFiles } from "./changed-files.js";
import { requireRepositoryKey } from "../merge/repository-key.js";
import { prHeadItems } from "../merge/store.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { dispatchRowItem, resolveRowItem } from "../task-flow/dispatch-rows.js";
import type { MaintenanceExpectation, OperationRecord, TaskRecord } from "../task-flow/records.js";
import { acceptStep, commitWorkflow, runDispatchRow, type StepStart } from "../task-flow/stage-machine.js";
import { iso, log } from "../task-flow/support.js";
import { pullRequestsAre } from "../task-flow/flow-guard.js";
import type { StepOutcome } from "../task-flow/outcome.js";
import { readTask, workspaceOperations } from "../task-flow/reads.js";
import { announceTaskEnd, completedByMerge } from "../task-flow/task-end.js";
import { closeAfterMerge } from "../task-flow/close.js";
import { jsonOf, locate, settled, type Located, type RowRef } from "./start.js";
import { pullRequestRecordKey, pullRequestRecordOf, taskOfOperation } from "./records.js";
import type { Ended } from "./results.js";

const scopeOf = (deps: Pick<TaskFlowDeps, "companyId">) => ({ orgId: deps.companyId });
/** A commit id of any hash length (item C4): the core never decides it is SHA-1. */
const SHA = COMMIT_ID_PATTERN;
const objectOf = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw agentXError("CONFIG_INVALID", "the pull request update callback must be an object");
  return value as Record<string, unknown>;
};


function reviewedUpdate(workflow: WorkflowSnapshot, at: string): WorkflowSnapshot {
  const started = startWorkflowPullRequestUpdate(workflow, at);
  return workflow.definitionVersion === "1.1.0" ? riskFromFiles(started, undefined) : started;
}
// ---- the push of an approved fix

/** Pushes the fix whose checks and reviews passed to the pull request Rovara opened, one pull request at a time (the next is due when this one's result lands). */
export async function startPullRequestUpdate(deps: TaskFlowDeps, row: RowRef, located: Pick<Located, "task" | "workspace">): Promise<StepStart> {
  const { task, workspace } = located;
  const workflow = task.workflow as WorkflowSnapshot & { candidate: NonNullable<WorkflowSnapshot["candidate"]> };
  const fence = await currentPublicationFence(deps, { ...task, workflow });
  if (fence === undefined) return settled(deps, row, "STALE");
  const pullRequest = nextWorkflowPullRequestUpdate(workflow);
  const repository = workflow.candidate.repositories.find((entry) => entry.repositoryId === pullRequest?.repositoryId);
  const baseCommitSha = workflow.reviewBase?.find((entry) => entry.repositoryId === repository?.repositoryId)?.baseCommitSha;
  if (pullRequest === undefined) {
    // Every open pull request already holds the candidate (a merge of the base that was checked and reviewed again, or a fix whose push landed before its result): there is nothing to push, and the task
    // waits for the merge. The owner's Retry at a publication block does the same, so a repeat finds it done (the revision moved on) and an unrepeated one is not left blocked.
    let held: WorkflowSnapshot | undefined;
    try { held = holdWorkflowCandidateOnPullRequests(workflow, iso(deps)); } catch (error) { if (!(error instanceof WorkflowTransitionError)) throw error; }
    if (held === undefined) return settled(deps, row, "STALE");
    if (!await commitWorkflow(deps, task, held, [resolveRowItem(deps, task.taskId, row.workflowRevision), ...fence.items])) return settled(deps, row, "STALE");
    return "STARTED";
  }
  if (workflow.state !== "READY") return settled(deps, row, "STALE");
  if (repository === undefined) return settled(deps, row, "STALE");
  const block = async (cause?: WorkflowPullRequestUpdateCause): Promise<StepStart> => {
    await commitWorkflow(deps, task, blockWorkflowPullRequestUpdate(workflow, { numbers: [pullRequest.number], ...(cause === undefined ? {} : { cause }), now: iso(deps) }), [resolveRowItem(deps, task.taskId, row.workflowRevision)]);
    return "STALE";
  };
  // A pull request recorded before Rovara kept its head, or a task with no pinned base, cannot be pushed to as reviewed.
  if (pullRequest.headSha === undefined || baseCommitSha === undefined || deps.codeHosts === undefined) return block();
  const record = await pullRequestRecordOf(deps, task.workspaceId, repository.repositoryId, pullRequest.number);
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === repository.repositoryId);
  if (record === undefined || definition === undefined) return block();
  // A pull request that changed at the host since Rovara opened it (its head moved, or it merged or closed) is not pushed to.
  const host = codeHostForRecord(deps.codeHosts, definition);
  const remote = await host.getChangeRequest({ repository: { url: definition.url }, id: String(pullRequest.number), url: pullRequest.url }, scopeOf(deps));
  if (remote.state !== "open" || remote.headRevision !== pullRequest.headSha) return block("HEAD_MOVED");
  const receivedAt = iso(deps);
  // The code on the pull request changes with this push, so its risk is judged again for the new code (the changed files are read from the code host after the push, so until then the level is high).
  const judged = reviewedUpdate(workflow, receivedAt);
  const mergeBaseCommit = workflow.fixSource === "conflict" ? workflow.conflictBase : undefined;
  const binding = publicationFenceBinding({ ...task, workflow }, fence, repository.repositoryId);
  const maintenance = {
    ...binding, action: "append" as const, repository: repository.repositoryId, pullRequestNumber: pullRequest.number, headBranch: record.headBranch, baseBranch: record.baseBranch, expectedHeadCommit: pullRequest.headSha,
    workflowCandidate: { candidateDigest: workflow.candidate.digest, treeSha: repository.treeSha, baseCommitSha, ...(mergeBaseCommit === undefined ? {} : { mergeBaseCommit }) },
  };
  const accepted = await acceptStep(deps, {
    task, workspace, kind: "maintain", requestId: workflowRequestId("agentx-auto-update", task.taskId, row.workflowRevision, workflow.candidate.digest, repository.repositoryId, 1),
    prompt: "update", workflow: { current: workflow, next: judged }, maintenance, extraActions: ["pull-request-update"],
    payload: jsonOf({
      action: "append", repository: repository.repositoryId, pullRequestNumber: pullRequest.number, headBranch: record.headBranch, baseBranch: record.baseBranch, expectedHeadCommit: pullRequest.headSha,
      workflowCandidateTreeSha: repository.treeSha, workflowBaseCommit: baseCommitSha,
      ...(workflow.fixSource === undefined ? {} : { workflowFix: { source: workflow.fixSource } }), ...(mergeBaseCommit === undefined ? {} : { workflowMergeBase: mergeBaseCommit }),
    }),
    requires: ["task.workflowPullRequestUpdate", ...(workflow.fixSource === undefined ? [] : ["task.workflowFix"]), ...(mergeBaseCommit === undefined ? [] : ["maintain.workflowSync"])],
    extra: [resolveRowItem(deps, task.taskId, row.workflowRevision), ...fence.items],
  });
  return settled(deps, row, accepted.result);
}

// ---- the merge of the base branch

/**
 * The merge of the base branch into a pull request's branch, started with no one asking. The task is at WAIT_FOR_MERGE/READY with the merge marked (the tracking pass queued it and counted it
 * against the day's merges). Before any machine is asked for, the pull request's head at the host must still be the head the merge is for (a person's push wins and ends the merge) and the base
 * branch's commit is read now: that exact commit is merged. Every way the merge cannot start ends it (the task waits for the merge as it did).
 */
export async function startBranchSync(deps: TaskFlowDeps, row: RowRef): Promise<StepStart> {
  const found = await locate(deps, row, (workflow) => workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "READY" && workflow.branchSync !== undefined);
  if (found === "stale") return settled(deps, row, "STALE");
  if (found === "waiting") return "WAITING";
  const { task, workspace } = found;
  const { workflow } = task;
  const marker = workflow.branchSync!;
  const end = async (): Promise<StepStart> => {
    await commitWorkflow(deps, task, endWorkflowBranchSync(workflow, iso(deps)), [resolveRowItem(deps, task.taskId, row.workflowRevision)]);
    return "STALE";
  };
  const pullRequest = (workflow.pullRequests ?? []).find((entry) => entry.repositoryId === marker.repositoryId && entry.number === marker.number && (entry.state === "OPEN" || entry.state === "UNKNOWN"));
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === marker.repositoryId);
  const record = await pullRequestRecordOf(deps, task.workspaceId, marker.repositoryId, marker.number);
  if (pullRequest === undefined || pullRequest.headSha !== marker.expectedHeadCommit || definition === undefined || record === undefined || deps.codeHosts === undefined) return end();
  const host = codeHostForRecord(deps.codeHosts, definition);
  const repositoryRef = { url: definition.url };
  // A person's push wins: if the head is no longer the one this merge is for, nothing is merged.
  const remote = await host.getChangeRequest({ repository: repositoryRef, id: String(marker.number), url: pullRequest.url }, scopeOf(deps));
  if (remote.state !== "open" || remote.headRevision !== marker.expectedHeadCommit) return end();
  const baseCommit = await host.baseBranchHead(repositoryRef, record.baseBranch, scopeOf(deps));
  if (!SHA.test(baseCommit)) throw agentXError("RUNTIME_UNAVAILABLE", "the code host did not say what the base branch is at");
  const receivedAt = iso(deps);
  const lockfiles = await lockfilesToRegenerate(deps, task, marker.repositoryId);
  const accepted = await acceptStep(deps, {
    task, workspace, kind: "maintain", requestId: branchSyncRequestId(task.taskId, workflow.revision, baseCommit), prompt: "sync",
    workflow: { current: workflow, next: startWorkflowBranchSyncRun(workflow, receivedAt) }, extraActions: ["pull-request-update"],
    maintenance: { action: "sync", repository: marker.repositoryId, pullRequestNumber: marker.number, headBranch: record.headBranch, baseBranch: record.baseBranch, expectedHeadCommit: marker.expectedHeadCommit, workflowSync: { baseCommit, expectedHeadCommit: marker.expectedHeadCommit } },
    payload: jsonOf({ action: "sync", repository: marker.repositoryId, pullRequestNumber: marker.number, headBranch: record.headBranch, baseBranch: record.baseBranch, expectedHeadCommit: marker.expectedHeadCommit, workflowSync: { baseCommit, expectedHeadCommit: marker.expectedHeadCommit }, ...lockfiles.payload }),
    requires: ["maintain.workflowSync", ...lockfiles.requires], extra: [resolveRowItem(deps, task.taskId, row.workflowRevision)],
  });
  return settled(deps, row, accepted.result);
}

/**
 * PR-SYNC-3b: the files the project lists for this repository, with the argument list that regenerates each (the project's own command, else the built-in table's by file name; a file with neither is left to the fix
 * round). Only the repository the merge is for, which is one of the project's own; a settings read that fails lists none. The worker feature is required only when something is listed.
 */
export async function lockfilesToRegenerate(deps: TaskFlowDeps, task: TaskRecord, repositoryId: string): Promise<{ payload: { lockfiles?: Array<{ path: string; argv: string[] }> }; requires: string[] }> {
  const listed = await (deps.lockfileRegeneration?.(task) ?? Promise.resolve([])).catch(() => []);
  const lockfiles = listed.flatMap((entry) => {
    const argv = entry.repository === repositoryId ? lockfileCommandOf(entry) : undefined;
    return argv === undefined ? [] : [{ path: entry.path, argv: [...argv] }];
  });
  return lockfiles.length === 0 ? { payload: {}, requires: [] } : { payload: { lockfiles }, requires: ["maintain.lockfileRegeneration"] };
}

// ---- the worker's update callback

/** The checks an append is held to, on the task as it is now: still this publication and its complete authority. */
async function appendItems(deps: TaskFlowDeps, operation: OperationRecord, expected: MaintenanceExpectation & PublicationFenceBinding, commit: string, task: TaskRecord | undefined): Promise<TransactItem[]> {
  const workflow = task?.workflow;
  const candidate = workflow?.candidate;
  const repository = candidate?.repositories.find((entry) => entry.repositoryId === expected.repository);
  if (task === undefined || workflow === undefined || task.closedAt !== undefined || workflow.stage !== "PULL_REQUEST" || workflow.state !== "RUNNING"
    || candidate?.digest !== expected.workflowCandidate?.candidateDigest || repository?.treeSha !== expected.workflowCandidate?.treeSha) throw agentXError("STALE_FENCE", "the update is no longer the current publication");
  return [publicationTaskCheck({ ...task, workflow }), ...await assertCurrentPublicationFence(deps, { ...task, workflow }, expected, expected.repository, commit),
    runNotEndedCheck((await workspaceKeys(deps, operation.workspaceId)).operationKey(operation.id), operation.fence)];
}

/**
 * An update (an append) is held to the publication's authority on the task as it is when the transaction runs (`holdCurrentPublication`): the merge sweep writes about the pull requests of a task that is
 * waiting on them, and a fix round pushes to one of them. `write` is the transaction's own items (the record's update), or none for a check before the host is asked.
 */
async function holdAppend(deps: TaskFlowDeps, operation: OperationRecord, expected: MaintenanceExpectation & PublicationFenceBinding, commit: string, write: readonly TransactItem[] = []): Promise<boolean> {
  if (expected.action !== "append") return write.length === 0 || (await deps.store.transact([...write])).applied;
  await holdCurrentPublication(() => taskOfOperation(deps, operation), (task) => appendItems(deps, operation, expected, commit, task),
    async (items) => (await deps.store.transact([...write, ...items])).applied, "publication authority moved before recording the update");
  return true;
}

/**
 * The worker pushed to the pull request's branch and says so. The callback is held to what the operation was started with (the pull request, the branch, the head it was for); the host must show the
 * pull request open, from the recorded branch, at the pushed commit (or, while the host's own head lags a push, with its branch already at the commit). Then the record learns the new head.
 */
export async function updatePullRequest(deps: TaskFlowDeps, operation: OperationRecord, value: unknown): Promise<{ url: string; state: "open" | "closed" | "merged"; reconciled: boolean }> {
  const expected = operation.maintenance;
  if (operation.kind !== "maintain" || expected === undefined) throw agentXError("CALLBACK_FORBIDDEN", "operation cannot update a pull request");
  if (deps.codeHosts === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "no code host is set up");
  const input = objectOf(value);
  const allowed = new Set(["repository", "pullRequestNumber", "action", "headBranch", "baseBranch", "previousCommit", "commit"]);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw agentXError("CONFIG_INVALID", "pull request update callback contains unknown fields");
  for (const key of ["repository", "pullRequestNumber", "action", "headBranch", "baseBranch"] as const) {
    if (input[key] !== expected[key]) throw agentXError("CALLBACK_FORBIDDEN", `pull request update callback ${key} is outside the operation scope`);
  }
  if (input["previousCommit"] !== expected.expectedHeadCommit) throw agentXError("STALE_FENCE", "pull request update used a stale expected head");
  if (typeof input["commit"] !== "string" || !/^[a-f0-9]{40,64}$/u.test(input["commit"])) throw agentXError("CONFIG_INVALID", "updated pull request commit is invalid");
  const commit = input["commit"];
  const task = await taskOfOperation(deps, operation);
  await holdAppend(deps, operation, expected, commit);
  const record = await pullRequestRecordOf(deps, operation.workspaceId, expected.repository, expected.pullRequestNumber);
  if (record === undefined) throw agentXError("NOT_FOUND", "the pull request is not known");
  if (record.expectedHeadCommit === commit) return { url: record.url, state: "open", reconciled: true };
  if (record.expectedHeadCommit !== expected.expectedHeadCommit) throw agentXError("STALE_FENCE", "pull request record changed before callback reconciliation");
  const project = task === undefined ? undefined : await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === expected.repository);
  if (definition === undefined) throw agentXError("CONFIG_INVALID", "the pull request's repository is not part of the task's registered project revision");
  const host = codeHostForRecord(deps.codeHosts, definition);
  const repositoryRef = { url: record.repositoryUrl };
  const remote = await host.getChangeRequest({ repository: repositoryRef, id: String(record.number), url: record.url }, scopeOf(deps));
  // The host moves a pull request's head a moment after a push to its branch, and the worker calls back right after its push: a pull request still at the head before the push holds the update when
  // its branch, which the host reads from Git itself, already points at the pushed commit.
  const branchHoldsUpdate = async (): Promise<boolean> => {
    if (remote.headRevision !== expected.expectedHeadCommit) return false;
    try { return await host.branchHead(repositoryRef, record.headBranch, scopeOf(deps)) === commit; } catch { return false; }
  };
  if (remote.state !== "open" || remote.sourceBranch !== record.headBranch || remote.targetBranch !== record.baseBranch || (remote.headRevision !== commit && !await branchHoldsUpdate())) {
    throw agentXError("STALE_FENCE", "the pull request state does not match the worker update");
  }
  // The record says whose head this is, and merge tracking reads it as Rovara's: so it learns a head only after the host shows that head is what this operation was asked to push (review M2).
  // A fix: exactly the reviewed tree, as a fast-forward of the recorded head (a conflict round's: the recorded head first and the base commit it merged second). A merge of the base: a commit of
  // exactly the recorded head and the base commit it was asked for (what its tree holds is checked again by the checks and reviews that follow it).
  const parents = await host.commitParents(repositoryRef, commit, scopeOf(deps));
  const wanted = expected.action === "sync" ? [expected.expectedHeadCommit, expected.workflowSync?.baseCommit ?? ""]
    : expected.workflowCandidate?.mergeBaseCommit === undefined ? [expected.expectedHeadCommit] : [expected.expectedHeadCommit, expected.workflowCandidate.mergeBaseCommit];
  if (JSON.stringify(parents) !== JSON.stringify(wanted)) throw agentXError("STALE_FENCE", "the pushed commit is not built on the head and base this operation was asked for");
  if (expected.action === "append" && await host.tree(repositoryRef, commit, scopeOf(deps)) !== expected.workflowCandidate?.treeSha) throw agentXError("STALE_FENCE", "the pushed tree is not the reviewed tree");
  const update: TransactItem = { kind: "update",
    key: pullRequestRecordKey((await workspaceKeys(deps, operation.workspaceId)).workspaceKey, expected.repository, expected.pullRequestNumber),
    ops: [change.set("expectedHeadCommit", commit), change.set("state", remote.state), change.set("updatedAt", iso(deps))], condition: when.eq("expectedHeadCommit", expected.expectedHeadCommit),
  };
  const applied = await holdAppend(deps, operation, expected, commit, [update]);
  return { url: remote.ref.url, state: remote.state, reconciled: !applied };
}

// ---- the end of a maintain operation

/**
 * A push the update callback took but the end of the operation refused (its tree was not the reviewed one, the run failed, the merge was not recorded): the pull request's record goes back to the head
 * Rovara had, so a head Rovara never accepted is never read as Rovara's. Only when the workflow still holds the old head (a push that was recorded is not undone).
 */
async function restoreRecordHead(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord): Promise<void> {
  const maintenance = operation.maintenance;
  const workflow = task.workflow;
  if (maintenance === undefined || workflow === undefined) return;
  const held = workflow.pullRequests?.find((entry) => entry.repositoryId === maintenance.repository && entry.number === maintenance.pullRequestNumber)?.headSha;
  const record = await pullRequestRecordOf(deps, task.workspaceId, maintenance.repository, maintenance.pullRequestNumber);
  if (record === undefined || held !== maintenance.expectedHeadCommit || record.expectedHeadCommit === maintenance.expectedHeadCommit) return;
  await deps.store.update({
    key: pullRequestRecordKey((await workspaceKeys(deps, task.workspaceId)).workspaceKey, maintenance.repository, maintenance.pullRequestNumber),
    ops: [change.set("expectedHeadCommit", maintenance.expectedHeadCommit), change.set("updatedAt", iso(deps))], condition: when.eq("expectedHeadCommit", record.expectedHeadCommit),
  }).catch(() => undefined);
}

/**
 * Whether Rovara re-runs the checks of a merged base by itself (decision 70(c)): automatic fixing is on and the task does not need E2E (its recheck has no source export, so it stays the owner's Retry).
 * It decides whether the AUTOFIX row (cause `base-merged`) is written and which milestone is said: "re-checking" when it is, "needs you" when it is not.
 */
export function baseMergedRechecksItself(deps: Pick<TaskFlowDeps, "autofix">, recheck: Pick<WorkflowSnapshot, "e2e">): boolean {
  return deps.autofix?.enabled !== false && recheck.e2e?.required !== true;
}

/** The link of a pull request to its task names the candidate it holds; a fix or a merge gives a new one. Conditional on the digest read, so a link that moved meanwhile is the newer writer's. */
async function rekeyItems(deps: TaskFlowDeps, host: CodeHost, definitionUrl: string, task: TaskRecord, before: WorkflowSnapshot, after: WorkflowSnapshot): Promise<TransactItem[]> {
  const items: TransactItem[] = [];
  for (const pullRequest of after.pullRequests ?? []) {
    const earlier = before.pullRequests?.find((entry) => entry.repositoryId === pullRequest.repositoryId && entry.number === pullRequest.number);
    if (earlier === undefined || earlier.candidateDigest === pullRequest.candidateDigest) continue;
    // Links are filed by the connection's PROVIDER (as publish files them); a row an earlier build filed under the connection's own name is still the one to move (dual read, lane P2 review N1).
    let key = linkedChangeRequestKey(providerOf(host), definitionUrl, String(pullRequest.number));
    if (key === undefined) throw agentXError("CONFIG_INVALID", "the pull request cannot be linked to this task");
    if (host.kind !== providerOf(host) && (await deps.store.get(key)) === undefined) key = linkedChangeRequestKey(host.kind, definitionUrl, String(pullRequest.number)) ?? key;
    items.push({ kind: "update", key, ops: [change.set("candidateDigest", pullRequest.candidateDigest)], condition: when.and(when.eq("taskId", task.taskId), when.eq("candidateDigest", earlier.candidateDigest)) });
  }
  return items;
}

export async function recordMaintained(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<void> {
  const maintenance = operation.maintenance;
  const workflow = task.workflow;
  if (maintenance === undefined || workflow === undefined || task.closedAt !== undefined) return;
  // The end of an earlier run (repeated, or late) says nothing about the run the owner's Retry started since (asked again after every re-read below).
  if (await hasNewerRun(deps, operation)) return;
  if (ended.status === "CANCELLED") {
    // A merge of the base that was stopped pushed nothing: the task waits for the merge as it did.
    if (maintenance.action === "sync" && workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "RUNNING" && workflow.branchSync !== undefined) await commitWorkflow(deps, task, endWorkflowBranchSync(workflow, iso(deps)));
    return;
  }
  if (maintenance.action === "append") await recordAppendedAsItIs(deps, task, operation, ended);
  else await recordSyncedAsItIs(deps, task, operation, ended);
}

/**
 * The end of a fix's push, recorded on the task as it is: a write the workflow refused (merge tracking moves its revision when another pull request of the task merges or closes) is not dropped, because the
 * run is over and nothing looks at a task left at PULL_REQUEST/RUNNING again. The task is read AGAIN and the whole recording runs on that copy, a bounded number of times; one still refused stops the task as a failed push does.
 */
async function recordAppendedAsItIs(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<void> {
  const maintenance = operation.maintenance!;
  let current = task;
  // Once more round for the stop itself (`stop`), which may lose the same race.
  for (let attempt = 1; attempt <= 2 * PUBLICATION_HOLD_ATTEMPTS; attempt += 1) {
    const stop = attempt > PUBLICATION_HOLD_ATTEMPTS;
    const workflow = current.workflow;
    // A pull request that holds this candidate already was recorded by an earlier delivery of this result (the push of the next one may be running now).
    if (workflow === undefined || workflow.stage !== "PULL_REQUEST" || workflow.state !== "RUNNING" || workflow.candidate?.digest !== maintenance.workflowCandidate?.candidateDigest
      || workflow.pullRequests?.find((entry) => entry.repositoryId === maintenance.repository && entry.number === maintenance.pullRequestNumber)?.candidateDigest === workflow.candidate?.digest) return;
    if (stop ? await stopPush(deps, current, workflow, operation) : await recordAppended(deps, current, workflow, operation, ended) === "done") {
      if (stop) log(deps, { event: "build_step.update_not_recorded", taskId: task.taskId, operationId: operation.id, attempts: PUBLICATION_HOLD_ATTEMPTS });
      return;
    }
    const fresh = await readTask(deps, task.taskId);
    if (fresh === undefined || fresh.closedAt !== undefined || fresh.closeOperationId !== undefined || await hasNewerRun(deps, operation)) return;
    current = fresh;
  }
  log(deps, { event: "build_step.update_not_stopped", taskId: task.taskId, operationId: operation.id });
}

/**
 * The stop of a push whose end could not be recorded. The pull request's record gets the head the task holds back, as every other stop of a push does: it never keeps a head the workflow has not accepted. A push that
 * did land is not lost by it: the owner's Retry recognises it from the host (`recordLandedPushes`: Rovara's own commit, a fast-forward of the held head, on the reviewed tree).
 */
async function stopPush(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, operation: OperationRecord): Promise<boolean> {
  if (!(await commitWorkflow(deps, task, blockWorkflowPullRequestUpdate(workflow, { numbers: [operation.maintenance!.pullRequestNumber], cause: "PUSH_REFUSED", now: iso(deps) })))) return false;
  await restoreRecordHead(deps, task, operation);
  return true;
}

/** A task stopped because the push of a reviewed fix could not be recorded or was refused: the push may have landed all the same (`recordWorkflowPullRequestUpdate` takes it from here). */
export const pushStopped = (workflow: WorkflowSnapshot): boolean => workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "BLOCKED" && workflow.blockReason === WORKFLOW_BLOCK_REASONS.pullRequestUpdateFailed;

/** Whether the workflow waits for the end of a push to be recorded: it is running it, or (the owner's Retry looking again) it was stopped for it. */
const awaitsPushRecord = (workflow: WorkflowSnapshot, stopped: boolean): boolean => stopped ? pushStopped(workflow) : workflow.stage === "PULL_REQUEST" && workflow.state === "RUNNING";

/**
 * "refused": the workflow moved since `task` was read, and nothing was written. `onlyIfLanded` is the owner's Retry looking at a stopped push (`recordLandedPushes`): it records the push when the host shows exactly
 * Rovara's own reviewed commit, and writes NOTHING otherwise (the stop it is looking at stays as it is; the Retry then goes on as it always did).
 */
async function recordAppended(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, operation: OperationRecord, ended: Ended, onlyIfLanded = false): Promise<"done" | "refused"> {
  const maintenance = operation.maintenance!;
  const binding = maintenance.workflowCandidate;
  if (binding === undefined || !awaitsPushRecord(workflow, onlyIfLanded) || workflow.candidate?.digest !== binding.candidateDigest) return "done";
  const pullRequest = workflow.pullRequests?.find((entry) => entry.repositoryId === maintenance.repository && entry.number === maintenance.pullRequestNumber);
  if (pullRequest === undefined) return "done";
  const now = iso(deps);
  const fail = async (cause?: WorkflowPullRequestUpdateCause): Promise<"done" | "refused"> => {
    if (onlyIfLanded) return "done";
    const stopped = await commitWorkflow(deps, task, blockWorkflowPullRequestUpdate(workflow, { numbers: [pullRequest.number], ...(cause === undefined ? {} : { cause }), now }));
    // Refused: the caller reads the task again, and the record's head is still the one this run recorded.
    if (!stopped) return "refused";
    await restoreRecordHead(deps, task, operation);
    return "done";
  };
  // Why the push failed, by the worker's own error: it could not take a reviewed fix; the head moved or the push was not a fast-forward; or anything else on the way stopped it.
  const cause: WorkflowPullRequestUpdateCause = ended.status === "SUCCEEDED" ? "PUSH_REFUSED"
    : ended.error?.includes(WORKFLOW_PULL_REQUEST_UPDATE_WORKER_OUTDATED) === true ? "WORKER_OUTDATED"
      : ended.error?.includes(WORKFLOW_FIX_DROPS_BASE_CHANGES) === true ? "BASE_CHANGES_DROPPED"
      : ended.error?.startsWith("STALE_FENCE") === true ? "HEAD_MOVED" : "PUSH_REFUSED";
  if (cause === "WORKER_OUTDATED") return fail(cause);
  let pushedCommit: string | undefined;
  const candidateRepository = workflow.candidate.repositories.find((entry) => entry.repositoryId === maintenance.repository);
  if (ended.status === "SUCCEEDED") {
    const pushed = PullRequestLifecycleResultSchema.safeParse(ended.outcome?.kind === "published" ? ended.outcome.result : undefined);
    if (!pushed.success || pushed.data.action !== "append" || pushed.data.repository !== maintenance.repository || pushed.data.number !== maintenance.pullRequestNumber
      || pushed.data.treeSha !== binding.treeSha || candidateRepository?.treeSha !== binding.treeSha || !SHA.test(pushed.data.commit)) return fail("PUSH_REFUSED");
    pushedCommit = pushed.data.commit;
  }
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === maintenance.repository);
  if (definition === undefined || deps.codeHosts === undefined) return pushedCommit === undefined ? fail(cause) : "done";
  const host = codeHostForRecord(deps.codeHosts, definition);
  const scope = scopeOf(deps);
  const repositoryRef = { url: definition.url };
  const record = await pullRequestRecordOf(deps, task.workspaceId, maintenance.repository, maintenance.pullRequestNumber);
  // The host, not the worker, says what the pull request now holds. A failed push may still have landed: then the host's head is Rovara's fast-forward of the recorded head, on the reviewed tree.
  let head: string;
  let headTree: string;
  let state: "open" | "closed" | "merged";
  let sourceBranch: string;
  try {
    const remote = await host.getChangeRequest({ repository: repositoryRef, id: String(maintenance.pullRequestNumber), url: pullRequest.url }, scope);
    head = remote.headRevision; state = remote.state; sourceBranch = remote.sourceBranch;
    if (head === maintenance.expectedHeadCommit && state === "open") {
      const branchHead = await host.branchHead(repositoryRef, maintenance.headBranch, scope).catch(() => undefined);
      if (branchHead !== undefined && branchHead !== head && SHA.test(branchHead)) head = branchHead;
    }
    headTree = await host.tree(repositoryRef, head, scope);
  } catch (error) {
    if (pushedCommit === undefined) return fail(cause);
    throw error;
  }
  const onReviewedTree = sourceBranch === maintenance.headBranch && headTree === binding.treeSha && head !== maintenance.expectedHeadCommit && SHA.test(head);
  // A fix is a fast-forward of the head the task recorded (its only parent); a conflict round's fix is a merge commit: the recorded head first and the base commit it merged second, and nothing else.
  const parentsAreOurs = async (): Promise<boolean> => {
    try {
      return JSON.stringify(await host.commitParents(repositoryRef, head, scope)) === JSON.stringify(binding.mergeBaseCommit === undefined ? [maintenance.expectedHeadCommit] : [maintenance.expectedHeadCommit, binding.mergeBaseCommit]);
    } catch { return false; }
  };
  // The run's own commit counts when the record already holds it, or when the host shows it as the fast-forward of the head the task recorded (the stop of a push that landed put the record's head back to the task's).
  const recordedOrFastForward = async (): Promise<boolean> => record?.expectedHeadCommit === head || await parentsAreOurs();
  const landed = onReviewedTree && (pushedCommit !== undefined ? head === pushedCommit && await recordedOrFastForward() : await recordedOrFastForward())
    && (binding.mergeBaseCommit === undefined || await parentsAreOurs());
  if (!landed || state === "closed") return fail(pushedCommit === undefined ? cause : "HEAD_MOVED");
  const updated = state === "merged"
    ? observeWorkflowPullRequestMergedWithFix(workflow, { repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: head, headTreeSha: binding.treeSha, observedAt: now }, now)
    : recordWorkflowPullRequestUpdate(workflow, { updates: [{ repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: head, headTreeSha: binding.treeSha }], now });
  // A conflict round's fix was pushed as the merge of the base commit: the candidate is now on that base, so the next review and fix see only Rovara's change.
  const next = binding.mergeBaseCommit !== undefined && state !== "merged"
    ? recordWorkflowBranchSync(updated, { repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: head, headTreeSha: binding.treeSha, baseCommitSha: binding.mergeBaseCommit, now })
    : updated;
  const authority = await assertCurrentPublicationFence(deps, { ...task, workflow }, maintenance, maintenance.repository, head);
  const items: TransactItem[] = [
    ...authority,
    ...(await rekeyItems(deps, host, definition.url, task, workflow, next)),
    ...(record !== undefined && record.expectedHeadCommit !== head
      ? [{ kind: "update" as const, key: pullRequestRecordKey((await workspaceKeys(deps, task.workspaceId)).workspaceKey, maintenance.repository, maintenance.pullRequestNumber), ops: [change.set("expectedHeadCommit", head), change.set("state", state), change.set("updatedAt", now)], condition: when.eq("expectedHeadCommit", maintenance.expectedHeadCommit) }] : []),
    ...prHeadItems({ orgId: deps.companyId, repositoryKey: requireRepositoryKey(providerOf(host), definition.url), headSha: head, taskId: task.taskId, repositoryId: pullRequest.repositoryId, number: pullRequest.number, branch: maintenance.headBranch }, Date.parse(now)),
    // More pull requests to go: the next push is due, as the first one was after the reviews.
    ...(next.stage === "PULL_REQUEST" && next.state === "READY" ? [dispatchRowItem(deps, task.taskId, next.revision, "PUBLISH", now)] : []),
  ];
  // Written only over the pull requests this was built from (the merge sweep confirms one open without moving the revision).
  if (!(await commitWorkflow(deps, task, next, items, [], pullRequestsAre(workflow)))) return "refused";
  await keepUpdatedDiff(deps, task, next, { host, repositoryUrl: definition.url, repositoryId: pullRequest.repositoryId, number: pullRequest.number, head, state });
  // The pushed fix was found merged and that completes the task: the host is told it ended, once (a later close does not tell it again).
  if (completedByMerge(workflow, next)) {
    await announceTaskEnd(deps, task.taskId, "merged");
    await closeAfterMerge(deps, task.taskId);
  }
  if (next.stage === "PULL_REQUEST" && next.state === "READY") await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "PUBLISH" }).catch((error: unknown) => log(deps, { event: "build_step.start_failed", taskId: task.taskId, kind: "PUBLISH", error: error instanceof Error ? error.name : "unknown" }));
  return "done";
}

/**
 * The owner's Retry of a stopped push, before it pushes anything: a push that DID land (its result could not be recorded) is recorded from the host, not pushed again. For each pull request still to be updated, the
 * newest push Rovara's own run made for this candidate is looked at again (`recordAppended`, in its record-only form): the host must show exactly that run's commit, a fast-forward of the head the task holds, on the
 * reviewed tree. Anything else (a person's commit, a head that moved) records nothing and the Retry goes on as it always did (its push checks the head again and stops with HEAD_MOVED). Never throws.
 * "recorded": at least one push was recorded; "refused": the task moved while it was being recorded.
 */
export async function recordLandedPushes(deps: TaskFlowDeps, task: TaskRecord): Promise<"recorded" | "none" | "refused"> {
  let current = task;
  let recorded = false;
  try {
    for (const earlier of await landedPushCandidates(deps, task)) {
      const workflow = current.workflow;
      if (workflow === undefined) break;
      const outcome = await recordAppended(deps, current, workflow, earlier, { status: "SUCCEEDED", outcome: (earlier.result as { outcome?: StepOutcome } | undefined)?.outcome }, true);
      if (outcome === "refused") return "refused";
      const fresh = await readTask(deps, task.taskId);
      if (fresh?.workflow === undefined) break;
      const was = workflow.pullRequests?.find((entry) => entry.number === earlier.maintenance!.pullRequestNumber && entry.repositoryId === earlier.maintenance!.repository);
      const now = fresh.workflow.pullRequests?.find((entry) => entry.number === earlier.maintenance!.pullRequestNumber && entry.repositoryId === earlier.maintenance!.repository);
      if (was?.headSha !== now?.headSha) recorded = true;
      current = fresh;
    }
  } catch (error) {
    log(deps, { event: "build_step.landed_push_not_read", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
  return recorded ? "recorded" : "none";
}

/** The newest push run that succeeded for each pull request still to be updated to the task's candidate (the one whose result is looked at again). */
async function landedPushCandidates(deps: TaskFlowDeps, task: TaskRecord): Promise<OperationRecord[]> {
  const workflow = task.workflow;
  const digest = workflow?.candidate?.digest;
  if (workflow === undefined || digest === undefined) return [];
  const stale = (workflow.pullRequests ?? []).filter((entry) => entry.candidateDigest !== digest && (entry.state === "OPEN" || entry.state === "UNKNOWN"));
  const pushes = (await workspaceOperations(deps, task.workspaceId)).filter((operation) => operation.kind === "maintain" && operation.status === "SUCCEEDED" && operation.maintenance?.action === "append" && operation.maintenance.workflowCandidate?.candidateDigest === digest);
  return stale.flatMap((entry) => {
    const newest = pushes.filter((operation) => operation.maintenance!.repository === entry.repositoryId && operation.maintenance!.pullRequestNumber === entry.number).sort((left, right) => right.fence - left.fence)[0];
    return newest === undefined ? [] : [newest];
  });
}

/**
 * E2E-C W9: what the host says the updated (open) pull request changes, kept at the head just recorded, as the first publication keeps it (`recordPublishedDiff`): the follow-up code's tier and its owed test reviews then never wait on a
 * later pass's allowance. Only when the workflow now records that very head. Never throws.
 */
async function keepUpdatedDiff(deps: TaskFlowDeps, task: TaskRecord, next: WorkflowSnapshot, at: { host: Parameters<typeof recordPublishedDiff>[2]["host"]; repositoryUrl: string; repositoryId: string; number: number; head: string; state: "open" | "closed" | "merged" }): Promise<void> {
  if (at.state !== "open") return;
  const updatedEntry = next.pullRequests?.find((entry) => entry.repositoryId === at.repositoryId && entry.number === at.number);
  if (updatedEntry?.headSha !== at.head) return;
  await recordPublishedDiff(deps, task, { host: at.host, repositoryUrl: at.repositoryUrl, repositoryId: at.repositoryId, number: at.number, headSha: at.head, candidateDigest: updatedEntry.candidateDigest });
}

/** PR-SYNC-2: the files a conflict named are kept for the card's line ("Conflicts with main in 2 files. Needs you: a.ts, b.ts."), for the head that conflicted. Best effort. */
async function noteConflictOutcome(deps: TaskFlowDeps, taskId: string, kind: string, input: { repositoryId: string; number: number; head: string; paths: readonly string[] | undefined }): Promise<void> {
  if (input.paths === undefined || (kind !== "conflict" && kind !== "stopped" && kind !== "asked")) return;
  await noteConflictFiles(deps.store, taskId, { ...input, paths: input.paths });
}

/** The merge of the base the task is waiting on, when this operation is that merge: still at WAIT_FOR_MERGE/RUNNING with this exact merge marked, on a pull request still at the head it was asked for. Anything else is dropped. */
function awaitedSync(workflow: WorkflowSnapshot, maintenance: MaintenanceExpectation): { marker: NonNullable<WorkflowSnapshot["branchSync"]>; pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number]; binding: NonNullable<MaintenanceExpectation["workflowSync"]> } | undefined {
  const binding = maintenance.workflowSync;
  const marker = workflow.branchSync;
  if (binding === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "RUNNING" || marker === undefined || marker.repositoryId !== maintenance.repository
    || marker.number !== maintenance.pullRequestNumber || marker.expectedHeadCommit !== binding.expectedHeadCommit) return undefined;
  const pullRequest = workflow.pullRequests?.find((entry) => entry.repositoryId === marker.repositoryId && entry.number === marker.number);
  return pullRequest === undefined || pullRequest.headSha !== binding.expectedHeadCommit ? undefined : { marker, pullRequest, binding };
}

/**
 * The end of a merge of the base, recorded on the task as it is: a write the workflow refused (merge tracking moves its revision when another pull request of the task merges or closes) is not dropped, because
 * the run is over and nothing looks at a task left at WAIT_FOR_MERGE/RUNNING again. The task is read AGAIN and the whole recording runs on that copy (every check again), a bounded number of times; one still
 * refused stops the task with the merge's own words (the branch is to be updated on GitHub), as a merge that kept failing does.
 */
async function recordSyncedAsItIs(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<void> {
  let current = task;
  // Once more round for the stop itself, which may lose the same race.
  for (let attempt = 1; attempt <= 2 * PUBLICATION_HOLD_ATTEMPTS; attempt += 1) {
    const stop = attempt > PUBLICATION_HOLD_ATTEMPTS;
    const workflow = current.workflow;
    if (workflow === undefined) return;
    const done = stop ? await stopSynced(deps, current, workflow, operation) : await recordSynced(deps, current, workflow, operation, ended);
    if (done === "done") {
      if (stop) log(deps, { event: "build_step.sync_not_recorded", taskId: task.taskId, operationId: operation.id, attempts: PUBLICATION_HOLD_ATTEMPTS });
      return;
    }
    const fresh = await readTask(deps, task.taskId);
    if (fresh === undefined || fresh.closedAt !== undefined || fresh.closeOperationId !== undefined || await hasNewerRun(deps, operation)) return;
    current = fresh;
  }
  log(deps, { event: "build_step.sync_not_stopped", taskId: task.taskId, operationId: operation.id });
}

/** The stop of a merge whose end could not be recorded: the words of a merge that did not go through. "done" also when the task is no longer waiting on this merge. */
async function stopSynced(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, operation: OperationRecord): Promise<"done" | "refused"> {
  const awaited = awaitedSync(workflow, operation.maintenance!);
  if (awaited === undefined) return "done";
  const now = iso(deps);
  const message = branchSyncGiveUpMessage("other");
  // Bound to the head this merge was for, as the stop of a merge that failed twice for real is: the offered Retry (and Update now) is the existing `retryWorkflowBranchSync`, which needs it.
  const stopped = { ...workflow, syncFailures: { headSha: awaited.marker.expectedHeadCommit, count: SYNC_FAILURES_MAX } };
  const items = deps.milestones === undefined ? [] : deps.milestones.items({
    kind: "stuck", orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: now, text: message.slice(0, 500),
    pullRequests: [{ repository: awaited.marker.repositoryId, number: awaited.marker.number, url: awaited.pullRequest.url }],
  }, workflow.revision + 1);
  if (!(await commitWorkflow(deps, task, blockWorkflowBranchSync(stopped, { reason: message, now }), items))) return "refused";
  await restoreRecordHead(deps, task, operation);
  return "done";
}

/** "refused": the workflow moved since `task` was read and nothing of the task was written (a conflict round kept in the history is taken out again, so the next try keeps it once). */
async function recordSynced(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, operation: OperationRecord, ended: Ended): Promise<"done" | "refused"> {
  const maintenance = operation.maintenance!;
  // Only the merge the task is waiting on counts; anything else is dropped.
  const awaited = awaitedSync(workflow, maintenance);
  if (awaited === undefined) return "done";
  const { binding, marker, pullRequest } = awaited;
  const now = iso(deps);
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === maintenance.repository);
  const parsed = ended.status === "SUCCEEDED" ? PullRequestLifecycleResultSchema.safeParse(ended.outcome?.kind === "published" ? ended.outcome.result : undefined) : undefined;
  const reported = parsed?.success === true && parsed.data.repository === maintenance.repository ? parsed.data : undefined;
  // What the host shows now. A merge the worker says it pushed is never judged without it (the result is then recorded by the next attempt); for a merge that failed, an unreadable host shows nothing.
  let github: BranchSyncGithub | undefined;
  let parentsFailure: Error | undefined;
  let host: ReturnType<typeof codeHostForRecord> | undefined;
  try {
    if (definition === undefined || deps.codeHosts === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "cannot verify the merged pull request against the merge");
    host = codeHostForRecord(deps.codeHosts, definition);
    const scope = scopeOf(deps);
    const repositoryRef = { url: definition.url };
    const remote = await host.getChangeRequest({ repository: repositoryRef, id: String(maintenance.pullRequestNumber), url: pullRequest.url }, scope);
    let head = remote.headRevision;
    if (head === binding.expectedHeadCommit && remote.state === "open") {
      const branchHead = await host.branchHead(repositoryRef, maintenance.headBranch, scope).catch(() => undefined);
      if (branchHead !== undefined && branchHead !== head && SHA.test(branchHead)) head = branchHead;
    }
    const headTreeSha = await host.tree(repositoryRef, head, scope);
    // A parents read that fails is not "no merge": the merge is judged on them, so the failure is retried by the next attempt.
    const parents = head !== binding.expectedHeadCommit
      ? await host.commitParents(repositoryRef, head, scope).catch((failure: unknown) => { parentsFailure = failure instanceof Error ? failure : new Error("the merge's parents could not be read"); return undefined; }) : undefined;
    if (parentsFailure !== undefined) throw parentsFailure;
    github = { state: remote.state, headBranch: remote.sourceBranch, headCommit: head, headTreeSha, parents };
  } catch (error) {
    if (parentsFailure !== undefined || (reported !== undefined && reported.commit !== binding.expectedHeadCommit)) throw error;
  }
  // PR-SYNC-3: a conflict in the same files a third time, with no person's touch since the first of them, stops with no paid round: the earlier rounds of this pull request are read for it.
  const planned = planBranchSyncOutcome({
    ...await conflictRunsFor(deps.store, task.taskId, marker, reported?.conflicts, (event, fields) => log(deps, { event, ...fields })),
    askFirst: false, workflow, binding: { repositoryId: marker.repositoryId, number: marker.number, baseCommit: binding.baseCommit, expectedHeadCommit: binding.expectedHeadCommit },
    terminalStatus: ended.status, terminalError: ended.error, result: reported, github, baseBranch: maintenance.baseBranch, recordedBranch: maintenance.headBranch, now,
  });
  // PR-SYNC-3: the round is kept in the history BEFORE its paid fix is committed to run: a history that cannot be kept stops instead (fail closed).
  const round = { repositoryId: marker.repositoryId, number: marker.number, head: binding.expectedHeadCommit, paths: reported?.conflicts ?? [], at: Date.parse(now) };
  const outcome = await keepRoundOrStop(deps.store, task.taskId, planned, { workflow, baseBranch: maintenance.baseBranch, round, now });
  const milestone = (kind: "fixing" | "stuck", text: string, n: number): TransactItem[] => deps.milestones === undefined ? [] : deps.milestones.items({
    kind, orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: now, text: text.slice(0, 500),
    pullRequests: [{ repository: marker.repositoryId, number: marker.number, url: pullRequest.url }],
  }, n);
  await noteConflictOutcome(deps, task.taskId, outcome.kind, { repositoryId: marker.repositoryId, number: marker.number, head: binding.expectedHeadCommit, paths: reported?.conflicts });
  let committed: boolean;
  // A merge that ends without being recorded (nothing pushed, a failed or lost run with no merge on the host, a stop): the pull request's record goes back to the head Rovara had, so a head it did not
  // accept is not read as its own. A merge the host shows with the right parents is recorded whatever the run's status: it is a new candidate that is checked and reviewed again (decision 67b).
  if (outcome.kind === "unchanged") { committed = await commitWorkflow(deps, task, outcome.workflow); await restoreRecordHead(deps, task, operation); }
  else if (outcome.kind === "stopped" || outcome.kind === "asked" || outcome.kind === "gave_up") { committed = await commitWorkflow(deps, task, outcome.workflow, milestone("stuck", outcome.message, outcome.workflow.revision)); await restoreRecordHead(deps, task, operation); }
  else if (outcome.kind === "conflict") {
    committed = await commitWorkflow(deps, task, outcome.workflow, [
      dispatchRowItem(deps, task.taskId, outcome.workflow.revision, "IMPLEMENT", now),
      ...milestone("fixing", `The branch conflicts with ${maintenance.baseBranch}, so Rovara is resolving it.`, outcome.workflow.revision),
    ]);
  } else {
    // A clean merge, on the host. It is a NEW CANDIDATE, not a trusted one (owner decision 67b): the host shows the right parents, but not what the merge's tree holds beyond them, so the checks and the
    // reviews run again on it before the task may wait for the merge and the pull request may be called ready. The earlier checks, reviews and accepted findings are not carried over; the task is blocked at
    // VERIFY with the reason (the owner's Retry checks runs them, or Rovara's own automatic retry below; merge tracking marks a pull request ready only while the task waits for the merge).
    if (host === undefined || definition === undefined) return "done";
    const record = await pullRequestRecordOf(deps, task.workspaceId, maintenance.repository, maintenance.pullRequestNumber);
    const { verification: _verification, reviews: _reviews, acceptedFindings: _accepted, ...merged } = outcome.workflow;
    void _verification; void _reviews; void _accepted;
    const recheck = WorkflowSnapshotSchema.parse({ ...merged, stage: "VERIFY", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.baseMergedRecheck, updatedAt: now });
    const rechecksItself = baseMergedRechecksItself(deps, recheck);
    committed = await commitWorkflow(deps, task, recheck, [
      // Said in the milestone feed once, truthfully: Rovara re-checking by itself (information), or the task waiting for the owner (needs you). When the row is written Rovara may still end up asking (the autonomy,
      // the spend and the allowances are read at the look): that ask writes the "needs you" line then.
      ...milestone(rechecksItself ? "fixing" : "stuck", rechecksItself ? BASE_MERGED_RECHECKING_MILESTONE : BASE_MERGED_NEEDS_YOU_MILESTONE, recheck.revision),
      // Decision 70(c): the checks re-run by themselves. The AUTOFIX row (cause `base-merged`) commits with the block; the policy reads the autonomy again (`suggest` asks), the spend and the day budget, and
      // allows one automatic retry per candidate and three a day per task (its own allowance, not the task's lifetime automatic actions); admission holds the company's allowance per ten minutes. A task that
      // needs E2E is not synced (and its conflict merge, were it clean, stays the owner's Retry): its recheck has no source export.
      ...(rechecksItself ? [dispatchRowItem(deps, task.taskId, recheck.revision, "AUTOFIX", now, now, "base-merged")] : []),
      ...(await rekeyItems(deps, host, definition.url, task, workflow, outcome.workflow)),
      ...(record !== undefined && record.expectedHeadCommit !== outcome.headSha
        ? [{ kind: "update" as const, key: pullRequestRecordKey((await workspaceKeys(deps, task.workspaceId)).workspaceKey, maintenance.repository, maintenance.pullRequestNumber), ops: [change.set("expectedHeadCommit", outcome.headSha), change.set("state", "open"), change.set("updatedAt", now)], condition: when.eq("expectedHeadCommit", maintenance.expectedHeadCommit) }] : []),
      ...prHeadItems({ orgId: deps.companyId, repositoryKey: requireRepositoryKey(providerOf(host), definition.url), headSha: outcome.headSha, taskId: task.taskId, repositoryId: marker.repositoryId, number: marker.number, branch: maintenance.headBranch }, Date.parse(now)),
    ]);
    // The row is looked at right away; a sweep finds it if this process dies first.
    if (committed && rechecksItself) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: recheck.revision, kind: "AUTOFIX" }).catch((error: unknown) => log(deps, { event: "build_step.start_failed", taskId: task.taskId, kind: "AUTOFIX", error: error instanceof Error ? error.name : "unknown" }));
  }
  if (committed && outcome.kind === "conflict") await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: outcome.workflow.revision, kind: "IMPLEMENT" }).catch((error: unknown) => log(deps, { event: "build_step.start_failed", taskId: task.taskId, kind: "IMPLEMENT", error: error instanceof Error ? error.name : "unknown" }));
  // Refused: the round kept in the history is taken out again, and the caller reads the task again.
  if (!committed && outcome.kind === "conflict") await removeConflictRun(deps.store, task.taskId, round);
  return committed ? "done" : "refused";
}
