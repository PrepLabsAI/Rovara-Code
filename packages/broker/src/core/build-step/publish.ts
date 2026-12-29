import { currentPublicationFence, publicationFenceBinding, assertCurrentPublicationFence, publicationTaskCheck, holdCurrentPublication, runNotEndedCheck, PUBLICATION_HOLD_ATTEMPTS, type PublicationFenceBinding } from "../e2e/publication-fence.js";
import { modelPickContext, picksOfTask } from "../task-flow/model-picks.js";
import { modelPickLines as modelPickLinesOf } from "@agentx/contracts";
import { assertPublicationGates } from "./publication-gates.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
// Lane L10, the build step: opening the pull request of exactly the code whose checks and reviews passed. Cloud's `startTaskWorkflowPublicationFromSystem` (developer-tasks/publication.ts), the
// pull request callback (`reconcilePullRequest`, aws/broker/pull-request-reconcile.ts) and the publish branch of `completedWorkflowItems`, on the code-host port.
//
// The safety rules are Cloud's, unchanged: the worker publishes only the tree the checks and reviews passed on; the HOST, not the worker, says what the pushed branch holds (its head must be the
// reported commit, that commit's tree the checked one, and the commit must stand on the task's pinned base) before a change request is opened from it; the opened change request's own head is
// read again and one that is not the checked code is closed and recorded nowhere; a change request is always a draft, since a person merges. Required browser/API rounds bind the exact
// committed head and re-read current authority at admission and callback. The spec gate, attribution trailers, build gates, and replace/revert are separate paths.
import {
  workingBranchName, repositoriesNeedingPullRequest,
  AgentXError, PullRequestResultSchema, WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, agentXError, blockWorkflow, change, when, registerWorkflowPullRequest, unblockWorkflowPublication, workflowPublicationRetryable, workflowRequestId,
  type ChangeRequestRef, type CodeHost, type TransactItem, type WorkflowSnapshot,
} from "@agentx/contracts";
import { codeHostForRecord, providerOf } from "../../plugins/routing.js";
import { pushedBranchHead } from "./branch-visible.js";
import { stopRefOf } from "../task-view/stop-ref.js";
import { lessonsUsedOf, recordPublishedDiff, riskFromFiles, ticketIssueKeyOf, verifyPublishedChanges, type VerifyPassOptions } from "./changed-files.js";
import { markTestReviewDue } from "./test-review-pass.js";
import { checkingModelOf } from "./tier-review-calls.js";
import { openBranchWriters } from "../branch-sync/branch-writers.js";
import { linkedChangeRequestStep } from "../proof/revert/linked-change-requests.js";
import { acceptedByOf } from "../task-flow/finding-accept.js";
import { overrideContext, readOverrideLines, releasedHoldOf, releasedPublication } from "../task-flow/overrides.js";
import { pullRequestTitle, workflowPullRequestBody } from "../proof/workflow-pull-request-body.js";
import { codeHostRepositoryKey, requireRepositoryKey } from "../merge/repository-key.js";
import { prHeadItems, recoveryRowKey } from "../merge/store.js";
import { mergeDueEnrolment } from "../merge/merge-due.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { stageAudit } from "../task-flow/admission.js";
import { dispatchRowItem, resolveRowItem } from "../task-flow/dispatch-rows.js";
import { newId } from "../task-flow/support.js";
import { fromDocument, toDocument, type OperationRecord, type PublicationExpectation, type TaskRecord } from "../task-flow/records.js";
import { readTask, workspaceOperations } from "../task-flow/reads.js";
import { acceptStep, commitWorkflow, runDispatchRow, type StepStart } from "../task-flow/stage-machine.js";
import { iso, log } from "../task-flow/support.js";
import { pullRequestsAre } from "../task-flow/flow-guard.js";
import { setupPullRequestLineOf } from "../setup-agent/recheck-rows.js";
import { setupContextOf } from "../prepare/outcome.js";
import { startPullRequestUpdate } from "./maintain.js";
import { runPackOfTask, withRunPack } from "./run-pack.js";
import { planOfTask, proofContextOfTask, watchedProofInputs } from "./proof-inputs.js";
import { pullRequestRecordKey, taskOfOperation, type PullRequestRecord } from "./records.js";
import { closeUntrackedDrafts, onPinnedBase, takenUp } from "./untracked-drafts.js";
import { hasNewerRun } from "./newer-run.js";
import { byOf, jsonOf, locate, settled, type RowRef } from "./start.js";
import type { Ended } from "./results.js";

/** The branch a publication pushes: named after the operation, so two publications never share one. */

const scopeOf = (deps: Pick<TaskFlowDeps, "companyId">) => ({ orgId: deps.companyId });

function publicationWorkflow(judged: WorkflowSnapshot, ownerRetry: boolean, receivedAt: string): WorkflowSnapshot {
  return judged.state === "BLOCKED" ? unblockWorkflowPublication(judged, receivedAt) : ownerRetry ? { ...judged, revision: judged.revision + 1, updatedAt: receivedAt } : judged;
}

// ---- starting a publication


/** The records of going past a safety check for this code: the description's lines (a read that fails leaves them out, logged by error name only) and what the worker is told of a released hold. */
async function overridesOfPublication(deps: TaskFlowDeps, taskId: string, candidateDigest: string): Promise<{ overrideLines: string[]; released: ReturnType<typeof releasedPublication> }> {
  const overrideLines = await readOverrideLines(deps.store, taskId, candidateDigest).catch((error: unknown): string[] => {
    log(deps, { event: "build_step.overrides_unreadable", taskId, error: error instanceof Error ? error.name : "unknown" });
    return [];
  });
  const hold = await releasedHoldOf(deps.store, taskId, candidateDigest).catch(() => undefined);
  return { overrideLines, released: releasedPublication(hold?.files) };
}

/**
 * Opens the draft pull request of the candidate whose checks and reviews passed, with no one asking. One repository at a time, the first without a pull request; the next is due when this
 * one's result lands. STALE unless the task is open and ready to publish at the row's revision. The request id is made from the task, revision, candidate, repository and attempt (the
 * attempt counts this tree's publications that ended without succeeding), so a recovered row is the first one's duplicate. After a failed publication the system never tries again on its own
 * (the task is blocked with Retry); the owner's retry does, with the next attempt's id.
 */
export async function startPublication(deps: TaskFlowDeps, row: RowRef, options: { ownerRetry?: boolean } = {}): Promise<StepStart> {
  const ownerRetry = options.ownerRetry === true;
  const found = await locate(deps, row, (workflow) => (ownerRetry ? workflowPublicationRetryable(workflow) : workflow.stage === "PULL_REQUEST" && workflow.state === "READY") && workflow.candidate !== undefined);
  if (found === "stale") return settled(deps, row, "STALE");
  if (found === "waiting") return "WAITING";
  const { task, workspace } = found;
  const { workflow } = task;
  const candidate = workflow.candidate!;
  const fence = await currentPublicationFence(deps, task);
  if (fence === undefined) return settled(deps, row, "STALE");
  if (deps.codeHosts === undefined) throw agentXError("CONFIG_INVALID", "no code host is set up, so there is nowhere to open the pull request");
  const repository = repositoriesNeedingPullRequest(candidate.repositories).sort((left, right) => left.repositoryId.localeCompare(right.repositoryId))
    .find((entry) => !(workflow.pullRequests ?? []).some((pullRequest) => pullRequest.repositoryId === entry.repositoryId));
  // Every repository has its pull request: an approved fix whose checks and reviews passed is pushed to them instead.
  if (repository === undefined) return startPullRequestUpdate(deps, row, { task, workspace });
  const publications = (await workspaceOperations(deps, task.workspaceId)).filter((operation) => operation.kind === "publish"
    && operation.publication?.repository === repository.repositoryId && operation.publication.expectedTreeSha === repository.treeSha && operation.publication.candidateDigest === candidate.digest);
  const failedOperations = publications.filter((operation) => ["FAILED", "INTERRUPTED", "CANCELLED"].includes(operation.status));
  // A run that succeeded and whose pull request the workflow never registered (`stopUnregistered`) left its draft too. It is no failed attempt, but the owner's Retry closes its draft like theirs.
  const unregistered = publications.filter((operation) => operation.status === "SUCCEEDED");
  const attempt = 1 + failedOperations.length;
  if (attempt > 1 && !ownerRetry) return settled(deps, row, "STALE");
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === repository.repositoryId);
  if (project === undefined || definition === undefined) return settled(deps, row, "STALE");
  const host = codeHostForRecord(deps.codeHosts, definition); // an unknown host is refused here, before anything is claimed, with the router's sentence
  if (ownerRetry && failedOperations.length + unregistered.length > 0) await closeOrphanedDrafts(deps, task, workflow, host, definition.url, [...failedOperations, ...unregistered], repository.repositoryId);
  const receivedAt = iso(deps);
  const rovaraV2 = workflow.definitionVersion === "1.1.0";
  // The risk is judged again for this code and recorded with it, without moving the revision (it is derived from the very code this write is conditioned on). The changed files are read from the code host
  // AFTER the push (`verifyPublishedChanges`), never from what the worker reports, so until then the level is high and says why.
  const judged = rovaraV2 ? riskFromFiles(workflow, undefined) : workflow;
  const title = pullRequestTitle(task.title, rovaraV2);
  // FX4 item 4: the evidence pack of this code rides on the context (the one loader `runPackOfTask`, as for every other read of the proof), so the run-inclusion rule reads the worker's per-test report here too; none: "no report".
  // OP-EVIDENCE-HOLD 1226: the inputs are read under the one watch (`proof-inputs.ts`); a read that failed is no table in this first text (the verify writes it from the settled state), never one that may have lost a lowering.
  const gathered = await watchedProofInputs(deps, async (watched, failures) => {
    const read = await planOfTask(watched, workflow, failures);
    return { plan: read.plan, context: await proofContextOfTask(watched, task, workflow, candidate.digest, read.plan) };
  });
  const plan = gathered.value.plan;
  const proof = gathered.failures.length > 0 ? undefined : withRunPack(gathered.value.context, await runPackOfTask(deps, task, candidate.digest).catch(() => undefined));
  const secondLines = deps.secondReview?.prLines(task, candidate.digest, workflow.acceptedFindings) ?? []; const secondStatus = deps.secondReview?.prStatus?.(task, candidate.digest, workflow.acceptedFindings);
  const lessonsUsed = await lessonsUsedOf(deps, task, repository.repositoryId);
  const modelLines = modelPickLinesOf(await picksOfTask(deps, task));
  const linearIssueKey = await ticketIssueKeyOf(deps, task);
  // Who accepted which finding is shown when it can be read; a read that fails leaves it out of the description (logged by error name only).
  const acceptedBy = await acceptedByOf(deps.store, task.taskId, candidate.digest).catch((error: unknown) => {
    log(deps, { event: "build_step.accepted_by_unreadable", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  });
  // Owner decision 2026-12-11: a safety check a named person went past with a reason is on the description (never hidden), and a login-bypass hold they released is told to the worker (it passes exactly those findings).
  const { overrideLines, released } = await overridesOfPublication(deps, task.taskId, candidate.digest);
  // TE-H1: what the browser evidence run showed for exactly this code, as fixed text lines (none on an install without it, or for a run that took none).
  const browserLines: readonly string[] = await deps.browserEvidence?.linesOf(task, candidate.digest).catch((): readonly string[] => []) ?? [];
  const mergeOrderLines = await deps.mergeOrderLines?.(task, repository.repositoryId).catch(() => []) ?? [];
  // L4-U5: the one line about the setup when it was re-checked for this task (none when there was no drift).
  const setupLine = await setupPullRequestLineOf(deps, task.project, task.taskId);
  const body = workflowPullRequestBody(task, judged, plan?.text, undefined, { ...setupContextOf(task, setupLine), ...(mergeOrderLines.length === 0 ? {} : { mergeOrderLines }), ...(acceptedBy === undefined ? {} : { acceptedBy }), ...overrideContext(overrideLines), ...(linearIssueKey === undefined ? {} : { linearIssueKey }), ...(lessonsUsed === undefined ? {} : { lessonsUsed }), ...(secondLines.length === 0 ? {} : { secondReviewLines: secondLines }), ...modelPickContext(modelLines), ...(secondStatus === undefined ? {} : { secondReview: secondStatus }), ...(proof === undefined ? {} : { proof }), ...(browserLines.length === 0 ? {} : { browserEvidenceLines: browserLines }) });
  const baseCommitSha = (workflow.reviewBase ?? task.preparedBase)?.find((entry) => entry.repositoryId === repository.repositoryId)?.baseCommitSha;
  const operationId = newId(deps);
  // W-BRANCH: `rovara/<short-name>-<6 hex>`, from the task's stored (already redacted) title.
  const headBranch = workingBranchName({ title: task.title, operationId });
  const binding = publicationFenceBinding(task, fence, repository.repositoryId);
  const publication: PublicationExpectation & PublicationFenceBinding = {
    ...binding,
    repository: repository.repositoryId, repositoryUrl: definition.url, headBranch, baseBranch: definition.defaultBranch, title, body, draft: true,
    expectedTreeSha: repository.treeSha, ...(baseCommitSha === undefined ? {} : { expectedBaseCommit: baseCommitSha }), candidateDigest: candidate.digest, workflowRevision: workflow.revision,
  };
  const next = publicationWorkflow(judged, ownerRetry, receivedAt);
  const accepted = await acceptStep(deps, {
    ...byOf(row), task, workspace, kind: "publish", operationId, requestId: workflowRequestId("agentx-auto-publish", task.taskId, row.workflowRevision, candidate.digest, repository.repositoryId, attempt),
    prompt: "publish", workflow: { current: workflow, next }, publication, extraActions: ["pull-request"],
    payload: jsonOf({
      mode: "create", repository: repository.repositoryId, title, body, headBranch, candidateTreeSha: repository.treeSha, publicationMode: fence.mode,
      ...(binding.expectedCommitSha === undefined ? {} : { candidateCommitSha: binding.expectedCommitSha }),
      ...(baseCommitSha === undefined ? {} : { workflowBaseCommit: baseCommitSha }),
      ...released.payload,
    }),
    requires: ["publish.candidateTree", "publish.contextDigest", ...(baseCommitSha === undefined ? [] : ["publish.workflowBase"]), ...released.requires],
    extra: [resolveRowItem(deps, task.taskId, row.workflowRevision), ...fence.items],
  });
  return settled(deps, row, accepted.result);
}

/** Why an earlier draft is not Rovara's to close any more (it is a person's now, or no longer the checked code), or undefined when it is still exactly the draft Rovara opened. */
async function draftLeftBecause(deps: TaskFlowDeps, host: CodeHost, record: PullRequestRecord, ref: ChangeRequestRef, status: Awaited<ReturnType<CodeHost["changeRequestStatus"]>>): Promise<string | undefined> {
  if (status.state !== "open") return `it is ${status.state}`;
  if (!status.draft) return "it was marked ready";
  if (status.headRevision !== record.expectedHeadCommit) return "someone pushed to it";
  if (status.reviews.length > 0) return "it has reviews";
  return takenUp(host, record, ref, status.requestedReviewers, scopeOf(deps));
}

/**
 * A publication that was interrupted after its draft was opened (the worker's result was lost) leaves a draft nobody tracks. Before the owner's Retry opens another from a new branch, the draft an
 * earlier failed attempt of this very publication opened, and that the workflow never registered, is READ at the host first: it is closed only when it is still a draft, open, and at the commit
 * Rovara recorded (so no person pushed to it and nobody marked it ready). Any other is left as it is, with the reason on its record and in the log: a person has taken it up.
 */
async function closeOrphanedDrafts(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, host: CodeHost, repositoryUrl: string, failedOperations: readonly OperationRecord[], repositoryId: string): Promise<void> {
  const failedOperationIds = new Set(failedOperations.map((operation) => operation.id));
  const location = await workspaceKeys(deps, task.workspaceId);
  const page = await deps.store.query({ pk: location.workspaceKey.pk, sk: { op: "beginsWith", prefix: `PULL_REQUEST#${repositoryId}#` }, limit: 50 });
  for (const item of page.items) {
    const record = fromDocument<PullRequestRecord>(item);
    if (record === undefined || record.state !== "open" || !failedOperationIds.has(record.createdByOperationId) || (workflow.pullRequests ?? []).some((entry) => entry.number === record.number && entry.repositoryId === repositoryId)) continue;
    const ref: ChangeRequestRef = { repository: { url: repositoryUrl }, id: String(record.number), url: record.url };
    const key = pullRequestRecordKey(location.workspaceKey, repositoryId, record.number);
    try {
      const status = await host.changeRequestStatus(ref, scopeOf(deps));
      const why = await draftLeftBecause(deps, host, record, ref, status);
      if (why !== undefined) {
        await deps.store.update({ key, ops: [change.set("leftOpen", `Rovara did not close this earlier draft: ${why}.`), change.set("updatedAt", iso(deps))], condition: when.present() });
        log(deps, { event: "build_step.orphaned_draft_left", taskId: task.taskId, number: record.number, why });
        continue;
      }
      await host.updateChangeRequest(ref, { state: "closed" }, scopeOf(deps));
      await deps.store.update({ key, ops: [change.set("state", "closed"), change.set("updatedAt", iso(deps))], condition: when.present() });
    } catch (error) {
      log(deps, { event: "build_step.orphaned_draft_not_closed", taskId: task.taskId, number: record.number, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  // A draft the host opened and nothing recorded has no row at all: it is found by the branch the failed operation opened it from (`closeUntrackedDraft`), under the same conditions.
  await closeUntrackedDrafts(deps, task, host, failedOperations, new Set(page.items.map((item) => item["createdByOperationId"]).filter((id): id is string => typeof id === "string")));
}

// ---- the worker's pull request callback

const ALLOWED = new Set(["repository", "repositoryUrl", "headBranch", "baseBranch", "commit", "title", "body", "checks"]);

/** A publication whose branch or opened change request is not the checked code: the task stops in plain words with Retry opening the pull request. Only a task still ready to publish its candidate. */
async function blockUncheckedPublication(deps: TaskFlowDeps, operation: OperationRecord): Promise<void> {
  try {
    const task = await taskOfOperation(deps, operation);
    const workflow = task?.workflow;
    if (task === undefined || workflow === undefined || workflow.stage !== "PULL_REQUEST" || workflow.state !== "READY" || workflow.candidate?.digest !== operation.publication?.candidateDigest) return;
    await blockPublication(deps, task, workflow, operation, iso(deps), { failure: "unchecked_code", code: "CALLBACK_FORBIDDEN" });
  } catch (error) {
    log(deps, { event: "build_step.unchecked_publication_block_failed", operationId: operation.id, error: error instanceof Error ? error.name : "unknown" });
  }
}

const objectOf = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw agentXError("CONFIG_INVALID", "the pull request callback must be an object");
  return value as Record<string, unknown>;
};

async function publicationEffectItems(deps: TaskFlowDeps, task: TaskRecord, expected: PublicationExpectation & PublicationFenceBinding, commit: string): Promise<TransactItem[]> {
  if (task.workflow === undefined) return [publicationTaskCheck(task)];
  const current = { ...task, workflow: task.workflow };
  return [publicationTaskCheck(current), ...await assertCurrentPublicationFence(deps, current, expected, expected.repository, commit)];
}

/** The callback's checks on the task as it is now: still the task this publication is for and not closing, and its complete authority (`publicationEffectItems`). */
async function currentEffectItems(deps: TaskFlowDeps, operation: OperationRecord, expected: PublicationExpectation & PublicationFenceBinding, commit: string, task: TaskRecord | undefined): Promise<TransactItem[]> {
  if (!publicationIsCurrent(deps, operation, task) || task === undefined || task.closeOperationId !== undefined) throw agentXError("STALE_FENCE", "this publication is no longer the task's current one");
  // A run that ended is not this publication any more, even on the same candidate: after its worker was lost, the owner's Retry runs another one for the same repository.
  return [...await publicationEffectItems(deps, task, expected, commit), runNotEndedCheck((await workspaceKeys(deps, operation.workspaceId)).operationKey(operation.id), operation.fence)];
}

function publicationIsCurrent(deps: TaskFlowDeps, operation: OperationRecord, task: TaskRecord | undefined): boolean {
  if (task === undefined || task.closedAt !== undefined || task.companyId !== deps.companyId || task.workspaceId !== operation.workspaceId) return false;
  const expected = operation.publication!;
  if (expected.candidateDigest === undefined) return task.workflow === undefined;
  const workflow = task.workflow;
  return workflow !== undefined && workflow.stage === "PULL_REQUEST" && workflow.state === "READY" && workflow.candidate?.digest === expected.candidateDigest
    && workflow.candidate?.repositories.find(entry => entry.repositoryId === expected.repository)?.treeSha === expected.expectedTreeSha;
}

/** The task as it is now, held to the publication's authority (`holdCurrentPublication`: a write that landed in between is read again, a changed authority is refused). */
async function currentPublicationTask(deps: TaskFlowDeps, operation: OperationRecord, expected: PublicationExpectation & PublicationFenceBinding, commit: string): Promise<TaskRecord> {
  return holdCurrentPublication(() => taskOfOperation(deps, operation), (task) => currentEffectItems(deps, operation, expected, commit, task),
    async (items) => (await deps.store.transact([...items])).applied, "publication authority moved before opening the pull request");
}

/**
 * The worker pushed its branch and asks the broker to open the pull request. The request is held to what the publication was started with; the host says what the branch holds; the change
 * request is opened as a draft; its own head is read again. Throws CALLBACK_FORBIDDEN (and blocks the task) for code that is not the checked code.
 */
export async function openPullRequest(deps: TaskFlowDeps, operation: OperationRecord, value: unknown): Promise<{ number: number; url: string; reconciled: boolean; draft: boolean }> {
  const at: CallbackStep = { step: "scope" };
  try {
    return await openCheckedPullRequest(deps, operation, value, at);
  } catch (error) {
    // E2E-C r2: a callback that failed (X2's 503) wrote no line at all. Every refusal or failure is one line: the step it stopped at, the error's code (never its text) and the operation.
    log(deps, { event: "build_step.pull_request_callback_failed", operationId: operation.id, workspaceId: operation.workspaceId, step: at.step, code: error instanceof AgentXError ? error.code : "unknown", error: error instanceof Error ? error.name : "unknown" });
    throw error;
  }
}

/** Where the pull request callback is, for its failure line: each step it passes sets it. */
type CallbackStep = { step: "scope" | "task" | "access" | "gates" | "branch_head" | "verify" | "open" | "head_read" | "record" };

async function openCheckedPullRequest(deps: TaskFlowDeps, operation: OperationRecord, value: unknown, at: CallbackStep): Promise<{ number: number; url: string; reconciled: boolean; draft: boolean }> {
  const expected = operation.publication;
  if (operation.kind !== "publish" || expected === undefined) throw agentXError("CALLBACK_FORBIDDEN", "operation cannot create a pull request");
  if (deps.codeHosts === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "no code host is set up");
  const input = objectOf(value);
  if (Object.keys(input).some((key) => !ALLOWED.has(key))) throw agentXError("CONFIG_INVALID", "pull request callback contains unknown fields");
  for (const key of ["repository", "repositoryUrl", "headBranch", "baseBranch", "title"] as const) {
    if (input[key] !== expected[key]) throw agentXError("CALLBACK_FORBIDDEN", `pull request callback ${key} is outside the operation scope`);
  }
  if (input["body"] !== undefined && input["body"] !== expected.body) throw agentXError("CALLBACK_FORBIDDEN", "pull request callback body is outside the operation scope");
  if (typeof input["commit"] !== "string" || !/^[a-f0-9]{40,64}$/u.test(input["commit"])) throw agentXError("CONFIG_INVALID", "published commit is invalid");
  const commit = input["commit"];
  // Still the publication of the current candidate: a task that moved on (a send back, a close) gets no pull request from a late callback.
  at.step = "task";
  const task = await currentPublicationTask(deps, operation, expected, commit);
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === expected.repository);
  if (definition === undefined || definition.url !== expected.repositoryUrl) throw agentXError("CONFIG_INVALID", "published pull request repository is not part of the task's registered project revision");
  at.step = "access";
  const access = await deps.access.checkStep(task);
  if (!access.allowed) throw agentXError("CALLBACK_FORBIDDEN", access.message);
  at.step = "gates";
  await assertPublicationGates(deps, operation, commit);
  const host = codeHostForRecord(deps.codeHosts, definition);
  const scope = scopeOf(deps);
  const repositoryRef = { url: expected.repositoryUrl };
  // GitHub, not the worker, says what the branch holds. Read again for a few seconds while the read FAILS as "not available": GitHub can answer 404 for a branch a moment after the push that made it (branch-visible.ts).
  at.step = "branch_head";
  const head = await pushedBranchHead(host, repositoryRef, expected.headBranch, scope, {
    onRetry: (retry) => log(deps, { event: "build_step.pushed_branch_not_visible", operationId: operation.id, attempt: retry.attempt, error: retry.error }),
  });
  at.step = "verify";
  if (head !== commit || (expected.expectedTreeSha !== undefined && await host.tree(repositoryRef, commit, scope) !== expected.expectedTreeSha) || !await onPinnedBase(host, expected.repositoryUrl, commit, expected.expectedBaseCommit, deps)) {
    await blockUncheckedPublication(deps, operation);
    throw agentXError("CALLBACK_FORBIDDEN", "the pushed commit is not the checked code");
  }
  await currentPublicationTask(deps, operation, expected, commit);
  // A workflow publication is always a draft: humans merge.
  at.step = "open";
  const reconciled = await host.reconcileChangeRequest({ repository: repositoryRef, sourceBranch: expected.headBranch, targetBranch: expected.baseBranch, title: expected.title, body: expected.body, draft: expected.draft }, scope);
  const number = Number(reconciled.ref.id);
  const ref: ChangeRequestRef = { repository: repositoryRef, id: reconciled.ref.id, url: reconciled.ref.url };
  // The branch could move between the check and the open (a force-push): the opened change request's own head must still be the checked commit, or it is closed again and nothing is recorded.
  at.step = "head_read";
  const sound = await readPublicationHead(deps, operation, host, ref, commit, expected);
  if (!sound) {
    await host.updateChangeRequest(ref, { state: "closed" }, scope).catch((error: unknown) => log(deps, { event: "build_step.unchecked_pull_request_close_failed", operationId: operation.id, number, error: error instanceof Error ? error.name : "unknown" }));
    await blockUncheckedPublication(deps, operation);
    throw agentXError("CALLBACK_FORBIDDEN", "the opened pull request is not the checked code");
  }
  at.step = "record";
  const record: PullRequestRecord = {
    ...pullRequestRecordKey((await workspaceKeys(deps, operation.workspaceId)).workspaceKey, expected.repository, number), entityType: "PULL_REQUEST", workspaceId: operation.workspaceId, repository: expected.repository,
    repositoryUrl: expected.repositoryUrl, number, url: reconciled.ref.url, state: "open", headBranch: expected.headBranch, baseBranch: expected.baseBranch, expectedHeadCommit: commit,
    title: expected.title, body: reconciled.draftRefused === true ? `This pull request could not be opened as a draft; it is not ready to merge.\n\n${expected.body}` : expected.body,
    createdByOperationId: operation.id, updatedAt: iso(deps),
  };
  // The record and the audit fact of the opening commit together (a repeat of this callback is the same occurrence: its event is already there, and the record is only written again).
  // `repositoryKey` names the repository the way the merge audit event does (the same key function), so one pull request's events can be matched. `repository` stays as it was.
  const repositoryKey = codeHostRepositoryKey(providerOf(host), expected.repositoryUrl);
  const audit = stageAudit(deps, {
    eventId: `pull_request.opened:${operation.id}`, actor: { type: "person", id: task.developerId }, action: "pull_request.opened", subject: { type: "task", id: task.taskId },
    details: { repository: expected.repository, ...(repositoryKey === undefined ? {} : { repositoryKey }), number: String(number) },
  });
  // The record is held to the authority on the task as it is when it is written: a write that landed since this callback began (the merge sweep's, about the pull request before this one) is read again, not refused.
  await holdCurrentPublication(() => taskOfOperation(deps, operation), (current) => currentEffectItems(deps, operation, expected, commit, current), async (authority) => {
    if ((await deps.store.transact([{ kind: "put", item: toDocument(record) }, ...audit, ...authority])).applied) return true;
    // A repeated callback may already have recorded this occurrence. Never bypass a failed authority condition with an unconditional put.
    const prior = fromDocument<PullRequestRecord>(await deps.store.get({ pk: record.pk, sk: record.sk }));
    return prior?.createdByOperationId === operation.id && prior.expectedHeadCommit === commit;
  }, "publication authority moved before the pull request was recorded");
  return { number, url: reconciled.ref.url, reconciled: reconciled.reconciled, draft: expected.draft && reconciled.draftRefused !== true };
}

async function readPublicationHead(deps: TaskFlowDeps, operation: OperationRecord, host: CodeHost, ref: ChangeRequestRef, commit: string, expected: PublicationExpectation): Promise<boolean> {
  const scope = scopeOf(deps);
  let sound = false;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const details = await host.getChangeRequest(ref, scope);
      sound = details.headRevision === commit && (expected.expectedTreeSha === undefined || await host.tree(ref.repository, commit, scope) === expected.expectedTreeSha) && await onPinnedBase(host, expected.repositoryUrl, commit, expected.expectedBaseCommit, deps);
      // A read that succeeded is judged as it stands (as Cloud does): only a read that FAILED is read again, so a branch put back between reads cannot be waited for.
      break;
    } catch (error) {
      log(deps, { event: "build_step.publication_head_unreadable", operationId: operation.id, attempt, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return sound;
}

// ---- the end of a publication

/**
 * OP 1228: where the checking model is sent a reply format, the publication does not ask the reviews: it has no end time of its own inside a function that lives 60 seconds, and a first use of a format can take longer, which froze the
 * function in the middle of the call. The task goes on the review pass's due list (due at once, never looked at, so it is taken first), exactly as the merge job leaves them; the pull request says "being reviewed" until the pass keeps the
 * answers. Any other model: asked here, as before; so is a checking model that cannot be read (`checking` undefined: no call can be made). A transport that cannot say whether the model is sent a format leaves it to the pass.
 */
async function reviewsLeftToPass(deps: TaskFlowDeps, task: TaskRecord): Promise<VerifyPassOptions> {
  if (deps.tierReviewTakesFormat === undefined) return {};
  const checking = await checkingModelOf(deps, task.workspaceId).catch(() => undefined);
  if (checking === undefined || !(await deps.tierReviewTakesFormat(checking.model).catch(() => true))) return {};
  return { reviewsOwed: () => markTestReviewDue(deps.store, deps.companyId, task.taskId, (deps.now?.() ?? new Date()).getTime()) };
}

/**
 * Reads the changed files from the code host and judges the risk now (`verifyPublishedChanges`), once the last repository has its pull request (a list read while another repository's is still to come is not the whole change).
 * Best effort: a host that cannot answer leaves it to merge tracking's sweep, which asks again.
 */
export async function judgeRiskAtOnce(deps: TaskFlowDeps, taskId: string, registered: Pick<WorkflowSnapshot, "stage" | "state">): Promise<void> {
  if (registered.stage === "PULL_REQUEST" && registered.state === "READY") return;
  try {
    const fresh = await readTask(deps, taskId);
    if (fresh !== undefined) await verifyPublishedChanges(deps, fresh, undefined, await reviewsLeftToPass(deps, fresh));
  } catch (error) {
    log(deps, { event: "build_step.risk_not_judged_at_once", taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** What the commit that registered a pull request leaves to do: the branch is Rovara's alone, the diff is kept at the head recorded, the risk is judged once the last repository has its pull request, and the next repository's publication starts. */
async function afterRegistered(deps: TaskFlowDeps, task: TaskRecord, next: WorkflowSnapshot, input: { host: CodeHost; repositoryUrl: string; repositoryId: string; number: number; headSha: string; branch: string; candidateDigest: string; now: string }): Promise<void> {
  // Rovara created this branch and opened its pull request: from now on a pass may tell whether anyone else wrote to it. Created once, so a repeat leaves it as it is.
  await openBranchWriters(deps.store, { orgId: deps.companyId, repositoryId: input.repositoryId, branch: input.branch }, input.now);
  // What the host says this pull request changes, kept now at the head just recorded, by the publication itself: the description's tier then never waits on a later pass's allowance (`recordPublishedDiff`).
  await recordPublishedDiff(deps, task, { host: input.host, repositoryUrl: input.repositoryUrl, repositoryId: input.repositoryId, number: input.number, headSha: input.headSha, candidateDigest: input.candidateDigest });
  // The description was written before the host could say which files changed, so it says the risk is not judged yet. Once the last repository has its pull request, judge it now and rewrite the description,
  // so a person who opens the pull request straight away does not read "not judged yet" until the sweep's next turn.
  await judgeRiskAtOnce(deps, task.taskId, next);
  if (next.stage === "PULL_REQUEST" && next.state === "READY") {
    await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "PUBLISH" }).catch((error: unknown) => log(deps, { event: "build_step.start_failed", taskId: task.taskId, kind: "PUBLISH", error: error instanceof Error ? error.name : "unknown" }));
  }
}

/**
 * After a publication ended. Failed: the task stops with Retry opening the pull request, and nothing starts it again by itself. Succeeded: the worker's result is read against the record the
 * callback wrote and against the host once more; the pull request is registered with the workflow, linked back to the task, its head indexed, the branch recorded as Rovara's alone
 * (`openBranchWriters`), and merge tracking enrolled, all in one commit. The last repository's pull request moves the task on to wait for the merge.
 */
async function recordPublishedOnce(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<"done" | "refused"> {
  const workflow = task.workflow;
  const expected = operation.publication;
  if (workflow === undefined || workflow.candidate === undefined || expected === undefined || workflow.stage !== "PULL_REQUEST" || workflow.state !== "READY" || workflow.candidate?.digest !== expected.candidateDigest) return "done";
  const now = iso(deps);
  if (ended.status !== "SUCCEEDED") {
    return ended.status === "CANCELLED" || await blockPublication(deps, task, workflow, operation, now, endedFailureOf(ended)) ? "done" : "refused";
  }
  // The worker repeats its result: a pull request this very run opened and that is registered already has nothing left to record (registering it again would throw, and stop a task that is going on).
  const own = ended.outcome?.kind === "published" ? (ended.outcome.result as { number?: unknown }).number : undefined;
  if ((workflow.pullRequests ?? []).some((entry) => entry.repositoryId === expected.repository && entry.number === own && entry.candidateDigest === expected.candidateDigest)) return "done";
  try {
    const published = PullRequestResultSchema.safeParse(ended.outcome?.kind === "published" ? ended.outcome.result : undefined);
    if (!published.success || published.data.repository !== expected.repository) throw agentXError("CONFIG_INVALID", "workflow pull request result is invalid");
    const authority = await assertCurrentPublicationFence(deps, { ...task, workflow }, expected, expected.repository, published.data.commit);
    if (deps.codeHosts === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "no code host is set up");
    const project = await deps.projects.revision(task.project, task.startingRevision);
    const definition = project?.definition.repositories.find((entry) => entry.name === published.data.repository);
    if (definition === undefined) throw agentXError("CONFIG_INVALID", "published pull request repository is not part of the task's registered project revision");
    const host = codeHostForRecord(deps.codeHosts, definition);
    const recordKey = pullRequestRecordKey((await workspaceKeys(deps, operation.workspaceId)).workspaceKey, published.data.repository, published.data.number);
    const recorded = fromDocument<PullRequestRecord>(await deps.store.get(recordKey));
    if (recorded === undefined || recorded.url !== published.data.url || recorded.expectedHeadCommit !== published.data.commit || recorded.createdByOperationId !== operation.id) {
      throw agentXError("STALE_FENCE", "published pull request head does not match the broker-verified publication");
    }
    const candidateRepository = workflow.candidate.repositories.find((entry) => entry.repositoryId === published.data.repository);
    if (candidateRepository === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "cannot verify the published pull request against the checked candidate");
    const ref: ChangeRequestRef = { repository: { url: definition.url }, id: String(published.data.number), url: published.data.url };
    const details = await host.getChangeRequest(ref, scopeOf(deps));
    const headTreeSha = await host.tree({ url: definition.url }, details.headRevision, scopeOf(deps));
    if (details.state !== "open" || details.headRevision !== recorded.expectedHeadCommit || headTreeSha !== candidateRepository.treeSha) {
      throw agentXError("STALE_FENCE", "published pull request does not contain the exact checked candidate tree");
    }
    const repositoryKey = requireRepositoryKey(providerOf(host), definition.url);
    const link = linkedChangeRequestStep({
      hostKind: providerOf(host), repositoryAddress: definition.url, changeRequestId: String(published.data.number), repositoryId: published.data.repository, number: published.data.number, url: published.data.url,
      taskId: task.taskId, workspaceId: task.workspaceId, candidateDigest: workflow.candidate.digest, createdAt: now,
    });
    if (link === undefined) throw agentXError("CONFIG_INVALID", "the code host's repository cannot be linked to this task");
    const next = registerWorkflowPullRequest(workflow, {
      repositoryId: published.data.repository, number: published.data.number, url: published.data.url, headSha: recorded.expectedHeadCommit, headTreeSha, candidateDigest: workflow.candidate.digest, required: true,
    }, now);
    const items: TransactItem[] = [
      ...authority, link,
      // More repositories to go: the next draft pull request is due, as the first one was after the reviews.
      ...(next.stage === "PULL_REQUEST" && next.state === "READY" ? [dispatchRowItem(deps, task.taskId, next.revision, "PUBLISH", now)] : []),
      // The head, for the check and status events that name only a commit.
      ...prHeadItems({ orgId: deps.companyId, repositoryKey, headSha: recorded.expectedHeadCommit, taskId: task.taskId, repositoryId: published.data.repository, number: published.data.number, branch: recorded.headBranch }, Date.parse(now)),
      // The task's tracking row: merge tracking reads it back (kind `tracking`); the first pull request enrols the task.
      // C2: with its entry in the company's due index (woken, due now), in the same commit, so the company's next merge pass runs its first job.
      ...((workflow.pullRequests ?? []).length === 0 ? trackingRowItems(deps.companyId, task.taskId, now) : []),
    ];
    // The list of pull requests is written whole, and the merge sweep confirms one of them open without moving the revision: it is written only over the list this registration was built from.
    if (!(await commitWorkflow(deps, task, next, items, [], pullRequestsAre(workflow)))) return "refused";
    await afterRegistered(deps, task, next, { host, repositoryUrl: definition.url, repositoryId: published.data.repository, number: published.data.number, headSha: recorded.expectedHeadCommit, branch: recorded.headBranch, candidateDigest: workflow.candidate.digest, now });
  } catch (error) {
    // The result could not be believed: the task stops with Retry; the pull request, if one was opened, was closed by the callback when it was not the checked code.
    log(deps, { event: "build_step.publication_not_recorded", taskId: task.taskId, operationId: operation.id, error: error instanceof Error ? error.name : "unknown" });
    return await blockPublication(deps, task, workflow, operation, now, { failure: "result_not_recorded", code: errorCodeOf(error) }) ? "done" : "refused";
  }
  return "done";
}

/**
 * A registration the task's workflow refused (another writer moved it since this copy was read: an owner's action, the owed reviews, the risk judging) is not dropped: the task is read AGAIN and the whole
 * recording runs on that copy (so a task that moved on, closed, or changed candidate is left as it is, exactly as before), a bounded number of times. One still refused after the last try STOPS the task
 * (`stopUnregistered`): its run is over and nothing else looks at it, so left as it is it would say "opening the pull request" for good.
 */
export async function recordPublished(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<void> {
  let current = task;
  // The end of an earlier run (repeated, or late) says nothing about the run the owner's Retry started since: asked again after every re-read, and the write is fenced on the revision read.
  if (await hasNewerRun(deps, operation)) return;
  for (let attempt = 1; attempt <= PUBLICATION_HOLD_ATTEMPTS; attempt += 1) {
    if (await recordPublishedOnce(deps, current, operation, ended) === "done") return;
    const fresh = await readTask(deps, task.taskId);
    if (fresh === undefined || fresh.closedAt !== undefined || fresh.closeOperationId !== undefined || await hasNewerRun(deps, operation)) return;
    current = fresh;
  }
  log(deps, { event: "build_step.publication_not_registered", taskId: task.taskId, operationId: operation.id, attempts: PUBLICATION_HOLD_ATTEMPTS });
  await stopUnregistered(deps, current, operation);
}

/** The existing stop with Retry, on the task as it is now, and only while it still waits for this publication: nothing is registered. */
async function stopUnregistered(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord): Promise<void> {
  let current: TaskRecord | undefined = task;
  for (let attempt = 1; attempt <= PUBLICATION_HOLD_ATTEMPTS; attempt += 1) {
    const workflow: WorkflowSnapshot | undefined = current?.workflow;
    const expected = operation.publication;
    if (current === undefined || workflow === undefined || workflow.stage !== "PULL_REQUEST" || workflow.state !== "READY" || workflow.candidate?.digest !== expected?.candidateDigest
      || (workflow.pullRequests ?? []).some((entry) => entry.repositoryId === expected?.repository)) return;
    if (await blockPublication(deps, current, workflow, operation, iso(deps), { failure: "result_not_recorded", code: "STALE_FENCE" })) return;
    current = await readTask(deps, task.taskId);
    if (current?.closedAt !== undefined || current?.closeOperationId !== undefined || await hasNewerRun(deps, operation)) return;
  }
  log(deps, { event: "build_step.publication_not_stopped", taskId: task.taskId, operationId: operation.id });
}

/** Why a publication stopped the task, from a fixed list: the worker's run failed or was lost, its result could not be believed (the record, the host or the authority disagreed), or the pushed code was not the checked code. */
export type PublicationFailure = "worker_failed" | "worker_interrupted" | "result_not_recorded" | "unchecked_code";

interface PublicationEnd { failure: PublicationFailure; code?: string | undefined }
/** A worker run that did not succeed: lost or failed, with the error code its text starts with (`RUNTIME_UNAVAILABLE: ...`): the code only, never the text after it. */
const endedFailureOf = (ended: Ended): PublicationEnd => ({ failure: ended.status === "INTERRUPTED" ? "worker_interrupted" : "worker_failed", code: /^([A-Z][A-Z_]{2,63}):/u.exec(ended.error ?? "")?.[1] });
const errorCodeOf = (error: unknown): string | undefined => (error instanceof AgentXError ? error.code : undefined);

/**
 * E2E-C r2 (F4): the publication's stop says why in a typed reason (`PublicationFailure`, and the error's code) and the incident ref the task page shows for it (the page's own `stopRefOf(taskId:revision)` of the blocked
 * revision), logged beside the task and the operation: a person who quotes INC-... to support leads to this line. The stored block stays as it was (its sentence; the page types it PLATFORM_ERROR with that ref): a typed
 * stop stored here would change the page's words ("Something failed on Rovara's side") and its button ("Retry now" for "Retry opening the pull request").
 */
async function blockPublication(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, operation: OperationRecord, now: string, end: PublicationEnd): Promise<boolean> {
  const blocked = blockWorkflow(workflow, WORKFLOW_AUTO_PUBLISH_FAILED_MESSAGE, now);
  // Said only for a stop that was written: a refused one (the workflow moved) is the caller's to read again.
  if (!(await commitWorkflow(deps, task, blocked))) return false;
  const incidentRef = stopRefOf(`${task.taskId}:${String(blocked.revision)}`);
  log(deps, { event: "build_step.publication_failed", taskId: task.taskId, operationId: operation.id, workspaceId: operation.workspaceId, failure: end.failure, ...(end.code === undefined ? {} : { code: end.code }), incidentRef, workflowRevision: blocked.revision });
  return true;
}

/** The task's tracking row (merge tracking reads it back: kind `tracking`) and its entry of the company's due index (`core/merge/merge-due.ts`), as one commit's items. */
function trackingRowItems(companyId: string, taskId: string, now: string): TransactItem[] {
  const due = mergeDueEnrolment(companyId, taskId, Date.parse(now));
  return [{ kind: "put", item: toDocument({ ...recoveryRowKey(taskId), entityType: "WORKFLOW_MERGE_RECOVERY", taskId, kind: "tracking", createdAt: now, updatedAt: now, attempts: 0, nextAttemptAt: Date.parse(now), ...due.rowFields }) }, ...due.items];
}
