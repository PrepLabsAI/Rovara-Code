// BV9: the picture check's read on the proof table (owner decision 2026-12-16: fully on, no switch). Applied ONCE, to the table every surface reads (`proofParts`), so the pull request, the task page, the counts and the merge
// gate all see the same rows. It can only FLAG or LOWER a row, never raise one:
//   - every row with a kept read carries it (`ProofRow.vision`: the outcome, the signal and the card's fixed words), look rows ("for you to judge") included;
//   - a `proven` row the picture check disagrees with becomes `passed`, "Not proven: the picture check disagrees" (`visionLoweredResult`, the one function that changes a result for a read);
//   - BV9P: a `proven` row whose picture check is still owed (`visionOwed`: the reviews pass has not kept a settled read yet) is held as "being checked" (`passed`, the hold's own reason `picture_check_pending`, the record's structural
//     `reviewPending` with `picturePending`), exactly as a requirement whose test is still being reviewed, so no merge runs ahead of a check that could lower it. The pass always ends it (a read, or `gave_up`); the row is then what the read says;
//   - a row with no read and nothing owed, a read that did not run, or any other result is left exactly as it was.
import { NOT_PROVEN_WHY_WORDS, VISION_HELD_REASON, VISION_HELD_WORDS, visionCardWords, visionLoweredResult, visionSignalOf, type PlanClaim, type PlanDocument, type VisionReads, type VisionRowKind } from "@agentx/contracts";
import type { ProofRow, ProofTable } from "./proof-table.js";
import { measurePicturesOf, pictureCoversOf } from "./proof-pictures.js";

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);

/** What a requirement is to the picture check: a look row the plan leaves to a person, a requirement that keeps what is there, else a change. */
export function visionRowKindOf(plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined, claimId: string): VisionRowKind {
  if (plan?.noCheck?.[claimId]?.kind === "appearance") return "judged";
  const claim = plan === undefined ? undefined : flatClaims(plan.claims).find((entry) => entry.id === claimId);
  return claim?.kind === "keep" ? "keep" : "change";
}

/** A proven row held while its picture check is owed: checked, not proven yet, with the hold's own reason (`picture_check_pending`: the record marks it `reviewPending` and `picturePending`), never Proven until the check ends. */
function heldForVision(row: ProofRow): ProofRow {
  if (row.result !== "proven") return row;
  const kind = row.ruleVerdict?.kind ?? "page";
  return {
    ...row, result: "passed",
    ruleVerdict: { kind, simulatedSignIn: false, ...row.ruleVerdict, result: "could_not_check", reason: VISION_HELD_REASON, provenBy: [], words: VISION_HELD_WORDS },
  };
}

/** One row with its picture check applied: flagged always, lowered only from proven, held while owed. */
export function withVisionRead(row: ProofRow, reads: VisionReads, plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined, owed: ReadonlySet<string> = new Set()): ProofRow {
  const outcome = reads[row.claimId];
  const held = owed.has(row.claimId) ? heldForVision(row) : row;
  if (outcome === undefined) return held;
  const kind = visionRowKindOf(plan, row.claimId);
  const signal = visionSignalOf(outcome, kind);
  const result = visionLoweredResult(held.result, signal);
  const lowered = result !== held.result;
  const vision = { outcome, signal, kind, words: visionCardWords(outcome, kind, lowered) };
  if (!lowered) return { ...held, vision };
  // Lowered: checked, not proven, with the picture check's reason. The rule's verdict (if any) says the same, so no surface reads "Proven" from it.
  return {
    ...held, result, vision, notProvenWhy: "picture_check_disagrees",
    ...(held.ruleVerdict === undefined ? {} : { ruleVerdict: { ...held.ruleVerdict, result: held.ruleVerdict.result === "proven" ? "checked_not_proven" as const : held.ruleVerdict.result, words: `Not proven: ${NOT_PROVEN_WHY_WORDS.picture_check_disagrees}` } }),
  };
}

/** The table with the kept picture reads applied to its rows, and the proven rows whose check is owed held. No reads and nothing owed: the very same table. */
export function withVisionReads(table: ProofTable, reads: VisionReads | undefined, plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined, owed?: readonly string[]): ProofTable {
  const owing = new Set(owed ?? []);
  if ((reads === undefined || Object.keys(reads).length === 0) && owing.size === 0) return table;
  return { ...table, rows: table.rows.map((row) => withVisionRead(row, reads ?? {}, plan, owing)) };
}

/**
 * For the estimate: how many requirements of a plan will get pictures (a page check's requirement and its parts, a measure check's at its screen size, a look row the plan leaves to a person), so the picture check's calls are
 * priced before the run. Every page check's and measure check's page is taken as shown (the run shows them all when it can), and a look row is covered by any shown page.
 */
export function visionPictureRowsOf(plan: Pick<PlanDocument, "claims" | "pageChecks" | "noCheck"> | undefined): number {
  if (plan === undefined) return 0;
  const pages = [...new Set([...(plan.pageChecks ?? []).map((check) => check.route), "/"])];
  return pictureCoversOf(plan, [...pages.map((page) => ({ page })), ...measurePicturesOf(plan)])?.size ?? 0;
}
