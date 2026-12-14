// TE-H1 browser evidence: the ONE place a stage of the worker asks for the before and after pictures (the CHECKS stage and the end of a coding run, IMPLEMENT, both call it). It only gathers what the stage already holds
// (its runners, sandbox, check-report cleanup, the executor image, the broker's upload) and hands it to `saveBrowserEvidence`; the capture itself, its limits and its fixed reasons are that file's.
import type { BrowserEvidenceRecipe, CandidateRepository, PageCheck, SignedInDispatch } from "@agentx/contracts";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "./browser-evidence-run.js";
import type { DockerCli } from "./docker-cli.js";
import type { TaskInvocationDependencies } from "./run-task.js";
import type { CheckRunners } from "./verification/checks.js";
import type { ProofRound } from "./proof-round.js";
import type { BrowserStageOutcome } from "./proof-pack.js";
import { beforeOriginalRuns, gitOriginalCode, keepingAgentTree } from "./verification/original-code.js";

export type { BrowserStageOutcome };

export type StageBrowserEvidenceInput = Readonly<{
  /** Filled in by the stage as it runs; see `BrowserStageOutcome`. Absent: nothing is reported. */
  outcome?: BrowserStageOutcome | undefined;
  recipe: BrowserEvidenceWorkInput["recipe"];
  /** Rung 2: the approved plan's page checks (a verification run's `browserEvidencePageChecks`). Absent: none. */
  pageChecks?: readonly PageCheck[] | undefined;
  /** Rung 3: the approved plan's signed-in checks (a verification run's `browserEvidenceSignedIn`). Absent: none. */
  signedIn?: SignedInDispatch | undefined;
  repositories: BrowserEvidenceWorkInput["repositories"];
  /** The checked code the pictures are "after": one tree per repository. */
  candidate: ReadonlyArray<Pick<CandidateRepository, "repositoryId" | "treeSha">>;
  rootPath: string;
  runners: Pick<CheckRunners, "kind" | "runProjectCommand" | "sandboxName" | "originalCode" | "freshServices" | "sealedRound" | "endRound">;
  sandboxName: string | undefined;
  dependencies: Pick<TaskInvocationDependencies, "testProofOriginalCode" | "signedInUnitRunner" | "signedInRunnerFor" | "browserEvidenceExecutorImage" | "browserEvidenceSink" | "browserEvidenceSignIn" | "collectBrowserEvidence">;
  /** Deletes the candidate's own check reports before the base code is shown (the original-code round trip leaves them where they are). */
  discardReports: () => Promise<void>;
  docker: Pick<DockerCli, "run" | "execBytes"> | undefined;
  signal: AbortSignal;
  budgetMs: number;
  progress: (message: string) => Promise<unknown>;
}>;

/** Takes the pictures and hands them to the broker. Never throws, except for the faults that must stop the task (`saveBrowserEvidence`). Returns whether an upload was accepted. */
export function saveStageBrowserEvidence(input: StageBrowserEvidenceInput): Promise<boolean> {
  const { dependencies } = input;
  // CLEAN-PROOF-2: runners that name their own container are a clean proof round: the app runs there, on a clean checkout of the side being shown. The "before" is then the round's own original code (its own checkout and container),
  // never the workspace's files swapped in place (the app would not see them), and each side's capture joins the container of that side. The signed-in runner holds ONE container for both sides, so it is not given such a round:
  // its requirements keep the "worker cannot run" row rather than a "before" taken from the candidate.
  const clean = input.runners.sandboxName !== undefined && input.runners.originalCode !== undefined ? { sandboxNameNow: () => input.runners.sandboxName!(), originalCode: input.runners.originalCode } : undefined;
  const signedInRunners = clean === undefined ? { signedInRunner: dependencies.signedInUnitRunner, signedInRunnerFor: dependencies.signedInRunnerFor } : {};
  const saved = saveBrowserEvidence({
    recipe: input.recipe, ...(input.pageChecks === undefined ? {} : { pageChecks: input.pageChecks }), ...(input.signedIn === undefined ? {} : { signedIn: input.signedIn, ...signedInRunners }), repositories: input.repositories, candidateTrees: new Map(input.candidate.map((entry) => [entry.repositoryId, entry.treeSha])), rootPath: input.rootPath, runners: input.runners, sandboxName: input.sandboxName,
    ...(clean === undefined ? {} : { sandboxNameNow: clean.sandboxNameNow }),
    originalCode: beforeOriginalRuns(dependencies.testProofOriginalCode ?? clean?.originalCode ?? gitOriginalCode, input.discardReports), keepAgentTree: keepingAgentTree, docker: input.docker, executorImage: dependencies.browserEvidenceExecutorImage ?? process.env["EXECUTOR_IMAGE"], signal: input.signal,
    budgetMs: input.budgetMs, sink: dependencies.browserEvidenceSink, signIn: dependencies.browserEvidenceSignIn, progress: async (message) => { await input.progress(message); },
    ...(dependencies.collectBrowserEvidence === undefined ? {} : { collect: dependencies.collectBrowserEvidence }),
  });
  return input.outcome === undefined ? saved : saved.then((accepted) => { input.outcome!.saved = accepted; return accepted; });
}

/** Said when a coding run was sent page checks but could not make a clean round: its pictures are kept, its page checks are not judged. */
export const CODING_PAGE_CHECKS_NOT_CLEAN_SENTENCE = "Rovara took the pictures in the coding run's own sandbox, so it did not judge the plan's page checks there: a page check is judged only on a clean copy of the code.";

/**
 * The end of a coding run (IMPLEMENT). Its pictures are taken as they always were (in the agent's task sandbox, on its work tree: visual evidence only). Its page checks (rung 2) give verdicts that can read "Proven", so they are
 * judged ONLY where the agent cannot reach: a clean proof round (CLEAN-PROOF-2, the CHECKS stage's own), which first stops every process the agent left in its sandbox and starts the app in a fresh container over a clean checkout of
 * the exact candidate commit (and of the base commit for "before"), with dependencies Rovara installed, never the agent's ignored files. A worker that cannot make one (a dev container, the local shell, injected runners) takes the
 * pictures without the page checks, and says so: the checks then read "not run", never a verdict from the agent's own sandbox.
 */
export async function saveCodingRunBrowserEvidence(input: StageBrowserEvidenceInput & { cleanRound: () => Pick<ProofRound, "runners" | "close"> | undefined }): Promise<boolean> {
  const { cleanRound, ...stage } = input;
  if (stage.pageChecks === undefined || stage.pageChecks.length === 0) return saveStageBrowserEvidence({ ...stage, pageChecks: undefined });
  const round = cleanRound();
  if (round === undefined) {
    if (stage.outcome !== undefined) stage.outcome.pageChecksJudged = false;
    await stage.progress(CODING_PAGE_CHECKS_NOT_CLEAN_SENTENCE).catch(() => undefined);
    return saveStageBrowserEvidence({ ...stage, pageChecks: undefined });
  }
  try {
    if (stage.outcome !== undefined) stage.outcome.pageChecksJudged = true;
    return await saveStageBrowserEvidence({ ...stage, runners: round.runners });
  } finally {
    await round.close().catch(() => undefined);
  }
}

/** The recipe a coding run was sent for its own pictures: only with `evidenceCapture` (the contract allows the recipe in a coding run only together with it). Undefined for every other run. */
export const codingRunBrowserRecipe = (payload: { workflowMode?: string | undefined; evidenceCapture?: true | undefined; browserEvidence?: BrowserEvidenceRecipe | undefined }): BrowserEvidenceRecipe | undefined =>
  payload.workflowMode === "IMPLEMENT" && payload.evidenceCapture === true ? payload.browserEvidence : undefined;
