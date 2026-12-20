// ONE-PROOF-PATH-DESIGN-1213, step P1: the worker writes ONE proof pack (v3) at the end of each of today's two paths (a coding run's `finishImplement`, a verification run's `runChecksStage`), beside the files they already write
// (`checks.json`, `test-proof.json`, `evidence-raw.json`, which stay for one release so an older broker keeps reading what it knows). The pack's ledger has one row for every check this run was SENT: it ran, or it could not run with a
// fixed reason. The worker reports facts; the broker adds the rows only it can know (a check it did not send), completes the ledger against the plan and words the verdict (`broker/core/proof/proof-ledger.ts`).
// Pure builder + one best-effort saver: a fault saving the pack is a progress line and never changes a result.
import { PROOF_PACK_ARTIFACT, PROOF_PACK_MAX_BYTES, PROOF_PACK_SCHEMA_VERSION, ProofPackV3Schema, createCandidateManifest, testsRanCountOf, type CandidateRepository, type CheckEntry, type CommandRun, type CouldntRunReason, type LedgerRow, type ProofPackV3, type TestResultStatus } from "@agentx/contracts";

/** What the browser evidence stage did, for the ledger (an out-parameter the stage fills in; defined here, not in the stage, so this file imports nothing of the run's own graph): whether the upload was accepted, and (a coding run) whether the page checks were judged on a clean copy. */
export interface BrowserStageOutcome { saved?: boolean; pageChecksJudged?: boolean }

/** What the worker knows at the end of a run. `undefined` for a kind means the run was not sent any check of it. */
export interface ProofPackFacts {
  /** The digest of the candidate the pack is bound to (the same the run's result names). */
  candidateDigest: string;
  /** The project's own checks, in the order the worker numbers them (`readiness:<index>`). */
  checks: ReadonlyArray<Pick<CheckEntry, "id" | "after" | "output" | "source">>;
  /** The ids of the plan's page checks this run was sent. */
  pageChecks?: readonly string[] | undefined;
  /** The ids of the plan's signed-in checks this run was sent, and whether this worker has a signed-in runner. */
  signedIn?: { checks: readonly string[]; runnerAvailable: boolean } | undefined;
  /** The ids of the plan's AI behaviour checks this run was sent, and whether the step was attempted. */
  promptChecks?: { checks: readonly string[]; attempted: boolean } | undefined;
  /** What the browser evidence step did: not attempted (`attempted: false`, and `notAttempted` says why when the run knows), the upload accepted or not, and (a coding run) whether the page checks were judged on a clean copy. */
  browser: { attempted: boolean; notAttempted?: CouldntRunReason | undefined; saved?: boolean | undefined; pageChecksJudged?: boolean | undefined };
  /** The run was stopped (a cancel, a stop, the time limit). */
  stopped: boolean;
  /** P2: what the project's test runners said for each command of the clean round (`proof-round.ts` `reports()`). Absent or empty: the run made no clean round, or no command had a runner row. */
  commandRuns?: readonly CommandRun[] | undefined;
  /** A coding run's clean re-run that did not give the comparison: why, in words (redacted and bounded by the writer of the note). Recorded in `round.cleanRerunNote`; never read by a verdict. */
  cleanRerunNote?: string | undefined;
}

const MAX_ROWS = 200;

function commandRowOf(entry: ProofPackFacts["checks"][number], stopped: boolean): LedgerRow {
  if (entry.after === "passed" || entry.after === "failed") {
    const testsRan = entry.after === "passed" ? testsRanCountOf(entry.output) : undefined;
    return { checkId: entry.id, kind: "verified_command", status: "ran", ...(testsRan === undefined ? {} : { testsRan }) };
  }
  return { checkId: entry.id, kind: "verified_command", status: "couldnt_run", reason: entry.after === "timed_out" ? "timed_out" : stopped ? "stopped" : "command_not_run" };
}

function browserReasonOf(facts: ProofPackFacts): CouldntRunReason | undefined {
  if (!facts.browser.attempted) return facts.stopped ? "stopped" : facts.browser.notAttempted ?? "worker_cannot_run";
  if (facts.browser.saved === false) return facts.stopped ? "stopped" : "run_not_saved";
  return undefined;
}

/** One row for a check of `kind`: ran when there is no reason, could not run with it otherwise. */
const rowOf = (checkId: string, kind: "page_check" | "signed_in_check" | "prompt_check", reason: CouldntRunReason | undefined): LedgerRow =>
  reason === undefined ? { checkId, kind, status: "ran" } : { checkId, kind, status: "couldnt_run", reason };

/** The rows of the browser and AI behaviour checks this run was sent. */
function sentCheckRowsOf(facts: ProofPackFacts): LedgerRow[] {
  const browserReason = browserReasonOf(facts);
  const pageReason = browserReason ?? (facts.browser.pageChecksJudged === false ? "round_not_clean" : undefined);
  const signedInReason = browserReason ?? (facts.signedIn?.runnerAvailable === true ? undefined : "worker_cannot_run");
  const promptReason = facts.promptChecks?.attempted === true ? undefined : facts.stopped ? "stopped" : "worker_cannot_run";
  return [
    ...(facts.pageChecks ?? []).map((id) => rowOf(id, "page_check", pageReason)),
    ...(facts.signedIn?.checks ?? []).map((id) => rowOf(id, "signed_in_check", signedInReason)),
    ...(facts.promptChecks?.checks ?? []).map((id) => rowOf(id, "prompt_check", promptReason)),
  ];
}

/** What the pack leaves room for besides the runs' reports (the ledger of 200 rows, the bound facts). */
const PACK_ROOM_BYTES = 64 * 1024;

/**
 * The command runs within the pack's size cap. The totals of a report always stay; when the tests do not fit, the passed ones go first, then the skipped, then the failed, then the errored (so what is kept is what the next step most needs), and
 * a report that lost any test says `truncated`. Pure.
 */
export function fitCommandRuns(runs: readonly CommandRun[], budgetBytes: number = PROOF_PACK_MAX_BYTES - PACK_ROOM_BYTES): CommandRun[] {
  let kept: CommandRun[] = runs.map((run) => run);
  const size = (): number => Buffer.byteLength(JSON.stringify(kept), "utf8");
  const without = (status: TestResultStatus): void => {
    kept = kept.map((run) => {
      if (run.report.state !== "read" || !run.report.tests.some((test) => test.status === status)) return run;
      return { ...run, report: { ...run.report, tests: run.report.tests.filter((test) => test.status !== status), truncated: true } };
    });
  };
  for (const status of ["passed", "skipped", "failed", "error"] as const) {
    if (size() <= budgetBytes) break;
    without(status);
  }
  return kept;
}

/** The pack for a run. Pure. The kind of a command row is the worker's best knowledge (`verified_command`); the broker re-kinds it from the task's policy when it keeps the ledger. */
export function buildProofPackV3(facts: ProofPackFacts): ProofPackV3 {
  const rows: LedgerRow[] = [...facts.checks.filter((entry) => entry.source === "project").map((entry) => commandRowOf(entry, facts.stopped)), ...sentCheckRowsOf(facts)];
  const counts = rows.flatMap((row) => (row.testsRan === undefined ? [] : [row.testsRan]));
  return {
    schemaVersion: PROOF_PACK_SCHEMA_VERSION,
    bound: { headDigest: facts.candidateDigest },
    // The writer does not know whether the checks ran on a clean copy except where a coding run's page checks say so (P4 and P5 make this the round's own fact).
    round: { clean: facts.browser.pageChecksJudged === false ? false : null, ...(facts.browser.pageChecksJudged === false ? { reason: "round_not_clean" as const } : {}), ...(facts.cleanRerunNote === undefined || facts.cleanRerunNote.length === 0 ? {} : { cleanRerunNote: facts.cleanRerunNote.slice(0, 600) }) },
    ledger: rows.slice(0, MAX_ROWS),
    testsRan: counts.length === 0 ? { head: null, base: null, source: "none" } : { head: Math.max(...counts), base: null, source: "summary_line" },
    // Not measured by this writer: the weakened-suite facts come from the run on the original code (P3) and from the broker's own reading of the diff.
    weakening: { weakenedTestFiles: null, skipRise: null, lostTests: null },
    // P2: recorded, never read by a verdict (P3 reads them).
    ...(facts.commandRuns === undefined || facts.commandRuns.length === 0 ? {} : { commandRuns: fitCommandRuns(facts.commandRuns) }),
  };
}

/** Saves the pack. Best effort: a pack that does not fit its own schema, or a sink that fails, is only a progress line (the broker then reads "this worker didn't report which checks ran"). Never throws. */
export async function saveProofPackV3(facts: ProofPackFacts | undefined, deps: { sink: (artifact: { name: string; mediaType: string; content: string }) => Promise<unknown>; progress: (message: string) => Promise<unknown> }): Promise<void> {
  if (facts === undefined) return;
  try {
    const parsed = ProofPackV3Schema.safeParse(buildProofPackV3(facts));
    if (!parsed.success) throw new Error("pack does not fit its schema");
    await deps.sink({ name: PROOF_PACK_ARTIFACT, mediaType: "application/json", content: JSON.stringify(parsed.data) });
  } catch {
    await deps.progress("Rovara could not save its list of which checks ran for this task.").catch(() => undefined);
  }
}

/** The ids of the signed-out browser checks a run was sent: its page checks, then its measure checks; undefined when it was sent neither. */
export function browserCheckIdsOf(payload: { browserEvidencePageChecks?: ReadonlyArray<{ id: string }> | undefined; browserEvidencePageMeasures?: ReadonlyArray<{ id: string }> | undefined }): string[] | undefined {
  if (payload.browserEvidencePageChecks === undefined && payload.browserEvidencePageMeasures === undefined) return undefined;
  return [...(payload.browserEvidencePageChecks ?? []), ...(payload.browserEvidencePageMeasures ?? [])].map((check) => check.id);
}

/** The facts of a verification run (`runChecksStage`): the project's checks it ran and the browser, signed-in and AI behaviour checks it was sent. */
export function checksRunFacts(input: {
  candidateDigest: string; entries: ProofPackFacts["checks"]; stopped: boolean; browserSaved: boolean | undefined; signedInRunners: readonly unknown[]; commandRuns?: readonly CommandRun[] | undefined;
  payload: { browserEvidencePageChecks?: ReadonlyArray<{ id: string }> | undefined; browserEvidencePageMeasures?: ReadonlyArray<{ id: string }> | undefined; browserEvidenceSignedIn?: { checks?: ReadonlyArray<{ id: string }> | undefined; measures?: ReadonlyArray<{ id: string }> | undefined } | undefined; promptChecks?: { checks?: ReadonlyArray<{ id: string }> | undefined } | undefined };
}): ProofPackFacts {
  const { payload } = input;
  return {
    candidateDigest: input.candidateDigest, checks: input.entries, stopped: input.stopped, browser: { attempted: input.browserSaved !== undefined, saved: input.browserSaved }, commandRuns: input.commandRuns,
    // BV: the measure checks are signed-out browser checks too (ledger kind `page_check`, ids `pm1`...), run in the same capture.
    pageChecks: browserCheckIdsOf(payload),
    // BVW2: the signed-in measure checks (`sm1`...) are signed-in checks too (ledger kind `signed_in`), run by the same runner after the page checks.
    signedIn: payload.browserEvidenceSignedIn === undefined ? undefined : { checks: [...(payload.browserEvidenceSignedIn.checks ?? []), ...(payload.browserEvidenceSignedIn.measures ?? [])].map((check) => check.id), runnerAvailable: input.signedInRunners.some((runner) => runner !== undefined) },
    promptChecks: payload.promptChecks?.checks === undefined ? undefined : { checks: payload.promptChecks.checks.map((check) => check.id), attempted: !input.stopped },
  };
}

/** The facts of a coding run's end (`finishImplement`): its final check report and what its browser step did (`browserOutcome` undefined: it did not run; a regression is why when the checks failed first). Undefined when the run has no candidate to bind to. */
export function codingRunFacts(input: { candidate: readonly CandidateRepository[] | undefined; checks: { status: string; checks: ProofPackFacts["checks"] }; stopped: boolean; browserOutcome: BrowserStageOutcome | undefined; pageCheckIds: readonly string[] | undefined; cleanRerunNote?: string | undefined }): ProofPackFacts | undefined {
  if (input.candidate === undefined) return undefined;
  return {
    candidateDigest: createCandidateManifest(input.candidate).digest, checks: input.checks.checks, stopped: input.stopped, pageChecks: input.pageCheckIds,
    browser: { attempted: input.browserOutcome !== undefined, ...(input.checks.status === "regression" ? { notAttempted: "checks_failed" as const } : {}), saved: input.browserOutcome?.saved, pageChecksJudged: input.browserOutcome?.pageChecksJudged },
    ...(input.cleanRerunNote === undefined ? {} : { cleanRerunNote: input.cleanRerunNote }),
  };
}
