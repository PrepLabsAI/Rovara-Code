// TESTPROOF: does the change's new or changed test fail on the original code? The worker writes test-proof.json at the end of a
// CHECKS run; the broker reads it at publication and shows one or two lines in the pull request. Informational only: it never
// changes a check result, never blocks and never sends the work back.
import { z } from "zod";
import { TEST_ID_MAX } from "./test-id.js";

export const TEST_PROOF_ARTIFACT = "test-proof.json";

/**
 * proves_change: fails without the change and passes with it. `failed_on_old` (rules 3): the runner's own report shows the test RAN on the original code and failed; `needs_change_to_load` (rules 3): the test did not build or load on the
 * original code WHILE the original code's own tests ran green (the control run), so only the change's non-test files make it load; `assertion_failed_on_old` and `new_code_missing_on_old`: the same read from the output text, for a runner
 * with no report Rovara can read.
 * could_not_run_on_old: failed to load or compile on the original code (a missing file or symbol the change did not add, a file that does not parse) with no control run to tell why, the original code's own tests do not build or pass
 * here (`old_code_does_not_build`), or failed in a way AgentX could not tell.
 * does_not_prove: also passes on the original code (a warning).
 * not_checked: a timeout, a stop or an infrastructure fault, so nothing is known.
 * not_applicable: the check is not a test runner (a linter, a type check): it is neither counted nor warned about.
 */
export const TestProofVerdictSchema = z.enum(["proves_change", "could_not_run_on_old", "does_not_prove", "not_checked", "not_applicable"]);
export type TestProofVerdict = z.infer<typeof TestProofVerdictSchema>;

/** Fixed codes only: no command output or error text is ever stored here. */
export const TestProofReasonSchema = z.enum([
  "assertion_failed_on_old",
  "new_code_missing_on_old",
  "load_failure_on_old",
  "unrecognized_failure_on_old",
  "passed_on_old",
  "test_missing_on_old",
  "timed_out",
  "stopped",
  "budget",
  "infrastructure",
  "not_passed_on_new",
  "not_a_test_check",
  // ONE-PROOF-PATH P3 (rules 3): the language-free rule (worker `fails-without-change.ts`).
  "failed_on_old",
  "needs_change_to_load",
  "old_code_does_not_build",
  // Hotfix H2 (security review of PR #2261): the comparison ran in the work tree (no clean proof round could be made) while the candidate left out environment folders the coder made (worker `work-tree-proof-guard.ts`).
  "hidden_environment_in_work_tree",
]);
export type TestProofReason = z.infer<typeof TestProofReasonSchema>;

export const TestProofItemSchema = z.object({
  checkId: z.string().min(1).max(64),
  /** The check's label, redacted by the worker. */
  label: z.string().min(1).max(1_024),
  /** `check`: one verdict for the whole check. `test`: one per test, from a JUnit or JSON report the check already writes. */
  granularity: z.enum(["check", "test"]),
  /** The test's name, for a `test` item. */
  test: z.string().min(1).max(TEST_ID_MAX).optional(),
  verdict: TestProofVerdictSchema,
  reason: TestProofReasonSchema,
}).strict();
export type TestProofItem = z.infer<typeof TestProofItemSchema>;

/** The most test ids one check names as "ran before, not now" (the count says the rest). */
export const ABSENT_ON_NEW_MAX = 100;

/** Why a check's untouched tests could not be compared with the run on the original code. Fixed codes only. `no_report`: one of the two runs left no report of its own that can be read. `original_run_incomplete`: the run on the original code did not end (timed out, stopped). `original_run_truncated`: it looks cut short (collection errors, a stop-at-first-failure option, far fewer untouched tests than this code's run), so a missing test or a skip count would only be the cut. */
export const TestProofNotComparedReasonSchema = z.enum(["no_report", "original_run_incomplete", "original_run_truncated"]);
export type TestProofNotComparedReason = z.infer<typeof TestProofNotComparedReasonSchema>;

/**
 * TE-B3: what the run on the original code shows about a check's untouched tests, per COMPARED check (a check that was compared and shows nothing has zeros, so a reader can tell it from one that was not compared).
 * `skippedBefore` and `skippedAfter` are the skips among tests the change did not touch (original code, this code); `absentOnNew` names tests that ran on the original code and are not in this code's report (at most
 * `ABSENT_ON_NEW_MAX`, as test ids), and `absentOnNewCount` is how many there are in all. Facts only: the broker words them.
 * The WRITER's schema is strict. The READER (`TestProofSchema`) strips what it does not know and drops a weakening part it cannot read, so a broker ships the reader before any worker writes the part.
 */
const weakeningShape = {
  checkId: z.string().min(1).max(64),
  skippedBefore: z.number().int().min(0).max(100_000_000),
  skippedAfter: z.number().int().min(0).max(100_000_000),
  absentOnNew: z.array(z.string().min(1).max(TEST_ID_MAX)).max(ABSENT_ON_NEW_MAX),
  absentOnNewCount: z.number().int().min(0).max(100_000_000),
};
const countCheck = (item: { absentOnNew: unknown[]; absentOnNewCount: number }) => item.absentOnNewCount >= item.absentOnNew.length;
export const TestProofWeakeningSchema = z.object(weakeningShape).strict().refine(countCheck, "the count is at least the names listed");
const TestProofWeakeningReadSchema = z.object(weakeningShape).refine(countCheck, "the count is at least the names listed");
export type TestProofWeakening = z.infer<typeof TestProofWeakeningSchema>;

const notComparedShape = { checkId: z.string().min(1).max(64), reason: TestProofNotComparedReasonSchema };
// Reply facts travel with the proof so provenance cannot go missing independently.
const replyShape = {
  checkId: z.string().min(1).max(64),
  taskMade: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  counted: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** Independent replies (parked by DEC 192a: they never count). Absent when there were none, so a proof without them keeps its bytes. */
  independent: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
};
const boundedReplies = z.unknown().refine((items) => Array.isArray(items) && items.length <= 200, "unsupported");
const uniqueReplies = (items: { checkId: string }[]) => new Set(items.map((item) => item.checkId)).size === items.length;
const repliesWrite = boundedReplies.pipe(z.array(z.object(replyShape).strict()).refine(uniqueReplies, "unsupported"));
const repliesRead = boundedReplies.pipe(z.array(z.object(replyShape)).refine(uniqueReplies, "unsupported"));
// General fakes (DEC 234): how many calls a Rovara-made fake answered in each check. A check with served > 0 is NEVER change proof (the broker maps it to a `made_by_rovara` dependency).
const fakeShape = {
  checkId: z.string().min(1).max(64),
  served: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
};
const fakesWrite = boundedReplies.pipe(z.array(z.object(fakeShape).strict()).refine(uniqueReplies, "unsupported"));
const fakesRead = boundedReplies.pipe(z.array(z.object(fakeShape)).refine(uniqueReplies, "unsupported"));
/**
 * The version of the proof rules a verification was written under (owner 2026-12-10, Rung 1). A proof stamped with it (2 or more) was measured for the rules that need an independent review of a test Rovara wrote: with no review kept,
 * a requirement such a test carries reads "not checked, review pending", never Proven. A proof with no stamp is from before the rules (a task verified earlier) and keeps the reading it always had.
 * 3 (ONE-PROOF-PATH P3): "fails without the change" is read from the runner's own report and a control run of the original code, not from output text (`failed_on_old`, `needs_change_to_load`, `old_code_does_not_build`). A review kept under an
 * older version for a proof of a newer one was asked about a different measurement: it is not read, and is asked again (`test-review-run.ts`).
 * 4 (Batch P): a requirement to keep is read from the control run C beside head per test (`controlRuns`, P1/P2, with `regressedCount`), BH reads in B's place when only the build differs (P1, C5), a new test's assertion beside unrelated
 * old-suite failures counts (D5), the planner's keep tag and the reviewer's own kind are read (P3), and a new test's snapshot is laid over B. Reviews kept under 3 were asked about other readings: they are asked again.
 */
export const PROOF_RULES_VERSION = 4;
/**
 * The first rules version under which a requirement a Rovara-written test carries needs the independent review (Rung 1). A proof stamped with THIS or any later version is read with the rules live; only a proof stamped below it (or not at
 * all) keeps the older reading. Never compare a stamp with `PROOF_RULES_VERSION` for this: a bump of the rules must never turn the review off for proofs written under an earlier version of them.
 */
export const REVIEW_RULES_SINCE = 2;
const proofShape = {
  schemaVersion: z.literal(1),
  /** The proof rules version the worker wrote this under (`PROOF_RULES_VERSION`); absent on a proof written before the rules. Readers accept any whole number, so a newer writer never makes the proof unreadable. */
  proofRules: z.number().int().min(1).max(1_000).optional(),
  /** The candidate digest of the code the checks passed on. A proof for any other digest is ignored. */
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** no_changed_tests: nothing was run. checked: the checks ran on the original code with the new tests. not_checked: the run could not be made. */
  status: z.enum(["no_changed_tests", "checked", "not_checked"]),
  note: z.enum(["no_changed_tests", "no_project_checks", "no_passing_checks", "no_test_checks", "budget", "completed", "timed_out", "stopped", "original_code_unavailable", "hidden_environment_in_work_tree"]),
  changedTests: z.object({ added: z.number().int().nonnegative(), changed: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }).strict(),
  items: z.array(TestProofItemSchema).max(200),
  durationMs: z.number().int().nonnegative(),
};

/** The most a test proof keeps of why its comparison was not made on a clean copy of the code (`cleanRerunNote`). */
export const TEST_PROOF_CLEAN_NOTE_MAX = 600;
/**
 * #2208, E2E 1215c: why the build's comparison was not made on a clean copy of the code ("No clean re-run: ..."), in the worker's words, redacted and bounded. The proof pack keeps it too (`round.cleanRerunNote`), but no broker reads the
 * pack's round, so the note reached only the Activity stream; kept here, the pull request's and the task page's test-proof lines say it. Read by people, never by a verdict. Absent: the comparison was made on a clean copy, or no note.
 */
const cleanRerunNote = z.string().min(1).max(TEST_PROOF_CLEAN_NOTE_MAX).optional();

/**
 * Review of #2236 (corpus): the raw runs on the ORIGINAL code (B: with the change's tests, C: the control, BH: with the change's build files), so a beta run gives a real replay case. Kept only in the clean round's proof (trusted:
 * Rovara's own runs, never the coding run's sandbox), each output redacted and cut to the same tail the checks section keeps (`checkOutputTail`, 4 000 characters), the command redacted, at most `TEST_PROOF_RAW_RUNS_MAX` runs and
 * `TEST_PROOF_RAW_TESTS_MAX` of a report's tests (failures first). Read by people and corpus tools only, never by a verdict; the first part dropped when the proof is too large.
 */
export const TEST_PROOF_RAW_RUNS_MAX = 12;
export const TEST_PROOF_RAW_OUTPUT_MAX = 4_000;
export const TEST_PROOF_RAW_TESTS_MAX = 20;
export const TEST_PROOF_RAW_COMMAND_MAX = 500;
const originalRunShape = {
  checkId: z.string().min(1).max(64),
  side: z.enum(["base_with_new_tests", "base_control", "base_with_head_build"]),
  /** The command as run (the control's own words when B1 planned it), redacted as a check label is. */
  command: z.string().min(1).max(TEST_PROOF_RAW_COMMAND_MAX),
  cwd: z.string().max(TEST_PROOF_RAW_COMMAND_MAX),
  after: z.enum(["passed", "failed", "timed_out", "unknown", "not_run"]),
  exitCode: z.number().int().min(-1).max(255).nullable(),
  output: z.string().max(TEST_PROOF_RAW_OUTPUT_MAX),
  /** The runner's structured report of this run, when one was read: its totals and its first tests. */
  report: z.object({
    totals: z.object({ passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), error: z.number().int().nonnegative() }).strict(),
    truncated: z.boolean(),
    tests: z.array(z.object({ id: z.string().min(1).max(TEST_ID_MAX), status: z.enum(["passed", "failed", "skipped", "error"]) }).strict()).max(TEST_PROOF_RAW_TESTS_MAX),
  }).strict().optional(),
};
export const TestProofOriginalRunSchema = z.object(originalRunShape).strict();
export type TestProofOriginalRun = z.infer<typeof TestProofOriginalRunSchema>;

/**
 * Batch P, P1 (DEEP-DIVE-PROVEN-RATE C3b, C5, D5): per compared check, the control run C (the original code with its OWN tests) read per test beside head's own report H. Facts only: the broker's keep reading picks the checks a keep
 * requirement links to. The lists are filled only when `tests` is "read" (both reports trusted and complete for the statuses listed). `keptPassed`: tests that passed in C and in H and are in no test file the change touched.
 * `controlFailed`: C's own failing tests (the per-test C report). `regressedCount`: tests that passed in C and failed in H. `unrelatedFailuresSameOnHead` (D5): C's command run on head failed on exactly the same tests with the same statuses. See one-plan-1210/BATCH-P-FIELDS.md.
 */
export const TEST_PROOF_CONTROL_RUNS_MAX = 64;
export const TEST_PROOF_CONTROL_IDS_MAX = 100;
const count = z.number().int().min(0).max(100_000_000);
const controlIds = z.array(z.string().min(1).max(TEST_ID_MAX)).max(TEST_PROOF_CONTROL_IDS_MAX);
const controlRunShape = {
  checkId: z.string().min(1).max(64),
  command: z.enum(["check", "planned"]),
  after: z.enum(["passed", "failed", "timed_out", "unknown", "not_run"]),
  exitCode: z.number().int().min(-1).max(255).nullable(),
  tests: z.enum(["read", "no_control_report", "no_head_report", "report_cut", "not_trusted"]),
  keptPassed: controlIds,
  keptPassedCount: count,
  controlPassedCount: count,
  headPassedCount: count,
  controlFailed: controlIds,
  controlFailedCount: count,
  unrelatedFailuresSameOnHead: z.literal(true).optional(),
  /** Combine review (P1/P2): how many tests passed in C and failed or errored in H (written whenever `tests` is "read"). Above 0, the keep reading never shows the check unchanged; absent, the run shows nothing kept. */
  regressedCount: count.optional(),
};
const countsCover = (run: { keptPassed: unknown[]; keptPassedCount: number; controlFailed: unknown[]; controlFailedCount: number }) => run.keptPassedCount >= run.keptPassed.length && run.controlFailedCount >= run.controlFailed.length;
export const TestProofControlRunSchema = z.object(controlRunShape).strict().refine(countsCover, "the counts are at least the ids listed");
export type TestProofControlRun = z.infer<typeof TestProofControlRunSchema>;
const checkIdList = z.array(z.string().min(1).max(64)).max(TEST_PROOF_CONTROL_RUNS_MAX);

/** What the WORKER writes (strict). */
export const TestProofWriteSchema = z.object({
  ...proofShape,
  scriptedReplies: repliesWrite.optional(),
  madeByRovara: fakesWrite.optional(),
  /** TE-B3: per compared check, what the original code's run shows about tests the change did not touch. */
  weakening: z.array(TestProofWeakeningSchema).max(64).optional(),
  /** TE-B3: the checks that were run on the original code and could not be compared, with the fixed reason. */
  weakeningNotCompared: z.array(z.object(notComparedShape).strict()).max(64).optional(),
  cleanRerunNote,
  originalRuns: z.array(TestProofOriginalRunSchema).max(TEST_PROOF_RAW_RUNS_MAX).optional(),
  /** Batch P, P1: the control run per check, read per test (see `TestProofControlRunSchema`). */
  controlRuns: z.array(TestProofControlRunSchema).max(TEST_PROOF_CONTROL_RUNS_MAX).optional(),
  /** Batch P, P1 (C5): the checks whose items were read from BH (the original source with the change's test and build files) instead of B. */
  readOnHeadBuild: checkIdList.optional(),
}).strict();

/** What READERS parse: the same, but a key a newer writer added is dropped, and a weakening part that does not read is dropped alone (the rest of the proof still reads). */
export const TestProofSchema = z.object({
  ...proofShape,
  // A present unreadable provenance part invalidates the WHOLE proof. Never catch-and-drop it.
  scriptedReplies: repliesRead.optional(),
  // Like the reply facts: a present unreadable part invalidates the whole proof, so a fake-answered check can never be read as proof.
  madeByRovara: fakesRead.optional(),
  weakening: z.array(TestProofWeakeningReadSchema).max(64).optional().catch(undefined),
  weakeningNotCompared: z.array(z.object(notComparedShape)).max(64).optional().catch(undefined),
  // Words for people only: one that does not read is dropped alone.
  cleanRerunNote: cleanRerunNote.catch(undefined),
  // Raw runs for people and corpus tools only: a part that does not read is dropped alone.
  originalRuns: z.array(z.object(originalRunShape)).max(TEST_PROOF_RAW_RUNS_MAX).optional().catch(undefined),
  // Batch P, P1: a part that does not read is dropped alone (a keep requirement then has no control reading: never a proof).
  controlRuns: z.array(z.object(controlRunShape).refine(countsCover)).max(TEST_PROOF_CONTROL_RUNS_MAX).optional().catch(undefined),
  readOnHeadBuild: checkIdList.optional().catch(undefined),
});
export type TestProof = z.infer<typeof TestProofSchema>;
