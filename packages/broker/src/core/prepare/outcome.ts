// W-PREP: what the task's own preparation said about the project's setup (`TaskRecord.setupOutcome`, kept from the prepare result by `handlePrepareEnded`), read where it is used: the pull request's "Test setup" section,
// the one-line task notice, and the auto-fix signal `setupFailedInTask`. Pure: it reads the stored record only, so no read fails a description or a task view.
import { environmentGapLines, type DetectedInstallRow, type EnvironmentPinRow } from "../environment/derive.js";
import { PREPARE_BEST_EFFORT_FEATURE, PREPARE_PHASES_FEATURE, SETUP_UNFINISHED_NOTICE, privateInstallSkipFields, privateInstallSkipNote, readSetupOutcomeOrUnfinished, setupFailedIn, setupFailureViewOf, setupOutcomePullRequestLine, type AutoFixFacts, type SetupFailureView, type SetupOutcome } from "@agentx/contracts";

/** Anything that carries the task's stored outcome (a task record, a view of one). */
type WithOutcome = { setupOutcome?: SetupOutcome | undefined; environmentPin?: readonly EnvironmentPinRow[] | undefined; detectedInstall?: readonly DetectedInstallRow[] | undefined };

/** The stored outcome, read tolerantly like the worker's result (a reason or a shape this release does not know never prints "undefined"; an unreadable record that is present reads as the generic "did not finish", never as nothing). */
const storedOutcome = (task: WithOutcome): SetupOutcome | undefined => readSetupOutcomeOrUnfinished(task.setupOutcome);

/**
 * The lines the pull request's "Test setup" section carries about this task's own preparation: what the setup and the test commands did (none when they passed, or when no outcome was reported), then each repository whose
 * Environment was not saved, could not be read or was made for another address (ENVREC: nothing was installed there).
 */
export const prepareLinesOf = (task: WithOutcome): readonly string[] => {
  const line = setupOutcomePullRequestLine(storedOutcome(task));
  return [...(line === undefined ? [] : [line]), ...environmentGapLines(task.environmentPin, task.detectedInstall)];
};

/** The step that stopped the task's own setup, with its command and the scrubbed end of its output (read through the same scrubbers as it was stored), for the task page and the pull request. Absent unless the setup did not finish. */
export const setupFailureOf = (task: WithOutcome): SetupFailureView | undefined => setupFailureViewOf(storedOutcome(task));

/** The task view's field for it: present only when the setup did not finish (a field to spread). */
export const setupFailureField = (task: WithOutcome): { setupFailure?: SetupFailureView } => {
  const setupFailure = setupFailureOf(task);
  return setupFailure === undefined ? {} : { setupFailure };
};

/** The facts the auto-fix policy reads from the task's own preparation: a setup step that failed or ran out of time makes the failures of the checks that need it the environment's, not the agent's. */
export const setupOutcomeFacts = (task: WithOutcome): Pick<AutoFixFacts, "setupFailedInTask"> => (setupFailedIn(storedOutcome(task)) ? { setupFailedInTask: true } : {});

/**
 * The task notice ("Setup couldn't finish; work continues."), through the line the setup re-check already uses on the task view. A setup that did not finish says it; a preparation that went on WITHOUT the private package install
 * (its registry-token check stopped it, and the workspace was set up again) says why and what to do next, built from the fixed codes the worker sent (never its own words).
 */
export const setupOutcomeNotice = (task: WithOutcome): string | undefined => {
  const outcome = storedOutcome(task);
  const lines = [setupFailedIn(outcome) ? SETUP_UNFINISHED_NOTICE : undefined, outcome?.privateInstall === undefined ? undefined : privateInstallSkipNote(outcome.privateInstall)];
  return lines.filter((line): line is string => line !== undefined).join(" ") || undefined;
};

/** The setup outcome a prepare result carries, read tolerantly (a field present but unreadable is the generic "did not finish": the worker said something went wrong), as a field to spread into the step outcome. */
export const setupOfResult = (result: unknown): { setup?: SetupOutcome } => {
  const setup = readSetupOutcomeOrUnfinished((result as { setupOutcome?: unknown } | undefined)?.setupOutcome);
  return setup === undefined ? {} : { setup };
};

/** The fields the pull request's "Test setup" section takes from the task and the re-check's own line: the re-check's line (when there is one), what the task's own preparation could not do (when it could not), and the step that stopped the setup. */
export const setupContextOf = (task: WithOutcome, setupLine: string | undefined): { setupLine?: string; prepareLines?: readonly string[]; setupFailure?: SetupFailureView } => {
  const prepareLines = prepareLinesOf(task);
  const setupFailure = setupFailureOf(task);
  return { ...(setupLine === undefined ? {} : { setupLine }), ...(prepareLines.length === 0 ? {} : { prepareLines }), ...(setupFailure === undefined ? {} : { setupFailure }) };
};

/**
 * A worker that does not list `prepare.bestEffort.v1` would refuse the prepare payload's `setupMode` field (its schema is strict): it is dropped for that worker, which keeps today's strict preparation (an older worker,
 * during a rollout only), and the drop is logged. Only a preparation carries the field.
 */
export function withoutUnsupportedSetupMode(kind: string, payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (kind !== "prepare" || payload["setupMode"] === undefined || features.includes(PREPARE_BEST_EFFORT_FEATURE)) return;
  delete payload["setupMode"];
  log({ event: "prepare_best_effort_dropped_unsupported_worker" });
}

/**
 * START: the preparation's `phase` field goes only to a worker that lists `prepare.phases.v1`, and only while the payload keeps its `setupMode` (the schema allows the field with nothing else). The drop is logged. An older worker then
 * prepares in one pass and reports no pending install, so the task never waits for an install phase it was not sent. Only a preparation carries the field.
 */
export function withoutUnsupportedPhase(kind: string, payload: Record<string, unknown>, features: readonly string[], log: (entry: { event: string }) => void): void {
  if (kind !== "prepare" || payload["phase"] === undefined) return;
  if (features.includes(PREPARE_PHASES_FEATURE) && payload["setupMode"] !== undefined) return;
  delete payload["phase"];
  log({ event: "prepare_phases_dropped_unsupported_worker" });
}

/** START: the worker's clone phase says its install is still to run (`installPending: true` in the result); any other shape, and every older worker, reads as nothing pending. */
export const installPendingOfResult = (result: unknown): { installPending?: true } => ((result as { installPending?: unknown } | undefined)?.installPending === true ? { installPending: true } : {});

/** A program name a shell said it could not find: `command not found: pnpm` (the setup session's own words) or bash's `...: pnpm: command not found`. Only a plain program name, so nothing else of the output is kept. */
const MISSING_COMMAND = /command not found: ([A-Za-z0-9][A-Za-z0-9._+-]{0,63})\b|([A-Za-z0-9][A-Za-z0-9._+-]{0,63}): command not found/u;
/** The package manager line's own words when pnpm or yarn could not be enabled (detected-install.ts). */
const PACKAGE_MANAGER_NOT_ENABLED = "Rovara couldn't enable pnpm or yarn";
/** An error code a tool printed (`EACCES`, `ENOENT`): fixed upper-case letters only. */
const ERROR_CODE = /\b(E[A-Z]{2,15})\b/u;

/**
 * The log line for a stored setup outcome (beta 2026-12-06: an exit 127 could not be tied to a command from the logs). Fixed fields only: the state, and for the step that stopped the setup its stage, number, reason and exit code; for an
 * exit 127 the program that was not found and whether pnpm or yarn could not be enabled (with the error code, when one was printed). Never the command or the output itself.
 */
export function setupOutcomeLogOf(taskId: string, outcome: SetupOutcome): Record<string, unknown> {
  const failure = setupFailureViewOf(outcome);
  const tail = failure?.outputTail ?? "";
  const missing = failure?.exitCode === 127 ? MISSING_COMMAND.exec(tail) : null;
  const notEnabled = failure?.exitCode === 127 && tail.includes(PACKAGE_MANAGER_NOT_ENABLED);
  const code = notEnabled ? ERROR_CODE.exec(tail.slice(tail.indexOf(PACKAGE_MANAGER_NOT_ENABLED)))?.[1] : undefined;
  return {
    event: "prepare.setup_outcome", taskId, setup: outcome.setup,
    ...(failure === undefined ? {} : { stage: failure.stage, step: failure.step, reason: failure.reason, ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }) }),
    // The private package install was skipped: why, in fixed codes and counts (files, bytes, seconds the token check had covered), never a path or a token.
    ...(outcome.privateInstall === undefined ? {} : privateInstallSkipFields(outcome.privateInstall)),
    ...(missing === null ? {} : { missingCommand: missing[1] ?? missing[2] }),
    ...(notEnabled ? { packageManagerEnabled: false, ...(code === undefined ? {} : { packageManagerError: code }) } : {}),
  };
}
