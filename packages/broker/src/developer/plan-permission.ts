// Which requirements of a plan are about WHO may see or do something (a role, a member, an admin), and which of those says the server refuses the call. One reading, used by the plan check (`plan-quality.ts`: a permission requirement
// must also be planned as a refusal) and by the plan card (`plan-one-screen.ts`: the two halves are labelled). Pure: a claim's words in, a yes or no out.
import type { PlanCardPermissionKind, PlanClaim, PlanDocument } from "@agentx/contracts";

/**
 * A requirement about WHO may do or see something: "only admins can export", "a member does not see it", "needs the manager role", "role-based". Everyday words that merely sound alike are not it: an `Authorization` header, "with file
 * permissions", "access control list". A false fire costs the planner a revision, so each pattern needs a person (a role, a member, an admin) in it.
 */
const PERMISSION_CLAIM = [
  /\bonly\s+(?:(?:the|an?)\s+)?(?:[\w-]+\s+)?(?:admins?|administrators?|owners?|managers?|members?|staff|editors?|viewers?|roles?)\b/iu,
  /\b(?:admin|administrator|owner|manager|staff|member)s?[- ]only\b/iu,
  /\b(?:requires?|needs?|must have)\s+(?:the\s+|an?\s+)?(?:[\w-]+\s+){0,2}role\b/iu,
  /\b(?:requires?|needs?|must have)\s+(?:the\s+|an?\s+)?(?:(?:admin|administrator|owner|manager|staff|member|editor|viewer|export|edit|delete|billing|[\w-]+:[\w-]+)\s+)permission\b/iu,
  /\b(?:role|permission)s?[- ]based\b|\brole-based access control\b/iu,
  /\b(?:member|viewer|guest|non-admin)s?\s+(?:does not|do not|doesn't|don't|cannot|can't|can not|may not|must not)\s+(?:see|view|use|open|reach|access|export|edit|delete|call)\b/iu,
];
/** A requirement that says the server refuses a person without the role when they call the action directly: a refusal word and a word for going round the screen (direct, API, server, request, call, 403). */
const REFUSAL_WORD = /\b(?:refus|reject|den(?:y|ied|ies)|forbid|block)\w*|\b40[13]\b/iu;
const DIRECT_WORD = /\b(?:direct\w*|api|server|endpoint|requests?|call(?:s|ing|ed)?|http|40[13])\b/iu;
export const isPermissionClaim = (claim: PlanClaim): boolean => PERMISSION_CLAIM.some((pattern) => pattern.test(claim.text));
export const isServerRefusalClaim = (claim: PlanClaim): boolean => REFUSAL_WORD.test(claim.text) && DIRECT_WORD.test(claim.text);


/**
 * Which half of a permission requirement a claim is, for the plan card: `refused` (the server refuses a call without the role) or `not_visible` (the screen does not show it); undefined for every other claim. A refusal claim counts as the server half only
 * beside a permission claim that is not itself a refusal (the split), or when it is a permission claim itself; so an ordinary "bad input is rejected by the API" claim is never labelled. A plan with no permission requirement labels nothing.
 */
export function permissionKindOf(plan: Pick<PlanDocument, "claims">, claim: PlanClaim): PlanCardPermissionKind | undefined {
  const refusal = isServerRefusalClaim(claim);
  const split = plan.claims.some((other) => isPermissionClaim(other) && !isServerRefusalClaim(other));
  if (refusal) return isPermissionClaim(claim) || split ? "refused" : undefined;
  return isPermissionClaim(claim) ? "not_visible" : undefined;
}
