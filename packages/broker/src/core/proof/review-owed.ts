// The hold on a requirement whose review is still going to be asked (OP-HOLD 1225, option H). Applied ONCE, to the table every surface reads (`proof-section.ts` `proofTableOf`, after `withVisionReads`: the same pattern as `visionOwed`),
// so the task page, the description, the one-line proof, the Merge ask, the Check and the stored final proof all see the same rows.
//
// THE FACT   `owed` is the requirement ids whose test review or kind review the asker (`test-review-run.ts`) will still ask for this code: computed ONCE, by the asker's own function (`reviewsStillOwed`), never guessed from the reason
//            that won a row (a row's winning reason hides a debt: a failed or unreadable answer on one check hides a check not asked yet, and a kind answer owed on a detail no test carries has no reason at all).
// THE HOLD   An owed row that did not fail reads as "being reviewed" (the rule's reason `review_not_asked`: the merge gate's pending flag, the card's Checking). A proven row ABOVE an owed row reads the same, flagged `reviewOwedBelow`:
//            the answer owed can still take its Proven away (a kind answer turns a detail into behaviour that decides its parent; a second check can fail). It never raises a row, never holds a failed one, never hides a review that ran and
//            failed on the row itself, and a part finally not proven keeps today's parent rule (only a row that reads Proven is held).
// THE END    It ends when the key settles (an answer, a final failure, the attempts used) or at the sweep's own end (`TEST_REVIEW_GIVE_UP_MS`): the set is then empty (`reviewsStillOwed`).
import { TEST_REQUIREMENT_WORDS, type PlanClaim, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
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
 * OP-HOLD 1225 (hole 5), OP-REPOS 1225: whether the task has ended FOR ITS TEST REVIEWS: merged, closed or released (its stage, its record), or ANY pull request it holds merged or closed. The review pass asks only for a task whose
 * pull requests are all open (`changed-files.ts` `publishedAndOpen`), and reads the code of each from the host, which a merged pull request no longer answers for: so one merged or closed pull request means a review not yet asked will never
 * be, for the open ones too. Reading "every pull request" here (while the hold read "no pull request") left a task with one of each in neither state: "being reviewed" for good. Pure, no read.
 */
export function taskHasEnded(task: { closedAt?: string | undefined; releasedAt?: string | undefined }, workflow: Partial<Pick<WorkflowSnapshot, "stage" | "pullRequests">>): boolean {
  if (workflow.stage === "MERGED" || workflow.stage === "CLOSED" || task.closedAt !== undefined || task.releasedAt !== undefined) return true;
  return (workflow.pullRequests ?? []).some(pullRequestEnded);
}

/**
 * OP-HOLD 1225 (hole 5): on an ended task a test review that was never asked (or only some of a requirement's checks were) reads as the existing fixed "Couldn't check: Rovara's test could not be reviewed", never "being reviewed":
 * it is no pending review (the merge gate's flag reads the reason), never Proven (the row's result is untouched) and no hold. A settled row keeps its own words (only the reason `review_not_asked` of the test rule is read).
 * Returns the same table when no row reads it.
 */
export function withEndedReviews(table: ProofTable, ended: boolean): ProofTable {
  if (!ended || !table.rows.some((row) => row.ruleVerdict?.kind === "test" && row.ruleVerdict.reason === "review_not_asked")) return table;
  return { ...table, rows: table.rows.map((row) => (row.ruleVerdict?.kind === "test" && row.ruleVerdict.reason === "review_not_asked"
    ? { ...row, ruleVerdict: { ...row.ruleVerdict, reason: "review_not_checked" as const, words: TEST_REQUIREMENT_WORDS.review_not_checked } } : row)) };
}
