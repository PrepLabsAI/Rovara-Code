// ONE-PLAN 1210 (owner decisions 2026-12-11 02:45): what pressing Merge asks of a person whose proof is not clean. The merge core (`pressMergeAsPerson`) applies these on EVERY path to a merge (the web button, the action door, Slack):
//   - a requirement that reads "Couldn't check": Merge needs `accept_unchecked`, the count the person saw ("I accept that 2 couldn't be checked"), recorded with their name. In a repo with no CI the same tick also covers each of Rovara's own checks
//     that couldn't run or was already failing and that no requirement lists (`uncheckedChecks`, one line each: Rovara's checks are the only testing there);
//   - a requirement that reads "Not proven" (owner 2026-12-13): the SAME tick, the same count line. One tick, one value (the sum of what couldn't be checked, what is not proven and the checks that gave no verdict);
//   - a requirement that reads "Failed": Merge needs `failed_reason`, a reason of at least `MERGE_FAILED_REASON_MIN` characters ("why it is OK"), recorded with their name; "Ask Rovara to fix" is offered beside it;
//   - a count that is not the count now (the proof changed since the person looked) is refused, as a changed head is;
//   - (owner 2026-12-13, the merge gate) the SAME tick is also required where the merge ask table says "Review needed" but nothing above asks it: the plan names no requirement, every requirement is proven but a check gave no result, and a task with no proof
//     record at all. Without it a direct API call, a typed Linear "merge confirm" or a stale Slack button would merge on the confirm alone;
//   - a merge is refused outright (not an input: wait and try again) while a test review is still being asked, on every route.
// The inputs are ONE list (`mergeProofInputsOf`) that the confirm the door describes, the task view's `mergeApproval.fields` and the core's own check all read, so none can ask for more or less than another. Pure and browser-safe.
import type { PlanCardApprovalField } from "./plan-one-screen.js";

/** The audit action written, in the merge's own claim transaction, when a press accepted requirements that couldn't be checked or merged with a failed one (with the count and the typed reason). */
export const MERGE_PROOF_ACCEPTED_AUDIT = "task.merge_proof_accepted";
/** The fewest characters of a reason for merging with a failed requirement. */
export const MERGE_FAILED_REASON_MIN = 10;
/** The most characters of that reason the audit keeps. */
export const MERGE_FAILED_REASON_MAX = 500;

/** The proof's standing at the moment of the press: how many requirements read "Couldn't check" and how many read "Failed". */
export type MergeProofStanding = {
  couldNotCheck: number;
  /** Requirements that read "Not proven" (absent: none). They need the same tick as `couldNotCheck`. */
  notProvenCount?: number | undefined;
  /** Requirements that read "Failed" PLUS the checks that failed (`mergeProofStandingOf`): a failed check needs a reason too, as the proof's own words ("Not safe to merge yet") say. */
  failed: number;
  /** How many of `failed` are checks (absent: none), so the confirm can say which they are. */
  failedChecks?: number | undefined;
  /** No-CI repo only: one line for each check that couldn't run or was already failing and that covers no requirement. They are accepted by the same tick as `couldNotCheck`, which counts them (`uncheckedCount`). */
  uncheckedChecks?: string[] | undefined;
  /** Requirements whose independent test review is still being asked ("Rovara's test is being reviewed"; absent: none). The merge is refused while any is, on every route (`MERGE_PROOF_WORDS.reviewPending`); the proof is not final until the review lands. */
  reviewPending?: number | undefined;
  /** BV9P: how many of `reviewPending` wait only on the picture check (absent: none). Merge is refused for them as for any pending review; when every pending requirement is one, the words say screenshots, not tests. */
  picturePending?: number | undefined;
  /** BV9W: how many of `reviewPending` wait only on the independent review of their browser (measure) checks (absent: none). Refused the same way; the words name the browser checks. */
  measurePending?: number | undefined;
  /** The plan names no requirement, so nothing is proven (absent: it names some). The same tick accepts it. */
  noRequirements?: true | undefined;
  /** Every requirement is proven but this many checks gave no result (absent: none; a repo with no CI lists its own as `uncheckedChecks`, which this does not count again). The same tick accepts them. */
  noResultChecks?: number | undefined;
  /** The task has no proof record (not a 1.1.0 task, or no candidate yet). The same tick accepts it: nothing is known of the change's proof. */
  noProofRecord?: true | undefined;
  /**
   * Implementation-detail requirements that are not proven and that do not decide the merge (owner 2026-12-14, `mergeDecidingCounts`): said beside "Ready to merge", never ticked. NOT part of `uncheckedCount`: the tick neither asks for
   * them nor counts them. Absent: none.
   */
  detailsNotProven?: number | undefined;
  /** The requirement ids of those details, in the record's order (at most `MERGE_DETAIL_IDS_MAX`): the merge audit names them. Present only beside `detailsNotProven`. */
  detailIds?: string[] | undefined;
  /**
   * OP-REPOS 1225: the ids of the requirements the tick accepts (those that couldn't be checked, those not proven), sorted. The counts alone cannot tell which requirement is the unproven one: a swap of WHICH one, at the same counts,
   * would pass. The ids are in the standing the confirm binds (its digest), and a short hash of them is in `tickBasisOf`. Absent: none, or a standing made without the record's rows (counts only, as before).
   */
  uncheckedIds?: string[] | undefined;
};

/** How many implementation-detail ids the standing (and so the merge audit) names. */
export const MERGE_DETAIL_IDS_MAX = 20;

/** "merged with 2 implementation details not proven: 1.3, 2.1" (owner 2026-12-14): the merge audit's fixed words for a merge whose only unproven rows were implementation details. Ids are the plan's own, cut to 64 characters each. */
export function mergedWithDetailsWords(count: number, ids: readonly string[]): string {
  const named = ids.map((id) => id.slice(0, 64)).join(", ");
  const more = count > ids.length ? ` and ${String(count - ids.length)} more` : "";
  return `merged with ${String(count)} implementation ${count === 1 ? "detail" : "details"} not proven${named === "" ? "" : `: ${named}${more}`}`;
}

/** The standing of a task that has no proof record: nothing to count, and the merge asks the person's tick for that. */
export const NO_PROOF_RECORD_STANDING: MergeProofStanding = Object.freeze({ couldNotCheck: 0, failed: 0, noProofRecord: true as const });

/** What the one tick accepts: the requirements that couldn't be checked, the requirements that are not proven, and the checks that gave no verdict. The tick's value is this number. */
export const uncheckedCount = (standing: MergeProofStanding): number =>
  standing.couldNotCheck + (standing.notProvenCount ?? 0) + (standing.uncheckedChecks?.length ?? 0) + (standing.noRequirements === true ? 1 : 0) + (standing.noResultChecks ?? 0) + (standing.noProofRecord === true ? 1 : 0);

/**
 * What the tick was FOR (OP-TICK 1225): the parts of `uncheckedCount` named one by one, as a short fixed string. The tick's own value is the sum, so "2 couldn't be checked" and "2 are not proven" tick the same number; a review that lands between the
 * look and the press turns the first into the second, and the number alone would still merge. A client that sends this string back with the number (`MergeProofAnswer.acceptBasis`) is judged against the parts it was shown. Pure, no read: it is a
 * function of the standing (the counts, never a requirement's words), so it cannot carry a secret.
 */
export const tickBasisOf = (standing: MergeProofStanding): string =>
  `u${String(standing.couldNotCheck)}.n${String(standing.notProvenCount ?? 0)}.k${String(standing.uncheckedChecks?.length ?? 0)}.r${standing.noRequirements === true ? 1 : 0}.x${String(standing.noResultChecks ?? 0)}.p${standing.noProofRecord === true ? 1 : 0}${idsHashPartOf(standing)}`;

/** A short hash of the ids the tick accepts (OP-REPOS 1225): 32-bit FNV-1a over the sorted ids, in 8 hex digits. Not a security function: it only has to change when WHICH requirement is unproven changes (the confirm binds the ids themselves). */
function idsHashPartOf(standing: MergeProofStanding): string {
  const ids = standing.uncheckedIds;
  if (ids === undefined || ids.length === 0) return "";
  let hash = 0x811c9dc5;
  for (const char of [...ids].sort().join("\n")) {
    hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193) >>> 0;
  }
  return `.i${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Whether a bare number (an older client that sends only the count) says what it was shown: only a tick made of requirements that couldn't be checked, checks and gaps. Where a requirement reads "Not proven" the same number could have been "couldn't
 * be checked" when the person looked (a late review turns the one into the other), so a bare number is not taken and the person looks again. It is never looser than before: a bare number that was refused before is refused now.
 */
export const bareTickSaysWhatWasShown = (standing: MergeProofStanding): boolean => (standing.notProvenCount ?? 0) === 0;

/** The gaps the tick accepts beside the counts (`MergeProofStanding.noRequirements`, `noResultChecks`, `noProofRecord`), as the words' own input. */
export type MergeAcceptGaps = { noRequirements?: boolean | undefined; noResultChecks?: number | undefined; noProofRecord?: boolean | undefined };
const gapsOf = (standing: MergeProofStanding): MergeAcceptGaps => ({ noRequirements: standing.noRequirements === true, noResultChecks: standing.noResultChecks ?? 0, noProofRecord: standing.noProofRecord === true });

/** The fixed words of each gap, in one voice: "no requirements were written for this change", "a check gave no result", "Rovara has no proof record for this change". */
export const MERGE_GAP_WORDS = {
  noRequirements: "no requirements were written for this change",
  noResultChecks: (count: number): string => (count === 1 ? "a check gave no result" : `${String(count)} checks gave no result`),
  noProofRecord: "Rovara has no proof record for this change",
} as const;
const gapWordsOf = (gaps: MergeAcceptGaps): string[] => [
  ...(gaps.noRequirements === true ? [MERGE_GAP_WORDS.noRequirements] : []),
  ...((gaps.noResultChecks ?? 0) > 0 ? [MERGE_GAP_WORDS.noResultChecks(gaps.noResultChecks!)] : []),
  ...(gaps.noProofRecord === true ? [MERGE_GAP_WORDS.noProofRecord] : []),
];

const requirements = (count: number): string => `${String(count)} ${count === 1 ? "requirement" : "requirements"}`;

/** The requirements part of the tick, in one voice: "1 requirement couldn't be checked", "these 2 requirements are not proven", "2 requirements couldn't be checked and 1 requirement is not proven". */
function requirementsAccepted(couldNot: number, notProven: number, alone: boolean): string {
  const both = couldNot > 0 && notProven > 0;
  const unchecked = `${both || !alone || couldNot === 1 ? requirements(couldNot) : `these ${String(couldNot)} requirements`} couldn't be checked`;
  const unproven = `${both || !alone || notProven === 1 ? requirements(notProven) : `these ${String(notProven)} requirements`} ${notProven === 1 ? "is" : "are"} not proven`;
  return [...(couldNot > 0 ? [unchecked] : []), ...(notProven > 0 ? [unproven] : [])].join(" and ");
}
const checksWords = (checks: number): string => (checks === 1 ? "1 check" : `${String(checks)} checks`);

export const MERGE_PROOF_WORDS = {
  acceptUnchecked: (count: number, checks = 0, notProven = 0, gaps: MergeAcceptGaps = {}): string => {
    const gapWords = gapWordsOf(gaps);
    const accepted = [...(count + notProven > 0 ? [requirementsAccepted(count, notProven, checks === 0 && gapWords.length === 0)] : []), ...gapWords].join(" and ");
    if (checks === 0) return `I accept that ${accepted}`;
    return accepted === "" ? `I accept merging without ${checks === 1 ? "it" : "them"}` : `I accept that ${accepted}, and merging without ${checksWords(checks)}`;
  },
  failedReason: `Why is it OK to merge with a failed requirement or check? (at least ${String(MERGE_FAILED_REASON_MIN)} characters)`,
  askToFix: "Ask Rovara to fix",
  /** The refusals, in the words a person reads. */
  needsAccept: (count: number, checks = 0, notProven = 0, gaps: MergeAcceptGaps = {}): string => `Tick the box to accept ${[...(count + notProven > 0 || gapWordsOf(gaps).length > 0 ? [`that ${[...(count + notProven > 0 ? [requirementsAccepted(count, notProven, false)] : []), ...gapWordsOf(gaps)].join(" and ")}`] : []), ...(checks > 0 ? [`merging without ${checksWords(checks)} that gave no verdict`] : [])].join(" and ")}, then merge.`,
  /** A test review is still being asked: nothing is merged until it lands, whatever the person ticked (every route: the page, Today, a chat, a ticket, a direct call). */
  reviewPending: "Rovara is still checking the tests; try again in a minute.",
  /** BV9P: the same refusal while only the picture check is still owed (it runs on the reviews pass, up to a few passes). */
  picturePending: "Rovara is still checking the screenshots; try again in a few minutes.",
  needsReason: `Say why it is OK to merge with a failed requirement or check (at least ${String(MERGE_FAILED_REASON_MIN)} characters), or ask Rovara to fix it.`,
  /** The typed reason is longer than the record keeps: it is refused, never cut. */
  reasonTooLong: `That reason is too long. Keep it to ${String(MERGE_FAILED_REASON_MAX)} characters or fewer.`,
  /** The proof could not be read now: nothing is merged on a proof nobody read. */
  unreadable: "Rovara could not read the proof for this task, so it did not merge. Try again in a moment.",
  /** The proof is not what the person was shown (a count moved, or they accepted a count that is not the count now). */
  changed: "The proof changed after you looked. Reload the page and check it again before you merge.",
  needsBasis: "A count alone is not enough here: some requirements are not proven, and the same count could have been something else when you looked. Send acceptedBasis with it (the tickBasis of the merge approval you were shown), or reload and check the proof again.",
  /** Slack cannot type a reason: the person goes to the task page for a failed requirement. */
  needsPage: "A failed requirement or check needs a reason, which can't be typed here. Open the task page to merge it, or ask Rovara to fix it.",
} as const;

/** The words of every gap the standing's one tick accepts, in order (none: it accepts no gap). The audit, the confirm and the tick all say them from here. */
export const mergeGapWordsOf = (standing: MergeProofStanding | undefined): string[] => (standing === undefined ? [] : gapWordsOf(gapsOf(standing)));

/**
 * The inputs the merge needs of THIS standing: nothing for a clean proof; `accept_unchecked` (a tick whose `value` is the count, so a client never parses it from the label) while a requirement could not be checked or is not proven (or, with no CI, a check gave no verdict: its lines ride on the tick); `failed_reason` (text of at
 * least `MERGE_FAILED_REASON_MIN` characters) while one failed. Both can stand together.
 */
export function mergeProofInputsOf(standing: MergeProofStanding | undefined): PlanCardApprovalField[] {
  if (standing === undefined) return [];
  const checks = standing.uncheckedChecks ?? [];
  return [
    ...(uncheckedCount(standing) > 0 ? [{ id: "accept_unchecked" as const, kind: "tick" as const, label: MERGE_PROOF_WORDS.acceptUnchecked(standing.couldNotCheck, checks.length, standing.notProvenCount ?? 0, gapsOf(standing)), required: true, value: String(uncheckedCount(standing)), ...(checks.length > 0 ? { lines: checks } : {}) }] : []),
    ...(standing.failed > 0 ? [{ id: "failed_reason" as const, kind: "text" as const, label: MERGE_PROOF_WORDS.failedReason, required: true, min: MERGE_FAILED_REASON_MIN }] : []),
  ];
}

/** What a press carries of the person's answer to those inputs. */
export type MergeProofAnswer = {
  acceptUnchecked?: number | undefined;
  failedReason?: string | undefined;
  /** `tickBasisOf` of the standing the person was shown (absent: an older client sent the number alone, `bareTickSaysWhatWasShown`). */
  acceptBasis?: string | undefined;
};

/** BV9W: what a pending review can be waiting on, in the words a person reads (in this order). */
export const MERGE_PENDING_KINDS = ["tests", "screenshots", "browser checks"] as const;
export type MergePendingKindName = (typeof MERGE_PENDING_KINDS)[number];
/**
 * What a pending standing waits on: its counts (a proof's standing: every pending review, and how many of them wait only on the picture check or only on the review of the browser checks), or the stored mark (`pendingKinds`, the
 * stored standing's counts, written only when it is not the tests alone).
 */
export type MergePendingKind = { reviewPending?: number | undefined; picturePending?: number | undefined; measurePending?: number | undefined; pendingKinds?: readonly MergePendingKindName[] | undefined };
/** The kinds a pending standing waits on, in `MERGE_PENDING_KINDS` order: the tests when any pending review is neither a picture check nor a browser-check review. Never empty (a standing with no count reads the tests, as before). */
export function pendingKindsOf(standing: MergePendingKind): MergePendingKindName[] {
  if (standing.pendingKinds !== undefined && standing.pendingKinds.length > 0) return MERGE_PENDING_KINDS.filter((kind) => standing.pendingKinds!.includes(kind));
  const pictures = standing.picturePending ?? 0, measures = standing.measurePending ?? 0;
  const kinds = MERGE_PENDING_KINDS.filter((kind) => (kind === "tests" ? (standing.reviewPending ?? 0) - pictures - measures > 0 : kind === "screenshots" ? pictures > 0 : measures > 0));
  return kinds.length === 0 ? ["tests"] : kinds;
}
const kindsWords = (kinds: readonly MergePendingKindName[]): string => (kinds.length === 1 ? kinds[0]! : `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)!}`);
/** The title words of a pending standing: "Rovara is still checking the tests" (the tests alone, as before), "... the screenshots", "... the browser checks", or each kind it waits on. */
export const mergePendingTitleOf = (standing: MergePendingKind): string => `Rovara is still checking the ${kindsWords(pendingKindsOf(standing))}`;
/** The bold ask of a list row while a review is pending: "Checking the tests…" (the tests alone, as before), "Checking the screenshots…", "Checking the browser checks…", or each kind it waits on ("Checking the tests and screenshots…"): the headline's own kinds. */
export const mergePendingAskOf = (standing: MergePendingKind): string => `Checking the ${kindsWords(pendingKindsOf(standing))}…`;
/** The words of a pending refusal: the tests' alone keep their words exactly (`MERGE_PROOF_WORDS.reviewPending`); anything else names what Rovara waits on, honestly, with a few minutes' wait (a picture check or a browser-check review runs on the reviews pass). */
export function mergePendingWordsOf(standing: MergePendingKind): string {
  const kinds = pendingKindsOf(standing);
  if (kinds.length === 1 && kinds[0] === "tests") return MERGE_PROOF_WORDS.reviewPending;
  if (kinds.length === 1 && kinds[0] === "screenshots") return MERGE_PROOF_WORDS.picturePending;
  return `${mergePendingTitleOf(standing)}; try again in a few minutes.`;
}

/**
 * Judges a press against the standing now: undefined when it may go on, else the refusal words and its kind (`pending`: a test review is still being asked; `needs_input`: an input is missing; `changed`: the count is not the count now). A tick that names a different count than the
 * count now is `changed`, never accepted; a reason shorter than the minimum (spaces left out at the ends) is missing.
 */
export function mergeProofRefusal(standing: MergeProofStanding | undefined, answer: MergeProofAnswer): { kind: "needs_input" | "changed" | "pending"; words: string } | undefined {
  if (standing === undefined) return undefined;
  // A test review still being asked comes first: the proof is not final, so no tick or reason of the person's can stand for it (they try again in a minute and read the finished proof).
  if ((standing.reviewPending ?? 0) > 0) return { kind: "pending", words: mergePendingWordsOf(standing) };
  const unchecked = uncheckedCount(standing);
  if (unchecked === 0 && answer.acceptUnchecked !== undefined && answer.acceptUnchecked !== 0) return { kind: "changed", words: MERGE_PROOF_WORDS.changed };
  if (unchecked > 0) {
    const refusal = tickRefusal(standing, answer, unchecked);
    if (refusal !== undefined) return refusal;
  }
  return standing.failed > 0 ? failedReasonRefusal(answer.failedReason) : undefined;
}

/** The tick's own refusal (a missing tick, a count that is not the count now, or parts that are not the parts the person was shown); undefined when the tick stands. */
function tickRefusal(standing: MergeProofStanding, answer: MergeProofAnswer, unchecked: number): { kind: "needs_input" | "changed"; words: string } | undefined {
  if (answer.acceptUnchecked === undefined) return { kind: "needs_input", words: MERGE_PROOF_WORDS.needsAccept(standing.couldNotCheck, standing.uncheckedChecks?.length ?? 0, standing.notProvenCount ?? 0, gapsOf(standing)) };
  if (answer.acceptUnchecked !== unchecked) return { kind: "changed", words: MERGE_PROOF_WORDS.changed };
  // The number is the sum of parts: what the person was shown must be what stands now, part by part (OP-TICK 1225). A bare number is taken only where it cannot have been another part when they looked; where it is refused the words
  // name what to send (`acceptedBasis`, the `tickBasis` shown), so a client that sends the number alone is told how to be taken, not that the proof changed.
  if (answer.acceptBasis === undefined) return bareTickSaysWhatWasShown(standing) ? undefined : { kind: "changed", words: MERGE_PROOF_WORDS.needsBasis };
  return answer.acceptBasis === tickBasisOf(standing) ? undefined : { kind: "changed", words: MERGE_PROOF_WORDS.changed };
}

/** The refusal for a missing, short or over-long reason for merging with a failed requirement or check; undefined when the reason is fine. */
function failedReasonRefusal(failedReason: string | undefined): { kind: "needs_input"; words: string } | undefined {
  const length = Array.from((failedReason ?? "").trim()).length;
  if (length < MERGE_FAILED_REASON_MIN) return { kind: "needs_input", words: MERGE_PROOF_WORDS.needsReason };
  // Never cut to fit: a reason over the limit is refused, so the line on the record is exactly what the person typed (after it is redacted whole).
  return length > MERGE_FAILED_REASON_MAX ? { kind: "needs_input", words: MERGE_PROOF_WORDS.reasonTooLong } : undefined;
}
