// CLEAN BUILD PROOF (fix 3 of the 14 Dec retest diagnosis, REGRESSION-DIAGNOSIS.md): the build step's "fails without the change" comparison on TRUSTED reports.
//
// The coding run's own comparison (build-test-proof-run.ts) runs in the agent's sandbox. Its reports can only be read as the agent's (`untrustedReports`: per-test granularity on the candidate's side, a weakening flag, and nothing credited on the original
// code's side), so on a normal task the requirement table had no per-test proof and one shared review verdict. Here, once the checks have passed on the candidate, the passing checks that run the change's tests are run AGAIN in a proof round (proof-round.ts:
// a fresh container over a clean checkout of the exact candidate commit, trusted dependencies, the agent's processes stopped), and the same comparison is made with that round's runners and its structured reports (`round.runners`,
// `round.reports()`), exactly as the CHECKS stage does it (run-task.ts, `runTestProofStep`). The clean round's reports are Rovara's own, so they are passed WITHOUT `untrustedReports`.
//
// ONLY WHAT PROVES REQUIREMENTS: the checks run again are the ones `runTestProof` runs on the original code (passed, and a test run of the changed tests); lint, build and other checks are not run twice. ONE ROUND per comparison, and a TIME CAP for all
// of it (the round's checkout and install included).
//
// FALLBACK: whenever the clean path cannot give an answer at least as good as today's, the caller runs the comparison on the agent's sandbox as before, and the reason is recorded (the task's timeline). That is: no round could be made (no sandbox
// image, a dev container, an unsupported stack, an install that failed), a check that passed in the workspace did not pass on the clean copy, the time cap ran out, or the original code could not be shown on a clean copy.
// What never changes: a report the AGENT could have written is never trusted (that path keeps `untrustedReports`), and a failed or unconfirmed run never upgrades a verdict.
import { redactText, type CheckEntry, type CommandRun, type ProjectCommand, type TestProof } from "@agentx/contracts";
import type { ProofRound } from "../proof-round.js";
import type { CandidateRepositoryIdentity } from "./candidate.js";
import { TEST_TOOLS_FAILURE_PREFIX } from "../dependency-test-tools.js";
import { runChecks, withCheckIds, type CheckPlan } from "./checks.js";
import { isWorkspaceUnsafe } from "./original-code.js";
import { missingRunnerNote, missingRunnerOf } from "./runner-missing.js";
import { changedTestFiles, runTestProof, testChecksToRerun, type TestProofRepository } from "./test-proof.js";

/** The longest the whole clean attempt may take (making the round, the checks run again, and the comparison). */
export const CLEAN_BUILD_PROOF_CAP_MS = 12 * 60_000;
/** Less than this left of the check round's budget: no clean attempt (the comparison runs as before). */
export const CLEAN_BUILD_PROOF_MIN_BUDGET_MS = 3 * 60_000;
/** The share of the attempt's time the checks' re-run may take; the comparison gets the rest. */
const RERUN_SHARE = 0.4;

/** The round (or the reason there is none): `proofRoundOrReason` of the worker, given the committed candidate. */
export type CleanRoundMaker = (candidate: readonly CandidateRepositoryIdentity[]) => { round: Pick<ProofRound, "runners" | "reports" | "notes" | "close"> } | { reason: string };

export type CleanBuildOutcome =
  /** `reports`: what the clean round's own runners reported, per command run on it (`round.reports()`, read before the round is closed): Rovara's reports of the clean copy, never the agent's. */
  | { kind: "proof"; proof: TestProof; notes: string[]; reports: CommandRun[]; /** A check ran no test on the clean copy because its test runner is not installed there (`missingRunnerOf`): the words for the timeline and the proof's clean re-run note. */ runnerMissing?: string }
  /**
   * The comparison goes on in the agent's sandbox. `reason` is undefined when there was nothing to run again (nothing to say). `notes` are the round's own notes (what its install came from, and so on), when a round was made: they are kept
   * with the reason so the timeline and the proof record say WHY the clean re-run did not run (redacted, one line each, bounded).
   */
  | { kind: "fallback"; reason: string | undefined; notes?: string[] }
  /** No clean re-run was made because no planned check runs the tests (every check read as `not_a_test_check`): `note` says so, for the timeline and the proof pack. The comparison goes on in the agent's sandbox, as for a fallback. Nothing reads it for a verdict. */
  | { kind: "not_attempted"; note: string }
  /** A check failed on the clean copy (`failedOnCleanCopy`) and the clean comparison did not finish: no comparison at all, never the agent's sandbox (which could prove what the clean copy did not pass). */
  | { kind: "no_comparison"; reason: string };

export interface CleanBuildProofInput {
  makeRound: CleanRoundMaker;
  plan: CheckPlan;
  /** The entries of the round on the candidate that just passed (in the agent's sandbox). */
  entries: readonly CheckEntry[];
  repositories: readonly TestProofRepository[];
  candidate: readonly CandidateRepositoryIdentity[];
  candidateDigest: string;
  rootPath: string;
  signal: AbortSignal;
  budgetMs: number;
  capMs?: number | undefined;
  /** Test seam: the least time worth a clean attempt. Default `CLEAN_BUILD_PROOF_MIN_BUDGET_MS`. */
  minBudgetMs?: number | undefined;
  /** The plan's links to its tests (`RunTestProofOptions.plannedTests`). */
  plannedTests?: readonly string[] | undefined;
  /** Test seam. */
  runProof?: typeof runTestProof;
}

/** One reason, as words for the timeline: redacted, one line, cut. */
const oneLine = (text: string, max = 220): string => redactText(text).replace(/\s+/gu, " ").trim().replace(/[.;]+$/u, "").slice(0, max);

/** The most of a failed check's own sentence a reason keeps (the step that failed and why), and the most the whole reason keeps with it. */
const CHECK_SENTENCE_MAX = 200;
const REASON_MAX = 360;
/** The most round notes a fallback keeps, each cut to this many characters. */
const ROUND_NOTES_MAX = 4;
const ROUND_NOTE_MAX = 200;

const fallback = (reason: string | undefined): CleanBuildOutcome => ({ kind: "fallback", reason: reason === undefined ? undefined : oneLine(reason, REASON_MAX) });

/** The round's notes, redacted and bounded; never throws (a round that cannot say its notes says none). */
function roundNotesOf(round: Pick<ProofRound, "notes">): string[] {
  try {
    return round.notes().map((note) => oneLine(note, ROUND_NOTE_MAX)).filter((note) => note.length > 0).slice(0, ROUND_NOTES_MAX);
  } catch {
    return [];
  }
}

/** The words for a plan none of whose passing checks runs the changed tests. */
export const NO_TEST_CHECK_NOTE = "No clean re-run: no planned check runs the tests.";

/**
 * True when tests were added or changed and some planned check passed, yet none of the passing checks reads as a test check (`runTestProof` calls each of them `not_a_test_check`). False when there is nothing to say: no changed test, no project check, or
 * no passing check (the comparison names those itself). Only called when there is nothing to run again.
 */
async function passingChecksRunNoTests(input: CleanBuildProofInput): Promise<boolean> {
  try {
    const commands = input.plan.source === "project" ? input.plan.readiness ?? [] : [];
    if (!commands.some((_command, index) => input.entries.some((entry) => entry.id === `readiness:${String(index)}` && entry.after === "passed"))) return false;
    const changed = await Promise.all(input.repositories.map((repository) => changedTestFiles(repository)));
    return changed.some((repository) => repository.present.length > 0);
  } catch {
    return false;
  }
}

/** What decides whether a clean attempt is worth making: the checks to run again, or the reason there is no attempt (undefined: nothing to run, nothing to say). */
async function planOfAttempt(input: CleanBuildProofInput): Promise<{ indexes: number[]; capMs: number } | { reason: string | undefined } | { note: string }> {
  let indexes: number[];
  try {
    indexes = await testChecksToRerun({ plan: input.plan, newEntries: input.entries, repositories: input.repositories });
  } catch {
    return { reason: "the changed tests could not be read" };
  }
  // Nothing to prove on a clean copy: the comparison says so itself, except when tests changed and checks passed but none of them runs tests (said here, so the timeline is not silent).
  if (indexes.length === 0) return await passingChecksRunNoTests(input) ? { note: NO_TEST_CHECK_NOTE } : { reason: undefined };
  const capMs = Math.min(input.capMs ?? CLEAN_BUILD_PROOF_CAP_MS, input.budgetMs);
  return capMs < (input.minBudgetMs ?? CLEAN_BUILD_PROOF_MIN_BUDGET_MS) ? { reason: "not enough time was left in the checks' budget" } : { indexes, capMs };
}

/** The round, or the reason it could not be made (a maker that throws is a reason too). */
function roundOf(input: CleanBuildProofInput): { round: Pick<ProofRound, "runners" | "reports" | "notes" | "close"> } | { reason: string } {
  try {
    return input.makeRound(input.candidate);
  } catch (error) {
    return { reason: `the round could not be made (${error instanceof Error ? error.message : "unknown error"})` };
  }
}

export async function cleanBuildProof(input: CleanBuildProofInput): Promise<CleanBuildOutcome> {
  const planned = await planOfAttempt(input);
  if ("note" in planned) return { kind: "not_attempted", note: planned.note };
  if ("reason" in planned) return fallback(planned.reason);
  const made = roundOf(input);
  if ("reason" in made) return fallback(made.reason);
  const { round } = made;
  const { capMs } = planned;
  const limit = new AbortController();
  const stop = (): void => limit.abort();
  input.signal.addEventListener("abort", stop, { once: true });
  if (input.signal.aborted) stop();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => { limit.abort(); resolve("timeout"); }, capMs); });
  const seen = { failedClean: false };
  const attempt = attemptOn(round, input, planned.indexes, limit.signal, capMs, seen);
  // A fallback keeps the round's notes beside its reason (read before the round is closed).
  const withNotes = (outcome: CleanBuildOutcome): CleanBuildOutcome => {
    if (outcome.kind !== "fallback") return outcome;
    const notes = roundNotesOf(round);
    return notes.length === 0 ? outcome : { ...outcome, notes };
  };
  // Once a check has failed on the clean copy, an attempt that ends without an answer is no comparison, never a fallback.
  const unanswered = (reason: string): CleanBuildOutcome => (seen.failedClean ? { kind: "no_comparison", reason: oneLine(reason) } : fallback(reason));
  try {
    const raced = await Promise.race([attempt, timedOut]);
    return withNotes(raced === "timeout" ? unanswered(`it took longer than ${String(Math.round(capMs / 60_000))} minutes`) : raced);
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    return withNotes(unanswered(error instanceof Error ? error.message : "the round failed"));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal.removeEventListener("abort", stop);
    limit.abort();
    // The round's containers and folders go whatever happened; a late result of the abandoned attempt is dropped.
    await round.close().catch(() => undefined);
    await attempt.catch(() => undefined);
  }
}

/**
 * A check run again that FAILED on the clean copy of the exact commit: it ran to an end and exited non-zero, its program was there (not 126 or 127, which a clean round with an incomplete install gives), and the worker did not refuse it. That is
 * the answer for this check, not a reason to fall back: in the agent's sandbox something outside the commit (an uncommitted or ignored file, a package installed by hand) made it pass, and a comparison there could read "fails without the
 * change" for code the pull request does not hold (a FALSE PROVEN). The comparison goes on in the clean round with this entry, which `runTestProof` reads as `not_passed_on_new`.
 */
export const failedOnCleanCopy = (entry: CheckEntry): boolean =>
  entry.after === "failed" && typeof entry.exitCode === "number" && entry.exitCode !== 126 && entry.exitCode !== 127 && entry.toolchainRefused === undefined;

/**
 * A check run again whose WHOLE output is its test runner's start-up error (`missingRunnerOf`: the runner is not installed in the clean copy): it ran no test, so it is neither a failing test nor a pass. It stays what `failedOnCleanCopy` made it (no
 * comparison credit, no fallback to the agent's sandbox: nothing here is loosened); this only says what happened, in words, so a person can tell a missing tool from a failing test. Undefined when no check is like that.
 */
function runnerMissingWords(entries: readonly CheckEntry[], commands: readonly ProjectCommand[], round: Pick<ProofRound, "notes">): string | undefined {
  for (const [at, entry] of entries.entries()) {
    if (entry.after !== "failed" || missingRunnerOf(entry, commands[at]) === undefined) continue;
    const found = missingRunnerOf(entry, commands[at])!;
    // The round's note for tools that could not be installed (their names and the real reason) rides along: it is why the runner is missing when the project declared it.
    const failure = roundNotesOf(round).find((note) => note.startsWith(TEST_TOOLS_FAILURE_PREFIX));
    const reasons = failure === undefined ? undefined : /\((.*)\)$/u.exec(failure)?.[1];
    return missingRunnerNote({ label: entry.label, runner: found.runner, output: entry.output, installNote: reasons === undefined ? undefined : `Not installed: ${reasons}.` });
  }
  return undefined;
}

/** Why the checks run again did not all pass on the clean copy, in words; undefined when they all did, or when every one that did not pass failed there (`failedOnCleanCopy`). */
function notPassedWords(entries: readonly CheckEntry[], wanted: number): string | undefined {
  const broken = entries.find((entry) => entry.after !== "passed" && !failedOnCleanCopy(entry));
  if (broken === undefined) return entries.length === wanted ? undefined : "a check did not run";
  const how = broken.after === "failed" ? "failed" : broken.after === "timed_out" ? "timed out" : "did not run";
  // A check that did not run carries Rovara's own sentence saying which step failed (the checkout, the install, the placing) and why; it was thrown away before, so a "did not run" could not be named from what was stored. A failed or timed-out
  // check's output is the project's log, not a reason, so it is not copied. Only the first line is Rovara's: a check stopped when the budget ran out is `not_run` with the project's output after it, which stays out.
  const why = broken.after === "not_run" && typeof broken.output === "string" ? oneLine(broken.output.split("\n", 1)[0] ?? "", CHECK_SENTENCE_MAX) : "";
  return `the check "${oneLine(broken.label).slice(0, 80)}" did not pass on a clean copy (it ${how}${why.length === 0 ? "" : `: ${why}`})`;
}

async function attemptOn(round: Pick<ProofRound, "runners" | "reports" | "notes">, input: CleanBuildProofInput, indexes: readonly number[], signal: AbortSignal, capMs: number, seen: { failedClean: boolean }): Promise<CleanBuildOutcome> {
  const started = Date.now();
  const commands = input.plan.readiness ?? [];
  const ids = indexes.map((index) => `readiness:${String(index)}`);
  const subPlan: CheckPlan = { source: "project", readiness: indexes.map((index) => commands[index]!), projectBefore: indexes.map(() => "unknown" as const) };
  // The passing test checks, again, on the clean copy. `withCheckIds` makes the round's report rows name the check they really are.
  const ran = await runChecks(subPlan, withCheckIds(round.runners, ids), { budgetMs: Math.max(0, Math.round(capMs * RERUN_SHARE)), signal });
  if (signal.aborted || ran.stopped) return fallback("it was stopped");
  const notPassed = notPassedWords(ran.entries, indexes.length);
  if (notPassed !== undefined) return fallback(notPassed);
  seen.failedClean = ran.entries.some(failedOnCleanCopy);
  // The checks that were run again take the clean copy's entry (a failure there included: it is never proof); every other check keeps the entry the agent's sandbox gave it.
  const entries = input.entries.map((entry) => { const at = ids.indexOf(entry.id); return at < 0 ? entry : { ...ran.entries[at]!, id: entry.id }; });
  const proof = await (input.runProof ?? runTestProof)({
    plan: input.plan, newEntries: entries, runners: round.runners, repositories: input.repositories, candidateDigest: input.candidateDigest, rootPath: input.rootPath, signal, keepOriginalRuns: true,
    budgetMs: Math.max(0, capMs - (Date.now() - started)),
    ...(round.runners.originalCode === undefined ? {} : { originalCode: round.runners.originalCode }),
    // The clean round's reports are Rovara's own: trusted, never `untrustedReports`.
    headReports: round.reports(), plannedTests: input.plannedTests,
  });
  // The original code could not be shown on a clean copy (a private package, an install that failed): the comparison in the agent's sandbox still can, so the answer is never worse than before.
  if (proof.status === "not_checked" && proof.note === "original_code_unavailable") {
    const reason = "the original code could not be shown on a clean copy";
    return seen.failedClean ? { kind: "no_comparison", reason } : fallback(reason);
  }
  const runnerMissing = runnerMissingWords(ran.entries, subPlan.readiness ?? [], round);
  return { kind: "proof", proof, notes: withBuildFilesNote(proof, round.notes()), reports: round.reports(), ...(runnerMissing === undefined ? {} : { runnerMissing }) };
}

/** What a "passes on the original code" reading means when the original code ran WITH the change's build files and passed: the change's build files (a dependency, a test tool, a setting) made the test pass, not its code. */
export const BUILD_FILES_ALONE_NOTE = "A test passes on the original code once the change's build files (dependencies, test tools, settings) are in place: the build files alone make it pass, so it does not show the change's code failing without it.";
export function withBuildFilesNote(proof: Pick<TestProof, "items" | "originalRuns">, notes: readonly string[]): string[] {
  // The same check: one whose reading is "passed on the old code" AND whose own run with the change's build files passed (another check's run says nothing about it).
  const passedWithBuildFiles = new Set((proof.originalRuns ?? []).filter((run) => run.side === "base_with_head_build" && run.after === "passed").map((run) => run.checkId));
  const sameCheck = proof.items.some((item) => item.verdict === "does_not_prove" && item.reason === "passed_on_old" && passedWithBuildFiles.has(item.checkId));
  return sameCheck && !notes.includes(BUILD_FILES_ALONE_NOTE) ? [...notes, BUILD_FILES_ALONE_NOTE] : [...notes];
}
