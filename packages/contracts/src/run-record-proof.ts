import type { ScenarioProofResult } from "./scenario-proof.js";

/**
 * The proof rule for a requirement that asks for a PROCESS ("the whole test suite is run and reported", `isProcessRequirement`), read from the task's own RUN RECORD (FALSE PROVEN 1213, trial 4 cell W7). A pure function.
 *
 * A test of the code never proves such a requirement: it does not run the process the requirement names. The run record can: it says whether the project's test suite was run for this task and what came of it.
 *  R1. The requirement asks for the project's TEST SUITE to be run (`isSuiteRunRequirement`), a run of the project's own whole suite is in the record (its verified check from Get ready, never a check the plan proposed, never a filtered
 *      run), every such run PASSED, its per-test report shows tests ran (or, only when there is no such report, the test runner's own summary line the broker read from the run's output: `testsRan`), and the change edits no file that sets up how the suite runs: shown by the run ("Proven: shown by the run").
 *  R2. A run is in the record and one FAILED: not proven. A run that failed the same way before the change is not proven too, and says so ("ran and failed, as it already did"), never "could not run".
 *  R3. A run is in the record but could not run (a missing secret, a service that did not start, a command that was not found): couldn't check.
 *  R4. A run passed but Rovara cannot confirm it was the whole suite, unchanged: the change edits a file that sets up how the suite runs (package.json, a test config), the change's files are not known, or neither its report nor the runner's summary line shows a test
 *      ran (a script that only exits 0): couldn't check.
 *  R5. No run of the suite is in the record: couldn't check. Nothing shows the process happened.
 *  R6. The requirement is a process the run of the suite does not show ("investigate why the build is slow", "tell me which tests fail", "run the linter and report"): couldn't check, whatever ran.
 * The weakest run wins, like every other kind.
 */
export const RUN_RECORD_REASONS = ["run_passed", "run_failed", "run_failed_before", "run_not_run", "run_setup_changed", "run_setup_unknown", "run_no_tests_shown", "run_not_recorded", "run_not_shown"] as const;
export type RunRecordReason = (typeof RUN_RECORD_REASONS)[number];

/** The fixed sentences. Plain words with no check output, command or requirement text in them. */
export const RUN_RECORD_WORDS: Readonly<Record<RunRecordReason, string>> = {
  run_passed: "Shown by the run: the project's whole test suite ran and passed",
  run_failed: "Not proven: the test suite ran and failed, so the run shows a failure, not a clean result",
  run_failed_before: "Not proven: the test suite ran and failed, as it already did before this change",
  run_not_run: "Couldn't check: the test suite could not run, so the run does not show it",
  run_setup_changed: "Couldn't check: the change edits a file that sets up how the test suite runs, so the run may not be the project's whole suite",
  run_setup_unknown: "Couldn't check: the change's files are not known, so Rovara cannot confirm the run was the project's whole suite",
  run_no_tests_shown: "Couldn't check: the test suite's run passed, but no report of it shows any test ran",
  run_not_recorded: "Couldn't check: this asks for something to be run and reported, and the run record has no run of the project's whole test suite",
  run_not_shown: "Couldn't check: this asks for something to be done and told that a run of the test suite does not show",
};

/** How one run of the project's whole test suite stands in the task's run record. */
export type RunRecordState = "passed" | "failed" | "failed_before" | "not_run" | "setup_changed" | "setup_unknown" | "no_tests_shown";

export interface RunRecordClaim {
  claimId: string;
  /** The requirement asks for the project's test suite to be run (`isSuiteRunRequirement`): only then can the run show it. False: a process the run does not show (R6). */
  suiteRun: boolean;
  /** Every run of the project's whole test suite the record holds for the task, as it stands (empty: none was recorded). */
  runs: readonly RunRecordState[];
}

export interface RunRecordVerdict { claimId: string; result: ScenarioProofResult; reason: RunRecordReason }

/** Weakest first: the first state a claim's runs hold decides it. */
const ORDER: readonly [RunRecordState, ScenarioProofResult, RunRecordReason][] = [
  ["failed", "checked_not_proven", "run_failed"],
  ["failed_before", "checked_not_proven", "run_failed_before"],
  ["not_run", "could_not_check", "run_not_run"],
  ["setup_changed", "could_not_check", "run_setup_changed"],
  ["setup_unknown", "could_not_check", "run_setup_unknown"],
  ["no_tests_shown", "could_not_check", "run_no_tests_shown"],
];

/** One verdict per claim, in the order given. */
export function runRecordProofOf(claims: readonly RunRecordClaim[]): RunRecordVerdict[] {
  return claims.map((claim) => {
    const verdict = (result: ScenarioProofResult, reason: RunRecordReason): RunRecordVerdict => ({ claimId: claim.claimId, result, reason });
    if (claim.suiteRun !== true) return verdict("could_not_check", "run_not_shown");
    if (claim.runs.length === 0) return verdict("could_not_check", "run_not_recorded");
    for (const [state, result, reason] of ORDER) if (claim.runs.includes(state)) return verdict(result, reason);
    return claim.runs.every((state) => state === "passed") ? verdict("proven", "run_passed") : verdict("could_not_check", "run_not_run");
  });
}
