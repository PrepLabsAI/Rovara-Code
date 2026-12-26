// Closing a task and its pull request. Rovara opens a pull request for a task (a PULL_REQUEST row on the task's workspace); closing the task used to leave it open on the code host (close.ts).
//   - The close PREVIEW says which open pull requests Rovara itself opened for the task (`openRovaraPullRequests`): only those rows, never a pull request someone else opened on the same branch.
//   - A close that asks for it (`closePullRequests: true`) closes those pull requests AFTER the task is closed (`closeRovaraPullRequests`): the pull request, then a short comment, through the code host the
//     task's repository uses. Only a pull request that is still open on the host and still on the branch Rovara opened it from is closed; anything else is left as it is. The branch stays, so a pull request can be reopened.
//   - A failure here is logged and NEVER undoes the close: the task is closed either way, and a pull request that could not be closed stays open for a person.
import { change, when, type ChangeRequestRef, type TaskClosePullRequest } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { pullRequestRecordKey, type PullRequestRecord } from "../build-step/records.js";
import { closeUntrackedDraft } from "../build-step/untracked-drafts.js";
import { workspaceOperations } from "./reads.js";
import type { TaskFlowDeps } from "./deps.js";
import { fromDocument, type TaskRecord } from "./records.js";
import { iso, log } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";

/** Most pull request rows read for one task (the task view reads the same 32). */
const PULL_REQUESTS_READ_MAX = 32;
/** The words of the comment left on a pull request Rovara closes. Fixed text, no task words. */
export const CLOSED_WITH_TASK_COMMENT = "Rovara closed this pull request because its task was closed. The branch is kept, so this pull request can be reopened.";

/** Rovara's own, still: open on its row, not taken up by a person (`leftOpen`) and not pushed to outside Rovara (`changedOutside`). Anything else is a person's now. */
const rovaraOwns = (record: PullRequestRecord): boolean => record.state === "open" && record.leftOpen === undefined && record.changedOutside === undefined;

/** A row the preview can list: what the contract accepts (a client that validates the list refuses a whole answer for one entry it cannot read). The close step closes only these too, so it never closes a pull request the person was not shown. */
const listable = (record: PullRequestRecord): boolean => record.url.length >= 1 && record.url.length <= 500 && record.repository.length >= 1 && record.repository.length <= 200;

async function pullRequestRows(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<PullRequestRecord[]> {
  const location = await workspaceKeys(deps, task.workspaceId);
  const page = await deps.store.query({ pk: location.workspaceKey.pk, sk: { op: "beginsWith", prefix: "PULL_REQUEST#" }, limit: PULL_REQUESTS_READ_MAX });
  return page.items.flatMap((item) => {
    const record = fromDocument<PullRequestRecord>(item);
    return record !== undefined && record.entityType === "PULL_REQUEST" && record.workspaceId === task.workspaceId && Number.isSafeInteger(record.number) ? [record] : [];
  });
}

/** The open pull requests Rovara opened for the task, as its own rows say (no read of the code host). Never throws: a read that fails says none. */
export async function openRovaraPullRequests(deps: Pick<TaskFlowDeps, "store" | "companyId" | "log">, task: TaskRecord): Promise<TaskClosePullRequest[]> {
  try {
    return (await pullRequestRows(deps, task)).filter((record) => rovaraOwns(record) && listable(record)).map((record) => ({ repository: record.repository, number: record.number, url: record.url }));
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_requests_unread", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return [];
  }
}

/** `?include=pull_requests`: the close preview also lists the open pull requests Rovara opened for the task. Any other value leaves the answer as it was. */
export const wantsPullRequestsListed = (query: URLSearchParams): boolean => (query.get("include") ?? "").split(",").includes("pull_requests");

export interface ClosedPullRequests { closed: number; left: number; failed: number }

/**
 * Closes the open pull requests Rovara opened for a task that is now closed. Idempotent (a pull request already closed is left, and its row says so), bounded (at most 32 rows, one host read and at most two host writes each), and
 * never throws: each failure is one `task_flow.close_pull_request_failed` line and the others are still tried.
 */
export async function closeRovaraPullRequests(deps: TaskFlowDeps, task: TaskRecord): Promise<ClosedPullRequests> {
  const result: ClosedPullRequests = { closed: 0, left: 0, failed: 0 };
  let all: PullRequestRecord[];
  try {
    all = await pullRequestRows(deps, task);
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "read_rows", error: error instanceof Error ? error.name : "unknown" });
    return { ...result, failed: 1 };
  }
  const rows = all.filter((record) => rovaraOwns(record) && listable(record));
  if (deps.codeHosts === undefined) {
    if (rows.length > 0) log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "no_code_host", error: "no_code_host" });
    return rows.length > 0 ? { ...result, failed: rows.length } : result;
  }
  const scope = { orgId: deps.companyId };
  const project = await deps.projects.revision(task.project, task.startingRevision).catch(() => undefined);
  for (const record of rows) {
    try {
      const done = await closeOne(deps, task, record, project, scope);
      result[done] += 1;
    } catch (error) {
      result.failed += 1;
      log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, number: record.number, step: "close", error: error instanceof Error ? error.name : "unknown" });
    }
  }
  await closeUntrackedDrafts(deps, task, project, new Set(all.map((record) => record.createdByOperationId)), result);
  return result;
}

/**
 * The draft pull requests a publication that ended without a recorded result left on the host (no row names them): found by the branch the failed operation opened them from and closed only while they are still
 * exactly the checked draft (`closeUntrackedDraft`: the same conditions as a recorded orphan). Never throws.
 */
async function closeUntrackedDrafts(deps: TaskFlowDeps, task: TaskRecord, project: Awaited<ReturnType<TaskFlowDeps["projects"]["revision"]>> | undefined, recorded: ReadonlySet<string>, result: ClosedPullRequests): Promise<void> {
  try {
    const operations = (await workspaceOperations(deps, task.workspaceId)).filter((operation) => operation.kind === "publish" && ["FAILED", "INTERRUPTED", "CANCELLED"].includes(operation.status)
      && operation.publication !== undefined && !recorded.has(operation.id));
    for (const operation of operations) {
      const definition = project?.definition.repositories.find((entry) => entry.name === operation.publication!.repository && entry.url === operation.publication!.repositoryUrl);
      if (definition === undefined) continue;
      const done = await closeUntrackedDraft(deps, task, codeHostForRecord(deps.codeHosts!, definition), operation);
      if (done === "closed") result.closed += 1;
      else if (done === "left") result.left += 1;
      else if (done === "failed") result.failed += 1;
    }
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "untracked", error: error instanceof Error ? error.name : "unknown" });
  }
}

/** One pull request: closed, or left as a person's. Throws on a host failure (the caller logs it and goes on to the next). */
async function closeOne(deps: TaskFlowDeps, task: TaskRecord, record: PullRequestRecord, project: Awaited<ReturnType<TaskFlowDeps["projects"]["revision"]>> | undefined, scope: { orgId: string }): Promise<"closed" | "left"> {
  const definition = project?.definition.repositories.find((entry) => entry.url === record.repositoryUrl);
  // A row whose repository is not part of the task's project revision is not ours to act on.
  if (definition === undefined) return left(deps, task, record, "repository_not_in_project");
  const host = codeHostForRecord(deps.codeHosts!, definition);
  const ref: ChangeRequestRef = { repository: { url: record.repositoryUrl }, id: String(record.number), url: record.url };
  const details = await host.getChangeRequest(ref, scope);
  // Only a pull request that is still open, on the branch, base and head Rovara opened it with: a person may have closed, merged, re-pointed or pushed to it.
  const why = details.state !== "open" ? details.state : movedSince(record, details);
  if (why !== undefined) {
    if (details.state !== "open") await markRow(deps, task, record, details.state === "merged" ? "merged" : "closed");
    return left(deps, task, record, why);
  }
  await host.updateChangeRequest(ref, { state: "closed" }, scope);
  const marked = await markRow(deps, task, record, "closed");
  log(deps, { event: "task_flow.close_pull_request_closed", taskId: task.taskId, number: record.number });
  // The comment comes AFTER the close, once: only the close whose row write moved it off `open` posts it (a retry, or a second close at the same moment, never does). A courtesy: a pull request that cannot take one stays closed.
  if (marked && typeof host.postComment === "function") await host.postComment(ref, CLOSED_WITH_TASK_COMMENT, scope).catch((error: unknown) => log(deps, { event: "task_flow.close_pull_request_comment_failed", taskId: task.taskId, number: record.number, error: error instanceof Error ? error.name : "unknown" }));
  return "closed";
}

/** Why an open pull request is no longer as Rovara opened it, or undefined. */
function movedSince(record: PullRequestRecord, details: { sourceBranch: string; targetBranch: string; headRevision: string }): string | undefined {
  if (details.sourceBranch !== record.headBranch) return "branch_changed";
  if (details.targetBranch !== record.baseBranch) return "base_changed";
  return details.headRevision !== record.expectedHeadCommit ? "pushed_outside" : undefined;
}

function left(deps: TaskFlowDeps, task: TaskRecord, record: PullRequestRecord, why: string): "left" {
  log(deps, { event: "task_flow.close_pull_request_left", taskId: task.taskId, number: record.number, why });
  return "left";
}

/** True only when THIS call moved the row off `open`: of two closes at once, one alone posts the comment. */
async function markRow(deps: TaskFlowDeps, task: TaskRecord, record: PullRequestRecord, state: "closed" | "merged"): Promise<boolean> {
  const key = pullRequestRecordKey((await workspaceKeys(deps, task.workspaceId)).workspaceKey, record.repository, record.number);
  const written = await deps.store.update({ key, ops: [change.set("state", state), change.set("updatedAt", iso(deps))], condition: when.eq("state", "open") }).catch(() => undefined);
  return written?.applied === true;
}
