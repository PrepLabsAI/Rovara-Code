// ONE-PLAN 1210 (PLAN.md 6 and M4/M6a): a failed check that fails only on tests that already failed on the unchanged code is "failing before, unchanged": it does not stop the task, does not start auto-fix, and the proof says it proves
// nothing (a failing check proves no requirement). The rule is exact and fails closed:
//   - the check's own run on the unchanged code also failed (the worker's `before`) and the worker read it as the same failure (`class: already_failing`; a `regression` is never excused here),
//   - the runner printed the failing test ids this run (`failingTestIdsFromOutput`; no ids, no exemption),
//   - EVERY one of those ids is in the stored baseline for this check (the nightly's failing set, or a maintainer's mark for this check): one id that is not there is a new failure and the check stops the task as it did before. A baseline
//     id that now passes is fine (fewer failures than before),
//   - the plan did not say the check should fail on the unchanged code (`expectOnBase: "fail"`: it tests the new behaviour, so its failure is the change's).
// With no stored baseline (the switch off, no usable nightly) nothing is excused: the failure keeps today's words and asks the owner.
import { failingTestIdsFromOutput, type CheckEntry } from "@agentx/contracts";
import type { KnownFailingEntry } from "../proof/verification-result.js";
import type { RecordedCheckResult } from "./check-results.js";

/** The ids the stored baseline holds for one check: the nightly's failing tests count for every check; a mark counts for the check it was made for. */
export function baselineIdsFor(checkId: string, baseline: readonly KnownFailingEntry[]): Set<string> {
  return new Set(baseline.flatMap((entry) => (typeof entry === "string" ? [entry] : entry.checkId === checkId ? [entry.name] : [])));
}

/** Whether a failed check's result is the unchanged old failures of the stored baseline (see the top of the file). */
export function failsOnlyAsBefore(result: RecordedCheckResult, entry: Pick<CheckEntry, "before" | "after" | "class" | "output"> | undefined, baseline: readonly KnownFailingEntry[], mustFailBefore: boolean): boolean {
  if (result.status !== "FAILED" || result.alreadyFailing === true || result.broken === true || result.programNotFound === true || result.neverStarted === true || mustFailBefore) return false;
  if (entry === undefined || entry.before !== "failed" || entry.after !== "failed" || entry.class !== "already_failing" || baseline.length === 0) return false;
  const ids = failingTestIdsFromOutput(entry.output);
  if (ids === undefined) return false;
  const known = baselineIdsFor(result.checkId, baseline);
  return ids.every((id) => known.has(id));
}

/** The results with the checks that fail only as they failed before marked `alreadyFailing` (which the workflow already reads as "not this change's failure": it does not block). Pure. */
export function withFailingBeforeUnchanged(results: readonly RecordedCheckResult[], entries: readonly CheckEntry[], baseline: readonly KnownFailingEntry[], mustFailBefore: ReadonlySet<string>): RecordedCheckResult[] {
  return results.map((result, index) => (
    failsOnlyAsBefore(result, entries.find((entry) => entry.id === `readiness:${String(index)}`), baseline, mustFailBefore.has(result.checkId)) ? { ...result, alreadyFailing: true as const } : result
  ));
}
