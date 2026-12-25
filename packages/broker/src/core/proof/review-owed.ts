// The hold on a requirement whose review is still going to be asked (OP-HOLD 1225, option H). Applied ONCE, to the table every surface reads (`proof-section.ts` `proofTableOf`, after `withVisionReads`: the same pattern as `visionOwed`),
// so the task page, the description, the one-line proof, the Merge ask, the Check and the stored final proof all see the same rows.
//
// THE FACT   `owed` is the requirement ids whose test review or kind review the asker (`test-review-run.ts`) will still ask for this code: computed ONCE, by the asker's own function (`reviewsStillOwed`), never guessed from the reason
//            that won a row (a row's winning reason hides a debt: a failed or unreadable answer on one check hides a check not asked yet, and a kind answer owed on a detail no test carries has no reason at all).
// THE HOLD   An owed row that did not fail reads as "being reviewed" (the rule's reason `review_not_asked`: the merge gate's pending flag, the card's Checking). A proven row ABOVE an owed row reads the same, flagged `reviewOwedBelow`:
//            the answer owed can still take its Proven away (a kind answer turns a detail into behaviour that decides its parent; a second check can fail). It never raises a row, never holds a failed one, never hides a review that ran and
//            failed on the row itself, and a part finally not proven keeps today's parent rule (only a row that reads Proven is held).
// THE END    It ends when the key settles (an answer, a final failure, the attempts used) or at the sweep's own end (`TEST_REVIEW_GIVE_UP_MS`): the set is then empty (`reviewsStillOwed`).
import { TEST_REQUIREMENT_WORDS, type PlanClaim, type PlanDocument } from "@agentx/contracts";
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
export function withReviewsOwed(table: ProofTable, plan: Pick<PlanDocument, "claims">, owed: readonly string[] | undefined): ProofTable {
  if (owed === undefined || owed.length === 0) return table;
  const own = new Set(owed);
  const above = ancestorsOf(plan.claims, own);
  let changed = false;
  const rows = table.rows.map((row) => {
    if (own.has(row.claimId) && !keepsOwnReading(row)) { changed = true; return heldRow(row, false); }
    if (above.has(row.claimId) && row.result === "proven") { changed = true; return heldRow(row, true); }
    return row;
  });
  return changed ? { ...table, rows } : table;
}
