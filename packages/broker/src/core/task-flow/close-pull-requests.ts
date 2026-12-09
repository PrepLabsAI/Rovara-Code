// Closing a task and its pull request. Rovara opens a pull request for a task (a PULL_REQUEST row on the task's workspace); closing the task used to leave it open on the code host (close.ts).
//   - The close PREVIEW says which open pull requests Rovara itself opened for the task (`openRovaraPullRequests`): only those rows, never a pull request someone else opened on the same branch.
//   - A close that asks for it (`closePullRequests: true`) closes those pull requests AFTER the task is closed (`closeRovaraPullRequests`): a short comment first, then the pull request, through the code host the
//     task's repository uses. Only a pull request that is still open on the host and still on the branch Rovara opened it from is closed; anything else is left as it is. The branch stays, so a pull request can be reopened.
//   - A failure here is logged and NEVER undoes the close: the task is closed either way, and a pull request that could not be closed stays open for a person.
import { change, when, type ChangeRequestRef, type TaskClosePullRequest } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { pullRequestRecordKey, type PullRequestRecord } from "../build-step/records.js";
import type { TaskFlowDeps } from "./deps.js";
import { fromDocument, type TaskRecord } from "./records.js";
import { iso, log } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";

/** Most pull request rows read for one task (the task view reads the same 32). */
const PULL_REQUESTS_READ_MAX = 32;
/** The words of the comment left on a pull request Rovara closes. Fixed text, no task words. */
export const CLOSED_WITH_TASK_COMMENT = "Rovara closed this pull request because its task was closed. The branch is kept, so this pull request can be reopened.";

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
    return (await pullRequestRows(deps, task)).filter((record) => record.state === "open").map((record) => ({ repository: record.repository, number: record.number, url: record.url }));
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_requests_unread", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return [];
  }
}

/** `?include=pull_requests`: the close preview also lists the open pull requests Rovara opened for the task. Any other value leaves the answer as it was. */
export const wantsPullRequestsListed = (query: URLSearchParams): boolean => (query.get("include") ?? "").split(",").includes("pull_requests");

export interface ClosedPullRequests { closed: number; left: number; failed: number }

/** The step a close runs after the task is closed: nothing unless the close asked for it (`closePullRequests: true`). */
export async function closeRovaraPullRequestsWhen(deps: TaskFlowDeps, task: TaskRecord, wanted: boolean | undefined): Promise<void> {
  if (wanted === true) await closeRovaraPullRequests(deps, task);
}

/**
 * Closes the open pull requests Rovara opened for a task that is now closed. Idempotent (a pull request already closed is left, and its row says so), bounded (at most 32 rows, one host read and at most two host writes each), and
 * never throws: each failure is one `task_flow.close_pull_request_failed` line and the others are still tried.
 */
export async function closeRovaraPullRequests(deps: TaskFlowDeps, task: TaskRecord): Promise<ClosedPullRequests> {
  const result: ClosedPullRequests = { closed: 0, left: 0, failed: 0 };
  let rows: PullRequestRecord[];
  try {
    rows = (await pullRequestRows(deps, task)).filter((record) => record.state === "open");
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "read_rows", error: error instanceof Error ? error.name : "unknown" });
    return { ...result, failed: 1 };
  }
  if (rows.length === 0 || deps.codeHosts === undefined) {
    if (rows.length > 0) log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "no_code_host", error: "no_code_host" });
    return rows.length > 0 ? { ...result, failed: rows.length } : result;
  }
  const scope = { orgId: deps.companyId };
  const project = await deps.projects.revision(task.project, task.startingRevision).catch(() => undefined);
  for (const record of rows) {
    try {
      const definition = project?.definition.repositories.find((entry) => entry.url === record.repositoryUrl);
      // A row whose repository is not part of the task's project revision is not ours to act on.
      if (definition === undefined) { result.left += 1; log(deps, { event: "task_flow.close_pull_request_left", taskId: task.taskId, number: record.number, why: "repository_not_in_project" }); continue; }
      const host = codeHostForRecord(deps.codeHosts, definition);
      const ref: ChangeRequestRef = { repository: { url: record.repositoryUrl }, id: String(record.number), url: record.url };
      const details = await host.getChangeRequest(ref, scope);
      // Only a pull request that is still open and still on the branch Rovara opened it from: a person may have closed, merged or re-pointed it.
      if (details.state !== "open" || details.sourceBranch !== record.headBranch) {
        result.left += 1;
        log(deps, { event: "task_flow.close_pull_request_left", taskId: task.taskId, number: record.number, why: details.state !== "open" ? details.state : "branch_changed" });
        if (details.state !== "open") await markRow(deps, task, record, details.state === "merged" ? "merged" : "closed");
        continue;
      }
      // The comment is a courtesy: a pull request that cannot take one is still closed.
      if (typeof host.postComment === "function") await host.postComment(ref, CLOSED_WITH_TASK_COMMENT, scope).catch((error: unknown) => log(deps, { event: "task_flow.close_pull_request_comment_failed", taskId: task.taskId, number: record.number, error: error instanceof Error ? error.name : "unknown" }));
      await host.updateChangeRequest(ref, { state: "closed" }, scope);
      await markRow(deps, task, record, "closed");
      result.closed += 1;
      log(deps, { event: "task_flow.close_pull_request_closed", taskId: task.taskId, number: record.number });
    } catch (error) {
      result.failed += 1;
      log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, number: record.number, step: "close", error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return result;
}

async function markRow(deps: TaskFlowDeps, task: TaskRecord, record: PullRequestRecord, state: "closed" | "merged"): Promise<void> {
  const key = pullRequestRecordKey((await workspaceKeys(deps, task.workspaceId)).workspaceKey, record.repository, record.number);
  await deps.store.update({ key, ops: [change.set("state", state), change.set("updatedAt", iso(deps))], condition: when.eq("state", "open") }).catch(() => undefined);
}
