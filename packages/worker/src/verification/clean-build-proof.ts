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
import { redactText, type CheckEntry, type TestProof } from "@agentx/contracts";
import type { ProofRound } from "../proof-round.js";
import type { CandidateRepositoryIdentity } from "./candidate.js";
import { runChecks, withCheckIds, type CheckPlan } from "./checks.js";
import { isWorkspaceUnsafe } from "./original-code.js";
import { runTestProof, testChecksToRerun, type TestProofRepository } from "./test-proof.js";

/** The longest the whole clean attempt may take (making the round, the checks run again, and the comparison). */
export const CLEAN_BUILD_PROOF_CAP_MS = 12 * 60_000;
/** Less than this left of the check round's budget: no clean attempt (the comparison runs as before). */
export const CLEAN_BUILD_PROOF_MIN_BUDGET_MS = 3 * 60_000;
/** The share of the attempt's time the checks' re-run may take; the comparison gets the rest. */
const RERUN_SHARE = 0.4;

/** The round (or the reason there is none): `proofRoundOrReason` of the worker, given the committed candidate. */
export type CleanRoundMaker = (candidate: readonly CandidateRepositoryIdentity[]) => { round: Pick<ProofRound, "runners" | "reports" | "notes" | "close"> } | { reason: string };

export type CleanBuildOutcome =
  | { kind: "proof"; proof: TestProof; notes: string[] }
  /** The comparison goes on in the agent's sandbox. `reason` is undefined when there was nothing to run again (nothing to say). */
  | { kind: "fallback"; reason: string | undefined };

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
  /** Test seam. */
  runProof?: typeof runTestProof;
}

/** One reason, as words for the timeline: redacted, one line, cut. */
const oneLine = (text: string): string => redactText(text).replace(/\s+/gu, " ").trim().replace(/[.;]+$/u, "").slice(0, 220);

const fallback = (reason: string | undefined): CleanBuildOutcome => ({ kind: "fallback", reason: reason === undefined ? undefined : oneLine(reason) });

export async function cleanBuildProof(input: CleanBuildProofInput): Promise<CleanBuildOutcome> {
  let indexes: number[];
  try {
    indexes = await testChecksToRerun({ plan: input.plan, newEntries: input.entries, repositories: input.repositories });
  } catch {
    return fallback("the changed tests could not be read");
  }
  // Nothing to prove on a clean copy (no changed test, no passing test check): the comparison says so itself.
  if (indexes.length === 0) return fallback(undefined);
  const capMs = Math.min(input.capMs ?? CLEAN_BUILD_PROOF_CAP_MS, input.budgetMs);
  if (capMs < (input.minBudgetMs ?? CLEAN_BUILD_PROOF_MIN_BUDGET_MS)) return fallback("not enough time was left in the checks' budget");
  let made: ReturnType<CleanRoundMaker>;
  try {
    made = input.makeRound(input.candidate);
  } catch (error) {
    return fallback(`the round could not be made (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if ("reason" in made) return fallback(made.reason);
  const { round } = made;
  const limit = new AbortController();
  const stop = (): void => limit.abort();
  input.signal.addEventListener("abort", stop, { once: true });
  if (input.signal.aborted) stop();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => { limit.abort(); resolve("timeout"); }, capMs); });
  const attempt = attemptOn(round, input, indexes, limit.signal, capMs);
  try {
    const raced = await Promise.race([attempt, timedOut]);
    if (raced === "timeout") return fallback(`it took longer than ${String(Math.round(capMs / 60_000))} minutes`);
    return raced;
  } catch (error) {
    if (isWorkspaceUnsafe(error)) throw error;
    return fallback(error instanceof Error ? error.message : "the round failed");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal.removeEventListener("abort", stop);
    limit.abort();
    // The round's containers and folders go whatever happened; a late result of the abandoned attempt is dropped.
    await round.close().catch(() => undefined);
    await attempt.catch(() => undefined);
  }
}

async function attemptOn(round: Pick<ProofRound, "runners" | "reports" | "notes">, input: CleanBuildProofInput, indexes: readonly number[], signal: AbortSignal, capMs: number): Promise<CleanBuildOutcome> {
  const started = Date.now();
  const commands = input.plan.readiness ?? [];
  const ids = indexes.map((index) => `readiness:${String(index)}`);
  const subPlan: CheckPlan = { source: "project", readiness: indexes.map((index) => commands[index]!), projectBefore: indexes.map(() => "unknown" as const) };
  // The passing test checks, again, on the clean copy. `withCheckIds` makes the round's report rows name the check they really are.
  const ran = await runChecks(subPlan, withCheckIds(round.runners, ids), { budgetMs: Math.max(0, Math.round(capMs * RERUN_SHARE)), signal });
  if (signal.aborted || ran.stopped) return fallback("it was stopped");
  const broken = ran.entries.findIndex((entry) => entry.after !== "passed");
  if (broken >= 0 || ran.entries.length !== indexes.length) {
    const entry = ran.entries[broken];
    return fallback(`the check "${oneLine(entry?.label ?? "a check").slice(0, 80)}" did not pass on a clean copy${entry === undefined ? "" : ` (it ${entry.after === "failed" ? "failed" : entry.after === "timed_out" ? "timed out" : "did not run"})`}`);
  }
  // The checks that were run again take the clean copy's entry; every other check keeps the entry the agent's sandbox gave it.
  const entries = input.entries.map((entry) => { const at = ids.indexOf(entry.id); return at < 0 ? entry : { ...ran.entries[at]!, id: entry.id }; });
  const run = input.runProof ?? runTestProof;
  const proof = await run({
    plan: input.plan, newEntries: entries, runners: round.runners, repositories: input.repositories, candidateDigest: input.candidateDigest, rootPath: input.rootPath, signal,
    budgetMs: Math.max(0, capMs - (Date.now() - started)),
    ...(round.runners.originalCode === undefined ? {} : { originalCode: round.runners.originalCode }),
    // The clean round's reports are Rovara's own: trusted, never `untrustedReports`.
    headReports: round.reports(),
  });
  // The original code could not be shown on a clean copy (a private package, an install that failed): the comparison in the agent's sandbox still can, so the answer is never worse than before.
  if (proof.status === "not_checked" && proof.note === "original_code_unavailable") return fallback("the original code could not be shown on a clean copy");
  return { kind: "proof", proof, notes: round.notes() };
}
