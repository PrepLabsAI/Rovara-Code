// A draft pull request the host opened for a publication whose result was never recorded (the callback was refused or lost after the host answered) has no PULL_REQUEST row: nothing in the store names it, so
// neither the owner's Retry (`closeOrphanedDrafts`) nor closing the task (`closeRovaraPullRequests`) could find it, and it stayed open for good beside the one a Retry opened. The failed operation's publication
// still names the branch it was opened from, so the host is asked for the open pull request of that branch (a read) and it is closed under the SAME conditions a recorded orphan is: it must still be a draft, open,
// with no reviews, and exactly the checked code (the tree the publication was started for, on its pinned base, and for a committed head the very commit). As no row says Rovara opened it, it must also carry the very
// title and description Rovara opens it with, and no person's comment or requested review. Anything else is a person's now and is left as it is.
import type { ChangeRequestDetails, ChangeRequestRef, CodeHost, HostScope } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { log } from "../task-flow/support.js";
import type { OperationRecord, TaskRecord } from "../task-flow/records.js";

/** The change requests' ancestry walk: bounded, so a deep history cannot hold a callback. */
const ANCESTRY_WALK_MAX = 512;

/** Whether the commit is built on the pinned base (always, when there is none to hold it to). */
export async function onPinnedBase(host: CodeHost, repositoryUrl: string, commit: string, base: string | undefined, deps: Pick<TaskFlowDeps, "companyId">): Promise<boolean> {
  if (base === undefined) return true;
  const pending = [commit];
  const seen = new Set<string>();
  while (pending.length > 0 && seen.size < ANCESTRY_WALK_MAX) {
    const current = pending.shift()!;
    if (current === base) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const parent of await host.commitParents({ url: repositoryUrl }, current, { orgId: deps.companyId })) {
      if (!/^[a-f0-9]{40,64}$/u.test(parent)) return false;
      pending.push(parent);
    }
  }
  return false;
}

/** The pages of a draft's conversation read for a person's comment; a longer one is taken as a person's. */
const COMMENT_PAGES_MAX = 3;

/** Whether anyone but an automation commented on it. A host that does not tell the two apart is asked for its feedback, and any comment there counts. */
async function commentedOn(host: CodeHost, ref: ChangeRequestRef, scope: HostScope): Promise<boolean> {
  if (typeof host.comments !== "function") return (await host.feedback(ref, scope)).comments.length > 0;
  let page: number | undefined = 1;
  for (let read = 0; page !== undefined && read < COMMENT_PAGES_MAX; read += 1) {
    const listed: Awaited<ReturnType<NonNullable<CodeHost["comments"]>>> = await host.comments(ref, { page }, scope);
    if (listed.comments.some((comment) => !comment.author.isBot)) return true;
    page = listed.nextPage;
  }
  return page !== undefined;
}

const sameText = (left: string, right: string): boolean => left.replaceAll("\r\n", "\n").trim() === right.replaceAll("\r\n", "\n").trim();

/** Why an open draft is a person's, or undefined: it does not carry the title and description Rovara opened it with (a person's own pull request from the same branch does not either), or a person was asked or spoke on it. */
export async function takenUp(host: CodeHost, expected: Pick<NonNullable<OperationRecord["publication"]>, "headBranch" | "baseBranch" | "title" | "body">, ref: ChangeRequestRef, requestedReviewers: number, scope: HostScope): Promise<string | undefined> {
  const details: ChangeRequestDetails = await host.getChangeRequest(ref, scope);
  if (details.sourceBranch !== expected.headBranch || details.targetBranch !== expected.baseBranch) return "its branch changed";
  if (!sameText(details.title, expected.title) || !sameText(details.body, expected.body)) return "its title or description is not Rovara's";
  if (requestedReviewers > 0) return "a review was requested";
  return await commentedOn(host, ref, scope) ? "it has comments" : undefined;
}

/** "failed": the host could not be asked or could not close it, so it may still be open (the close of a task counts it as failed, as a tracked pull request that could not be closed, so it is tried again). */
export type UntrackedDraft = "none" | "closed" | "left" | "failed";

/** Why an open draft is not the checked code any more, or undefined when it is exactly that. */
async function movedFromChecked(host: CodeHost, operation: OperationRecord, status: Awaited<ReturnType<CodeHost["changeRequestStatus"]>>, deps: Pick<TaskFlowDeps, "companyId">): Promise<string | undefined> {
  const expected = operation.publication!;
  if (status.state !== "open") return `it is ${status.state}`;
  if (!status.draft) return "it was marked ready";
  if (status.reviews.length > 0) return "it has reviews";
  if (expected.expectedCommitSha !== undefined && status.headRevision !== expected.expectedCommitSha) return "someone pushed to it";
  if (expected.expectedTreeSha !== undefined && await host.tree({ url: expected.repositoryUrl }, status.headRevision, { orgId: deps.companyId }) !== expected.expectedTreeSha) return "someone pushed to it";
  if (!await onPinnedBase(host, expected.repositoryUrl, status.headRevision, expected.expectedBaseCommit, deps)) return "someone pushed to it";
  return undefined;
}

/**
 * The open pull request of a failed publication's branch, closed when it is still exactly the checked draft. Never throws: a host that cannot answer (or has no such read) leaves it as it was, said in the log,
 * by error name only. `recorded` says whether a PULL_REQUEST row already names this operation (then the recorded path handles it).
 */
export async function closeUntrackedDraft(deps: Pick<TaskFlowDeps, "companyId" | "log">, task: Pick<TaskRecord, "taskId">, host: CodeHost, operation: OperationRecord): Promise<UntrackedDraft> {
  const expected = operation.publication;
  if (expected === undefined || typeof host.openChangeRequestOf !== "function") return "none";
  const scope: HostScope = { orgId: deps.companyId };
  try {
    const ref: ChangeRequestRef | undefined = await host.openChangeRequestOf({ url: expected.repositoryUrl }, expected.headBranch, expected.baseBranch, scope);
    if (ref === undefined) return "none";
    const status = await host.changeRequestStatus(ref, scope);
    const why = await movedFromChecked(host, operation, status, deps) ?? await takenUp(host, expected, ref, status.requestedReviewers, scope);
    if (why !== undefined) {
      log(deps, { event: "build_step.untracked_draft_left", taskId: task.taskId, operationId: operation.id, number: Number(ref.id), why });
      return "left";
    }
    await host.updateChangeRequest(ref, { state: "closed" }, scope);
    log(deps, { event: "build_step.untracked_draft_closed", taskId: task.taskId, operationId: operation.id, number: Number(ref.id) });
    return "closed";
  } catch (error) {
    log(deps, { event: "build_step.untracked_draft_not_closed", taskId: task.taskId, operationId: operation.id, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/** Each failed operation no PULL_REQUEST row names (`recorded` holds the operation ids the rows name): its draft, if the host has one open, closed under the same conditions. */
export async function closeUntrackedDrafts(deps: Pick<TaskFlowDeps, "companyId" | "log">, task: Pick<TaskRecord, "taskId">, host: CodeHost, failedOperations: readonly OperationRecord[], recorded: ReadonlySet<string>): Promise<UntrackedDraft[]> {
  const done: UntrackedDraft[] = [];
  for (const operation of failedOperations.filter((entry) => !recorded.has(entry.id))) done.push(await closeUntrackedDraft(deps, task, host, operation));
  return done;
}
