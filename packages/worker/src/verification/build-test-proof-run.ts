// FAIL BEFORE, PASS AFTER in Build (see build-test-proof.ts): the run itself. It decides whether a change is exempt, and otherwise hands the project's own checks to
// `runTestProof` (the same comparison the Check stage keeps, the same detectors: nothing here is language-specific). It never throws except for an agent's files
// that could not be put back, which must stop the task.
import type { CheckRunners } from "./checks.js";
import type { NewTestsComparison, NewTestsComparisonInput } from "./build-test-proof.js";
import { git, isWorkspaceUnsafe, type OriginalCode, type OriginalCodeRepository } from "./original-code.js";
import { isDocumentationPath } from "./review.js";
import { runTestProof, type TestProofRepository } from "./test-proof.js";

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
  repositories(): Promise<{ repositories: readonly TestProofRepository[]; candidateDigest: string }>;
  runners: CheckRunners;
  rootPath: string;
  /** The original-code provider (the same the Check stage uses, with the candidate's report files discarded before each run). */
  originalCode?: ((repositories: OriginalCodeRepository[]) => OriginalCode) | undefined;
  /** The candidate's structured reports from the runners (`workspace-reports.ts`), read when the comparison starts: the head rows the per-test and weakening readings use. Absent: the reports a command already writes, as before. */
  headReports?: () => Parameters<typeof runTestProof>[0]["headReports"];
  /** Tests supply a fake. */
  runProof?: typeof runTestProof;
}

/**
 * The port the verification extension calls once the project's checks have passed on the candidate. Documentation- or configuration-only changes are exempt. Any failure
 * to compare (no original code, a fault) is `undefined`: nothing is claimed and the builder is not asked for anything. Only a workspace that cannot be trusted is rethrown.
 */
export function newTestsComparison(dependencies: NewTestsComparisonDependencies): (input: NewTestsComparisonInput) => Promise<NewTestsComparison | undefined> {
  const run = dependencies.runProof ?? runTestProof;
  return async (input) => {
    try {
      const { repositories, candidateDigest } = await dependencies.repositories();
      const changed = (await Promise.all(repositories.map(async (repository) => await changedPaths(repository)))).flat();
      if (changed.length > 0 && changed.every(isDocumentationOrConfigPath)) return { kind: "exempt" };
      const proof = await run({
        plan: input.plan, newEntries: input.entries, runners: dependencies.runners, repositories, candidateDigest, rootPath: dependencies.rootPath,
        signal: input.signal, budgetMs: input.budgetMs, ...(dependencies.originalCode === undefined ? {} : { originalCode: dependencies.originalCode }),
        ...((): Pick<Parameters<typeof runTestProof>[0], "headReports" | "untrustedReports"> => { const reports = dependencies.headReports?.(); return reports === undefined || reports.length === 0 ? {} : { headReports: reports, untrustedReports: true }; })(),
      });
      return { kind: "compared", proof };
    } catch (error) {
      if (isWorkspaceUnsafe(error)) throw error;
      return undefined;
    }
  };
}
