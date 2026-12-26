// L4-RC: the "Rovara" Check is on for everyone (owner decision 2026-11-17: the pull request redesign rolls out with no switch). A host asks for the Check by passing this source to the merge tracking service
// as `summaryCheck` (the service adds the verdict source, `createMergeTrackingService`). The gate is open for every task; nothing else is decided here:
//   - the Check's status, conclusion and words are the contracts' `rovaraCheckOf` table and nothing more (a Rovara problem or a check that did not run is neutral; only a failed full suite is a failure);
//   - the Check is never made a *required* check by Rovara: it is the customer's branch rule that decides whether a failed Rovara Check blocks a merge (as the table's own comment says), and Rovara never sets one;
//   - it is written only through the code host the task's repository record names, for the task's own company (the tracking pass is built per company; the hosted code host serves a company's own repositories only);
//   - an install whose GitHub App has not been given the Checks permission refuses the token: the host answers `no_permission`, no Check is written, the pass goes on, and the write is asked again only after an hour;
//   - its colour is the head's stored merge standing (core/merge/merge-standing.ts), computed once by the pass from the facts read here.
import { proofBaselineKeyOf, proofCountAwaitsFileList, readProofOfTask, taskHasProofRecord } from "../core/build-step/requirement-proof.js";
import { finalProofOf, proofInputsKeyOf, readStoredProof, storeFinalProof } from "../core/merge/proof-store.js";
import type { SummaryCheckSource } from "../core/merge/summary-check.js";
import type { StandingTaskFacts } from "../core/merge/merge-tracking.js";
import type { MergeTask } from "../core/merge/seams.js";
import { growthOwedFor, mergeHostHoldOf, mergeNoCiOf, pullRequestMergeableOf, trackedOnce } from "../core/task-view/index.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask } from "../core/task-flow/reads.js";
import { log } from "../core/task-flow/support.js";
import { TEST_REVIEW_CLAIM_STALE_MS, testReviewClaimKey } from "../core/build-step/test-review-run.js";
import { taskHasEnded } from "../core/proof/review-owed.js";
import { workspaceKeys } from "../core/task-flow/workspace-location.js";

export interface RovaraCheckSourceOptions {
  /** Where the Check's "Details" opens: the task's signed-in page (only an https address is used). Absent: the Check has no link. */
  detailsUrl?: (task: MergeTask) => string | undefined;
}

/** The `summaryCheck` option of a host that turns the Check on for every task. */
export function rovaraCheckSource(options: RovaraCheckSourceOptions = {}): SummaryCheckSource {
  return { enabled: () => true, ...(options.detailsUrl === undefined ? {} : { detailsUrl: options.detailsUrl }) };
}

/**
 * Batch A L1: the task-wide facts of a head's merge standing, read once per pull request pass through the SAME readers the merge card uses (no copy of their rules here): the proof record (`proofSummaryOfTask`; a count held
 * for the code host's list of changed files is not read yet), the pull requests' own reading (`pullRequestMergeableOf`), a grown change's owed reviews (`growthOwedFor`), no CI (`mergeNoCiOf`) and the code host's own hold
 * (`mergeHostHoldOf`), over ONE read of the tracking items. The task record is the row's (`readTask`: the sweep's one read of it). Another company's task, and any read that fails, are `unread`: no answer, never a guess.
 */
export function createStandingFactsSource(flow: TaskFlowDeps): (task: MergeTask) => Promise<StandingTaskFacts> {
  const unread: StandingTaskFacts = { proof: { kind: "unread" }, pullRequestsReady: false, growthOwed: true, noCi: false, unreadAll: true };
  return async (input) => {
    if (input.orgId !== flow.companyId) return unread;
    const task = await readTask(flow, input.taskId);
    if (task === undefined || task.companyId !== flow.companyId) return unread;
    const workflow = task.workflow;
    const tracked = trackedOnce(flow.store, flow.companyId, task);
    const [pullRequestsReady, growthOwed, noCi, hostHold] = await Promise.all([pullRequestMergeableOf(flow.store, flow.companyId, task, tracked), growthOwedFor(flow.store, flow.companyId, task, tracked), mergeNoCiOf(flow.store, flow.companyId, task, tracked), mergeHostHoldOf(flow.store, flow.companyId, task, tracked)]);
    const facts = { pullRequestsReady: pullRequestsReady === true, growthOwed: growthOwed !== undefined, noCi: noCi.noCi === true, ...(hostHold === undefined ? {} : { hostHold: hostHold.hostHold }) };
    if (workflow === undefined || !taskHasProofRecord(workflow)) return { ...facts, proof: { kind: "no_record" } };
    // Batch C C1: a final summary stored for this code and these inputs is read from there (one record, not about ten reads). Otherwise the proof is read ALL OR NOTHING (`readProofOfTask`): any part that could not be
    // read is the proof unread (no answer, the stored standing stays), never a record with fewer proven rows. A proof read that fails is the proof unread, not every fact: what was read still withdraws a stored Ready (`demotedStanding`).
    const candidateDigest = workflow.candidate?.digest;
    const nowMs = (flow.now?.() ?? new Date()).getTime();
    // The baseline the failed checks are read against is part of the key (a mark removed is another proof at once); where it cannot be read, nothing is read from or kept in the store.
    const baselineKey = await proofBaselineKeyOf(flow, task, workflow);
    const inputsKey = proofInputsKeyOf(workflow, baselineKey ?? "");
    const stored = await readKeptProof(flow, task.taskId, { candidateDigest, baselineKey, inputsKey, nowMs });
    if (stored !== undefined) return { ...facts, proof: { kind: "summary", summary: stored } };
    try {
      if (await proofCountAwaitsFileList(flow, task, workflow)) return { ...facts, proof: { kind: "count_held" } };
      const read = await readProofOfTask(flow, task, workflow);
      if (read.kind !== "read") return { ...facts, proof: { kind: "unread" } };
      if (candidateDigest !== undefined && baselineKey !== undefined) await keepFinalProof(flow, task, { candidateDigest, inputsKey, nowMs }, read.summary);
      return { ...facts, proof: { kind: "summary", summary: read.summary } };
    } catch {
      return { ...facts, proof: { kind: "unread" } };
    }
  };
}

/** The final proof kept for this code and these inputs; none where the candidate or the baseline is not known (nothing is read from the store then). */
async function readKeptProof(flow: TaskFlowDeps, taskId: string, keys: { candidateDigest: string | undefined; baselineKey: string | undefined; inputsKey: string; nowMs: number }): ReturnType<typeof readStoredProof> {
  const { candidateDigest, baselineKey, inputsKey, nowMs } = keys;
  if (candidateDigest === undefined || baselineKey === undefined) return undefined;
  return await readStoredProof(flow.store, { orgId: flow.companyId, taskId, candidateDigest, inputsKey, nowMs });
}

/** A proof read whole and final for this code and these inputs is kept in the store, so the next pass reads one record (`storeFinalProof`); a write the store refused is logged and changes nothing else. */
async function keepFinalProof(flow: TaskFlowDeps, task: NonNullable<Awaited<ReturnType<typeof readTask>>>, keys: { candidateDigest: string; inputsKey: string; nowMs: number }, summary: Parameters<typeof finalProofOf>[0]): Promise<void> {
  const workflow = task.workflow;
  const taskWaits = task.closedAt === undefined && task.releasedAt === undefined && workflow?.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING";
  if (!finalProofOf(summary, { taskWaits })) return;
  // OP-MUSTFIX 1225 (L1): a task with a pull request ended reads a review it never asked as "Couldn't check", and that review may be in flight right now: its answer is about to land, and a copy made now would keep saying
  // "Couldn't check" for up to `STORED_PROOF_MAX_AGE_MS` after it does. The claim is read only here, when a copy is about to be made, and only for such a task: no read is added to the pass that reads a copy back.
  if (workflow !== undefined && taskHasEnded(task, workflow) && await reviewCallInFlight(flow, task, keys.candidateDigest)) return;
  if (!await storeFinalProof(flow.store, { orgId: flow.companyId, taskId: task.taskId, ...keys, summary })) log(flow, { event: "merge_standing.proof_not_stored", taskId: task.taskId });
}

/** Whether a review claim stands for this code (a call in flight; one older than its own limit was left by an asker that stopped and does not count). A read that fails counts as one: nothing is kept blind. */
async function reviewCallInFlight(flow: TaskFlowDeps, task: { workspaceId: string }, candidateDigest: string): Promise<boolean> {
  try {
    const prefix = testReviewClaimKey((await workspaceKeys(flow, task.workspaceId)).workspaceKey, candidateDigest, "");
    const nowMs = (flow.now?.() ?? new Date()).getTime();
    // A claim older than its own limit was left by an asker that stopped (the next asker takes it): it holds nothing, so it does not hold the copy back for as long as the store keeps it.
    return (await flow.store.query({ pk: prefix.pk, sk: { op: "beginsWith", prefix: prefix.sk } })).items.some((claim) => typeof claim["claimedAt"] !== "number" || nowMs - claim["claimedAt"] < TEST_REVIEW_CLAIM_STALE_MS);
  } catch {
    return true;
  }
}

/** The host's source with what the merge tracking service adds: the verdict (the description's words), unless the host gives its own. */
export function summaryCheckOf(source: SummaryCheckSource, verdictSource: NonNullable<SummaryCheckSource["verdict"]>): SummaryCheckSource {
  return { ...source, verdict: source.verdict ?? verdictSource };
}
