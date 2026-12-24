import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  PREPARE_PIN_MOVED_MARKER,
  StoredProjectDefinitionSchema,
  agentXError,
  privateInstallSkipNote,
  redactText,
  setupNetworkBlockOf,
  shellLineOf,
  type PrepareMeta,
  type PrepareRegistry,
  type PrivateInstallSkip,
  type ProjectCommand,
  type SetupOutcome,
  type SetupLeftOut,
  type SetupOutcomeFailure,
  type StoredProjectDefinition,
} from "@agentx/contracts";
import { defaultVenvLinkPolicy, isVenvInterpreterLink, withWorkspaceCache, type VenvLinkPolicy } from "./workspace-links.js";
import { materializeMetaKnowledge } from "./meta-checkout.js";
import {
  createDevcontainerCli,
  devcontainerTarget,
  ensureDevcontainer,
  runDevcontainerCommand,
  type DevcontainerCli,
} from "./devcontainer.js";
import { assertPhaseAllowed, clonePhaseLeavesPending, isPrepared } from "./install-pending.js";
import { assertWorkspaceReset } from "./workspace-quarantine.js";
import { RunnerKillUnconfirmedError, runCollected, type CollectedProcess } from "./collected-process.js";
import { describeCommandFailure } from "./command-failure.js";
import { FRESH_RUN_FLOOR_SECONDS, SetupBudget, outcomeFailureOf, passingKeys, passingReadiness, setupOutcomeOf, type BestEffortOptions } from "./prepare-best-effort.js";
import { projectSecretsOrNone, type ProjectSecretsInjection } from "./project-secrets.js";
import { SECRET_LEAK_WORDS, ProjectSecretLeakError } from "./secret-line-guard.js";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { closeShellSession, groupLimitSeconds, newShellSession, type ShellSession } from "./shell-session.js";
import { DOCKER_DATA_DIRECTORY, RUNTIME_BACKING_DIRECTORY } from "./devcontainer-policy.js";
import { evaluateReadiness, type CommandResult } from "./readiness.js";
import { startPrepareTestServices, type PrepareServices, type PrepareTestServices } from "./test-services-run.js";
import { SANDBOX_TARGET, executionFor } from "./execution-target.js";
import { assertLocalTaskExecutionAllowed, taskSandboxFor, taskShellSelection, type TaskSandbox, type TaskShellSelection } from "./task-sandbox.js";
import { projectCommandEnvironment } from "./git.js";
import { runIsolatedGit, withIsolatedRepository } from "./isolated-repository.js";
import { CHECK_HISTORY_PATH, projectCheckKey, recordPreparedOutcomes } from "./verification/check-history.js";
import { assertCredentialFreeRemote, runGitWithCredential, type CredentialedGitRunner } from "./git-auth.js";
import type {
  RepositoryCloneCredential,
  RepositoryCredentialProvider,
} from "./repository-credentials.js";
import { openRegistrySession, removeLeftoverRegistryConfigs, type RegistrySession } from "./registry-config.js";
import { RegistryTokenLeakError, wipeWorkspaceForTaint } from "./registry-guard.js";
import { pruneHomeCache } from "./home-cache-prune.js";
import { warmTaskDependenciesIn } from "./dependency-warm.js";
import type { PackageCacheCallback } from "./dependency-cache-remote.js";
import { clearInstallBaseline, loadOrCaptureBefore, leftOutOutcomeOf, lockfileRuleApplies, recordInstallBaseline } from "./install-baseline-record.js";
import type { RegistryCredentialProvider } from "./registry-credentials.js";
import { savedEnvMaterializer, type SavedEnvUseOptions } from "./saved-env/use.js";
import { runPrivateInstallStep, splitRegistries, type PrivateInstallEntry, type PrivateInstallOptions } from "./private-install.js";

const MANIFEST_PATH = ".agentx/preparation-manifest.json";
const MAX_COMMAND_OUTPUT_BYTES = 1_048_576;
/**
 * Docker's data root on an EC2 worker's workspace volume (#121), so images, containers and named
 * volumes survive an idle stop. The boot script puts it there; it is root's, not the workspace's.
 * A dev container gets it hidden (devcontainer-policy.ts).
 */
export { DOCKER_DATA_DIRECTORY };

export interface PreparationManifest {
  schemaVersion: 2;
  projectName: string;
  projectRevision: number;
  /** Written by workers that predate the removal of the project's environment pin. */
  environmentDigest?: string;
  repositories: Array<{
    name: string;
    path: string;
    defaultBranch: string;
    resolvedCommit: string;
    resolvedAt: string;
    completedAt: string;
    /** A pull request's head the workspace has checked out (detached, read-only) for an agent-step run that looks at it. */
    checkedOut?: { pullRequest: number; headSha: string };
  }>;
  /**
   * Meta repo lane A3: the project's meta repository, materialized read-only and sparse (meta-checkout.ts). `resolvedCommit` is the `knowledgeCommit` every stage reads.
   * Absent from manifests written before it and for a project with no separate meta repository.
   */
  meta?: { name: string; path: string; defaultBranch: string; resolvedCommit: string; files: number; bytes: number; skipped: number; completedAt: string };
  completedSetupSteps: number[];
  /** The project's devcontainer (#121), recorded once it has started. */
  devcontainer?: {
    repository: string;
    configPath: string;
    containerId: string;
    /** The repository's folder inside the devcontainer, as its config mounts it (#128). */
    containerWorkspaceFolder?: string;
    startedAt: string;
  };
  readinessResults: Array<{
    index: number;
    ready: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  /**
   * Spec 051 Ruling J: projectCheckKey of each readiness command this preparation ran, so a task's check knows which
   * commands passed at preparation. Absent from manifests written before it.
   */
  readinessCommandKeys?: string[];
  creationIdentity: string;
  /**
   * The CPU architecture of the machine that prepared this workspace (`process.arch`: "arm64" or "x64"). What the project's install built (native modules) only runs on that CPU, so a workspace
   * is reused only on a machine of the same architecture. Absent from manifests written before it was recorded: every one of those machines was ARM, so absent reads as "arm64".
   */
  arch?: string;
  complete: boolean;
  updatedAt: string;
  failure?: string;
  /**
   * W-PREP: what a best-effort preparation did with the project's setup steps and test commands (setup-outcome.ts in contracts). Written only by a best-effort preparation (a task's own start); a strict preparation
   * (the setup check) writes none and still fails on the first problem. Bounded and redacted: the manifest is read back under a 64 KiB limit.
   */
  setupOutcome?: SetupOutcome;
  /**
   * N9 (B2, S2): a package registry token was, or may have been, left where the agent can read it. A tainted workspace is never resumed or reused: the next preparation removes everything
   * the project's code made and clones again (`wipeWorkspaceForTaint`).
   */
  tainted?: boolean;
  /**
   * Private packages P2a: what the install step did for each repository that names the company's package registry (private-install.ts): the manager, the lockfile's digest and a fixed outcome. Never a token, a path or
   * package-manager output. A resumed preparation installs again only the repositories without an `installed` entry at the same lockfile digest.
   */
  privateInstall?: PrivateInstallEntry[];
  /**
   * The private package install was SKIPPED for this workspace (owner, 2026-12-06: setup never blocks a task): the registry-token check found a token, or could not finish, so the workspace was wiped, cloned again
   * and prepared with no private-registry install and no token issued (`prepareWithoutRegistry`). Why, in fixed codes and counts (never a path or a token). The result, the task page and a Get ready row say it in plain words.
   */
  registryCheck?: PrivateInstallSkip;
  /**
   * START (two-phase prepare): the clone phase finished and the install phase (devcontainer-free setup steps and readiness commands) has not. The manifest is `complete` so the reading steps (understand, plan,
   * plan check, review) can run on the clone; a step that edits or runs a check must not (`assertInstalled`). Absent = the install finished or was never split off: every manifest written before this reads that way.
   */
  installPending?: true;
}

export type RepositoryMaterializer = (
  repository: StoredProjectDefinition["repositories"][number],
  destination: string,
  credential: RepositoryCloneCredential,
) => Promise<void>;

export type PreparationCommandRunner = (
  command: ProjectCommand,
  index: number,
  rootPath: string,
  /** SETUP-L9-SHELL: the group of lines (the setup commands, or the test commands) the command belongs to; its shell lines share one shell session. A runner that has no shell (the host's, a test's) ignores it. */
  session?: ShellSession,
) => Promise<CommandResult>;

/** Whether a manifest was written by a machine of another architecture than `host` (absent reads as "arm64"; a non-string value never matches). One rule for the prepare, a task start and a resume. */
export function workspaceArchitectureMismatch(manifest: Pick<PreparationManifest, "arch">, host: string = process.arch): boolean {
  return (manifest.arch ?? "arm64") !== host;
}

/** A step that runs the project's code on a workspace another kind of machine prepared is refused: the broker prepares the workspace again (the prepare wipes it) and the step starts over. */
export function assertWorkspaceArchitecture(manifest: Pick<PreparationManifest, "arch">, host: string = process.arch): void {
  if (workspaceArchitectureMismatch(manifest, host)) throw agentXError("WORKSPACE_NOT_READY", "this workspace was prepared on another kind of machine; it must be prepared again");
}

export interface PrepareWorkspaceOptions {
  rootPath: string;
  /** The architecture of this machine; a test gives its own. Default `process.arch`. */
  hostArchitecture?: string;
  /** A definition already on record: its `integrations.connectors`, unused here, may contain an
   * entry of a type this release does not know (see `StoredProjectDefinitionSchema`). */
  project: StoredProjectDefinition;
  creationIdentity?: string;
  materializer?: RepositoryMaterializer;
  credentialProvider?: RepositoryCredentialProvider;
  commandRunner?: PreparationCommandRunner;
  /** SECRETS: the project secrets that person-written setup lines name (project-secrets.ts). Absent: a command that names one does not run. */
  projectSecrets?: ProjectSecretsInjection;
  /** Test services (Prove, a candidate check): the plan's dependencies start for this preparation, its readiness test checks run sealed, and the usage record goes to `onUsageRecord`. Absent: today's preparation. */
  testServices?: PrepareTestServices;
  devcontainerCli?: DevcontainerCli;
  /**
   * Where setup and readiness commands run in a project without a devcontainer: the task sandbox (R56), started when the
   * first command runs and removed when preparation ends, or the local shell. Default: chosen from the worker's
   * environment, which is always the sandbox on EC2.
   */
  taskShell?: TaskShellSelection;
  /** Where preparation reports what it does not fail on. Messages arrive redacted. Default: the worker's log. */
  onDiagnostic?: (message: string) => void;
  /** Where the preparation tells the customer, in plain words, what a long wait is for (a first package download before setup). The task page's progress line; absent (a test, a laptop): nothing is sent. Messages are fixed words that name no secret. */
  onProgress?: (message: string) => void;
  /** P1: the default-branch head the broker read for each repository (a setup run). The preparation is refused if a repository's own resolution is not exactly its pin, or it has none. */
  pins?: ReadonlyArray<{ repository: string; commit: string }>;
  /** Internal worker-only trust anchor for the fixed top-level verifier backing directory. */
  trustedRuntimeBackingOwner?: Readonly<{ uid: number; gid: number }>;
  /** Where a virtual environment's interpreter links may point (see workspace-links.ts). Default: /usr/bin, /usr/local/bin and uv's managed Pythons, from the environment. */
  venvLinkPolicy?: VenvLinkPolicy;
  /**
   * Pull request heads an agent-step run looks at (Plan 3, Task 22): after a repository is cloned, each of its heads is fetched with the repository's read
   * credential and the first is checked out detached at exactly `headSha` (a head that has moved since the run started fails the preparation: a review
   * never looks at the wrong commit). The run's steps only ever read.
   */
  checkout?: ReadonlyArray<{ repository: string; pullRequest: number; headSha: string }>;
  /**
   * PV2: a task's workspace made again after its volume was released (the invocation's `resumeAt`). Each named repository is cloned and checked out at its pin first (the base the manifest records as `resolvedCommit`, so the
   * original-code reads stay at the base), then the task's recorded pull request head is fetched by its sha and checked out detached, and the preparation fails unless the checked-out tree is exactly `headTreeSha`. A step after
   * the resume (a feedback review, a fix) then works on the code the pull request holds; a head that cannot be fetched or holds another tree never leaves the workspace at the base in its place.
   */
  resumeAt?: ReadonlyArray<{ repository: string; pullRequest: number; headSha: string; headTreeSha: string }> | undefined;
  /**
   * An agent-step run's preparation (Plan 3 final fix wave, runs I-2): clone and checkout only. The repository's own code is not run: no devcontainer,
   * no `project.setup` command and no readiness command, because the checkout may be a contributor's pull request head and the agent's steps only read.
   * The manifest is complete after the checkout, so a head that breaks the project's build can still be reviewed.
   */
  readOnly?: boolean;
  /**
   * W-PREP: best effort, for a task's own start (the invocation's `setupMode: "best_effort"`). A failed setup step stops the remaining setup steps and skips the readiness commands; failed readiness commands are
   * recorded and only the passing ones are kept as passed; the manifest is complete and `setupOutcome` says what happened, instead of the preparation throwing. The project's setup gets `budgetSeconds` in all
   * (default 600, the owner's decision: a stuck install waits that long and then the task goes on, the outcome saying it timed out). A registry token the guard found (or a guard that could not finish) wipes the workspace and the preparation goes on from a fresh clone with no private
   * package install and a note (`registryCheck`); a token file or container that cannot be removed, a sandbox that cannot be removed and a link out of the workspace stay fatal. Absent = strict (the setup check). Ignored for a read-only preparation, which runs none of the project's commands. `now` is for tests.
   */
  bestEffort?: BestEffortOptions;
  /**
   * PC (Composer package cache): fills and restores the machine's dependency store for the repositories whose stack needs it (dependency-warm.ts) just before the setup steps, outside the setup's clock. Default: the worker's own, which runs
   * only in a task sandbox and only when the project has setup steps; a failure is one diagnostic and the setup runs as before. A test gives its own.
   */
  warmDependencies?: typeof warmTaskDependenciesIn;
  /** PC2: the operation's `package-cache` callback: the warm-up fills the store from the project's package cache on a local miss (dependency-cache-remote.ts). Absent: no package cache. */
  packageCache?: PackageCacheCallback | undefined;
  /**
   * START: split the preparation in two. `clone` clones (and the meta repository) and stops, leaving the manifest complete with `installPending` so the reading steps can start at once; `install` finishes it
   * (private install step, setup steps, readiness commands) on that manifest. Absent = one pass, which also finishes a manifest left `installPending`. Best effort only, and never with a dev container (it must exist
   * before any step runs): either combination throws.
   */
  phase?: "clone" | "install";
  /**
   * Meta repo lane A3: the project's meta repository, which the project's own repositories no longer list. It is cloned like the others (same credential exchange and retries), then only
   * the listed knowledge paths are materialized, read-only, at the default branch's head. The preparation fails if it cannot: a task never runs without the team's rules.
   */
  meta?: PrepareMeta;
  /** Tests only: where a pull request head is fetched from (the repository's own URL by default; a fixture is not an HTTPS URL a project may name). */
  pullRequestRemote?: (repository: StoredProjectDefinition["repositories"][number]) => string;
  /** Tests only: how the credentialed pull request fetch runs Git (the real Git by default). */
  gitRunner?: CredentialedGitRunner;
  /**
   * N9 (INTG2): the project's private package registries. For the setup and readiness commands only, each registry's short-lived token is asked of the broker, its config is written
   * outside every repository, and every command's output is scrubbed for the tokens; the config is removed when the preparation ends (registry-config.ts). Sent only to a worker that lists
   * `prepare.registries.v1`; a project with a devcontainer is refused (the config folder is not mounted there).
   */
  registries?: readonly PrepareRegistry[];
  /** The broker sent no company registries because it could not read the company's package token settings (payload `registriesWithheld`). */
  registriesWithheld?: true;
  registryCredentialProvider?: RegistryCredentialProvider;
  /**
   * Private packages P2a: the install step (private-install.ts). The company's registries (GitHub Packages) in `registries` are installed by it, in a Rovara container with scripts off, BEFORE any devcontainer, test service, setup
   * command or sandbox; the project's commands never see the token. Absent (a laptop, a test): the step does not run.
   */
  privateInstall?: PrivateInstallOptions;
  /** Set only by `prepareWithoutRegistry`: this run replaces one stopped by the registry-token check, and records why (the manifest's `registryCheck`). Never given by a caller. */
  registryCheckSkipped?: PrivateInstallSkip;
  /** The waits and log of the "Repository not found" retry (see `retryRepositoryNotFound`); tests replace them. */
  cloneRetry?: CloneRetryOptions;
  /**
   * Setup and test health SH23: the project's saved environment (an image of the repositories with their dependency folders, pulled by digest). Each repository tries it first and any failure clones fresh
   * and reports the failed step (saved-env/use.ts). Sent only to a worker that lists the saved environment feature (SH25).
   */
  savedEnv?: SavedEnvUseOptions;
}

export interface CloneRetryOptions {
  /** Waits before each retry; there are as many retries as waits. Default 2 s, then 5 s. */
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

const CLONE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
/** GitHub installation tokens last one hour: one this old is asked for again before a retry (the retries wait seconds, so this is the exception). */
const CREDENTIAL_REFRESH_AFTER_MS = 55 * 60_000;

/** Git's answer when GitHub refuses a repository (or, for a few seconds after it is issued, a new token): `remote: Repository not found.` */
function isRepositoryNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { message, stderr } = error as { message?: unknown; stderr?: unknown };
  return [message, stderr].some((text) => typeof text === "string" && /Repository not found/i.test(text));
}

/** A repository's credential and when it was obtained, so a retry can reuse it and ask again only when it is nearly out of date. */
interface CredentialSession {
  credential: RepositoryCloneCredential;
  /** Runs a clone or fetch; when Git says "Repository not found" (only then) it is run again after each wait, and the last error is thrown as before. */
  retrying: <T>(operation: () => Promise<T>) => Promise<T>;
}

function credentialSession(options: PrepareWorkspaceOptions, repository: { name: string }, first: RepositoryCloneCredential, ask: () => Promise<RepositoryCloneCredential>): CredentialSession {
  const retry = options.cloneRetry ?? {};
  const delays = retry.delaysMs ?? CLONE_RETRY_DELAYS_MS;
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }));
  const now = retry.now ?? Date.now;
  const log = retry.log ?? ((event: Record<string, unknown>) => { console.log(JSON.stringify({ component: "worker", ...event })); });
  let obtainedAt = now();
  const session: CredentialSession = {
    credential: first,
    async retrying(operation) {
      let failure: unknown;
      try {
        return await operation();
      } catch (error) {
        failure = error;
      }
      for (const [index, delayMs] of delays.entries()) {
        if (!isRepositoryNotFound(failure)) break;
        await sleep(delayMs);
        if (now() - obtainedAt >= CREDENTIAL_REFRESH_AFTER_MS) {
          try { session.credential = await ask(); obtainedAt = now(); } catch { /* keep the credential held; the retry reports Git's own answer */ }
        }
        try {
          const result = await operation();
          log({ event: "workspace.clone_retry", repository: repository.name, attempt: index + 1, delayMs, outcome: "succeeded" });
          return result;
        } catch (error) {
          failure = error;
          log({ event: "workspace.clone_retry", repository: repository.name, attempt: index + 1, delayMs, outcome: isRepositoryNotFound(error) ? "repository_not_found" : "failed" });
        }
      }
      throw failure;
    },
  };
  return session;
}

/**
 * Prepares the workspace. With a saved environment, a failure AFTER it was used (the checkout over the seed, or the project's setup and readiness over its dependencies) is not the end: the workspace is wiped,
 * the failed step is reported (`onFallback("checkout" | "setup")`), and the preparation runs once more WITHOUT the saved environment, as it always did. A failure of that second run is the real one.
 */
export async function prepareWorkspace(options: PrepareWorkspaceOptions): Promise<PreparationManifest> {
  // A command of an earlier task that could not be confirmed stopped may still be writing this workspace: nothing is prepared in it until it is reset (workspace-quarantine.ts).
  await assertWorkspaceReset(options.rootPath);
  // W-PREP: one setup budget for the whole prepare, so a saved-environment fallback does not get a second 600 s.
  if (options.bestEffort !== undefined && options.bestEffort.budget === undefined) options = { ...options, bestEffort: { ...options.bestEffort, budget: new SetupBudget(options.bestEffort) } };
  assertPhaseAllowed(options.phase, { bestEffort: options.bestEffort !== undefined, readOnly: options.readOnly === true, devcontainer: StoredProjectDefinitionSchema.parse(options.project).devcontainer !== undefined, savedEnv: options.savedEnv !== undefined });
  if (options.phase === "clone") return prepareClonePhase(options);
  try {
    return await prepareWithSavedEnv(options);
  } catch (error) {
    const skip = registrySkipOf(error, options);
    if (skip === undefined) throw error;
    return prepareWithoutRegistry(options, skip);
  }
}

/**
 * The registry-token check stopped this preparation and the workspace is tainted. Setup never stops a task (owner, 2026-12-06): when the stop is one the preparation may go on after (the check found a token, could not finish, or the
 * install changed a repository's history: `RegistryTokenLeakError.skip`), the caller wipes the workspace, clones again and goes on WITHOUT the private-registry install. Never for a project secret, a token file or container that could
 * not be removed, a rebuild of the project's saved image (it would save an image with no private packages), or anything unknown: those stop the preparation as before.
 */
function registrySkipOf(error: unknown, options: PrepareWorkspaceOptions): PrivateInstallSkip | undefined {
  if (!(error instanceof RegistryTokenLeakError) || error instanceof ProjectSecretLeakError) return undefined;
  return options.privateInstall?.savedEnvBuild === true ? undefined : error.skip;
}

/**
 * Safety is unchanged: the tainted workspace is wiped, never reused, and its issued-token hashes stay in the worker's private state. What changes is what happens next: a fresh clone is prepared with no registry session and no
 * private-install step, so no token is issued for this attempt and nothing can leave one. The reason (fixed codes and counts) goes on the manifest, which the result, the task page and a Get ready row read.
 */
async function prepareWithoutRegistry(options: PrepareWorkspaceOptions, skip: PrivateInstallSkip): Promise<PreparationManifest> {
  const root = await realpath(resolve(options.rootPath));
  // A workspace that cannot be wiped stops the preparation (its manifest is tainted, so nothing reuses it either).
  await wipeWorkspaceForTaint(root);
  await rm(resolve(root, MANIFEST_PATH), { force: true });
  const { registries: _registries, registryCredentialProvider: _provider, privateInstall: _privateInstall, savedEnv: _savedEnv, ...rest } = options;
  void _registries; void _provider; void _privateInstall; void _savedEnv;
  (options.onDiagnostic ?? logPreparationDiagnostic)(`the registry token check stopped the preparation (${skip.reason}); the workspace was removed and is set up again with no private package install`);
  // The seed run may have used the setup budget before it stopped: the fresh run gets the same floor a saved-environment fallback does.
  options.bestEffort?.budget?.ensureFloor(FRESH_RUN_FLOOR_SECONDS);
  try {
    return await prepareWorkspaceOnce({ ...rest, registryCheckSkipped: skip });
  } catch (error) {
    // A strict preparation (the setup check) still fails on the project's own step; the person is told the private package install was skipped too, so a step that needed those packages is not a mystery. A new leak is never recovered twice.
    if (error instanceof Error && !(error instanceof RegistryTokenLeakError)) error.message = `${error.message}. ${privateInstallSkipNote(skip)}`;
    throw error;
  }
}

async function prepareWithSavedEnv(options: PrepareWorkspaceOptions): Promise<PreparationManifest> {
  if (options.savedEnv === undefined) return prepareWorkspaceOnce(options);
  try {
    return await prepareWorkspaceOnce(options);
  } catch (error) {
    if (!(error instanceof SeededPreparationFailure)) throw error;
    const root = await realpath(resolve(options.rootPath));
    await wipeWorkspaceForTaint(root);
    await rm(resolve(root, MANIFEST_PATH), { force: true });
    const { savedEnv: _used, ...rest } = options;
    void _used;
    // W-PREP: the fresh run is given a floor even when the seed run used up the setup budget (else a stale image would never be reported), and its outcome says the saved image failed.
    options.bestEffort?.budget?.ensureFloor(FRESH_RUN_FLOOR_SECONDS);
    const withoutSavedEnv: PrepareWorkspaceOptions = options.bestEffort === undefined ? rest : { ...rest, bestEffort: { ...options.bestEffort, savedImageFailed: true } };
    // Reported only when the fresh run SUCCEEDS: if it fails too, the fault is the project's, not the image's, and the image must not be marked stale (no rebuild storm).
    const manifest = await prepareWorkspaceOnce(withoutSavedEnv);
    // W-PREP: a fresh best-effort run that could not set up either (or whose tests fail) completes, but then the fault is the project's, not the image's: nothing is reported, so the image is not marked stale (no rebuild storm).
    if (manifest.setupOutcome !== undefined && manifest.setupOutcome.setup !== "ok") return manifest;
    (options.savedEnv.onDiagnostic ?? options.onDiagnostic ?? logPreparationDiagnostic)(`fresh setup (saved environment failed at ${error.step})`);
    options.savedEnv.onFallback?.(error.step);
    return manifest;
  }
}

/**
 * START: the clone phase is the read-only preparation (clone and meta repository, no dev container, no setup step, no readiness command, no sandbox), marked `installPending` unless the install already ran
 * (a best-effort install always leaves a `setupOutcome`), so the reading steps can start at once and the install phase finishes the same manifest.
 */
async function prepareClonePhase(options: PrepareWorkspaceOptions): Promise<PreparationManifest> {
  // The clone phase is only a clone: no registry token is fetched or written, no private install, no test service (the install phase has its own grant and runs them).
  const { phase: _phase, registries: _registries, registryCredentialProvider: _provider, privateInstall: _privateInstall, testServices: _testServices, ...rest } = options;
  void _phase; void _registries; void _provider; void _privateInstall; void _testServices;
  const manifest = await prepareWorkspaceOnce({ ...rest, readOnly: true });
  return clonePhaseLeavesPending(manifest) ? writeManifest(resolve(options.rootPath), { ...manifest, installPending: true }) : manifest;
}

/** A preparation that failed after the saved environment had been used: the caller starts over without it. */
class SeededPreparationFailure extends Error {
  constructor(readonly step: "checkout" | "setup", readonly original: unknown) { super(original instanceof Error ? original.message : "workspace preparation failed"); }
}

/** The private install step's `registriesWithheld` flag, present only when the broker withheld the company's registries. */
function withheldFlag(options: PrepareWorkspaceOptions): { registriesWithheld?: true } {
  return options.registriesWithheld === true ? { registriesWithheld: true } : {};
}

async function prepareWorkspaceOnce(options: PrepareWorkspaceOptions): Promise<PreparationManifest> {
  const project = StoredProjectDefinitionSchema.parse(options.project);
  const rootPath = resolve(options.rootPath);
  await mkdir(rootPath, { recursive: true });
  const canonicalRoot = await realpath(rootPath);
  const savedEnv = options.savedEnv === undefined ? undefined : savedEnvMaterializer({ ...options.savedEnv, workspaceRoot: canonicalRoot, onDiagnostic: options.savedEnv.onDiagnostic ?? options.onDiagnostic ?? logPreparationDiagnostic }, project.repositories, options.materializer ?? cloneRepository);
  const materializer = savedEnv ?? options.materializer ?? cloneRepository;
  const readOnly = options.readOnly === true;
  const target = readOnly ? undefined : devcontainerTarget(canonicalRoot, project);
  const runtimeBackingPath = options.trustedRuntimeBackingOwner === undefined
    ? undefined
    : resolve(canonicalRoot, RUNTIME_BACKING_DIRECTORY);
  // The company's registries (GitHub Packages) are the install step's; the rest (CodeArtifact) keep the project-command path of N9.
  const { company: companyRegistries, others: projectRegistries } = splitRegistries(options.registries);
  if (projectRegistries.length > 0 && target !== undefined) {
    throw new Error("a project with a devcontainer cannot use private package registries yet");
  }
  assertNoSecretsWithDevcontainer(target !== undefined, project.setup);
  if (projectRegistries.length > 0 && options.registryCredentialProvider === undefined) {
    throw new Error("package registries need the broker's credential exchange");
  }
  const devcontainerCli = target === undefined ? undefined : options.devcontainerCli ?? createDevcontainerCli();
  // With a devcontainer, setup and readiness run in it, like the agent's shell; without one, in the task sandbox (R56).
  const sandbox = readOnly || options.commandRunner !== undefined || (target !== undefined && devcontainerCli !== undefined)
    ? undefined
    : taskSandboxFor(options.taskShell ?? taskShellSelection(), { rootPath: canonicalRoot, taskId: options.creationIdentity ?? randomUUID() });
  const commandRunner = options.commandRunner
    ?? (target !== undefined && devcontainerCli !== undefined
      ? (command: ProjectCommand, _index: number, _root: string, session?: ShellSession) => runDevcontainerCommand(devcontainerCli, target, command, undefined, session)
      : sandbox !== undefined
        ? (command: ProjectCommand, _index: number, _root: string, session?: ShellSession) => executionFor(SANDBOX_TARGET, { sandbox }).runCommand(command, undefined, session)
        : (command: ProjectCommand, index: number, root: string) => runProjectCommand(command, index, root, undefined, true));
  // A crashed preparation may have left a registry config (and a token) behind: removed before anything else runs.
  await removeLeftoverRegistryConfigs(canonicalRoot);
  let registrySession: RegistrySession | undefined;
  /** Set when the registry-token check stopped this run in a way the preparation may go on after (`RegistryTokenLeakError.skip`). */
  let stoppedByCheck: RegistryTokenLeakError | undefined;
  const secrets = projectSecretsOrNone(options.projectSecrets);
  let services: PrepareServices | undefined;
  const hostArchitecture = options.hostArchitecture ?? process.arch;
  let manifest = await loadOrCreateManifest(
    canonicalRoot,
    project,
    options.creationIdentity ?? "agentx-worker",
    hostArchitecture,
  );
  // N9: a tainted workspace is never resumed. Everything the project's code made is removed, and this attempt starts from a fresh clone and a fresh manifest.
  // The same for a workspace another kind of machine prepared: its native modules do not run here, so it is removed and prepared again, once.
  if (manifest.tainted === true || workspaceArchitectureMismatch(manifest, hostArchitecture)) {
    await wipeWorkspaceForTaint(canonicalRoot);
    await rm(resolve(canonicalRoot, MANIFEST_PATH), { force: true });
    manifest = await loadOrCreateManifest(canonicalRoot, project, options.creationIdentity ?? "agentx-worker", hostArchitecture);
  }

  // A finished workspace is reused as it is, so the meta repository it holds must be the one asked for now (a task never reads a commit the broker did not pin for it).
  if (options.meta !== undefined && manifest.complete) {
    if (manifest.meta === undefined) throw new Error("the workspace was prepared without the meta repository");
    if (manifest.meta.resolvedCommit !== options.meta.commit) throw new Error("the workspace holds the meta repository at another commit than the one asked for");
  }
  // P1: a finished workspace is reused as it is only if it holds each repository at the commit the broker pinned for this preparation (not only by relying on the broker having asked for a new one).
  if (options.pins !== undefined && manifest.complete) {
    for (const repository of project.repositories) {
      const held = manifest.repositories.find((entry) => entry.name === repository.name);
      if (held === undefined || options.pins.find((pin) => pin.repository === repository.name)?.commit !== held.resolvedCommit) throw new Error(`the workspace holds ${repository.name} at another commit than the control plane pinned; try again`);
    }
  }
  // Strict stays strict: a workspace a best-effort preparation finished although the project's setup did not is never reused by a strict one (it would read as a prepared environment).
  if (manifest.complete && options.bestEffort === undefined && manifest.setupOutcome !== undefined && manifest.setupOutcome.setup !== "ok") {
    throw new Error("this workspace was prepared in best effort and the project's setup did not finish; a strict preparation will not reuse it");
  }
  // PV2: a finished workspace is reused for a resume only if it holds each named repository at the recorded pull request head, with its tree (never a workspace left at the base or moved off the head).
  await assertResumedAt(canonicalRoot, manifest, options.resumeAt);
  // START: a manifest the clone phase left `installPending` is finished here, unless this call is the clone phase again (then it is already done).
  if (isPrepared(manifest, options.phase)) {
    await assertContainedSymlinks(canonicalRoot, canonicalRoot, options.trustedRuntimeBackingOwner, options.venvLinkPolicy);
    return manifest;
  }

  manifest = await settleRegistryCheck(canonicalRoot, manifest, options, { project: projectRegistries.length, company: companyRegistries.length });
  // HOME-CACHES S-5: a preparation that is about to run its setup (online, so the cache refills) first drops an oversized cache, or any cache when the volume is nearly full. Never after a setup step ran: a venv may point into it.
  if (manifest.completedSetupSteps.length === 0) await pruneHomeCache(canonicalRoot, { log: (event) => { (options.onDiagnostic ?? logPreparationDiagnostic)(`home cache dropped (${String(event["reason"])})`); } });
  try {
    // N9: the registries' tokens exist from here to the end of this preparation, for the setup and readiness commands only. They are asked for FIRST: the repository grant
    // that authorizes the request lives 15 minutes from the invocation, and a slow clone must not outlast it. No token reaches a clone, which runs none of the project's code.
    if (projectRegistries.length > 0) {
      registrySession = await openRegistrySession({
        rootPath: canonicalRoot,
        registries: projectRegistries,
        provider: options.registryCredentialProvider!,
        onDiagnostic: options.onDiagnostic ?? logPreparationDiagnostic,
      });
    }
    const registryRun: PreparationCommandRunner = registrySession === undefined ? commandRunner : registrySession.wrap(commandRunner);
    // SECRETS: a command that names project secrets gets them in its own environment for its one run, and its output is redacted; with no way to get them it does not run.
    const run: PreparationCommandRunner = secrets.wrap(registryRun);

    for (const repository of project.repositories) {
      if (manifest.repositories.some((entry) => entry.name === repository.name)) continue;
      const destination = containedPath(canonicalRoot, repository.path);
      assertRepositoryPathDoesNotOverlapRuntimeBacking(destination, runtimeBackingPath);
      const existing = await pathKind(destination);
      const askCredential = async (): Promise<RepositoryCloneCredential> => await options.credentialProvider?.(repository) ?? {};
      let session = credentialSession(options, repository, {}, askCredential);
      if (existing === "missing") {
        await mkdir(resolve(destination, ".."), { recursive: true });
        session = credentialSession(options, repository, await askCredential(), askCredential);
        await session.retrying(() => materializer(repository, destination, session.credential));
      } else {
        if (existing !== "directory" || (await pathKind(resolve(destination, ".git"))) === "missing") {
          throw new Error(`repository path already exists and is not a Git checkout: ${repository.path}`);
        }
      }
      const pinRemote = options.pullRequestRemote?.(repository) ?? repository.url;
      const resolvedCommit = await pinnedOrHead(destination, repository, options.pins, {
        diagnostic: (message) => (options.onDiagnostic ?? logPreparationDiagnostic)(message),
        fetch: async (fetchOptions, refspec) => {
          assertCredentialFreeRemote(pinRemote);
          // The repository's own address with the clone's credential, like every other network call of the worker (a hardened Git ignores the clone's `origin`).
          const args = ["fetch", ...fetchOptions, "--", pinRemote, ...(refspec === undefined ? [] : [refspec])];
          await session.retrying(() => runGitWithCredential({ directory: destination, args, cwd: destination, credential: session.credential, timeout: 300_000, maxBuffer: MAX_COMMAND_OUTPUT_BYTES, ...(options.gitRunner === undefined ? {} : { run: options.gitRunner }) }));
        },
      });
      const head = await gitHead(destination);
      let checkedOut: { pullRequest: number; headSha: string } | undefined;
      // PV2: a resume that stopped after its checkout and before the manifest was written: the checkout is the recorded head, and its tree is checked again.
      const resumedEarlier = await resumedCheckoutAt(destination, head, existing, options.resumeAt, repository.name);
      if (existing === "missing") {
        await checkoutResolvedCommit(destination, resolvedCommit);
        checkedOut = await checkoutHeadsAfterClone(destination, options.pullRequestRemote?.(repository) ?? repository.url, repository.name, options, session);
      } else if (resumedEarlier !== undefined) {
        checkedOut = resumedEarlier;
      } else if (head !== resolvedCommit) {
        throw new Error(
          `unrecorded checkout at ${repository.path} has HEAD ${head}; refusing to reset it`,
        );
      }
      await assertContainedSymlinks(canonicalRoot, canonicalRoot, options.trustedRuntimeBackingOwner, options.venvLinkPolicy);
      const now = new Date().toISOString();
      manifest.repositories.push({
        name: repository.name,
        path: repository.path,
        defaultBranch: repository.defaultBranch,
        resolvedCommit,
        resolvedAt: now,
        completedAt: now,
        ...(checkedOut === undefined ? {} : { checkedOut }),
      });
      manifest = await writeManifest(canonicalRoot, withoutFailure(manifest));
    }

    // The broker names the commit (`meta.commit`); a workspace prepared earlier at another one is not reused, so a task never reads a commit the broker did not pin for it.
    if (options.meta !== undefined && manifest.meta !== undefined && manifest.meta.resolvedCommit !== options.meta.commit) {
      throw new Error("the workspace holds the meta repository at another commit than the one asked for");
    }
    if (options.meta !== undefined && manifest.meta === undefined) {
      manifest = await writeManifest(canonicalRoot, withoutFailure({ ...manifest, meta: await prepareMetaRepository(canonicalRoot, options.meta, options, materializer, runtimeBackingPath) }));
    }

    // Private packages P2a: the install container, after the clone and the meta repository and before anything of the repository runs (a devcontainer, test services, a setup or readiness command, any sandbox).
    manifest = await writeManifest(canonicalRoot, withoutFailure({
      ...manifest,
      ...await runPrivateInstallStep({ options: options.privateInstall, readOnly, rootPath: canonicalRoot, repositories: project.repositories, registries: companyRegistries, ...withheldFlag(options), hasDevcontainer: target !== undefined, previous: manifest.privateInstall, onDiagnostic: options.onDiagnostic ?? logPreparationDiagnostic }),
    }));

    if (readOnly) {
      // Nothing of the repository runs: the checkout is all an agent step reads.
      manifest = await writeManifest(canonicalRoot, withoutFailure({ ...manifest, readinessResults: [], complete: true }));
      return manifest;
    }

    if (target !== undefined && devcontainerCli !== undefined && project.devcontainer !== undefined) {
      // Also on a resumed preparation: a new instance starts with the containers stopped.
      const started = await ensureDevcontainer(devcontainerCli, target);
      manifest = await writeManifest(canonicalRoot, withoutFailure({
        ...manifest,
        devcontainer: {
          repository: project.devcontainer.repository,
          configPath: relative(canonicalRoot, target.configPath),
          containerId: started.containerId,
          ...(started.remoteWorkspaceFolder ? { containerWorkspaceFolder: started.remoteWorkspaceFolder } : {}),
          startedAt: new Date().toISOString(),
        },
      }));
    }

    services = await startPrepareTestServices({ options: options.testServices, sandbox, devcontainer: target !== undefined, operationId: options.creationIdentity ?? "agentx-worker", rootPath: canonicalRoot, repositoryPaths: project.repositories.map((repository) => resolve(canonicalRoot, repository.path)) });
    // PC: before the setup's clock starts, a repository whose packages are slow to install cold (Composer, from git source) gets them from the machine's dependency store (made by the trusted prefetch on a miss) into its workspace cache; then the
    // project's own setup line runs as it always did and resumes from it. Only on a first try of the setup (a resumed one keeps its own cache), never with a dev container, and never able to fail the preparation.
    await warmBeforeSetup({ options, sandbox, devcontainer: target !== undefined, setupSteps: project.setup.length, canonicalRoot, manifest });
    // SETUP-L9-SHELL: the setup commands are one GROUP, and their shell lines share one shell session (shell-session.ts). A resumed preparation cannot skip the steps it had finished when a line is a shell line: what they
    // left in the shell (an activated virtual environment, a directory) is gone with the container, so the group starts again from its first line.
    // What already differs from the checkout when the setup begins (a reading step ran before it) is not the install's (install-baseline.ts).
    const stateBeforeSetup = await stateBeforeInstall(savedEnv?.used() === true, canonicalRoot, project.repositories.map((repository) => repository.path));
    const setupSession = newShellSession({ limitSeconds: groupLimitSeconds(project.setup) });
    if (project.setup.some((command) => shellLineOf(command) !== undefined) && manifest.completedSetupSteps.length > 0) {
      manifest.completedSetupSteps = [];
      manifest = await writeManifest(canonicalRoot, withoutFailure(manifest));
    }
    // W-PREP: in best effort a failed setup step ends the setup (the rest depends on it) and is recorded; the time the setup may take in all is capped (prepare-best-effort.ts).
    const budget = options.bestEffort === undefined ? undefined : options.bestEffort.budget ?? new SetupBudget(options.bestEffort);
    let setupFailure: SetupOutcomeFailure | undefined;
    let stateRemoved = true;
    try {
      ({ manifest, failure: setupFailure } = await runSetupSteps({ project, canonicalRoot, manifest, run, session: setupSession, budget, options }));
    } finally {
      stateRemoved = await closeShellSession(setupSession);
    }
    assertSetupLeftNoSecret(secrets, stateRemoved);
    // The test commands are the second group: their own shell session, started clean (a test line that needs the virtual environment activates it itself, or on an earlier test line). After a failed setup in best
    // effort they are not run: they depend on the install.
    const readiness = setupFailure === undefined ? await runReadiness({ project, canonicalRoot, run, services }) : undefined;
    // The readiness runner turns an error into a result; a leak found by a check's scan is thrown here instead.
    const leak = firstLeak(registrySession, secrets);
    if (leak !== undefined) throw leak;
    // VL-1: a readiness command runs code of the repository's as well, after the last check of the setup steps. A link it left to somewhere outside the workspace is refused here,
    // before anything is recorded as the result (a failed readiness included), and before the check history under `.agentx` is written.
    // S4-L2: and made after the sandbox is gone, so a process a readiness command left running cannot make a link after the check. The test-services record is taken first and the sandbox removed
    // (both are safe to do again, as the end of this function does). A devcontainer outlives the preparation: what is read from this workspace later must not follow links either.
    await services?.finish();
    // A sandbox that could not be removed may still run a readiness command's background process, so the check below would prove nothing: the preparation is not complete (the manifest says so).
    if (await sandbox?.dispose() === false) throw new Error("the task sandbox could not be removed after the readiness commands, so the workspace was not checked for links and is not complete");
    // SECRETS (round 3, R2): a process that shed the sweep's marker could still write the value after the last command's search; the sandbox is gone now, so one last search of the workspace closes that.
    await secrets.finalCheck(canonicalRoot);
    // Best effort (owner, 2026-12-06: setup never stops a task): a link out of the workspace that a setup step or a readiness command left is removed here, not refused, and only here: the sandbox is gone (just above), so no
    // process of the repository's can swap a folder on the link's path between the check and the removal. A devcontainer outlives the preparation, so with one the link is refused as before.
    if (budget !== undefined && target === undefined) await removeEscapingLinks(canonicalRoot, options);
    else await assertContainedSymlinks(canonicalRoot, canonicalRoot, options.trustedRuntimeBackingOwner, options.venvLinkPolicy);
    // Everything the install, the setup steps and the readiness commands left in the files is Rovara's own, not the task's change: record it now, so a snapshot of the task's change leaves it out (install-baseline.ts).
    const installLeftOut = leftOutOutcomeOf(project.repositories, await recordInstallBaseline(canonicalRoot, project.repositories.map((repository) => repository.path), options.onDiagnostic ?? logPreparationDiagnostic, { before: stateBeforeSetup }));
    const lockfileRule = await lockfileRuleApplies(canonicalRoot);
    if (budget !== undefined) {
      // After the saved environment was used, a failure may be the image's: the preparation is reported to start over fresh (`prepareWorkspace`), and only that fresh run's outcome is recorded.
      if (savedEnv?.used() === true && (setupFailure !== undefined || readiness?.ready === false)) throw new Error(setupFailure?.summary ?? "a readiness check failed on the saved environment");
      return completeBestEffort({ canonicalRoot, project, manifest, setupFailure, readiness, savedImageFailed: options.bestEffort?.savedImageFailed, installLeftOut, lockfileRule, phase: options.phase, onDiagnostic: options.onDiagnostic ?? logPreparationDiagnostic });
    }
    // Strict: the readiness commands ran (no setup step failed, or this would have thrown above).
    const strictReadiness = readiness!;
    const readinessFailure = strictReadiness.ready ? undefined : describeReadinessFailure(project.readiness, strictReadiness.results);
    // Spec 051 Ruling M: before the workspace is READY, so a task never plans from an outcome this preparation replaced.
    if (strictReadiness.ready) await resetCheckHistory(canonicalRoot, project.readiness, options.onDiagnostic ?? logPreparationDiagnostic);
    const readinessManifest: PreparationManifest = {
      ...manifest,
      readinessResults: strictReadiness.results,
      readinessCommandKeys: project.readiness.map(projectCheckKey),
      complete: strictReadiness.ready,
      ...(readinessFailure !== undefined ? { failure: readinessFailure } : {}),
    };
    manifest = await writeManifest(
      canonicalRoot,
      withoutInstallPending(strictReadiness.ready ? withoutFailure(readinessManifest) : readinessManifest),
    );
    if (readinessFailure !== undefined) throw new Error(readinessFailure);
    return manifest;
  } catch (error) {
    const message = error instanceof Error ? error.message : "workspace preparation failed";
    // The manifest is on the workspace disk: a clone, Git or devcontainer error can carry a secret (#170).
    // A leaked registry token taints the workspace: it is not resumed. `prepareWorkspace` then wipes it and goes on from a fresh clone with no registry (`prepareWithoutRegistry`); a stop it does not go on after (a token file that could not be removed) is thrown as before.
    stoppedByCheck = skippableStop(error);
    await writeManifest(canonicalRoot, { ...manifest, complete: false, ...(error instanceof RegistryTokenLeakError ? { tainted: true } : {}), failure: secrets.scrub(registrySession === undefined ? redactText(message) : registrySession.scrub(redactText(message))) });
    // After the saved environment was used, a failure to check out or to set up is reported to the caller, who wipes and starts over without it (`prepareWorkspace`). A leaked token is never retried.
    if (savedEnv?.used() === true && !(error instanceof RegistryTokenLeakError)) throw new SeededPreparationFailure(manifest.repositories.length < project.repositories.length ? "checkout" : "setup", error);
    throw error;
  } finally {
    // The registries' config first: nothing that fails after it can leave a token on the disk. A config that cannot be removed fails the preparation and taints the workspace (S2).
    let removalFailure: unknown;
    await services?.finish();
    try { await registrySession?.dispose(); } catch (disposeError) { removalFailure = disposeError; }
    await savedEnv?.dispose();
    const sandboxGone = await sandbox?.dispose();
    // A sandbox that may still run could write a token into the fresh clone `prepareWorkspace` would make next: the stop the preparation may go on after becomes the one it may not (fail closed), as for any other container.
    removalFailure ??= sandboxLeftAfter(stoppedByCheck, sandboxGone);
    // SECRETS (round 3b): a failed preparation gets the same last search (no-op when the success path already made it): a leak taints the workspace like a registry token's.
    removalFailure ??= await lateSecretLeak(secrets, canonicalRoot);
    if (removalFailure !== undefined) {
      await writeManifest(canonicalRoot, { ...manifest, complete: false, tainted: true, failure: removalFailure instanceof Error ? removalFailure.message : "the package registry config could not be removed" }).catch(() => undefined);
      // Deliberate: a token that could not be removed fails the preparation, whatever the body returned or threw.
      // eslint-disable-next-line no-unsafe-finally
      throw removalFailure instanceof Error ? removalFailure : new RegistryTokenLeakError();
    }
  }
}

/** The stop of the registry-token check that the preparation may go on after (it carries a `skip`), else undefined. */
const skippableStop = (error: unknown): RegistryTokenLeakError | undefined => (error instanceof RegistryTokenLeakError && error.skip !== undefined ? error : undefined);

/** A task sandbox that may still run, after a stop the preparation would go on after: it could write a token into the fresh clone, so that stop is not gone on after (fail closed, like any other container). */
const sandboxLeftAfter = (stop: RegistryTokenLeakError | undefined, sandboxGone: boolean | undefined): RegistryTokenLeakError | undefined =>
  stop !== undefined && sandboxGone === false ? new RegistryTokenLeakError("Rovara could not remove the task sandbox, so the workspace was set aside and will be set up again from a fresh clone") : undefined;

/**
 * PC: the dependency warm-up (dependency-warm.ts) for the repositories the preparation checked out, when it applies (below). Never throws: a failure is one diagnostic and the setup runs as it always did. The task's own sandbox is handed over so the prefetch
 * container blocks the same model names (F4), and `onProgress` tells the customer a first download is under way (F6).
 */
async function warmBeforeSetup(input: { options: PrepareWorkspaceOptions; sandbox: TaskSandbox | undefined; devcontainer: boolean; setupSteps: number; canonicalRoot: string; manifest: PreparationManifest }): Promise<void> {
  const { options, sandbox, canonicalRoot, manifest } = input;
  // Only in a task sandbox (or a test's own warm-up), never with a dev container, only when the project has setup steps, and only on a first try of them (a resumed preparation keeps its own cache).
  if ((sandbox === undefined && options.warmDependencies === undefined) || input.devcontainer || input.setupSteps === 0 || manifest.completedSetupSteps.length > 0) return;
  const say = options.onDiagnostic ?? logPreparationDiagnostic;
  await (options.warmDependencies ?? warmTaskDependenciesIn)({
    shell: options.taskShell ?? taskShellSelection(), rootPath: canonicalRoot, taskId: options.creationIdentity ?? "agentx-worker", log: say, sandbox,
    ...(options.onProgress === undefined ? {} : { progress: options.onProgress }),
    ...(options.packageCache === undefined ? {} : { packageCache: options.packageCache }),
    // The commit the workspace holds: a pull request's head when one was checked out over the resolved commit (its composer.json is the one the setup installs).
    repositories: manifest.repositories.map((entry) => ({ path: entry.path, commit: entry.checkedOut?.headSha ?? entry.resolvedCommit })),
  }).catch((error: unknown) => { say(`the package cache could not be prepared (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}); setup runs as it always did`); });
}

/**
 * The manifest's `registryCheck` (why the private package install was skipped). A run that replaces one the registry-token check stopped records it, before anything else is written (every later write keeps it). A later attempt
 * that will use the registries again (a new operation, not that replacement) tries the private install afresh: the earlier skip no longer describes the workspace once it succeeds, and a new stop records its own.
 */
async function settleRegistryCheck(canonicalRoot: string, manifest: PreparationManifest, options: PrepareWorkspaceOptions, registries: { project: number; company: number }): Promise<PreparationManifest> {
  if (options.registryCheckSkipped !== undefined) return writeManifest(canonicalRoot, { ...manifest, registryCheck: options.registryCheckSkipped });
  // The company's registries go to the install step, so they count only where that step is given.
  const usesRegistries = registries.project > 0 || (registries.company > 0 && options.privateInstall !== undefined);
  if (manifest.registryCheck === undefined || !usesRegistries) return manifest;
  const { registryCheck: _earlier, ...kept } = manifest;
  void _earlier;
  return writeManifest(canonicalRoot, kept);
}

/**
 * SECRETS (M2): the shell's saved state holds every value a line exported; a setup group that held a project secret and could not remove its state file stops the preparation (fail closed), as does a leak the secret
 * guard found.
 */
function assertSetupLeftNoSecret(secrets: ProjectSecretsInjection, stateRemoved: boolean): void {
  if (!stateRemoved && secrets.values().length > 0) throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.state);
  const leak = secrets.leak();
  if (leak !== undefined) throw leak;
}

/**
 * SECRETS (round 3, N1): a project with its own dev container runs setup in the container the agent's shell uses later, whose home, /tmp and private folders persist and are not scanned, so a value a line left there
 * would reach the agent. Like a private package registry, project secrets refuse such a project, before anything runs, in words a person can read.
 */
function assertNoSecretsWithDevcontainer(hasDevcontainer: boolean, setup: ReadonlyArray<Pick<ProjectCommand, "secretNames">>): void {
  if (hasDevcontainer && setup.some((step) => (step.secretNames?.length ?? 0) > 0)) throw new Error(PROJECT_SECRET_WORDS.devcontainer);
}

/** The last search for a project secret (project-secrets.ts `finalCheck`), as the error it found, if any. */
async function lateSecretLeak(secrets: ProjectSecretsInjection, root: string): Promise<unknown> {
  try { await secrets.finalCheck(root); return undefined; } catch (error) { return error; }
}

/** The leak a registry session or the project secrets' guard found, the registry's first. */
const firstLeak = (registrySession: RegistrySession | undefined, secrets: ProjectSecretsInjection): RegistryTokenLeakError | undefined => registrySession?.leak() ?? secrets.leak();

/**
 * Meta repo lane A3: clones the meta repository (once; a resumed preparation finds it recorded) and materializes its knowledge paths. The repository entry is the request's, whose
 * folder must not overlap another repository's or the reserved backing directory, as for any repository.
 */
async function prepareMetaRepository(
  canonicalRoot: string,
  meta: PrepareMeta,
  options: PrepareWorkspaceOptions,
  materializer: RepositoryMaterializer,
  runtimeBackingPath: string | undefined,
): Promise<NonNullable<PreparationManifest["meta"]>> {
  const entry = meta.repository;
  if (options.project.repositories.some((other) => other.name === entry.name || other.path === entry.path || other.path.startsWith(`${entry.path}/`) || entry.path.startsWith(`${other.path}/`))) {
    throw new Error("the meta repository's name or folder is also another repository's");
  }
  const destination = containedPath(canonicalRoot, entry.path);
  assertRepositoryPathDoesNotOverlapRuntimeBacking(destination, runtimeBackingPath);
  const repository = { ...entry } as StoredProjectDefinition["repositories"][number];
  const askCredential = async (): Promise<RepositoryCloneCredential> => await options.credentialProvider?.(repository) ?? {};
  // A folder here is the leftover of an attempt that stopped before the manifest recorded it (the manifest is written after the files are in place): it is ours, contained in the
  // workspace, and read-only knowledge only, so it is removed and cloned again rather than trusted.
  if (await pathKind(destination) !== "missing") await rm(destination, { recursive: true, force: true });
  await mkdir(resolve(destination, ".."), { recursive: true });
  const session = credentialSession(options, repository, await askCredential(), askCredential);
  await session.retrying(() => materializer(repository, destination, session.credential));
  // The commit is the broker's. It must be in the clone and on the default branch (the head the broker read, or an ancestor of the head the clone sees), or nothing is read.
  const head = await resolveDefaultBranch(destination, entry.defaultBranch);
  const commit = meta.commit;
  if (!(await commitIsOnBranch(destination, commit, head))) throw new Error("the meta repository does not hold the commit asked for on its default branch");
  const done = await materializeMetaKnowledge(destination, commit, meta);
  await assertContainedSymlinks(canonicalRoot, canonicalRoot, options.trustedRuntimeBackingOwner, options.venvLinkPolicy);
  return { name: entry.name, path: entry.path, defaultBranch: entry.defaultBranch, resolvedCommit: commit, files: done.files, bytes: done.bytes, skipped: done.skipped, completedAt: new Date().toISOString() };
}

/**
 * Spec 051 Ruling N: a history that cannot be written must not outlive preparation, or its stale outcomes would set a
 * later task's before. So a failed write removes the file and is reported; only a failed removal fails preparation.
 */
async function resetCheckHistory(rootPath: string, readiness: readonly ProjectCommand[], onDiagnostic: (message: string) => void): Promise<void> {
  try {
    await recordPreparedOutcomes(rootPath, readiness);
    return;
  } catch (error) {
    try {
      // Recursive: the path may not be a file. rm removes a symbolic link itself, never its target.
      await rm(resolve(rootPath, CHECK_HISTORY_PATH), { recursive: true, force: true });
    } catch (removalError) {
      throw new Error(redactText(
        `Rovara could neither write nor remove the workspace's check history (${CHECK_HISTORY_PATH}): ${errorMessage(removalError)}`,
      ), { cause: removalError });
    }
    try {
      onDiagnostic(redactText(
        `Rovara could not write the workspace's check history, so it removed it; the next task's checks start without earlier results: ${errorMessage(error)}`,
      ));
    } catch { /* Reporting must not fail preparation. */ }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logPreparationDiagnostic(message: string): void {
  console.log(JSON.stringify({ component: "worker", event: "prepare.diagnostic", message }));
}

/** The project's setup steps, one by one: the first that fails throws (strict) or is returned as the outcome's failure (best effort, which also cuts each step's time to what is left of the setup's budget). */
async function runSetupSteps(input: {
  project: StoredProjectDefinition; canonicalRoot: string; manifest: PreparationManifest; run: PreparationCommandRunner; session: ShellSession; budget: SetupBudget | undefined; options: PrepareWorkspaceOptions;
}): Promise<{ manifest: PreparationManifest; failure?: SetupOutcomeFailure }> {
  let { manifest } = input;
  for (const [index, command] of input.project.setup.entries()) {
    if (manifest.completedSetupSteps.includes(index)) continue;
    const admitted = input.budget === undefined ? { command } : input.budget.admit(command, index);
    if ("failure" in admitted) return { manifest, failure: admitted.failure };
    const result = await runStep(input.run, admitted.command, index, input.canonicalRoot, input.session);
    // A step that its timeout stopped failed, even when it exited 0 on SIGTERM (#170).
    if (result.exitCode !== 0 || result.timedOut === true) {
      if (input.budget === undefined) throw new Error(describeCommandFailure("setup step", index, command, result));
      return { manifest, failure: outcomeFailureOf("setup", index, admitted.command, result) };
    }
    const linkFailure = await setupStepLinksFailure(input, index, admitted.command);
    if (linkFailure !== undefined) return { manifest, failure: linkFailure };
    manifest.completedSetupSteps.push(index);
    manifest = await writeManifest(input.canonicalRoot, withoutFailure(manifest));
  }
  return { manifest };
}

/**
 * The link check after a setup step. Strict (the setup check): a link that leaves the workspace fails the preparation, as always. Best effort (a task's own start): setup never stops a task (owner, 2026-12-06), so the step is
 * recorded as the one that stopped the setup (no later step runs on top of the link) and the task goes on (beta 2026-12-06: a package manager shim linked to corepack's own files failed every preparation with "workspace path
 * escapes its root"). Nothing is removed here: the setup's sandbox is still running, and a process it left could swap a folder on the link's path for a link out of the workspace between a check and an `unlink` (Node has no
 * `unlinkat`), which would delete a file outside it. The links go in `removeEscapingLinks`, after the sandbox is gone.
 */
async function setupStepLinksFailure(input: { canonicalRoot: string; budget: SetupBudget | undefined; options: PrepareWorkspaceOptions }, index: number, command: ProjectCommand): Promise<SetupOutcomeFailure | undefined> {
  let refused = 0;
  const onRefused = input.budget === undefined ? undefined : async (): Promise<void> => { refused += 1; };
  await assertContainedSymlinks(input.canonicalRoot, input.canonicalRoot, input.options.trustedRuntimeBackingOwner, input.options.venvLinkPolicy, onRefused);
  if (refused === 0) return undefined;
  (input.options.onDiagnostic ?? logPreparationDiagnostic)(`setup step ${String(index + 1)} left ${String(refused)} link(s) to outside the workspace; the setup stopped and they are removed at the end of the preparation`);
  return { ...outcomeFailureOf("setup", index, command, { exitCode: 0, stdout: "", stderr: "" }), reason: "exited", summary: `setup step ${String(index + 1)} left a link to outside the workspace; Rovara stopped the setup and removed the link` };
}

/**
 * Best effort's last link check, run only once no process of the repository's is left (the sandbox removed, no devcontainer): every link out of the workspace is removed, the link only and never what it points at.
 * A link that cannot be removed, or a folder that cannot be read, still fails the preparation: the workspace cannot be shown free of such links.
 */
async function removeEscapingLinks(canonicalRoot: string, options: PrepareWorkspaceOptions): Promise<void> {
  let removed = 0;
  await assertContainedSymlinks(canonicalRoot, canonicalRoot, options.trustedRuntimeBackingOwner, options.venvLinkPolicy, async (entryPath) => { await removeRefusedLink(canonicalRoot, entryPath); removed += 1; });
  if (removed > 0) (options.onDiagnostic ?? logPreparationDiagnostic)(`removed ${String(removed)} link(s) to outside the workspace`);
}

/**
 * Removes one refused link, and only a link: only if the entry is still a link and its folder resolves inside the workspace (`unlink` never follows the link itself). Called only when nothing else can change the workspace
 * (`removeEscapingLinks`), so these checks cannot be raced; they guard against a mistake, not a process.
 */
async function removeRefusedLink(canonicalRoot: string, entryPath: string): Promise<void> {
  if (!(await lstat(entryPath)).isSymbolicLink()) throw new Error("workspace path escapes its root");
  if (!pathContains(canonicalRoot, await realpath(resolve(entryPath, "..")))) throw new Error("workspace path escapes its root");
  await unlink(entryPath);
}

/** One setup step's result; a step that cannot run at all is a failed result (#154), while a leaked registry token is not a step result: it stops this run and taints the workspace (`prepareWithoutRegistry` then goes on from a fresh clone with no registry). */
async function runStep(run: PreparationCommandRunner, command: ProjectCommand, index: number, root: string, session: ShellSession): Promise<CommandResult> {
  try {
    return await run(command, index, root, session);
  } catch (error) {
    if (error instanceof RegistryTokenLeakError) throw error;
    // For example, the step's directory does not exist: still say which step (#154).
    return { exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : "setup command could not run" };
  }
}

/** The test commands are the second group: their own shell session, started clean (a test line that needs the virtual environment activates it itself, or on an earlier test line). */
async function runReadiness(input: { project: StoredProjectDefinition; canonicalRoot: string; run: PreparationCommandRunner; services: PrepareServices | undefined }): Promise<Awaited<ReturnType<typeof evaluateReadiness>>> {
  const session = newShellSession({ limitSeconds: groupLimitSeconds(input.project.readiness) });
  try {
    return await evaluateReadiness(
      { rootPath: input.canonicalRoot, commands: input.project.readiness },
      // A sealed check runs in a sandbox of its own (one per test check), so there is no shell state to carry between those checks: a test line there is self-contained (`source .venv/bin/activate && pytest`).
      input.services?.sealedReadiness((command, index, root) => input.run(command, index, root, session)) ?? ((command, index, root) => input.run(command, index, root, session)),
    );
  } finally {
    await closeShellSession(session);
  }
}

/** A best-effort preparation's end: only the passing readiness commands are kept as passed, the manifest is complete and says what happened (`setupOutcome`), and nothing throws for a failed step or command. */
async function completeBestEffort(input: {
  canonicalRoot: string; project: StoredProjectDefinition; manifest: PreparationManifest; setupFailure: SetupOutcomeFailure | undefined; readiness: Awaited<ReturnType<typeof evaluateReadiness>> | undefined; savedImageFailed: true | undefined; installLeftOut: SetupLeftOut[]; lockfileRule: boolean; phase: "clone" | "install" | undefined; onDiagnostic: (message: string) => void;
}): Promise<PreparationManifest> {
  const passing = passingReadiness(input.project.readiness, input.readiness?.results);
  if (input.readiness !== undefined) await resetCheckHistory(input.canonicalRoot, passing, input.onDiagnostic);
  const setupOutcome = setupOutcomeOf({ setupFailure: input.setupFailure, commands: input.project.readiness, results: input.readiness?.results, savedImageFailed: input.savedImageFailed, privateInstall: input.manifest.registryCheck, installLeftOut: input.installLeftOut, lockfileRule: input.lockfileRule });
  const finished = withoutFailure({ ...input.manifest, readinessResults: input.readiness?.results ?? [], readinessCommandKeys: passingKeys(passing), setupOutcome, complete: true });
  // HO-03: an install phase whose restore could not REACH its package registry did not install anything, whatever it says about the rest. The workspace stays install-pending, so no step that edits or checks may run on it (the worker's own
  // gate, `assertStepMayRun`) and the next install phase runs the setup again instead of reusing this manifest as finished. The outcome is reported as it is; the broker stops the task on it (`setupNetworkBlockOf`).
  const registryUnreachable = input.phase === "install" && setupNetworkBlockOf(setupOutcome) !== undefined;
  return writeManifest(input.canonicalRoot, registryUnreachable ? { ...finished, installPending: true } : withoutInstallPending(finished));
}

/** #154: the first failed readiness check, and how many more failed. */
function describeReadinessFailure(
  commands: readonly ProjectCommand[],
  results: ReadonlyArray<CommandResult & { index: number; ready: boolean }>,
): string {
  const failed = results.filter((result) => !result.ready);
  const first = failed[0];
  const command = first === undefined ? undefined : commands[first.index];
  if (first === undefined || command === undefined) return "one or more readiness checks failed";
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more)` : "";
  return describeCommandFailure("readiness check", first.index, command, first, more);
}

/**
 * What already differed from each checkout when the install begins (install-baseline-record.ts). A workspace seeded from the saved environment already holds what an earlier install left (its lock files): that is setup
 * output as well, so nothing in it counts as "there before" and the state is empty.
 */
function stateBeforeInstall(seeded: boolean, rootPath: string, repositoryPaths: readonly string[]): ReturnType<typeof loadOrCaptureBefore> {
  return seeded ? Promise.resolve(new Map<string, Map<string, string>>()) : loadOrCaptureBefore(rootPath, repositoryPaths);
}

async function loadOrCreateManifest(
  rootPath: string,
  project: StoredProjectDefinition,
  creationIdentity: string,
  architecture: string,
): Promise<PreparationManifest> {
  const path = resolve(rootPath, MANIFEST_PATH);
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as PreparationManifest;
    // A tainted manifest, or one from another architecture, is wiped by the caller, whatever revision it was pinned to.
    if (parsed.tainted === true || workspaceArchitectureMismatch(parsed, architecture)) return parsed;
    if (
      parsed.schemaVersion !== 2 ||
      parsed.projectName !== project.name ||
      parsed.projectRevision !== project.revision
    ) {
      throw agentXError(
        "CONFIG_INVALID",
        "existing workspace manifest is pinned to a different project revision",
      );
    }
    return parsed;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      // A workspace made again from a fresh clone (the first one, or one wiped for a leaked token) holds nothing an earlier install left: a record of it would hide files of this one.
      await clearInstallBaseline(rootPath);
      return writeManifest(rootPath, {
        schemaVersion: 2,
        projectName: project.name,
        projectRevision: project.revision,
        repositories: [],
        completedSetupSteps: [],
        readinessResults: [],
        creationIdentity,
        arch: architecture,
        complete: false,
        updatedAt: new Date().toISOString(),
      });
    }
    throw error;
  }
}

async function writeManifest(rootPath: string, manifest: PreparationManifest): Promise<PreparationManifest> {
  const directory = resolve(rootPath, ".agentx");
  await mkdir(directory, { recursive: true });
  const next: PreparationManifest = { ...manifest, updatedAt: new Date().toISOString() };
  if (next.failure === undefined) delete next.failure;
  const temporary = resolve(directory, `preparation-manifest.${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  await rename(temporary, resolve(rootPath, MANIFEST_PATH));
  return next;
}

async function cloneRepository(
  repository: StoredProjectDefinition["repositories"][number],
  destination: string,
  credential: RepositoryCloneCredential,
): Promise<void> {
  assertCredentialFreeRemote(repository.url);
  await runGitWithCredential({
    directory: destination,
    // Keep the remote's tag NAME and object separately from mutable local tags. No extra network call.
    args: ["clone", "--no-checkout", "--branch", repository.defaultBranch, "--config", "remote.origin.fetch=+refs/tags/*:refs/rovara/remote-tags/origin/*", "--", repository.url, destination],
    credential,
    timeout: 300_000,
    maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
  });
  // The clone above is the only thing that has touched `destination`: nothing else exists there yet (the caller clones only a path that was missing, and the
  // agent and the project's commands start after every repository is prepared), so its config holds what `git clone` wrote. Read as a value, in the same
  // way as every other read of a workspace repository's config.
  const remote = await withIsolatedRepository(destination, "read", {}, (repository) => repository.remoteUrl("origin"));
  assertCredentialFreeRemote(remote ?? "");
}

/** Whether `commit` is in the clone and is the branch head or one of its ancestors (a commit the branch holds). */
async function commitIsOnBranch(directory: string, commit: string, head: string): Promise<boolean> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) return false;
  const present = await runIsolatedGit(directory, ["cat-file", "-e", `${commit}^{commit}`], { timeout: 30_000, maxBuffer: 4_096 }).then(() => true, () => false);
  return present && (commit === head || await runIsolatedGit(directory, ["merge-base", "--is-ancestor", commit, head], { timeout: 30_000, maxBuffer: 4_096 }).then(() => true, () => false));
}

/** What the pin check may do beyond reading the clone: say what it found (the worker's log), and fetch from the repository's own address with the clone's credential. */
interface PinCheckContext { diagnostic: (message: string) => void; fetch: (options: readonly string[], refspec?: string) => Promise<void> }

/**
 * The commit a repository is prepared at. With no pins (an ordinary task, a setup run) it is the default branch's head as the clone sees it. With pins it is exactly the commit the broker pinned: the head itself, or, when the branch moved
 * ahead while the machine booted, the pin as an ancestor of the head (read AT the pin, so a branch that only moves forward never stops a start). A pin the clone does not hold yet (a shallow or single-branch clone, a branch that moved
 * beyond the clone's depth) is unknown, not "moved away": it is fetched by its sha, and a shallow clone is deepened, before the answer is given. A repository with no pin, or a pin the branch really no longer holds (it was rewritten), is
 * refused; the second with the sentence the broker reads (`PREPARE_PIN_MOVED_MARKER`). Every check says, in the log and in the error, the repository, the ref, the pinned and the resolved commit and the clone's mode, so a failure is decidable.
 */
async function pinnedOrHead(destination: string, repository: { name: string; defaultBranch: string }, pins: ReadonlyArray<{ repository: string; commit: string }> | undefined, context: PinCheckContext): Promise<string> {
  const head = await resolveDefaultBranch(destination, repository.defaultBranch);
  if (pins === undefined) return head;
  const pinned = pins.find((pin) => pin.repository === repository.name)?.commit;
  const ref = `origin/${repository.defaultBranch}`;
  // The clone's own record of a depth-limited history (the isolated read of the repository does not carry it).
  const shallow = (await pathKind(resolve(destination, ".git", "shallow"))) !== "missing";
  const facts = `repository ${repository.name}, ref ${ref}, pinned ${pinned ?? "none"}, resolved ${head}, clone ${shallow ? "shallow" : "full"}`;
  if (pinned === undefined) {
    context.diagnostic(`pin check failed: no pin for the repository (${facts})`);
    throw new Error(`the default branch of ${repository.name} is not at the commit the control plane pinned; try again (${facts})`);
  }
  if (pinned === head) { context.diagnostic(`pin check passed: head is the pin (${facts})`); return head; }
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(pinned)) {
    const held = async (): Promise<boolean> => await runIsolatedGit(destination, ["cat-file", "-e", `${pinned}^{commit}`], { timeout: 30_000, maxBuffer: 4_096 }).then(() => true, () => false);
    if (!(await held())) await context.fetch(["--no-tags"], pinned).catch(() => undefined);
    if (shallow) await context.fetch(["--no-tags", "--unshallow"]).catch(() => undefined);
  }
  if (!(await commitIsOnBranch(destination, pinned, head))) {
    context.diagnostic(`pin check failed: the pin is not on the branch (${facts})`);
    throw new Error(`the commit the control plane pinned for ${repository.name} ${PREPARE_PIN_MOVED_MARKER} (${repository.defaultBranch}); start again to pin the current head (${facts})`);
  }
  context.diagnostic(`pin check passed: the branch moved ahead, the pin is read (${facts})`);
  return pinned;
}

async function resolveDefaultBranch(directory: string, branch: string): Promise<string> {
  try {
    const stdout = await runIsolatedGit(directory, ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`], { timeout: 30_000, maxBuffer: 4_096 });
    return stdout.trim();
  } catch {
    throw new Error(`repository default branch does not exist: ${branch}`);
  }
}

async function checkoutResolvedCommit(directory: string, commit: string): Promise<void> {
  // A --no-checkout clone can report the requested commit from HEAD while its
  // working tree is still empty. Always materialize the resolved branch head.
  await runIsolatedGit(directory, ["checkout", "--detach", "--force", commit], { timeout: 120_000, maxBuffer: MAX_COMMAND_OUTPUT_BYTES });
  const resolved = await gitHead(directory);
  if (resolved !== commit) throw new Error("repository did not check out the resolved branch commit");
}

/**
 * Fetches each pull request head named for the repository and checks the first out, detached, at exactly the commit the run recorded. The commit is fetched by
 * its sha, so a head the author moved since the run started is still the commit the run was asked to look at; a commit the repository no longer holds falls back to
 * the pull request's own ref, and a head that is not the recorded commit fails: the run reviews what it was asked to review or nothing.
 */
async function checkoutPullRequestHeads(
  directory: string,
  remoteUrl: string,
  heads: ReadonlyArray<{ pullRequest: number; headSha: string }>,
  session: CredentialSession,
  run?: CredentialedGitRunner,
): Promise<{ pullRequest: number; headSha: string } | undefined> {
  for (const head of heads) {
    const ref = `refs/remotes/origin/pull/${String(head.pullRequest)}/head`;
    assertCredentialFreeRemote(remoteUrl);
    const hasCommit = async (): Promise<boolean> => (await runIsolatedGit(directory, ["cat-file", "-e", `${head.headSha}^{commit}`], { timeout: 30_000, maxBuffer: 4_096 }).then(() => true, () => false));
    // The repository's own URL, as every other network call of the worker names it (a hardened Git ignores the clone's `origin`).
    try {
      await runGitWithCredential({ directory, args: ["fetch", "--no-tags", remoteUrl, head.headSha], cwd: directory, credential: session.credential, timeout: 300_000, maxBuffer: MAX_COMMAND_OUTPUT_BYTES, ...(run === undefined ? {} : { run }) });
    } catch {
      // A server that does not serve a commit by its sha: the pull request's ref is read instead, and must name that commit.
    }
    if (!await hasCommit()) {
      await session.retrying(() => runGitWithCredential({
        directory,
        args: ["fetch", "--no-tags", remoteUrl, `+refs/pull/${String(head.pullRequest)}/head:${ref}`],
        cwd: directory,
        credential: session.credential,
        timeout: 300_000,
        maxBuffer: MAX_COMMAND_OUTPUT_BYTES,
        ...(run === undefined ? {} : { run }),
      }));
      const fetched = (await runIsolatedGit(directory, ["rev-parse", "--verify", `${ref}^{commit}`], { timeout: 30_000, maxBuffer: 4_096 })).trim();
      if (fetched !== head.headSha) throw new Error(`pull request ${String(head.pullRequest)} has a new commit since the run started; start the run again`);
    }
  }
  const first = heads[0];
  if (first === undefined) return undefined;
  await checkoutResolvedCommit(directory, first.headSha);
  return { pullRequest: first.pullRequest, headSha: first.headSha };
}

/** PV2: the words of a resume whose recorded pull request head does not hold the recorded tree (or is not what the workspace holds): the preparation fails, and the workspace is never left at the base in its place. */
export const RESUME_HEAD_MISMATCH = "the workspace could not be put back on the pull request's recorded head with its reviewed code; it was not resumed at another commit";

/** The tree `directory` has checked out must be the resume's recorded head tree. */
async function assertTreeAt(directory: string, resume: { headTreeSha: string }): Promise<void> {
  const tree = (await runIsolatedGit(directory, ["rev-parse", "--verify", "HEAD^{tree}"], { timeout: 30_000, maxBuffer: 4_096 })).trim();
  if (tree !== resume.headTreeSha) throw new Error(`${RESUME_HEAD_MISMATCH} (tree ${tree}, recorded ${resume.headTreeSha})`);
}

/**
 * PV2: puts a freshly cloned repository (checked out at its pin) on the task's recorded pull request head: fetched by its sha (`checkoutPullRequestHeads`: the pull request's ref only as a fallback, and only when it still names that
 * commit), checked out detached, and its tree checked against the recorded head tree.
 */
async function checkoutResumeHead(directory: string, remoteUrl: string, resume: { pullRequest: number; headSha: string; headTreeSha: string }, session: CredentialSession, run?: CredentialedGitRunner): Promise<{ pullRequest: number; headSha: string }> {
  const checkedOut = await checkoutPullRequestHeads(directory, remoteUrl, [{ pullRequest: resume.pullRequest, headSha: resume.headSha }], session, run);
  if (checkedOut?.headSha !== resume.headSha || await gitHead(directory) !== resume.headSha) throw new Error(RESUME_HEAD_MISMATCH);
  await assertTreeAt(directory, resume);
  return checkedOut;
}

/**
 * After a fresh clone checked out at its pin: a resume puts the repository on the recorded pull request head (`checkoutResumeHead`); otherwise the pull request heads an agent-step run names are checked out (`checkoutPullRequestHeads`).
 */
async function checkoutHeadsAfterClone(directory: string, remoteUrl: string, name: string, options: Pick<PrepareWorkspaceOptions, "resumeAt" | "checkout" | "gitRunner">, session: CredentialSession): Promise<{ pullRequest: number; headSha: string } | undefined> {
  const resume = options.resumeAt?.find((entry) => entry.repository === name);
  if (resume !== undefined) return checkoutResumeHead(directory, remoteUrl, resume, session, options.gitRunner);
  return checkoutPullRequestHeads(directory, remoteUrl, (options.checkout ?? []).filter((entry) => entry.repository === name), session, options.gitRunner);
}

/** PV2: a clone that was already there (not `missing`) and is on the resume's recorded head (a resume stopped before its manifest was written), with its tree checked again; undefined when this repository is not resumed or HEAD is not that head. */
async function resumedCheckoutAt(directory: string, head: string, existing: string, resumeAt: PrepareWorkspaceOptions["resumeAt"], name: string): Promise<{ pullRequest: number; headSha: string } | undefined> {
  const resume = resumeAt?.find((entry) => entry.repository === name);
  if (existing === "missing" || resume === undefined || head !== resume.headSha) return undefined;
  await assertTreeAt(directory, resume);
  return { pullRequest: resume.pullRequest, headSha: resume.headSha };
}

/** PV2: a finished workspace reused for a resume holds each named repository at its recorded pull request head (the manifest says so and HEAD is that commit), with the recorded tree. Nothing to check without a resume or a finished manifest. */
async function assertResumedAt(rootPath: string, manifest: Pick<PreparationManifest, "repositories" | "complete">, resumeAt: PrepareWorkspaceOptions["resumeAt"]): Promise<void> {
  if (resumeAt === undefined || !manifest.complete) return;
  for (const resume of resumeAt) {
    const repository = manifest.repositories.find((entry) => entry.name === resume.repository);
    if (repository === undefined || repository.checkedOut?.headSha !== resume.headSha || repository.checkedOut.pullRequest !== resume.pullRequest) throw new Error(RESUME_HEAD_MISMATCH);
    const directory = containedPath(rootPath, repository.path);
    if (await gitHead(directory).catch(() => undefined) !== resume.headSha) throw new Error(RESUME_HEAD_MISMATCH);
    await assertTreeAt(directory, resume);
  }
}

/**
 * Before an agent step runs: each repository the step's payload names a pull request head for must be checked out at exactly that commit (the first head of the
 * repository, which is the one preparation checks out). A workspace moved off the commit, or one that never held it, does not run the step: a review never looks
 * at the wrong code.
 */
export async function verifyCheckedOutHeads(
  rootPath: string,
  manifest: Pick<PreparationManifest, "repositories">,
  checkout: ReadonlyArray<{ repository: string; pullRequest: number; headSha: string }>,
): Promise<void> {
  const seen = new Set<string>();
  for (const head of checkout) {
    if (seen.has(head.repository)) continue;
    seen.add(head.repository);
    const repository = manifest.repositories.find((entry) => entry.name === head.repository);
    const mismatch = new Error(`the workspace is not at the recorded commit of pull request ${String(head.pullRequest)}; start the run again`);
    if (repository === undefined) throw mismatch;
    const directory = containedPath(rootPath, repository.path);
    if (await gitHead(directory).catch(() => undefined) !== head.headSha) throw mismatch;
  }
}

async function gitHead(directory: string): Promise<string> {
  const stdout = await runIsolatedGit(directory, ["rev-parse", "HEAD"], { timeout: 30_000, maxBuffer: 4_096 });
  return stdout.trim();
}

/**
 * A project command (`setup` or `readiness`) as a child of the worker: tests and a developer's machine only. Spec 051: `signal` stops it, as a check rerun needs.
 * An abort is joined: this returns only once the command and its process group are gone, and throws RunnerKillUnconfirmedError when that cannot be confirmed.
 */
export async function runProjectCommand(
  command: ProjectCommand,
  _index: number,
  rootPath: string,
  signal?: AbortSignal,
  /** The caller was told to use the local shell (taskShell: local); otherwise AGENTX_TASK_SHELL=local must say so. */
  explicitLocal = false,
): Promise<CommandResult> {
  // A child of the worker: refused on the EC2 runtime, and unless asked for, so project commands run in the task sandbox (R56).
  assertLocalTaskExecutionAllowed(process.env, { explicit: explicitLocal });
  const cwd = containedPath(rootPath, command.cwd);
  // The workspace-relative path only: Node's own error would show the worker's absolute path (#154).
  const cwdStat = await stat(cwd).catch(() => undefined);
  if (cwdStat === undefined) throw new Error(`directory does not exist in this workspace: ${command.cwd}`);
  if (!cwdStat.isDirectory()) throw new Error(`command cwd is not a directory: ${command.cwd}`);
  let result: CollectedProcess;
  try {
    result = await runCollected(command.executable, command.args, {
      cwd,
      timeoutMs: command.timeoutSeconds * 1_000,
      // A project command is the project's own code: it keeps the worker's Git settings.
      env: projectCommandEnvironment(cwd, command.env),
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (error) {
    // The command could not start (for example, its executable does not exist).
    return { exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : "command could not start" };
  }
  // A stop (an abort or a timeout) that could not be confirmed: the command, or something it started, may still be running and writing the workspace.
  // That is a failure the caller must not step past (never an exit code), and it must not touch the workspace afterwards (FIX-RUNNER-ABORT-JOIN).
  if (result.killUnconfirmed === true) throw new RunnerKillUnconfirmedError({ kind: "local", ...(result.pgid === undefined ? {} : { pgid: result.pgid }) });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.signal !== undefined ? { signal: result.signal } : {}),
    ...(result.timedOut === true ? { timedOut: true } : {}),
  };
}

function containedPath(rootPath: string, configuredPath: string): string {
  if (isAbsolute(configuredPath)) throw new Error("workspace path must be relative");
  const candidate = resolve(rootPath, configuredPath);
  const fromRoot = relative(rootPath, candidate);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error("workspace path escapes its root");
  }
  return candidate;
}

function pathContains(parent: string, candidate: string): boolean {
  const fromParent = relative(parent, candidate);
  return fromParent === "" || (fromParent !== ".." && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent));
}

function assertRepositoryPathDoesNotOverlapRuntimeBacking(repositoryPath: string, runtimeBackingPath: string | undefined): void {
  if (runtimeBackingPath !== undefined
    && (pathContains(runtimeBackingPath, repositoryPath) || pathContains(repositoryPath, runtimeBackingPath))) {
    throw new Error("repository path overlaps the reserved verifier runtime backing directory");
  }
}

async function assertTrustedRuntimeBacking(
  rootPath: string,
  runtimeBackingOwner: Readonly<{ uid: number; gid: number }>,
): Promise<void> {
  const backingPath = resolve(rootPath, RUNTIME_BACKING_DIRECTORY);
  const metadata = await lstat(backingPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()
    || metadata.uid !== runtimeBackingOwner.uid || metadata.gid !== runtimeBackingOwner.gid
    || (metadata.mode & 0o777) !== 0o755 || await realpath(backingPath) !== backingPath) {
    throw new Error("trusted verifier runtime backing directory is not the fixed private root");
  }
}

/** Exported for the worker image's toolchain smoke (scripts/worker-toolchain-smoke.ts), which runs it on each step's folder inside the image. */
export async function assertContainedSymlinks(
  rootPath: string,
  directory = rootPath,
  runtimeBackingOwner?: Readonly<{ uid: number; gid: number }>,
  venvLinkPolicy?: VenvLinkPolicy,
  /** Best effort only (`setupStepLinksFailure`, `removeEscapingLinks`): called with a link that would be refused, instead of throwing. */
  onRefused?: (entryPath: string) => Promise<void>,
): Promise<void> {
  // The workspace's own uv-managed Pythons (`.agentx-cache/uv-python`) are an allowed interpreter folder: its cache starts empty in a seeded workspace, so a venv link into it dangles until setup runs.
  const policy = withWorkspaceCache(venvLinkPolicy ?? defaultVenvLinkPolicy(), rootPath);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const workspaceRelativePath = relative(rootPath, directory);
    if (
      workspaceRelativePath === "lost+found" &&
      isNodeError(error) &&
      (error.code === "EACCES" || error.code === "EPERM")
    ) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    if (directory === rootPath && entry.name === DOCKER_DATA_DIRECTORY) continue;
    if (directory === rootPath && runtimeBackingOwner !== undefined && entry.name === RUNTIME_BACKING_DIRECTORY) {
      await assertTrustedRuntimeBacking(rootPath, runtimeBackingOwner);
      continue;
    }
    const entryPath = resolve(directory, entry.name);
    const metadata = await lstat(entryPath);
    if (metadata.isSymbolicLink()) {
      try {
        await assertContainedLink(rootPath, entryPath, policy);
      } catch (error) {
        if (onRefused === undefined) throw error;
        await onRefused(entryPath);
      }
    } else if (metadata.isDirectory() && entry.name !== ".git") {
      await assertContainedSymlinks(rootPath, entryPath, runtimeBackingOwner, venvLinkPolicy, onRefused);
    }
  }
}

/** One link in the workspace: it must resolve inside it, unless it is a virtual environment's interpreter link. */
async function assertContainedLink(rootPath: string, entryPath: string, policy: VenvLinkPolicy): Promise<void> {
  let target: string;
  try {
    target = await realpath(entryPath);
  } catch {
    // A virtual environment's interpreter link may point at an interpreter this process cannot see (the task sandbox's filesystem differs): judged by its text alone.
    if (await isVenvInterpreterLink(entryPath, policy)) return;
    throw new Error(`broken symlink is not allowed in workspace: ${relative(rootPath, entryPath)}`);
  }
  // Likewise one that resolves outside the workspace, to /usr/bin/python3 for example. Nothing else may leave it.
  if (!pathContains(rootPath, target) && await isVenvInterpreterLink(entryPath, policy)) return;
  containedPath(rootPath, relative(rootPath, target));
}

async function pathKind(path: string): Promise<"missing" | "directory" | "other"> {
  try {
    const value = await lstat(path);
    return value.isDirectory() ? "directory" : "other";
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return "missing";
    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function withoutInstallPending(manifest: PreparationManifest): PreparationManifest {
  const next = { ...manifest };
  delete next.installPending;
  return next;
}

function withoutFailure(manifest: PreparationManifest): PreparationManifest {
  const next = { ...manifest };
  delete next.failure;
  return next;
}

/**
 * The prepare result's record of where each repository was checked out, before any agent runs: the broker keeps it
 * as the task's base. Omitted unless every repository has a 40-hex commit (the broker's `baseCommitSha` is 40-hex only, so a 64-hex commit could not be stored; a setup run's pins may be 64-hex and then keep
 * no `preparedBase`, which fails closed).
 */
export function preparedBaseResult(manifest: PreparationManifest): { preparedBase?: Array<{ repositoryId: string; baseCommitSha: string }>; knowledgeCommit?: string } {
  // Meta repo lane A3: the meta repo's commit, reported beside the code bases (the broker keeps it as the task's `knowledgeCommit`).
  const knowledge = manifest.meta !== undefined && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.meta.resolvedCommit) ? { knowledgeCommit: manifest.meta.resolvedCommit } : {};
  if (manifest.repositories.length === 0 || !manifest.repositories.every((repository) => /^[a-f0-9]{40}$/.test(repository.resolvedCommit))) return knowledge;
  return { preparedBase: manifest.repositories.map((repository) => ({ repositoryId: repository.name, baseCommitSha: repository.resolvedCommit })), ...knowledge };
}
