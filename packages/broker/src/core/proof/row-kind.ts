// ROW KIND (Batch B2, DEEP-CHECK-1215 cluster D). The proof table picks each row's rule from the planner's tag of the requirement's kind (`PlanClaim.kind`), not from its words. The words (the classifiers in proof-table.ts and
// contracts: `isImplementationDetail`, `keepWordsOf`, `textRequirementFiles` ...) are the reading of a plan with no tags, and a second key, never a first one.
//
// The safety direction: a row takes the STRICTER of its tag's reading and its words' reading, so a tag only ever picks a rule as strict as the word reading or stricter:
//   - detail (left out of its parent's decision) and file-text (proven by a passing check that reads the file) are looser than behaviour: they need the tag AND the words (`looserRuleApplies`); a part is left out of its parent only
//     when both readings leave it out (`decidingByKind`);
//   - keep cuts both ways: a pass before and after may prove a row to keep (looser: tag AND words), and a test that FAILED on the unchanged code never proves one (stricter: tag OR words), so `keepReadingOf` picks by what was measured;
//   - behaviour (a test that fails on the unchanged code and passes now, then the review) is the strict rule: the tag alone picks it, except where a keep reading is the stricter one.
// So a wrong tag can never make a row, or a parent of one, Proven where the word reading would not (the property test in tests/unit/proof/row-kind-1216.test.ts), and a detail never hides a failing part (a failed part decides its
// parent whatever its kind). The words are therefore the reading of an untagged row and a second key of a tagged one; what the tag adds is the stricter rule where the words would have loosened it. No I/O.
import type { PlanClaim, RequirementKind } from "@agentx/contracts";

/** The kind the planner tagged, or undefined for a row with no tag (a plan written before the tag): its rules read the words alone. */
export const tagOf = (claim: Pick<PlanClaim, "kind"> | undefined): RequirementKind | undefined => claim?.kind;

/**
 * Whether a looser rule applies to a row: with no tag, the word reading decides alone (the fallback, unchanged); with a tag, only when the tag names this rule AND the word reading grants it. A tag naming another kind (behaviour, or a
 * different looser kind) keeps the row on a stricter rule.
 */
export function looserRuleApplies(claim: Pick<PlanClaim, "kind">, rule: Exclude<RequirementKind, "behaviour">, wordsGrant: boolean): boolean {
  const tag = tagOf(claim);
  return tag === undefined ? wordsGrant : tag === rule && wordsGrant;
}

/** A row tagged with a kind other than `rule` (behaviour or another kind): the planner said this looser rule is not its rule. A row with no tag is not. */
export const taggedOtherThan = (claim: Pick<PlanClaim, "kind">, rule: RequirementKind): boolean => tagOf(claim) !== undefined && tagOf(claim) !== rule;
