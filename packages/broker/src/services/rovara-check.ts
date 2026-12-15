// L4-RC: the "Rovara" Check is on for everyone (owner decision 2026-11-17: the pull request redesign rolls out with no switch). A host asks for the Check by passing this source to the merge tracking service
// as `summaryCheck` (the service adds the verdict source, `createMergeTrackingService`). The gate is open for every task; nothing else is decided here:
//   - the Check's status, conclusion and words are the contracts' `rovaraCheckOf` table and nothing more (a Rovara problem or a check that did not run is neutral; only a failed full suite is a failure);
//   - the Check is never made a *required* check by Rovara: it is the customer's branch rule that decides whether a failed Rovara Check blocks a merge (as the table's own comment says), and Rovara never sets one;
//   - it is written only through the code host the task's repository record names, for the task's own company (the tracking pass is built per company; the hosted code host serves a company's own repositories only);
//   - an install whose GitHub App has not been given the Checks permission refuses the token: the host answers `no_permission`, no Check is written, the pass goes on, and the write is asked again only after an hour.
import { ROVARA_PROOF_UNREAD, rovaraProofOf } from "@agentx/contracts";
import { proofCountAwaitsFileList, proofSummaryOfTask, taskHasProofRecord } from "../core/build-step/requirement-proof.js";
import type { SummaryCheckSource } from "../core/merge/summary-check.js";
import type { MergeTask } from "../core/merge/seams.js";
import { growthOwedFor, mergeHostHoldOf, mergeNoCiOf, pullRequestReadyOf } from "../core/task-view/index.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask } from "../core/task-flow/reads.js";

export interface RovaraCheckSourceOptions {
  /** Where the Check's "Details" opens: the task's signed-in page (only an https address is used). Absent: the Check has no link. */
  detailsUrl?: (task: MergeTask) => string | undefined;
}

/** The `summaryCheck` option of a host that turns the Check on for every task. */
export function rovaraCheckSource(options: RovaraCheckSourceOptions = {}): SummaryCheckSource {
  return { enabled: () => true, ...(options.detailsUrl === undefined ? {} : { detailsUrl: options.detailsUrl }) };
}

/**
 * The merge standing of a head's proof, read the way the merge card and the door read it: this company's task, its proof record (`proofSummaryOfTask`), whether the repository has no CI (`mergeNoCiOf`), whether the code host's own rules hold the pull request (`mergeHostHoldOf`), whether the card reads the pull requests as ready right now (`pullRequestReadyOf`), and the count held for the code host's
 * list of changed files (the card then says the proof is not read), then `rovaraProofOf` over `mergeProofStateOf`. Another company's task, a closed one and a proof that cannot be read are never proven (the Check is neutral). Never throws.
 */
export function createProofStandingSource(flow: TaskFlowDeps): NonNullable<SummaryCheckSource["proofStanding"]> {
  return async (input) => {
    try {
      if (input.task.orgId !== flow.companyId) return ROVARA_PROOF_UNREAD;
      const task = await readTask(flow, input.task.taskId);
      if (task === undefined || task.companyId !== flow.companyId) return ROVARA_PROOF_UNREAD;
      const workflow = task.workflow;
      if (!taskHasProofRecord(workflow)) return rovaraProofOf(undefined, { noRecord: true });
      if (await proofCountAwaitsFileList(flow, task, workflow)) return rovaraProofOf(undefined);
      const proof = await proofSummaryOfTask(flow, task, workflow);
      // A read that fails throws to the catch below: never read as "has CI" or "nothing held" (the door's own reads throw, so the press refuses).
      const noCi = (await mergeNoCiOf(flow.store, flow.companyId, task)).noCi === true;
      const hostHold = (await mergeHostHoldOf(flow.store, flow.companyId, task)) !== undefined;
      // The card's own live reading of the pull requests (`readyToMerge`: open, not a draft, CI, reviews approved or not asked, no conflict, Rovara's head), never the "was once marked ready" stamp (`readyAt`): anything but a clear yes is not ready.
      // A change that grew and still owes the higher level's reviews on this head (`growthOwedFor`: the card says "running the standard checks", Merge refuses) is not ready either: the Check is green only where the card says Ready
      // (beta 2026-12-15 E2E-1215b: `readyAt` and the pull requests' own reading ignore those reviews, so a proven head could turn the Check green while the card still held it).
      const notReady = (await pullRequestReadyOf(flow.store, flow.companyId, task)) !== true || (await growthOwedFor(flow.store, flow.companyId, task)) !== undefined;
      return rovaraProofOf(proof, { noCi, hostHold, notReady });
    } catch {
      return ROVARA_PROOF_UNREAD;
    }
  };
}

/** The host's source with what the merge tracking service adds: the verdict (the description's words) and the proof's merge standing (the Check's colour), unless the host gives its own. */
export function summaryCheckOf(source: SummaryCheckSource, flow: TaskFlowDeps, verdictSource: NonNullable<SummaryCheckSource["verdict"]>): SummaryCheckSource {
  return { ...source, verdict: source.verdict ?? verdictSource, proofStanding: source.proofStanding ?? createProofStandingSource(flow) };
}
