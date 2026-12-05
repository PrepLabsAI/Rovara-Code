// G1204-168: why a pull request is still a draft, in words that say what is true and what comes next, and whether the person may mark it ready for review from the task page.
//
// A pull request Rovara opens is ALWAYS a draft (publish.ts: a person merges). Rovara takes it out of draft itself once its conditions hold (merge-tracking.ts `assessReady`): the checks pass, or there is no CI and its
// short wait to find that out is over, on a head Rovara pushed, with the project's autonomy allowing it and nothing holding it. Until then the merge card used to say only "The pull request is still a draft." (beta walk,
// 4 December: a repository with no CI, five minutes of that sentence with Merge locked and nothing to do).
//
// This module only READS what tracking stored on the item (and the proof hold's record): it decides nothing about whether Rovara marks the pull request ready. Marking it ready is a write that Rovara can already make; it
// never merges. A person's press (the task's owner, or anyone who may merge it) is `markReadyAsPerson` (mark-ready.ts), at any autonomy, like "Update now"; it is offered unless GitHub already refused it for this head
// (the same press would fail again) or the checks are failing and Rovara is working on them.
import { MERGE_NOT_READY_MESSAGES as M, proofHoldLine, type MergeTrackingItem, type ProofHoldReason } from "@agentx/contracts";

export const DRAFT_REASON_CODES = ["held", "proof_held", "checks_failing", "checks_running", "settling", "checks_unreadable", "required_missing", "own_checks"] as const;
export type DraftReasonCode = (typeof DRAFT_REASON_CODES)[number];

export interface DraftState {
  code: DraftReasonCode;
  /** The plain reason and the next step (the contract's own sentences, so a client shows them as sent). */
  words: string;
  /** Whether the person may mark the pull request ready for review now, and, when not, why (said as the next step). */
  markReady: { offered: true } | { offered: false; why: string };
}

/** The held-for-proof facts a caller read for the head (`readProofHold`): the reasons it holds, and whether a person already overrode it. */
export interface ProofHoldFacts { holds: boolean; overridden: boolean; reasons: readonly ProofHoldReason[] }

const OFFERED = { offered: true } as const;
const NOT_WHILE_FAILING = "Rovara is working on the failing checks; once they pass it marks the pull request ready.";
/** A draft held for the change proof is released by "mark ready anyway" (proof-hold.ts), the audited override that records who and why; this press never stands in for it. */
const PROOF_HELD = "Rovara is holding it because the change is not fully proven. Use \"Mark ready anyway\" on the task page, which records why.";
const GITHUB_REFUSED = "GitHub refused when Rovara tried; mark it ready on GitHub.";

type DraftFacts = Pick<MergeTrackingItem, "state" | "draft" | "ci" | "checksEverSeen" | "readyHold">;

/** Why this pull request is a draft, from what tracking stored. Undefined for a pull request that is not an open draft. A proof hold for this head, when the caller read one, comes before the general words. */
export function draftStateOf(item: DraftFacts, proof?: ProofHoldFacts): DraftState | undefined {
  const state = reasonOf(item, proof);
  // A head the change proof holds (and no one overrode) is released only by "Mark ready anyway", whatever else is also true of it (a hold of autonomy, checks re-running on the same head): this press never stands in for it.
  if (state === undefined || state.code === "proof_held" || proof === undefined || !proof.holds || proof.overridden) return state;
  return { ...state, markReady: { offered: false, why: PROOF_HELD } };
}

function reasonOf(item: DraftFacts, proof: ProofHoldFacts | undefined): DraftState | undefined {
  if (item.state !== "open" || !item.draft) return undefined;
  if (item.readyHold !== undefined) return { code: "held", words: M.readyHeld(item.readyHold), markReady: item.readyHold.reason === "mark_ready_refused" ? { offered: false, why: GITHUB_REFUSED } : OFFERED };
  if (item.ci === "failing") return { code: "checks_failing", words: M.draftChecksFailing, markReady: { offered: false, why: NOT_WHILE_FAILING } };
  if (item.ci === "unreadable") return { code: "checks_unreadable", words: M.ciNotReadable, markReady: OFFERED };
  if (item.ci === "required_missing") return { code: "required_missing", words: M.requiredMissing, markReady: OFFERED };
  if (item.ci === "pending") return item.checksEverSeen ? { code: "checks_running", words: M.draftChecksRunning, markReady: OFFERED } : { code: "settling", words: M.draftSettling, markReady: OFFERED };
  if (proof !== undefined && proof.holds && !proof.overridden) return { code: "proof_held", words: M.draftProofHeld(proofHoldLine(proof.reasons)), markReady: { offered: false, why: PROOF_HELD } };
  return { code: "own_checks", words: item.ci === "none" ? M.draftNoCi : M.draftOwnChecks, markReady: OFFERED };
}
