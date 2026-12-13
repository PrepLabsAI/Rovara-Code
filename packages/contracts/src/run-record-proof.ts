import type { ScenarioProofResult } from "./scenario-proof.js";

/**
 * The proof rule for a requirement that asks for a PROCESS ("the whole test suite is run and reported", `isProcessRequirement`), read from the task's own RUN RECORD (FALSE PROVEN 1213, trial 4 cell W7). A pure function.
 *
 * A test of the code never proves such a requirement: it does not run the process the requirement names. The run record can: it says whether the project's test suite was run for this task and what came of it.
 *  R1. A run of the suite is in the record and every such run PASSED: shown by the run ("Proven: shown by the run").
 *  R2. A run is in the record and one FAILED: not proven. The run happened and its failure is in the record, but "run and reported" is not a clean result, and the requirement never reads Proven beside a failing suite.
 *  R3. A run is in the record but could not run (a missing secret, a service that did not start, a command that was not found): couldn't check, with the run's own reason beside the check.
 *  R4. No run of the suite is in the record: couldn't check. Nothing shows the process happened.
 * The weakest run wins, like every other kind. A requirement that is a process but names no test run ("investigate why the build is slow") has no run to read and is R4.
 */
export const RUN_RECORD_REASONS = ["run_passed", "run_failed", "run_not_run", "run_not_recorded"] as const;
export type RunRecordReason = (typeof RUN_RECORD_REASONS)[number];

/** The fixed sentences. Plain words with no check output, command or requirement text in them. */
export const RUN_RECORD_WORDS: Readonly<Record<RunRecordReason, string>> = {
  run_passed: "Shown by the run: the test suite ran and passed",
  run_failed: "Not proven: the test suite ran and failed, so the run shows a failure, not a clean result",
  run_not_run: "Couldn't check: the test suite could not run, so the run does not show it",
  run_not_recorded: "Couldn't check: this asks for something to be run and reported, and the run record has no run of it",
};

/** How one run of the project's test suite stands in the task's run record. */
export type RunRecordState = "passed" | "failed" | "not_run";

export interface RunRecordClaim {
  claimId: string;
  /** Every run of the test suite the record holds for the task, as it stands (empty: none was recorded). */
  runs: readonly RunRecordState[];
}

export interface RunRecordVerdict { claimId: string; result: ScenarioProofResult; reason: RunRecordReason }

/** One verdict per claim, in the order given. */
export function runRecordProofOf(claims: readonly RunRecordClaim[]): RunRecordVerdict[] {
  return claims.map((claim) => {
    const verdict = (result: ScenarioProofResult, reason: RunRecordReason): RunRecordVerdict => ({ claimId: claim.claimId, result, reason });
    if (claim.runs.length === 0) return verdict("could_not_check", "run_not_recorded");
    if (claim.runs.includes("failed")) return verdict("checked_not_proven", "run_failed");
    if (claim.runs.includes("not_run")) return verdict("could_not_check", "run_not_run");
    return verdict("proven", "run_passed");
  });
}
