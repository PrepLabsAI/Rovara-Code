// CLEAN-PROOF: where a verification retry (the CHECKS stage) gets its proof round (proof-round.ts). One decision: does this stage run its checks in the task sandbox of a worker that can make a clean round? Then the checks go to a
// fresh container over a clean checkout of the exact commits; otherwise they run as they always did (a dev container, the local shell, a sealed round with test services, runners a test injected), and the result says nothing more.
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { CheckRunners } from "./verification/checks.js";
import type { CandidateRepositoryIdentity, CandidateRepositoryInput } from "./verification/candidate.js";
import { createProofRound, type ProofRound, type ProofRepository } from "./proof-round.js";
import { TASK_SANDBOX_IMAGE_ENVIRONMENT, taskSandboxFor, taskShellSelection, type TaskShellSelection, type TaskSandbox } from "./task-sandbox.js";
import { toolStoreRoot } from "./tool-store.js";
import { makeWorkerScratch } from "./worker-scratch.js";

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
}

/** The proof round of this stage, or undefined when the stage's checks do not run in a plain task sandbox (they then run as before). */
export function proofRoundFor(input: ProofRoundWiring): ProofRound | undefined {
  if (input.injectedRunners !== undefined || input.sandbox === undefined || input.devcontainer || input.localShell || input.testServices) return undefined;
  const shell = input.taskShell ?? taskShellSelection();
  if (shell.kind !== "sandbox") return undefined;
  const environment = shell.environment ?? process.env;
  const image = shell.image ?? environment[TASK_SANDBOX_IMAGE_ENVIRONMENT];
  if (image === undefined || image === "") return undefined;
  const root = resolve(input.rootPath);
  const repositories: ProofRepository[] = [];
  for (const repository of input.repositories) {
    const identity = input.candidate.find((entry) => entry.repositoryId === repository.repositoryId);
    if (identity === undefined) return undefined;
    repositories.push({
      repositoryId: repository.repositoryId, directory: resolve(repository.directory), path: relative(root, resolve(repository.directory)) || ".",
      baseCommit: repository.baseCommitSha, candidateCommit: identity.commitSha, candidateTree: identity.treeSha,
    });
  }
  if (repositories.length === 0) return undefined;
  return createProofRound({
    rootPath: root, repositories, agentSandbox: input.sandbox, image, progress: input.progress,
    dependencyRoot: toolStoreRoot(environment) ?? join(tmpdir(), "rovara-dependency-store"),
    scratch: (prefix) => makeWorkerScratch(prefix),
    newSandbox: (rootPath, purpose) => {
      const made = taskSandboxFor(shell, { rootPath, taskId: `${input.operationId}-${purpose}` });
      if (made === undefined) throw new Error("this worker has no task sandbox to make a clean round in");
      return made;
    },
  });
}

/** What the CHECKS stage uses: the runners (clean rounds, or the `fallback` the stage always had), how it says the round's notes in its progress, and how it ends the round. */
export interface StageProof {
  runners: CheckRunners;
  sayNotes(): Promise<void>;
  close(): Promise<void>;
}

export function stageProof(input: ProofRoundWiring & { fallback(): CheckRunners; say(message: string): Promise<unknown> }): StageProof {
  const round = proofRoundFor(input);
  let said = 0;
  return {
    runners: round === undefined ? input.fallback() : round.runners,
    async sayNotes() {
      const notes = round === undefined ? [] : round.notes();
      for (const message of notes.slice(said)) await input.say(message);
      said = notes.length;
    },
    async close() { if (round !== undefined) await round.close(); },
  };
}
