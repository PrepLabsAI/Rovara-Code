// S1: closing a task, as a registry effect. Irreversible, so it always carries a confirm (danger style) that says what closes, the unpublished work the close preview found in each repository, that an open pull request (when there is one) stays on
// GitHub and that the evidence is kept; the preview's own digest is bound into the confirm digest, so a close made on a preview that changed (more work was written meanwhile) is refused `stale` before anything is written.
// Discarding unpublished work is a choice, off unless the person makes it. The move is the engine's own (`closeTask`), guarded by the preview digest where the host can inspect a workspace.
import { agentXError, type ActionBinding, type ActionValues, type ConfirmLines, type TaskActionRisk } from "@agentx/contracts";
import { closeTask } from "../../task-flow/close.js";
import { previewTaskClose } from "../../task-flow/close-inspection.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionEnv, ActionCaller, Description, PressContext, Performed } from "../types.js";
import { inert, textOf } from "./values.js";
import { taskIsOpen } from "./moves.js";

export const closeWhen = (task: TaskRecord): ActionBinding | undefined => (taskIsOpen(task) ? { revision: task.workflow?.revision ?? 0 } : undefined);
export const closeRisk = (): TaskActionRisk => "irreversible";

/** A pull request of this task that is not known to be closed or merged. */
const hasOpenPullRequest = (task: TaskRecord): boolean => (task.workflow?.pullRequests ?? []).some((pullRequest) => pullRequest.state === "OPEN" || pullRequest.state === "UNKNOWN");

const REASON_WORDS: Record<string, string> = { worktree_changes: "changes not committed", untracked_files: "new files not committed", unpushed_head: "commits not pushed", unpushed_branch: "a branch not pushed", not_published: "the built code is not on a pull request" };

/**
 * Beta 12-13: the unpublished work the task's own record shows, for an install that keeps no live inspection of a workspace (the hosted one: the preview is `inspection_required`, so no discard choice ever appeared and a close threw
 * built code away without a word). A repository whose built code (the workflow's candidate) is held by no pull request that is still open or merged was never published; closing destroys it with the machine. Empty before any code was built.
 */
export function unpublishedByRecord(task: Pick<TaskRecord, "workflow">): Array<{ repository: string; reasons: string[] }> {
  const candidate = task.workflow?.candidate;
  if (candidate === undefined) return [];
  const held = new Set((task.workflow?.pullRequests ?? []).filter((pullRequest) => pullRequest.state !== "CLOSED" && pullRequest.candidateDigest === candidate.digest).map((pullRequest) => pullRequest.repositoryId));
  return candidate.repositories.filter((repository) => !held.has(repository.repositoryId)).map((repository) => ({ repository: repository.repositoryId, reasons: ["not_published"] }));
}

async function previewOf(env: ActionEnv, caller: ActionCaller, task: TaskRecord, discard: boolean) {
  const answer = await previewTaskClose(env.deps, caller, task.taskId, discard ? "discard" : "close").catch(() => undefined);
  return answer?.preview ?? undefined;
}

export async function describeClose(env: ActionEnv, caller: ActionCaller, task: TaskRecord, _binding: ActionBinding, values: ActionValues): Promise<Description> {
  const discard = textOf(values, "discard") === "discard";
  // The plain preview says whether there is unpublished work at all; the discard choice is shown only then.
  const plain = await previewOf(env, caller, task, false);
  const shown = discard ? (await previewOf(env, caller, task, true)) ?? plain : plain;
  // A live inspection (when the install has one) is the truth; without one the record says what was never published.
  const unpublished = plain === undefined ? unpublishedByRecord(task) : plain.unpublished;
  const spec = { fields: unpublished.length === 0 ? [] : [{
    kind: "choice" as const, id: "discard", label: "Unpublished work in this task's workspace", required: true,
    options: [{ value: "discard", label: "Discard it and close" }],
  }] };
  const lines = [
    "Closing stops this task and releases its workspace. This cannot be undone.",
    ...unpublished.map((repository) => `Not published in ${inert(repository.repository, 80)}: ${repository.reasons.map((reason) => REASON_WORDS[reason] ?? reason).join(", ")}.`),
    ...(unpublished.length > 0 ? [discard ? "The unpublished work will be discarded." : "Choose to discard the unpublished work to close."] : []),
    // Said only when the task has a pull request that is still open: a task with none (stopped while starting, answered, rejected) has nothing that stays on GitHub.
    ...(hasOpenPullRequest(task) ? ["The open pull request stays on GitHub."] : []),
    "The evidence of this task is kept.",
  ];
  const confirm: ConfirmLines = { title: "Close this task", lines, button: "Close task", danger: true };
  return { spec, confirm, bound: { preview: shown?.digest ?? null, discard, ...(plain === undefined && unpublished.length > 0 ? { record: unpublished.map((repository) => repository.repository) } : {}) } };
}

export async function performClose(ctx: PressContext): Promise<Performed> {
  const discard = textOf(ctx.values, "discard") === "discard";
  const preview = await previewOf(ctx.env, ctx.caller, ctx.task, discard);
  // No live inspection and built code that was never published: the person chose to discard it, or the task stays open (a confirm that asked for the choice is the only way a yes reaches here).
  if (preview === undefined && !discard && unpublishedByRecord(ctx.task).length > 0) throw agentXError("TASK_ACTION_NEEDS_INPUT", "choose to discard the unpublished work to close", { reason: "needs_input", writes: "none" });
  const guarded = preview === undefined ? {} : { expectedPreviewDigest: preview.digest, ...(discard ? { discard_unpublished: true } : {}) };
  const view = await closeTask(ctx.deps, ctx.caller, ctx.task.taskId, { requestId: ctx.requestId, ...guarded });
  return { status: view.closing || view.closedAt === undefined ? "started" : "done" };
}
