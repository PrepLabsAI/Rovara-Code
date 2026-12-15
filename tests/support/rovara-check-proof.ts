// The proof input of the "Rovara" Check in tests: the merge standing the card and the door read (`RovaraCheckInput["proof"]`, kind "standing"), built without a proof record.
import type { MergeProofState, RovaraCheckInput } from "../../packages/contracts/src/index.js";

export type StandingProof = Extract<RovaraCheckInput["proof"], { kind: "standing" }>;
type Counts = { total: number; proven: number; couldNotCheck?: number; failed?: number; failedChecks?: number; noResultChecks?: number; detailsNotProven?: number };

export const standing = (state: MergeProofState, counts: Counts): StandingProof => ({
  kind: "standing", state,
  counts: { couldNotCheck: 0, failed: 0, failedChecks: 0, noResultChecks: 0, ...counts },
});
/** Every behaviour proven: the card reads Ready to merge. */
export const PROVEN_6_OF_6 = standing("proven", { total: 6, proven: 6 });
