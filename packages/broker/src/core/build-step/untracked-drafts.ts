// A draft pull request the host opened for a publication whose result was never recorded (the callback was refused or lost after the host answered) has no PULL_REQUEST row: nothing in the store names it, so
// neither the owner's Retry (`closeOrphanedDrafts`) nor closing the task (`closeRovaraPullRequests`) could find it, and it stayed open for good beside the one a Retry opened. The failed operation's publication
// still names the branch it was opened from, so the host is asked for the open pull request of that branch (a read) and it is closed under the SAME conditions a recorded orphan is: it must still be a draft, open,
// with no reviews, and exactly the checked code (the tree the publication was started for, on its pinned base, and for a committed head the very commit). Anything else is a person's now and is left as it is.
import type { ChangeRequestRef, CodeHost, HostScope } from "@agentx/contracts";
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

export type UntrackedDraft = "none" | "closed" | "left";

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
    const why = await movedFromChecked(host, operation, await host.changeRequestStatus(ref, scope), deps);
    if (why !== undefined) {
      log(deps, { event: "build_step.untracked_draft_left", taskId: task.taskId, operationId: operation.id, number: Number(ref.id), why });
      return "left";
    }
    await host.updateChangeRequest(ref, { state: "closed" }, scope);
    log(deps, { event: "build_step.untracked_draft_closed", taskId: task.taskId, operationId: operation.id, number: Number(ref.id) });
    return "closed";
  } catch (error) {
    log(deps, { event: "build_step.untracked_draft_not_closed", taskId: task.taskId, operationId: operation.id, error: error instanceof Error ? error.name : "unknown" });
    return "none";
  }
}

/** Each failed operation no PULL_REQUEST row names (`recorded` holds the operation ids the rows name): its draft, if the host has one open, closed under the same conditions. */
export async function closeUntrackedDrafts(deps: Pick<TaskFlowDeps, "companyId" | "log">, task: Pick<TaskRecord, "taskId">, host: CodeHost, failedOperations: readonly OperationRecord[], recorded: ReadonlySet<string>): Promise<UntrackedDraft[]> {
  const done: UntrackedDraft[] = [];
  for (const operation of failedOperations.filter((entry) => !recorded.has(entry.id))) done.push(await closeUntrackedDraft(deps, task, host, operation));
  return done;
}
