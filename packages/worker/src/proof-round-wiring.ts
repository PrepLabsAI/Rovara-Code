// CLEAN-PROOF: where a verification retry (the CHECKS stage) gets its proof round (proof-round.ts). One decision: does this stage run its checks in the task sandbox of a worker that can make a clean round? Then the checks go to a
// fresh container over a clean checkout of the exact commits; otherwise they run as they always did (a dev container, the local shell, a sealed round with test services, runners a test injected), and the result says nothing more.
import { relative, resolve } from "node:path";
import type { CheckRunners } from "./verification/checks.js";
import { joinProofNotes, notCleanNoteOf, type CheckEntry, type CommandRun } from "@agentx/contracts";
import type { CandidateRepositoryIdentity, CandidateRepositoryInput } from "./verification/candidate.js";
import { createProofRound, type ProofRound, type ProofRepository } from "./proof-round.js";
import type { CleanRoundRoots, TestServicesRun } from "./test-services-run.js";
import { TASK_SANDBOX_IMAGE_ENVIRONMENT, inheritedModelBlock, taskSandboxFor, taskShellSelection, type TaskShellSelection, type TaskSandbox } from "./task-sandbox.js";
import { dependencyRootOf } from "./dependency-warm.js";
import { remoteDependencyTier, type PackageCacheCallback } from "./dependency-cache-remote.js";
import { makeWorkerScratch } from "./worker-scratch.js";
import { defaultCopyRoot } from "./environment-run-git.js";
import { purgeRegenerableCaches, withoutBytecodeWrites } from "./work-tree-proof-guard.js";

export interface ProofRoundWiring {
  injectedRunners: CheckRunners | undefined;
  /** The invocation's shell choice (`dependencies.taskShell`); absent: this worker's environment decides, as for every sandbox. */
  taskShell: TaskShellSelection | undefined;
  /** The stage's task sandbox: the one the agent's operation used (stopped before the first round). */
  sandbox: TaskSandbox | undefined;
  devcontainer: boolean;
  /** Informational only: with a task sandbox the stage's bash operations ARE the sandbox's (run-task.ts), so they never decide; without one, `devcontainer` or `localShell` already does. */
  bashOperations: boolean;
  localShell: boolean;
  testServices: boolean;
  rootPath: string;
  operationId: string;
  repositories: readonly CandidateRepositoryInput[];
  candidate: readonly CandidateRepositoryIdentity[];
  progress: (message: string) => void;
  /**
   * Where a round's mounted folders are made, and the folder a hosted worker and the host's Docker see at the same path (environment-run-git.ts `defaultCopyRoot`). Default: the temporary directory and `RUNTIME_ROOT`. A test names its own
   * pair to stand in for the host's mount; the rule (on a hosted worker, the base must be inside the shared folder) is the real one.
   */
  sharedFolders?: { base: string; runtimeRoot: string } | undefined;
  /** PC2: the operation's `package-cache` callback; a round fills a local miss from the project's package cache before it prefetches. Absent: no package cache. */
  packageCache?: PackageCacheCallback | undefined;
}

/**
 * The proof round of this stage, or the reason there is none (the checks then run as they always did: a dev container, the local shell, a sealed round with test services whose worker cannot make a clean copy, runners a test injected). A
 * task WITH test services gets a SEALED round (CLEAN-PROOF-2): it makes the clean checkout and installs the dependencies, and the services' own sealed round runs the checks in it.
 */
export function proofRoundOrReason(input: ProofRoundWiring): { round: ProofRound } | { reason: string } {
  const shell = input.taskShell ?? taskShellSelection();
  const unavailable = unavailableReason(input, shell);
  if (unavailable !== undefined) return { reason: unavailable };
  const environment = (shell.kind === "sandbox" ? shell.environment : undefined) ?? process.env;
  const image = (shell.kind === "sandbox" ? shell.image : undefined) ?? environment[TASK_SANDBOX_IMAGE_ENVIRONMENT]!;
  const root = resolve(input.rootPath);
  const repositories = repositoriesOf(input, root);
  if (typeof repositories === "string") return { reason: repositories };
  return { round: createProofRound({
    rootPath: root, repositories, agentSandbox: input.sandbox, image, progress: input.progress, ...(input.testServices ? { sealed: true } : {}),
    dependencyRoot: dependencyRootOf(environment),
    scratch: (prefix) => makeWorkerScratch(prefix),
    // The folders a round's container mounts: on a hosted worker its containers are siblings on the host's Docker, so a bind of the worker container's own /tmp would be an empty folder on the host. The setup's clean copy uses the same
    // folder (one the worker and Docker see at the same path, hidden from the agent's sandbox); where there is none, the round is not made and says so.
    mountableScratch: (prefix) => defaultCopyRoot({ ...process.env, ...environment }, input.sharedFolders?.base, input.sharedFolders?.runtimeRoot, prefix),
    newSandbox: roundSandboxFactory(input, shell),
    ...(input.packageCache === undefined ? {} : { remote: remoteDependencyTier({ callback: input.packageCache, log: (message) => console.log(JSON.stringify({ component: "worker", event: "package_cache", message })) }) }),
  }) };
}

/**
 * The containers of a round (its sides, the prefetch, the install). CLEAN-PROOF-2: a task with a model helper has its model names blocked in the working sandbox. Every container of a round blocks the same names (so a check never reaches a real
 * model host), but is NOT on the helper's network and does not own the helper (the working sandbox does): the names then point at an address nothing answers, which is "blocked by name". The prefetch is blocked the same way: Gradle's
 * prefetch runs the side's own build logic (the candidate's, for the candidate side) with the network, and it must never reach a model host the working sandbox could not.
 */
export function roundSandboxFactory(input: Pick<ProofRoundWiring, "sandbox" | "operationId">, shell: TaskShellSelection): (rootPath: string, purpose: "round" | "prefetch" | "install", extras?: { reportsPath?: string }) => TaskSandbox {
  return (rootPath, purpose, extras) => {
    const made = taskSandboxFor(shell, { rootPath, taskId: `${input.operationId}-${purpose}`, ...inheritedModelBlock(input.sandbox), ...(extras?.reportsPath === undefined ? {} : { reportsPath: extras.reportsPath }) });
    if (made === undefined) throw new Error("this worker has no task sandbox to make a clean round in");
    return made;
  };
}

/** Why this stage cannot make a clean round (the words the results carry when it is a task with test services), or undefined when it can. */
function unavailableReason(input: ProofRoundWiring, shell: TaskShellSelection): string | undefined {
  if (input.injectedRunners !== undefined) return "this stage's checks ran on runners the worker was given, not on a fresh container";
  if (input.sandbox === undefined || input.localShell) return "this worker ran the task's commands outside a task sandbox";
  if (input.devcontainer) return "this project's checks run in its dev container";
  if (shell.kind !== "sandbox") return "this worker has no task sandbox to make a clean copy in";
  const image = shell.image ?? (shell.environment ?? process.env)[TASK_SANDBOX_IMAGE_ENVIRONMENT];
  return image === undefined || image === "" ? "this worker has no task sandbox image to make a clean copy with" : undefined;
}

/** The repositories of the round with the commits the broker bound, or the reason there are none to check out. */
function repositoriesOf(input: ProofRoundWiring, root: string): ProofRepository[] | string {
  const repositories: ProofRepository[] = [];
  for (const repository of input.repositories) {
    const identity = input.candidate.find((entry) => entry.repositoryId === repository.repositoryId);
    if (identity === undefined) return "the committed candidate of a repository was not known";
    repositories.push({
      repositoryId: repository.repositoryId, directory: resolve(repository.directory), path: relative(root, resolve(repository.directory)) || ".",
      baseCommit: repository.baseCommitSha, candidateCommit: identity.commitSha, candidateTree: identity.treeSha,
    });
  }
  return repositories.length === 0 ? "the task has no repository to check out" : repositories;
}

/** CLEAN BUILD PROOF: the round of a coding run's comparison, made once the candidate is committed (verification/clean-build-proof.ts): `proofRoundOrReason` for the candidate it is given. */
export const cleanRoundMakerOf = (input: Omit<ProofRoundWiring, "candidate">) => (candidate: ProofRoundWiring["candidate"]): ReturnType<typeof proofRoundOrReason> => proofRoundOrReason({ ...input, candidate });

/** The image a task sandbox starts from (the invocation's choice, else this worker's environment), or undefined when the shell is not a sandbox or names none. */
export function taskImageOf(shell: TaskShellSelection): string | undefined {
  const image = shell.kind === "sandbox" ? shell.image ?? (shell.environment ?? process.env)[TASK_SANDBOX_IMAGE_ENVIRONMENT] : undefined;
  return image === undefined || image === "" ? undefined : image;
}

/** The proof round of this stage, or undefined when the stage's checks do not run in a plain task sandbox (they then run as before). */
export function proofRoundFor(input: ProofRoundWiring): ProofRound | undefined {
  const made = proofRoundOrReason(input);
  return "round" in made ? made.round : undefined;
}

/** What the CHECKS stage uses: the runners (clean rounds, or the `fallback` the stage always had), how it says the round's notes in its progress, and how it ends the round. */
export interface StageProof {
  runners: CheckRunners;
  /** Whether the stage made a proof round (its checks run on clean checkouts); false: they run on the `fallback` runners, in the work tree. */
  clean: boolean;
  /** Before the checks run: with no proof round, deletes the work tree's untracked regenerable caches (`__pycache__`, folders with a signed `CACHEDIR.TAG`) the base does not track (work-tree-proof-guard.ts); nothing with one. */
  beforeChecks(): Promise<void>;
  /**
   * For a task with test services: the clean roots its sealed rounds mount (`TestServicesRun.useCleanRoots`), or, when this stage cannot make a clean round, the reason (`markNotClean`: the results say they were not on a clean copy).
   * Absent for a task without test services.
   */
  services: { roots: CleanRoundRoots } | { notClean: string } | undefined;
  sayNotes(): Promise<void>;
  /** P2: the project's test runners' own reports, per command run in the clean round (none when the stage made no round). */
  reports(): CommandRun[];
  close(): Promise<void>;
}

export function stageProof(input: ProofRoundWiring & { fallback(): CheckRunners; say(message: string): Promise<unknown> }): StageProof {
  const made = proofRoundOrReason(input);
  const round = "round" in made ? made.round : undefined;
  let said = 0;
  return {
    clean: round !== undefined,
    async beforeChecks() {
      if (round === undefined) await purgeRegenerableCaches(input.repositories.map((repository) => ({ directory: repository.directory, baseCommitSha: repository.baseCommitSha })));
    },
    runners: round === undefined ? fallbackRunners(input, "reason" in made ? made.reason : undefined) : round.runners,
    services: !input.testServices ? undefined
      : round === undefined ? { notClean: "reason" in made ? made.reason : "this worker could not make a clean copy" }
        : { roots: { sealedRoot: () => round.sealedRoot(), reportRoot: () => round.runners.reportRoot!(), originalCode: round.runners.originalCode!, markEntries: (entries) => round.runners.markEntries!(entries) } },
    async sayNotes() {
      const notes = round === undefined ? [] : round.notes();
      for (const message of notes.slice(said)) await input.say(message);
      said = notes.length;
    },
    reports: () => (round === undefined ? [] : round.reports()),
    async close() { if (round !== undefined) await round.close(); },
  };
}

/**
 * CLEAN-PROOF-2: the runners the stage always had, when it cannot make a clean round. Every result that ran on them says it was not on a clean copy, with the reason (a dev container, the local shell, no sandbox image), never silently.
 * A task with test services is labelled by its sealed rounds instead (`bindTestServicesToProof`); runners a test injected are left as they are (a seam the worker never sets).
 */
function fallbackRunners(input: Pick<ProofRoundWiring, "testServices" | "injectedRunners"> & { fallback(): CheckRunners }, reason: string | undefined): CheckRunners {
  if (input.injectedRunners !== undefined) return input.fallback();
  // Hotfix H2: the fallback runs in the work tree, so it writes no bytecode there (work-tree-proof-guard.ts).
  const runners = withoutBytecodeWrites(input.fallback());
  if (input.testServices || reason === undefined) return runners;
  const note = notCleanNoteOf(reason);
  const ran = (entry: CheckEntry): boolean => entry.after === "passed" || entry.after === "failed" || entry.after === "timed_out";
  return {
    ...runners,
    markEntries(entries) {
      const inner = runners.markEntries === undefined ? [...entries] : runners.markEntries(entries);
      return inner.map((entry) => (ran(entry) ? { ...entry, proofNote: joinProofNotes(entry.proofNote, note)! } : entry));
    },
  };
}

/** CLEAN-PROOF-2: a task with test services checks in the services' sealed rounds: they mount the clean checkout the stage's proof round makes, or, when the stage cannot make one, their results say they were not on a clean copy. */
export function bindTestServicesToProof(testServices: Pick<TestServicesRun, "useCleanRoots" | "markNotClean"> | undefined, proof: Pick<StageProof, "services">): void {
  if (testServices === undefined || proof.services === undefined) return;
  if ("roots" in proof.services) testServices.useCleanRoots(proof.services.roots);
  else testServices.markNotClean(proof.services.notClean);
}
