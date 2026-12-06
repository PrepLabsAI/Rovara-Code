// What a task runs, from the Environment alone (ENVREC). The project's own `setup` and `readiness` lists are NOT read: for every repository of the project, in the project's repository order, its record's install lines
// become the setup steps and its checks become the readiness commands, each in that repository's folder. A repository with no record, a record that is damaged or whose lines no longer read, or one made for another
// address than the repository has now installs nothing and is named (`environmentGapLines`): the work goes on, and the pull request says what was not set up.
//
// Two ways in, one rule: `environmentAtStart` reads each repository's CURRENT record (a task start) and `environmentOfPins` reads exactly the revisions a task pinned (every later step of that task). Both answer the pins
// as they were USED, so a pin is `set_up` only when its lines read.
import { isProjectSecretName, parseCommandLine, type DocumentStore, type NoAutomatedTests, type OrgId, type ProjectCommand } from "@agentx/contracts";
import { ENVIRONMENT_PROJECT_LIMITS, ENVIRONMENT_WORDS, PROJECT_SECRETS_PER_LINE_MAX, type EnvironmentCheck, type EnvironmentLine, type EnvironmentRevision, type EnvironmentState } from "@preplabsai/rovara-code-api";
import { ENVIRONMENT_STEP_SECONDS, readEnvironment, readPinnedRevision, type EnvironmentRead, type EnvironmentRepository } from "./store.js";

/** What a task or a workspace keeps of one repository's Environment: the revision it used, or why none. Plain data (it is stored on the workspace and the task). */
export interface EnvironmentPinRow { repo: string; state: EnvironmentState; revision?: number; digest?: string }

/** One check the task is held to: the record's check, with its line read as a command in the repository's folder. */
export interface EnvironmentUseCheck {
  id: string; label: string; command: ProjectCommand; kind?: EnvironmentCheck["kind"];
  reportPath?: string; coveragePath?: string; sarifPath?: string; selectArgs?: string[];
}

/**
 * What a task with no saved setup did about installing for one repository: the install lines Rovara detected and ran (those that read as commands; none when there were none), and plain words for why none, or where the lines came from
 * (an earlier read of the repository). Plain data, kept on the workspace and the task; the pull request's "Test setup" line prints it.
 */
export interface DetectedInstallRow { repo: string; installed: string[]; why?: string }

export interface EnvironmentUse {
  /** Set only by a task's own start for repositories with no saved setup (`withDetectedInstall`). */
  detected?: DetectedInstallRow[];
  pins: EnvironmentPinRow[];
  /** The install lines of every repository that is set up, as the worker's setup steps. */
  setup: ProjectCommand[];
  /** The checks, in repository order then the record's order. */
  checks: EnvironmentUseCheck[];
  /** The check commands, as the worker's readiness commands (the same order). */
  readiness: ProjectCommand[];
}

const EMPTY: EnvironmentUse = { pins: [], setup: [], checks: [], readiness: [] };

/**
 * SECRETS: the names a setup line may be given, only for a line a person wrote (`source` is `person`: Code's word, set at save) and only valid names, each once, at most eight. A line that is anyone else's, or names
 * nothing, gets none. Names only: the value is never here (the worker asks the broker for it, exchange.ts, which checks the pinned record again).
 */
export function secretNamesOfLine(line: Pick<EnvironmentLine, "source" | "secrets">): string[] {
  if (line.source.kind !== "person" || !Array.isArray(line.secrets)) return [];
  return [...new Set(line.secrets.filter((name): name is string => typeof name === "string" && isProjectSecretName(name)))].slice(0, PROJECT_SECRETS_PER_LINE_MAX);
}
function withSecretNames(command: ProjectCommand, line: Pick<EnvironmentLine, "source" | "secrets">): ProjectCommand {
  const names = secretNamesOfLine(line);
  return names.length === 0 ? command : { ...command, secretNames: names };
}

/** One repository's lines as commands, or undefined when a line does not read (a record saved under an older rule set must never throw into a task). */
function commandsOf(repository: EnvironmentRepository, revision: EnvironmentRevision): { setup: ProjectCommand[]; checks: EnvironmentUseCheck[] } | undefined {
  try {
    const setup = revision.install.map((line) => withSecretNames(parseCommandLine(line.text, repository.path, ENVIRONMENT_STEP_SECONDS), line));
    const checks = revision.checks.map((check): EnvironmentUseCheck => ({
      id: check.id, label: check.label, command: parseCommandLine(check.text, repository.path, ENVIRONMENT_STEP_SECONDS), ...(check.kind === undefined ? {} : { kind: check.kind }),
      ...(check.reportPath === undefined ? {} : { reportPath: check.reportPath }), ...(check.coveragePath === undefined ? {} : { coveragePath: check.coveragePath }),
      ...(check.sarifPath === undefined ? {} : { sarifPath: check.sarifPath }), ...(check.selectArgs === undefined ? {} : { selectArgs: check.selectArgs }),
    }));
    return { setup, checks };
  } catch {
    return undefined;
  }
}

function useOf(repositories: readonly EnvironmentRepository[], reads: readonly EnvironmentRead[]): EnvironmentUse {
  const use: EnvironmentUse = { pins: [], setup: [], checks: [], readiness: [] };
  // The worker takes a bounded number of setup steps and the workflow a bounded number of checks for the whole project: a repository that does not fit is left out whole, named, never a task that cannot start.
  let installLeft: number = ENVIRONMENT_PROJECT_LIMITS.install, checksLeft: number = ENVIRONMENT_PROJECT_LIMITS.checks;
  repositories.forEach((repository, index) => {
    const read = reads[index]!;
    if (read.state !== "set_up" || read.revision === undefined || read.digest === undefined) { use.pins.push({ repo: repository.name, state: read.state === "set_up" ? "unreadable" : read.state }); return; }
    const commands = commandsOf(repository, read.revision);
    if (commands === undefined) { use.pins.push({ repo: repository.name, state: "unreadable" }); return; }
    if (commands.setup.length > installLeft || commands.checks.length > checksLeft) { use.pins.push({ repo: repository.name, state: "too_large" }); return; }
    installLeft -= commands.setup.length;
    checksLeft -= commands.checks.length;
    use.pins.push({ repo: repository.name, state: "set_up", revision: read.revision.revision, digest: read.digest });
    use.setup.push(...commands.setup);
    use.checks.push(...commands.checks);
  });
  use.readiness = use.checks.map((check) => check.command);
  return use;
}

/** The Environment a task starting now would use: each repository's current record. */
export async function environmentAtStart(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repositories: readonly EnvironmentRepository[]): Promise<EnvironmentUse> {
  return useOf(repositories, await Promise.all(repositories.map((repository) => readEnvironment(store, orgId, project, repository))));
}

/**
 * The Environment a task started with: exactly the revisions its pins name (never a newer one). No pins at all (a workspace made before the Environment existed) uses nothing. A repository the pins do not name
 * (added to the project since) is not set up.
 */
export async function environmentOfPins(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, pins: readonly EnvironmentPinRow[] | undefined, repositories: readonly EnvironmentRepository[]): Promise<EnvironmentUse> {
  if (pins === undefined) return EMPTY;
  const reads = await Promise.all(repositories.map(async (repository): Promise<EnvironmentRead> => {
    const pin = pins.find((candidate) => candidate.repo === repository.name);
    if (pin === undefined) return { state: "not_set_up" };
    if (pin.state !== "set_up") return { state: pin.state };
    if (pin.revision === undefined || pin.digest === undefined) return { state: "unreadable" };
    // A revision the task pinned that cannot be read NOW is a store fault: it throws (the operation is redelivered), it is never an empty install.
    const revision = await readPinnedRevision(store, orgId, project, repository.name, pin.revision, pin.digest);
    return revision === undefined ? { state: "unreadable" } : { state: "set_up", revision, digest: pin.digest };
  }));
  return useOf(repositories, reads);
}

/** The definition a worker is sent: the project's own lists replaced by the Environment's. Every other member is as it was. */
export function withEnvironmentCommands<D extends { setup: unknown; readiness: unknown }>(definition: D, use: Pick<EnvironmentUse, "setup" | "readiness">): D {
  return { ...definition, setup: use.setup, readiness: use.readiness };
}

/** The repositories whose saved setup could not be used (damaged, or made for another address): what a strict preparation refuses on. */
export const unusableRepositories = (pins: readonly EnvironmentPinRow[] | undefined): string[] => (pins ?? []).filter((pin) => pin.state === "unreadable" || pin.state === "address_changed").map((pin) => pin.repo);

/**
 * The pull request's line for a repository with no saved setup whose task detected its own install: what was installed ("Rovara found no saved setup for api and installed from its files: pnpm install --frozen-lockfile"), or why
 * nothing was. Fixed words around the lines; the lines are the scanner's own (a lockfile's install command).
 */
export function detectedInstallLine(row: DetectedInstallRow): string {
  const words = row.why === undefined ? "" : ` (${row.why})`;
  return row.installed.length > 0
    ? `No setup is saved for ${row.repo}, so Rovara detected its install from the repository's files and ran: ${row.installed.join("; ")}${words}.`
    : `No setup is saved for ${row.repo}, and Rovara installed nothing there before this work started${row.why === undefined ? "" : `: ${row.why}`}.`;
}

/** The lines a pull request carries about repositories that were not set up, in fixed words (none when every repository was). A repository with no saved setup whose task detected its install says what was installed, or why nothing was. */
export function environmentGapLines(pins: readonly EnvironmentPinRow[] | undefined, detected: readonly DetectedInstallRow[] = []): string[] {
  const named = (state: EnvironmentState): string[] => (pins ?? []).filter((pin) => pin.state === state && !(state === "not_set_up" && detected.some((row) => row.repo === pin.repo))).map((pin) => pin.repo);
  const detectedHere = detected.filter((row) => (pins ?? []).some((pin) => pin.state === "not_set_up" && pin.repo === row.repo));
  return [
    ...detectedHere.map(detectedInstallLine),
    ...(named("not_set_up").length === 0 ? [] : [ENVIRONMENT_WORDS.prNotSetUp(named("not_set_up"))]),
    ...(named("unreadable").length === 0 ? [] : [ENVIRONMENT_WORDS.prUnreadable(named("unreadable"))]),
    ...(named("address_changed").length === 0 ? [] : [ENVIRONMENT_WORDS.prAddressChanged(named("address_changed"))]),
    ...(named("too_large").length === 0 ? [] : [ENVIRONMENT_WORDS.prTooLarge(named("too_large"))]),
  ];
}

/**
 * "The project has no automated tests": every repository is set up, has no check, and says so (`noAutomatedTests`). One repository with a check, with no record or that has not said it turns the rule back on (the
 * stricter way). The fact is the latest `at` and the places looked, in repository order.
 */
export async function noAutomatedTestsOfRecords(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string, repositories: readonly EnvironmentRepository[]): Promise<NoAutomatedTests | undefined> {
  if (repositories.length === 0) return undefined;
  const reads = await Promise.all(repositories.map((repository) => readEnvironment(store, orgId, project, repository)));
  const facts: Array<{ at: string; looked: string[] }> = [];
  for (const read of reads) {
    const fact = read.revision?.noAutomatedTests;
    if (read.state !== "set_up" || read.revision === undefined || read.revision.checks.length > 0 || fact === undefined) return undefined;
    facts.push(fact);
  }
  return { at: facts.map((fact) => fact.at).sort().at(-1)!, looked: [...new Set(facts.flatMap((fact) => fact.looked))] } as NoAutomatedTests;
}
