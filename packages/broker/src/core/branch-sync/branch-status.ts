// PR-SYNC-2: the ONE line a pull request's card says about keeping it up to date with its base, and whether "Update now" is offered beside it. A pure function of what tracking holds (the item and the workflow) and
// the note (branch-note.ts): nothing here reads GitHub. The words are the owner's (PR-SYNC-DESIGN-FABLE-REVIEW.md, "Words on the PR card"); the lines said on the task when an update is held (`HOLD_LINES`) are the same words,
// so the card and the timeline never disagree. Fixed words only: the base's name and the conflicting files' names (repository text, cleaned) are the only things put in.
import {
  BRANCH_CONFLICT_STOP_PREFIX, BRANCH_SYNC_IDLE_DAYS, BRANCH_SYNC_PENDING_WAIT_MINUTES, BRANCH_SYNC_QUIET_MINUTES, BRANCH_WORKFLOW_FILES_MESSAGE, BRANCH_SYNC_UNSURE_MESSAGE, baseBranchFailingMessage,
  isBranchConflictAskReason, isBranchConflictStopReason, isBranchSyncGiveUpReason, redactText, type MergeTrackingItem, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { BranchNote } from "./branch-note.js";
import type { SyncHold } from "./sync-rules.js";

/** The base's name as a line puts it: one printable line, cut. */
export const baseWords = (base: string): string => redactText(base).replace(/[\p{Cc}\p{Cf}<>]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80) || "the base branch";

/** The sentence a conflict fix adds when a person's approval stands: a fix changes the diff, so GitHub may drop the approval (a clean merge of the base does not change it). */
export const NEEDS_NEW_APPROVAL_WORDS = "Updating will need a new approval.";
/** PR-SYNC-2 (controller decision): a clean merge of the base adds a commit, and a base that dismisses an approval when commits are pushed (or whose setting is not known) may drop it. Said only while an approval stands. */
export const MAY_NEED_NEW_APPROVAL_WORDS = "Updating may need a new approval.";

/** What is said on the task when a hold begins: the kind of line (a wait, or a stop that needs someone) and its words. A queue is not a wait: nothing is said. */
export const HOLD_LINES: Readonly<Record<SyncHold, { kind: "fixing" | "stuck"; words: (base: string, asked: boolean) => string } | undefined>> = {
  merge_queue: undefined,
  idle: { kind: "stuck", words: () => `Paused: no activity for ${String(BRANCH_SYNC_IDLE_DAYS)} days.` },
  base_failing: { kind: "stuck", words: (base, asked) => `${baseBranchFailingMessage(base)}${asked ? " Rovara won't update this branch onto a base that fails its required checks." : " Waiting for it to pass."}` },
  base_action_required: { kind: "stuck", words: (base) => `A check on ${base} waits for someone to approve it, so Rovara is not updating this branch yet.` },
  base_pending: { kind: "fixing", words: (base) => `${base} is still running its checks. Rovara waits up to ${String(BRANCH_SYNC_PENDING_WAIT_MINUTES)} minutes for them, then updates the branch anyway.` },
  base_busy: { kind: "fixing", words: (base) => `${base} changed a moment ago. Rovara fixes the conflict once it has been quiet for ${String(BRANCH_SYNC_QUIET_MINUTES)} minutes.` },
  repository_busy: { kind: "fixing", words: () => "Other branches in this repository are being updated. This one is next." },
};

export type BranchStatusKind =
  | "up_to_date" | "behind" | "updating" | "conflict_fixing" | "conflict_go_ahead" | "conflict_needs_you" | "gave_up" | "needs_you" | "merge_queue"
  | Exclude<SyncHold, "merge_queue">;

export interface BranchStatus {
  kind: BranchStatusKind;
  /** The one line, in the owner's words. */
  text: string;
  /** Whether "Update now" is offered beside it (a person's press that makes Rovara update at once). */
  updateNow: boolean;
}

export type BranchStatusItem = Pick<MergeTrackingItem, "repositoryId" | "number" | "state" | "branch" | "baseBranch" | "headSha" | "review" | "headByRovara">;
export type BranchStatusWorkflow = Pick<WorkflowSnapshot, "stage" | "state" | "blockReason" | "branchSync" | "fixSource" | "e2e" | "syncFailures">;

const commits = (count: number): string => `${String(count)} ${count === 1 ? "commit" : "commits"}`;

/** "a.ts, b.ts" or "a.ts, b.ts and 3 more", for the files a conflict named. */
function namesOf(note: BranchNote | undefined): string | undefined {
  const files = note?.files;
  if (files === undefined || files.length === 0) return undefined;
  const more = Math.max(0, (note?.fileCount ?? files.length) - files.length);
  return more === 0 ? files.join(", ") : `${files.join(", ")} and ${String(more)} more`;
}

/** A conflict Rovara asks about first: the project chose to update branches by hand ("Keep pull requests up to date: never") or the agent is set to suggest. */
const conflictGoAheadWords = (base: string, note: BranchNote | undefined): string =>
  note?.keepUpToDate === "never" ? `Conflicts with ${base}. You update branches on GitHub, so Rovara waits for your go-ahead to fix it.` : `Conflicts with ${base}. Rovara waits for your go-ahead to fix it.`;

/** The stop at the conflict rounds: how many files, which ones, and that it is a person's. */
function conflictNeedsYou(base: string, note: BranchNote | undefined): string {
  const names = namesOf(note);
  if (names === undefined) return `Conflicts with ${base}. Needs you: resolve it on GitHub.`;
  const count = note?.fileCount ?? note?.files?.length ?? 0;
  return `Conflicts with ${base} in ${String(count)} ${count === 1 ? "file" : "files"}. Needs you: ${names}.`;
}

type Ctx = { item: BranchStatusItem; workflow: BranchStatusWorkflow | undefined; note: BranchNote | undefined; base: string; approval: string; conflicted: boolean; /** No other open pull request of the task is behind or conflicted: a task-wide stop that does not name its pull request is then this one's. */ alone: boolean; /** The task is blocked at the merge wait, so no update can start until that is dealt with. */ blocked: boolean; /** The sentence for an update that is a clean merge: only while an approval stands, and unless the base is known not to dismiss it. */ mayApproval: string };

/**
 * A stop that waits for a person (the task is blocked at the merge wait with one of the branch-sync reasons). The block belongs to the TASK and does not name its pull request, so each line is given only to the pull request it is
 * about: a conflict ask or stop to a conflicted one, the give-up to the one whose head the failures name, and the others (a workflow-files refusal, an unsure merge) to a conflicted one, to that head, or to the only one that needs
 * an update. Any other pull request gets its own line. The press of "Update now" is scoped by the same kinds (hosted-merge-routes.ts).
 */
function stoppedStatus(ctx: Ctx, reason: string): BranchStatus | undefined {
  const { base, approval } = ctx;
  if (isBranchConflictAskReason(reason)) return ctx.conflicted ? { kind: "conflict_go_ahead", text: `${conflictGoAheadWords(base, ctx.note)}${approval}`, updateNow: true } : undefined;
  if (reason.startsWith(BRANCH_CONFLICT_STOP_PREFIX)) return ctx.conflicted ? { kind: "conflict_needs_you", text: conflictNeedsYou(base, ctx.note), updateNow: false } : undefined;
  return otherStopStatus(ctx, reason);
}

/** The stops that are not about a conflict. */
function otherStopStatus(ctx: Ctx, reason: string): BranchStatus | undefined {
  const { base } = ctx;
  const failedHere = ctx.workflow?.syncFailures?.headSha === ctx.item.headSha;
  const mine = ctx.conflicted || failedHere || ctx.alone;
  if (reason === BRANCH_WORKFLOW_FILES_MESSAGE) return mine ? { kind: "needs_you", text: `${base} changed CI workflow files, which Rovara can't push. Needs you: update the branch on GitHub.`, updateNow: false } : undefined;
  if (isBranchSyncGiveUpReason(reason)) return failedHere || ctx.alone ? { kind: "gave_up", text: `Rovara couldn't bring the branch up to date with ${base}. Needs you: update it on GitHub, or try again.`, updateNow: true } : undefined;
  if (reason === BRANCH_SYNC_UNSURE_MESSAGE) return mine ? { kind: "needs_you", text: `Rovara couldn't tell whether ${base} went into the branch. Needs you: check the pull request on GitHub.`, updateNow: false } : undefined;
  return undefined;
}

/** An update under way for this pull request: a merge of the base (clean or conflicted) is queued or running, or a conflict round is fixing it. */
function runningStatus(ctx: Ctx): BranchStatus | undefined {
  const { item, workflow, base, approval } = ctx;
  const marker = workflow?.branchSync;
  const mine = marker !== undefined && marker.repositoryId === item.repositoryId && marker.number === item.number;
  if (ctx.conflicted && (workflow?.fixSource === "conflict" || (mine && marker.reason === "conflict"))) return { kind: "conflict_fixing", text: `Conflicts with ${base}. Fixing now.${approval}`, updateNow: false };
  return mine ? { kind: "updating", text: `Updating the branch with ${base} now.${ctx.conflicted ? "" : ctx.mayApproval}`, updateNow: false } : undefined;
}

/** An update that is due but held, said in the same words the task line used. */
function heldStatus(ctx: Ctx, hold: NonNullable<BranchNote["hold"]>): BranchStatus | undefined {
  const { note, base } = ctx;
  if (hold === "merge_queue") return { kind: "merge_queue", text: `${behindWords(note, base)} The merge queue tests it with ${base}, so it needs no update.`, updateNow: false };
  const words = HOLD_LINES[hold]?.words(base, false);
  // Update now cannot help against a base whose required checks fail (the press is held by them too).
  return words === undefined ? undefined : { kind: hold, text: `${words}${ctx.conflicted ? ctx.approval : ctx.mayApproval}`, updateNow: hold !== "base_failing" && !ctx.blocked };
}

/** "4 commits behind main." (or "Behind main." when the count is not known). */
const behindWords = (note: BranchNote | undefined, base: string): string => (note?.behindBy === undefined || note.behindBy === 0 ? `Behind ${base}.` : `${commits(note.behindBy)} behind ${base}.`);

/** Cases where Rovara leaves the branch to a person: someone else's push always wins, and a task whose changes need browser or API checks is never brought up to date while it is only behind (its merged code would have to pass them again). */
function leftToPerson(ctx: Ctx): BranchStatus | undefined {
  const { item, workflow, base, note, conflicted } = ctx;
  if (!item.headByRovara) return { kind: "needs_you", text: `Someone else pushed to this branch, so Rovara leaves it alone. Needs you: ${conflicted ? `resolve the conflict with ${base}` : `update it with ${base}`} on GitHub.`, updateNow: false };
  if (!conflicted && workflow?.e2e?.required === true) return { kind: "needs_you", text: `${behindWords(note, base)} Needs you: this task's changes need browser or API checks, so update the branch on GitHub.`, updateNow: false };
  return undefined;
}

/** What a person's block or a wait says, in order: a stop that needs a person, an update under way, an update held. */
function waitingStatus(ctx: Ctx): BranchStatus | undefined {
  const { workflow, note } = ctx;
  // A conflict stop is also the block of a conflict fix that failed the project's checks twice (it stays at the check step).
  const reason = workflow?.state === "BLOCKED" && (workflow.stage === "WAIT_FOR_MERGE" || isBranchConflictStopReason(workflow.blockReason)) ? workflow.blockReason : undefined;
  return (reason === undefined ? undefined : stoppedStatus(ctx, reason)) ?? runningStatus(ctx) ?? (note?.hold === undefined ? undefined : heldStatus(ctx, note.hold));
}

/** The status of one open pull request, or undefined where there is nothing to say (not open, or the branch not read yet). `note` is the one for this pull request and head, or undefined. */
export function branchStatusOf(input: { item: BranchStatusItem; workflow: BranchStatusWorkflow | undefined; note: BranchNote | undefined; /** No other open pull request of the task needs an update (default: true). */ alone?: boolean | undefined }): BranchStatus | undefined {
  const { item, workflow } = input;
  if (item.state !== "open") return undefined;
  const base = baseWords(item.baseBranch);
  const note = input.note?.head === item.headSha && input.note.repositoryId === item.repositoryId && input.note.number === item.number ? input.note : undefined;
  if (item.branch === "up_to_date") return { kind: "up_to_date", text: `Up to date with ${base}`, updateNow: false };
  const conflicted = item.branch === "conflicted";
  if (!conflicted && item.branch !== "behind") return undefined;
  const approved = item.review === "approved";
  const ctx: Ctx = { item, workflow, note, base, conflicted, alone: input.alone !== false, blocked: workflow?.stage === "WAIT_FOR_MERGE" && workflow.state === "BLOCKED", approval: approved ? ` ${NEEDS_NEW_APPROVAL_WORDS}` : "", mayApproval: approved && note?.dismissesStale !== false ? ` ${MAY_NEED_NEW_APPROVAL_WORDS}` : "" };
  const left = leftToPerson(ctx);
  if (left !== undefined) return left;
  const waiting = waitingStatus(ctx);
  if (waiting !== undefined) return waiting;
  if (conflicted && note?.keepUpToDate === "never") return { kind: "conflict_go_ahead", text: conflictGoAheadWords(base, note), updateNow: false };
  if (conflicted) return { kind: "conflict_fixing", text: `Conflicts with ${base}. Fixing now.${ctx.approval}`, updateNow: false };
  return behindStatus(ctx);
}

/** A branch that is only behind. Whether the base needs it up to date is part of what the line says and of the button: where it is not known (no note for this head yet) the line says only how far behind it is, and offers nothing. */
function behindStatus(ctx: Ctx): BranchStatus {
  const required = ctx.note?.required;
  // "Never": the project updates branches by hand; the button (and the Merge press) still asks Rovara to.
  const merge = ctx.note?.keepUpToDate === "never" ? ` You update branches on GitHub; Rovara won't update it on its own.${ctx.mayApproval}` : ` Rovara updates it when you merge.${ctx.mayApproval}`;
  const says = required === true ? merge : required === false ? " It can merge as it is." : "";
  return { kind: "behind", text: `${behindWords(ctx.note, ctx.base)}${says}`, updateNow: required === true && !ctx.blocked };
}
