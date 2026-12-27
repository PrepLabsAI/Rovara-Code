// Owner 2026-12-27: a check the plan check doubted gives no proof itself, but it does not cancel a SEPARATE proof of the same requirement that passed its own review. The proof table decides it here, once per row, so every reader of the
// row (the record, the verdict, the task page, the merge) follows without a rule of its own: they all read `notProvenReason`. A mock and unconfirmed scripted replies are never set aside.
import { proofNote, testReviewKeyForRequirement, testReviewPasses, type RequirementProofVerdict } from "@agentx/contracts";
import type { ProofEvidence, ProofTableInput } from "./proof-table.js";

/** One plan check of a row as the table read it: its evidence, whether a doubt holds its pass back, and the reason its scripted replies carry (a doubt otherwise hides that one). */
export interface RowPass { checkId: string; item: ProofEvidence; doubted: boolean; replyReason: ProofEvidence["notProvenReason"] }
/** What was decided for the rows already built (a part's row comes before its parent's): per requirement, the doubted checks that still hold it, and those set aside. */
export interface SettledDoubts { held: Map<string, ReadonlySet<string>>; aside: Map<string, ReadonlySet<string>> }

interface SettledRow {
  claimId: string;
  /** The table reads the row proven (a doubted check's own evidence never makes it so). */
  proven: boolean;
  ruled: RequirementProofVerdict | undefined;
  /** The requirement and its parts. */
  covered: ReadonlySet<string>;
  /** The requirement and those above it: a check planned for one of these reaches the row directly, not through a part. */
  planned: readonly string[];
  proves: Readonly<Record<string, readonly string[]>>;
}

/**
 * Whether a proof of this requirement's OWN, that the plan check did not doubt, passed its own independent review: a measured browser check (`pageMeasureProofOf` and its signed-in twin read Proven only when it failed before, passes now and
 * the reviewer agrees), or another check that failed on the unchanged code (its evidence is `proven`: never a doubted one's) whose review for this requirement passed. The one rule must prove the requirement too, so nothing weaker is hidden.
 */
function hasOwnReviewedProof(input: ProofTableInput, row: SettledRow, passes: readonly RowPass[]): boolean {
  if (row.ruled?.result !== "proven") return false;
  const measured: ReadonlyArray<{ claimId: string; result: string }> = [...(input.pageMeasures ?? []), ...(input.signedInMeasures ?? [])];
  if (measured.some((verdict) => verdict.claimId === row.claimId && verdict.result === "proven")) return true;
  return passes.some(({ checkId, item }) => {
    const outcome = item.state === "proven" ? input.testRules?.reviews[testReviewKeyForRequirement(checkId, row.claimId)] : undefined;
    return outcome?.ran === true && testReviewPasses(outcome.verdict);
  });
}

/** Whether a doubted check reaches the row only through its parts, and was set aside for one of them and holds none. */
function settledByParts(checkId: string, row: SettledRow, settled: SettledDoubts): boolean {
  if (row.planned.some((id) => row.proves[checkId]?.includes(id) === true)) return false;
  const parts = [...row.covered].filter((id) => id !== row.claimId);
  return parts.some((id) => settled.aside.get(id)?.has(checkId) === true) && !parts.some((id) => settled.held.get(id)?.has(checkId) === true);
}

/** Sets aside the doubted checks of a row that need not hold it, and returns the note that says so (none when nothing was). A doubt that is not set aside keeps the row from Proven, as before. */
export function settleDoubts(input: ProofTableInput, passes: readonly RowPass[], row: SettledRow, settled: SettledDoubts): string[] {
  const doubted = passes.filter((pass) => pass.doubted);
  const ownProof = doubted.length > 0 && hasOwnReviewedProof(input, row, passes);
  const lifts = ({ checkId, item, replyReason }: RowPass): boolean =>
    row.proven && item.notProvenReason === "doubted_by_plan_check" && replyReason === undefined && (ownProof || settledByParts(checkId, row, settled));
  const aside = doubted.filter(lifts);
  const lifted = new Set(aside.map((pass) => pass.checkId));
  for (const { item } of aside) {
    delete item.notProvenReason;
    item.doubtSetAside = true;
  }
  settled.aside.set(row.claimId, lifted);
  settled.held.set(row.claimId, new Set(doubted.flatMap(({ checkId }) => (lifted.has(checkId) ? [] : [checkId]))));
  return aside.length === 0 ? [] : [proofNote("doubted_not_counted")];
}
