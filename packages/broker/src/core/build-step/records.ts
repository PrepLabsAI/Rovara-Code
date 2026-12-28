import { workspaceKeys } from "../task-flow/workspace-location.js";
// Lane L10, the build step: the records the publication and the pushes to an open pull request share.
import { fromDocument, type OperationRecord, type TaskRecord } from "../task-flow/records.js";
import { readTask } from "../task-flow/reads.js";

import type { TaskFlowDeps } from "../task-flow/deps.js";

export const pullRequestRecordKey = (workspace: { pk: string }, repository: string, number: number): { pk: string; sk: string } =>
  ({ pk: workspace.pk, sk: `PULL_REQUEST#${repository}#${String(number).padStart(10, "0")}` });

/** The pull request the broker opened for a publication: what `recordPublished` and merge tracking (`recordedHead`) read back. */
export interface PullRequestRecord {
  pk: string; sk: string; entityType: "PULL_REQUEST";
  workspaceId: string; repository: string; repositoryUrl: string; number: number; url: string; state: "open" | "closed" | "merged";
  headBranch: string; baseBranch: string; expectedHeadCommit: string; title: string; body: string;
  createdByOperationId: string; updatedAt: string;
  /** Why an earlier draft of a failed attempt was left open by a Retry (a person took it up). */
  leftOpen?: string;
  /** Set when the host's head was seen to differ from `expectedHeadCommit` (a push outside Rovara); cleared when it is back. Merge tracking then reads the head as someone else's. */
  changedOutside?: string;
  /** Whether the description is to say nothing ran on this pull request (`no-ci-line.ts`): recorded before the host is asked, so a rewrite of the description follows it at once. */
  noCiLine?: boolean;
  /** The host's text is not known to follow `noCiLine` yet: a write that failed, or one whose outcome was not recorded. Asked again until it is. */
  noCiLineOwed?: boolean;
  /** The host's text is not the one Rovara last wrote (a person edited it): `body` says nothing of the line there. */
  noCiLineApart?: boolean;
  /** Failed tries in a row to bring the line in step, and when the next one is due. */
  noCiLineTries?: number;
  noCiLineRetryAt?: string;
  /** OP-FIX-PROOFWORDS 1227: the customer's own eval line the description says (`eval-ci.ts` `writeEvalDescription`): a rewrite of the description keeps it while it is set, as it keeps the no-CI line. */
  evalCiLine?: string;
  /** When the host's head was last read for this record. */
  headCheckedAt?: string;
}

export async function pullRequestRecordOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, repository: string, number: number): Promise<PullRequestRecord | undefined> {
  return fromDocument<PullRequestRecord>(await deps.store.get(pullRequestRecordKey((await workspaceKeys(deps, workspaceId)).workspaceKey, repository, number)));
}

/** The task a worker operation belongs to (through its workspace's pointer). */
export async function taskOfOperation(deps: TaskFlowDeps, operation: OperationRecord): Promise<TaskRecord | undefined> {
  const pointer = await deps.store.get((await workspaceKeys(deps, operation.workspaceId)).taskPointerKey());
  return typeof pointer?.["taskId"] === "string" ? readTask(deps, pointer["taskId"]) : undefined;
}
