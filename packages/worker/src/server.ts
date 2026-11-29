import { createServer, type Server } from "node:http";
import { AgentXError, PREPARE_SAVED_ENV_BUILD_FEATURE, WORKER_PING_FEATURES_FIELD, WorkerInvocationSchema, modelFailureCodeOf, noChangeFindingsFrom, readStop, redactText, type MachineUse, type Stop, type WorkerInvocation, type WorkerInvocationFeature } from "@agentx/contracts";
import { pinnedSavedEnvBuilder } from "./saved-env/builder.js";
import { WORKER_IMPLEMENTED_FEATURES } from "./implemented-features.js";
import type { JournalStatus, OperationJournal } from "./journal.js";
import { WorkerOperationCancelledError } from "./cancel.js";
import type { MachineMeter } from "./machine-meter.js";
import {
  invocationMatchesClaims,
  verifyInvokeAuthorization,
  type InvokeAuthentication,
  type InvokeRejection,
} from "./invoke-auth.js";
import { logBackgroundFailed, logInvocationStarted, logJournalEndNotRecorded, logTerminalCallbackFailed, type WorkerInvocationLog, type WorkerLogSink } from "./worker-log.js";

const MAX_INVOCATION_BYTES = 1_048_576;

export interface WorkerExecutor {
  execute(invocation: WorkerInvocation): Promise<unknown>;
  /** Live steer (steer-invocation.ts): answers a `steer` invocation on the same request. Absent: the invocation is refused (the worker does not list the feature). */
  steer?(invocation: Extract<WorkerInvocation, { kind: "steer" }>): Promise<Record<string, unknown>>;
  /** Live interaction A2: answers a `peek` invocation (a read-only look at the working tree) on the same request. Absent: refused. */
  peek?(invocation: Extract<WorkerInvocation, { kind: "peek" }>): Promise<Record<string, unknown>>;
  /** Explicitly implemented invocation extensions; never inferred from parser acceptance alone. */
  invocationFeatures?: readonly WorkerInvocationFeature[];
  /** Feature-specific optional runtime gates are reported independently of ordinary worker health. */
  invocationFeatureDiagnostics?: Readonly<Record<string, unknown>>;
  /**
   * Listed features this worker cannot use right now (for example application CHECKS while the executor image is missing), answered from what it already knows:
   * /ping never waits on anything slow, because the broker's probes give up after 2 to 3 seconds. Each is left out of the list the dispatcher reads, and its
   * diagnostic says why. Features the executor does not name stay listed.
   */
  withheldInvocationFeatures?(): Readonly<Partial<Record<WorkerInvocationFeature, unknown>>>;
  /** Every feature `withheldInvocationFeatures` may name. If asking throws, all of these are withheld (fail closed). */
  withholdableInvocationFeatures?: readonly WorkerInvocationFeature[];
  /**
   * Why this worker cannot run tasks at all, found at start (for example worker scratch, worker-scratch.ts). /ping then answers the way a failed boot does (boot.sh's report_boot_failure):
   * 503 and `{"status":"BootFailed","reason":...}`. The broker already reads that: a provisioning session fails at once, and a READY one counts it as a failed probe and is recycled.
   */
  bootFailure?: string;
}

export interface WorkerTerminalResult {
  operationId: string;
  status: "SUCCEEDED" | "FAILED" | "CANCELLED";
  result?: unknown;
  error?: string;
  /** W-STOP: the spending limit that stopped the run, beside the error's words (the broker never reads the words to tell). */
  stop?: Stop;
  /** MEASURE: what a preparation or task used of its machine (see machine-meter.ts), sent beside the result. Absent when nothing was measured. */
  machineUse?: MachineUse;
}

/**
 * Waits before each retry of a failed terminal callback: long enough to outlast real AWS
 * throttling, so the broker's retry of a temporary error can succeed (about 40 s in all).
 */
export const TERMINAL_CALLBACK_RETRY_DELAYS_MS = [2_000, 8_000, 30_000] as const;

export interface WorkerServerCallbacks {
  onTerminal?: (result: WorkerTerminalResult, invocation: WorkerInvocation) => Promise<void>;
  /** MEASURE: starts measuring a preparation or a task (machine-meter.ts). Absent in tests that do not look. */
  machineMeter?: () => MachineMeter;
  /** Injectable wait between terminal callback retries; tests pass one that does not wait. */
  retrySleep?: (ms: number) => Promise<void>;
  /** Where the structured per-invocation lines go (worker-log.ts). Absent: no lines, as in tests that do not look. */
  log?: WorkerLogSink;
}

export interface WorkerServerState {
  journal: OperationJournal;
  executor: WorkerExecutor;
  callbacks: WorkerServerCallbacks;
  activeOperations: Set<string>;
  invocationFeatures: readonly string[];
  invocationFeatureDiagnostics?: Readonly<Record<string, unknown>>;
  /** See `WorkerExecutor.bootFailure`. */
  bootFailure?: string;
  /** Required by the deployed worker; injectable for in-process tests. */
  invokeAuthentication?: InvokeAuthentication;
}

export function createWorkerServerState(
  journal: OperationJournal,
  executor: WorkerExecutor,
  callbacks: WorkerServerCallbacks = {},
  invokeAuthentication?: InvokeAuthentication,
): WorkerServerState {
  return {
    journal,
    executor,
    callbacks,
    activeOperations: new Set(),
    invocationFeatures: [...WORKER_IMPLEMENTED_FEATURES, ...(executor.invocationFeatures ?? [])],
    ...(executor.invocationFeatureDiagnostics === undefined ? {} : { invocationFeatureDiagnostics: executor.invocationFeatureDiagnostics }),
    ...(executor.bootFailure === undefined ? {} : { bootFailure: executor.bootFailure }),
    ...(invokeAuthentication === undefined ? {} : { invokeAuthentication }),
  };
}

/**
 * Whether the worker is still running an operation other than `operationId`. The worker accepts an invocation without waiting for the earlier ones, so the broker may have written
 * an operation off as lost while it still runs here.
 */
export function anotherOperationActive(state: Pick<WorkerServerState, "activeOperations">, operationId: string): boolean {
  return [...state.activeOperations].some((active) => active !== operationId);
}

/** What /ping lists: the features this build implements, less those the executor withholds right now (and why). */
export function advertisedInvocationFeatures(state: WorkerServerState): { features: string[]; withheld: Readonly<Record<string, unknown>> } {
  let withheld: Readonly<Record<string, unknown>> = {};
  try { withheld = state.executor.withheldInvocationFeatures?.() ?? {}; } catch {
    withheld = Object.fromEntries((state.executor.withholdableInvocationFeatures ?? []).map((feature) => [feature, { status: "unavailable", reason: "availability-check-failed" }]));
  }
  if (!pinnedSavedEnvBuilder(process.env["AGENTX_SAVED_ENV_BUILDER_IMAGE"])) withheld = { ...withheld, [PREPARE_SAVED_ENV_BUILD_FEATURE]: { status: "unavailable", reason: "builder_not_configured" } };
  return { features: state.invocationFeatures.filter((feature) => !Object.hasOwn(withheld, feature)), withheld };
}

export async function handleWorkerRequest(request: Request, state: WorkerServerState): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/ping") {
    // Not Healthy and no feature list: the same body the boot script's failure responder serves, which the broker already treats as a worker to stop using (session-steps.ts BootFailed).
    if (state.bootFailure !== undefined) return response(503, { status: "BootFailed", reason: state.bootFailure.slice(0, 300) });
    const { features, withheld } = advertisedInvocationFeatures(state);
    const diagnostics = { ...state.invocationFeatureDiagnostics, ...withheld };
    return response(200, {
      status: state.activeOperations.size === 0 ? "Healthy" : "HealthyBusy",
      activeOperations: state.activeOperations.size,
      // Spec 053: the optional invocation fields this build parses and can use now; the dispatcher sends one only when listed.
      [WORKER_PING_FEATURES_FIELD]: features,
      ...(Object.keys(diagnostics).length === 0 ? {} : { invocationFeatureDiagnostics: diagnostics }),
    });
  }
  if (request.method === "POST" && url.pathname === "/invocations") {
    const verified = state.invokeAuthentication
      ? verifyInvokeAuthorization(request.headers.get("authorization"), state.invokeAuthentication)
      : undefined;
    if (verified && !verified.ok) return unauthorized(verified.reason, state.invokeAuthentication);
    try {
      const text = await request.text();
      if (Buffer.byteLength(text, "utf8") > MAX_INVOCATION_BYTES) {
        return response(413, { error: "invocation is too large" });
      }
      const invocation = WorkerInvocationSchema.parse(JSON.parse(text) as unknown);
      if (verified && !invocationMatchesClaims(invocation, verified.claims)) return unauthorized("invocation_mismatch");
      // A live steer is answered on this request and is not an operation: no journal record of its own here, no background run, no terminal callback.
      if (invocation.kind === "steer") {
        if (state.executor.steer === undefined) return response(400, { error: "live steer is not supported by this worker" });
        return response(200, await state.executor.steer(invocation));
      }
      // A peek is answered on this request and is not an operation: no journal record, no background run, no terminal callback.
      if (invocation.kind === "peek") {
        if (state.executor.peek === undefined) return response(400, { error: "peek is not supported by this worker" });
        return response(200, await state.executor.peek(invocation));
      }
      const accepted = await state.journal.accept(invocation);
      if (!accepted.duplicate) {
        state.activeOperations.add(invocation.operationId);
        queueMicrotask(() => {
          void executeInBackground(invocation, state).catch(backgroundFailure(state, invocation));
        });
      }
      return response(200, {
        accepted: true,
        operationId: invocation.operationId,
        status: accepted.duplicate ? accepted.record.status : "ACCEPTED",
        duplicate: accepted.duplicate,
      });
    } catch (error) {
      const conflict = error instanceof AgentXError && error.code === "IDEMPOTENCY_CONFLICT";
      return response(conflict ? 409 : 400, {
        error: error instanceof Error ? error.message : "invalid invocation",
      });
    }
  }
  return response(404, { error: "not found" });
}

export function startWorkerServer(
  state: WorkerServerState,
  options: { port?: number; host?: string } = {},
): Server {
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size <= MAX_INVOCATION_BYTES) chunks.push(chunk);
    });
    incoming.on("end", () => {
      if (size > MAX_INVOCATION_BYTES) {
        outgoing.writeHead(413, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ error: "invocation is too large" }));
        return;
      }
      const host = incoming.headers.host ?? "127.0.0.1";
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
        else if (value !== undefined) headers.set(name, value);
      }
      const request = new Request(`http://${host}${incoming.url ?? "/"}`, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
      });
      void handleWorkerRequest(request, state).then(async (result) => {
        outgoing.writeHead(result.status, Object.fromEntries(result.headers.entries()));
        outgoing.end(Buffer.from(await result.arrayBuffer()));
      });
    });
  });
  server.listen(options.port ?? 8080, options.host ?? "0.0.0.0");
  return server;
}

/** How an operation a cancel already ended reads in the journal: the cancel's own write stands, whatever the run did after it. */
const STOPPED_IN_JOURNAL: ReadonlySet<JournalStatus> = new Set(["CANCELLED", "INTERRUPTED"]);
const ENDED_IN_JOURNAL: ReadonlySet<JournalStatus> = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);
type EndStatus = "SUCCEEDED" | "FAILED" | "CANCELLED";

/** The end the journal already holds when it is not `wanted` (a cancel ended the operation while its run was finishing, or the other way round); undefined when there is none. */
async function endStanding(state: WorkerServerState, operationId: string, wanted: EndStatus): Promise<{ status: EndStatus; error?: string } | undefined> {
  const current = await state.journal.get(operationId);
  if (current === undefined || !ENDED_IN_JOURNAL.has(current.status) || current.status === wanted) return undefined;
  return { status: STOPPED_IN_JOURNAL.has(current.status) ? "CANCELLED" : current.status as EndStatus, ...(current.error === undefined ? {} : { error: current.error }) };
}

/**
 * Writes the operation's end in the journal and answers the terminal result to report. The journal is read first: a cancel can end the operation (its own write, from the cancel invocation) while the run is passing its last
 * check, and a terminal journal result is immutable, so the run then reports what the cancel recorded (CANCELLED) and never tries to change it. A journal fault is never allowed to stop the worker: the end is reported as the run knows it.
 * `fields` are what the run's own end carries (its result, its words); a run that a cancel had already ended reports only the cancel's.
 */
async function recordEnd(state: WorkerServerState, invocation: WorkerInvocation, wanted: EndStatus, journalError: string | undefined, fields: Record<string, unknown>): Promise<WorkerTerminalResult> {
  const operationId = invocation.operationId;
  let ended: Awaited<ReturnType<typeof endStanding>>;
  try {
    ended = await endStanding(state, operationId, wanted);
    if (ended === undefined) await state.journal.transition(operationId, wanted, journalError);
  } catch (fault) {
    // A cancel may have ended it between the read and the write; any other fault leaves the end as the run knows it.
    ended = await endStanding(state, operationId, wanted).catch(() => undefined);
    if (ended === undefined && state.callbacks.log !== undefined) logJournalEndNotRecorded(state.callbacks.log, { invocation, outcome: wanted, error: fault });
  }
  return ended === undefined ? { operationId, status: wanted, ...fields } : { operationId, status: ended.status, ...(ended.error === undefined ? {} : { error: ended.error }) };
}

/** What a failure of the background run itself (not of the operation: the operation's end is always reported) leaves: one line, so it is never silent. */
function backgroundFailure(state: WorkerServerState, invocation: WorkerInvocation): (error: unknown) => void {
  return (error) => { if (state.callbacks.log !== undefined) logBackgroundFailed(state.callbacks.log, { invocation, error }); };
}

/** The worker's own line for how the operation ended, written after the end is decided (the journal may have turned a failure into the cancel's CANCELLED). */
function logEnded(log: WorkerInvocationLog | undefined, status: WorkerTerminalResult["status"], error?: unknown): void {
  if (status === "FAILED") log?.failed(error);
  else log?.finished(status === "SUCCEEDED" ? "succeeded" : "cancelled");
}

async function executeInBackground(invocation: WorkerInvocation, state: WorkerServerState): Promise<void> {
  let terminal: WorkerTerminalResult;
  const meter = invocation.kind === "prepare" || invocation.kind === "task" ? state.callbacks.machineMeter?.() : undefined;
  const log: WorkerInvocationLog | undefined = state.callbacks.log === undefined ? undefined : logInvocationStarted(state.callbacks.log, invocation);
  try {
    await state.journal.transition(invocation.operationId, "RUNNING");
    const result = await state.executor.execute(invocation);
    terminal = await recordEnd(state, invocation, "SUCCEEDED", undefined, result === undefined ? {} : { result });
    logEnded(log, terminal.status);
  } catch (error) {
    terminal = await recordFailure(state, invocation, error);
    logEnded(log, terminal.status, error);
  } finally {
    state.activeOperations.delete(invocation.operationId);
  }
  // A fault in measuring never changes how the run ended.
  const machineUse = await meter?.stop().catch(() => undefined);
  await reportTerminal(state, machineUse === undefined ? terminal! : { ...terminal!, machineUse }, invocation);
}

/** The end of a run that threw: cancelled (the run was stopped) or failed, with what each carries. */
async function recordFailure(state: WorkerServerState, invocation: WorkerInvocation, error: unknown): Promise<WorkerTerminalResult> {
  if (error instanceof WorkerOperationCancelledError) return recordEnd(state, invocation, "CANCELLED", error.message, { error: error.message, ...checksResult(error) });
  // Redacted before the journal stores it on disk or the terminal callback sends it: an error can carry a command's or Git's output (#170).
  const message = redactText(error instanceof Error ? error.message : "worker execution failed");
  // A run a cancel already stopped that then failed (its session was aborted under it) was stopped, not failed.
  return recordEnd(state, invocation, "FAILED", message, { error: message, ...stopResult(error), ...checksResult(error) });
}

/** W-STOP: the typed stop an error carries (a spent budget's `stop`), as a field of the terminal result; none for any other failure. */
function stopResult(error: unknown): { stop?: Stop } {
  const stop = typeof error === "object" && error !== null && "stop" in error ? readStop(error.stop) : undefined;
  return stop === undefined ? {} : { stop };
}

/**
 * Spec 051 Ruling Y: a task that ends failed or cancelled with a regression AgentX found carries its report, so the
 * broker keeps the regression standing. No other failure sends a result.
 */
function checksResult(error: unknown): { result?: { checks?: unknown; workflowDependenciesResult?: unknown; noChangeFindings?: unknown; workflowMode?: unknown; setupProposal?: unknown; setupRunSummary?: unknown; modelFailureCode?: unknown } } {
  // F5: a stopped setup run's own report (its partial proposal and summary; the broker reads both again) is the whole result.
  const setupRun = error instanceof WorkerOperationCancelledError && typeof error.setupRunResult === "object" && error.setupRunResult !== null ? error.setupRunResult as Record<string, unknown> : undefined;
  if (setupRun?.["workflowMode"] === "SETUP_AGENT") return { result: { workflowMode: "SETUP_AGENT", ...(setupRun["setupProposal"] === undefined ? {} : { setupProposal: setupRun["setupProposal"] }), ...(setupRun["setupRunSummary"] === undefined ? {} : { setupRunSummary: setupRun["setupRunSummary"] }) } };
  const checks = typeof error === "object" && error !== null && "checks" in error ? error.checks : undefined;
  const workflowDependenciesResult = typeof error === "object" && error !== null && "workflowDependenciesResult" in error ? error.workflowDependenciesResult : undefined;
  // A coding run that left the code as it was carries what it found (already redacted and bounded by the run; redacted again here, as every failure's text is).
  const noChangeFindings = typeof error === "object" && error !== null && "noChangeFindings" in error ? noChangeFindingsFrom(error.noChangeFindings) : undefined;
  // DR-KEY-1 (B): a failed model call's fixed code (never its words), which the broker learns from.
  const modelFailureCode = modelFailureCodeOf(error);
  return checks === undefined && workflowDependenciesResult === undefined && noChangeFindings === undefined && modelFailureCode === undefined ? {} : {
    result: { ...(checks === undefined ? {} : { checks }), ...(workflowDependenciesResult === undefined ? {} : { workflowDependenciesResult }), ...(noChangeFindings === undefined ? {} : { noChangeFindings }), ...(modelFailureCode === undefined ? {} : { modelFailureCode }) },
  };
}

async function reportTerminal(
  state: WorkerServerState,
  terminal: WorkerTerminalResult,
  invocation: WorkerInvocation,
): Promise<void> {
  const { onTerminal, retrySleep = sleep } = state.callbacks;
  if (!onTerminal) return;
  let lastError: unknown;
  for (let attempt = 0; attempt <= TERMINAL_CALLBACK_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await onTerminal(terminal, invocation);
      return;
    } catch (error) {
      lastError = error;
      const delay = TERMINAL_CALLBACK_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined) await retrySleep(delay);
    }
  }
  // Every try failed: the broker never heard how this operation ended. Said out loud (and counted: infra alarms on the line) instead of leaving a stream that looks as if the worker simply stopped.
  if (state.callbacks.log !== undefined) logTerminalCallbackFailed(state.callbacks.log, { invocation, outcome: terminal.status, attempts: TERMINAL_CALLBACK_RETRY_DELAYS_MS.length + 1, error: lastError });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unauthorized(reason: InvokeRejection, own?: { workspaceId: string; generation: number }): Response {
  // A signed token that names another workspace or generation was sent to the wrong machine (its address was reused): the answer says whose machine this is, so the dispatcher's log holds both sides. The ids are
  // not secret, and are given only after the signature checked (a caller that cannot sign is told the reason alone).
  const whose = own !== undefined && (reason === "wrong_workspace" || reason === "wrong_generation") ? { workspaceId: own.workspaceId, generation: own.generation } : {};
  return Response.json(
    { error: "invocation is not authorized", reason, ...whose },
    { status: 401, headers: { "cache-control": "no-store", "www-authenticate": "AgentX-Invoke" } },
  );
}

function response(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
