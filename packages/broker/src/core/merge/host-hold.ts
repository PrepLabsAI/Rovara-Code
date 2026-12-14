// What the code host's OWN merge rules say about a pull request (the defect: a card said "Ready to merge" with a blue Merge for a pull request GitHub refuses, and the refusal only showed after the press).
//
// Read from the host's merge state with the checks and reviews tracking already counted, kept on the tracking item (`hostHold`, per head: the item is rewritten when it changes, and a webhook wakes the pass), so the task view, a list row,
// Slack and Linear never ask GitHub again for it. Rovara never works around a host rule: this only says what is true, so the merge card does not offer a Merge the host will refuse.
//
// What each state means (GitHub's `mergeable_state` in Rovara's words, `ChangeRequestStatus.mergeableState`):
//   - `clean` and `unstable` (a check that is not required fails): the host's rules hold nothing.
//   - `behind`, `conflicted` and `draft`: other gates of Rovara's own judge them (the branch is brought up to date, the conflict fixed, the draft marked ready), so the host's rules are not what holds it here.
//   - `unknown`: the host has not said yet (GitHub computes it lazily). NEVER read as clear.
//   - `blocked`: a rule holds it. Required checks not passed say so; else, with nobody who counts having approved, a required approving review (GitHub's own `REVIEW_REQUIRED`); else a rule Rovara cannot name.
import type { ChangeRequestStatus, MergeHostHoldState, MergeTrackingItem } from "@agentx/contracts";

/** How long after a read that said `unknown` the pull request is read again (GitHub answers within seconds after it has computed the state). */
export const HOST_UNKNOWN_RECHECK_MS = 30_000;

/** The reviews' reading and the CI reading the tracking pass already holds. */
export interface HostHoldInputs {
  review: MergeTrackingItem["review"];
  ci: MergeTrackingItem["ci"];
}

/** The host's hold on one pull request. A pull request that is not open holds nothing here (the readiness refuses it on its own). */
export function readHostHold(status: Pick<ChangeRequestStatus, "state" | "mergeableState">, input: HostHoldInputs): MergeHostHoldState {
  if (status.state !== "open") return "clear";
  switch (status.mergeableState) {
    case "clean":
    case "unstable":
    case "behind":
    case "conflicted":
    case "draft":
      return "clear";
    case "blocked":
      if (input.ci === "pending" || input.ci === "failing" || input.ci === "required_missing" || input.ci === "unreadable") return "checks_pending";
      return input.review === "not_requested" || input.review === "requested" ? "needs_review" : "blocked";
    case "unknown":
      return "unknown";
    default:
      // A state added later, or one this code does not know: never clear.
      return "unknown";
  }
}

/** What to add to the pass's recheck time: the sooner of the one it has and, while the host has not said, half a minute from now (a whole sweep is not waited for a card that says "not ready" for that reason). Nothing when the host said. */
export function hostRecheck(current: number | undefined, hold: MergeHostHoldState | undefined, state: ChangeRequestStatus["state"], now: number): { recheckAt?: number } {
  return hold === "unknown" && state === "open" ? { recheckAt: Math.min(current ?? Number.POSITIVE_INFINITY, now + HOST_UNKNOWN_RECHECK_MS) } : {};
}
