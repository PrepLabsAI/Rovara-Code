// Owner decision 2026-12-11: releasing the login-bypass gate's hold. When the gate holds a build for a person (`loginBypassStopped`: a bypass the one send back did not remove; `loginBypassUnchecked`: the change could not be read to check
// it), a person who may decide the task's plan (`planDeciderOf`) may go past the hold by typing a reason. The move is bound to the diff head (the code the hold is for) and to the findings the person saw; a hold on other code, or with other
// findings, is stale and nothing is written. The release is recorded with the person's name (`overrides.ts`): the row the gate reads (the hold does not come back for these very findings on this very code), the audit event, and the pull
// request line "Hold released by <name>: <reason>". The worker's own check of the commit it pushes is told which findings were released (`publish.ts`): it is never switched off, it only passes what a named person released.
import { WORKFLOW_BLOCK_REASONS, agentXError, isLoginBypassHold, overrideNameOf, redactText, when, type LoginBypassFinding, type WorkflowSnapshot } from "@agentx/contracts";
import { stageAudit } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { taskKey } from "./keys.js";
import { findingLinesOf, heldHeadOf, listDigestOf, overrideItem, overridesOf, type OverrideRow } from "./overrides.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { retryBlockedStep } from "./retry.js";
import { iso } from "./support.js";

/** What the person is shown of a hold: the diff head it is for, the findings (none: the change could not be read) and whether Rovara found them or could not look. */
export interface HoldFacts { candidateDigest: string; files: readonly LoginBypassFinding[]; unchecked: boolean }

/** The hold this task is in now, or undefined when it is not held for a person (or the code the hold is for cannot be named). */
export function holdOf(task: Pick<TaskRecord, "closedAt" | "workflow">, noted?: string): HoldFacts | undefined {
  const workflow = task.workflow;
  if (task.closedAt !== undefined || workflow === undefined || workflow.stage !== "VERIFY" || workflow.state !== "BLOCKED" || !isLoginBypassHold(workflow.blockReason)) return undefined;
  const unchecked = workflow.blockReason === WORKFLOW_BLOCK_REASONS.loginBypassUnchecked;
  const record = workflow.loginBypass;
  const candidateDigest = workflow.candidate?.digest ?? record?.candidateDigest ?? (unchecked ? noted : undefined);
  if (candidateDigest === undefined || (record !== undefined && record.candidateDigest !== candidateDigest)) return undefined;
  // A stop for found bypasses names them; one for an unreadable change names none. A stop that names none and is not "unchecked" has nothing to show the person, so it is not released here.
  if (!unchecked && (record === undefined || record.files.length === 0)) return undefined;
  return { candidateDigest, files: unchecked ? [] : record!.files, unchecked };
}

/** The hold as `holdOf` has it, reading the head the gate noted for a change that could not be read (the workflow keeps none) only when it is needed. */
export async function readHold(store: TaskFlowDeps["store"], task: Pick<TaskRecord, "taskId" | "closedAt" | "workflow">): Promise<HoldFacts | undefined> {
  const sure = holdOf(task);
  if (sure !== undefined || task.workflow?.blockReason !== WORKFLOW_BLOCK_REASONS.loginBypassUnchecked) return sure;
  return holdOf(task, await heldHeadOf(store, task.taskId).catch(() => undefined));
}

/** The digest of the findings the person was shown (the confirm's bound). */
export const holdFindingsDigest = (hold: HoldFacts): string => listDigestOf(findingLinesOf(hold.files));

export interface HoldRelease {
  taskId: string; requestId: string; person: { personId: string; displayName: string };
  /** What the person saw: the task's revision, the diff head, and the digest of the findings list. */
  expectedRevision: number; candidateDigest: string; findingsDigest: string; reason: string;
}

const STALE = (): Error => agentXError("TASK_ACTION_STALE", "the hold changed; open the task again and look at it", { reason: "stale", writes: "none" });

/**
 * Records the release and runs the held step again. Everything the person saw is checked against the task NOW before anything is written. The release row is written in one transaction with the audit event, conditioned on the task
 * still being at the revision the person saw; a repeat of the same press (the same request id) writes nothing and runs the step again only if it is still held. The step is run the way Keep going runs it: no owner rule here
 * (the caller has judged who may press: `planDeciderOf`), the owner's retry otherwise.
 */
export async function releaseHold(deps: TaskFlowDeps, release: HoldRelease): Promise<"released" | "replayed"> {
  const task = await readTask(deps, release.taskId);
  if (task === undefined) throw agentXError("TASK_NOT_FOUND", "no such task", { reason: "not_found", writes: "none" });
  // A release already kept for this very code AND these very findings (a press whose step could not start, pressed again) is not written twice: the step is simply run again. A release for the same code with other findings (an "unchecked"
  // release, then a hold that names findings) is another release: matching on the head alone would swallow the new press and leave the hold with nothing that releases it.
  const prior = (await overridesOf(deps.store, release.taskId)).find((row) => row.kind === "login_bypass"
    && (row.requestId === release.requestId || (row.candidateDigest === release.candidateDigest && listDigestOf(findingLinesOf(row.files ?? [])) === release.findingsDigest)));
  const hold = await readHold(deps.store, task);
  if (hold === undefined) {
    // A repeat of a release that already ran: the hold is gone because of it.
    if (prior !== undefined) return "replayed";
    throw STALE();
  }
  const workflow = task.workflow as WorkflowSnapshot;
  if (workflow.revision !== release.expectedRevision || hold.candidateDigest !== release.candidateDigest || holdFindingsDigest(hold) !== release.findingsDigest) throw STALE();
  const at = iso(deps);
  if (prior === undefined) {
    const row: OverrideRow = {
      kind: "login_bypass", taskId: release.taskId, requestId: release.requestId, personId: release.person.personId, name: overrideNameOf(release.person.displayName), reason: release.reason, at,
      revision: workflow.revision, candidateDigest: hold.candidateDigest, files: hold.files,
    };
    const written = await deps.store.transact([
      { kind: "check", key: taskKey(release.taskId), condition: when.and(when.eq(["workflow", "revision"], workflow.revision), when.notExists("closedAt")) },
      overrideItem(row, deps.now?.() ?? new Date()),
      ...stageAudit(deps, {
        eventId: `override:login_bypass:${release.requestId}`, actor: { type: "person", id: release.person.personId }, action: "task.hold_released", subject: { type: "task", id: release.taskId },
        details: { reason: redactText(release.reason), name: row.name, revision: workflow.revision, candidateDigest: hold.candidateDigest, findings: hold.files.length, ...(hold.unchecked ? { unchecked: true } : { paths: hold.files.slice(0, 5).map((file) => file.path).join(", ") }) },
      }),
    ]);
    if (!written.applied) throw STALE();
  }
  await retryBlockedStep(deps, release.taskId, workflow.revision, undefined, release.person.personId);
  return prior === undefined ? "released" : "replayed";
}
