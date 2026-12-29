// CLEAN-PROOF: a proof round that starts from a state Rovara controls. Design: briefs one-plan-1210/CLEAN-PROOF-RUN-DESIGN-1212.md.
//
// The official check round of a verification retry (the CHECKS stage) decides "Proven": the project's checks on the candidate, then on the original code (TESTPROOF, the measured befores, the baseline scans). Run in the agent's workspace,
// anything the agent left there could shape them: a process it left running, a `target/` or `build/` folder of earlier output, a changed `node_modules` package or Maven plugin, a browser in a cache, a config in a folder above the repository.
// This module makes each side of that comparison (the candidate and the original code) start from nothing of the agent's:
//   1. NO AGENT PROCESS: before the first round the agent's sandbox is stopped as a CONTAINER (`TaskSandbox.stopAllProcesses`: docker kill and rm by container name, verified gone; never by pattern). A sandbox that cannot be
//      verified stopped refuses the round.
//   2. A FRESH CONTAINER: every side runs in a new container (its own PID namespace, the read-only tool store, no `--volumes-from`, no `--pid`) whose ONLY writable mount is the side's own fresh folder. The agent's workspace is not mounted.
//   3. A CLEAN CHECKOUT: that folder holds the exact commit (the candidate's, or the original code's), written from git objects whose ids are re-hashed (e2e-candidate-source.ts `materializeInto`), with no untracked or ignored file of the
//      workspace, and a minimal `.git` made new from those verified objects (the candidate's `.git/config`, hooks and refs are never read). The candidate's tree must equal the tree the broker is binding the verdict to.
//   4. TRUSTED DEPENDENCIES: each repository's dependency data comes from the dependency store (dependency-store.ts), prefetched from the lockfile at that commit in another fresh container, and Rovara's own install line runs offline from it.
//   5. THE PROOF ENVIRONMENT: the commands run with `sandboxCommandOptions(root, "proof")` (clean HOME and tool homes, tools from the image and the store, build and test caches off, pinned browser folders, no inherited flags).
// A round that cannot be made says why in plain words (`couldn't run`), and no check of that side runs anywhere else. The reports a round writes stay in the side's folder, which `reportRoot()` names, as in MR1's check root.
import { mkdir, rm, lstat, copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { RunnerKillUnconfirmedError } from "./collected-process.js";
import { runGit, withBorrowedObjects, createProcessCandidateGit, type CandidateGit } from "./e2e-candidate-source.js";
import { CheckNotRunError, createCheckRunners, type CheckRunners } from "./verification/checks.js";
import type { OriginalCode, OriginalCodeRepository } from "./verification/original-code.js";
import type { TaskSandbox } from "./task-sandbox.js";
import { containerPrefetch, prefetchTail } from "./dependency-prefetch.js";
import type { RemoteDependencyTier } from "./dependency-cache-remote.js";
import { addOfflineFailures, failedLabelsOf, failureWords, prefetchReasonsOf, testToolsFailureNote, testToolsNote, toolKey, toolsDifference } from "./dependency-test-tools.js";
import { combinedNames, inRepository, installedNamesOf, type InstalledNames } from "./installed-names.js";
import { discardDependencies, discardFlaggedDependencies, ensureDependencies, forceRemove, placeDependencies, planDependencies, type DependencyPlan, type PrefetchRun } from "./dependency-store.js";
import { anchorOf, pointLockfileAt, privateLibraryFolderIn, stagePrivateLibraries } from "./private-libraries.js";
import { COMMAND_RUNS_MAX, joinProofNotes, libraryNoteOf, type CheckEntry, type CommandRun, type CommandRunSide } from "@agentx/contracts";
import { runWithReport, type ReportFolders } from "./verification/runner-reports.js";
import { isTestPath } from "./verification/test-paths.js";
import { withInlineTestsOf } from "./verification/rust-inline-tests.js";

/** One repository of the round: where it is in the workspace, the commit the broker bound the candidate to (and its tree), and the commit the task started from. */
export interface ProofRepository {
  repositoryId: string;
  /** The repository's folder on the worker (the workspace's, read only for its git objects). */
  directory: string;
  /** The folder relative to the workspace root; `.` when the repository is the workspace. */
  path: string;
  baseCommit: string | undefined;
  candidateCommit: string;
  /** The candidate tree the verdict is bound to (`CandidateRepositoryIdentity.treeSha`). The committed code must be exactly it. */
  candidateTree: string;
}

export interface ProofRoundOptions {
  /** The canonical workspace root. */
  rootPath: string;
  repositories: readonly ProofRepository[];
  /** The sandbox the agent worked in, stopped before the first round. Absent: nothing of the agent's is running here. */
  agentSandbox?: (Pick<TaskSandbox, "stopAllProcesses"> & Partial<Pick<TaskSandbox, "start">>) | undefined;
  /**
   * CLEAN-PROOF-2: a round for a task with TEST SERVICES. The checks are not run by this round: the services' sealed round runs them, in its own check sandbox, and mounts the folder this round makes (`sealedRoot()`: a clean checkout of
   * the exact commit with trusted dependencies installed) in place of the workspace. So each side is made as for any round (the agent stopped, the checkout, the dependencies, a container that installs them) and the container that installed is
   * removed; the agent's sandbox, which the sealed round freezes and detaches by name, is started again empty. A command given to this round's runners is refused.
   */
  sealed?: boolean;
  /** A sandbox over `rootPath` (a fresh folder), started from the worker's own image on the worker's network. */
  newSandbox(rootPath: string, purpose: "round" | "prefetch" | "install", extras?: { reportsPath?: string }): TaskSandbox;
  /** A new private folder of the worker, outside the workspace (worker-scratch.ts `makeWorkerScratch`): what only the worker reads (the Git scratch, the anchor, the pristine candidate). No container mounts it. */
  scratch(prefix: string): Promise<string>;
  /**
   * A new folder a container of the round MOUNTS (a side's root, the prefetch's root): on a hosted worker the containers are siblings on the host's Docker, so it must be a folder the worker and Docker see at the same path, and one the
   * agent's sandbox does not mount (environment-run-git.ts `defaultCopyRoot`, as the setup's clean copy). Default: `scratch` (a test, a developer's machine).
   */
  mountableScratch?(prefix: string): Promise<string>;
  /** Where the dependency store lives (`<this>/deps/<key>`). */
  dependencyRoot: string;
  /** The sandbox image the tools come from: part of every dependency key. */
  image: string;
  /** Test seam; default: the worker's candidate git (never git inside the workspace's own repository). */
  git?: CandidateGit;
  /** Test seam: makes the minimal `.git` of a checkout. Default: `initProofGit`. */
  initGit?: (input: { repositoryDirectory: string; destination: string; commits: readonly string[]; head: string; signal: AbortSignal; scratch: string }) => Promise<void>;
  /** Test seam: the trust anchor of a repository's private libraries (the base commit's lockfile as `anchorOf` reads it). Default: the base commit, written from verified objects, read once. */
  anchorFor?: (repository: ProofRepository, lockfile: string) => Promise<ReadonlySet<string> | undefined>;
  /** Test seam: the prefetch container. Default: a fresh network-allowed sandbox over a copy of the side's clean checkout. */
  prefetchFor?: (sideRoot: string) => PrefetchRun;
  progress?: (message: string) => void;
  /** PC2: the project's package cache (saved at Get ready), tried on a local miss before the prefetch (dependency-cache-remote.ts). Absent: the prefetch, as before. */
  remote?: Pick<RemoteDependencyTier, "fetch"> | undefined;
}

export interface ProofRound {
  /** A sealed round's folder for the side being checked now (the candidate, or the original code inside `runners.originalCode(...).run`): a clean checkout with the dependencies installed. Made on first use; removed by `close()`. */
  sealedRoot(): Promise<string>;
  /** The runners of the round: commands go to the candidate's fresh container, and to the original code's inside `originalCode(...).run`. `reportRoot()` is the folder of the side that ran last. */
  runners: CheckRunners;
  /** Plain-words facts about how the round was made (what was prefetched from a manifest, what was not prefetched, what a checkout left out). */
  notes(): string[];
  /**
   * P2: what the project's test runners said for each command of the round (their own structured reports, read strictly), one row for the first run of each check on each side. Only commands a runner row names are here. Nothing in the round's
   * results changes because of them.
   */
  reports(): CommandRun[];
  /** Stops every container of the round and deletes its folders. Safe to call again. */
  close(): Promise<void>;
}

interface Side {
  label: "candidate" | "base";
  /** The side as the pack names it (the original code is "with the new tests" when the change's test files were laid over it). */
  kind: CommandRunSide;
  scratch: string;
  root: string;
  sandbox: TaskSandbox;
  runners: CheckRunners;
  /** The folder Rovara made for this side's reports, and its own scratch (removed with the side). Absent for a side that runs no checks (a sealed round's). */
  reports: ReportFolders | undefined;
  reportsScratch: string | undefined;
  /** The package names this side has installed after every install step (`installed-names.ts`). */
  installed: InstalledNames;
}

/** Thrown inside a side's making when its tools must be fetched again: the side is made once more from a clean checkout. */
class RefetchSide extends Error {}

/** A lockfile pointed at staged private libraries for the install, and its committed text to put back. */
interface PointedLockfile { path: string; original: Buffer }

const SHA = /^[a-f0-9]{40}$/u;
const STOP_SENTENCE = "Rovara could not confirm that every process the agent left running was stopped";

/** `cd <workspace path> && cmd` (an agent's recorded replay) names the workspace: the same folder in the round's checkout is meant. */
export function translateReplay(replay: string, from: string, to: string): string {
  const match = /^cd (\S+) && (.+)$/su.exec(replay);
  if (match === null) return replay;
  const directory = match[1]!;
  const mapped = directory === from || directory.startsWith(`${from}/`) ? `${to}${directory.slice(from.length)}` : directory;
  return `cd ${mapped} && ${match[2]!}`;
}

/** Makes the minimal git repository of a clean checkout from the verified objects of the candidate's repository: its own config, hooks and refs are never read, and HEAD is the commit the files are. */
export async function initProofGit(input: { repositoryDirectory: string; destination: string; commits: readonly string[]; head: string; signal: AbortSignal; scratch: string }): Promise<void> {
  const options = { cwd: input.destination, signal: input.signal, maxBytes: 1 << 20 };
  await withBorrowedObjects(input.scratch, input.repositoryDirectory, input.signal, async (borrowed) => {
    for (const sha of input.commits) if (!SHA.test(sha)) throw new Error("not a full commit id");
    await runGit(["init", "-q", "--template=", input.destination], options);
    for (const sha of input.commits) await runGit([`--git-dir=${borrowed}`, "update-ref", `refs/rovara/${sha}`, sha], options);
    await runGit(["-C", input.destination, "fetch", "-q", "--no-tags", borrowed, "refs/rovara/*:refs/rovara/*"], options);
    await runGit(["-C", input.destination, "update-ref", "--no-deref", "HEAD", input.head], options);
    await runGit(["-C", input.destination, "read-tree", "HEAD"], options);
    await runGit(["-C", input.destination, "update-index", "-q", "--refresh"], options).catch(() => undefined);
  });
}

export { containerPrefetch, prefetchTail } from "./dependency-prefetch.js";

export function createProofRound(options: ProofRoundOptions): ProofRound {
  const closing = new AbortController();
  const notes: string[] = [];
  const sides: Side[] = [];
  // One scratch folder of the worker for git's throwaway repositories (never a folder of the workspace), made when first needed and removed with the round.
  let gitScratch: Promise<string> | undefined;
  const scratchForGit = (): Promise<string> => (gitScratch ??= options.scratch("git-"));
  let processGit: Promise<CandidateGit> | undefined;
  const candidateGit = {
    treeOf: async (...args: Parameters<CandidateGit["treeOf"]>) => (await (options.git !== undefined ? Promise.resolve(options.git) : (processGit ??= scratchForGit().then(createProcessCandidateGit)))).treeOf(...args),
    materializeInto: async (...args: Parameters<CandidateGit["materializeInto"]>) => (await (options.git !== undefined ? Promise.resolve(options.git) : (processGit ??= scratchForGit().then(createProcessCandidateGit)))).materializeInto(...args),
  } satisfies CandidateGit;
  const building: Array<Promise<unknown>> = [];
  // CLEAN-PROOF-2: the private packages that came from the agent's workspace (not hash-checked) in any side of this round; every result the round gives carries a note naming them (`markEntries`).
  const workspaceLibraries = new Set<string>();
  const anchors = new Map<string, Promise<ReadonlySet<string> | undefined>>();
  let agentStopped: Promise<void> | undefined;
  let candidate: Promise<Side> | undefined;
  let active: () => Promise<Side>;
  let lastRoot: string | undefined;
  let baseSide: Side | undefined;
  // The candidate's committed files, written once from the verified objects and never given to a container: TESTPROOF's overlay is copied from here, not from the candidate side's folder, which the candidate's own checks
  // (the agent's code) have run in and could have changed.
  let pristine: Promise<string> | undefined;
  const pristineCandidate = (): Promise<string> => (pristine ??= (async () => {
    const folder = await options.scratch("pristine-");
    const root = join(folder, "ws");
    for (const repository of options.repositories) {
      const destination = repository.path === "." ? root : join(root, repository.path);
      await mkdir(destination, { recursive: true, mode: 0o755 });
      await candidateGit.materializeInto(repository.directory, repository.candidateCommit, destination, closing.signal);
    }
    return root;
  })());

  /** The base commit's private libraries (name, version and hash): the one witness the agent did not write, against which a cached tarball is trusted for the candidate. Read once from the base commit's own objects (every blob re-hashed). */
  const anchorFor = (repository: ProofRepository, lockfile: string): Promise<ReadonlySet<string> | undefined> => {
    const key = `${repository.repositoryId}\0${lockfile}`;
    const known = anchors.get(key);
    if (known !== undefined) return known;
    const made = options.anchorFor !== undefined ? options.anchorFor(repository, lockfile) : (async () => {
      if (repository.baseCommit === undefined || !SHA.test(repository.baseCommit)) return undefined;
      const folder = await options.scratch("anchor-");
      try {
        const destination = join(folder, "ws");
        await mkdir(destination, { recursive: true, mode: 0o755 });
        await candidateGit.materializeInto(repository.directory, repository.baseCommit, destination, closing.signal);
        return anchorOf(await readFile(join(destination, lockfile), "utf8").catch(() => undefined));
      } catch { return undefined; } finally { await forceRemove(folder).catch(() => undefined); }
    })();
    anchors.set(key, made);
    return made;
  };

  const fail = (reason: string): CheckNotRunError => new CheckNotRunError(`Rovara did not run this check on a clean copy of the code: ${reason}`);

  /** Stops the agent's container, once, before any round starts. */
  const stopAgent = (): Promise<void> => (agentStopped ??= (async () => {
    if (options.agentSandbox === undefined) return;
    if (!(await options.agentSandbox.stopAllProcesses())) throw new Error(STOP_SENTENCE);
    // A sealed round freezes and detaches the agent's sandbox by name: it must be there, and it is now an empty container.
    if (options.sealed === true && options.agentSandbox.start !== undefined) await options.agentSandbox.start();
  })());

  const prefetchFor = options.prefetchFor ?? ((sideRoot: string): PrefetchRun => containerPrefetch({ sideRoot, scratch: (prefix) => (options.mountableScratch ?? options.scratch)(prefix), newSandbox: (root) => options.newSandbox(root, "prefetch"), storeRoot: options.dependencyRoot }));

  /** The clean checkout of each repository: the exact commit, written from verified objects, with its own minimal `.git`. The candidate's tree must be the tree the verdict is bound to. */
  async function checkoutRepositories(label: Side["label"], commits: ReadonlyMap<string, string>, root: string, signal: AbortSignal): Promise<void> {
    for (const repository of options.repositories) await checkoutOne(label, repository, commits.get(repository.repositoryId), root, signal);
  }

  /** One repository's clean checkout (see `checkoutRepositories`). */
  async function checkoutOne(label: Side["label"], repository: ProofRepository, sha: string | undefined, root: string, signal: AbortSignal): Promise<void> {
    if (sha === undefined || !SHA.test(sha)) throw new Error(`the ${label === "base" ? "original" : "candidate"} commit of ${repository.path} is not known`);
    const destination = repository.path === "." ? root : join(root, repository.path);
    await mkdir(destination, { recursive: true, mode: 0o755 });
    if (label === "candidate") await assertCandidateTree(repository, sha, signal);
    const skipped = await candidateGit.materializeInto(repository.directory, sha, destination, signal);
    if (skipped.length > 0) notes.push(skippedNote(skipped.length, repository.path));
    const heads = [...new Set([sha, ...(repository.baseCommit === undefined ? [] : [repository.baseCommit]), repository.candidateCommit])];
    await (options.initGit ?? initProofGit)({ repositoryDirectory: repository.directory, destination, commits: heads, head: sha, signal, scratch: await scratchForGit() });
  }

  async function assertCandidateTree(repository: ProofRepository, sha: string, signal: AbortSignal): Promise<void> {
    const tree = await candidateGit.treeOf(repository.directory, sha, signal);
    if (tree !== repository.candidateTree) throw new Error(`the code under check in ${repository.path} is not the committed candidate (its files differ from commit ${sha.slice(0, 10)}), so a clean copy of the commit would not be the code the verdict is about`);
  }

  /** One dependency plan per repository of the checkout (what to prefetch and install, from the checkout's own lockfiles). */
  /** The guard run holds the change's build files over the original commit: for the Python stacks its entry is scoped to both commits, never the original code's own (B's). Other sides: none. */
  function guardScopes(kind: CommandRunSide, commits: ReadonlyMap<string, string>): Map<string, string> | undefined {
    if (kind !== "base_with_head_build") return undefined;
    return new Map(options.repositories.map((repository) => [repository.repositoryId, `${commits.get(repository.repositoryId)!}+${repository.candidateCommit}`]));
  }

  async function planSide(commits: ReadonlyMap<string, string>, root: string, pythonScopes?: ReadonlyMap<string, string>): Promise<DependencyPlan[]> {
    const plans: DependencyPlan[] = [];
    for (const repository of options.repositories) {
      const scope = pythonScopes?.get(repository.repositoryId);
      const planned = await planDependencies({ checkoutRoot: root, repoPath: repository.path, image: options.image, commit: commits.get(repository.repositoryId)!, ...(scope === undefined ? {} : { pythonScope: scope }) });
      for (const note of planned.notes) if (!notes.includes(note)) notes.push(note);
      if (planned.refused !== undefined) throw new Error(planned.refused);
      plans.push(...planned.plans);
    }
    return plans;
  }

  /** CLEAN-PROOF-2: a lockfile's private packages are staged from the preparation's package cache (hash-checked) or, labelled, from the workspace, and the lockfile points at them until the install is done. */
  async function stageLibraries(label: Side["label"], plans: readonly DependencyPlan[], root: string, pointed: PointedLockfile[]): Promise<void> {
    for (const plan of plans) if (plan.privateLibraries !== undefined && plan.privateLibraries.length > 0 && plan.lockfile !== undefined) pointed.push(await stageOne(label, plan, plan.privateLibraries, plan.lockfile, root));
  }

  /** One plan's private libraries staged, its lockfile pointed at them (the committed text is returned to be put back), and the ones that came from the workspace remembered and said. */
  async function stageOne(label: Side["label"], plan: DependencyPlan, libraries: NonNullable<DependencyPlan["privateLibraries"]>, lockfile: string, root: string): Promise<PointedLockfile> {
    const repository = options.repositories.find((entry) => entry.path === plan.repoPath)!;
    const folder = plan.repoPath === "." ? root : join(root, plan.repoPath);
    const lockPath = join(folder, lockfile);
    // The committed bytes, kept as bytes: the restore writes back exactly these (a text round trip could change a byte that is not valid UTF-8).
    const original = await readFile(lockPath);
    const staged = await stagePrivateLibraries({
      libraries, workspaceRoot: options.rootPath, repositoryDirectory: repository.directory, destination: join(privateLibraryFolderIn(root), plan.repoPath === "." ? "repository" : plan.repoPath.replace(/[^A-Za-z0-9._-]/gu, "_")),
      anchor: label === "base" ? undefined : await anchorFor(repository, lockfile), isBase: label === "base",
    });
    if (!staged.ok) throw new Error(staged.reason);
    // The original code's side may use the workspace's copy only of a package the candidate's results already name: its results are not shown (they decide the "before" of the candidate's), so a package only it took from the workspace would
    // reach a verdict with no note. Such a side is not made; the before it would have given stays unknown.
    const unnamed = label === "base" ? staged.fallback.filter((name) => !workspaceLibraries.has(name)) : [];
    if (unnamed.length > 0) throw new Error(`the original code needs private packages that are not in the task's package cache (${unnamed.join(", ").slice(0, 120)}): run Get ready so Rovara can fetch them`);
    await writeFile(lockPath, pointLockfileAt(original.toString("utf8"), folder, staged.staged));
    for (const name of staged.fallback) workspaceLibraries.add(name);
    const note = staged.fallback.length === 0 ? undefined : `${libraryNoteOf(staged.fallback)} (${plan.repoPath === "." ? "this repository" : plan.repoPath}: they were not in the task's package cache, so the copy the checks used is the workspace's)`;
    if (note !== undefined && !notes.includes(note)) notes.push(note);
    return { path: lockPath, original };
  }

  /** The dependency data of each plan, from the store (prefetched in a clean container on a miss), placed in the side's own cache folder. Returns the reasons the prefetch gave for the test tools it could not install (by repository and label). */
  async function placeDependenciesOf(plans: readonly DependencyPlan[], root: string, signal: AbortSignal): Promise<Map<string, string>> {
      const failed = new Map<string, string>();
      for (const plan of plans) {
        try {
          const ensured = await ensureDependencies(options.dependencyRoot, plan, prefetchFor(root), { signal, image: options.image, ...(options.progress === undefined ? {} : { progress: options.progress }), ...(options.remote === undefined ? {} : { remote: options.remote }) });
          if (!ensured.ok) throw new Error(ensured.reason);
          for (const [key, reason] of prefetchReasonsOf(plan.repoPath, ensured.toolFailures ?? [])) failed.set(key, reason);
          await placeDependencies(options.dependencyRoot, plan, root);
        } finally {
          // The entry of a plan with private libraries holds their data: it was made for this round alone.
          if (plan.privateLibraries !== undefined && plan.privateLibraries.length > 0) await discardDependencies(options.dependencyRoot, plan);
        }
      }
      return failed;
  }

  /** One of a plan's offline install commands: it stops the side when it fails; a tool it marks as not installed is added to `failed` (with the prefetch's reason when it gave one). */
  async function installStep(plan: DependencyPlan, command: DependencyPlan["install"][number], runners: CheckRunners, root: string, signal: AbortSignal, prefetchReasons: ReadonlyMap<string, string>, failed: Map<string, string>): Promise<void> {
    const result = await runners.runProjectCommand(command, signal);
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`Rovara's offline install of the ${plan.words} from its dependency store ${result.timedOut ? "timed out" : `failed (exit ${String(result.exitCode)}): ${prefetchTail(result.stderr || result.stdout, root)}`}`);
    addOfflineFailures(plan.repoPath, result.stderr, prefetchReasons, failed);
  }

  /**
   * Rovara's own offline install line, run in the side's container from the placed data. The declared test tools are soft steps: a tool that could not be installed says so on a marked line (never stops the round). The real reason is the
   * prefetch's (`prefetchFailed`: the network was there); the offline step's own words for the same tool ("network disabled") are not kept over it. The OFFLINE step decides that a tool failed. Returns every tool that failed, by repository and label, with its reason.
   */
  async function installPlans(plans: readonly DependencyPlan[], runners: CheckRunners, root: string, signal: AbortSignal, prefetchFailed: ReadonlyMap<string, string>): Promise<Map<string, string>> {
      const failed = new Map<string, string>();
      for (const plan of plans) {
        for (const command of plan.install) await installStep(plan, command, runners, root, signal, prefetchFailed, failed);
      }
      return failed;
  }

  /**
   * The install of every plan, then the comparison of its failed tools with the other side's. One network blip on this side must not cost an hour of "not checked": when this side lacks a tool the other side has, its flagged entries are
   * removed and the side is made again from a clean checkout (`buildSide`), once.
   */
  async function installedTools(label: Side["label"], plans: readonly DependencyPlan[], runners: CheckRunners, root: string, signal: AbortSignal, prefetchFailed: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const failed = await installPlans(plans, runners, root, signal, prefetchFailed);
    if (await refetchWanted(label, plans, failed)) throw new RefetchSide();
    recordToolsOf(label, plans, failed);
    return failed;
  }

  /** The two sides of a comparison must have had the same test tools: a tool both declare that could be installed on one side and not on the other is a difference no test can be read through, so the side that shows it is not made. */
  const toolRecords: Array<{ label: Side["label"]; declared: ReadonlySet<string>; failed: ReadonlySet<string> }> = [];
  function recordToolsOf(label: Side["label"], plans: readonly DependencyPlan[], failed: ReadonlyMap<string, string>): void {
    const declared = new Set(plans.flatMap((plan) => plan.tools?.units.map((unit) => toolKey(plan.repoPath, unit.label)) ?? []));
    for (const other of toolRecords) {
      if (other.label === label) continue;
      const differs = toolsDifference({ declared, failed: new Set(failed.keys()) }, other);
      if (differs !== undefined) throw new Error(`the test tool ${differs.slice(0, 80)} could not be installed on one side of the comparison and was on the other, so the two sides did not have the same tools`);
    }
    toolRecords.push({ label, declared, failed: new Set(failed.keys()) });
  }

  /**
   * Whether this side's tools should be fetched again: the other side's record differs from this side's in tools that failed HERE (and not there), and an entry of this side's plans was flagged (the prefetch could not install a tool, which
   * is what a blip looks like). The flagged entries are removed on the way, so the second prefetch is a real one (once per entry in the round). A side that has every tool the other lacks, or a difference with nothing flagged, is not fetched again.
   */
  async function refetchWanted(label: Side["label"], plans: readonly DependencyPlan[], failed: ReadonlyMap<string, string>): Promise<boolean> {
    const declared = new Set(plans.flatMap((plan) => plan.tools?.units.map((unit) => toolKey(plan.repoPath, unit.label)) ?? []));
    const mine = { declared, failed: new Set(failed.keys()) };
    const missesMore = toolRecords.some((other) => other.label !== label && toolsDifference(mine, other) !== undefined && [...mine.failed].some((key) => !other.failed.has(key)));
    if (!missesMore) return false;
    let discarded = false;
    // Once per entry in this round: a tool that stays missing is not fetched again by every side the round makes.
    for (const plan of plans.filter((one) => !refetched.has(one.key))) {
      refetched.add(plan.key);
      discarded = (await discardFlaggedDependencies(options.dependencyRoot, plan)) || discarded;
    }
    return discarded;
  }
  const refetched = new Set<string>();

  /** After the steps ran: what was installed, and what could not be and why (once each), in the round's notes. */
  function noteTools(plans: readonly DependencyPlan[], failed: ReadonlyMap<string, string>, root: string): void {
    for (const plan of plans) {
      const note = plan.tools === undefined ? undefined : testToolsNote(plan.tools, plan.repoPath, failedLabelsOf(failed, plan.repoPath));
      if (note !== undefined && !notes.includes(note)) notes.push(note);
    }
    const failure = testToolsFailureNote(failureWords(failed), root);
    if (failure !== undefined && !notes.includes(failure)) notes.push(failure);
  }

  /**
   * Deep check 1227: what the side really has installed, after the install (and the test tools): each Python plan's own list command runs in the side's container (the final state, not what the prefetch fetched). A list that fails, times out
   * or cannot be read makes the whole answer "unreadable" (never an empty list), and the side is still made. A plan that installs no Python packages adds nothing, so a project in another language has the empty list on both sides.
   */
  async function installedOn(plans: readonly DependencyPlan[], runners: CheckRunners, signal: AbortSignal): Promise<InstalledNames> {
    const lists: InstalledNames[] = [];
    for (const plan of plans) {
      if (plan.freeze === undefined) continue;
      try {
        const result = await runners.runProjectCommand(plan.freeze, signal);
        lists.push(result.exitCode === 0 && !result.timedOut ? inRepository(installedNamesOf(result.stdout), plan.repoPath) : { state: "unreadable" });
      } catch { lists.push({ state: "unreadable" }); }
    }
    return combinedNames(lists);
  }

  /** The report folder of one side: a new folder of the round's mountable scratch (the same kind of place as the side's checkout), made before the container so it can mount it. A side that cannot have one runs without reports. */
  async function reportFolderFor(root: string): Promise<{ scratch: string; folders: ReportFolders } | undefined> {
    let scratch: string | undefined;
    try {
      scratch = await (options.mountableScratch ?? options.scratch)("reports-");
      const reportsRoot = join(scratch, "r");
      await mkdir(reportsRoot, { recursive: true, mode: 0o755 });
      return { scratch, folders: { rootPath: root, reportsRoot } };
    } catch {
      if (scratch !== undefined) await forceRemove(scratch).catch(() => undefined);
      return undefined;
    }
  }

  /** The side's container: a "round" one (it runs checks, so it also mounts the folder for the runners' reports) or an "install" one (a sealed round only makes the folder). */
  async function sandboxFor(root: string, buildMode: "run" | "root"): Promise<{ sandbox: TaskSandbox; reports: Awaited<ReturnType<typeof reportFolderFor>> }> {
    if (buildMode !== "run") return { sandbox: options.newSandbox(root, "install"), reports: undefined };
    const reports = await reportFolderFor(root);
    try {
      return { sandbox: options.newSandbox(root, "round", reports === undefined ? undefined : { reportsPath: reports.folders.reportsRoot }), reports };
    } catch (error) {
      if (reports !== undefined) await forceRemove(reports.scratch).catch(() => undefined);
      throw error;
    }
  }

  /** Makes one side: clean checkout, trusted dependencies, a fresh container, the install line. Any failure removes what was made and is thrown as one sentence. */
  async function makeSide(label: Side["label"], kind: CommandRunSide, commits: ReadonlyMap<string, string>, overlay: (side: { root: string }) => Promise<void>, mode: "run" | "root" = "run"): Promise<Side> {
    let scratch: string | undefined;
    let reportsScratch: string | undefined;
    let sandbox: TaskSandbox | undefined;
    const pointed: PointedLockfile[] = [];
    try {
      await stopAgent();
      scratch = await (options.mountableScratch ?? options.scratch)("proof-");
      const root = join(scratch, "ws");
      await mkdir(root, { recursive: true, mode: 0o755 });
      const signal = closing.signal;
      await checkoutRepositories(label, commits, root, signal);
      await overlay({ root });
      // Trusted dependencies: one plan per repository, prefetched on a miss, placed into the side's own fresh cache folder.
      const plans = await planSide(commits, root, guardScopes(kind, commits));
      await stageLibraries(label, plans, root, pointed);
      const prefetchFailed = await placeDependenciesOf(plans, root, signal);
      const buildMode = options.sealed === true ? "root" : mode;
      // P2: a side that runs checks also gets a folder of its own for the runners' reports (outside the checkout; the container mounts it and nothing else of the worker's). A side that cannot make it runs without (no report).
      const made = await sandboxFor(root, buildMode);
      sandbox = made.sandbox;
      reportsScratch = made.reports?.scratch;
      await sandbox.start();
      const runners = createCheckRunners({ rootPath: root, sandbox, trustedProjectPython: true });
      const toolsFailed = await installedTools(label, plans, runners, root, signal, prefetchFailed);
      noteTools(plans, toolsFailed, root);
      const installed = await installedOn(plans, runners, signal);
      // The install is done: each lockfile is written back exactly as committed.
      for (const entry of pointed) await writeFile(entry.path, entry.original);
      pointed.length = 0;
      // A round that only needs the folder (the sealed round of a task with test services mounts it in its own check sandbox) does not keep this container: it was the one that installed.
      if (buildMode === "root") { await sandbox.dispose().catch(() => undefined); }
      const side: Side = { label, kind, scratch, root, sandbox, runners, reports: made.reports?.folders, reportsScratch, installed };
      sides.push(side);
      return side;
    } catch (error) {
      for (const entry of pointed) await writeFile(entry.path, entry.original).catch(() => undefined);
      await sandbox?.dispose().catch(() => undefined);
      if (reportsScratch !== undefined) await forceRemove(reportsScratch).catch(() => undefined);
      if (scratch !== undefined) await forceRemove(scratch).catch(() => undefined);
      if (error instanceof RefetchSide) throw error;
      throw fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** A side made, and made once more from a clean checkout when its tools need to be fetched again (`refetchWanted`: the second attempt's entries are fresh, and a second difference is the answer). */
  async function buildSide(label: Side["label"], kind: CommandRunSide, commits: ReadonlyMap<string, string>, overlay: (side: { root: string }) => Promise<void>, mode: "run" | "root" = "run"): Promise<Side> {
    try { return await makeSide(label, kind, commits, overlay, mode); }
    catch (error) {
      if (!(error instanceof RefetchSide)) throw error;
      return makeSide(label, kind, commits, overlay, mode);
    }
  }

  const candidateSide = (): Promise<Side> => {
    if (candidate === undefined) {
      candidate = buildSide("candidate", "head", new Map(options.repositories.map((repository) => [repository.repositoryId, repository.candidateCommit])), async () => undefined);
      building.push(candidate.catch(() => undefined));
    }
    return candidate;
  };
  active = candidateSide;

  const sideFor = async (): Promise<Side> => {
    const side = await active();
    lastRoot = side.root;
    return side;
  };
  /** A sealed round runs no command here: the services' sealed check sandbox does. A command that reached these runners is refused, never run somewhere else. */
  const refuseWhenSealed = (): void => {
    if (options.sealed === true) throw new CheckNotRunError("Rovara did not run this check on a clean copy of the code: the test services' sealed round runs it, not this one");
  };

  /** A failed or unconfirmed stop in a round's container: it is removed (it mounts only the round's folder, so the workspace is safe), and the caller sees the same error. */
  const quarantined = async <T>(side: Side, work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof RunnerKillUnconfirmedError) await side.sandbox.quarantine().catch(() => undefined);
      throw error;
    }
  };

  // P2: what each runner said, one row for the first run of a check on a side (a later run of the same check is a rerun, not the check's result).
  let currentCheck: string | undefined;
  // P3: the report of the most recent project command, for the caller that reads it per command (TESTPROOF's runs on the original code).
  let lastReport: CommandRun["report"] | undefined;
  const reportLog: CommandRun[] = [];
  const recordReport = (checkId: string, side: CommandRunSide, exitCode: number | null, report: CommandRun["report"]): void => {
    if (reportLog.length >= COMMAND_RUNS_MAX || reportLog.some((row) => row.checkId === checkId && row.side === side)) return;
    reportLog.push({ checkId, side, exitCode, report });
  };
  const ran = (entry: CheckEntry): boolean => entry.after === "passed" || entry.after === "failed" || entry.after === "timed_out";
  const runners: CheckRunners = {
    kind: "sandbox",
    reportRoot: () => lastRoot ?? options.rootPath,
    // CLEAN-PROOF-2: every check that ran to a result in a round that used a private package from the workspace says so (the result still counts as it does). A label too many is honest; one too few is not: the note is on every such result.
    markEntries(entries) {
      if (workspaceLibraries.size === 0) return [...entries];
      const note = libraryNoteOf([...workspaceLibraries]);
      return entries.map((entry) => (ran(entry) ? { ...entry, proofNote: joinProofNotes(entry.proofNote, note)! } : entry));
    },
    /** CLEAN-PROOF-2: the container the next command runs in (the side's, made now if it is not yet): what the general fakes' network is joined to. */
    async sandboxName() { refuseWhenSealed(); return (await sideFor()).sandbox.name; },
    /** The check the next command belongs to (the pack names a report by it). */
    beginCheck(checkId) { currentCheck = checkId; },
    lastReport: () => lastReport,
    /** Deep check 1227: what the side the next command runs on has installed (the candidate's, or the original code's inside `originalCode(...).run`). */
    async installedNames() { return (await sideFor()).installed; },
    async runProjectCommand(command, signal, session) {
      lastReport = undefined;
      refuseWhenSealed();
      const side = await sideFor();
      // The id belongs to this one command: a command run later without `beginCheck` (a rerun) is not attributed to it.
      const checkId = currentCheck;
      currentCheck = undefined;
      return quarantined(side, async () => {
        if (side.reports === undefined) return side.runners.runProjectCommand(command, signal, session);
        // P2: the project's own test runner is asked for a structured report (never a different result: `runner-reports.ts`).
        const reported = await runWithReport({ command, folders: side.reports, run: (made) => side.runners.runProjectCommand(made, signal, session) });
        lastReport = reported.report;
        if (reported.report !== undefined && checkId !== undefined) recordReport(checkId, side.kind, reported.result.exitCode, reported.report);
        return reported.result;
      });
    },
    async runAgentCommand(replay, timeoutMs, signal) {
      refuseWhenSealed();
      const side = await sideFor();
      return quarantined(side, () => side.runners.runAgentCommand(translateReplay(replay, options.rootPath, side.root), timeoutMs, signal));
    },
    /** The original code, for the length of `work`: a second fresh container over a clean checkout of the original commit, with the agent's new tests laid over it when the caller names them (TESTPROOF's overlay). */
    originalCode: (repositories: readonly OriginalCodeRepository[]): OriginalCode => ({
      async run<T>(work: () => Promise<T>): Promise<T> {
        // The previous original-code side stays until now so its reports can be read; its container ended with its work.
        if (baseSide !== undefined) { const old = baseSide; baseSide = undefined; sides.splice(sides.indexOf(old), 1); await forceRemove(old.scratch).catch(() => undefined); if (old.reportsScratch !== undefined) await forceRemove(old.reportsScratch).catch(() => undefined); }
        const commits = new Map(options.repositories.map((repository) => {
          const named = repositories.find((entry) => resolve(entry.directory) === resolve(repository.directory));
          return [repository.repositoryId, named?.commit ?? repository.baseCommit ?? repository.candidateCommit] as const;
        }));
        const kind: CommandRunSide = repositories.some((entry) => entry.withHeadBuild === true) ? "base_with_head_build" : repositories.some((entry) => (entry.overlay?.length ?? 0) > 0) ? "base_with_new_tests" : "base_control";
        const baseBuild = buildSide("base", kind, commits, async (made) => {
          const from = await pristineCandidate();
          for (const repository of options.repositories) {
            const named = repositories.find((entry) => resolve(entry.directory) === resolve(repository.directory));
            for (const path of named?.overlay ?? []) await layOver(from, made.root, repository.path, path);
          }
        });
        building.push(baseBuild.catch(() => undefined));
        const before = active;
        // The reports read after this phase are the candidate's again: `reportRoot()` names the original code's folder only while its phase runs (a reader after it, the evidence, must never take the original code's reports for the change's).
        const rootBefore = lastRoot;
        active = () => baseBuild;
        try {
          return await work();
        } finally {
          active = before;
          lastRoot = rootBefore;
          baseSide = await baseBuild.catch(() => undefined);
          if (baseSide !== undefined) await baseSide.sandbox.dispose().catch(() => undefined);
        }
      },
    }),
  };

  return {
    runners,
    async sealedRoot() { return (await sideFor()).root; },
    notes: () => [...notes],
    reports: () => [...reportLog],
    async close() {
      closing.abort();
      await Promise.allSettled(building);
      const all = sides.splice(0);
      for (const side of all) await side.sandbox.dispose().catch(() => undefined);
      for (const side of all) await forceRemove(side.scratch).catch(() => undefined);
      for (const side of all) if (side.reportsScratch !== undefined) await forceRemove(side.reportsScratch).catch(() => undefined);
      if (gitScratch !== undefined) await forceRemove(await gitScratch.catch(() => "/nonexistent-rovara")).catch(() => undefined);
      if (pristine !== undefined) await forceRemove(dirname(await pristine.catch(() => "/nonexistent-rovara/ws"))).catch(() => undefined);
    },
  };
}

/** TESTPROOF's overlay: the agent's version of one path (a file it added or changed) is copied from the candidate's clean checkout over the original code's; a path the agent deleted is deleted. Paths stay inside the repository. */
async function layOver(candidateRoot: string, baseRoot: string, repositoryPath: string, path: string): Promise<void> {
  const clean = path.replace(/\\/gu, "/");
  if (clean === "" || clean.startsWith("/") || clean.split("/").some((part) => part === ".." || part === "")) throw new Error("a test path of the change is not inside its repository");
  const repo = (root: string): string => (repositoryPath === "." ? root : join(root, repositoryPath));
  const from = join(repo(candidateRoot), clean);
  const to = join(repo(baseRoot), clean);
  const inside = (root: string, target: string): boolean => relative(root, target).split(sep)[0] !== ".." && relative(root, target) !== "";
  if (!inside(repo(candidateRoot), from) || !inside(repo(baseRoot), to)) throw new Error("a test path of the change is not inside its repository");
  const found = await lstat(from).catch(() => undefined);
  if (found === undefined) { await rm(to, { recursive: true, force: true }); return; }
  if (found.isSymbolicLink()) return;
  // Only a file: the overlay names the test files of the change, as the in-place swap it replaces did (original-code.ts `overlayTree`); a folder would carry whatever else is in it.
  if (!found.isFile()) throw new Error("a test path of the change is not a file");
  await mkdir(dirname(to), { recursive: true });
  if (clean.endsWith(".rs") && !isTestPath(clean) && await layInlineTestsOver(from, to)) return;
  await rm(to, { recursive: true, force: true });
  await copyFile(from, to);
}

/**
 * X3 Rust: a source file whose tests live in the file itself is shown as the original file with the change's test blocks, never as the change's whole file (which would carry its code over the original code). False when the original
 * code has no such file (a new file is the change's own, copied whole). Throws when the original's path is a link or a folder (neither the whole file nor a read through the link will do) or the tests cannot be laid over faithfully.
 */
async function layInlineTestsOver(from: string, to: string): Promise<boolean> {
  const shown = await lstat(to).catch(() => undefined);
  if (shown === undefined) return false;
  if (!shown.isFile()) throw new Error("a Rust source file with tests of the change is not a plain file in the original code");
  const merged = withInlineTestsOf(await readFile(to, "utf8"), await readFile(from, "utf8"));
  await rm(to, { recursive: true, force: true });
  await writeFile(to, merged);
  return true;
}

/** The note for the links and submodules a clean checkout left out. */
function skippedNote(count: number, path: string): string {
  const one = count === 1;
  return `${String(count)} symbolic link${one ? "" : "s"} or submodule${one ? "" : "s"} in ${path === "." ? "the repository" : path} ${one ? "was" : "were"} left out of the clean copy`;
}
