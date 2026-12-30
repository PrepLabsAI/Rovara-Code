// FAIL BEFORE, PASS AFTER in Build (see build-test-proof.ts): the run itself. It decides whether a change is exempt, and otherwise hands the project's own checks to
// `runTestProof` (the same comparison the Check stage keeps, the same detectors: nothing here is language-specific). It never throws except for an agent's files
// that could not be put back, which must stop the task.
import { HIDDEN_ENVIRONMENT_SENTENCE, withheldForHiddenEnvironment } from "../work-tree-proof-guard.js";
import type { CheckRunners } from "./checks.js";
import type { NewTestsComparison, NewTestsComparisonInput } from "./build-test-proof.js";
import { git, isWorkspaceUnsafe, type OriginalCode, type OriginalCodeRepository } from "./original-code.js";
import { isDocumentationPath } from "./review.js";
import { runTestProof, type TestProofRepository } from "./test-proof.js";
import type { CandidateRepositoryIdentity } from "./candidate.js";
import { cleanBuildProof, type CleanRoundMaker } from "./clean-build-proof.js";

/** Data and settings formats: a change that touches only these (and documentation) changes no behaviour a test could prove. */
const CONFIG_FILE = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|properties|env|lock|editorconfig|gitignore|gitattributes)$/iu;

/** A path that is documentation or configuration, never behaviour. */
export function isDocumentationOrConfigPath(path: string): boolean {
  return isDocumentationPath(path) || CONFIG_FILE.test(path.split("/").at(-1) ?? "");
}

/** Every path the candidate changed against the start commit, in one repository. */
async function changedPaths(repository: Pick<TestProofRepository, "directory" | "startCommit" | "candidateTreeSha">): Promise<string[]> {
  const raw = await git(repository.directory, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", `${repository.startCommit}^{tree}`, repository.candidateTreeSha], {}, false);
  return raw.split("\0").filter((path) => path !== "");
}

export interface NewTestsComparisonDependencies {
  /** The prepared repositories as they are now, with the start commit and the candidate's tree, and the candidate's digest. */
  repositories(): Promise<{ repositories: readonly TestProofRepository[]; candidateDigest: string; /** The committed candidate (commit and tree of each repository): the clean proof round checks out exactly these. */ candidate?: readonly CandidateRepositoryIdentity[] }>;
  runners: CheckRunners;
  rootPath: string;
  /** The original-code provider (the same the Check stage uses, with the candidate's report files discarded before each run). */
  originalCode?: ((repositories: OriginalCodeRepository[]) => OriginalCode) | undefined;
  /** The candidate's structured reports from the runners (`workspace-reports.ts`), read when the comparison starts: the head rows the per-test and weakening readings use. Absent: the reports a command already writes, as before. */
  headReports?: () => Parameters<typeof runTestProof>[0]["headReports"];
  /**
   * CLEAN BUILD PROOF (clean-build-proof.ts): the proof round of this run, when it can make one. The passing test checks are run again in it and the comparison is made with its runners and TRUSTED reports; where it cannot, the comparison
   * below runs in the agent's sandbox as before and `onNote` says why. Absent: the agent's sandbox only.
   */
  clean?: {
    makeRound: CleanRoundMaker; onNote?: (message: string) => void; capMs?: number; minBudgetMs?: number;
    /** Called after each clean attempt: with the words of why it did not give the comparison (the reason and the round's notes, redacted and bounded), or undefined when it did. The proof pack keeps the last one (`round.cleanRerunNote`). */
    onFallback?: (note: string | undefined) => void;
  };
  /**
   * Why no clean round is made at all for this run (set where `clean` is absent on purpose, for example when the project's checks use test services): said on the timeline and kept in the proof pack's `round.cleanRerunNote` once a comparison
   * is made without it. Nothing reads it for a verdict.
   */
  cleanNotMade?: { note: string; onNote?: (message: string) => void; onFallback?: (note: string | undefined) => void };
  /**
   * Hotfix H2 (work-tree-proof-guard.ts): whether the work tree holds an environment folder the coder made that the candidate leaves out. When it does, a comparison made in the agent's sandbox (no clean round gave one) is read as not
   * proven. Absent: not asked (a comparison on the sandbox reads as before).
   */
  hiddenEnvironment?: () => Promise<boolean>;
  /** The plan's links to its tests, for the order the kept tests are written in (`RunTestProofOptions.plannedTests`). */
  plannedTests?: readonly string[] | undefined;
  /** Tests supply a fake. */
  runProof?: typeof runTestProof;
}

/** The most the proof pack keeps of why a clean re-run did not give the comparison (`round.cleanRerunNote`). */
export const CLEAN_RERUN_NOTE_MAX = 600;

/** What a clean comparison that reached a proof says on the timeline and keeps in the proof's clean re-run note. */
function sayCleanProof(clean: NonNullable<NewTestsComparisonDependencies["clean"]>, outcome: { notes: readonly string[]; runnerMissing?: string | undefined }): void {
  for (const note of outcome.notes) clean.onNote?.(note);
  clean.onNote?.("Rovara ran the passing test checks again on a clean copy of the code, with the project's own test reports, to compare the new tests with the original code.");
  // A check whose test runner is not installed in the clean copy ran no test: said on the timeline and kept in the proof's clean re-run note (existing words, bounded and redacted), so a missing tool is never read as a failing test.
  if (outcome.runnerMissing === undefined) clean.onFallback?.(undefined);
  else { clean.onNote?.(outcome.runnerMissing); clean.onFallback?.(outcome.runnerMissing.slice(0, CLEAN_RERUN_NOTE_MAX)); }
}

/**
 * CLEAN BUILD PROOF: the comparison on a clean proof round; undefined when it goes on in the agent's sandbox (the reason is said on the timeline); "none" when a check failed on the clean copy and the clean comparison could not finish, so no
 * comparison is made at all.
 */
async function cleanComparison(dependencies: NewTestsComparisonDependencies, input: NewTestsComparisonInput, facts: { repositories: readonly TestProofRepository[]; candidateDigest: string; candidate: readonly CandidateRepositoryIdentity[] }): Promise<NewTestsComparison | "none" | undefined> {
  const { clean } = dependencies;
  if (clean === undefined) {
    const { cleanNotMade } = dependencies;
    if (cleanNotMade !== undefined) { cleanNotMade.onNote?.(cleanNotMade.note); cleanNotMade.onFallback?.(cleanNotMade.note.slice(0, CLEAN_RERUN_NOTE_MAX)); }
    return undefined;
  }
  const outcome = await cleanBuildProof({ makeRound: clean.makeRound, plan: input.plan, entries: input.entries, ...facts, rootPath: dependencies.rootPath,
    signal: input.signal, budgetMs: input.budgetMs, capMs: clean.capMs, minBudgetMs: clean.minBudgetMs, plannedTests: dependencies.plannedTests, ...(dependencies.runProof === undefined ? {} : { runProof: dependencies.runProof }) });
  if (outcome.kind === "proof") {
    sayCleanProof(clean, outcome);
    return { kind: "compared", proof: outcome.proof, cleanReports: outcome.reports };
  }
  if (outcome.kind === "not_attempted") {
    clean.onNote?.(outcome.note);
    clean.onFallback?.(outcome.note.slice(0, CLEAN_RERUN_NOTE_MAX));
    return undefined;
  }
  if (outcome.kind === "no_comparison") {
    const said = `A test check that passed in the agent's own workspace failed on a clean copy of the code, and Rovara could not finish comparing the new tests with the original code there (${outcome.reason}), so it did not compare them.`;
    clean.onNote?.(said);
    clean.onFallback?.(said.slice(0, CLEAN_RERUN_NOTE_MAX));
    return "none";
  }
  if (outcome.reason !== undefined) {
    // The reason (which step failed, and why) and the round's notes stay: on the timeline and in the proof pack, so a "did not run" can be named afterwards.
    const said = `Rovara could not compare the new tests with the original code on a clean copy (${outcome.reason}), so it compared them in the agent's own workspace. The per-test result may be less detailed.`;
    clean.onNote?.(said);
    for (const note of outcome.notes ?? []) clean.onNote?.(note);
    clean.onFallback?.([said, ...(outcome.notes ?? [])].join(" ").slice(0, CLEAN_RERUN_NOTE_MAX));
  } else clean.onFallback?.(undefined);
  return undefined;
}

/**
 * The port the verification extension calls once the project's checks have passed on the candidate. Documentation- or configuration-only changes are exempt. Any failure
 * to compare (no original code, a fault) is `undefined`: nothing is claimed and the builder is not asked for anything. Only a workspace that cannot be trusted is rethrown.
 */
export function newTestsComparison(dependencies: NewTestsComparisonDependencies): (input: NewTestsComparisonInput) => Promise<NewTestsComparison | undefined> {
  const run = dependencies.runProof ?? runTestProof;
  return async (input) => {
    const started = Date.now();
    try {
      const { repositories, candidateDigest, candidate } = await dependencies.repositories();
      const changed = (await Promise.all(repositories.map(async (repository) => await changedPaths(repository)))).flat();
      if (changed.length > 0 && changed.every(isDocumentationOrConfigPath)) return { kind: "exempt" };
      // The fallback below is today's comparison in the agent's sandbox; its reports stay the agent's (untrusted), so a fallback never raises a verdict.
      const clean = candidate === undefined ? undefined : await cleanComparison(dependencies, input, { repositories, candidateDigest, candidate });
      if (clean === "none") return undefined;
      if (clean !== undefined) return clean;
      const hidden = await dependencies.hiddenEnvironment?.() === true;
      const proof = await run({
        plan: input.plan, newEntries: input.entries, runners: dependencies.runners, repositories, candidateDigest, rootPath: dependencies.rootPath,
        // The clean attempt's time (up to its cap) comes out of the same budget: the fallback gets only what is left.
        signal: input.signal, budgetMs: Math.max(0, input.budgetMs - (Date.now() - started)), ...(dependencies.originalCode === undefined ? {} : { originalCode: dependencies.originalCode }),
        ...((): Pick<Parameters<typeof runTestProof>[0], "headReports" | "untrustedReports"> => { const reports = dependencies.headReports?.(); return reports === undefined || reports.length === 0 ? {} : { headReports: reports, untrustedReports: true }; })(),
      });
      if (hidden) (dependencies.clean?.onNote ?? dependencies.cleanNotMade?.onNote)?.(HIDDEN_ENVIRONMENT_SENTENCE);
      return { kind: "compared", proof: hidden ? withheldForHiddenEnvironment(proof) : proof };
    } catch (error) {
      if (isWorkspaceUnsafe(error)) throw error;
      return undefined;
    }
  };
}
