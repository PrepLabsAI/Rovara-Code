// W-PREP: the parts of a best-effort preparation that are not the preparation's own flow (prepare.ts): the setup's time budget, how a failed step is recorded, and what the preparation reports at the end.
// Best effort is for a task's own start only (the invocation's `setupMode: "best_effort"`); the setup check stays strict (prepare.ts, no mode).
import {
  BEST_EFFORT_SETUP_SECONDS, SETUP_COMMAND_SHOWN_MAX, SETUP_OUTCOME_FAILURES_MAX, redactText, setupOutputTailOf,
  type PrivateInstallSkip, type ProjectCommand, type SetupFailureReason, type SetupLeftOut, type SetupOutcome, type SetupOutcomeFailure, type WorkerInvocation,
} from "@agentx/contracts";
import { describeCommandFailure, shownCommand } from "./command-failure.js";
import type { CommandResult } from "./readiness.js";
import { projectCheckKey } from "./verification/check-history.js";

/** `budget`: the one budget of a prepare, shared by its attempts (a saved-environment fallback runs the setup a second time inside the same prepare); made by `prepareWorkspace` when absent. */
export interface BestEffortOptions { budgetSeconds?: number; now?: () => number; budget?: SetupBudget; /** Set for the fresh run after the saved image failed: the outcome says so. */ savedImageFailed?: true }

/** The least time the fresh run after a failed saved image always gets, even when the seed run used the whole budget (otherwise a stale image would never be reported and the next task would repeat it). */
export const FRESH_RUN_FLOOR_SECONDS = 180;

/** The preparation options a best-effort invocation sets (none for a strict one: the setup check). */
export const bestEffortOf = (payload: { setupMode?: "best_effort" | undefined }): { bestEffort?: BestEffortOptions } => (payload.setupMode === "best_effort" ? { bestEffort: {} } : {});

/**
 * The prepare result's `setupOutcome` (absent for a strict preparation, unless the private package install was skipped: then a strict preparation says that alone, `setup: "ok"` because no setup step or test command failed, so
 * the setup check, a Get ready run and a task all carry the reason to the person).
 */
export const setupOutcomeResult = (manifest: { setupOutcome?: SetupOutcome | undefined; registryCheck?: PrivateInstallSkip | undefined }): { setupOutcome?: SetupOutcome } => {
  if (manifest.setupOutcome !== undefined) return { setupOutcome: manifest.setupOutcome };
  return manifest.registryCheck === undefined ? {} : { setupOutcome: { setup: "ok", privateInstall: manifest.registryCheck } };
};

/** How a step ended, in the contract's four words. A step its own timeout or its group's time stopped is `timed_out`, whatever its exit code. */
function failureReasonOf(result: CommandResult): SetupFailureReason {
  if (result.timedOut === true || result.stoppedBy === "group_limit") return "timed_out";
  if (result.signal !== undefined) return "killed";
  return result.exitCode >= 0 ? "exited" : "could_not_run";
}

/**
 * One failed step for the manifest's `setupOutcome`: typed, with a redacted one-line description of the step (the first line of the failure's own sentence, cut), the step's command (redacted, cut) and, for a setup step only
 * (one per outcome, so the manifest stays small), the scrubbed last lines of its output (`setupOutputTailOf`: redacted before any cut, at most 20 lines and 2 KB). Never the whole output.
 */
export function outcomeFailureOf(stage: "setup" | "readiness", index: number, command: ProjectCommand, result: CommandResult): SetupOutcomeFailure {
  const sentence = describeCommandFailure(stage === "setup" ? "setup step" : "readiness check", index, command, result);
  const summary = redactText(sentence.split("\n")[0] ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 300);
  const exited = result.exitCode >= 0 && result.timedOut !== true;
  const shown = redactText(shownCommand(command)).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, SETUP_COMMAND_SHOWN_MAX);
  const outputTail = stage === "setup" ? setupOutputTailOf(result.stdout, result.stderr) : undefined;
  return {
    stage, index, reason: failureReasonOf(result), ...(exited ? { exitCode: Math.min(result.exitCode, 255) } : {}), ...(summary === "" ? {} : { summary }),
    ...(shown === "" ? {} : { command: shown }), ...(outputTail === undefined ? {} : { outputTail }),
  };
}

/** The time the project's setup steps may take in all (owner decision: `BEST_EFFORT_SETUP_SECONDS`, 600 s): a stuck install waits that long, then the task goes on. */
export class SetupBudget {
  #deadline: number | undefined;
  readonly #now: () => number;
  readonly #seconds: number;
  constructor(options: BestEffortOptions) {
    this.#now = options.now ?? Date.now;
    this.#seconds = options.budgetSeconds ?? BEST_EFFORT_SETUP_SECONDS;
  }

  /** The fresh run after a failed saved image is given at least `seconds` from now, whatever the seed run used (never less than it already has). */
  ensureFloor(seconds: number): void {
    const floor = this.#now() + seconds * 1_000;
    if (this.#deadline === undefined || this.#deadline < floor) this.#deadline = floor;
  }

  /** The step as it may run now: its own time cut to what is left of the whole; or, when nothing is left, the failure that records it was not started. */
  admit(command: ProjectCommand, index: number): { command: ProjectCommand } | { failure: SetupOutcomeFailure } {
    // The clock starts at the first setup step (the clone before it is not the install's time), and is never restarted: one budget per prepare.
    this.#deadline ??= this.#now() + this.#seconds * 1_000;
    const leftMs = this.#deadline - this.#now();
    if (leftMs <= 0) return { failure: { stage: "setup", index, reason: "timed_out", summary: `setup step ${String(index + 1)} was not started: the time for the setup in all ran out` } };
    const leftSeconds = Math.max(1, Math.ceil(leftMs / 1_000));
    return { command: leftSeconds < command.timeoutSeconds ? { ...command, timeoutSeconds: leftSeconds } : command };
  }
}

type ReadinessResults = ReadonlyArray<CommandResult & { index: number; ready: boolean }>;

/** The readiness commands that PASSED: only these are kept as passed (the keys a task's checks read as "passed at preparation", and the check history); a failed one reads unknown, never blamed on the agent. */
export const passingReadiness = (commands: readonly ProjectCommand[], results: ReadinessResults | undefined): ProjectCommand[] =>
  commands.filter((_command, index) => results?.find((result) => result.index === index)?.ready === true);

/** What a best-effort preparation did: `failed` when a setup step failed (the readiness commands were then not run), `partial` when only readiness commands failed, else `ok`. */
export function setupOutcomeOf(input: { setupFailure: SetupOutcomeFailure | undefined; commands: readonly ProjectCommand[]; results: ReadinessResults | undefined; savedImageFailed?: true | undefined; /** The private package install was skipped (the registry-token check stopped the first run). It never changes `setup`: no step or command failed because of it that is not listed in `failed`. */ privateInstall?: PrivateInstallSkip | undefined; /** What the install and setup steps left in the repositories' files, kept out of the task's change (install-baseline.ts). */ installLeftOut?: SetupLeftOut[] | undefined; /** The workspace keeps a record of what setup left, so the lockfile rule is in force (install-baseline.ts). */ lockfileRule?: boolean | undefined }): SetupOutcome {
  const readinessFailures = (input.results ?? []).filter((result) => !result.ready).map((result) => outcomeFailureOf("readiness", result.index, input.commands[result.index]!, result));
  const failed = [...(input.setupFailure === undefined ? [] : [input.setupFailure]), ...readinessFailures].slice(0, SETUP_OUTCOME_FAILURES_MAX);
  return {
    setup: input.setupFailure !== undefined ? "failed" : failed.length > 0 ? "partial" : "ok",
    ...(failed.length === 0 ? {} : { failed }),
    ...(input.setupFailure === undefined ? {} : { readinessSkipped: true as const }),
    ...(input.savedImageFailed === true ? { savedImageFailed: true as const } : {}),
    ...(input.privateInstall === undefined ? {} : { privateInstall: input.privateInstall }),
    ...(input.installLeftOut === undefined || input.installLeftOut.length === 0 ? {} : { installLeftOut: input.installLeftOut }),
    ...(input.lockfileRule === true ? { lockfileRule: true as const } : {}),
  };
}

/** The keys of the readiness commands that passed, for the manifest. */
export const passingKeys = (passing: readonly ProjectCommand[]): string[] => passing.map(projectCheckKey);

/** The invocation's payload, for the type of {@link bestEffortOf}. */
export type PreparePayload = Extract<WorkerInvocation, { kind: "prepare" }>["payload"];
