// GET READY LOCAL AWS (12-13): a repository whose own files show AWS services (the broker pinned its plan at the start: `setupAgent.environmentRun.testServices`) has its TEST check run in a sealed round against Rovara local AWS,
// the same round a task's proof checks use, instead of in the setup sandbox with no AWS (which read "Could not load credentials from any providers" and saved a failing check).
//
// What this module guarantees (each is a test, tests/unit/worker-get-ready-local-aws-1213.test.ts):
//   - NOTHING CHANGES WITHOUT A PLAN. A repository with no entry in the run's plan, a run with no plan, a worker without the port, a check that is not a test, or a line that cannot be read as a command: `sealedCheckOf` answers
//     undefined at once (no start, no Docker call, no note) and the check runs exactly as it always did.
//   - IT NEVER BLOCKS. A start that fails (the services are not configured, an image is missing, the emulator is not healthy) makes the repository "works with limits: local AWS couldn't start (<fixed reason>)" and the check
//     then runs the ordinary way, as before; a sealed check that cannot run for a reason of Rovara's does the same. No run ends because of it.
//   - ONE START PER REPOSITORY, torn down before its row is made (`endServices`); the usage record (what the services did) goes on the row.
//   - NO CREDENTIAL IN ANY NOTE. The reason is the services module's own fixed sentence; the check's output is cut and redacted like every command's tail.
import { relative } from "node:path";
import { parseCommandLine, type ProjectCommand, type TaskDependencyPlan, type TestServicesUsageRecord } from "@agentx/contracts";
import { commandTail, type SetupAgentRepository } from "./sandbox-shell.js";
import type { RunContext } from "./environment-run-context.js";
import type { SessionRow } from "./environment-run.js";
import type { TaskSandbox } from "./task-sandbox.js";

/** One repository's running services: the sealed check, the usage record at the end, and a stop that works while the start or a round is in progress. */
export interface RunTestServices {
  /** Runs one test command in a sealed round against the services (the round is put back as seeded first). Its `cwd` is the repository's folder, relative to the workspace. */
  run(command: ProjectCommand): Promise<{ exitCode: number | null; timedOut: boolean; tail: string }>;
  /** Ends the services and answers what they did (undefined when no record could be built). Never throws. */
  finish(): Promise<TestServicesUsageRecord | undefined>;
  /** A person pressed Stop: ends the start or the round in progress. Never throws. */
  abort(): Promise<void>;
}

/** What starting a repository's services came to: running, or a fixed reason (and the failed-start usage record) for why not. */
export type TestServicesStart = { started: RunTestServices } | { refused: { reason: string; usage?: TestServicesUsageRecord | undefined } };

export interface EnvironmentTestServicesPort {
  /** `sandbox` is the repository's own open setup sandbox: the services hang their teardown on it (it is the one thing the run disposes), and no second container joins the run's network. */
  start(request: { repo: string; dependencies: readonly TaskDependencyPlan[]; sandbox: TaskSandbox }): Promise<TestServicesStart>;
}

/** What a repository has of its services so far (`Work.services`). */
export interface RepoServices {
  state: "open" | "refused";
  running?: RunTestServices | undefined;
  usage?: TestServicesUsageRecord | undefined;
}

type Ran = { exitCode: number | null; seconds: number; tail: string; timedOut: boolean; startedMs: number };
interface ServicesWork { notes: string[]; outcome: SessionRow["outcome"]; reason?: string | undefined; services?: RepoServices | undefined; trackedChanged: boolean }

/** The sentence a repository's row carries when its services could not start. The reason is a fixed sentence of the services module's own (never a command's output). */
export const localAwsCouldNotStart = (reason: string): string => `Works with limits: local AWS couldn't start (${reason.replace(/^RUNTIME_UNAVAILABLE: /u, "").replace(/[.\s]+$/u, "").slice(0, 200)}), so this repository's tests ran without it.`;

/** The repository's own entry in the run's plan, or undefined (the run has none, or none for this repository). */
export function servicesPlanOf(ctx: RunContext, repository: Pick<SetupAgentRepository, "name">): readonly TaskDependencyPlan[] | undefined {
  if (ctx.input.ports.testServices === undefined) return undefined;
  return ctx.input.environmentRun.testServices?.find((entry) => entry.repo === repository.name)?.dependencies;
}

function refuse(work: ServicesWork, reason: string, usage?: TestServicesUsageRecord): void {
  work.services = { state: "refused", running: work.services?.running, usage: usage ?? work.services?.usage };
  const note = localAwsCouldNotStart(reason);
  if (!work.notes.includes(note)) work.notes.push(note);
  if (work.outcome === "ok") { work.outcome = "limits"; work.reason ??= "not_checked"; }
}

/** A check's limit, never more than the wall clock the run has left (the governor's cap wins, exactly as the setup shell caps every command it runs). */
function withinWallClock(ctx: RunContext, seconds: number): number {
  const left = ctx.governor.secondsLeft();
  return Math.max(1, Math.min(seconds, Number.isFinite(left) ? Math.floor(left) : seconds));
}

/**
 * The sealed run of a repository's test check, or undefined when the check is to run as it always did (see the top of the file). Starts the repository's services the first time one of its test checks asks. A start that
 * fails, or a round that cannot run, ends the repository's use of the services (`refused`, with the note) and answers undefined: the check then runs the ordinary way.
 */
export async function sealedCheckOf(ctx: RunContext, repository: SetupAgentRepository, work: ServicesWork, check: { text: string; kind?: string | undefined }, seconds: number): Promise<Ran | undefined> {
  const dependencies = servicesPlanOf(ctx, repository);
  if (dependencies === undefined || check.kind !== "test" || work.services?.state === "refused") return undefined;
  let command: ReturnType<typeof parseCommandLine>;
  const cwd = relative(ctx.input.rootPath, repository.directory) || ".";
  try { command = parseCommandLine(check.text, cwd, withinWallClock(ctx, seconds)); } catch { return undefined; }
  const sandbox = ctx.state.sandbox;
  if (work.services === undefined) {
    if (sandbox === undefined) return undefined;
    await ctx.input.ports.progress(`Starting local AWS for ${repository.name}'s tests.`).catch(() => undefined);
    const started = await ctx.input.ports.testServices!.start({ repo: repository.name, dependencies, sandbox }).catch((): TestServicesStart => ({ refused: { reason: "The test services could not be started" } }));
    if ("refused" in started) { refuse(work, started.refused.reason, started.refused.usage); return undefined; }
    work.services = { state: "open", running: started.started };
    ctx.state.servicesAbort = () => started.started.abort();
  }
  const running = work.services.running;
  if (running === undefined) return undefined;
  const begun = ctx.now();
  const startedMs = Date.now();
  try {
    const result = await running.run(command);
    // The sealed round ran customer code in the workspace: the tracked files are looked at again, as after any command of the setup shell (a change ends the repository as `needs_code_change`).
    if ((await ctx.checkFiles([repository]).catch(() => ({ ok: false as const }))).ok !== true) work.trackedChanged = true;
    return { exitCode: result.exitCode, seconds: Math.round((ctx.now() - begun) / 1000), tail: commandTail(result.tail), timedOut: result.timedOut, startedMs };
  } catch (error) {
    refuse(work, error instanceof Error && error.message !== "" ? error.message : "The sealed check could not run");
    return undefined;
  }
}

/** Ends the repository's services (idempotent, never throws) and keeps the usage record for its row. */
export async function endServices(ctx: RunContext, work: { services?: RepoServices | undefined }): Promise<void> {
  const services = work.services;
  if (services === undefined) return;
  ctx.state.servicesAbort = undefined;
  if (services.running !== undefined) {
    const running = services.running;
    services.running = undefined;
    services.usage = await running.finish().catch(() => undefined) ?? services.usage;
  }
}

/** The row with the services' usage record on it (nothing added for a repository that used none). */
export function withServicesUsage(row: SessionRow, work: { services?: RepoServices | undefined }): SessionRow {
  const usage = work.services?.usage;
  return usage === undefined ? row : { ...row, testServicesUsage: usage };
}
