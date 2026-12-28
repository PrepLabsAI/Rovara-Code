import { workspaceKeys } from "../task-flow/workspace-location.js";
// Lane L10, the build step: the records the publication and the pushes to an open pull request share.
import { fromDocument, type OperationRecord, type TaskRecord } from "../task-flow/records.js";
import { readTask } from "../task-flow/reads.js";
import type { TextSource } from "./description-source.js";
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
  /** Whether the description is to say nothing ran on this pull request (`no-ci-line.ts`). */
  noCiLine?: boolean;
  /** `body` is the text the description is to have (`description-text.ts`). Digests of the last texts Rovara put on the host: any other text there is a person's. */
  textsWritten?: string[];
  /** The digest of the text of Rovara's the host was last known to hold. */
  textHeld?: string;
  /** The digests of texts sent to the host whose call was not answered for (the newest few): the host may hold one of them. Cleared when the host is seen settled. */
  textSent?: string[];
  /** Since when the host is not known to hold `body`, and when the last write to it began. */
  textOwedAt?: string;
  textPushedAt?: string;
  /** Failed tries in a row to bring the host's text in step, and when the next one is due. */
  textTries?: number;
  textRetryAt?: string;
  /** The customer's own eval line, as the record says it (`eval-ci.ts`, `description-text.ts` `evalWantedOf`): the line, or "" for one taken out on purpose; absent in a record from before it was kept (the line, if the text has one, is then the record text's). */
  evalCiLine?: string;
  /** When the host's head was last read for this record. */
  headCheckedAt?: string;
  /** What the text in `body` was written FROM: the proof's reading when it was written (`description-source.ts`). Read only while `of` is the digest of `body` as it stands: a text written by a build that kept no source is read as having none. */
  textFrom?: TextSource;
}

export async function pullRequestRecordOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string, repository: string, number: number): Promise<PullRequestRecord | undefined> {
  return fromDocument<PullRequestRecord>(await deps.store.get(pullRequestRecordKey((await workspaceKeys(deps, workspaceId)).workspaceKey, repository, number)));
}

/** The task a worker operation belongs to (through its workspace's pointer). */
export async function taskOfOperation(deps: TaskFlowDeps, operation: OperationRecord): Promise<TaskRecord | undefined> {
  const pointer = await deps.store.get((await workspaceKeys(deps, operation.workspaceId)).taskPointerKey());
  return typeof pointer?.["taskId"] === "string" ? readTask(deps, pointer["taskId"]) : undefined;
}
