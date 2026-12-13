// Private packages P2a (owner decision 254zzz434, PRIVATE-PACKAGES-PLAN-CHECK-OPUS (c), P2-PLAN): the INSTALL CONTAINER.
//
// ONE Rovara-owned step of the worker's preparation, after the clone and the meta repository and BEFORE any devcontainer, test service, setup or readiness command or sandbox of the workspace:
//   for each repository whose lockfile or `.npmrc` names a registry the company holds a package token for (GitHub Packages; npmjs.com through a scope the company holds there), run the IMAGE's npm or yarn 1 (scripts off) in a throw-away container on its own walled `rvbp` bridge, with the company's
//   token in a file on the host tmpfs `/run/rovara-install/<operation>/` (mounted read-only into that container only; ONE token per host, each written as that host's own `_authToken` line, so a token is only ever sent to its host), and the node_modules written into the repository and the tarballs into `<workspace>/.agentx-pkgcache`.
// The token then goes: the file and its folder are removed and their absence is asserted, the workspace is scanned for the token (every spelling, and by hash for every token ever issued for it), and only then may any sandbox start
// (`assertNoInstallSecrets` is called by every start path). The project's own commands never see the token; they reinstall from the cache, offline (package-cache.ts).
//
// PRIVATE-REGISTRIES (2026-12-12): the same step also installs a company's Maven and Python registries (private-install-formats.ts: `mvn dependency:go-offline`, `uv sync --frozen --no-build`, `pip download` of wheels), each with its own tmpfs config
// file (a settings.xml, a netrc for the registry's host alone), a READ-ONLY repository mount and its cache folder; the registry's scopes are checked against the lock file before the token is fetched (uv, pip) or against Maven's own record after the run.
//
// A per-repository outcome (an unaccepted token, a refused manager) is RECORDED in the manifest (`privateInstall`), never thrown. Only the fail-closed cases throw `RegistryTokenLeakError` and taint the workspace: a token found
// where the agent can read it, a file or container that cannot be removed, a scan that cannot finish, a repository's tracked files or history that changed. The preparation then wipes the workspace; for a token found, a scan that
// cannot finish and a changed history (the error's `skip`) it goes on from a fresh clone WITHOUT this step (prepare.ts), and for a file or container that cannot be removed it stops, as the token may still be on the machine.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { REGISTRY_TOKEN_MIN_LENGTH, agentXError, isPrivateRegistryHost, scrubRegistrySecrets, type PrepareRegistry, type PrivateRegistryHost, type RegistryCredential } from "@agentx/contracts";
import { isSlotCollision } from "./setup-network.js";
import {
  GITHUB_PACKAGES_HOST, NPMJS_HOST, PRIVATE_INSTALL_SENTENCES, classifyInstallOutput, inspectRepository, isRetryable, parseNpmrc, renderDerivedNpmrcFor, renderUserNpmrcFor, renderYarnrcFor, selectManager, userconfigFileOf, yarnTokenTrap, yarnrcFileOf,
  type HeldScopes, type HostAccess, type InstallManager, type InstallRunResult, type LockfileKind, type PrivateInstallOutcome, type RepositoryInspection, type RoutedScopes,
} from "./private-install-plan.js";
import {
  FORMAT_FILES, classifyFormatOutput, formatHoldingsOf, inspectMaven, inspectPython, mavenCacheMismatch, mavenRepositoryId, pipRequirementFiles, renderMavenSettings, renderNetrc,
  type FormatAccess, type FormatHolding, type FormatManager, type MavenCacheRegistry, type PythonLock,
} from "./private-install-formats.js";
import {
  INSTALL_LABEL, INSTALL_WORKSPACE_LABEL, assertInstallContainerArgs, installContainerArgs, installContainerName, installNetworkAddresses, installNetworkCreateArgs, installNetworkName, installNetworkSlot, installNameServers, installRepositoryKey,
  type InstallContainerInput,
} from "./private-install-container.js";
import { PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_FOLDERS, PACKAGE_CACHE_MARKER } from "./package-cache.js";
import { INSTALL_SECRETS_ROOT, assertSecureInstallTmpfs, openInstallDirectory, sweepInstallSecrets, type InstallDirectory } from "./install-secrets.js";
import { RegistryTokenLeakError, gitStates, gitStatesDiffer, historyChangedError, readIssuedTokens, recordIssuedTokens, tokenFoundError, workspaceHoldsToken, type IssuedTokenRecord } from "./registry-guard.js";
import { runIsolatedGit } from "./isolated-repository.js";
import { TASK_SANDBOX_LABEL, TASK_SANDBOX_WORKSPACE_LABEL, workspaceKey } from "./task-sandbox.js";
import type { RegistryCredentialProvider } from "./registry-credentials.js";
import { createDockerCli, type DockerCli } from "./docker-cli.js";

export const REPOSITORY_INSTALL_MS = 10 * 60_000;
export const STEP_INSTALL_MS = 20 * 60_000;
export const NETWORK_RETRY_DELAY_MS = 10_000;
const DOCKER_CALL_TIMEOUT_MS = 60_000;
/** What a token may be made of for the config files to carry it without quoting or expansion (the same rule as registry-config.ts). */
const SAFE_TOKEN = /^[A-Za-z0-9._~+/=-]+$/u;
/** The user name a Maven or Python registry takes beside the token (the same rule the broker held it to at save time). */
const SAFE_USERNAME = /^[A-Za-z0-9._~@-]{1,128}$/u;

export interface PrivateInstallEntry {
  repo: string;
  host: string;
  manager: LockfileKind | FormatManager | "unknown";
  lockfileSha256?: string;
  outcome: PrivateInstallOutcome;
  /** For `refused_npmrc_key`: the KEY that was refused (never its value). */
  detail?: string;
}

export interface PrivateInstallOptions {
  docker: DockerCli;
  /** The worker's own image (AGENTX_SANDBOX_IMAGE). */
  image: string | undefined;
  operationId: string;
  /** The broker's credential exchange (P1a). The token is asked for once, after every repository is decided, and only when at least one repository needs it. */
  provider: RegistryCredentialProvider;
  environment?: NodeJS.ProcessEnv;
  /** Tests only; production is `/run/rovara-install`. */
  secretsRoot?: string;
  /** A rebuild of the project's saved environment: the one read-only preparation that installs (an agent-step or review preparation never does). */
  savedEnvBuild?: boolean;
  /** A Get ready session's clone-only preparation (read-only, pinned, no pull request head): its install lines run in the setup sandbox next, so the company's private packages are installed first, here. */
  readOnlyInstall?: boolean;
  /** Tests only: replaces the tmpfs check. */
  assertTmpfs?: (root: string) => Promise<void>;
  hostCpus?: number;
  hostMemoryBytes?: number;
  /** INFRA-BETA-1130: the install container's name servers; default the worker's own /etc/resolv.conf (in gateway mode the host's VPC resolver, which boot.sh gives the worker container as `--dns`). */
  nameServers?: readonly string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: Record<string, unknown>) => void;
}

export interface PrivateInstallInput {
  options: PrivateInstallOptions | undefined;
  readOnly: boolean;
  /** The canonical workspace root. */
  rootPath: string;
  repositories: ReadonlyArray<{ name: string; path: string }>;
  /** The company's registries for the supported hosts (see `splitRegistries`); empty when the company holds no token. */
  registries: readonly PrepareRegistry[];
  /** The broker could not read the company's package token settings for this start (`registriesWithheld`): the repository is recorded as not installed for that reason, not as "no token". */
  registriesWithheld?: true;
  hasDevcontainer: boolean;
  /** The manifest's record from an earlier attempt of this preparation (the resume rule). */
  previous: readonly PrivateInstallEntry[] | undefined;
  onDiagnostic: (message: string) => void;
}

/** The registries of a prepare payload split by who holds the credential: the company's (this step's) and the rest (CodeArtifact, which keeps N9's project-command path). */
export function splitRegistries(registries: readonly PrepareRegistry[] | undefined): { company: PrepareRegistry[]; others: PrepareRegistry[] } {
  const company: PrepareRegistry[] = [];
  const others: PrepareRegistry[] = [];
  // The company's entries are every registry that is not a project's own CodeArtifact one (PRIVATE-REGISTRIES: a company's Maven or Python registry may be on any host).
  for (const registry of registries ?? []) (registry.kind === "codeartifact" ? others : company).push(registry);
  return { company, others };
}

/** Whether a preparation of this shape installs private packages: never a read-only one (a pull request head's lockfile could name any org package), except a saved-environment rebuild and a Get ready session's pinned one. */
export const privateInstallApplies = (readOnly: boolean, options: PrivateInstallOptions | undefined): boolean => options !== undefined && (!readOnly || options.savedEnvBuild === true || options.readOnlyInstall === true);

// ---- the plan: decided per repository BEFORE any token is fetched

interface InstallJob {
  repo: string;
  directory: string;
  manager: InstallManager;
  entry: PrivateInstallEntry;
  /** The kept lines of the repository's `.npmrc` (npm and yarn 1; absent when it has none): the derived copy is made from them. */
  keptNpmrc?: string[];
  /** The repository has a `.yarnrc` (yarn 1 reads it from the project folder): an empty file covers it inside the container. */
  blankYarnrc?: true;
  /** The scopes the repository's `.npmrc` routes to a host the company holds a token for, by host. */
  routed: RoutedScopes;
  /** The hosts whose tokens this repository's install needs: those it names and those its `.npmrc` routes to. */
  hosts: PrivateRegistryHost[];
  /** What names this job's container, its token files and its cache run (the repository, and for Maven and Python the manager too: one repository may have both). */
  unit: string;
  /** A Maven or Python job (PRIVATE-REGISTRIES): the registry it installs from and, for Python, the parsed lock. */
  format?: { holding: FormatHolding; lock?: PythonLock };
}
type Planned = { kind: "skip" } | { kind: "entry"; entry: PrivateInstallEntry } | { kind: "job"; job: InstallJob };

interface Holding { host: PrivateRegistryHost; name: string; scopes: string[] }

/** The company's npm registries grouped by host: ONE token is asked for per host (by the first registry name of that host), and its scopes are every scope set for it. Maven and Python registries are `formatHoldingsOf`. */
export function holdingsOf(registries: readonly PrepareRegistry[]): Holding[] {
  const byHost = new Map<PrivateRegistryHost, Holding>();
  for (const registry of registries) {
    if (registry.format !== "npm") continue;
    let host: string;
    try { host = new URL(registry.url).hostname.toLowerCase(); } catch { continue; }
    if (!isPrivateRegistryHost(host)) continue;
    const holding = byHost.get(host) ?? { host, name: registry.name, scopes: [] };
    if (registry.scope !== undefined && !holding.scopes.includes(registry.scope)) holding.scopes.push(registry.scope);
    byHost.set(host, holding);
  }
  return [...byHost.values()].sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
}

const heldOf = (holdings: readonly Holding[]): HeldScopes => Object.fromEntries(holdings.map((holding) => [holding.host, holding.scopes]));

interface Context {
  input: PrivateInstallInput;
  options: PrivateInstallOptions;
  root: string;
  environment: NodeJS.ProcessEnv;
  /** What the company holds at npm hosts, one per host in host order: the registry name its token is asked for by, and the scopes set for it. */
  holdings: Holding[];
  /** What the company holds for Maven and Python (PRIVATE-REGISTRIES): one per (format, host). */
  formatHoldings: FormatHolding[];
  now: () => number;
  log: (event: Record<string, unknown>) => void;
}

const contained = (root: string, path: string): string | undefined => {
  const candidate = resolve(root, path);
  const from = relative(root, candidate);
  return from === "" || from === ".." || from.startsWith(`..${sep}`) ? undefined : candidate;
};

const entryOf = (repo: string, inspected: RepositoryInspection | undefined, outcome: PrivateInstallOutcome, detail?: string): PrivateInstallEntry => {
  const manager: PrivateInstallEntry["manager"] = inspected?.lockfiles.length === 1 ? inspected.lockfiles[0]! : "unknown";
  return { repo, host: inspected?.hosts[0] ?? GITHUB_PACKAGES_HOST, manager, ...(inspected?.lockfileSha256 === undefined ? {} : { lockfileSha256: inspected.lockfileSha256 }), outcome, ...(detail === undefined ? {} : { detail }) };
};

async function alreadyInstalled(ctx: Context, repo: string, directory: string, inspected: RepositoryInspection): Promise<PrivateInstallEntry | undefined> {
  const earlier = ctx.input.previous?.find((entry) => entry.repo === repo);
  if (earlier?.outcome !== "installed" || earlier.lockfileSha256 !== inspected.lockfileSha256) return undefined;
  const modules = await lstat(join(directory, "node_modules")).catch(() => undefined);
  return modules?.isDirectory() === true ? earlier : undefined;
}

/** What stops any install here, whatever the repository holds: a devcontainer, a machine that is not Rovara's hosted worker. */
function environmentRefusal(ctx: Context): { outcome: PrivateInstallOutcome } | undefined {
  if (ctx.input.hasDevcontainer) return { outcome: "refused_devcontainer" };
  if (ctx.environment["AGENTX_RUNTIME"] !== "ec2" || ctx.options.image === undefined || ctx.options.image === "") return { outcome: "refused_not_ec2" };
  return undefined;
}

/** The refusal that does not need a token, in the plan's order; undefined when the repository can join the install set. */
function refusalFor(ctx: Context, inspected: RepositoryInspection): { outcome: PrivateInstallOutcome; detail?: string } | undefined {
  if (ctx.input.registries.length === 0) return { outcome: ctx.input.registriesWithheld === true ? "untested_withheld" : "untested_missing" };
  // A host the repository names that the company holds no token for (GitHub Packages named, a token held for npmjs.com only).
  if (inspected.hosts.some((host) => !ctx.holdings.some((holding) => holding.host === host))) return { outcome: "untested_missing" };
  const environment = environmentRefusal(ctx);
  if (environment !== undefined) return environment;
  if (inspected.npmrc.kind === "other") return { outcome: "refused_npmrc_key", detail: "(not a regular file)" };
  return undefined;
}

const hostsOfJob = (inspected: RepositoryInspection, routed: RoutedScopes | undefined): PrivateRegistryHost[] => [...new Set([...inspected.hosts, ...(Object.keys(routed ?? {}) as PrivateRegistryHost[])])].sort();

const YARN_TRAP_DETAIL = "(yarn.lock or package.json names an address yarn 1 would send the npm token to)";
/**
 * yarn 1 sends the npmjs.com token to any host that is a substring of its alias's address (private-install-plan.ts, yarnTokenTrap): such a host in yarn.lock or a package.json refuses a yarn 1 repository
 * while the company holds an npmjs.com token at all (company-wide on purpose: it is checked before the repository's own hosts are final, and refusing a repository that would not get the npm token costs little). A look that fails counts as such a host.
 */
const yarnTrapped = async (ctx: Context, directory: string): Promise<boolean> => ctx.holdings.some((holding) => holding.host === NPMJS_HOST) && await yarnTokenTrap(directory).catch(() => true);

/** A yarn 1 repository's refusal (the detail of `refused_npmrc_key`): a `.yarnrc` that is not a regular file, or an address yarn 1 would send the npm token to. */
async function yarnRefusal(ctx: Context, manager: InstallManager, inspected: RepositoryInspection, directory: string): Promise<string | undefined> {
  if (manager !== "yarn1") return undefined;
  if (inspected.yarnrc.kind === "other") return "(.yarnrc is not a regular file)";
  return await yarnTrapped(ctx, directory) ? YARN_TRAP_DETAIL : undefined;
}

async function planRepository(ctx: Context, repository: { name: string; path: string }): Promise<Planned> {
  const directory = contained(ctx.root, repository.path);
  if (directory === undefined) return { kind: "skip" };
  let inspected: RepositoryInspection;
  try { inspected = await inspectRepository(directory, heldOf(ctx.holdings)); } catch { return { kind: "skip" }; }
  if (!inspected.namesHost) return { kind: "skip" };
  const refused = refusalFor(ctx, inspected);
  if (refused !== undefined) return { kind: "entry", entry: entryOf(repository.name, inspected, refused.outcome, refused.detail) };
  const selection = selectManager(inspected.lockfiles);
  if (!selection.ok) return { kind: "entry", entry: entryOf(repository.name, inspected, selection.outcome) };
  const yarnRefused = await yarnRefusal(ctx, selection.manager, inspected, directory);
  if (yarnRefused !== undefined) return { kind: "entry", entry: entryOf(repository.name, inspected, "refused_npmrc_key", yarnRefused) };
  const reading = inspected.npmrc.kind === "file" ? parseNpmrc(inspected.npmrc.text, heldOf(ctx.holdings)) : undefined;
  if (reading?.ok === false) return { kind: "entry", entry: entryOf(repository.name, inspected, "refused_npmrc_key", reading.key) };
  const hosts = hostsOfJob(inspected, reading?.routed);
  if (hosts.some((host) => !ctx.holdings.some((holding) => holding.host === host))) return { kind: "entry", entry: entryOf(repository.name, inspected, "untested_missing") };
  const earlier = await alreadyInstalled(ctx, repository.name, directory, inspected);
  if (earlier !== undefined) return { kind: "entry", entry: earlier };
  const entry = entryOf(repository.name, inspected, "installed");
  return { kind: "job", job: { repo: repository.name, unit: repository.name, directory, manager: selection.manager, entry, routed: reading?.routed ?? {}, hosts, ...(reading === undefined ? {} : { keptNpmrc: reading.kept }), ...(selection.manager === "yarn1" && inspected.yarnrc.kind === "file" ? { blankYarnrc: true as const } : {}) } };
}

// ---- Maven and Python (PRIVATE-REGISTRIES): the plan for the registries of one repository, decided before any token is fetched

const formatEntry = (repo: string, holding: FormatHolding, manager: FormatManager, outcome: PrivateInstallOutcome, extra: { lockfileSha256?: string; detail?: string } = {}): PrivateInstallEntry => ({ repo, host: holding.host, manager, outcome, ...extra });

/** The entry of a refusal that needs no token: Maven's has no outcome of its own (`refused_maven_config`); a Python refusal over requirements is a pip one. */
function refusedFormatEntry(repo: string, holding: FormatHolding, manager: FormatManager, found: { outcome?: PrivateInstallOutcome; detail?: string }): PrivateInstallEntry {
  const outcome = found.outcome ?? "refused_maven_config";
  return formatEntry(repo, holding, outcome === "refused_requirements" ? "pip" : manager, outcome, found.detail === undefined ? {} : { detail: found.detail });
}

/** One registry's plan for one repository: nothing (the repository does not name it), an entry (a refusal), or a job. */
async function planOneFormat(ctx: Context, repository: { name: string; path: string }, directory: string, holding: FormatHolding): Promise<Planned> {
  const manager: FormatManager = holding.format === "maven" ? "maven" : "uv";
  let found: Awaited<ReturnType<typeof inspectMaven>> | Awaited<ReturnType<typeof inspectPython>>;
  try { found = holding.format === "maven" ? await inspectMaven(directory, holding) : await inspectPython(directory, holding); } catch { return { kind: "skip" }; }
  if (found.kind === "none") return { kind: "skip" };
  if (found.kind === "refused") return { kind: "entry", entry: refusedFormatEntry(repository.name, holding, manager, found) };
  const chosen: FormatManager = "manager" in found ? found.manager : "maven";
  const environment = environmentRefusal(ctx);
  if (environment !== undefined) return { kind: "entry", entry: formatEntry(repository.name, holding, chosen, environment.outcome) };
  const lock = "lock" in found ? found.lock : undefined;
  const entry = formatEntry(repository.name, holding, chosen, "installed", "lockfileSha256" in found ? { lockfileSha256: found.lockfileSha256 } : {});
  return { kind: "job", job: { repo: repository.name, unit: `${repository.name}\0${chosen}\0${holding.id}`, directory, manager: chosen, entry, routed: {}, hosts: [], format: { holding, ...(lock === undefined ? {} : { lock }) } } };
}

async function planFormatRepository(ctx: Context, repository: { name: string; path: string }): Promise<Planned[]> {
  const directory = contained(ctx.root, repository.path);
  if (directory === undefined) return [];
  const planned: Planned[] = [];
  for (const holding of ctx.formatHoldings) planned.push(await planOneFormat(ctx, repository, directory, holding));
  return planned;
}

// ---- the run

const refusedAll = (jobs: readonly InstallJob[], outcome: PrivateInstallOutcome): PrivateInstallEntry[] => jobs.map((job) => ({ ...job.entry, outcome }));

/** A task sandbox of this workspace that is alive: the step does not begin (its token would be reachable from it). */
async function assertNoLiveSandboxes(docker: DockerCli, workspace: string): Promise<void> {
  const listed = await docker.run(["ps", "--quiet", "--filter", `label=${TASK_SANDBOX_LABEL}`, "--filter", `label=${TASK_SANDBOX_WORKSPACE_LABEL}=${workspace}`], { timeoutMs: DOCKER_CALL_TIMEOUT_MS });
  if (listed.exitCode !== 0 || listed.stdout.trim() !== "") throw agentXError("RUNTIME_UNAVAILABLE", "Rovara did not install private packages because a sandbox of this workspace is already running");
}

/** The registry's token (and the user name saved with it) from the broker's exchange, asked for by registry name. */
async function fetchToken(ctx: Context, holding: { name: string }): Promise<{ token: string; username: string | undefined } | { outcome: PrivateInstallOutcome }> {
  let credential: RegistryCredential;
  try { credential = await ctx.options.provider(holding.name); } catch { return { outcome: "failed_token_unavailable" }; }
  const expired = credential.expiresAt !== undefined && Date.parse(credential.expiresAt) <= ctx.now();
  if (!SAFE_TOKEN.test(credential.token) || credential.token.length < REGISTRY_TOKEN_MIN_LENGTH || expired || (credential.username !== undefined && !SAFE_USERNAME.test(credential.username))) return { outcome: "refused_unsafe_token" };
  return { token: credential.token, username: credential.username };
}

interface RunState {
  ctx: Context;
  /** Every token of this step (one per host): scrubbed from the output, recorded, and looked for in the workspace. */
  tokens: string[];
  workspace: string;
  deadline: number;
  sleep: (ms: number) => Promise<void>;
  nameServers: readonly string[];
}

/** The worker's own name servers (its /etc/resolv.conf); none when it cannot be read (the container then keeps Docker's default, as before). */
async function workerNameServers(): Promise<string[]> {
  return installNameServers(await readFile("/etc/resolv.conf", "utf8").catch(() => ""));
}

const call = (docker: DockerCli, args: string[]) => docker.run(args, { timeoutMs: DOCKER_CALL_TIMEOUT_MS }).catch((error: unknown) => ({ exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) }));
const NO_SUCH = /no such (?:container|object|network)/iu;

/** `docker rm --force`, and a look that it is gone. False when the container may still run. */
async function removeContainer(docker: DockerCli, name: string): Promise<boolean> {
  await call(docker, ["kill", name]);
  await call(docker, ["rm", "--force", name]);
  const found = await call(docker, ["inspect", "--format", "{{.Id}}", name]);
  return found.exitCode !== 0 && NO_SUCH.test(`${found.stderr}${found.stdout}`);
}

async function createNetwork(docker: DockerCli, operationId: string, workspace: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const created = await call(docker, installNetworkCreateArgs(operationId, workspace, installNetworkAddresses(installNetworkSlot(operationId, attempt))));
    if (created.exitCode === 0) return installNetworkName(operationId);
    if (!isSlotCollision(`${created.stderr}${created.stdout}`)) break;
  }
  throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not set up the network for the package install");
}

async function runOnce(state: RunState, args: string[]): Promise<InstallRunResult> {
  const left = Math.min(REPOSITORY_INSTALL_MS, state.deadline - state.ctx.now());
  if (left <= 0) return { exitCode: null, stdout: "", stderr: "", timedOut: true };
  const result = await state.ctx.options.docker.run(args, { timeoutMs: left }).catch(() => ({ exitCode: -1, stdout: "", stderr: "", timedOut: false }));
  // The output is scrubbed for the token in memory before ANYTHING else reads it.
  const scrub = (text: string): string => scrubRegistrySecrets(text, state.tokens);
  return { exitCode: result.exitCode, stdout: scrub(result.stdout), stderr: scrub(result.stderr), timedOut: result.timedOut === true };
}

/** The commands of a job's install, in order: npm and yarn 1 run one; Maven and uv one; pip two (the company's names, then pypi.org's). */
const commandCountOf = (job: InstallJob): number => (job.format?.holding.format === "pypi" && job.manager === "pip" ? 1 + (pipHasPublic(job) ? 1 : 0) : 1);
const pipHasPublic = (job: InstallJob): boolean => job.format?.lock?.kind === "pip" && pipRequirementFiles(job.format.lock.lines, job.format.holding).publicText !== "";

/** One of a job's commands in its own container, retried once on a network fault; the outcome. */
async function runCommand(state: RunState, job: InstallJob, directory: InstallDirectory, access: readonly HostAccess[], command: number): Promise<PrivateInstallOutcome> {
  const { ctx } = state;
  const name = installContainerName(ctx.options.operationId, job.unit);
  const input: InstallContainerInput = {
    operationId: ctx.options.operationId, repository: job.unit, workspace: state.workspace, image: ctx.options.image!, rootPath: ctx.root, repositoryDirectory: job.directory, manager: job.manager, secretsDirectory: directory.directory,
    ...(job.keptNpmrc === undefined ? {} : { derivedNpmrc: true }), ...(job.blankYarnrc === true ? { blankYarnrc: true } : {}), hostCpus: ctx.options.hostCpus ?? availableParallelism(), hostMemoryBytes: ctx.options.hostMemoryBytes ?? totalmem(),
    dns: state.nameServers,
    ...(job.format === undefined ? {} : { commandIndex: command, indexUrl: job.format.holding.url, hasPublic: pipHasPublic(job) }),
  };
  const args = installContainerArgs(input);
  assertInstallContainerArgs(args, input);
  let outcome: PrivateInstallOutcome = "failed_unknown";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // A container of this name left by a crashed or earlier run of the same operation would make `docker run` fail on the name: it is removed first, and one that cannot be confirmed gone stops the step like any other.
    if (!await removeContainer(ctx.options.docker, name)) throw new RegistryTokenLeakError("Rovara could not confirm that an earlier package install container was gone, so the workspace was set aside and will be set up again from a fresh clone");
    const result = await runOnce(state, args);
    outcome = job.format === undefined ? classifyInstallOutput(result, access.map((entry) => entry.host)) : classifyFormatOutput(result, [job.format.holding.host]);
    // A stop that did not stop: the container may still hold the token and write the workspace.
    if (!await removeContainer(ctx.options.docker, name)) throw new RegistryTokenLeakError("Rovara could not confirm that the package install container stopped, so the workspace was set aside and will be set up again from a fresh clone");
    if (!isRetryable(outcome) || attempt === 1) break;
    await state.sleep(NETWORK_RETRY_DELAY_MS);
  }
  return outcome;
}

/** Every Maven registry of the company as the cache check sees it: its scopes, and its repository id when its token is in this run. */
const mavenCacheRegistries = (ctx: Context, formatAccess: ReadonlyMap<string, FormatAccess>): MavenCacheRegistry[] =>
  ctx.formatHoldings.filter((holding) => holding.format === "maven").map((holding) => { const access = formatAccess.get(holding.id); return { scopes: holding.scopes, id: access === undefined ? undefined : mavenRepositoryId(access) }; });

/** Before and after a Maven install: a scoped group that came from another repository, or one a company repository should not have served, drops the cache (none of it is kept). */
async function mavenCacheRefused(root: string, registries: readonly MavenCacheRegistry[]): Promise<boolean> {
  const cache = join(root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_FOLDERS.maven);
  if (await mavenCacheMismatch(cache, registries) === undefined) return false;
  await rm(cache, { recursive: true, force: true });
  return true;
}

async function runJob(state: RunState, job: InstallJob, directory: InstallDirectory, access: readonly HostAccess[], formatAccess: ReadonlyMap<string, FormatAccess>): Promise<PrivateInstallOutcome> {
  const maven = job.format?.holding.format === "maven" ? mavenCacheRegistries(state.ctx, formatAccess) : undefined;
  // A cache an earlier run left that this run's ids do not account for (a token replaced since, a folder written by anything else) is dropped first, so Maven never takes a scoped artifact from it.
  if (maven !== undefined && await mavenCacheRefused(state.ctx.root, maven)) await mkdir(join(state.ctx.root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_FOLDERS.maven), { recursive: true });
  let outcome: PrivateInstallOutcome = "failed_unknown";
  for (let command = 0; command < commandCountOf(job); command += 1) {
    outcome = await runCommand(state, job, directory, access, command);
    if (outcome !== "installed") return outcome;
  }
  return maven !== undefined && await mavenCacheRefused(state.ctx.root, maven) ? "refused_index_mismatch" : outcome;
}

/**
 * The token files: an empty global config, and for EACH repository its own npm userconfig and yarn rc, and for a repository with an `.npmrc` its derived copy, all three with only the hosts that repository's install
 * needs (its container is pointed at its own files by name), so no repository's install reads a token for a host it does not name.
 */
async function writeTokenFiles(directory: InstallDirectory, jobs: readonly InstallJob[], access: readonly HostAccess[], formatAccess: ReadonlyMap<string, FormatAccess>, operationId: string): Promise<void> {
  await directory.write("empty", "");
  for (const job of jobs) {
    const key = installRepositoryKey(operationId, job.unit);
    if (job.format !== undefined) { await writeFormatFiles(directory, job, key, formatAccess.get(job.format.holding.id)!); continue; }
    const own = accessOf(access, job);
    await directory.write(userconfigFileOf(key), renderUserNpmrcFor(own));
    await directory.write(yarnrcFileOf(key), renderYarnrcFor(own));
    if (job.keptNpmrc !== undefined) await directory.write(`${key}.npmrc`, renderDerivedNpmrcFor(job.keptNpmrc, own));
  }
}

/** The token files of a Maven or Python job: only its own registry's credential, in the one file its tool reads. */
async function writeFormatFiles(directory: InstallDirectory, job: InstallJob, key: string, access: FormatAccess): Promise<void> {
  if (job.manager === "maven") { await directory.write(FORMAT_FILES.settings(key), renderMavenSettings(access)); return; }
  await directory.write(FORMAT_FILES.netrc(key), renderNetrc(access));
  if (job.manager === "pip" && job.format?.lock?.kind === "pip") {
    const files = pipRequirementFiles(job.format.lock.lines, access.holding);
    await directory.write(FORMAT_FILES.privateRequirements(key), files.privateText);
    await directory.write(FORMAT_FILES.publicRequirements(key), files.publicText);
  }
}

/** The hosts one repository's install needs, out of the step's. */
const accessOf = (access: readonly HostAccess[], job: InstallJob): HostAccess[] => access.filter((entry) => job.hosts.includes(entry.host));

/** The cache folders, real directories of the worker's with a `.gitignore` of `*` (a link or file a task left in their place is removed first, never followed). */
async function prepareCache(root: string, managers: ReadonlySet<InstallManager>): Promise<void> {
  const base = join(root, PACKAGE_CACHE_DIRECTORY);
  const info = await lstat(base).catch(() => undefined);
  if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory())) await rm(base, { recursive: true, force: true });
  await mkdir(base, { recursive: true });
  await writeFile(join(base, ".gitignore"), "*\n");
  for (const manager of managers) await mkdir(join(base, PACKAGE_CACHE_FOLDERS[manager]), { recursive: true });
}

const asError = (value: unknown): Error => (value instanceof Error ? value : new Error("the package install failed"));

async function executeJobs(state: RunState, jobs: readonly InstallJob[], access: readonly HostAccess[], formatAccess: ReadonlyMap<string, FormatAccess>): Promise<PrivateInstallEntry[]> {
  const { ctx } = state;
  const secretsRoot = ctx.options.secretsRoot ?? INSTALL_SECRETS_ROOT;
  const docker = ctx.options.docker;
  let directory: InstallDirectory | undefined;
  let network: string | undefined;
  const results: PrivateInstallEntry[] = [];
  let failure: unknown;
  try {
    await prepareCache(ctx.root, new Set(jobs.map((job) => job.manager)));
    directory = await openInstallDirectory(secretsRoot, ctx.options.operationId);
    await writeTokenFiles(directory, jobs, access, formatAccess, ctx.options.operationId);
    network = await createNetwork(docker, ctx.options.operationId, state.workspace);
    for (const job of jobs) results.push({ ...job.entry, outcome: await runJob(state, job, directory, accessOf(access, job), formatAccess) });
  } catch (error) {
    failure = error;
  }
  // The token goes FIRST, whatever happened: the file and its folder, and their absence asserted. A removal that fails is a leak and wins over any other failure.
  let removalFailure: unknown;
  try { await directory?.remove(); } catch (error) { removalFailure = error; }
  for (const job of jobs) if (!await removeContainer(docker, installContainerName(ctx.options.operationId, job.unit))) removalFailure ??= new RegistryTokenLeakError("Rovara could not remove the package install container, so the workspace was set aside and will be set up again from a fresh clone");
  if (network !== undefined) await call(docker, ["network", "rm", network]);
  if (removalFailure !== undefined) throw asError(removalFailure);
  if (failure !== undefined) throw asError(failure);
  return results;
}

/** After the run: the repositories' tracked files and history are as before, a log the package manager left is removed. */
async function assertRepositoriesUntouched(root: string, jobs: readonly InstallJob[], before: Map<string, string>): Promise<void> {
  if (gitStatesDiffer(before, await gitStates(root))) throw historyChangedError();
  for (const job of jobs) {
    for (const log of ["npm-debug.log", "yarn-error.log"]) await rm(join(job.directory, log), { force: true }).catch(() => undefined);
    const status = await runIsolatedGit(job.directory, ["status", "--porcelain=v1", "--untracked-files=no"], { timeout: 120_000, maxBuffer: 1_048_576 }).catch(() => "unreadable");
    if (status.trim() !== "") throw historyChangedError();
  }
}

async function scanWorkspace(root: string, tokens: readonly string[], issued: readonly IssuedTokenRecord[], sinceMs: number): Promise<void> {
  if (await workspaceHoldsToken({ rootPath: root, skip: [], secrets: tokens, issued, changedSinceMs: sinceMs, packageAreas: "hot-only" })) throw tokenFoundError();
}

/**
 * One token per registry the repositories need, asked for once each (an npm host, or a Maven or Python registry). A repository whose registry's token cannot be had is recorded with that reason (`refused`); the others (`runnable`) go on.
 */
async function fetchTokens(ctx: Context, jobs: readonly InstallJob[]): Promise<{ tokens: Map<PrivateRegistryHost, string>; formatAccess: Map<string, FormatAccess>; runnable: InstallJob[]; refused: PrivateInstallEntry[] }> {
  const tokens = new Map<PrivateRegistryHost, string>();
  const formatAccess = new Map<string, FormatAccess>();
  const failed = new Map<string, PrivateInstallOutcome>();
  for (const holding of ctx.holdings.filter((candidate) => jobs.some((job) => job.hosts.includes(candidate.host)))) {
    const fetched = await fetchToken(ctx, holding);
    if ("outcome" in fetched) failed.set(holding.host, fetched.outcome); else tokens.set(holding.host, fetched.token);
  }
  for (const holding of ctx.formatHoldings.filter((candidate) => jobs.some((job) => job.format?.holding.id === candidate.id))) {
    const fetched = await fetchToken(ctx, holding);
    if ("outcome" in fetched) failed.set(holding.id, fetched.outcome); else formatAccess.set(holding.id, { holding, token: fetched.token, username: fetched.username });
  }
  const runnable: InstallJob[] = [], refused: PrivateInstallEntry[] = [];
  for (const job of jobs) {
    const key = failedKeyOf(job, failed);
    if (key === undefined) runnable.push(job); else refused.push({ ...job.entry, outcome: failed.get(key)! });
  }
  return { tokens, formatAccess, runnable, refused };
}

/** The registry of a job whose token could not be had, if any. */
const failedKeyOf = (job: InstallJob, failed: ReadonlyMap<string, PrivateInstallOutcome>): string | undefined => (job.format === undefined ? job.hosts.find((candidate) => failed.has(candidate)) : failed.has(job.format.holding.id) ? job.format.holding.id : undefined);

/** What the run writes per npm host: the scopes routed to it (the company's, and those the repositories' `.npmrc` files route) and its token, for the hosts the runnable repositories need. */
const accessFor = (holdings: readonly Holding[], jobs: readonly InstallJob[], tokens: ReadonlyMap<PrivateRegistryHost, string>): HostAccess[] => holdings.filter((holding) => jobs.some((job) => job.hosts.includes(holding.host))).map((holding) => ({
  host: holding.host, token: tokens.get(holding.host)!, scopes: [...new Set([...holding.scopes, ...jobs.flatMap((job) => job.routed[holding.host] ?? [])])],
}));

async function installAll(ctx: Context, jobs: readonly InstallJob[]): Promise<PrivateInstallEntry[]> {
  const { options } = ctx;
  const workspace = workspaceKey(ctx.root);
  await assertNoLiveSandboxes(options.docker, workspace);
  try { await (options.assertTmpfs ?? assertSecureInstallTmpfs)(options.secretsRoot ?? INSTALL_SECRETS_ROOT); } catch { return refusedAll(jobs, "refused_no_secure_tmpfs"); }
  const { tokens, formatAccess, runnable, refused } = await fetchTokens(ctx, jobs);
  if (runnable.length === 0) return refused;
  const secrets = [...tokens.values(), ...[...formatAccess.values()].map((entry) => entry.token)];
  const issued = await readIssuedTokens(ctx.root);
  await recordIssuedTokens(ctx.root, secrets);
  const startedAt = ctx.now();
  const before = await gitStates(ctx.root);
  const state: RunState = {
    ctx, tokens: secrets, workspace, deadline: startedAt + STEP_INSTALL_MS, sleep: options.sleep ?? ((ms) => new Promise<void>((done) => { setTimeout(done, ms); })),
    nameServers: options.nameServers ?? await workerNameServers(),
  };
  const results = await executeJobs(state, runnable, accessFor(ctx.holdings, runnable, tokens), formatAccess);
  await assertRepositoriesUntouched(ctx.root, runnable, before);
  await scanWorkspace(ctx.root, secrets, issued, startedAt - 2_000);
  if (results.some((entry) => entry.outcome === "installed")) await writeFile(join(ctx.root, PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER), "installed\n");
  return [...refused, ...results];
}

/** Every repository's plan: the entries already decided (refusals) and the jobs to run. */
async function planAll(ctx: Context): Promise<{ entries: PrivateInstallEntry[]; jobs: InstallJob[] }> {
  const entries: PrivateInstallEntry[] = [];
  const jobs: InstallJob[] = [];
  for (const repository of ctx.input.repositories) {
    for (const planned of [await planRepository(ctx, repository), ...await planFormatRepository(ctx, repository)]) {
      if (planned.kind === "entry") entries.push(planned.entry);
      else if (planned.kind === "job") jobs.push(planned.job);
    }
  }
  return { entries, jobs };
}

/**
 * The step. Answers the manifest's part (`{}` when the step does not apply or found nothing to do), and throws only the fail-closed cases (RegistryTokenLeakError, a sandbox already running, a network that could not be made).
 */
export async function runPrivateInstallStep(input: PrivateInstallInput): Promise<{ privateInstall?: PrivateInstallEntry[] }> {
  const options = input.options;
  if (options === undefined || !privateInstallApplies(input.readOnly, options)) return {};
  const environment = options.environment ?? process.env;
  const log = options.log ?? ((event: Record<string, unknown>) => { console.log(JSON.stringify({ component: "worker", ...event })); });
  const ctx: Context = { input, options, root: resolve(input.rootPath), environment, holdings: holdingsOf(input.registries), formatHoldings: formatHoldingsOf(input.registries), now: options.now ?? Date.now, log };
  const { entries, jobs } = await planAll(ctx);
  const results = jobs.length === 0 ? [] : await installAll(ctx, jobs);
  const all = [...entries, ...results];
  for (const entry of all) {
    log({ event: "private-install.repository", repository: entry.repo, manager: entry.manager, outcome: entry.outcome });
    if (entry.outcome !== "installed") input.onDiagnostic(`${entry.repo}: ${PRIVATE_INSTALL_SENTENCES[entry.outcome]}`);
  }
  return all.length === 0 ? {} : { privateInstall: all };
}

// ---- the worker's wiring

/** The options main.ts gives a prepare invocation: the host Docker, the worker's own image, the broker's credential exchange. */
export function privateInstallOptionsFor(input: { operationId: string; provider: RegistryCredentialProvider; savedEnvBuild: boolean; readOnlyInstall?: boolean; docker?: DockerCli; environment?: NodeJS.ProcessEnv }): PrivateInstallOptions {
  const environment = input.environment ?? process.env;
  return { docker: input.docker ?? createDockerCli(), image: environment["AGENTX_SANDBOX_IMAGE"], operationId: input.operationId, provider: input.provider, environment, ...(input.savedEnvBuild ? { savedEnvBuild: true } : {}), ...(input.readOnlyInstall === true ? { readOnlyInstall: true } : {}) };
}

// ---- worker start, and the credential's memory

/** At worker start: what a crashed step left (its token folder, its containers and bridge). Answers what went; throws RegistryTokenLeakError when the token folder cannot be cleared. */
export async function removeLeftoverPrivateInstall(workspace: string, docker: DockerCli, secretsRoot: string = INSTALL_SECRETS_ROOT): Promise<{ files: number; containers: number; networks: number }> {
  const files = await sweepInstallSecrets(secretsRoot);
  const filters = ["--filter", `label=${INSTALL_LABEL}`, "--filter", `label=${INSTALL_WORKSPACE_LABEL}=${workspace}`];
  const ids = async (args: string[]): Promise<string[]> => {
    const listed = await call(docker, args);
    return listed.exitCode === 0 ? listed.stdout.split("\n").map((line) => line.trim()).filter((line) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(line)) : [];
  };
  const containers = await ids(["ps", "--all", "--quiet", ...filters]);
  if (containers.length > 0) await call(docker, ["rm", "--force", ...containers]);
  const networks = await ids(["network", "ls", "--quiet", ...filters]);
  for (const id of networks) await call(docker, ["network", "rm", id]);
  return { files, containers: containers.length, networks: networks.length };
}

/** Wraps the credential provider so the tokens it hands out are remembered for the saved-image build's secret scan (the install token is gone from the machine by then, but a copy in an image layer must still be found). */
export function rememberRegistryTokens(provider: RegistryCredentialProvider): { provider: RegistryCredentialProvider; values(): readonly string[] } {
  const seen = new Set<string>();
  return {
    provider: async (registry) => {
      const credential = await provider(registry);
      if (credential.token.length >= 8) seen.add(credential.token);
      return credential;
    },
    values: () => [...seen],
  };
}

/** A Get ready session's preparation: read-only and pinned (never one that looks at a pull request's head), offered the company's registries (or told the settings could not be read) by a broker that wants them installed. */
export function getReadyInstallOf(payload: { readOnly?: true | undefined; pins?: unknown; checkout?: unknown; registries?: readonly PrepareRegistry[] | undefined; registriesWithheld?: true | undefined }): boolean {
  return payload.readOnly === true && payload.pins !== undefined && payload.checkout === undefined && (payload.registriesWithheld === true || splitRegistries(payload.registries).company.length > 0);
}

/** What a prepare payload's registry fields mean to the preparation: the registries (with the way to ask for their tokens), and whether the broker could not read the company's package settings. */
export function registryOptionsOf(payload: { registries?: readonly PrepareRegistry[] | undefined; registriesWithheld?: true | undefined }, provider: RegistryCredentialProvider): { registries?: readonly PrepareRegistry[]; registryCredentialProvider?: RegistryCredentialProvider; registriesWithheld?: true } {
  return { ...(payload.registries === undefined ? {} : { registries: payload.registries, registryCredentialProvider: provider }), ...(payload.registriesWithheld === true ? { registriesWithheld: true as const } : {}) };
}
