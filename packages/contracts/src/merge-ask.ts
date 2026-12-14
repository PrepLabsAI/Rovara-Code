// MERGE ASK (owner go 2026-12-13, FABLE-REVIEW-1213B-UIUX U2/U5): ONE table that says what a pull request that waits to be merged asks of a person, by how much of it is proven. Today, the task page, the work lists, Slack and Linear all
// read it from the view (`TaskView.mergeAsk`); none of them words a merge ask of its own. Work that is not fully proven is never called "Ready to merge", its Merge button is not the primary one, and no list, chat or ticket merges it in one
// press: they open the task, where the proof and the required accept tick are.
//
// Pure, browser-safe, fixed words and numbers (never model text). The proof record's own counts are read (`proofShownCounts`, `mergeProofStandingOf`); this file only chooses the words and the button.
import { z } from "zod";
import { STATUS_LINES } from "./task-words.js";
import { checkCounts, mergeProofStandingOf, proofShownCounts } from "./proof-words.js";
import { MERGE_PROOF_WORDS } from "./merge-proof-rules.js";
import type { ProofSummary } from "./proof-record.js";
import type { TaskViewAction } from "./task-view-action.js";

/** How much of the pull request's requirements is proven: all of it, some of it, none of it, some could not be checked (or a check gave no result), or something failed. `checking`: a test review is still being asked, so the proof is not final and Merge is refused (owner 2026-12-13). */
export const MERGE_PROOF_STATES = ["proven", "partly", "none", "could_not_check", "failed", "checking"] as const;
export type MergeProofState = (typeof MERGE_PROOF_STATES)[number];

/** What the table decides for one pull request that waits to be merged. Sent on the task view and on every list row, so each surface draws it and none works it out. */
export type MergeAsk = {
  state: MergeProofState;
  /** The bold ask of a list row ("Merge the pull request", "Review before merging", "A requirement failed"). */
  ask: string;
  /** Whether a list, a chat button or a ticket may merge in one press: only a fully proven one. Everything else opens the task. */
  oneTap: boolean;
  /** The words of the button that opens the task from a list, a chat or a ticket. */
  openLabel: string;
};

export type MergeAskRow = {
  ask: string;
  /** The Merge button on the task page is the primary (blue) one only when the work is fully proven. */
  primary: boolean;
  oneTap: boolean;
  /** The label of the Merge button on the task page ("Merge", and "Merge anyway" where a requirement failed). */
  mergeLabel: string;
  openLabel: string;
};

/** THE table. One row per proof state; the headline sentence is built from the counts by `mergeHeadlineOf`. */
export const MERGE_ASK_TABLE: Readonly<Record<MergeProofState, MergeAskRow>> = {
  proven: { ask: "Merge the pull request", primary: true, oneTap: true, mergeLabel: "Merge", openLabel: "Merge" },
  partly: { ask: "Review before merging", primary: false, oneTap: false, mergeLabel: "Merge", openLabel: "Review and merge" },
  none: { ask: "Review before merging", primary: false, oneTap: false, mergeLabel: "Merge", openLabel: "Review and merge" },
  could_not_check: { ask: "Review before merging", primary: false, oneTap: false, mergeLabel: "Merge", openLabel: "Review and merge" },
  failed: { ask: "A requirement failed", primary: false, oneTap: false, mergeLabel: "Merge anyway", openLabel: "Review" },
  // No Merge while a test review is pending (the merge core refuses it too, on every route): the row says it is checking and opens the task.
  checking: { ask: "Checking the tests…", primary: false, oneTap: false, mergeLabel: "Merge", openLabel: "Open the task" },
};

/** The ask of a failed pull request whose requirements did not fail but a check did. */
export const FAILED_CHECK_ASK = "A check failed";

/** Said where the task has no proof record at all (the same words as the merge's tick). */
const MERGE_NO_RECORD_WORDS = "Rovara has no proof record for this change";

/** The numbers a merge headline is made of. `undefined` counts mean the proof could not be read. */
export type MergeAskCounts = { total: number; proven: number; couldNotCheck: number; failed: number; /** Checks that failed or gave no result, beside the requirements. */ failedChecks: number; noResultChecks: number; /** Requirements whose test review is still being asked (absent: none). */ reviewPending?: number | undefined };

const requirements = (count: number): string => `${String(count)} ${count === 1 ? "requirement" : "requirements"}`;
const READ_THE_PROOF = "Read the proof, then merge, ask for changes, or close.";

const noun = (count: number, one: string, many: string): string => (count === 1 ? one : many);
/** "1 requirement failed and 2 checks failed", from the counts. */
function failedWords(counts: MergeAskCounts): string {
  return [counts.failed > 0 ? `${requirements(counts.failed)} failed` : undefined, counts.failedChecks > 0 ? `${String(counts.failedChecks)} ${noun(counts.failedChecks, "check", "checks")} failed` : undefined].filter((part): part is string => part !== undefined).join(" and ");
}
/** Some could not be checked, or every requirement is proven but a check gave no result. */
function couldNotCheckHeadline(counts: MergeAskCounts): string {
  return counts.couldNotCheck > 0
    ? `Review needed: Rovara couldn't check ${String(counts.couldNotCheck)} of ${requirements(counts.total)}. ${READ_THE_PROOF}`
    : `Review needed: all ${requirements(counts.total)} proven, but ${String(counts.noResultChecks)} ${noun(counts.noResultChecks, "check", "checks")} gave no result. ${READ_THE_PROOF}`;
}

/** The one sentence a pull request that waits to be merged says, by state. Never "Ready to merge" unless every requirement is proven and no check failed. */
export function mergeHeadlineOf(state: MergeProofState, counts: MergeAskCounts | undefined, options: { noRecord?: boolean | undefined } = {}): string {
  if (counts === undefined) return options.noRecord === true ? `Review needed: ${MERGE_NO_RECORD_WORDS}. Open the task to see it.` : "Review needed: Rovara has not finished reading the proof. Open the task to see it.";
  switch (state) {
    case "checking": return `Checking: ${MERGE_PROOF_WORDS.reviewPending}`;
    case "proven": return STATUS_LINES.readyToMerge.next;
    case "failed": return `Not safe to merge yet: ${failedWords(counts)}. Ask Rovara to fix it, or merge and say why.`;
    case "could_not_check": return couldNotCheckHeadline(counts);
    case "none": return counts.total === 0 ? `Review needed: the plan names no requirement, so nothing is proven. ${READ_THE_PROOF}` : `Review needed: 0 of ${requirements(counts.total)} proven. ${READ_THE_PROOF}`;
    case "partly": return `Review needed: ${String(counts.proven)} of ${requirements(counts.total)} proven. ${READ_THE_PROOF}`;
  }
}

/** The state of a proof record (`undefined`: the record could not be read, which is never "proven"). `noCi`: a repo with no CI, where a check that gave no verdict also keeps the work from fully proven. */
export function mergeProofStateOf(proof: ProofSummary | undefined, options: { noCi?: boolean | undefined } = {}): { state: MergeProofState; counts: MergeAskCounts | undefined } {
  if (proof === undefined) return { state: "could_not_check", counts: undefined };
  const shown = proofShownCounts(proof);
  const standing = mergeProofStandingOf(proof, { noCi: options.noCi });
  const checks = checkCounts(proof);
  const noResultChecks = checks.could_not_run + checks.failing_before;
  const counts: MergeAskCounts = { total: shown.total, proven: shown.proven, couldNotCheck: shown.couldNotCheck, failed: shown.failed, failedChecks: standing.failedChecks ?? 0, noResultChecks: Math.max(noResultChecks, standing.uncheckedChecks?.length ?? 0), ...(standing.reviewPending === undefined ? {} : { reviewPending: standing.reviewPending }) };
  // A test review still being asked comes first: the proof is not final (the merge core refuses the press for the same reason).
  if ((standing.reviewPending ?? 0) > 0) return { state: "checking", counts };
  if (standing.failed > 0) return { state: "failed", counts };
  if (shown.total === 0) return { state: "none", counts };
  if (shown.proven === shown.total) return { state: counts.noResultChecks > 0 ? "could_not_check" : "proven", counts };
  if (shown.proven === 0) return { state: shown.couldNotCheck > 0 ? "could_not_check" : "none", counts };
  return { state: "partly", counts };
}

/** What the table says for a proof record: the state, the ask, the headline and the button. */
export function mergeAskOf(proof: ProofSummary | undefined, options: { noCi?: boolean | undefined; /** The task has no proof record at all (not a 1.1.0 task, or no candidate): it says so, rather than that the proof is unread. */ noRecord?: boolean | undefined } = {}): MergeAsk & { headline: string; primary: boolean; mergeLabel: string } {
  const { state, counts } = mergeProofStateOf(proof, options);
  const row = MERGE_ASK_TABLE[state];
  // "A requirement failed" is said only when one did: a pull request whose requirements are fine but whose check failed says so ("A check failed"), never more than the proof shows.
  const ask = state === "failed" && counts !== undefined && counts.failed === 0 ? FAILED_CHECK_ASK : row.ask;
  return { state, ask, oneTap: row.oneTap, openLabel: row.openLabel, headline: mergeHeadlineOf(state, counts, { noRecord: options.noRecord }), primary: row.primary, mergeLabel: row.mergeLabel };
}

/** What a core carries that the table changes. */
type MergeAskCore = { status: string; headline: string; action?: TaskViewAction | undefined; wait?: { code: string } | undefined };

/**
 * A core that asks for the merge, with the table's words: the headline (only while the reader is the one who decides: someone else reads "in review" as before), the Merge button's kind and label, and `mergeAsk` for every surface that draws
 * a list or a chat. A core that does not ask for a merge is returned as it is.
 */
export function withMergeAsk<T extends MergeAskCore>(core: T, ask: ReturnType<typeof mergeAskOf>): T & { mergeAsk?: MergeAsk } {
  if (core.wait?.code !== "READY_TO_MERGE" || core.action?.id !== "task.merge") return core;
  const { headline, primary, mergeLabel, ...sent } = ask;
  // While a test review is pending there is no Merge at all (the table says "checking"): the card carries the headline and the other moves; the merge core refuses a press that comes by any other route.
  if (ask.state === "checking") {
    const checking: Partial<T> = { ...core };
    delete checking.action;
    return { ...checking, ...(core.status === "needs_you" ? { headline } : {}), mergeAsk: sent } as T & { mergeAsk?: MergeAsk };
  }
  const action: TaskViewAction = { ...core.action, label: mergeLabel === "Merge" ? core.action.label : mergeLabel, kind: primary ? "primary" : "secondary" };
  return { ...core, ...(core.status === "needs_you" ? { headline } : {}), action, mergeAsk: sent };
}

export const MergeAskSchema: z.ZodType<MergeAsk, unknown> = z.looseObject({
  // A state a newer Code adds reads as "could not check": never as proven.
  state: z.enum(MERGE_PROOF_STATES).catch("could_not_check"),
  ask: z.string().min(1).max(80),
  oneTap: z.boolean().catch(false),
  openLabel: z.string().min(1).max(40),
  // One press only for a pull request this build reads as fully proven: a state it does not know (read as "could not check") never merges from a list, a chat or a ticket, whatever `oneTap` the sender put beside it.
}).transform((ask) => (ask.state === "proven" || !ask.oneTap ? ask : { ...ask, oneTap: false }));
