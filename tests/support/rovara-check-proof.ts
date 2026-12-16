// The proof input of the "Rovara" Check in tests: the merge standing the card and the door read (`RovaraCheckInput["proof"]`, kind "standing"), built without a proof record.
import { createHash } from "node:crypto";
import { rovaraCheckOf, type MergeProofState, type RovaraCheckInput } from "../../packages/contracts/src/index.js";
import { checkInputOf, type MergeStanding } from "../../packages/broker/src/core/merge/merge-standing.js";

export type StandingProof = Extract<RovaraCheckInput["proof"], { kind: "standing" }>;
type Counts = { total: number; proven: number; couldNotCheck?: number; failed?: number; failedChecks?: number; noResultChecks?: number; detailsNotProven?: number };

export const standing = (state: MergeProofState, counts: Counts): StandingProof => ({
  kind: "standing", state,
  counts: { couldNotCheck: 0, failed: 0, failedChecks: 0, noResultChecks: 0, ...counts },
});
/** Every behaviour proven: the card reads Ready to merge. */
export const PROVEN_6_OF_6 = standing("proven", { total: 6, proven: 6 });

/**
 * Batch A L1: a head's merge standing for a test of the Check's projection, from the proof standing the Check shows and the other facts of the colour. `ready` is read off the Check's own table, as `computeMergeStanding` does.
 */
export function headStanding(proof: StandingProof, over: { ci?: RovaraCheckInput["ci"]; ciMode?: RovaraCheckInput["ciMode"]; judged?: boolean; problem?: RovaraCheckInput["problem"]; fullSuite?: RovaraCheckInput["fullSuite"]; agentRerun?: "failed" | "partly" | undefined } = {}): MergeStanding {
  const check = { ci: over.ci ?? "passing", ciMode: over.ciMode ?? "their_ci_fix", fullSuite: over.fullSuite ?? "not_needed", ...(over.problem === undefined ? {} : { problem: over.problem }), ...(over.agentRerun === undefined ? {} : { agentRerun: over.agentRerun }) } as MergeStanding["check"];
  const judged = over.judged ?? true;
  const draft = { proof, judged, ready: false, check, digest: "" };
  const ready = judged && rovaraCheckOf(checkInputOf(draft, { firstSeenAtMs: 0, nowMs: 0 })).conclusion === "success";
  return { ...draft, ready, digest: createHash("sha256").update(JSON.stringify([proof, judged, ready, check])).digest("hex") };
}
