// Batch C C1: the stored standings of one pull request as the card reads them (`readTaskStandings`), built from the facts the sweep would have computed them from, for tests of the surfaces that show a merge ask.
import type { ProofSummary } from "../../packages/contracts/src/index.js";
import { computeMergeStanding, type MergeStandingFacts, type TaskStandings } from "../../packages/broker/src/core/merge/index.js";

/** The standing of a head whose facts are those of a waiting, ready, judged task with passing CI, except what `facts` changes; its Check is treated as confirmed. Undefined where the facts give no standing (a proof not read). */
export function storedStandingsOf(proof: ProofSummary, facts: Partial<MergeStandingFacts> = {}): TaskStandings {
  const standing = computeMergeStanding({ proof: { kind: "summary", summary: proof }, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", ...facts });
  if (standing === undefined) throw new Error("these facts give no standing");
  return { standings: [{ repositoryId: "app", number: 1, standing: { ...standing, at: 1 }, checkConfirmed: true, firstSeenAtMs: 1 }], complete: true, open: 1 };
}
