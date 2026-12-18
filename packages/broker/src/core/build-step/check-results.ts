// Lane L10, the build step: reading the worker's check report. Copied from Cloud's `terminal-result.ts` (`checkCommandCouldNotRun`, `regressedCheckLabels`); nothing here names a provider.
import { posix as posixPath } from "node:path";
import { couldNotRunReason, gradleDaemonBrokenReason, isGradleProgram, missingProgramIn, proofRefusalReason, missingSecretNamesIn, runnerBrokenReason, servicesNotStartedReason, showsServiceUnreachable, toolStartupBrokenReason } from "./couldnt-run.js";
import { DISPUTED_CHECK_REASON_MAX, StatedCheckDisputesSchema, type WorkflowCheckPolicy, AGENT_RERUN_COMMAND_MAX, AGENT_RERUN_MAX, WORKFLOW_CHECK_OUTPUT_TAIL_MAX, WORKFLOW_REGRESSED_CHECKS_MAX, WORKFLOW_REGRESSED_CHECK_MAX, redactText, showsTestsRan, testsRanCountOf, textRunsTests, type CheckEntry, type ProjectCommand, madeFieldsOf } from "@agentx/contracts";

/**
 * Whether a failed check's command could not run, so the code is not what failed: the shell could not find it or run it
 * (exit 126 or 127), or the Python code the check itself is made of (its `-c` text, or its script) does not parse. A
 * syntax error in any other file, such as a module the check imports, is the change's own failure. A worker that sends
 * no exit code is judged by its output alone. A program the worker could not start is told apart by the caller.
 */
export function checkCommandCouldNotRun(command: { executable: string; args: readonly string[]; cwd: string }, exitCode: number | null | undefined, output: string): boolean {
  if (exitCode === 126 || exitCode === 127) return true;
  const program = command.executable.split("/").at(-1) ?? command.executable;
  if (!/^python(3(\..*)?)?$/u.test(program)) return false;
  const error = /^(SyntaxError|IndentationError):/mu.exec(output);
  if (error === null) return false;
  // The file the traceback names last before the error is the one that does not parse.
  // Leading blanks of ONE line (`\s*` after a multiline `^` ran across every blank line from each line start: quadratic on output the customer's tests shape).
  const files = [...output.slice(0, error.index).matchAll(/^[^\S\n\r\u2028\u2029]*File "([^"\n]*)", line \d+/gmu)];
  const file = files.at(-1)?.[1];
  const own = pythonCheckOwnCode(command.args);
  return file !== undefined && own !== undefined && (own === "<string>" ? file === "<string>" : pythonFileIsScript(file, own, command.cwd));
}

/** What a python check runs: `<string>` for `-c`, the script's path, or nothing the check owns (`-m module`, no script). */
function pythonCheckOwnCode(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "-c") return "<string>";
    if (arg === "-m") return undefined;
    if (arg === "-W" || arg === "-X") index += 1;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/**
 * Whether a traceback's file is the check's own script: the same file once both are resolved against the check's
 * directory. A relative path is taken from the check's directory (or, in full, from the worker's root); an absolute one
 * must end with the script's path under the check's directory. A file elsewhere that only shares the script's name is
 * not the script: it is the change's own code.
 */
function pythonFileIsScript(file: string, script: string, cwd: string): boolean {
  const own = script.startsWith("/") ? posixPath.normalize(script) : posixPath.join(cwd, script);
  if (file.startsWith("/")) return script.startsWith("/") ? posixPath.normalize(file) === own : posixPath.normalize(file).endsWith(`/${own}`);
  return posixPath.join(cwd, file) === own || posixPath.normalize(file) === own;
}

/**
 * The tests a rerun found passed before this change and fail now: each label (a command, untrusted worker output) on one
 * line, redacted and cut short, without repeats, at most WORKFLOW_REGRESSED_CHECKS_MAX.
 */

export function regressedCheckLabels(entries: readonly CheckEntry[]): string[] {
  const labels = entries.filter((entry) => entry.class === "regression").map((entry) => {
    const line = redactText(entry.label).replace(/\s+/gu, " ").trim();
    return line.length > WORKFLOW_REGRESSED_CHECK_MAX ? `${line.slice(0, WORKFLOW_REGRESSED_CHECK_MAX - 3).trimEnd()}...` : line;
  }).filter((label) => label !== "");
  return [...new Set(labels)].slice(0, WORKFLOW_REGRESSED_CHECKS_MAX);
}

/** One selected check's recorded result, as the workflow's verification holds it. */
export interface RecordedCheckResult {
  checkId: string;
  status: "PASS" | "FAILED" | "UNKNOWN";
  programNotFound?: true;
  broken?: true;
  neverStarted?: true;
  /** The check failed the same way on the unchanged code (the worker's `already_failing`): not this change's failure. */
  alreadyFailing?: true;
  /** Plain words for a check that could not run ("pnpm isn't installed", "needs secret NAME"). */
  reason?: string;
  /** The project secrets the check needs and was not given, by name: typed here, where the output was read, so no later layer reads the words of `reason` again. */
  missingSecrets?: string[];
  /** The last lines of the output of a check that ran and failed against the change (redacted, bounded): what the coder is told when it is sent back. */
  outputTail?: string;
  madeByRovara?: true;
  /** CLEAN-PROOF-2: the worker's proof note for this check (private packages from the task's workspace, or a round not on a clean copy), kept as the worker said it (a fixed-shape line, bounded again here). */
  proofNote?: string;
  /** With `madeByRovara`: an approved fake drafted from this service's public API docs answered (owner decision 12-13). */
  docsFake?: string;
  /** A PASS only: at least how many tests the runner's own summary line says passed, read from the output of the check Rovara's worker ran (`testsRanCountOf`); absent when the line is unknown or ambiguous. */
  testsRan?: number;
}

type SelectedCheck = { id: string; command: Pick<ProjectCommand, "executable" | "args" | "cwd"> };

/** The unchanged code was measured failing this check too. */
const failedBefore = (entry: Pick<CheckEntry, "before">): boolean => entry.before === "failed" || entry.before === "timed_out";

/** The secret names behind a "needs secret" reason: the reason is set while the output names secrets only when it is that reason (the first rule of `couldNotRunReason`). */
const secretsOfReason = (reason: string | undefined, output: string): string[] => (reason === undefined ? [] : missingSecretNamesIn(output));

/** Why a check that failed the same way on the unchanged code did not really run (`runnerBrokenReason`; `environmentOnly` for a check the plan proposed to prove the new behaviour); undefined for any other check. */
const brokenOnUnchangedCode = (check: SelectedCheck, entry: CheckEntry, environmentOnly: boolean, brokenOnBase: boolean): string | undefined =>
  (entry.class === "already_failing" && failedBefore(entry) ? runnerBrokenReason(entry.output, environmentOnly, brokenOnBase) : undefined)
  // The check's own npm stopped on its own configuration before it read the project, and that error is ALL the output (toolStartupBrokenReason): it could not run, whatever the unchanged code did (a check that passed there,
  // class `regression`, never reaches this).
  ?? toolStartupBrokenReason(check.command.executable, entry.output, failedBefore(entry));

/**
 * Rovara could not start the project's services for this step (the worker says so, in a typed field), and this check failed WITHOUT having passed before, with output that shows it could not reach a service: it could not run, and
 * the words say what Rovara could not start. Not the change's failure, and not "already failing" either (nothing was measured). A check that passed on the unchanged code never gets here (the `regression` rule).
 */
function couldNotRunForUnstartedServices(entry: CheckEntry): ReturnType<typeof stoppedShortOfCommand> | undefined {
  const spawnFailed = /^spawn \S+ E[A-Z]+$/u.test(entry.output.trim());
  if (spawnFailed || entry.class === "regression" || entry.servicesNotStarted === undefined || entry.after === "passed" || !showsServiceUnreachable(entry.output)) return undefined;
  return { programNotFound: false, neverStarted: false, reason: servicesNotStartedReason(entry.servicesNotStarted), broken: true, missingSecrets: [] };
}

/** Why a failed check could not run (the services Rovara could not start, else the command itself), or the facts of a check that ran. */
const stoppedShortOf = (check: SelectedCheck, entry: CheckEntry, toProve: boolean, brokenOnBase: boolean): ReturnType<typeof stoppedShortOfCommand> =>
  couldNotRunForUnstartedServices(entry) ?? stoppedShortOfCommand(check, entry, toProve, brokenOnBase);

/**
 * Why a failed check did not really run, if it did not: the worker's spawn errors, a command the shell refused, a missing secret or program. Four rules keep a failure of the change from being read as "could not run":
 *   - a check that PASSED on the unchanged code (class `regression`) ran there, so what stops it now is the change (it deleted a script, a dependency, a config), whatever its output says;
 *   - a check whose before could not be measured is cleared for a command that could not run only when a plain program name (never a path inside the repository, which the change may have removed) is what was not found;
 *   - a check that failed the same way on the unchanged code and whose output shows no test ran, only a runner or build that cannot start (`runnerBrokenReason`), could not run: it is not "already failing" (nothing was measured).
 *     For a check the plan proposed to prove the new behaviour (`toProve`) only the environment counts (a runner or program not installed): a missing npm script or a broken build file there is the change's to fix;
 *   - a missing secret clears a check only through names that read as environment variables (see `couldnt-run.ts`), and only when the unchanged code was measured failing too (and the worker found no failure line after the
 *     change that it did not have, so the same secret was missing there): with an unknown before, the change itself may have made the secret needed (it removed a default), so the check stays a failure.
 */
function stoppedShortOfCommand(check: SelectedCheck, entry: CheckEntry, toProve: boolean, brokenOnBase: boolean): { programNotFound: boolean; neverStarted: boolean; reason: string | undefined; broken: boolean; missingSecrets: string[] } {
  // The worker's report of a program it could not start, which is all the check's output then holds; any other spawn error with no exit code is the same.
  const spawnMissing = entry.output.trim() === `spawn ${check.command.executable} ENOENT`;
  const neverStarted = !spawnMissing && entry.exitCode == null && /^spawn \S+ E[A-Z]+$/u.test(entry.output.trim());
  const decidedEarly = stoppedShortBeforeCommand(entry, neverStarted);
  if (decidedEarly !== undefined) return decidedEarly;
  const stoppedShort = spawnMissing || neverStarted || checkCommandCouldNotRun(check.command, entry.exitCode, entry.output);
  const tool = spawnMissing ? check.command.executable : missingProgramIn(entry.output);
  // A check that names a secret it was not given could not run either: its failure says nothing about the change.
  const secret = neverStarted || !failedBefore(entry) ? undefined : couldNotRunReason({ exitCode: entry.exitCode, output: entry.output, couldNotRun: false });
  const commandCleared = stoppedShort && !neverStarted && (entry.before !== "unknown" || (tool !== undefined && !tool.includes("/")));
  // It failed the same way on the unchanged code and its output shows no test ran, only a runner or build that cannot start: not "already failing" (nothing was measured), it could not run.
  // A proposed check is held to the stricter reading (a broken build file may be the change's to fix) unless the plan's own dry run could not run it on the unchanged code either: then the broken build is the environment's, the same on both sides.
  const brokenBefore = brokenOnUnchangedCode(check, entry, toProve, brokenOnBase);
  const reason = neverStarted ? undefined : secret ?? (commandCleared ? couldNotRunReason({ exitCode: entry.exitCode, output: entry.output, couldNotRun: true }) : brokenBefore);
  // A reason that is set while the output names secrets is the missing-secret reason (it is the first rule of `couldNotRunReason`): the names go with it as their own member.
  return { programNotFound: spawnMissing && commandCleared, neverStarted, reason, broken: neverStarted || commandCleared || secret !== undefined || brokenBefore !== undefined, missingSecrets: secretsOfReason(reason, entry.output) };
}

/**
 * The two answers that need nothing of the command's output. The same command ran on the unchanged code (class `regression`): this failure is the change's own. Or the proof did not start the command at all: no machine here offers
 * the tool version the project asks for (`needs Go 1.27.5; Rovara offers Go 1.26.12`): it could not run, with that reason, and it never failed the change.
 */
function stoppedShortBeforeCommand(entry: CheckEntry, neverStarted: boolean): ReturnType<typeof stoppedShortOfCommand> | undefined {
  if (entry.class === "regression") return { programNotFound: false, neverStarted, reason: undefined, broken: neverStarted, missingSecrets: [] };
  const refused = proofRefusalReason(entry);
  return refused === undefined ? undefined : { programNotFound: false, neverStarted: false, reason: refused, broken: true, missingSecrets: [] };
}

/**
 * 2.5: the checks the coder says are themselves wrong, recorded on the policy beside the approved plan's checks. Only a check the plan itself proposed can be disputed (a project's check never can), by a fixed id;
 * the coder's reason is its own untrusted words, redacted and bounded again here. A coding run that reports none clears an earlier dispute (the coder changed its mind, or fixed the check's cause).
 */
export function withDisputedChecks<T extends { checkPolicy?: WorkflowCheckPolicy | undefined }>(workflow: T, reported: unknown, mode: string): T {
  const policy = workflow.checkPolicy;
  if (policy === undefined || mode !== "IMPLEMENT") return workflow;
  const stated = StatedCheckDisputesSchema.safeParse(reported);
  const proposed = new Set(policy.proposed.map((check) => check.id));
  const kept = (stated.success ? stated.data : []).filter((entry) => proposed.has(entry.checkId)).map((entry) => ({ checkId: entry.checkId, reason: redactText(entry.reason).slice(0, DISPUTED_CHECK_REASON_MAX) }));
  const { disputed: _old, ...rest } = policy;
  void _old;
  return { ...workflow, checkPolicy: kept.length === 0 ? rest : { ...rest, disputed: kept } };
}

/** The last lines of a failed check's output, redacted, without control characters and cut to what a result keeps; undefined when there is none. */
export function outputTailOf(output: string): string | undefined {
  // eslint-disable-next-line no-control-regex -- control characters (colour codes, bells) are what this removes; a line break stays
  const clean = redactText(output).replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, " ").replace(/\r\n?/gu, "\n").trim();
  if (clean === "") return undefined;
  const characters = Array.from(clean);
  return characters.length <= WORKFLOW_CHECK_OUTPUT_TAIL_MAX ? clean : `…${characters.slice(-(WORKFLOW_CHECK_OUTPUT_TAIL_MAX - 1)).join("")}`;
}

/** The reason a check carries when Rovara's own runtime could not run it (the worker's typed `runtimeUnavailable`): Rovara's side, never the change's. */
export const RUNTIME_UNAVAILABLE_CHECK_REASON = "Rovara's sandbox could not start, so this check did not run";

/** Whether every check of the report was left unrun because Rovara's own runtime could not run it (each entry `not_run` with the worker's typed `runtimeUnavailable`): "couldn't run" per check, never a runner that failed. */
export function reportsOnlyUnavailableRuntime(entries: readonly CheckEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => entry.after === "not_run" && entry.runtimeUnavailable === true);
}

/** Whether the worker ran nothing because it could not open the round (every entry unrun and marked `servicesNotStarted`): a report that reads "couldn't run" per check, not a runner that failed. */
export function reportsOnlyUnstartedServices(entries: readonly CheckEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => entry.after === "not_run" && entry.servicesNotStarted !== undefined);
}

/**
 * Whether every check of the report was left without a result by a tool that never got to start on the project (Gradle's daemon: its output is only the daemon's own lines): a report that reads "couldn't run" per check, with the reason, never a
 * runner that failed and stopped the step (beta trial 4: a Gradle check stopped the step twice).
 */
export function reportsOnlyToolStartupFailures(entries: readonly CheckEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => (entry.after === "not_run" || entry.after === "unknown") && gradleDaemonBrokenReason(entry.output) !== undefined);
}

/**
 * The result of a check the worker left without a result because something it needed never started, or undefined when it ran (or was never reported).
 *   - A tool that never started on the project (Gradle's daemon) left no result: the check could not run, with the reason (the same words a check that ran and failed to start reads).
 *   - NEVER-BLOCK: the worker could not open the round this check was to run in (the services or the sealed sandbox could not start, never the project's files) and says so in the typed mark: the check could not run, with the reason.
 */
function unstartedResultOf(check: SelectedCheck, entry: CheckEntry | undefined): RecordedCheckResult | undefined {
  if (entry === undefined) return undefined;
  // Rovara's own runtime (the task sandbox) could not run the command, as the worker says in its typed mark: the check never started. One automatic retry (`check-not-started`), never a send back to coding.
  if (entry.after === "not_run" && entry.runtimeUnavailable === true) return { checkId: check.id, status: "FAILED", neverStarted: true, broken: true, reason: RUNTIME_UNAVAILABLE_CHECK_REASON };
  const startup = (entry.after === "not_run" || entry.after === "unknown") && isGradleProgram(check.command.executable) ? gradleDaemonBrokenReason(entry.output) : undefined;
  if (startup !== undefined) return { checkId: check.id, status: "FAILED", broken: true, reason: startup };
  if (entry.after === "not_run" && entry.servicesNotStarted !== undefined) return { checkId: check.id, status: "FAILED", broken: true, reason: servicesNotStartedReason(entry.servicesNotStarted) };
  return undefined;
}

/** One selected check's recorded result from the worker's entry for it (or none: UNKNOWN). */
function recordedResultOf(check: SelectedCheck, entry: CheckEntry | undefined, toProve: boolean, brokenOnBase: boolean): RecordedCheckResult {
  const unstarted = unstartedResultOf(check, entry);
  if (unstarted !== undefined) return unstarted;
  const status = entry === undefined || entry.after === "not_run" || entry.after === "unknown" ? "UNKNOWN" as const : entry.after === "passed" ? "PASS" as const : "FAILED" as const;
  const madeByRovara = entry === undefined ? {} : madeFieldsOf(entry);
  // CLEAN-PROOF-2: only a check that ran to a result carries its note (a check that did not run shows nothing that could be read as a verdict).
  const proofNote = entry?.proofNote !== undefined && (status === "PASS" || status === "FAILED") ? { proofNote: entry.proofNote } : {};
  // Tests ran (second source after the per-test report): only a PASS of a check Rovara's worker ran (`byId` holds `project` entries alone), read from the runner's own summary at the end of its output; none when that line is unknown or ambiguous.
  const testsRan = status === "PASS" && entry !== undefined ? testsRanCountOf(entry.output) : undefined;
  if (status !== "FAILED" || entry === undefined) return { checkId: check.id, status, ...madeByRovara, ...proofNote, ...(testsRan === undefined ? {} : { testsRan }) };
  return { checkId: check.id, status, ...failedFactsOf(check, entry, toProve, brokenOnBase), ...madeByRovara, ...proofNote };
}

/** What is known about a check that failed: why it stopped short, whether it already failed, and the last lines of its output. */
function failedFactsOf(check: SelectedCheck, entry: CheckEntry, toProve: boolean, brokenOnBase: boolean): Partial<RecordedCheckResult> {
  const { programNotFound, neverStarted, reason, broken, missingSecrets } = stoppedShortOf(check, entry, toProve, brokenOnBase);
  // The worker's own measure on the unchanged code (class `already_failing`: it failed before and still fails). A command that could not run is not "already failing": it never ran.
  const alreadyFailing = !broken && !neverStarted && entry.class === "already_failing";
  const tail = broken || neverStarted || alreadyFailing ? undefined : outputTailOf(entry.output);
  return { ...(alreadyFailing ? { alreadyFailing: true as const } : {}), ...(reason === undefined ? {} : { reason }), ...(missingSecrets.length === 0 ? {} : { missingSecrets }), ...(tail === undefined ? {} : { outputTail: tail }), ...(programNotFound ? { programNotFound: true as const } : {}), ...(broken ? { broken: true as const } : {}), ...(neverStarted ? { neverStarted: true as const } : {}) };
}

/** A check that runs the project's test suite (its kind says `test`, or its command reads as one: the shared recogniser, a shell wrapper's script text counts). */
export function isTestSuiteRun(check: { kind?: string | undefined; command: Pick<ProjectCommand, "executable" | "args"> }): boolean {
  return check.kind === "test" || textRunsTests([check.command.executable, ...check.command.args].join(" "));
}

/**
 * The plan's proposed checks that may be excused as "already failing" on the unchanged code. A proposed check exists to prove the NEW behaviour, so failing on the unchanged code is what it should do before the work: one the plan said
 * "Should fail now" (`expectOnBase: "fail"`) is never excused, whatever its command. Only a check the plan said "Should pass now" (`expectOnBase: "pass"`), or a run of the project's test suite the plan made no prediction for, is: with no saved
 * setup every check is a proposal, and a suite that was already red on the base failed there for reasons that are not this change's.
 */
export function excusableProposedIds(proposed: readonly { id: string; kind?: string | undefined; command: Pick<ProjectCommand, "executable" | "args"> }[], expectOnBase: Readonly<Record<string, "pass" | "fail">> | undefined): Set<string> {
  return new Set(proposed.filter((check) => expectOnBase?.[check.id] !== "fail" && (expectOnBase?.[check.id] === "pass" || isTestSuiteRun(check))).map((check) => check.id));
}

/**
 * The worker's report as the verification's results: it reports the readiness commands it was sent as `readiness:<index>`, in the order of the selected checks. An agent-claimed entry never stands in for one, and a
 * missing or unrun one is UNKNOWN. A program the worker could not start is told apart from a check that failed; the Made by Rovara label (general fakes, DEC 234) is copied from the entry, only when the worker set it.
 * `proposedIds` are the checks the plan proposed; `excusable` are those of them that may still read "already failing" (see `excusableProposedIds`). `detectedIds` are the test commands Rovara detected (recorded in the policy
 * as proposed checks `detected-<n>`): a pass of one counts only when its output shows tests ran (`showsTestsRan`, the worker's own guard for the build that first ran them), so a later round or a retry that runs one as a
 * selected check never records a "no tests found" exit 0 as a pass; it is UNKNOWN, as a check whose run proved nothing. `brokenOnBaseIds` are the proposed checks the plan's own dry run could not run on the unchanged code (`planSelfCheck.tried` "broken"):
 * for such a check whose output now shows no test ran and a broken build or an unfit toolchain, the cause is the same on both sides (the environment's, not the change's), so it reads "couldn't run" like a project check (beta 1212 trial 3: Gradle 9 rejecting the build).
 */
export function verificationResultsOf(selected: readonly { id: string; command: Pick<ProjectCommand, "executable" | "args" | "cwd"> }[], entries: readonly CheckEntry[], proposedIds: ReadonlySet<string> = new Set(), excusable: ReadonlySet<string> = new Set(), detectedIds: ReadonlySet<string> = new Set(), brokenOnBaseIds: ReadonlySet<string> = new Set()): RecordedCheckResult[] {
  const byId = new Map(entries.filter((entry) => entry.source === "project").map((entry) => [entry.id, entry]));
  return selected.map((check, index) => {
    const entry = byId.get(`readiness:${index}`);
    // A check the plan proposed to prove the new behaviour (not excusable): a missing script or broken build file is the change's to fix, never "couldn't run".
    const result = recordedResultOf(check, entry, proposedIds.has(check.id) && !excusable.has(check.id), brokenOnBaseIds.has(check.id));
    if (detectedIds.has(check.id) && result.status === "PASS" && !showsTestsRan(entry?.output ?? "")) return { checkId: check.id, status: "UNKNOWN" as const };
    // A check the plan proposed to prove the NEW behaviour is never excused as "already failing" (failing on the unchanged code is what it should do before the work), except one the plan expected to pass there or a test-suite run.
    if (!proposedIds.has(check.id) || excusable.has(check.id) || result.alreadyFailing !== true) return result;
    return Object.fromEntries(Object.entries(result).filter(([key]) => key !== "alreadyFailing")) as unknown as RecordedCheckResult;
  });
}

/** One rerun of a command the builder ran itself, as a verification records it. */
export interface AgentRerunEntry { command: string; status: "PASS" | "FAILED" | "UNKNOWN" }

/**
 * The tests the builder found and ran, which Rovara reran at the end (the worker's `agent_commands` source) when no check was selected for the task: each command (worker text, so redacted, on one line, cut, without repeats) and
 * how its rerun ended, from the exit code alone: `passed` is PASS, `failed` and `timed_out` are FAILED, anything not run or unknown is UNKNOWN. Undefined when the worker reran none: the task is then "Not verified".
 */
export function agentRerunOf(entries: readonly CheckEntry[]): AgentRerunEntry[] | undefined {
  const rerun = new Map<string, AgentRerunEntry>();
  for (const entry of entries) {
    if (entry.source !== "agent_commands" || rerun.size >= AGENT_RERUN_MAX) continue;
    const command = rerunCommandOf(entry.label);
    if (command !== "" && !rerun.has(command)) rerun.set(command, { command, status: rerunStatusOf(entry.after) });
  }
  return rerun.size === 0 ? undefined : [...rerun.values()];
}

/** The worker's label as one redacted line, cut to the limit. */
function rerunCommandOf(label: string): string {
  const line = redactText(label).replace(/\s+/gu, " ").trim();
  return line.length > AGENT_RERUN_COMMAND_MAX ? `${line.slice(0, AGENT_RERUN_COMMAND_MAX - 3).trimEnd()}...` : line;
}

function rerunStatusOf(after: CheckEntry["after"]): AgentRerunEntry["status"] {
  if (after === "passed") return "PASS";
  return after === "failed" || after === "timed_out" ? "FAILED" : "UNKNOWN";
}

/**
 * What a verification records of a task with no selected check: that it is review only and, when the worker reran the tests the builder found and ran (its `agent_commands` source), what ran and how it ended. Rovara never
 * finishes quietly unverified: only when nothing reran is the task "Not verified".
 */
export function reviewOnlyMarks(reviewOnly: boolean, report: { source?: string | undefined; checks: readonly CheckEntry[] }): { reviewOnly?: true; agentRerun?: AgentRerunEntry[] } {
  if (!reviewOnly) return {};
  const agentRerun = report.source === "agent_commands" ? agentRerunOf(report.checks) : undefined;
  return agentRerun === undefined ? { reviewOnly: true } : { reviewOnly: true, agentRerun };
}
