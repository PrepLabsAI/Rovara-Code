import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  PLAN_DRY_RUN_SCHEMA_VERSION, PLAN_DRY_RUN_TOTAL_BUDGET_MS, PlanDryRunReportSchema, builtinFileCheckOf, parsePlanDocument, planDryRunCommandSha256, withCheckBaseSha,
  type PlanDryRunClass, type PlanDryRunReport, type PlanDryRunUnavailableReason,
} from "@agentx/contracts";
import { ROVARA_CREATED_LABEL, ROVARA_RUN_LABEL, createProcessDockerCli, type DockerCli } from "@agentx/verifier";
import { awkFileOperands, awkWroteDiagnostic } from "./plan-dry-run-awk.js";
import { materializeBaseSource } from "./baseline-source-export.js";
import type { CandidateRepositoryInput } from "./verification/candidate.js";
import { workflowE2EApplicationRuntimeConfig } from "./workflow-e2e-application-runtime.js";

/**
 * PLANDRYRUN. While it plans, the worker tries each check a coding plan proposes on the code as the task started, and reports a fixed class per check (see
 * PlanDryRunReportSchema) and nothing else: no output, no exit code, no message. The commands are model-written and run BEFORE anyone approves them, so:
 *
 * - They never run in the workspace. The task's base commit is written as plain files into a fresh folder (baseline-source-export.ts, the safe git path) and that folder
 *   is mounted read-only into a throwaway container of the executor image (the one image certain to be on the host), started with no network, every capability dropped,
 *   a read-only root, a small memory-backed /tmp, no new privileges, resource limits and an unprivileged user, and with none of the worker's environment: Docker gives a
 *   container only the image's own variables plus the ones set here, so no worker credential, token or cloud variable exists in it.
 * - Their output is never read into a result: the Docker call returns it and this module drops it. The class comes from the exit code and the clock alone.
 * - The whole dry run is bounded (120 s for the checks, a check that the budget cannot start is "not-run"), each check also has its own timeout, and a container is
 *   removed by name after a timeout (the Docker CLI being killed does not stop it) and carries the labels the stale-run sweeper looks for.
 * - Nothing here ever fails or delays the planning run beyond the budget: any trouble is a fixed "UNAVAILABLE" reason. Only the operation's own cancellation throws.
 */

const MAX_CHECK_SECONDS = 1_800;
const REMOVE_TIMEOUT_MS = 15_000;
const SAFE_PATH = /^[A-Za-z0-9._/+-]+$/;
const GREP_LIKE = new Set(["grep", "egrep", "fgrep", "rg"]);
const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);
const TEST_LIKE = new Set(["test", "["]);
const AWK_LIKE = new Set(["awk", "gawk", "mawk"]);
/**
 * The programs, besides AgentX's own built-in file checks, whose result on the base export does not depend on installed dependencies or tools: plain grep, test and awk, run directly (no shell).
 * awk is tried so that an argument the program cannot read (a stray backslash before a quote, a double-escaped JSON string) shows as a broken check before anyone approves it. Only `awk`:
 * the executor image (Debian slim) has its mawk under that name and no gawk, so a check that names gawk would read as broken on a program that works on the worker.
 */
const TRIED_PROGRAMS = new Set(["grep", "egrep", "fgrep", "test", "awk"]);
const PREFLIGHT_TIMEOUT_MS = 15_000;
/** Blank in the container whatever the image sets, so an ambient proxy or Node option cannot change what a check does. */
const BLANKED_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_OPTIONS"].flatMap((name) => ["-e", `${name}=`]);

export interface ProposedCheckToTry { command: { cwd: string; executable: string; args: readonly string[]; timeoutSeconds: number } }

/** The checks a coding plan proposes, as the plan's own document reads them (all or nothing: an unreadable plan or block proposes nothing). */
export function proposedChecksOfPlan(planText: string, repositoryPaths: readonly string[]): ProposedCheckToTry[] {
  const read = parsePlanDocument(planText, { kind: "plan", checks: { repositoryPaths: [...repositoryPaths], required: [] } });
  if (!read.ok) return [];
  return (read.plan.checks?.proposed ?? []).map((check) => ({ command: { cwd: check.command.cwd, executable: check.command.executable, args: [...check.command.args], timeoutSeconds: check.command.timeoutSeconds } }));
}

/**
 * Whether a proposed check is tried at all. The export has no installed dependencies and the sandbox image has few tools, so `npm test`, `rg`, `git`, `pytest` and the like would
 * read as broken or failed on code they work fine on. Those are "not-checked": no container, no finding.
 */
export function dryRunTries(command: { executable: string; args: readonly string[] }, options: { builtinOnly?: boolean } = {}): boolean {
  return builtinFileCheckOf(command) !== undefined || (options.builtinOnly !== true && TRIED_PROGRAMS.has(command.executable));
}

/**
 * Which of a saved plan's proposed checks the planning worker tries: none (undefined) when it proposes none, or when the install is still pending and none is Rovara's built-in file check; only the built-in file checks
 * (`builtinOnly`) while the install is pending (any other check could read as broken or failing on a clone with no dependencies); otherwise every check `dryRunTries` allows.
 */
export function planDryRunScope(checks: readonly ProposedCheckToTry[], installPending: boolean, options: { probes?: boolean } = {}): { builtinOnly?: true } | undefined {
  if (!installPending) return checks.length > 0 ? {} : undefined;
  // A Python command's program is looked for in the task image whatever the install says (it does not depend on it): only that, so the file checks stay the only ones tried.
  return checks.some((check) => dryRunTries(check.command, { builtinOnly: true }) || (options.probes === true && pythonProgramOf(check.command) !== undefined)) ? { builtinOnly: true } : undefined;
}

/** The programs a planned Python check starts with: the interpreter, or the environment tool that runs the project's tests (`uv run pytest`, `poetry run pytest`). The image has `python3` only; a bare `python` is run as it (`pythonProgramOf`). */
const PYTHON_PROGRAM = /^(?:python(?:3(?:\.\d{1,2})?)?|uv|poetry)$/u;

/**
 * A planned check that starts with a Python program, directly (no shell, no path): the program whose presence in the task image the dry run can answer. Otherwise undefined. A bare `python` is looked for as `python3`: that is what the check
 * runners start for it when the folder has no project environment (verification/project-python.ts), so an image with only `python3` runs it.
 */
export function pythonProgramOf(command: { executable: string }): string | undefined {
  if (!PYTHON_PROGRAM.test(command.executable)) return undefined;
  return command.executable === "python" ? "python3" : command.executable;
}

const GREP_PROGRAMS = new Set(["grep", "egrep", "fgrep"]);

/** The file operands of the programs whose missing file is a failed check, not a broken one: grep (and its kin) and awk. */
const fileOperandsOf = (executable: string, args: readonly string[]): string[] =>
  GREP_PROGRAMS.has(executable) ? grepFileOperands(args) : executable === "awk" ? awkFileOperands(args) : [];

/** grep options that take a value in the next argument (or fused to the option); `-e` and `-f` also supply the pattern. */
const GREP_SHORT_WITH_VALUE = new Set(["e", "f", "m", "A", "B", "C", "d", "D"]);
const GREP_LONG_WITH_VALUE = new Set(["regexp", "file", "max-count", "after-context", "before-context", "context", "directories", "devices", "include", "exclude", "exclude-from", "exclude-dir", "label", "binary-files", "color", "colour"]);

/**
 * The file operands of a grep command line (not the pattern, not an option's value, not stdin `-`). A file operand that is not on the unchanged code means the check cannot pass
 * there: grep would exit 2, which is "could not run", but a missing file is the ordinary state of a file the change will create, so it is a failed check, not a broken one.
 */
export function grepFileOperands(args: readonly string[]): string[] {
  const operands: string[] = [];
  let patternGivenByOption = false;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!optionsEnded && arg === "--") { optionsEnded = true; continue; }
    if (!optionsEnded && arg.startsWith("--")) {
      const name = arg.slice(2).split("=")[0]!;
      if (name === "regexp" || name === "file") patternGivenByOption = true;
      if (!arg.includes("=") && GREP_LONG_WITH_VALUE.has(name)) index += 1;
      continue;
    }
    if (!optionsEnded && arg.startsWith("-") && arg !== "-") {
      // A cluster such as -qe: a value option ends it, and its value is the rest of the cluster or, when nothing follows, the next argument.
      for (let at = 1; at < arg.length; at += 1) {
        const flag = arg[at]!;
        if (!GREP_SHORT_WITH_VALUE.has(flag)) continue;
        if (flag === "e" || flag === "f") patternGivenByOption = true;
        if (at === arg.length - 1) index += 1;
        break;
      }
      continue;
    }
    operands.push(arg);
  }
  const files = patternGivenByOption ? operands : operands.slice(1);
  return files.filter((file) => file !== "-");
}

/**
 * What an exit code says about a check, from the program and the code alone (the output is never looked at), with one exception: awk. A program awk cannot parse exits 2 in mawk but 1 in gawk,
 * which is also its "no match" status, so the exit code cannot tell a broken program from a failed check. awk's own diagnostic can (`options.awkDiagnostic`, from `awkWroteDiagnostic`: only
 * that one yes or no leaves the caller; the text itself is never kept).
 */
export function classifyDryRunExit(executable: string, exitCode: number, options: { builtinFileCheck?: boolean; awkDiagnostic?: boolean } = {}): PlanDryRunClass {
  if (exitCode === 0) return "passed";
  // Docker's own failure to start or find the program (125 to 127) and a signal (128 and up: killed, out of memory): nothing was learned.
  if (exitCode === 125) return "not-run";
  if (exitCode === 126 || exitCode === 127 || exitCode >= 128) return "broken";
  // A built-in file check says what its exit code means (a file that is not there fails it), so a missing file on the unchanged code is a check that failed, not one that is broken.
  if (options.builtinFileCheck === true) return "failed";
  const name = executable.slice(executable.lastIndexOf("/") + 1);
  if (AWK_LIKE.has(name)) return options.awkDiagnostic === true ? "broken" : "failed";
  // A usage error of grep, a shell or test (2) says nothing about the code either.
  if (exitCode >= 2 && (GREP_LIKE.has(name) || SHELLS.has(name) || TEST_LIKE.has(name))) return "broken";
  return "failed";
}

export interface PlanDryRunInput {
  /** The exact plan text the worker uploads; the report is bound to its digest. */
  planText: string;
  checks: readonly ProposedCheckToTry[];
  /** The workspace-relative path of the one repository (a check's folder is this path or a folder under it). */
  repositoryPath: string;
  repositories: readonly CandidateRepositoryInput[];
  signal: AbortSignal;
  environment?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
  docker?: DockerCli;
  now?: () => number;
  /**
   * Try only Rovara's built-in file checks (every other check is "not-checked"). The planning worker asks for this while the install is pending: a built-in check reads one file of the base export and nothing an install
   * adds can change what it finds, so its "failed" on the unchanged code is the record that lets reading a file prove a requirement about its text.
   */
  builtinOnly?: boolean;
  /**
   * PYTHON PROGRAM CHECK (fix 5, 14 Dec retest, R2: `python: not found`): the image a planned Python check will really run in (the task sandbox's). A proposed check that starts with a Python program (`python`, `python3`, `python3.N`, `uv`, `poetry`) is not run
   * (its dependencies are not installed in the base export), but `<program> --version` is, in a container of this image started like every other check; a program the image does not have reads "broken" (`check-broken-on-base`, so the plan is revised and the
   * owner is told), never a silent "couldn't run" after approval. A program it has, or any other answer, says nothing ("not-checked"). Absent: no such look, as before.
   */
  probeImage?: string | undefined;
  /** Test seams. */
  config?: { executorImage: string; runRoot: string };
  runId?: () => string;
  materialize?: typeof materializeBaseSource;
  totalBudgetMs?: number;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const unavailable = (planSha256: string, reason: PlanDryRunUnavailableReason): PlanDryRunReport => ({ schemaVersion: PLAN_DRY_RUN_SCHEMA_VERSION, status: "UNAVAILABLE", planSha256, reason });
const cancelled = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : new Error("the plan dry run was cancelled"));

/** The progress line of a dry run: how many checks were tried and how many of them could not run (broken, or not run at all). Only counts, from the fixed report. */
export function planDryRunWords(report: PlanDryRunReport): string {
  if (report.status !== "COMPLETE") return "Rovara could not try the proposed checks on the code as the task started.";
  const tried = report.checks.filter((check) => check.class !== "not-checked").length;
  const couldNot = report.checks.filter((check) => check.class === "broken" || check.class === "not-run").length;
  return `Rovara tried ${String(tried)} of the proposed checks on the code as the task started${couldNot === 0 ? "" : `; ${String(couldNot)} could not run`}.`;
}

/** Tries the checks on the unchanged code and returns the fixed report. Never throws except for the operation's own cancellation. */
export async function runPlanDryRun(input: PlanDryRunInput): Promise<PlanDryRunReport> {
  const planSha256 = sha256(input.planText);
  try {
    const report = await tryChecks(input, planSha256);
    // The report is held to its own schema before it leaves, so nothing outside the fixed shape can be sent.
    return PlanDryRunReportSchema.parse(report);
  } catch {
    if (input.signal.aborted) throw cancelled(input.signal);
    return unavailable(planSha256, "internal-error");
  }
}

/** Whether the image is on this host. Throws the operation's own cancellation when it was stopped meanwhile. */
async function sandboxImagePresent(docker: DockerCli, image: string, signal: AbortSignal): Promise<boolean> {
  try {
    const inspected = await docker.run(["image", "inspect", image], { signal, timeoutMs: PREFLIGHT_TIMEOUT_MS });
    if (signal.aborted) throw cancelled(signal);
    return inspected.code === 0;
  } catch {
    if (signal.aborted) throw cancelled(signal);
    return false;
  }
}

/** Per check: whether it is run on the base export (`tried`), or only its Python program is looked for in the task image (`probed`). */
function triedAndProbed(input: PlanDryRunInput): { tried: boolean[]; probed: boolean[] } {
  const tried = input.checks.map((check) => dryRunTries(check.command, { builtinOnly: input.builtinOnly === true }));
  const probed = input.checks.map((check, index) => !tried[index] && input.probeImage !== undefined && pythonProgramOf(check.command) !== undefined);
  return { tried, probed };
}

async function tryChecks(input: PlanDryRunInput, planSha256: string): Promise<PlanDryRunReport> {
  if (input.signal.aborted) throw cancelled(input.signal);
  if (input.checks.length === 0) return unavailable(planSha256, "internal-error");
  const { tried, probed } = triedAndProbed(input);
  const now = input.now ?? Date.now;
  const startedAt = now();
  const budgetMs = input.totalBudgetMs ?? PLAN_DRY_RUN_TOTAL_BUDGET_MS;
  // Nothing to try (every check needs dependencies or tools the sandbox lacks): say so without needing a sandbox at all.
  if (!tried.some(Boolean) && !probed.some(Boolean)) {
    return { schemaVersion: PLAN_DRY_RUN_SCHEMA_VERSION, status: "COMPLETE", planSha256, totalMs: 0,
      checks: input.checks.map((check) => ({ commandSha256: planDryRunCommandSha256(check.command), class: "not-checked" as const, durationMs: 0 })) };
  }
  let config: { executorImage: string; runRoot: string };
  try {
    config = input.config ?? workflowE2EApplicationRuntimeConfig(input.environment ?? process.env, input.platform, input.arch);
  } catch {
    return unavailable(planSha256, "sandbox-not-configured");
  }
  if (input.repositories.length !== 1 || !SAFE_PATH.test(input.repositoryPath) || input.repositoryPath.startsWith("/") || input.repositoryPath.split("/").includes("..")) {
    return unavailable(planSha256, "source-unavailable");
  }
  const docker = input.docker ?? createProcessDockerCli();
  // One look at the sandbox before anything runs: a missing Docker binary reads as exit 127 and a missing image as 125, which must never be taken for the checks being broken.
  if (!await sandboxImagePresent(docker, config.executorImage, input.signal)) return unavailable(planSha256, "sandbox-unavailable");
  const runId = input.runId?.() ?? `pdr-${randomUUID()}`;
  // A sibling of the application runs' folder: the worker and the Docker host share it at the same path.
  const runDirectory = join(dirname(config.runRoot), "plan-dry-runs", runId);
  const source = join(runDirectory, "src");
  try {
    await mkdir(dirname(runDirectory), { recursive: true, mode: 0o700 });
    const exportSignal = AbortSignal.any([input.signal, AbortSignal.timeout(budgetMs + 15_000)]);
    let exported: { status: "READY" | "UNAVAILABLE" };
    try {
      await mkdir(runDirectory, { mode: 0o700 });
      exported = await (input.materialize ?? materializeBaseSource)({ repositories: input.repositories, destination: source, signal: exportSignal });
    } catch {
      if (input.signal.aborted) throw cancelled(input.signal);
      exported = { status: "UNAVAILABLE" };
    }
    if (exported.status !== "READY") return unavailable(planSha256, "source-unavailable");

    const checks: Array<{ commandSha256: string; class: PlanDryRunClass; durationMs: number }> = [];
    let sandboxFailed = false;
    for (const [index, check] of input.checks.entries()) {
      const commandSha256 = planDryRunCommandSha256(check.command);
      const result = (cls: PlanDryRunClass, durationMs = 0) => { checks.push({ commandSha256, class: cls, durationMs: Math.max(0, Math.round(durationMs)) }); };
      if (input.signal.aborted) throw cancelled(input.signal);
      if (!tried[index]) { result(probed[index] ? await probeOne({ docker, image: input.probeImage!, runId, index, source, repositoryPath: input.repositoryPath, check, timeoutMs: Math.min(PROBE_TIMEOUT_MS, Math.max(0, budgetMs - (now() - startedAt))), signal: input.signal, now }) : "not-checked"); continue; }
      const remaining = budgetMs - (now() - startedAt);
      if (sandboxFailed || remaining < 1_000) { result("not-run"); continue; }
      const ownMs = Math.min(check.command.timeoutSeconds, MAX_CHECK_SECONDS) * 1_000;
      const capped = remaining < ownMs;
      const began = now();
      const outcome = await runOne({ docker, config, runId, index, source, repositoryPath: input.repositoryPath, check, timeoutMs: Math.min(ownMs, remaining), signal: input.signal, now, baseSha: input.repositories[0]?.baseCommitSha });
      const duration = now() - began;
      if (input.signal.aborted) throw cancelled(input.signal);
      if (outcome === "timeout") result(capped ? "not-run" : "broken", duration);
      else if (outcome === "sandbox-failed") { sandboxFailed = true; result("not-run", duration); }
      else result(outcome, duration);
    }
    if (checks.every((entry) => entry.class === "not-run") && sandboxFailed) return unavailable(planSha256, "sandbox-unavailable");
    return { schemaVersion: PLAN_DRY_RUN_SCHEMA_VERSION, status: "COMPLETE", planSha256, checks, totalMs: Math.max(0, Math.round(now() - startedAt)) };
  } finally {
    await rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The `docker run` of one check: no network, no capabilities, no new privileges, a read-only root, a small memory-backed /tmp, the base export mounted read-only, resource
 * limits, an unprivileged user, the image never pulled, and none of the worker's environment. Exported so the Linux runtime test can run the very arguments with real Docker.
 */
export function planDryRunSandboxArgs(input: { name: string; runId: string; createdAt: number; image: string; source: string; repositoryPath: string; cwd: string; executable: string; args: readonly string[];
  /** Variables the check starts with (`ROVARA_BASE_SHA`, the task's base commit): names and values the worker made, never the plan's text. */ environment?: Readonly<Record<string, string>> }): string[] {
  return ["run", "--rm", "--name", input.name, "--pull=never",
    "--label", `${ROVARA_RUN_LABEL}=${input.runId}`, "--label", `${ROVARA_CREATED_LABEL}=${input.createdAt}`,
    "--network", "none", "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m",
    "--memory", "1g", "--memory-swap", "1g", "--pids-limit", "256", "--cpus", "1", "--user", "1000:1000",
    "-v", `${input.source}:/work/${input.repositoryPath}:ro`, "-w", `/work/${input.cwd}`,
    ...BLANKED_ENV, "-e", "HOME=/tmp", "-e", "CI=true", ...Object.entries(input.environment ?? {}).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    "--entrypoint", input.executable, input.image, ...input.args];
}

/** Whether a file the command reads, inside the source tree, does not exist on the unchanged code. */
async function operandMissingOnBase(source: string, base: string, executable: string, args: readonly string[]): Promise<boolean> {
  for (const file of fileOperandsOf(executable, args)) {
    if (file.startsWith("/") || file.includes("\0")) continue;
    const target = resolve(base, file);
    if (target !== source && !target.startsWith(`${source}${sep}`)) continue;
    if (await lstat(target).then(() => false, () => true)) return true;
  }
  return false;
}

const PROBE_TIMEOUT_MS = 20_000;

/**
 * `<program> --version` in a throwaway container of the task image, started as a check is (no network, no capabilities, read-only). "broken" only when Docker could not find or start the program (exit 126 or 127); every other answer (it ran,
 * the image is not on this host, a timeout, a stop) says nothing about the plan, so it is "not-checked": the probe can add a finding but never a pass, a failure or a block.
 */
async function probeOne(input: { docker: DockerCli; image: string; runId: string; index: number; source: string; repositoryPath: string; check: ProposedCheckToTry; timeoutMs: number; signal: AbortSignal; now: () => number }): Promise<PlanDryRunClass> {
  if (input.timeoutMs < 1_000) return "not-checked";
  const { cwd } = input.check.command;
  const inside = cwd === input.repositoryPath ? "" : cwd.startsWith(`${input.repositoryPath}/`) ? cwd.slice(input.repositoryPath.length + 1) : undefined;
  if (inside === undefined || !SAFE_PATH.test(cwd) || cwd.split("/").includes("..")) return "not-checked";
  const name = `rovara-plan-probe-${input.runId}-${input.index}`;
  const dockerArgs = planDryRunSandboxArgs({ name, runId: input.runId, createdAt: input.now(), image: input.image, source: input.source, repositoryPath: input.repositoryPath, cwd, executable: pythonProgramOf(input.check.command)!, args: ["--version"] });
  try {
    const result = await input.docker.run(dockerArgs, { signal: input.signal, timeoutMs: input.timeoutMs });
    if (result.code === 124 || result.code === 130) await input.docker.run(["rm", "-f", name], { signal: new AbortController().signal, timeoutMs: REMOVE_TIMEOUT_MS }).catch(() => undefined);
    if (input.signal.aborted) throw cancelled(input.signal);
    return result.code === 126 || result.code === 127 ? "broken" : "not-checked";
  } catch {
    if (input.signal.aborted) throw cancelled(input.signal);
    return "not-checked";
  }
}

/** One check in a throwaway container. Everything the command prints is dropped here. */
async function runOne(input: { docker: DockerCli; config: { executorImage: string }; runId: string; index: number; source: string; repositoryPath: string; check: ProposedCheckToTry;
  timeoutMs: number; signal: AbortSignal; now: () => number; baseSha?: string | undefined }): Promise<PlanDryRunClass | "timeout" | "sandbox-failed"> {
  // The task's base commit is given to the check as it is on the real run (`$ROVARA_BASE_SHA`), so the run on the unchanged code reads the same command.
  const { cwd, executable, args, env } = withCheckBaseSha({ ...input.check.command, env: undefined as Readonly<Record<string, string>> | undefined }, input.baseSha);
  const inside = cwd === input.repositoryPath ? "" : cwd.startsWith(`${input.repositoryPath}/`) ? cwd.slice(input.repositoryPath.length + 1) : undefined;
  if (inside === undefined || !SAFE_PATH.test(cwd) || cwd.split("/").includes("..")) return "not-run";
  // A folder that does not exist on the unchanged code is a check that cannot pass there; no container is needed to know that.
  const info = await stat(inside === "" ? input.source : join(input.source, inside)).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return "failed";
  // A grep or awk on a file the change will create: the file is not on the unchanged code, so the check fails there (grep itself would exit 2, which reads as broken).
  if (await operandMissingOnBase(input.source, inside === "" ? input.source : join(input.source, inside), executable, args)) return "failed";
  const name = `rovara-plan-dry-${input.runId}-${input.index}`;
  const dockerArgs = planDryRunSandboxArgs({ name, runId: input.runId, createdAt: input.now(), image: input.config.executorImage, source: input.source, repositoryPath: input.repositoryPath, cwd, executable, args, ...(env === undefined ? {} : { environment: env }) });
  let result: { code: number; stderr: string };
  try {
    result = await input.docker.run(dockerArgs, { signal: input.signal, timeoutMs: input.timeoutMs });
  } catch {
    return "sandbox-failed";
  }
  // The CLI being killed does not stop the container it started.
  if (result.code === 124 || result.code === 130) await input.docker.run(["rm", "-f", name], { signal: new AbortController().signal, timeoutMs: REMOVE_TIMEOUT_MS }).catch(() => undefined);
  if (result.code === 130) return "not-run";
  if (result.code === 124) return "timeout";
  const cls = classifyDryRunExit(executable, result.code, { builtinFileCheck: builtinFileCheckOf({ executable, args }) !== undefined, awkDiagnostic: awkWroteDiagnostic(result.stderr) });
  return cls === "not-run" ? "sandbox-failed" : cls;
}
