// ROW KIND (Batch B2, DEEP-CHECK-1215 cluster D; Batch P lane P3, owner D3, DEEP-DIVE-PROVEN-RATE C2). The proof table picks each row's rule from the planner's tag of the requirement's kind (`PlanClaim.kind`), CONFIRMED by the
// independent reviewer, never from the requirement's words.
//
// The rule (owner D3, 2026-12-16): the tag decides a row's rule only where the independent reviewer read the same kind (`confirmedKindOf`): the per-requirement test review returns `kind` beside its three questions, and the kind
// review (`build-step/kind-review.ts`) does the same for detail and file-text rows no test carries. Measurement is still required for every rule: a confirmed kind only picks WHICH measured fact proves the row.
//   - confirmed: the tag's rule alone (a confirmed detail leaves its parent's decision, a confirmed keep is proven by a reviewed pass before and after, a confirmed file-text row by a reading check and a passing text review);
//   - disputed (the reviewer read another kind) or not yet reviewed: the stricter rule, as before B2's "stricter of tag and words" read it. The words are no longer a decision maker of a confirmed row; they stay only as the
//     reading of an untagged row (a plan written before the tag) and as a second key that can only TIGHTEN an unconfirmed tagged row.
// So a tag the reviewer disputes never makes a row, or a parent of one, better than the strict reading (the property tests in tests/unit/proof/row-kind-confirmed-1216.test.ts), and a detail never hides a failing part (a failed part
// decides its parent whatever its kind). No I/O.
import { testReviewKeyForRequirement, type PlanClaim, type RequirementKind, type TestReviewOutcome } from "@agentx/contracts";

/** The kind the planner tagged, or undefined for a row with no tag (a plan written before the tag): its rules read the words alone. */
export const tagOf = (claim: Pick<PlanClaim, "kind"> | undefined): RequirementKind | undefined => claim?.kind;

/**
 * Whether a looser rule applies to an UNCONFIRMED row: with no tag, the word reading decides alone (the fallback, unchanged); with a tag, only when the tag names this rule AND the word reading grants it. A tag naming another kind
 * (behaviour, or a different looser kind) keeps the row on a stricter rule. A row the reviewer confirmed reads `confirmedKindOf` instead.
 */
export function looserRuleApplies(claim: Pick<PlanClaim, "kind">, rule: Exclude<RequirementKind, "behaviour">, wordsGrant: boolean): boolean {
  const tag = tagOf(claim);
  return tag === undefined ? wordsGrant : tag === rule && wordsGrant;
}

/** A row tagged with a kind other than `rule` (behaviour or another kind): the planner said this looser rule is not its rule. A row with no tag is not. */
export const taggedOtherThan = (claim: Pick<PlanClaim, "kind">, rule: RequirementKind): boolean => tagOf(claim) !== undefined && tagOf(claim) !== rule;

/**
 * The kind review's place among the kept reviews: a pseudo check id that no plan check can have (a check id starts with a letter, `WorkflowCheckSchema`), so its answers are never read as a test review of a real check
 * (`test-requirement-proof.ts` reads reviews only under the ids of the checks linked to a requirement).
 */
export const KIND_REVIEW_CHECK_ID = "#kind";
/** Where a requirement's kind review is kept, in the same row as its test reviews (`TEST_REVIEWS#<digest>`). */
export const kindReviewKeyFor = (claimId: string): string => testReviewKeyForRequirement(KIND_REVIEW_CHECK_ID, claimId);

/** What the independent reviewers said of one requirement's kind: every kind a review that ran answered (test reviews of any check, and the kind review). */
export interface ReviewedKind { kinds: readonly RequirementKind[] }

/** The claim id of a kept review's key (`check:<id>#claim:<claim>`), or undefined for any other key. */
const claimOfKey = (key: string): string | undefined => { const at = key.lastIndexOf("#claim:"); return key.startsWith("check:") && at > 0 ? key.slice(at + "#claim:".length) : undefined; };

/** The kinds the reviewers answered, per requirement id, over every kept review that ran (a review that did not run, or ran under rules with no `kind`, says nothing). */
export function reviewedKindsOf(reviews: Readonly<Record<string, TestReviewOutcome | undefined>> | undefined): ReadonlyMap<string, ReviewedKind> {
  const kinds = new Map<string, RequirementKind[]>();
  for (const [key, outcome] of Object.entries(reviews ?? {})) {
    const claimId = claimOfKey(key);
    if (claimId === undefined || outcome?.ran !== true || outcome.verdict.kind === undefined) continue;
    kinds.set(claimId, [...(kinds.get(claimId) ?? []), outcome.verdict.kind]);
  }
  return new Map([...kinds].map(([claimId, list]) => [claimId, { kinds: list }] as const));
}

/**
 * The row's kind where the independent reviewer agrees with the planner: the tag, when at least one review answered a kind and EVERY review that answered one read the tag. Undefined for a row with no tag, no reviewed kind, or any
 * review that read another kind (`disputedKind`): such a row stays on the stricter rule.
 */
export function confirmedKindOf(claim: Pick<PlanClaim, "id" | "kind">, reviewed: ReadonlyMap<string, ReviewedKind>): RequirementKind | undefined {
  const tag = tagOf(claim);
  const kinds = reviewed.get(claim.id)?.kinds ?? [];
  return tag !== undefined && kinds.length > 0 && kinds.every((kind) => kind === tag) ? tag : undefined;
}

/**
 * DEEP-CHECK-PROOF-DROP-1224 F2: the planner tagged the row detail, and every review that answered a kind read it as detail or placement, at least one as placement. Both say the same thing of the row, that it is not behaviour, so this
 * is no dispute. It is no confirmed kind either: the row reads as an unreviewed detail does (its tag AND its words), so a behaviour row mislabelled this way still decides its parent. Any other kind among the reviews is a dispute, and
 * so is the reverse pair (a placement tag, read as detail).
 */
export const detailReadAsPlacement = (claim: Pick<PlanClaim, "id" | "kind">, reviewed: ReadonlyMap<string, ReviewedKind>): boolean => {
  const kinds = reviewed.get(claim.id)?.kinds ?? [];
  return tagOf(claim) === "detail" && kinds.includes("placement") && kinds.every((kind) => kind === "detail" || kind === "placement");
};

/** A tagged row some reviewer read as another kind: the stricter rule applies, and the words cannot loosen it either. A detail read as a placement is not one (`detailReadAsPlacement`). */
export const disputedKind = (claim: Pick<PlanClaim, "id" | "kind">, reviewed: ReadonlyMap<string, ReviewedKind>): boolean => {
  const tag = tagOf(claim);
  return tag !== undefined && !detailReadAsPlacement(claim, reviewed) && (reviewed.get(claim.id)?.kinds ?? []).some((kind) => kind !== tag);
};

/**
 * OP-CUT 1225: whether a row can count as Proven on what ONE review said of its kind: the tag is not disputed, and a tag of `keep` is read as keep by the reviewer. An unconfirmed keep is Proven only where the words' reading
 * proves it too (`ruleVerdictsOf`), which one entry cannot tell, so it does not count. One function for the whole reply's reading and a cut answer's complete entry (`test-review.ts` `reviewCountsFor`).
 */
export const kindLetsRowCount = (claim: Pick<PlanClaim, "id" | "kind">, reviewed: ReadonlyMap<string, ReviewedKind>): boolean => !disputedKind(claim, reviewed) && (tagOf(claim) !== "keep" || confirmedKindOf(claim, reviewed) === "keep");

/**
 * Whether a row's looser rule applies, with the reviewer's word first (P3, owner D3): a confirmed kind decides alone; a disputed row never takes a looser rule; an unconfirmed row reads as before (`looserRuleApplies`: tag AND words,
 * or the words alone with no tag).
 */
export function looserRuleWithReview(claim: Pick<PlanClaim, "id" | "kind">, rule: Exclude<RequirementKind, "behaviour">, wordsGrant: boolean, reviewed: ReadonlyMap<string, ReviewedKind>): boolean {
  const confirmed = confirmedKindOf(claim, reviewed);
  if (confirmed !== undefined) return confirmed === rule;
  if (disputedKind(claim, reviewed)) return false;
  return looserRuleApplies(claim, rule, wordsGrant);
}
