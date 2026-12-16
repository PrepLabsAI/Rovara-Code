// The WORD reading of a requirement's kind (Batch B2): the classifiers the proof table used before the planner tagged kinds, folded into one kind per row. It is the reading of an untagged row, the second key of a tagged one
// (`row-kind.ts`), and the yardstick of the consistency warning: a tag the words strongly contradict is logged, never acted on (the words do not overrule the tag, and the tag never loosens a rule on its own). No I/O.
import { fileTextRequirementFiles, textRequirementFiles, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import { flatClaims, isImplementationDetail, keepWordsOf } from "./proof-table.js";

/**
 * The kind the words give a row: file-text when they name a comment, docstring, constant or documentation line in a file, or a document's text (`textRequirementFiles`, `fileTextRequirementFiles`), or in a change with no runtime behaviour;
 * detail when `isImplementationDetail` says so; keep when the row (or one above it) says behaviour stays the same (`keepWordsOf`); behaviour otherwise.
 */
export function wordKindOf(plan: PlanDocument, claim: PlanClaim, contentOnly: boolean, ancestors: readonly string[] = []): RequirementKind {
  if (contentOnly || textRequirementFiles(claim.text, ancestors).length > 0 || fileTextRequirementFiles(claim.text).length > 0) return "file-text";
  if (isImplementationDetail(claim, contentOnly)) return "detail";
  return keepWordsOf(plan, claim.id) ? "keep" : "behaviour";
}

/** One tagged row whose words give another kind: logged beside the plan check (`plan_self_check.kind_words_differ`), and counted by the plan corpus. */
export interface KindWarning { claimId: string; tag: RequirementKind; words: RequirementKind }

/** The tagged rows whose words give a different kind (`wordKindOf`). Untagged rows have none: their words are their reading. */
export function kindWarningsOf(plan: PlanDocument, contentOnly: boolean): KindWarning[] {
  const texts = new Map(flatClaims(plan.claims).map((claim) => [claim.id, claim.text]));
  const parents = new Map(flatClaims(plan.claims).flatMap((claim) => (claim.children ?? []).map((child) => [child.id, claim.id] as const)));
  const ancestorsOf = (id: string): string[] => { const found: string[] = []; for (let up = parents.get(id); up !== undefined; up = parents.get(up)) found.push(texts.get(up) ?? ""); return found; };
  return flatClaims(plan.claims).flatMap((claim) => {
    if (claim.kind === undefined) return [];
    const words = wordKindOf(plan, claim, contentOnly, ancestorsOf(claim.id));
    return words === claim.kind ? [] : [{ claimId: claim.id, tag: claim.kind, words }];
  });
}
