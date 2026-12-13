// AI behaviour checks: the worker's binding of the stage's ports to the real things (PROMPT-CHECKS-DESIGN-1213 3.5). Everything trusted is built here from the invocation's own payload and the check's pinned candidate; nothing comes from the sandbox
// or the repository's word:
//  - THE ROUND: `createFreshEvalSandbox`, unchanged (a new sealed round network, the model helper, one non-root container with no outside DNS, one commit's checkout). One round per case and side, the runner told to run the case 3 times. The same
//    runner runs on both sides: the candidate's copy of the runner file is put on the base checkout too, and the frozen case is written beside it by the worker (`.rovara/prompt-cases.json`).
//  - THE MODEL ROUTE: the product route over the bridge socket, under ONE whole-stage hold made from the plan's digest and the project's budget (`createEvalGatewayAccess` + `openMeteredStage`); the app's model is whatever its code asks for, on the
//    project's own row. Every call is counted and bounded by the stage, and its answer is read at the bridge (`capturingCall`), never from what the runner prints.
//  - THE JUDGES: the task's own model routes (`judgeCandidatesOf`), a text in and a text out, outside the sandbox.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  EVAL_BEDROCK_ROW, PROMPT_ANSWERS_PATH, PROMPT_CASES_PACK_PATH, PROMPT_CHECK_LIMITS, evalImageDigestOf, productFamilyOf, productPlainOf,
  type ModelEgressFrame, type PromptCheck, type PromptChecksPayload, type PromptNotCompared, type PromptNotRunReason, type PromptRunner,
} from "@agentx/contracts";
import type { DockerCli } from "../docker-cli.js";
import { createProcessCandidateGit } from "../e2e-candidate-source.js";
import { withIsolatedGit } from "../isolated-git.js";
import { createBridgedEvalExec, createFreshEvalSandbox, freshEvalSandboxOffered, FRESH_EVAL_RUN_MAX_MS, type FreshEvalSandboxConfig } from "./eval-bridged-exec.js";
import { evalChangedPrompt } from "./eval-changed-prompt.js";
import { createEvalGatewayAccess } from "./eval-gateway-access.js";
import { createEvalMeter } from "./eval-model-access.js";
import { EvalSandboxRunFailure } from "./eval-run-diagnostic.js";
import { createEvalRunner } from "./eval-runner.js";
import { openMeteredStage, type MeteredEvalStage } from "./eval-spend-guard.js";
import { callsByRun, capturingCall, type CapturedCall } from "./prompt-check-answers.js";
import type { PromptJudgeCandidate } from "./prompt-check-judge.js";
import type { PromptCaseRunResult, PromptCheckPorts } from "./prompt-check-stage.js";
import { readContainedReport } from "./report-file.js";
import { promptInstallFor, type PromptInstall } from "./prompt-check-install.js";
import { EVAL_WORKER_IMAGE_VARIABLE } from "./eval-wiring.js";

/** What the worker host gives the binding. */
export interface PromptCheckHost {
  readonly environment: NodeJS.ProcessEnv;
  readonly docker: DockerCli;
  /** `setupWorkspaceKey(rootPath)`. */
  readonly workspaceKey: () => Promise<string>;
  /** The gateway's https origin (checked: `evalGatewayOriginFrom`) and the task-token source for it. Absent: the checks read "not connected". */
  readonly gateway?: { readonly origin: string; readonly tokenSource: () => Promise<string>; readonly fetch?: typeof fetch } | undefined;
  /** The judges the task's model routes offer, in order of preference. */
  readonly judges: readonly PromptJudgeCandidate[];
  /** Test seams. */
  readonly make?: (config: FreshEvalSandboxConfig) => ReturnType<typeof createFreshEvalSandbox>;
  /** The app's dependency install for one side's commit (default: the clean proof round's planner on a fresh checkout, `promptInstallFor`). */
  readonly install?: (input: { side: "old" | "new"; commit: string; signal: AbortSignal }) => Promise<PromptInstall>;
  readonly runDir?: string;
  readonly now?: () => number;
}

/** The pinned facts of the check round (`pinnedFreshRepository`). */
export interface PromptCheckPin {
  readonly directory: string; readonly baseCommit: string; readonly candidateCommit: string;
  readonly round: { readonly workingSandbox: string | null; readonly roundBudgetMs: number; readonly scratchDir: string };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * The worker's model pin when the app's own code chooses the model: a frame is allowed when it names the project's row and the one path shape of that row (any model name in it). The model itself is whatever the customer's code asks for; the
 * gateway's own checks (the key's connection, the held budget) still stand behind this.
 */
export function rowOnlyPin(rowId: string): (frame: ModelEgressFrame) => boolean {
  const plain = productPlainOf(rowId);
  const model = "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
  const pattern = rowId === EVAL_BEDROCK_ROW ? new RegExp(`^/model/[^/]{1,200}/(?:converse|converse-stream|invoke|invoke-with-response-stream)$`, "u")
    : plain !== undefined ? new RegExp(`^(?:${plain.plain.paths.map(escapeRegExp).join("|")})$`, "u")
      : rowId === "vertex" ? new RegExp(`^/(?:v1|v1beta1)/projects/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})/locations/(?:global|[a-z]{2,15}-[a-z]{2,15}[0-9]{1,2})/publishers/google/models/${model}:(?:generateContent|streamGenerateContent)$`, "u")
        : new RegExp(`^/v1(?:beta)?/models/${model}:(?:generateContent|streamGenerateContent)$`, "u");
  return (frame) => frame.row === rowId && pattern.test(frame.path);
}

/** The runner's own file at the candidate commit (at most 64 KiB), or undefined. The path is the plan's (checked by its schema); it is read as a blob of the commit, never from a working tree. */
export async function candidateFile(directory: string, commit: string, path: string, signal: AbortSignal): Promise<Buffer | undefined> {
  try {
    return await withIsolatedGit(directory, "read", async (git) => {
      const options = { index: "none" as const, signal, timeout: 30_000 };
      const size = (await git.text(["cat-file", "-s", `${commit}:${path}`], { ...options, maxBuffer: 64 })).trim();
      if (!/^\d{1,6}$/u.test(size) || Number(size) > 64 * 1024) return undefined;
      return await git.bytes(["cat-file", "blob", `${commit}:${path}`], { ...options, maxBuffer: 64 * 1024 + 64 });
    });
  } catch { return undefined; }
}

/** The fixed reason a failed round or stage gives (never the app's, the repository's or the provider's own words). */
function reasonOfFailure(error: unknown, stage: MeteredEvalStage | undefined, signal: AbortSignal): PromptNotRunReason | PromptNotCompared {
  if (signal.aborted) return "stopped";
  const callFailure = stage?.callFailure() ?? stage?.failure();
  if (callFailure !== undefined) return callFailure === "cap" ? "budget_not_held" : callFailure === "key_refused" ? "no_ai_key" : "provider_unavailable";
  return error instanceof EvalSandboxRunFailure ? "app_did_not_start" : "app_did_not_start";
}

/** What the runner wrote: per case id, per run, what the app printed and how many model calls the run made. */
function readAnswersFile(text: string, id: string, runs: number): { printed: (string | undefined)[]; calls: (number | undefined)[] } | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    const entry = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[id] : undefined;
    const list = typeof entry === "object" && entry !== null ? (entry as { runs?: unknown }).runs : undefined;
    if (!Array.isArray(list) || list.length !== runs) return undefined;
    const rows = list.map((row) => (typeof row === "object" && row !== null ? (row as { printed?: unknown; calls?: unknown }) : {}));
    return { printed: rows.map((row) => (typeof row.printed === "string" ? row.printed.slice(0, PROMPT_CHECK_LIMITS.shownChars) : undefined)), calls: rows.map((row) => (typeof row.calls === "number" ? row.calls : undefined)) };
  } catch { return undefined; }
}

/** The cases file the runner reads: the one frozen case, written by the worker. */
const casesPackOf = (check: Pick<PromptCheck, "id" | "input">): string => JSON.stringify({ cases: [{ id: check.id, input: check.input }] });

/** One finished run of a case, read: the answers the runner wrote, matched to the calls the bridge saw. The answers and the models are the bridge's; the runner only says which call belongs to which run. */
async function caseRunResult(done: Awaited<ReturnType<ReturnType<typeof createEvalRunner>>>, request: { check: Pick<PromptCheck, "id">; runs: number }, sink: readonly CapturedCall[], calls: number): Promise<PromptCaseRunResult> {
  const read = await readContainedReport({ root: done.report.root, cwd: done.report.cwd, argument: done.report.argument, maxBytes: 256 * 1024, notBeforeMs: done.report.notBeforeMs });
  if (!read.ok) return { ok: false, reason: "runner_wrote_nothing", calls };
  const answers = readAnswersFile(read.bytes.toString("utf8"), request.check.id, request.runs);
  if (answers === undefined) return { ok: false, reason: "runner_wrote_nothing", calls };
  if (sink.length === 0) return { ok: false, reason: "model_not_known", calls };
  const grouped = callsByRun(sink, request.runs, answers.calls);
  if (grouped === undefined) return { ok: false, reason: sink.length > request.runs * PROMPT_CHECK_LIMITS.callsPerRun ? "too_many_calls" : "answer_unreadable", calls };
  if (grouped.some((group) => group.length > PROMPT_CHECK_LIMITS.callsPerRun)) return { ok: false, reason: "too_many_calls", calls };
  return {
    ok: true, calls,
    // The answer of a run is the last answer the model gave in it (read at the bridge); what the app printed is kept beside it.
    runs: grouped.map((group, index) => {
      const answered = [...group].reverse().find((call) => call.answer !== undefined);
      return { answer: answered?.answer, printed: answers.printed[index], model: group.find((call) => call.model !== undefined)?.model, carriesInput: answered?.carriesInput === true };
    }),
    changedCalls: done.changedPromptCalls,
    // The coverage guard's second half (review 1213): the digests of every request this side made, so the stage can see whether any new-side request differs from every old-side one.
    requests: sink.flatMap((call) => (call.request === undefined ? [] : [call.request])),
  };
}

/**
 * The ports for one CHECKS invocation, or the fixed reason the run cannot happen. `payload` is the broker's, checked against the plan's digest by the caller; `pin` is this check's pinned candidate. Never throws.
 */
export function createPromptCheckPorts(input: { host: PromptCheckHost; payload: PromptChecksPayload; runner: PromptRunner; pin: PromptCheckPin | undefined; signal: AbortSignal }): { ports: PromptCheckPorts; close: () => Promise<{ calls: number; costMicros?: number }> } | PromptNotRunReason {
  const { host, payload, runner, pin } = input;
  const access = payload.access;
  if (access === undefined) return "no_ai_key";
  // Review 1213: the cap is the TASK's across its passes: an earlier run's spend (the broker's sum of the gateway's own counts) is taken off what this run holds. Nothing left: the budget cannot be held.
  const left = access.hold.maxCostMicros - (payload.spentMicros ?? 0);
  if (left < 1) return "budget_not_held";
  if (host.gateway === undefined) return "not_connected";
  if (pin === undefined) return "no_fresh_sandbox";
  const image = host.environment[EVAL_WORKER_IMAGE_VARIABLE]?.trim();
  if (image === undefined || evalImageDigestOf(image) === undefined || typeof host.docker?.run !== "function" || !freshEvalSandboxOffered(host.environment)) return "no_fresh_sandbox";
  if (productFamilyOf(access.row) === undefined) return "model_not_known";
  const [executable, ...args] = runner.command;
  if (executable === undefined) return "runner_missing";
  const meter = createEvalMeter(createEvalGatewayAccess(host.gateway.origin, host.gateway.tokenSource, { ...(host.gateway.fetch === undefined ? {} : { fetch: host.gateway.fetch }), ...(access.hold.claim === undefined ? {} : { planClaim: access.hold.claim }) }));
  const grant = { company: access.hold.company, project: access.hold.project, selection: access.hold.selection, role: "owner" as const, inputsDigest: access.hold.inputsDigest, provider: "customer" as const, connected: true, maxCalls: access.hold.maxCalls, maxCostMicros: access.hold.maxCostMicros };
  let stage: Promise<MeteredEvalStage | undefined> | undefined;
  // The WHOLE stage's budget is held once, before the first call of any case, and released when the stage closes.
  const held = (): Promise<MeteredEvalStage | undefined> => (stage ??= openMeteredStage({ grant, meter, calls: grant.maxCalls, costMicros: left }));
  const pinModel = rowOnlyPin(access.row);
  const root = host.runDir ?? host.environment["TMPDIR"] ?? "/tmp";
  // Review 1213 (finish a): the app's dependencies, planned once per side from that side's own commit the clean-proof way and installed in each sealed round before its network exists.
  const installs = new Map<"old" | "new", Promise<PromptInstall>>();
  const installOf = (side: "old" | "new", signal: AbortSignal): Promise<PromptInstall> => {
    let found = installs.get(side);
    if (found === undefined) {
      const commit = side === "old" ? pin.baseCommit : pin.candidateCommit;
      found = (host.install ?? ((request) => promptInstallFor({ directory: pin.directory, commit: request.commit, image, scratchDir: join(pin.round.scratchDir, `deps-${request.side}`), signal: request.signal })))({ side, commit, signal }).catch((): PromptInstall => ({ ok: false }));
      installs.set(side, found);
    }
    return found;
  };

  const runCase = async (request: { side: "old" | "new"; check: PromptCheck; runs: number; signal: AbortSignal }): Promise<PromptCaseRunResult> => {
    const opened = await held();
    if (opened === undefined) return { ok: false, reason: "budget_not_held" };
    if (request.signal.aborted) return { ok: false, reason: "stopped" };
    const sink: CapturedCall[] = [];
    const before = opened.usage().calls;
    const runnerBytes = runner.file === undefined ? undefined : await candidateFile(pin.directory, pin.candidateCommit, runner.file, request.signal);
    if (runner.file !== undefined && runnerBytes === undefined) return { ok: false, reason: "runner_missing" };
    const install = await installOf(request.side, request.signal);
    if (!install.ok) return { ok: false, reason: "no_install_recipe" };
    const config: FreshEvalSandboxConfig = {
      ...(install.environment === undefined ? {} : { evalEnvironment: install.environment }),
      docker: host.docker, image, workspace: await host.workspaceKey(), taskId: `${request.check.id}-${request.side}`,
      roundBudgetMs: Math.min(Math.max(1, Math.floor(pin.round.roundBudgetMs)), FRESH_EVAL_RUN_MAX_MS),
      repository: { directory: pin.directory, baseCommit: pin.baseCommit, candidateCommit: pin.candidateCommit },
      command: { executable, args, cwd: runner.cwd ?? "." }, report: { cwd: ".", argument: PROMPT_ANSWERS_PATH }, rowId: access.row,
      scratchDir: pin.round.scratchDir, workingSandbox: pin.round.workingSandbox, environment: host.environment,
      // The commit's own files, then the frozen case and (for the base side) the change's copy of the runner: the same runner on both sides.
      materialize: async (repositoryRoot, commit, destination, signal) => {
        const gitScratch = join(pin.round.scratchDir, `m-${request.check.id}-${request.side}`);
        await mkdir(gitScratch, { recursive: true, mode: 0o700 });
        await createProcessCandidateGit(gitScratch).materializeInto(repositoryRoot, commit, destination, signal);
        await mkdir(join(destination, ".rovara"), { recursive: true, mode: 0o755 });
        await writeFile(join(destination, PROMPT_CASES_PACK_PATH), casesPackOf(request.check), { mode: 0o644 });
        if (runnerBytes !== undefined && runner.file !== undefined) {
          const target = join(destination, runner.file);
          await mkdir(dirname(target), { recursive: true, mode: 0o755 });
          await rm(target, { force: true });
          await writeFile(target, runnerBytes, { mode: 0o755 });
        }
      },
      ...(host.now === undefined ? {} : { now: host.now }),
    };
    const sandbox = (host.make ?? createFreshEvalSandbox)(config);
    const exec = createBridgedEvalExec({ sandbox, runDir: root, modelAllowed: pinModel, changedPrompt: evalChangedPrompt, ...(host.now === undefined ? {} : { now: host.now }) });
    try {
      const done = await createEvalRunner(exec)({ side: request.side, ids: [request.check.id], runs: request.runs as 1 | 2 | 3, call: capturingCall(opened.call, sink, request.check.input), signal: request.signal });
      const calls = opened.usage().calls - before;
      if (request.signal.aborted) return { ok: false, reason: "stopped", calls };
      return await caseRunResult(done, request, sink, calls);
    } catch (error) {
      return { ok: false, reason: reasonOfFailure(error, opened, request.signal), calls: opened.usage().calls - before };
    }
  };
  const close = async (): Promise<{ calls: number; costMicros?: number }> => {
    const opened = await stage?.catch(() => undefined);
    if (opened === undefined) return { calls: 0, costMicros: 0 };
    await opened.close();
    return opened.usage();
  };
  return { ports: { runCase, judges: host.judges, close }, close };
}
