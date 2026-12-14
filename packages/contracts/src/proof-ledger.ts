// ONE-PROOF-PATH-DESIGN-1213, step P1: evidence pack v3 and the ledger. The ledger is one row per check the approved plan holds, each "ran" or "couldn't run" with a FIXED reason, so a check that was planned and did not
// run is said ("Couldn't check: the check was not run (<reason>)"), never silently absent. The worker writes `proof-pack.json` (this file's `ProofPackV3Schema`: the worker reports facts); the broker reads it as untrusted input,
// adds the rows only it can know (a check it did not send, and why), completes the ledger against the plan, and words the verdict (the broker decides). Nothing here can make a verdict better: it only names why a check has none.
//
// Field names agree with the suite-pass lane (#2160): `testsRan` is "at least how many tests the runner's own summary line says passed" (`testsRanCountOf`, the same name as on a check result), and the weakened-suite fact is
// `weakenedTestFiles` (`{ repository, path }`, the same shape as `ProofTableInput.weakenedTestFiles`); a run that reads as weakened is `run_suite_weakened` in `run-record-proof.ts`.
import { z } from "zod";
import { CommandRunsSchema } from "./proof-reports.js";

/** The worker file the proof pack is written to, beside `checks.json`, `test-proof.json` and `evidence-raw.json` (which are still written for one release, so an older broker keeps reading what it knows). */
export const PROOF_PACK_ARTIFACT = "proof-pack.json";
export const PROOF_PACK_SCHEMA_VERSION = 3 as const;
/** The most bytes of a proof pack the broker reads. A pack of 200 rows is a few tens of kilobytes. */
export const PROOF_PACK_MAX_BYTES = 256 * 1024;
export const PROOF_LEDGER_ROWS_MAX = 200;

/** The kinds of check a plan can hold (the check-kind x run-mode matrix test's dimension; `static_reader` and `baseline_scan` are carried in every mode and have no planned row in P1). */
export const LEDGER_CHECK_KINDS = ["verified_command", "planner_command", "static_reader", "page_check", "signed_in_check", "scenario", "prompt_check", "baseline_scan"] as const;
export type LedgerCheckKind = (typeof LEDGER_CHECK_KINDS)[number];

/**
 * Why a planned check did not run. Fixed codes only, never a command's or an error's own text. `worker_no_ledger` and `not_reported` are the broker's own: a worker that predates the pack (or wrote none) and a pack that names
 * no row for the check.
 */
export const COULDNT_RUN_REASONS = [
  "capture_off", "no_recipe", "app_not_started", "no_page_to_open", "round_not_clean", "timed_out", "stopped", "command_not_run", "checks_failed", "worker_cannot_run", "no_ai_source", "run_not_saved", "not_reported", "worker_no_ledger",
] as const;
export type CouldntRunReason = (typeof COULDNT_RUN_REASONS)[number];

/** The words of each reason, each one finishing "Couldn't check: the check was not run (...)". */
export const COULDNT_RUN_WORDS: Readonly<Record<CouldntRunReason, string>> = {
  capture_off: "this install does not keep run evidence",
  no_recipe: "no start command or pages are set for this project",
  app_not_started: "Rovara could not start the app",
  no_page_to_open: "Rovara had no page to open for this check",
  round_not_clean: "Rovara could not make a clean copy of the project to run it on",
  timed_out: "the time limit was reached",
  stopped: "the run was stopped",
  command_not_run: "the command could not run",
  checks_failed: "the project's own checks failed first",
  worker_cannot_run: "this worker cannot run this kind of check",
  no_ai_source: "no AI source is set up for AI behaviour checks",
  run_not_saved: "the run's result could not be saved",
  not_reported: "the run did not report this check",
  worker_no_ledger: "this worker didn't report which checks ran",
};

/** The one fixed sentence for a planned check that did not run, whatever the kind. */
export const ledgerCouldntCheckLine = (reason: CouldntRunReason): string => `Couldn't check: the check was not run (${COULDNT_RUN_WORDS[reason]})`;

/**
 * The same sentences as VERDICT reasons, so a page, signed-in or AI behaviour verdict that has no result because the check was never run carries the ledger's reason through the one requirement rule (which only ever reads a verdict's
 * `reason` code and looks its words up). `ledger_<reason>`.
 */
export type LedgerVerdictReason = `ledger_${CouldntRunReason}`;
export const LEDGER_VERDICT_REASONS: readonly LedgerVerdictReason[] = COULDNT_RUN_REASONS.map((reason): LedgerVerdictReason => `ledger_${reason}`);
export const LEDGER_VERDICT_WORDS = Object.freeze(Object.fromEntries(COULDNT_RUN_REASONS.map((reason) => [`ledger_${reason}`, ledgerCouldntCheckLine(reason)])) as Record<LedgerVerdictReason, string>);
/** The same sentences without the leading "Couldn't check: " (for a row of evidence that already sits under a "Couldn't check" state). */
export const LEDGER_VERDICT_LABELS = Object.freeze(Object.fromEntries(COULDNT_RUN_REASONS.map((reason) => [`ledger_${reason}`, `the check was not run (${COULDNT_RUN_WORDS[reason]})`])) as Record<LedgerVerdictReason, string>);
export const ledgerVerdictReasonOf = (reason: CouldntRunReason): LedgerVerdictReason => `ledger_${reason}`;
export const isLedgerVerdictReason = (reason: string): reason is LedgerVerdictReason => (LEDGER_VERDICT_REASONS as readonly string[]).includes(reason);

const CheckId = z.string().min(1).max(120);

/** One row of the ledger. `ran` carries no reason; `couldnt_run` carries exactly one. `testsRan` (command checks only) is the runner's own summary count, as on a check result. */
export const LedgerRowSchema = z.object({
  checkId: CheckId,
  kind: z.enum(LEDGER_CHECK_KINDS),
  status: z.enum(["ran", "couldnt_run"]),
  reason: z.enum(COULDNT_RUN_REASONS).optional(),
  testsRan: z.number().int().min(1).max(10_000_000).optional(),
}).strict().refine((row) => (row.status === "couldnt_run") === (row.reason !== undefined), { message: "a row that could not run names its reason, and a row that ran names none" });
export type LedgerRow = z.infer<typeof LedgerRowSchema>;

export const LedgerSchema = z.array(LedgerRowSchema).max(PROOF_LEDGER_ROWS_MAX);

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const PathPart = z.string().min(1).max(512);

/**
 * The worker's pack v3 (the WRITER's schema is strict; the broker's reader strips what it does not know, row by row, so a broker ships the reader before any worker writes a new part). Every part a writer cannot fill is `null`
 * ("not measured by this writer"), never an empty list that would read as "none".
 */
export const ProofPackV3Schema = z.object({
  schemaVersion: z.literal(PROOF_PACK_SCHEMA_VERSION),
  /** The pack is bound to the code it is about (the candidate digest); the plan digest and rules version are named when the writer knows them. */
  bound: z.object({ headDigest: Digest, planDigest: Digest.optional(), proofRules: z.string().min(1).max(64).optional() }).strict(),
  /** Whether the checks ran on a clean copy of the code (the proof round) and, when they could not, why (`clean: null`: this writer does not know). */
  round: z.object({
    clean: z.boolean().nullable(), reason: z.enum(COULDNT_RUN_REASONS).optional(),
    /** A coding run's clean re-run of the passing test checks that did not give the comparison (it fell back to the agent's workspace): the words of why (which step failed, and the round's notes), redacted and bounded. Read by people, never by a verdict. */
    cleanRerunNote: z.string().min(1).max(600).optional(),
  }).strict(),
  ledger: LedgerSchema,
  /** At least how many tests passed in the checks that ran (`testsRanCountOf`, the largest any one check reports): the same reading as a check result's `testsRan`. `base` is null until a base run is measured (P2/P3). */
  testsRan: z.object({ head: z.number().int().min(1).max(10_000_000).nullable(), base: z.number().int().min(1).max(10_000_000).nullable(), source: z.enum(["report", "summary_line", "none"]) }).strict(),
  /** The weakened-suite facts (null: not measured by this writer). `weakenedTestFiles` is the shape the suite-pass rule reads; `skipRise` and `lostTests` come from the run on the original code. */
  weakening: z.object({
    weakenedTestFiles: z.array(z.object({ repository: PathPart, path: PathPart }).strict()).max(200).nullable(),
    skipRise: z.number().int().min(0).max(1_000_000).nullable(),
    lostTests: z.array(z.string().min(1).max(500)).max(100).nullable(),
  }).strict(),
  /** P2: the project's test runners' own structured reports, one row per command run in the clean round (`proof-reports.ts`). Absent: this writer asked for none (a run with no clean round, or an older worker). P3 reads them; no verdict does yet. */
  commandRuns: CommandRunsSchema.optional(),
}).strict();
export type ProofPackV3 = z.infer<typeof ProofPackV3Schema>;

/**
 * What the broker keeps of a run's ledger beside the evidence pack (`<digest>.ledger.json`; the pack's own shape is unchanged): the rows it knows, and whether the worker reported a ledger at all (`workerReported: false`: an older
 * worker, so a planned check with no row reads `worker_no_ledger` and not `not_reported`).
 */
export const ProofLedgerRecordSchema = z.object({
  schemaVersion: z.literal(1),
  candidateDigest: Digest,
  workerReported: z.boolean(),
  rows: LedgerSchema,
}).strict();
export type ProofLedgerRecord = z.infer<typeof ProofLedgerRecordSchema>;
