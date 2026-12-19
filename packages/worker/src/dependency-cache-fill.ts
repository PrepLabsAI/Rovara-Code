// PC2 (shared package cache): Get ready SAVES the project's shareable dependency entries, so a later task's fresh machine restores them instead of downloading them again (dependency-cache-remote.ts says how and why it is safe).
//   1. BEFORE the Get ready session runs any command, each repository's CLEAN checkout is made from its `.git` at the pinned commit (the clone-only preparation just made it; nothing has run in the workspace yet), and its dependencies are
//      planned there, exactly as a proof round plans them (dependency-store.ts `planDependencies`: same image, same keys). Only SHAREABLE plans count.
//   2. The project's package cache is asked which of those keys it already holds fresh; those are left alone.
//   3. For the rest, WHILE the session runs, the entry is made by the store's own trusted prefetch (a fresh container over the clean checkout, no project script run, the store's full fifteen minutes) and uploaded.
//      PC2 review F2: the entry is made in a store OF THIS RUN'S OWN (an empty scratch folder), never taken from the machine's store: a copy already on the machine may have been made by another run (a proof round's candidate side,
//      whose files outside the key can steer a prefetch), and what Get ready saves is restored by every later task of the project. Only bytes this run's own prefetch made leave the machine.
//   4. After the session, Get ready waits for the fill, so the run ends with the entries saved, and says so in one line per entry ("Saved the npm packages for later tasks (210 MB)").
// Best effort throughout: any failure is a line in the worker's log, the session is never held up or failed by it, and a stop of the run stops the fill.
import { join } from "node:path";
import { ensureDependencies, forceRemove, planDependencies, storedDependencies, type DependencyPlan, type PrefetchRun } from "./dependency-store.js";
import { remoteDependencyTier, type PackageCacheCallback, type RemoteDependencyTier } from "./dependency-cache-remote.js";
import { containerPrefetch } from "./dependency-prefetch.js";
import { warmSandboxFactory, type WarmRepository } from "./dependency-warm.js";
import { cloneAtCommit, defaultCopyRoot } from "./environment-run-git.js";
import { TASK_SANDBOX_IMAGE_ENVIRONMENT, type TaskSandbox, type TaskShellSelection } from "./task-sandbox.js";

export interface FillOptions {
  rootPath: string;
  repositories: readonly WarmRepository[];
  image: string;
  remote: RemoteDependencyTier;
  scratch: (prefix: string) => Promise<string>;
  newSandbox: (root: string) => TaskSandbox;
  /** A test's own prefetch; absent: the store's trusted container prefetch. */
  prefetchFor?: ((sideRoot: string) => PrefetchRun) | undefined;
  signal: AbortSignal;
  log: (message: string) => void;
  progress: (message: string) => void;
}

/** A planned fill: the clean checkouts are made and the plans read now; `run()` makes and saves the entries; `dispose()` removes the checkouts. */
export interface PlannedFill {
  run(): Promise<{ saved: number; present: number; failed: number }>;
  dispose(): Promise<void>;
}

/** Step 1 and 2, before the session: never throws (a repository that cannot be planned is a log line and is left out). */
export async function planPackageCacheFill(options: FillOptions): Promise<PlannedFill> {
  const work: Array<{ plan: DependencyPlan; scratch: string; where: string }> = [];
  const scratches: string[] = [];
  for (const repository of options.repositories) {
    const where = repository.path === "." ? "this project" : repository.path;
    try {
      const scratch = await options.scratch("pkgcache-");
      scratches.push(scratch);
      await cloneAtCommit(join(options.rootPath, repository.path, ".git"), repository.commit, scratch, repository.path);
      const planned = await planDependencies({ checkoutRoot: scratch, repoPath: repository.path, image: options.image, commit: repository.commit });
      for (const plan of planned.plans.filter((entry) => entry.shareable)) work.push({ plan, scratch, where });
    } catch (error) {
      options.log(`could not plan the package cache for ${where} (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`);
    }
  }
  const saved = work.length === 0 ? new Set<string>() : await options.remote.saved(work.map((entry) => entry.plan));
  const todo = work.filter((entry) => !saved.has(entry.plan.key));
  return {
    async run() {
      const result = { saved: 0, present: saved.size, failed: 0 };
      // F2: this run's own store, empty, removed with the checkouts.
      let ownStore: string | undefined;
      for (const { plan, scratch, where } of todo) {
        if (options.signal.aborted) break;
        const outcome = await (async () => {
          if (ownStore === undefined) { ownStore = await options.scratch("pkgcache-store-"); scratches.push(ownStore); }
          return fillOne(options, ownStore, plan, scratch, where);
        })().catch(() => "failed" as const);
        if (outcome === "saved") result.saved += 1;
        else if (outcome === "present") result.present += 1;
        else result.failed += 1;
      }
      return result;
    },
    async dispose() { for (const scratch of scratches) await forceRemove(scratch).catch(() => undefined); },
  };
}

async function fillOne(options: FillOptions, ownStore: string, plan: DependencyPlan, scratch: string, where: string): Promise<"saved" | "present" | "failed"> {
  const prefetch = (options.prefetchFor ?? ((sideRoot: string) => containerPrefetch({ sideRoot, scratch: options.scratch, newSandbox: options.newSandbox })))(scratch);
  // F2: the trusted prefetch, with the store's own fifteen minutes, into this run's own store. Never the machine's store and never the remote copy: only what this run's prefetch made is saved.
  const ensured = await ensureDependencies(ownStore, plan, prefetch, { signal: options.signal, image: options.image });
  if (!ensured.ok) { options.log(`could not make the ${plan.words} for ${where} to save them (${ensured.reason})`); return "failed"; }
  // A hit, or a join of another run's prefetch of the same key (ensureDependencies shares one prefetch per key in this process, whatever its store), is not this run's own: nothing is saved.
  if (ensured.hit || await storedDependencies(ownStore, plan) === undefined) { options.log(`the ${plan.words} for ${where} were not made by this run's own prefetch; they were not saved for later tasks`); return "failed"; }
  const uploaded = await options.remote.upload(ownStore, plan, options.signal);
  if (uploaded.outcome === "saved") {
    options.progress(`Saved the ${plan.words} for later tasks (${String(Math.max(1, Math.round((uploaded.bytes ?? 0) / 1_048_576)))} MB)`);
    return "saved";
  }
  if (uploaded.outcome === "present") return "present";
  options.log(`the ${plan.words} for ${where} were not saved for later tasks`);
  return "failed";
}

/**
 * Get ready's fill as the worker runs it: the task shell's image and prefetch sandboxes, the machine's store, the operation's `package-cache` callback. Undefined (nothing to do, nothing logged) without a callback, outside a task sandbox,
 * or with no image.
 */
export async function planGetReadyFill(input: { shell: TaskShellSelection; rootPath: string; repositories: readonly WarmRepository[]; taskId: string; packageCache: PackageCacheCallback | undefined; log: (message: string) => void; progress: (message: string) => void; signal: AbortSignal }): Promise<PlannedFill | undefined> {
  const { shell } = input;
  if (input.packageCache === undefined || shell.kind !== "sandbox") return undefined;
  const environment = shell.environment ?? process.env;
  const image = shell.image ?? environment[TASK_SANDBOX_IMAGE_ENVIRONMENT];
  if (image === undefined || image === "") return undefined;
  return planPackageCacheFill({
    rootPath: input.rootPath, repositories: input.repositories, image,
    remote: remoteDependencyTier({ callback: input.packageCache, log: input.log }),
    scratch: (prefix) => defaultCopyRoot({ ...process.env, ...environment }, undefined, undefined, prefix),
    newSandbox: warmSandboxFactory({ taskId: `${input.taskId}-pkgcache` }, shell),
    signal: input.signal, log: input.log, progress: input.progress,
  });
}
