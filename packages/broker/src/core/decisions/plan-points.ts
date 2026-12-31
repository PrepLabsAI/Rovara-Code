// The points the plan check left open on a coding plan, in plain words, for the plan's card: what is wrong, whether it blocks, and the claim it is about. Read from the latest plan check on every read (never stored).
// The same rule as the card's problem count (`standingBlockingPoints`): a check of an earlier version of the plan stands for nothing, because the plan was revised for it.
import { PLAN_CARD_POINTS_MAX, doubtedCheckSentence, redactText, type PlanCheckPoint, type PlanClaim, type PlanDocument, type WorkflowCheckPolicy, type WorkflowDoubtedCheck, type WorkflowCritique } from "@agentx/contracts";
import { critiqueIsOfEarlierVersion } from "../../rovara-code/critique-lines.js";
import { isMadeOfPoint } from "../plan/doubt-points.js";
import { plainLine } from "./text.js";
import { plainPointOf } from "./plain-point.js";

const claimsDepthFirst = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...claimsDepthFirst(claim.children ?? [])]);

/** The longest a point's `text` is on the card (`PlanCheckPointSchema`). */
const POINT_TEXT_MAX = 300;
const POINT_DETAILS_MAX = 500;

/**
 * A doubted check's point: the one sentence every surface uses, cut so the WHOLE sentence fits the card's point (the plan check's own words give way, never the frame). When the plan check's words were cut, the full words stay in `details`.
 */
function doubtedPointOf(doubt: Pick<WorkflowDoubtedCheck, "label" | "text">, trusted: boolean): { text: string; details?: string } {
  const text = plainLine(doubtedCheckSentence(doubt, trusted, POINT_TEXT_MAX), POINT_TEXT_MAX);
  const full = plainLine(redactText(doubt.text), POINT_DETAILS_MAX);
  return full === "" || text.includes(full) ? { text } : { text, details: full };
}

/** The points of the latest plan check that still stand, blocking ones first, at most `PLAN_CARD_POINTS_MAX`; the claim's words are added when the plan has that claim. Empty when there are none. */
export function planCheckPointsOf(critique: WorkflowCritique | undefined, plan: PlanDocument | undefined, policy?: Pick<WorkflowCheckPolicy, "doubted" | "trustedDoubtedIds">): PlanCheckPoint[] {
  if (critique === undefined || critiqueIsOfEarlierVersion(critique)) return [];
  const points = critique.critiques.at(-1)?.points ?? [];
  const ordered = [...points.filter((point) => point.severity === "blocking"), ...points.filter((point) => point.severity === "note")];
  // D3: a point about a check the plan check doubted is said in the one sentence every surface uses (web, Slack, Linear): the check runs, and counts as proof only if a person trusts it.
  const doubts = new Map((policy?.doubted ?? []).map((entry) => [entry.checkId, entry] as const));
  const trusted = new Set(policy?.trustedDoubtedIds ?? []);
  const claims = new Map(plan === undefined ? [] : claimsDepthFirst(plan.claims).map((claim) => [claim.id, claim.text] as const));
  return ordered.slice(0, PLAN_CARD_POINTS_MAX).flatMap((point) => {
    // Words about a command's syntax never reach the card: they stay behind `details` (G1205-218).
    // A record that says which points it is made of (`doubt-points.ts`) speaks for those alone, each in its own words.
    const entry = point.checkId !== undefined ? doubts.get(point.checkId) : undefined;
    const made = entry === undefined ? undefined : isMadeOfPoint(entry, points.indexOf(point));
    const doubt = entry === undefined || made === false ? undefined : made === true ? { ...entry, text: point.text } : entry;
    const { text, details } = doubt === undefined ? plainPointOf(point.text, 300, { aboutCheck: point.checkId !== undefined }) : doubtedPointOf(doubt, trusted.has(doubt.checkId));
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
