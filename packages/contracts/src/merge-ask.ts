// MERGE ASK (owner go 2026-12-13, FABLE-REVIEW-1213B-UIUX U2/U5): ONE table that says what a pull request that waits to be merged asks of a person, by how much of it is proven. Today, the task page, the work lists, Slack and Linear all
// read it from the view (`TaskView.mergeAsk`); none of them words a merge ask of its own. Work that is not fully proven is never called "Ready to merge", its Merge button is not the primary one, and no list, chat or ticket merges it in one
// press: they open the task, where the proof and the required accept tick are.
//
// Pure, browser-safe, fixed words and numbers (never model text). The proof record's own counts are read (`proofShownCounts`, `mergeProofStandingOf`); this file only chooses the words and the button.
import { z } from "zod";
import { STATUS_LINES, TASK_VIEW_HEADLINE_MAX } from "./task-words.js";
import { behavioursProvenWords, checkCounts, mergeDecidingCounts, mergeProofStandingOf, proofMergeCounts } from "./proof-words.js";
import { mergePendingAskOf, mergePendingWordsOf, type MergePendingKindName } from "./merge-proof-rules.js";
import { MERGE_NOT_READY_MESSAGES, noCiAsideKindOf, withNoCiAside } from "./merge-messages.js";
import type { ProofShownCounts, ProofSummary } from "./proof-record.js";
import type { MergeProofStanding } from "./merge-proof-rules.js";
import type { TaskViewAction } from "./task-view-action.js";

/**
 * How much of the pull request's requirements is proven: all of it, some of it, none of it, some could not be checked (or a check gave no result), or something failed. `checking`: a test review is still being asked, so the proof is not final and Merge is refused (owner 2026-12-13).
 * `host_blocked` (owner 2026-12-14, retest defect 6): the code host's OWN merge rules hold the pull request (a required approving review, required checks not passed, another branch rule, or a merge state the host has not said): Rovara says so, offers no Merge, and never works around the rule.
 */
export const MERGE_PROOF_STATES = ["proven", "partly", "none", "could_not_check", "failed", "checking", "host_blocked"] as const;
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
  // The host holds it: no one-press merge, the Merge is not offered as a move (`withMergeAsk` makes it unavailable with the reason), and the task page is where the reason and the pull request's link are.
  host_blocked: { ask: "GitHub is holding this", primary: false, oneTap: false, mergeLabel: "Merge", openLabel: "Open the task" },
};

/** What the code host's own rules hold (the tracking item's `hostHold` without `clear`). */
export const MERGE_HOST_HOLD_KINDS = ["needs_review", "checks_pending", "blocked", "unknown"] as const;
export type MergeHostHold = (typeof MERGE_HOST_HOLD_KINDS)[number];

/** The bold ask of a list row, per hold (never longer than the ask's limit). */
export const MERGE_HOST_ASKS: Readonly<Record<MergeHostHold, string>> = {
  needs_review: "Waiting on a GitHub review",
  checks_pending: "Waiting on GitHub's checks",
  blocked: MERGE_ASK_TABLE.host_blocked.ask,
  unknown: "Checking with GitHub",
};

/**
 * The reason a hold gives, in Rovara's words, for the card's headline (the headline holds 140 characters: `TASK_VIEW_HEADLINE_MAX`, a longer one is cut). A required review is the merge core's own words (`MERGE_NOT_READY_MESSAGES.hostNeedsReview`, which the
 * press's refusal says too); the others are the same meaning, shorter. Never a way around the host's rule: a person gets it approved, waits for the checks, or opens the pull request.
 */
export const MERGE_HOST_HEADLINES: Readonly<Record<MergeHostHold, string>> = {
  needs_review: MERGE_NOT_READY_MESSAGES.hostNeedsReview,
  checks_pending: "GitHub is waiting on the checks its branch rule requires. Rovara never works around GitHub's rules: wait for them to pass.",
  blocked: "GitHub is holding this pull request with a branch rule. Rovara never works around GitHub's rules: open it to see what it needs.",
  unknown: "Rovara could not read what GitHub requires to merge this yet, so it is not treating it as ready. Open the pull request to check.",
};

/** The longest reason a button can carry (`whyNot`). */
const MERGE_HOST_WHY_NOT_MAX = 200;
const PLAIN_HTTPS = /^https:\/\/[^\s<>|]{1,300}$/u;

/**
 * What a held Merge says (the headline) and why it cannot be pressed (the reason beside the button, with the pull request's address when the whole of it fits). The same words on the task page, a list, Slack and Linear;
 * a chat and a ticket also name the address on its own line.
 */
export function mergeHostWordsOf(hold: MergeHostHold, pullRequestUrl?: string): { headline: string; whyNot: string } {
  const headline = MERGE_HOST_HEADLINES[hold];
  const withLink = pullRequestUrl !== undefined && PLAIN_HTTPS.test(pullRequestUrl) ? `${headline} Open the pull request: ${pullRequestUrl}` : undefined;
  return { headline, whyNot: withLink !== undefined && [...withLink].length <= MERGE_HOST_WHY_NOT_MAX ? withLink : headline };
}

/** The ask of a failed pull request whose requirements did not fail but a check did. */
export const FAILED_CHECK_ASK = "A check failed";

/** Said where the task has no proof record at all (the same words as the merge's tick). */
const MERGE_NO_RECORD_WORDS = "Rovara has no proof record for this change";

/** The numbers a merge headline is made of. `undefined` counts mean the proof could not be read. */
export type MergeAskCounts = { total: number; proven: number; couldNotCheck: number; failed: number; /** Checks that failed or gave no result, beside the requirements. */ failedChecks: number; noResultChecks: number; /** Requirements whose test review is still being asked (absent: none). */ reviewPending?: number | undefined; /** BV9P: how many of them wait only on the picture check (absent: none). */ picturePending?: number | undefined; /** BV9W: how many wait only on the review of their browser checks (absent: none). */ measurePending?: number | undefined; /** BV9W: the stored standing's mark of what a pending review waits on, when it is not the tests alone (`rovaraProofOf`). */ pendingKinds?: readonly MergePendingKindName[] | undefined;
  /** Implementation-detail requirements not proven that do not decide the merge (owner 2026-12-14; absent: none). `total` and `proven` leave them out. */ detailsNotProven?: number | undefined };

const requirements = (count: number): string => `${String(count)} ${count === 1 ? "requirement" : "requirements"}`;

/**
 * "Ready to merge · 5 of 5 behaviours proven (1 implementation detail not proven)" (owner 2026-12-14): the ready headline of a pull request whose only unproven rows are implementation details. Fixed words and numbers; the rows themselves
 * still say "Not proven" with the note.
 */
export function readyWithDetailsHeadline(proven: number, total: number, details: number): string {
  return `Ready to merge · ${behavioursProvenWords({ proven, total, details })}`;
}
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
    case "checking": return `Checking: ${mergePendingWordsOf(counts)}`;
    case "proven": return (counts.detailsNotProven ?? 0) > 0 ? readyWithDetailsHeadline(counts.proven, counts.total, counts.detailsNotProven!) : STATUS_LINES.readyToMerge.next;
    case "failed": return `Not safe to merge yet: ${failedWords(counts)}. Ask Rovara to fix it, or merge and say why.`;
    case "could_not_check": return couldNotCheckHeadline(counts);
    case "none": return counts.total === 0 ? `Review needed: the plan names no requirement, so nothing is proven. ${READ_THE_PROOF}` : `Review needed: 0 of ${requirements(counts.total)} proven. ${READ_THE_PROOF}`;
    case "partly": return `Review needed: ${String(counts.proven)} of ${requirements(counts.total)} proven. ${READ_THE_PROOF}`;
    case "host_blocked": return MERGE_HOST_HEADLINES.blocked;
  }
}

/**
 * The requirement counts the card reads: the standing decides whether the implementation details are left out (`detailsNotProven`: only where they are all that is not proven, `mergeProofStandingOf`), so the card counts what the door
 * counts and says "Ready to merge" exactly where Merge asks no tick.
 */
const mergeCountsOf = (proof: ProofSummary, standing: MergeProofStanding): ProofShownCounts => ((standing.detailsNotProven ?? 0) > 0 ? mergeDecidingCounts(proof) : proofMergeCounts(proof));

/** The pending reviews a standing carries into the counts (BV9P: and how many of them wait only on the picture check). */
const pendingCountsOf = (standing: MergeProofStanding): Pick<MergeAskCounts, "reviewPending" | "picturePending" | "measurePending"> => ({
  ...(standing.reviewPending === undefined ? {} : { reviewPending: standing.reviewPending }), ...(standing.picturePending === undefined ? {} : { picturePending: standing.picturePending }),
  ...(standing.measurePending === undefined ? {} : { measurePending: standing.measurePending }),
});

/** The state of a proof record (`undefined`: the record could not be read, which is never "proven"). `noCi`: a repo with no CI, where a check that gave no verdict also keeps the work from fully proven. */
export function mergeProofStateOf(proof: ProofSummary | undefined, options: { noCi?: boolean | undefined } = {}): { state: MergeProofState; counts: MergeAskCounts | undefined } {
  if (proof === undefined) return { state: "could_not_check", counts: undefined };
  const standing = mergeProofStandingOf(proof, { noCi: options.noCi });
  const shown = mergeCountsOf(proof, standing);
  const checks = checkCounts(proof);
  const noResultChecks = checks.could_not_run + checks.failing_before;
  const counts: MergeAskCounts = { total: shown.total, proven: shown.proven, couldNotCheck: shown.couldNotCheck, failed: shown.failed, failedChecks: standing.failedChecks ?? 0, noResultChecks: Math.max(noResultChecks, standing.uncheckedChecks?.length ?? 0), ...pendingCountsOf(standing), ...(standing.detailsNotProven === undefined ? {} : { detailsNotProven: standing.detailsNotProven }) };
  // A test review still being asked comes first: the proof is not final (the merge core refuses the press for the same reason).
  if ((standing.reviewPending ?? 0) > 0) return { state: "checking", counts };
  if (standing.failed > 0) return { state: "failed", counts };
  if (shown.total === 0) return { state: "none", counts };
  if (shown.proven === shown.total) return { state: counts.noResultChecks > 0 ? "could_not_check" : "proven", counts };
  if (shown.proven === 0) return { state: shown.couldNotCheck > 0 ? "could_not_check" : "none", counts };
  return { state: "partly", counts };
}

/**
 * The bold ask of a list row for this state: the table's own, except while a review is pending, where it names what Rovara waits on with the headline's words ("Checking the screenshots…"). Counts that carry no kind (a standing stored before the kinds,
 * or no counts at all) keep the table's "Checking the tests…". Never changes the ask of another state.
 */
function askWordsOf(state: MergeProofState, counts: MergeAskCounts | undefined): string {
  return state === "checking" && counts !== undefined ? mergePendingAskOf(counts) : MERGE_ASK_TABLE[state].ask;
}

/** What the table says for a proof record: the state, the ask, the headline and the button. */
export function mergeAskOf(proof: ProofSummary | undefined, options: {
  noCi?: boolean | undefined;
  /** The task has no proof record at all (not a 1.1.0 task, or no candidate): it says so, rather than that the proof is unread. */
  noRecord?: boolean | undefined;
  /** What the code host's own merge rules hold (the tracking's `hostHold`, never `clear`). Absent: the host holds nothing, or was not read (a row written before). */
  hostHold?: MergeHostHold | undefined;
  /** The pull request's address, named in the host's reason. */
  pullRequestUrl?: string | undefined;
} = {}): MergeAsk & { headline: string; primary: boolean; mergeLabel: string; /** Set while the host holds it: why Merge is not offered (the reason without the address). */ whyNot?: string } {
  const { state: proofState, counts } = mergeProofStateOf(proof, options);
  // The host's rule comes before how much is proven (nothing merges while it holds), except while a test review is pending (that has its own words and no Merge) and where a requirement failed (the person's move is "Ask Rovara to fix").
  if (options.hostHold !== undefined && proofState !== "checking" && proofState !== "failed") {
    const row = MERGE_ASK_TABLE.host_blocked;
    const said = mergeHostWordsOf(options.hostHold, options.pullRequestUrl);
    return { state: "host_blocked", ask: MERGE_HOST_ASKS[options.hostHold], oneTap: false, openLabel: row.openLabel, headline: said.headline, primary: false, mergeLabel: row.mergeLabel, whyNot: said.whyNot };
  }
  const state = proofState;
  const row = MERGE_ASK_TABLE[state];
  // "A requirement failed" is said only when one did: a pull request whose requirements are fine but whose check failed says so ("A check failed"), never more than the proof shows.
  const ask = state === "failed" && counts !== undefined && counts.failed === 0 ? FAILED_CHECK_ASK : askWordsOf(state, counts);
  return { state, ask, oneTap: row.oneTap, openLabel: row.openLabel, headline: mergeHeadlineOf(state, counts, { noRecord: options.noRecord }), primary: row.primary, mergeLabel: row.mergeLabel };
}

/**
 * Batch A L1: the same answer as `mergeAskOf`, READ from a stored merge standing (the one the sweep computed and the "Rovara" Check shows) instead of worked out from a proof record. `ready` is the standing's own: a proven
 * standing that is not ready (a failed rerun of Rovara's own tests, a full suite not run, CI not readable) keeps its words but never offers the one-press Merge nor the primary look, so the card is Ready exactly where the Check is green.
 */
export function mergeAskOfStanding(
  standing: { state: MergeProofState; counts?: Omit<MergeAskCounts, "reviewPending"> | undefined; noRecord?: true | undefined },
  options: { ready: boolean; hostHold?: MergeHostHold | undefined; pullRequestUrl?: string | undefined },
): MergeAsk & { headline: string; primary: boolean; mergeLabel: string; whyNot?: string } {
  if (standing.state === "host_blocked" && options.hostHold !== undefined) {
    const row = MERGE_ASK_TABLE.host_blocked;
    const said = mergeHostWordsOf(options.hostHold, options.pullRequestUrl);
    return { state: "host_blocked", ask: MERGE_HOST_ASKS[options.hostHold], oneTap: false, openLabel: row.openLabel, headline: said.headline, primary: false, mergeLabel: row.mergeLabel, whyNot: said.whyNot };
  }
  const row = MERGE_ASK_TABLE[standing.state];
  const counts = standing.counts;
  const ask = standing.state === "failed" && counts !== undefined && counts.failed === 0 ? FAILED_CHECK_ASK : askWordsOf(standing.state, counts);
  const headline = mergeHeadlineOf(standing.state, counts, { noRecord: standing.noRecord });
  // Ready is the standing's alone: a proven state that is not ready is never one press and never primary.
  const ready = standing.state === "proven" && options.ready;
  return { state: standing.state, ask, oneTap: row.oneTap && ready, openLabel: row.openLabel, headline: standing.state === "proven" && !ready ? MERGE_PROVEN_NOT_READY_HEADLINE : headline, primary: row.primary && ready, mergeLabel: row.mergeLabel };
}
/** The card's words for a proven head the standing does not call ready (what holds it is on GitHub's "Rovara" Check and on the task page). */
export const MERGE_PROVEN_NOT_READY_HEADLINE = "Review needed: the requirements are proven, but something else holds this pull request. Open the task to see it.";

/** What a core carries that the table changes. */
type MergeAskCore = { status: string; headline: string; action?: TaskViewAction | undefined; wait?: { code: string } | undefined };

/**
 * A core that asks for the merge, with the table's words: the headline (only while the reader is the one who decides: someone else reads "in review" as before), the Merge button's kind and label, and `mergeAsk` for every surface that draws
 * a list or a chat. A core that does not ask for a merge is returned as it is.
 */
export function withMergeAsk<T extends MergeAskCore>(core: T, ask: ReturnType<typeof mergeAskOf> & { keepMerge?: true | undefined }): T & { mergeAsk?: MergeAsk } {
  if (core.wait?.code !== "READY_TO_MERGE" || core.action?.id !== "task.merge") return core;
  const { headline, primary, mergeLabel, whyNot, keepMerge, ...sent } = ask;
  // The table's headline replaces the core's, so what the core said of a pull request with no CI is said again beside it (owner 2026-12-27: "No CI ran on this pull request" is never lost at the merge).
  const aside = noCiAsideKindOf(core.headline);
  const shown = aside === undefined ? headline : withNoCiAside(headline, aside, TASK_VIEW_HEADLINE_MAX);
  // A "checking" ask without `keepMerge` draws no Merge: the card carries the headline and the other moves; the merge core refuses a press that comes by any other route while a test review is pending.
  // `keepMerge` (owner, Batch C): the card that says Rovara is still checking the pull request keeps its Merge as a quiet button, never the one-press Ready merge: a person who merges on purpose, knowing Rovara is still
  // checking, may. While a test review is pending (W9) the core refuses that press, so the ask carries `whyNot` and the button is drawn but says why (below), never a silent refusal.
  if (ask.state === "checking" && keepMerge !== true) {
    const checking: Partial<T> = { ...core };
    delete checking.action;
    return { ...checking, ...(core.status === "needs_you" ? { headline: shown } : {}), mergeAsk: sent } as T & { mergeAsk?: MergeAsk };
  }
  const base: TaskViewAction = { ...core.action, label: mergeLabel === "Merge" ? core.action.label : mergeLabel, kind: primary ? "primary" : "secondary" };
  // The host's rule holds the pull request, or (W9) a test review is still pending: Merge is drawn but cannot be pressed, and says why (a reader who could not press it anyway keeps their own reason).
  const action: TaskViewAction = whyNot !== undefined && core.action.allowed ? { ...base, allowed: false, whyNot } : base;
  return { ...core, ...(core.status === "needs_you" ? { headline: shown } : {}), action, mergeAsk: sent };
}

export const MergeAskSchema: z.ZodType<MergeAsk, unknown> = z.looseObject({
  // A state a newer Code adds reads as "could not check": never as proven.
  state: z.enum(MERGE_PROOF_STATES).catch("could_not_check"),
  ask: z.string().min(1).max(80),
  oneTap: z.boolean().catch(false),
  openLabel: z.string().min(1).max(40),
  // One press only for a pull request this build reads as fully proven: a state it does not know (read as "could not check") never merges from a list, a chat or a ticket, whatever `oneTap` the sender put beside it.
}).transform((ask) => (ask.state === "proven" || !ask.oneTap ? ask : { ...ask, oneTap: false }));
