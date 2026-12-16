// BV9: the picture check's read on the proof table (owner decision 2026-12-16: fully on, no switch). Applied ONCE, to the table every surface reads (`proofParts`), so the pull request, the task page, the counts and the merge
// gate all see the same rows. It can only FLAG or LOWER a row, never raise one:
//   - every row with a kept read carries it (`ProofRow.vision`: the outcome, the signal and the card's fixed words), look rows ("for you to judge") included;
//   - a `proven` row the picture check disagrees with becomes `passed`, "Not proven: the picture check disagrees" (`visionLoweredResult`, the one function that changes a result);
//   - a row with no read, a read that did not run, or any other result is left exactly as it was.
import { NOT_PROVEN_WHY_WORDS, visionCardWords, visionLoweredResult, visionSignalOf, type PlanClaim, type PlanDocument, type VisionReads, type VisionRowKind } from "@agentx/contracts";
import type { ProofRow, ProofTable } from "./proof-table.js";
import { pictureCoversOf } from "./proof-pictures.js";

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);

/** What a requirement is to the picture check: a look row the plan leaves to a person, a requirement that keeps what is there, else a change. */
export function visionRowKindOf(plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined, claimId: string): VisionRowKind {
  if (plan?.noCheck?.[claimId]?.kind === "appearance") return "judged";
  const claim = plan === undefined ? undefined : flatClaims(plan.claims).find((entry) => entry.id === claimId);
  return claim?.kind === "keep" ? "keep" : "change";
}

/** One row with its picture check applied: flagged always, lowered only from proven. */
export function withVisionRead(row: ProofRow, reads: VisionReads, plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined): ProofRow {
  const outcome = reads[row.claimId];
  if (outcome === undefined) return row;
  const kind = visionRowKindOf(plan, row.claimId);
  const signal = visionSignalOf(outcome, kind);
  const result = visionLoweredResult(row.result, signal);
  const lowered = result !== row.result;
  const vision = { outcome, signal, kind, words: visionCardWords(outcome, kind, lowered) };
  if (!lowered) return { ...row, vision };
  // Lowered: checked, not proven, with the picture check's reason. The rule's verdict (if any) says the same, so no surface reads "Proven" from it.
  return {
    ...row, result, vision, notProvenWhy: "picture_check_disagrees",
    ...(row.ruleVerdict === undefined ? {} : { ruleVerdict: { ...row.ruleVerdict, result: row.ruleVerdict.result === "proven" ? "checked_not_proven" as const : row.ruleVerdict.result, words: `Not proven: ${NOT_PROVEN_WHY_WORDS.picture_check_disagrees}` } }),
  };
}

/** The table with the kept picture reads applied to its rows. No reads: the very same table. */
export function withVisionReads(table: ProofTable, reads: VisionReads | undefined, plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined): ProofTable {
  if (reads === undefined || Object.keys(reads).length === 0) return table;
  return { ...table, rows: table.rows.map((row) => withVisionRead(row, reads, plan)) };
}

/**
 * For the estimate: how many requirements of a plan will get pictures (a page check's requirement and its parts, a look row the plan leaves to a person), so the picture check's calls are priced before the run.
 * Every page check's page is taken as shown (the run shows them all when it can), and a look row is covered by any shown page.
 */
export function visionPictureRowsOf(plan: Pick<PlanDocument, "claims" | "pageChecks" | "noCheck"> | undefined): number {
  if (plan === undefined) return 0;
  const pages = [...new Set([...(plan.pageChecks ?? []).map((check) => check.route), "/"])];
  return pictureCoversOf(plan, pages.map((page) => ({ page })))?.size ?? 0;
}
