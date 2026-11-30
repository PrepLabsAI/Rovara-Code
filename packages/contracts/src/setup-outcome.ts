// W-PREP: a task starts and runs when its project's setup or readiness fails. The task's own preparation then runs in "best effort" mode (a typed field on the prepare payload, absent = strict) and says what it did
// and did not manage in a typed `setupOutcome`: the worker writes it on the preparation manifest and sends it in the prepare result, the broker keeps it on the task, and the pull request, the task notice and the
// auto-fix signal read it from there. The setup check (a person's "check the setup", the free re-check, the night's check) never sets the mode, so it stays strict: a failed step still fails it.
import { z } from "zod";

/** A worker that lists this takes `setupMode: "best_effort"` on a prepare invocation. A worker that does not is sent no field and keeps today's strict preparation (an older worker, during a rollout only). */
export const PREPARE_BEST_EFFORT_FEATURE = "prepare.bestEffort.v1" as const;

/** A worker that lists this takes `phase: "clone" | "install"` on a best-effort prepare invocation (START): the clone phase leaves the workspace readable with its install pending, the install phase finishes it. An older worker is sent no field and prepares in one pass. */
export const PREPARE_PHASES_FEATURE = "prepare.phases.v1" as const;
/**
 * START: the steps that only read the workspace, so they may run on a clone whose install has not run yet (UNDERSTAND, PLAN, PLAN_CRITIQUE, and the reviews). The broker starts any other step (coding, a rerun of the
 * checks, a publication, a push) only after the install phase finished; the worker refuses one while the install is pending (the same words, one list).
 */
export const INSTALL_PENDING_READING_MODES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "REVIEW", "FEEDBACK_REVIEW"]);

/** The most time a best-effort preparation gives the project's setup steps in all (owner decision): a stuck install waits this long, then the task goes on and the outcome says it timed out. */
export const BEST_EFFORT_SETUP_SECONDS = 600 as const;

/** How many failed steps one outcome names (the manifest it rides on is read back under a 64 KiB bound). */
export const SETUP_OUTCOME_FAILURES_MAX = 20 as const;

export const SETUP_OUTCOME_STAGES = ["setup", "readiness"] as const;
/** How a step ended, in four fixed words: it exited non-zero, it ran out of time, a signal killed it, or it could not run at all (a missing program or folder). */
export const SETUP_FAILURE_REASONS = ["exited", "timed_out", "killed", "could_not_run"] as const;
export type SetupFailureReason = (typeof SETUP_FAILURE_REASONS)[number];

const NO_HIDDEN = /^[^\p{Cc}\p{Cf}]*$/u;

export const SetupOutcomeFailureSchema = z.object({
  stage: z.enum(SETUP_OUTCOME_STAGES),
  /** The step's position in the project's list for its stage. */
  index: z.number().int().min(0).max(10_000),
  /** Read tolerantly: a word this release does not know reads as "could not run". */
  reason: z.enum(SETUP_FAILURE_REASONS).catch("could_not_run"),
  exitCode: z.number().int().min(-1).max(255).optional(),
  /** The worker's own redacted one-line description of the step and how it ended (never raw output); cut. */
  summary: z.string().min(1).max(300).regex(NO_HIDDEN, "one plain line").optional(),
});
export type SetupOutcomeFailure = z.infer<typeof SetupOutcomeFailureSchema>;

/**
 * What a best-effort preparation did with the project's own commands.
 * - `ok`: every setup step and every readiness command passed.
 * - `failed`: a setup step failed or ran out of time; the later setup steps and the readiness commands were not run (`readinessSkipped`).
 * - `partial`: the setup steps passed and some readiness commands failed (`failed` lists them).
 * Nothing here is a credential, a path or raw command output.
 */
export const SetupOutcomeSchema = z.object({
  setup: z.enum(["ok", "failed", "partial"]),
  failed: z.array(SetupOutcomeFailureSchema).max(SETUP_OUTCOME_FAILURES_MAX).optional(),
  readinessSkipped: z.literal(true).optional(),
  /** The project's saved image failed first (its seed was used and the preparation started over fresh), so this outcome is the fresh run's. Never makes the outcome worse; says why the image should be looked at. */
  savedImageFailed: z.literal(true).optional(),
});
export type SetupOutcome = z.infer<typeof SetupOutcomeSchema>;

/** The outcome as a worker's result or a stored record gave it, or undefined when it is absent or unreadable (an old worker, a strict preparation, a record this release cannot read). */
export function readSetupOutcome(value: unknown): SetupOutcome | undefined {
  const parsed = SetupOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** What a record that is present but cannot be read says: the setup did not finish (never "nothing", so a worker that said it failed is never silent). */
export const UNREADABLE_SETUP_OUTCOME: SetupOutcome = { setup: "failed", readinessSkipped: true };

/** Like `readSetupOutcome`, but a value that is PRESENT and cannot be read is the generic "did not finish" outcome; only an absent value is no outcome. */
export function readSetupOutcomeOrUnfinished(value: unknown): SetupOutcome | undefined {
  if (value === undefined) return undefined;
  return readSetupOutcome(value) ?? UNREADABLE_SETUP_OUTCOME;
}

/** True when the project's own setup did not run to its end in this task (a setup step failed or timed out): the checks that need it were not run, and a failed check is the environment's doing. */
export const setupFailedIn = (outcome: SetupOutcome | undefined): boolean => outcome?.setup === "failed";

/** The one-line notice a task shows when its setup did not finish; the work goes on. */
export const SETUP_UNFINISHED_NOTICE = "Setup did not finish; work continues." as const;

function failureWords(failure: SetupOutcomeFailure): string {
  const what = failure.stage === "setup" ? `setup step ${failure.index + 1}` : `test command ${failure.index + 1}`;
  switch (failure.reason) {
    case "timed_out": return `${what} timed out`;
    case "killed": return `${what} was stopped`;
    case "could_not_run": return `${what} could not run`;
    case "exited": return failure.exitCode === undefined ? `${what} failed` : `${what} exited ${failure.exitCode}`;
  }
}

/**
 * The line the pull request's "Test setup" section carries about this task's own preparation, or undefined when nothing went wrong. It says what was not checked and why, in fixed words (steps are counted from 1,
 * as a person counts them; the worker's own description is never copied into a pull request).
 */
export function setupOutcomePullRequestLine(outcome: SetupOutcome | undefined): string | undefined {
  if (outcome === undefined || outcome.setup === "ok") return undefined;
  const failures = outcome.failed ?? [];
  const first = failures[0];
  const named = first === undefined ? "" : ` (${failureWords(first)}${failures.length > 1 ? `, and ${failures.length - 1} more` : ""})`;
  return outcome.setup === "failed"
    ? `The project's setup did not finish${named}, so its test commands were not run before this work started and the checks that depend on the setup may not have been run.`
    : `The project's setup finished, but some of its test commands failed before this work started${named}; they were already failing on the unchanged code.`;
}
