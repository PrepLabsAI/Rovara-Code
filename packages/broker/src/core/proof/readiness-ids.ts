// FX3 item 1, FX4 item 2: the worker numbers the project checks it runs `readiness:<index>` (in the order of the task's selected checks), and the broker records the check results in that same order. This is the ONE mapping from
// the worker's ids to the plan's check ids (`required-1`, `proposed-3`), shared by every reader of the evidence pack or the test proof, and it fails closed: a pack that does not name exactly the recorded checks, an id that is not a
// canonical `readiness:<index>`, an index past the recorded checks or an id named twice maps nothing at all. A leaf module (type imports only) so the classifier, the testing view and the proof record can all use it.
import type { WorkflowSnapshot } from "@agentx/contracts";

const READINESS_ID = /^readiness:(0|[1-9]\d{0,5})$/u;

/**
 * The check a test-proof item is about. The worker numbers the project checks it runs `readiness:<index>`, in the order of the task's selected checks at the time (required, proposed, selected optional), and
 * the broker records the check results in that same order. The index is read through those recorded results, not through the policy as it is now: a verification retry can change the selection and keep the results. An id
 * that is not exactly `readiness:` and a canonical index, or whose index is past the recorded checks, is about no check: undefined, never matched to one by accident.
 */
export function checkIdOfProofItem(itemCheckId: string, recordedCheckIds: readonly string[] | undefined): string | undefined {
  const index = READINESS_ID.exec(itemCheckId)?.[1];
  return index === undefined ? undefined : recordedCheckIds?.[Number(index)];
}

/** Whether the checks a worker wrote (a proof's items, a kept pack's checks) are the recorded results' checks: for n recorded results it names `readiness:0` to `readiness:<n-1>`, no more and no fewer. */
export function readinessIdsMatch(ids: readonly string[], recordedCheckIds: readonly string[] | undefined): boolean {
  if (recordedCheckIds === undefined || recordedCheckIds.length === 0) return false;
  const indexes = new Set<number>();
  for (const id of ids) {
    const index = READINESS_ID.exec(id)?.[1];
    if (index !== undefined) indexes.add(Number(index));
  }
  return indexes.size === recordedCheckIds.length && [...indexes].every((index) => index < recordedCheckIds.length);
}

/**
 * FX4 item 2: the pack's check ids mapped to the plan's check ids, or undefined, WHOLE, unless every one of them maps. A pack for other results (a different number of checks), a pack keyed by plan ids, a check named twice,
 * an id that maps to no recorded check, or two ids that map to the same recorded check all give undefined: a reader that gets undefined reads no report for any check, never a guess, so nothing it decides can excuse a failure.
 */
export function planIdsOfPackChecks(packCheckIds: readonly string[], recordedCheckIds: readonly string[] | undefined): ReadonlyMap<string, string> | undefined {
  if (new Set(packCheckIds).size !== packCheckIds.length || !readinessIdsMatch(packCheckIds, recordedCheckIds)) return undefined;
  const mapped = new Map<string, string>();
  for (const id of packCheckIds) {
    const planId = checkIdOfProofItem(id, recordedCheckIds);
    if (planId === undefined) return undefined;
    mapped.set(id, planId);
  }
  return new Set(mapped.values()).size === mapped.size ? mapped : undefined;
}

/** The pack's check ids mapped through the check results recorded for the workflow's CURRENT code (none recorded, or recorded for other code: nothing maps). See `planIdsOfPackChecks`. */
export function planIdsOfEvidence(workflow: Pick<WorkflowSnapshot, "candidate" | "verification">, checks: ReadonlyArray<{ checkId: string }> | undefined): ReadonlyMap<string, string> | undefined {
  const digest = workflow.candidate?.digest;
  const recorded = digest !== undefined && workflow.verification?.candidateDigest === digest ? workflow.verification.results.map((result) => result.checkId) : undefined;
  return planIdsOfPackChecks((checks ?? []).map((check) => check.checkId), recorded);
}
