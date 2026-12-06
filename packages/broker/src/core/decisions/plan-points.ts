// The points the plan check left open on a coding plan, in plain words, for the plan's card: what is wrong, whether it blocks, and the claim it is about. Read from the latest plan check on every read (never stored).
// The same rule as the card's problem count (`standingBlockingPoints`): a check of an earlier version of the plan stands for nothing, because the plan was revised for it.
import { PLAN_CARD_POINTS_MAX, type PlanCheckPoint, type PlanClaim, type PlanDocument, type WorkflowCritique } from "@agentx/contracts";
import { critiqueIsOfEarlierVersion } from "../../rovara-code/critique-lines.js";
import { plainLine } from "./text.js";
import { plainPointOf } from "./plain-point.js";

const claimsDepthFirst = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...claimsDepthFirst(claim.children ?? [])]);

/** The points of the latest plan check that still stand, blocking ones first, at most `PLAN_CARD_POINTS_MAX`; the claim's words are added when the plan has that claim. Empty when there are none. */
export function planCheckPointsOf(critique: WorkflowCritique | undefined, plan: PlanDocument | undefined): PlanCheckPoint[] {
  if (critique === undefined || critiqueIsOfEarlierVersion(critique)) return [];
  const points = critique.critiques.at(-1)?.points ?? [];
  const ordered = [...points.filter((point) => point.severity === "blocking"), ...points.filter((point) => point.severity === "note")];
  const claims = new Map(plan === undefined ? [] : claimsDepthFirst(plan.claims).map((claim) => [claim.id, claim.text] as const));
  return ordered.slice(0, PLAN_CARD_POINTS_MAX).flatMap((point) => {
    // Words about a command's syntax never reach the card: they stay behind `details` (G1205-218).
    const { text, details } = plainPointOf(point.text, 300);
    if (text === "") return [];
    const claimWords = point.claimId === undefined ? undefined : claims.get(point.claimId);
    const claim = claimWords === undefined ? "" : plainLine(claimWords, 150);
    // A claim id the plan does not have is left off rather than shown as a claim.
    return [{ text, ...(details === undefined ? {} : { details }), severity: point.severity, ...(claim === "" || point.claimId === undefined ? {} : { claimId: point.claimId, claim }) }];
  });
}

/** One point as the line under "Why this needs a look": "Problem: <text> (claim 2: <claim>)". */
export function planCheckPointLine(point: PlanCheckPoint): string {
  const about = point.claimId === undefined ? "" : ` (claim ${point.claimId}${point.claim === undefined ? "" : `: ${point.claim}`})`;
  return plainLine(`${point.severity === "blocking" ? "Problem" : "Note"}: ${point.text}${about}`, 400);
}
