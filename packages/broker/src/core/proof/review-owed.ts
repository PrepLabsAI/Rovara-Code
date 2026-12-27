// The hold on a requirement whose review is still going to be asked (OP-HOLD 1225, option H). Applied ONCE, to the table every surface reads (`proof-section.ts` `proofTableOf`, after `withVisionReads`: the same pattern as `visionOwed`),
// so the task page, the description, the one-line proof, the Merge ask, the Check and the stored final proof all see the same rows.
//
// THE FACT   `owed` is the requirement ids whose test review or kind review the asker (`test-review-run.ts`) will still ask for this code: computed ONCE, by the asker's own function (`reviewsStillOwed`), never guessed from the reason
//            that won a row (a row's winning reason hides a debt: a failed or unreadable answer on one check hides a check not asked yet, and a kind answer owed on a detail no test carries has no reason at all).
// THE HOLD   An owed row that did not fail reads as "being reviewed" (the rule's reason `review_not_asked`: the merge gate's pending flag, the card's Checking). A proven row ABOVE an owed row reads the same, flagged `reviewOwedBelow`:
//            the answer owed can still take its Proven away (a kind answer turns a detail into behaviour that decides its parent; a second check can fail). It never raises a row, never holds a failed one, never hides a review that ran and
//            failed on the row itself, and a part finally not proven keeps today's parent rule (only a row that reads Proven is held).
// THE END    It ends when the key settles (an answer, a final failure, the attempts used) or at the sweep's own end (`TEST_REVIEW_GIVE_UP_MS`): the set is then empty (`reviewsStillOwed`).
import { PAGE_MEASURE_PROOF_WORDS, TEST_REQUIREMENT_WORDS, VISION_HELD_REASON, VISION_NOT_RUN_REASON, VISION_NOT_RUN_WORDS, type PlanClaim, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
import type { ProofRow, ProofTable } from "./proof-table.js";

/** The row held as "being reviewed": checked, not proven yet, with the rule's own reason for it. `below`: held for a review of a part (not its own). */
function heldRow(row: ProofRow, below: boolean): ProofRow {
  // A row held before carries no mark of it: the mark is this hold's own, set again below.
  const rest: ProofRow = { ...row };
  delete rest.reviewOwedBelow;
  return {
    ...rest, ...(row.result === "proven" ? { result: "passed" as const } : {}), ...(below ? { reviewOwedBelow: true as const } : {}),
    ruleVerdict: { kind: "test", simulatedSignIn: false, result: "could_not_check", reason: "review_not_asked", provenBy: [], words: TEST_REQUIREMENT_WORDS.review_not_asked },
  };
}

/** The ids of every requirement above one of `owed`, by the plan's own tree. */
function ancestorsOf(claims: readonly PlanClaim[], owed: ReadonlySet<string>): Set<string> {
  const above = new Set<string>();
  const walk = (claim: PlanClaim): boolean => {
    const below = (claim.children ?? []).map(walk).some(Boolean);
    if (below) above.add(claim.id);
    return below || owed.has(claim.id);
  };
  claims.forEach(walk);
  return above;
}

/** A row whose own review is owed but that must keep its reading: a failed row, and one whose review ran and failed (a failure is never hidden). */
const keepsOwnReading = (row: ProofRow): boolean => row.result === "failed" || row.ruleVerdict?.reason === "review_failed" || row.ruleVerdict?.result === "failed";

/** The table with the rows whose review is owed held, and every proven row above one. Nothing owed: the very same table. */
export function withReviewsOwed(table: ProofTable, plan: Pick<PlanDocument, "claims">, owed: readonly string[] | undefined, keepsProven = false): ProofTable {
  if (owed === undefined || owed.length === 0) return table;
  // OP-REPOS 1225: a row that already reads Proven is not held for a review owed after the earlier clock ended (its Proven could already have been shown): only the rows that do not read Proven are.
  const proven = keepsProven ? new Set(table.rows.filter((row) => row.result === "proven").map((row) => row.claimId)) : new Set<string>();
  const own = new Set(owed.filter((id) => !proven.has(id)));
  if (own.size === 0) return table;
  const above = ancestorsOf(plan.claims, own);
  let changed = false;
  const rows = table.rows.map((row) => {
    if (own.has(row.claimId) && !keepsOwnReading(row)) { changed = true; return heldRow(row, false); }
    if (above.has(row.claimId) && row.result === "proven") { changed = true; return heldRow(row, true); }
    return row;
  });
  return changed ? { ...table, rows } : table;
}

/** Whether one pull request has ended: merged or closed. The ONE meaning every reader of a task's pull requests shares (the hold, the reading of a review never asked, the review pass): the states are OPEN, UNKNOWN, MERGED and CLOSED, so a pull request is ended or it is not. */
export const pullRequestEnded = (entry: { state: string }): boolean => entry.state === "MERGED" || entry.state === "CLOSED";

/**
 * OP-HOLD 1225 (hole 5), OP-REPOS 1225: whether the task has ended FOR ITS REVIEWS: merged or closed (its stage, its record), or ANY pull request it holds merged or closed. The review pass asks only for a task whose
 * pull requests are all open (`changed-files.ts` `publishedAndOpen`), and reads the code of each from the host, which a merged pull request no longer answers for: so one merged or closed pull request means a review not yet asked will never
 * be, for the open ones too. Reading "every pull request" here (while the hold read "no pull request") left a task with one of each in neither state: "being reviewed" for good. Pure, no read.
 *
 * The record's `releasedAt` is NOT an end (review of SMOKE-FIX 1227): it says the task's place was given back. A finished task's release is only ever written at stage MERGED or CLOSED, and a close writes `closedAt` too, so both are read above;
 * on its own it is written by a FIRST preparation that failed (`prepare-result.ts`: that task never got going). The preparation made again for a parked task (`re-prepare.ts`) no longer writes it (OP-FIX 1227: its failure is not the task's end);
 * a task an earlier version marked so is put back by `wrong-release-repair.ts` when it is next read, and until then is still going: its reviews are asked and its rows held as any open task's.
 */
export function taskHasEnded(task: { closedAt?: string | undefined }, workflow: Partial<Pick<WorkflowSnapshot, "stage" | "pullRequests">>): boolean {
  if (workflow.stage === "MERGED" || workflow.stage === "CLOSED" || task.closedAt !== undefined) return true;
  return (workflow.pullRequests ?? []).some(pullRequestEnded);
}

/** A row the end of the task reads as final: the test review never asked, a measure check's review never asked, and a row held for its picture check. */
const endsWith = (row: ProofRow): ProofRow => {
  const verdict = row.ruleVerdict;
  if (verdict === undefined) return row;
  if (verdict.kind === "test" && verdict.reason === "review_not_asked") return { ...row, ruleVerdict: { ...verdict, reason: "review_not_checked" as const, words: TEST_REQUIREMENT_WORDS.review_not_checked } };
  // A browser (measure) check's review, signed out or signed in: the existing final reason of a review that ended with no answer (BV9W), never the pending one.
  if ((verdict.kind === "page" || verdict.kind === "signed_in") && verdict.reason === "review_not_asked") return { ...row, ruleVerdict: { ...verdict, reason: "review_gave_up" as const, words: PAGE_MEASURE_PROOF_WORDS.review_gave_up } };
  if (verdict.reason === VISION_HELD_REASON) return { ...row, ruleVerdict: { ...verdict, reason: VISION_NOT_RUN_REASON, words: VISION_NOT_RUN_WORDS } };
  return row;
};
const heldForEnd = (row: ProofRow, taskEnded: boolean, testsEnded: boolean): boolean => {
  const verdict = row.ruleVerdict;
  if (verdict === undefined) return false;
  if (verdict.kind === "test" && verdict.reason === "review_not_asked") return testsEnded;
  return taskEnded && ((verdict.reason === "review_not_asked" && (verdict.kind === "page" || verdict.kind === "signed_in")) || verdict.reason === VISION_HELD_REASON);
};

/**
 * OP-HOLD 1225 (hole 5): on an ended task a test review that was never asked (or only some of a requirement's checks were) reads as the existing fixed "Couldn't check: Rovara's test could not be reviewed", never "being reviewed":
 * it is no pending review (the merge gate's flag reads the reason), never Proven (the row's result is untouched) and no hold. A settled row keeps its own words (only the reason `review_not_asked` of the test rule is read).
 * OP-SMOKEFIX 1227: the same rule for the two other holds, which no pass will end on an ended task either (`changed-files.ts` `publishedAndOpen` asks nothing once `taskHasEnded`): a row held for its picture check reads
 * "Couldn't check: the picture check did not run" (`VISION_NOT_RUN_REASON`; never Proven: it was already lowered from Proven when held), and a browser check waiting on its review reads the browser review's own final "could not be reviewed"
 * (`review_gave_up`). A row whose picture check or review DID run is no hold and keeps its own result. `taskEnded`: the task itself has ended (`taskHasEnded`); `testsEnded` is also true for a code whose test reviews were never asked and
 * will not be (`testReviewNeverAsked`, the open task's own rule A), which says nothing of the other two: a picture check owed to an open task is still held. Returns the same table when no row reads it.
 */
export function withEndedReviews(table: ProofTable, testsEnded: boolean, taskEnded = testsEnded): ProofTable {
  if (!(testsEnded || taskEnded) || !table.rows.some((row) => heldForEnd(row, taskEnded, testsEnded))) return table;
  return { ...table, rows: table.rows.map((row) => (heldForEnd(row, taskEnded, testsEnded) ? endsWith(row) : row)) };
}
