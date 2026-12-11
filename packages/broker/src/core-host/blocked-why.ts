// The task read's `blocked` member: why a blocked task is blocked, from what the store holds (the evidence pack's output tail of the failed check, the task's own setup output). Reads nothing for a task that is not blocked,
// and a read that fails leaves the words the workflow alone gives (never an error for a task read).
import type { ObjectStorage } from "@agentx/contracts";
import { AutoFixAskSchema } from "../developer/autofix-messages.js";
import { waitsForKeepGoing } from "../core/task-flow/keep-going.js";
import { evidenceArtifactKey } from "../core/proof/evidence-artifacts.js";
import { loadEvidencePack } from "../core/proof/evidence-keep.js";
import { setupFailureOf } from "../core/prepare/outcome.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { blockedWhyOf, outputRefOf, type BlockedWhy } from "../core/task-view/blocked-why.js";
import { hostedEvidenceBlobs } from "./hosted-evidence.js";
import { keepGoingFactsOf } from "./keep-going-card.js";

/** The most bytes of one output tail read (the pack keeps a bounded tail already). */
const TAIL_READ_BYTES = 64 * 1024;

/** What the task itself stored about why it stopped: the plan that could not be read, and the ask the auto-fix made of a person. A stored value that no longer parses says nothing. */
function storedFacts(task: TaskRecord): { planUnreadable?: NonNullable<Parameters<typeof blockedWhyOf>[0]["planUnreadable"]>; autofixAsk?: NonNullable<Parameters<typeof blockedWhyOf>[0]["autofixAsk"]> } {
  const stored = task.planUnreadable;
  const ask = AutoFixAskSchema.safeParse(task.autofixAsk);
  return {
    ...(stored === undefined ? {} : { planUnreadable: { workflowRevision: stored.workflowRevision, errors: stored.errors, ...(stored.category === undefined ? {} : { category: stored.category }), ...(stored.autoRetried === undefined ? {} : { autoRetried: stored.autoRetried }) } }),
    ...(ask.success ? { autofixAsk: ask.data } : {}),
  };
}

export async function hostedBlockedWhy(flow: Pick<TaskFlowDeps, "store" | "companyId"> & Partial<Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">>, blobs: ObjectStorage, task: TaskRecord, showMoney = false, mayPress?: (actionId: string) => boolean): Promise<BlockedWhy | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || workflow.state !== "BLOCKED" || task.closedAt !== undefined) return undefined;
  // A task paused at its limit is answered by "Keep going": who answers, or that nothing more may be added, is what the card would say, read the same way.
  if (waitsForKeepGoing(task)) {
    return blockedWhyOf({ workflow, taskId: task.taskId, keepGoing: await keepGoingFactsOf(flow, task), showMoney, mayPress });
  }
  const setupTail = setupFailureOf(task)?.outputTail;
  let tail: string | undefined;
  try {
    const evidence = hostedEvidenceBlobs({ blobs, store: flow.store, companyId: flow.companyId });
    const pack = await loadEvidencePack(evidence, { ownerKey: task.ownerKey, workspaceId: task.workspaceId, taskId: task.taskId }, workflow.candidate?.digest);
    const failed = workflow.verification?.results.find((result) => result.status === "FAILED") ?? workflow.verification?.results.find((result) => result.status === "UNKNOWN");
    const ref = failed === undefined ? undefined : outputRefOf(workflow, pack, failed.checkId);
    const bytes = ref === undefined ? undefined : await evidence.get(evidenceArtifactKey(task.ownerKey, task.workspaceId, task.taskId, ref.sha256), TAIL_READ_BYTES);
    tail = bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  } catch {
    tail = undefined;
  }
  return blockedWhyOf({ workflow, taskId: task.taskId, tail, setupTail, mayPress, ...storedFacts(task) });
}
