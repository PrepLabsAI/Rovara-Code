// PC (Composer package cache): a task's preparation fills and restores the trusted dependency store BEFORE the project's own setup runs.
//
// The problem (beta 2026-12-17, a Composer project with no lockfile): the setup line `composer install --prefer-source` clones every package's whole git history (the download route through api.github.com is closed on purpose), outran the
// setup's ten minutes in a cold workspace, and left a half-made `vendor/` with no test runner; every check then read "couldn't run". The proof round later made the same cold download again in its own clean container.
//
// The mechanism is the one npm, pip, Go, cargo and Maven already have for the clean proof round (dependency-store.ts), not a new one: the store entry is keyed by the sandbox image, the lockfile and manifest bytes and the version pins of the
// exact commit; it is made ONLY by the trusted prefetch (a clean checkout of that commit in a fresh container, no project script or plugin run, no symbolic link kept); and a user copies it into its own `.agentx-cache`. What is new here is a second
// user of the entry and the order:
//   1. before the setup steps (and so before the setup's clock starts: prepare-best-effort.ts), for each repository with a `composer.json` (TASK_RESTORED_ECOSYSTEMS), the entry is looked up in the store; on a miss it is made through the same
//      prefetch the proof round uses (its own fifteen minutes, not the setup's);
//   2. the entry's Composer cache (the git mirrors `--prefer-source` reads) is COPIED into the workspace's `.agentx-cache/composer`, where `COMPOSER_CACHE_DIR` points (home-cache.ts);
//   3. the project's own setup line then runs as it always did, with the network, and finds every package's mirror there: it checks out from them instead of cloning each history again;
//   4. the proof round later finds the same key in the store: no second cold download.
// Nothing is gated and nothing is new on the network: the prefetch runs with the same egress a task sandbox has (github.com for the clones; api.github.com stays closed). A prefetch that fails, times out or cannot be kept, or a folder the worker
// cannot make, ends in one diagnostic and the preparation goes on exactly as it did before this module: the setup line runs cold, with its own budget, and the coding run's note (prompts.ts `unfinishedSetupNote`) still tells the coder to re-run a setup step that was stopped.
//
// Isolation. The store is a folder of THIS MACHINE (the tool store's `deps/`), and a hosted machine is one workspace of one company; it is never a shared service, so nothing here crosses a company. Within a machine an entry is found only by its content key
// (another `composer.json`, `composer.lock`, `auth.json`, PHP pin or image is another entry), is read from the commit's CLEAN checkout (never the workspace's files), and a workspace gets a COPY: what a workspace writes afterwards never reaches the entry
// or another workspace. See the limit in the lane report: the store does not outlive the machine, so the next task's machine downloads once again (a cross-machine store needs new infrastructure).
//
// PC2 (shared package cache): the store still does not outlive the machine, but a fresh machine now fills it from the project's package cache that Get ready saved (dependency-cache-remote.ts: S3, per company and project, through
// addresses the broker signs; the worker holds no credential). The warm-up reads it on a local miss and never writes it. npm and yarn are restored too (TASK_RESTORED_ECOSYSTEMS), but only from a saved copy: on a miss their own setup line
// installs them as before (TASK_PREFETCHED_ECOSYSTEMS is Composer alone).
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDependencies, forceRemove, NOT_SAVED_REASON, planDependencies, restoreDependencies, TASK_PREFETCHED_ECOSYSTEMS, TASK_RESTORED_ECOSYSTEMS, type DependencyPlan, type PrefetchRun } from "./dependency-store.js";
import { remoteDependencyTier, type PackageCacheCallback, type RemoteDependencyTier } from "./dependency-cache-remote.js";
import { containerPrefetch } from "./dependency-prefetch.js";
import { cloneAtCommit, defaultCopyRoot } from "./environment-run-git.js";
import { TASK_SANDBOX_IMAGE_ENVIRONMENT, inheritedModelBlock, taskSandboxFor, type TaskShellSelection, type TaskSandbox } from "./task-sandbox.js";
import { toolStoreRoot } from "./tool-store.js";

/** The manifest a repository must hold for the warm-up to look at it (the manifests of the recipes in TASK_RESTORED_ECOSYSTEMS; a test holds the two together). */
export const TASK_RESTORED_MANIFESTS: readonly string[] = ["composer.json", "package.json"];

/** The store's folder on this machine: the tool store's, else a temporary one (the same choice the proof round makes, proof-round-wiring.ts). */
export function dependencyRootOf(environment: NodeJS.ProcessEnv): string {
  return toolStoreRoot(environment) ?? join(tmpdir(), "rovara-dependency-store");
}

export interface WarmRepository {
  /** The repository's folder relative to the workspace root (`.` when it is the workspace). */
  path: string;
  /** The commit the preparation checked out. */
  commit: string;
}

export interface WarmOptions {
  /** The canonical workspace root. */
  rootPath: string;
  repositories: readonly WarmRepository[];
  dependencyRoot: string;
  /** The sandbox image the key is made from (the same one a proof round names). */
  image: string;
  /** A folder of the worker that Docker sees at the same path (`defaultCopyRoot`); the clean checkout and the prefetch's copy are made in it. */
  scratch: (prefix: string) => Promise<string>;
  newSandbox: (root: string) => TaskSandbox;
  /** A test's own prefetch (the container is a seam); absent: the trusted container prefetch the proof round uses. */
  prefetchFor?: ((sideRoot: string) => PrefetchRun) | undefined;
  signal: AbortSignal;
  /** Plain words for the task's progress, only when a first install is under way. */
  progress?: ((message: string) => void) | undefined;
  /** One line per outcome worth knowing (restored, or the reason it was not). Redacted by the caller's sink. */
  log: (message: string) => void;
  /** PC2: the project's package cache (saved at Get ready), tried on a local miss before any prefetch. Absent: the machine's store alone, as before. */
  remote?: Pick<RemoteDependencyTier, "fetch"> | undefined;
}

/**
 * The warm-up's own cap on one prefetch command (the proof round keeps the store's fifteen minutes). Each task runs on a fresh machine with an empty store, so a prefetch that cannot finish is paid again by every task, and the project's own
 * setup then runs cold anyway. A small-package Composer project finishes in about 1 to 2 minutes; five minutes is two to five times that and, when the warm-up fails, costs at most five minutes where it cost eleven (beta 2026-12-17: the large-package project
 * failed after about 11 minutes, every task). A project whose first download needs longer is left to its setup line and to the proof round, which fills the store with its full budget.
 */
export const WARM_PREFETCH_SECONDS = 5 * 60;

export type WarmResult = { restored: string[]; failed: string[] };

const exists = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isFile() === true;

/**
 * Fills (on a miss) and restores the store entry of every repository that holds a manifest of TASK_RESTORED_ECOSYSTEMS. Never throws: each problem is a `log` line and the repository is left to its own setup.
 * A repository with no such manifest is not looked at: no folder is made, nothing is logged.
 */
export async function warmTaskDependencies(options: WarmOptions): Promise<WarmResult> {
  const result: WarmResult = { restored: [], failed: [] };
  for (const repository of options.repositories) {
    if (!(await hasManifest(options.rootPath, repository.path))) continue;
    await warmRepository(options, repository, result);
  }
  return result;
}

/** One repository: its clean checkout, its plans, and the one line a failure is. Never throws. */
async function warmRepository(options: WarmOptions, repository: WarmRepository, result: WarmResult): Promise<void> {
  const where = repository.path === "." ? "this project" : repository.path;
  let scratch: string | undefined;
  try {
    scratch = await options.scratch("warm-");
    // The CLEAN checkout of the commit, from the repository's own object store (no network, no hook, no project file but the committed ones): it names the key and is what the prefetch installs from. A stale `vendor/` of an earlier try is not in it.
    await cloneAtCommit(join(options.rootPath, repository.path, ".git"), repository.commit, scratch, repository.path);
    const planned = await planDependencies({ checkoutRoot: scratch, repoPath: repository.path, image: options.image, commit: repository.commit, prefetchSeconds: WARM_PREFETCH_SECONDS });
    for (const plan of planned.plans.filter((entry) => TASK_RESTORED_ECOSYSTEMS.has(entry.ecosystem))) {
      const outcome = await warmPlan(options, plan, where, scratch);
      if (outcome !== "skipped") (outcome === "restored" ? result.restored : result.failed).push(where);
    }
  } catch (error) {
    result.failed.push(where);
    options.log(`could not prepare the package cache for ${where} (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}); setup runs as it always did`);
  } finally {
    if (scratch !== undefined) await forceRemove(scratch).catch(() => undefined);
  }
}

/**
 * One plan of one repository: fill the store entry on a miss, then restore it into the workspace. `restored`; `failed` (and one line saying why) when the repository is left to its own setup; `skipped` for a stack the warm-up does not
 * prefetch and nobody saved (PC2: npm, yarn), which is no failure.
 */
async function warmPlan(options: WarmOptions, plan: DependencyPlan, where: string, scratch: string): Promise<"restored" | "failed" | "skipped"> {
  const prefetch = (options.prefetchFor ?? ((sideRoot: string) => containerPrefetch({ sideRoot, scratch: options.scratch, newSandbox: options.newSandbox, storeRoot: options.dependencyRoot })))(scratch);
  const ensured = await ensureDependencies(options.dependencyRoot, plan, prefetch, { signal: options.signal, image: options.image, ...(options.progress === undefined ? {} : { progress: options.progress }),
    ...(options.remote === undefined ? {} : { remote: options.remote }), ...(TASK_PREFETCHED_ECOSYSTEMS.has(plan.ecosystem) ? {} : { noPrefetch: true as const }) });
  // PC2: a stack the warm-up does not prefetch (npm, yarn) and nobody saved: the project's own setup installs it, exactly as before. One line in the worker's log, nothing for the customer.
  if (!ensured.ok && ensured.reason === NOT_SAVED_REASON) { options.log(`no saved ${plan.words} for ${where}; setup installs them as it always did`); return "skipped"; }
  if (!ensured.ok) {
    options.log(`could not download the ${plan.words} for ${where} ahead of setup (${ensured.reason}); setup runs as it always did`);
    // Plain words for the customer, in the progress line the warm-up already uses; the reason (a tool's own words) stays in the worker's log.
    options.progress?.(`Rovara couldn't download the ${plan.words} for ${where} ahead of time; setup will try the normal install.`);
    return "failed";
  }
  const bytes = await restoreDependencies(options.dependencyRoot, plan, options.rootPath);
  options.log(`restored the ${plan.words} for ${where} from ${ensured.restored === true ? "the project's package cache" : ensured.hit ? "the store" : "a first download"} (${String(Math.round(bytes / 1_048_576))} MB) before setup`);
  // PC2: the customer's words when the copy came from Get ready's save.
  if (ensured.restored === true) options.progress?.(`Restored the ${plan.words} saved at Get ready.`);
  return "restored";
}

async function hasManifest(rootPath: string, path: string): Promise<boolean> {
  for (const name of TASK_RESTORED_MANIFESTS) if (await exists(join(rootPath, path, name))) return true;
  return false;
}

export interface WarmInput {
  shell: TaskShellSelection;
  rootPath: string;
  repositories: readonly WarmRepository[];
  taskId: string;
  /** The task's sandbox the preparation runs in: the prefetch container keeps the model names it blocks, as every container of a proof round does (review 2264, F4). */
  sandbox?: Pick<TaskSandbox, "modelHostBlock"> | undefined;
  log: (message: string) => void;
  progress?: (message: string) => void;
  signal?: AbortSignal;
  /** PC2: the operation's `package-cache` callback. Absent: no package cache. */
  packageCache?: PackageCacheCallback | undefined;
}

/**
 * The warm-up's prefetch containers. Like a proof round's (proof-round-wiring.ts `roundSandboxFactory`) they block the working sandbox's model names (`inheritedModelBlock`, the one place that says how): the prefetch runs with the
 * network, and a stack whose prefetch ran project code must never reach a model host the working sandbox could not.
 */
export function warmSandboxFactory(input: Pick<WarmInput, "taskId" | "sandbox">, shell: TaskShellSelection): (rootPath: string) => TaskSandbox {
  return (rootPath) => {
    const made = taskSandboxFor(shell, { rootPath, taskId: `${input.taskId}-warm`, ...inheritedModelBlock(input.sandbox) });
    if (made === undefined) throw new Error("this worker has no task sandbox to download in");
    return made;
  };
}

/**
 * The warm-up as the worker runs it: the task shell's image and sandboxes, the machine's store. Nothing (and nothing logged) when the shell is not a sandbox or names no image: the local shell has no clean container to prefetch in.
 */
export async function warmTaskDependenciesIn(input: WarmInput): Promise<WarmResult> {
  const { shell } = input;
  if (shell.kind !== "sandbox") return { restored: [], failed: [] };
  const environment = shell.environment ?? process.env;
  const image = shell.image ?? environment[TASK_SANDBOX_IMAGE_ENVIRONMENT];
  if (image === undefined || image === "") return { restored: [], failed: [] };
  return warmTaskDependencies({
    rootPath: input.rootPath,
    repositories: input.repositories,
    dependencyRoot: dependencyRootOf(environment),
    image,
    scratch: (prefix) => defaultCopyRoot({ ...process.env, ...environment }, undefined, undefined, prefix),
    newSandbox: warmSandboxFactory(input, shell),
    signal: input.signal ?? new AbortController().signal,
    ...(input.progress === undefined ? {} : { progress: input.progress }),
    log: input.log,
    ...(input.packageCache === undefined ? {} : { remote: remoteDependencyTier({ callback: input.packageCache, log: input.log }) }),
  });
}
