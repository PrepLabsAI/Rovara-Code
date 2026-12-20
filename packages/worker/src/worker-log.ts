import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentXErrorCodeSchema, redactText, type WorkerInvocation } from "@agentx/contracts";
import { gitCauseOf, type GitCause } from "./git-failure-cause.js";

/**
 * Structured worker logs. The EC2 worker container ships stdout and stderr through docker's awslogs driver
 * (packages/worker/ec2/boot.sh), so one JSON object per line is what shows in the worker's CloudWatch stream.
 *
 * Nothing here prints a prompt, model output, repository content, a callback capability or a user's text. Every field
 * is chosen from a short list, and each value is checked against a strict shape or a fixed set (an id, a version, an
 * enum, an error code, a class label). A value that does not fit is left out, never printed.
 *
 * There is deliberately no error message field. A failure's message can carry a provider's echo of the prompt, a command's
 * output, a repository path or branch, or a token the credential redaction does not recognise, and this stream is readable
 * by operators. A failure is described by its code, a class label, an HTTP status and an exception name instead; the full
 * (redacted) message stays in the journal and the control plane's record.
 */

export type WorkerLogLevel = "info" | "error";
/** Writes one line. `error` lines go to stderr, the rest to stdout; docker ships both. */
export type WorkerLogSink = (level: WorkerLogLevel, line: string) => void;

export const consoleWorkerLog: WorkerLogSink = (level, line) => {
  if (level === "error") console.error(line);
  else console.log(line);
};

export type WorkerInvocationOutcome = "succeeded" | "cancelled" | "failed";

export const WORKER_ERROR_CLASSES = ["model-call", "command", "git", "config", "timeout", "internal"] as const;
export type WorkerErrorClass = (typeof WORKER_ERROR_CLASSES)[number];

const ID = /^[A-Za-z0-9._-]{1,64}$/u;
const GENERATION = /^[0-9]{1,9}$/u;
const INSTANCE_ID = /^i-[0-9a-f]{8,17}$/u;
const IMAGE_DIGEST = /@(sha256:[0-9a-f]{64})(?![0-9a-f])/u;
const ENUM_VALUE = /^[A-Za-z0-9._:-]{1,80}$/u;
const FEATURE = /^[A-Za-z][A-Za-z0-9.]{0,63}$/u;
const EXCEPTION_NAME = /^[A-Z][A-Za-z0-9]{2,63}$/u;
/** Provider exceptions named in a model-call failure's text. A fixed list: any other word in that text could come from the prompt. */
const PROVIDER_EXCEPTION = /\b(ValidationException|ThrottlingException|AccessDeniedException|ModelTimeoutException|ServiceUnavailableException|InternalServerException|ModelErrorException|ModelNotReadyException|ModelStreamErrorException|ResourceNotFoundException|ServiceQuotaExceededException)\b/u;

/** The value if it has the expected shape and the credential redaction leaves it alone; otherwise nothing. */
function checked(value: unknown, shape: RegExp): string | undefined {
  if (typeof value !== "string" || !shape.test(value) || redactText(value) !== value) return undefined;
  return value;
}

/** The fields are built inside the guard too: logging must never change what the worker does, whatever fails in it. */
function write(sink: WorkerLogSink, level: WorkerLogLevel, fields: () => Record<string, unknown>): void {
  try {
    sink(level, JSON.stringify(defined(fields())));
  } catch { /* dropped on purpose */ }
}

function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

let cachedPiAiVersion: string | undefined;
/**
 * The installed pi-ai version. The package exports only its entry points (not package.json) and only for ESM, so neither
 * require nor a package.json import can find it; walk up the node_modules directories from here instead.
 */
export function readPiAiVersion(): string {
  if (cachedPiAiVersion !== undefined) return cachedPiAiVersion;
  cachedPiAiVersion = "unknown";
  try {
    for (let directory = dirname(fileURLToPath(import.meta.url)); ; directory = dirname(directory)) {
      try {
        const manifest = JSON.parse(readFileSync(join(directory, "node_modules", "@earendil-works", "pi-ai", "package.json"), "utf8")) as { name?: unknown; version?: unknown };
        if (manifest.name === "@earendil-works/pi-ai") cachedPiAiVersion = checked(manifest.version, ENUM_VALUE) ?? "unknown";
        break;
      } catch { /* not in this directory */ }
      if (dirname(directory) === directory) break;
    }
  } catch { /* stays unknown */ }
  return cachedPiAiVersion;
}

let cachedWorkerVersion: string | undefined;
function readWorkerVersion(): string {
  if (cachedWorkerVersion !== undefined) return cachedWorkerVersion;
  try {
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version?: unknown };
    cachedWorkerVersion = checked(manifest.version, ENUM_VALUE) ?? "unknown";
  } catch {
    cachedWorkerVersion = "unknown";
  }
  return cachedWorkerVersion;
}

export interface WorkerStartedInput {
  /** Read for AGENTX_WORKSPACE_ID, AGENTX_SESSION_GENERATION, AGENTX_INSTANCE_ID and AGENTX_WORKER_IMAGE only. */
  env: Readonly<Record<string, string | undefined>>;
  containedRuntime: { readonly status: string; readonly reason?: string };
  /** The features /ping lists. */
  invocationFeatures: readonly string[];
}

/**
 * The environment detectors normally run in a thread the caller can end (env-detect/guarded.ts). When that thread cannot be started at all (its compiled entry file is missing from the image), the detectors run in the
 * worker's own thread without a time limit, and this one line says so: a missing file is a packaging fault that would otherwise go unseen. `code` is the thread's error code (`ERR_MODULE_NOT_FOUND`,
 * `ERR_WORKER_PATH`); anything else is printed as `unspecified`. The message is fixed text.
 */
export function logEnvDetectGuardUnavailable(sink: WorkerLogSink, code: unknown): void {
  write(sink, "error", () => {
    const reason = typeof code === "string" && /^ERR_[A-Z_]{3,60}$/u.test(code) ? code : "unspecified";
    return { component: "worker", event: "envdetect.guard_unavailable", reason, message: `env-detect guard unavailable, running unguarded: ${reason}` };
  });
}

/**
 * A run's usage could not be worked out or kept: `usage.baseline_unavailable` (the conversation's earlier usage could not be read, so the run reports none rather than the whole running total again)
 * or `usage.reported_not_kept` (the event was sent but the figure the next run takes off could not be written, so a retry may report this spend twice). Fixed text and the operation's id only.
 */
export function logUsageNote(sink: WorkerLogSink, event: "usage.baseline_unavailable" | "usage.reported_not_kept", operationId: string): void {
  write(sink, "error", () => ({ component: "worker", event, invocationId: /^[0-9a-f-]{36}$/iu.test(operationId) ? operationId : "unknown" }));
}

/**
 * E2E-C r2: one line for each failed try of a publication's push (push-retry.ts): the try, Git's answer as a label from the fixed list (`GIT_CAUSES`, never its text) and whether another try with a fresh credential follows.
 * So a push GitHub refused once and took on the second try is seen, and so is the cause of one that was not tried again.
 */
export function logPushTryFailed(sink: WorkerLogSink, input: { operationId: string; attempt: number; cause: GitCause; retrying: boolean }): void {
  write(sink, input.retrying ? "info" : "error", () => ({
    component: "worker", event: "publish.push_try_failed", invocationId: /^[0-9a-f-]{36}$/iu.test(input.operationId) ? input.operationId : "unknown",
    attempt: Number.isInteger(input.attempt) && input.attempt > 0 && input.attempt < 10 ? input.attempt : undefined, gitCause: checked(input.cause, ENUM_VALUE), retrying: input.retrying,
  }));
}

/** CS-1219: boot.sh's phase marks (`AGENTX_BOOT_PHASES`, `name:epoch-seconds` pairs in boot order). Fixed shape only; anything else is left out of the line. */
const BOOT_PHASES = /^[a-z]{1,16}(-[a-z]{1,16}){0,2}:[0-9]{10}(,[a-z]{1,16}(-[a-z]{1,16}){0,2}:[0-9]{10}){0,19}$/u;

/** The boot's phases as `{ name: epoch seconds }`, so CloudWatch Logs Insights can subtract them from each other and from the worker's own start; undefined when absent or malformed. */
export function bootPhases(value: unknown): Record<string, number> | undefined {
  if (typeof value !== "string" || !BOOT_PHASES.test(value)) return undefined;
  return Object.fromEntries(value.split(",").map((pair) => { const [name, at] = pair.split(":") as [string, string]; return [name, Number(at)]; }));
}

/** One line, every boot, whatever the runtime state: an empty stream then means the worker never started, not that it was quiet. */
export function logWorkerStarted(sink: WorkerLogSink, input: WorkerStartedInput): void {
  write(sink, "info", () => {
    const { env, containedRuntime } = input;
    const reason = containedRuntime.status === "ready" ? undefined : checked(containedRuntime.reason, ENUM_VALUE) ?? "unspecified";
    const imageDigest = typeof env.AGENTX_WORKER_IMAGE === "string" ? IMAGE_DIGEST.exec(env.AGENTX_WORKER_IMAGE)?.[1] : undefined;
    return {
      component: "worker",
      event: "worker.started",
      workspaceId: checked(env.AGENTX_WORKSPACE_ID, ID),
      generation: checked(env.AGENTX_SESSION_GENERATION, GENERATION),
      instanceId: checked(env.AGENTX_INSTANCE_ID, INSTANCE_ID),
      workerVersion: readWorkerVersion(),
      imageDigest,
      containedRuntime: defined({ status: checked(containedRuntime.status, ENUM_VALUE) ?? "unknown", reason }),
      invocationFeatures: input.invocationFeatures.flatMap((feature) => checked(feature, FEATURE) ?? []),
      piAiVersion: readPiAiVersion(),
      bootPhases: bootPhases(env.AGENTX_BOOT_PHASES),
    };
  });
}

export interface BrowserRunnerStatusInput {
  checks: { readonly status: string; readonly reason?: string };
  browser: { readonly status: string; readonly reason?: string };
}

/**
 * Why this worker does or does not list browser checks and browser evidence on /ping. `worker.started` is written before the first availability check answers, so it never shows these features
 * (the executor image, the shared runtime directory and the image on the host are judged in the background); this line is written once when the first answer is known and again whenever it changes.
 * The reasons are fixed codes (`executor-image-not-configured`, `no-shared-runtime-directory`, `executor-image-not-on-host`), never a value.
 */
export function logBrowserRunnerStatus(sink: WorkerLogSink, input: BrowserRunnerStatusInput): void {
  write(sink, "info", () => ({
    component: "worker",
    event: "worker.browser_runner",
    applicationChecks: defined({ status: checked(input.checks.status, ENUM_VALUE) ?? "unknown", reason: input.checks.reason === undefined ? undefined : checked(input.checks.reason, ENUM_VALUE) ?? "unspecified" }),
    browserEvidence: defined({ status: checked(input.browser.status, ENUM_VALUE) ?? "unknown", reason: input.browser.reason === undefined ? undefined : checked(input.browser.reason, ENUM_VALUE) ?? "unspecified" }),
  }));
}

export interface WorkerInvocationLog {
  finished(outcome: Exclude<WorkerInvocationOutcome, "failed">): void;
  failed(error: unknown): void;
}

const NO_LOG: WorkerInvocationLog = { finished() { /* logging is off */ }, failed() { /* logging is off */ } };

/** Logs the start line now and returns the writers for the one finish or failure line. Never throws. */
export function logInvocationStarted(sink: WorkerLogSink, invocation: WorkerInvocation): WorkerInvocationLog {
  try {
    const startedAt = performance.now();
    const durationMs = () => Math.max(0, Math.round(performance.now() - startedAt));
    const line = (event: string, rest: Record<string, unknown>) => {
      const taskId = invocation.kind === "task" ? invocation.payload.workflowFeedbackReview?.taskId : undefined;
      return {
        component: "worker",
        event,
        kind: checked(invocation.kind, ENUM_VALUE) ?? "unknown",
        invocationId: checked(invocation.operationId, ID),
        taskId: checked(taskId, ID),
        ...rest,
      };
    };
    write(sink, "info", () => line("invocation.started", {}));
    return {
      finished(outcome) {
        write(sink, "info", () => line("invocation.finished", { outcome, durationMs: durationMs() }));
      },
      failed(error) {
        write(sink, "error", () => line("invocation.failed", { outcome: "failed", durationMs: durationMs(), ...describeFailure(error) }));
      },
    };
  } catch {
    return NO_LOG;
  }
}

/** The terminal result a worker could not deliver: its operation's id and kind, how it ended, and how many tries were made. */
export interface TerminalCallbackFailure { invocation: WorkerInvocation; outcome: "SUCCEEDED" | "FAILED" | "CANCELLED"; attempts: number; error: unknown }

/**
 * A worker's terminal callback was refused or never reached the broker after every retry, so the broker will never learn how the operation ended (it then waits for its own watches). One error-level line, always,
 * and the line is the metric too: the worker log group's `WorkerTerminalCallbackFailed` filter counts `event = terminal_callback.failed` lines and an alarm reads the count. The line carries ids, the operation's kind and
 * end, the number of tries and the failure's code, class and HTTP status (read from the client's fixed "failed with HTTP <n>" words), never the message, the body, a capability or the result.
 */
export function logTerminalCallbackFailed(sink: WorkerLogSink, input: TerminalCallbackFailure): void {
  write(sink, "error", () => {
    const failure = describeFailure(input.error);
    const message = input.error instanceof Error ? input.error.message : "";
    const fromMessage = /\bfailed with HTTP ([1-5]\d\d)\b/u.exec(message)?.[1];
    return {
      component: "worker",
      event: "terminal_callback.failed",
      kind: checked(input.invocation.kind, ENUM_VALUE) ?? "unknown",
      invocationId: checked(input.invocation.operationId, ID),
      outcome: input.outcome.toLowerCase(),
      attempts: input.attempts,
      ...failure,
      ...(failure.httpStatus === undefined && fromMessage !== undefined ? { httpStatus: Number(fromMessage) } : {}),
    };
  });
}

/**
 * An operation's end that the journal could not take (a disk fault, or a result already written that this end could not replace): the worker goes on and reports the end it knows. The line carries ids, the kind, the end
 * and the failure's code and class, never the message.
 */
export function logJournalEndNotRecorded(sink: WorkerLogSink, input: { invocation: WorkerInvocation; outcome: string; error: unknown }): void {
  write(sink, "error", () => ({
    component: "worker",
    event: "journal.end_not_recorded",
    kind: checked(input.invocation.kind, ENUM_VALUE) ?? "unknown",
    invocationId: checked(input.invocation.operationId, ID),
    outcome: input.outcome.toLowerCase(),
    ...describeFailure(input.error),
  }));
}

/** The background run of an invocation failed outside the operation's own end (reporting it, or the log). The line carries ids, the kind and the failure's code and class, never the message. */
export function logBackgroundFailed(sink: WorkerLogSink, input: { invocation: WorkerInvocation; error: unknown }): void {
  write(sink, "error", () => ({
    component: "worker",
    event: "invocation.background_failed",
    kind: checked(input.invocation.kind, ENUM_VALUE) ?? "unknown",
    invocationId: checked(input.invocation.operationId, ID),
    ...describeFailure(input.error),
  }));
}

export interface WorkerFailureDescription {
  errorCode?: string;
  errorClass: WorkerErrorClass;
  /** A fixed label for the Git failure under a wrapped error (see `gitCauseOf`), and Git's exit status. */
  gitCause?: GitCause;
  gitExitCode?: number;
  httpStatus?: number;
  exceptionName?: string;
  /** For an `internal` failure: which of the worker's own fixed sentences it was (`INTERNAL_FAILURE_LABELS`), never its text. */
  failureLabel?: string;
}

/**
 * The worker's own fixed sentences an `internal` failure may start with, and the label logged for each (beta 2026-12-06: a prepare failed as "internal" with nothing else in the log; the reason, "workspace path escapes its root",
 * was only in the control plane's record). Only a message that STARTS with one of these is labelled; any other text gives no label.
 */
const INTERNAL_FAILURE_LABELS: ReadonlyArray<readonly [prefix: string, label: string]> = [
  ["workspace path escapes its root", "workspace-link-escapes"],
  ["broken symlink is not allowed in workspace", "workspace-link-broken"],
  ["workspace path must be relative", "workspace-path-absolute"],
  ["repository path already exists and is not a Git checkout", "repository-path-not-checkout"],
  ["repository path overlaps the reserved verifier runtime backing directory", "repository-path-overlaps-runtime"],
  ["trusted verifier runtime backing directory is not the fixed private root", "runtime-backing-untrusted"],
  ["the task sandbox could not be removed", "sandbox-not-removed"],
  ["the workspace holds", "workspace-commit-mismatch"],
  ["this workspace was prepared", "workspace-reuse-refused"],
  ["the meta repository", "meta-repository"],
];

function internalLabelOf(errorClass: WorkerErrorClass, message: string): { failureLabel?: string } {
  const label = errorClass === "internal" ? INTERNAL_FAILURE_LABELS.find(([prefix]) => message.startsWith(prefix))?.[1] : undefined;
  return label === undefined ? {} : { failureLabel: label };
}

/**
 * Describes a failure without quoting it. The message is read only to pick a label from a fixed set and, for a model-call
 * failure, a provider exception name from a fixed list and an HTTP status number; none of its text is copied out.
 */
export function describeFailure(error: unknown): WorkerFailureDescription {
  const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
  const message = error instanceof Error ? error.message : "";
  const code = AgentXErrorCodeSchema.safeParse(record.code);
  const errorCode = code.success ? code.data : undefined;
  const { errorClass, gitFields } = classifyFailure(error, message, errorCode);
  const name = error instanceof Error ? error.name : undefined;
  const exceptionName = name !== undefined && name !== "Error" && name !== "AgentXError" && EXCEPTION_NAME.test(name) && redactText(name) === name
    ? name
    : errorClass === "model-call" ? PROVIDER_EXCEPTION.exec(message)?.[1] : undefined;
  const metadata = typeof record.$metadata === "object" && record.$metadata !== null ? (record.$metadata as Record<string, unknown>).httpStatusCode : undefined;
  const status = [record.status, metadata].find(isHttpStatus)
    ?? (errorClass === "model-call" ? Number(/\b(?:status(?: code)?|HTTP)\D{0,3}([1-5]\d\d)\b/iu.exec(message)?.[1]) : undefined);
  return {
    ...(errorCode === undefined ? {} : { errorCode }),
    errorClass,
    ...gitFields,
    ...(isHttpStatus(status) ? { httpStatus: status } : {}),
    ...(exceptionName === undefined ? {} : { exceptionName }),
    ...internalLabelOf(errorClass, message),
  };
}

/** The failure's class (a Git failure under a plain wrapper sentence is `git`, not `internal`) and the fields that name that Git failure. */
function classifyFailure(error: unknown, message: string, code: string | undefined): { errorClass: WorkerErrorClass; gitFields: Pick<WorkerFailureDescription, "gitCause" | "gitExitCode"> } {
  const git = gitCauseOf(error);
  const errorClass = classify(error, message, code);
  if (git === undefined) return { errorClass, gitFields: {} };
  return { errorClass: errorClass === "internal" ? "git" : errorClass, gitFields: { gitCause: git.cause, ...(git.exitCode === undefined ? {} : { gitExitCode: git.exitCode }) } };
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

function classify(error: unknown, message: string, code: string | undefined): WorkerErrorClass {
  if (/\bthe model call (?:failed|was aborted)\b/u.test(message)) return "model-call";
  if (error instanceof Error && (error.name === "TimeoutError" || /\b(?:timed out|ETIMEDOUT)\b/iu.test(message))) return "timeout";
  if (/\bexited \d+\b|\bLast lines:|\bcommand failed\b/u.test(message)) return "command";
  if (/\bgit\b|\bfatal: /u.test(message)) return "git";
  if (code === "CONFIG_INVALID") return "config";
  return "internal";
}
