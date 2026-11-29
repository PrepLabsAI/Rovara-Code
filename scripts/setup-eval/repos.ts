// The repositories the setup scorecard runs (tests/setup-eval/repos.json), and the rules the file must keep. Pure: no network, no file reads here.
//
// Each entry is one Rovara PROJECT made of one or two repositories. A project reads a repository through the code host's installation, and a public repository cannot be installed by itself, so every
// repository is a FORK in an account where the beta app is installed. The fork's owner is not in the file: the operator names it when a pass runs (`--fork-owner`). `commit` pins the upstream commit the fork's
// default branch must be at (a setup run reads the default branch's head, so a pin the fork has moved past is a different test).
import { z } from "zod";

/** Which kind of repository this is for the scorecard's expectation: green install, needs a toolchain the sandbox lacks, downloads a browser for its tests, or asks for a private package. */
export const SETUP_EVAL_EXPECTED_CLASSES = ["install_green", "needs_toolchain", "needs_chrome", "private_package"] as const;
export type SetupEvalExpectedClass = (typeof SETUP_EVAL_EXPECTED_CLASSES)[number];
export const SETUP_EVAL_MANAGERS = ["npm", "yarn", "pnpm", "uv", "poetry", "maven", "gradle", "go", "cargo"] as const;
export const SETUP_EVAL_LANGUAGES = ["node", "python", "java", "kotlin", "go", "rust"] as const;

/** How many repositories the small pass (run after each ordinary change) takes. */
export const QUICK_PASS_SIZE = 3 as const;

const SHA = /^[0-9a-f]{40}$/u;
const NAME = /^[a-z0-9][a-z0-9-]{0,48}$/u;
const UPSTREAM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u;
const FORK = /^[A-Za-z0-9._-]{1,100}$/u;
/** A file path inside the repository: relative, no climbing out, no empty step. */
const PATCH_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._@/-]{1,200}$/u;

const RepositorySchema = z.object({
  upstream: z.string().regex(UPSTREAM, "owner/name"),
  commit: z.string().regex(SHA, "a full lower-case commit sha"),
  fork: z.string().regex(FORK, "a repository name"),
}).strict();

/**
 * The private-package simulation: files to add (and dependencies to declare) on top of `commit` in the fork, so the project asks for a package from a registry the sandbox cannot reach. `patchedCommit` is the fork's own commit once the owner
 * has made it (null until then); a pass refuses to run the entry while it is null.
 */
const PatchSchema = z.object({
  files: z.array(z.object({ path: z.string().regex(PATCH_PATH, "a path inside the repository"), content: z.string().min(1).max(4_000) }).strict()).min(1).max(4),
  /** Dependencies to add to the repository's package.json (a scope the `.npmrc` above points at a registry that does not exist). */
  addDependencies: z.record(z.string().regex(/^@?[a-z0-9][a-z0-9._/-]{0,100}$/u), z.string().regex(/^\d+\.\d+\.\d+$/u)).optional(),
  patchedCommit: z.string().regex(SHA).nullable(),
}).strict();

const EntrySchema = z.object({
  name: z.string().regex(NAME),
  /** The Rovara project name the operator registers on beta for this entry. */
  project: z.string().regex(NAME),
  language: z.enum(SETUP_EVAL_LANGUAGES),
  manager: z.enum(SETUP_EVAL_MANAGERS),
  expectedClass: z.enum(SETUP_EVAL_EXPECTED_CLASSES),
  /** In the small pass. */
  quick: z.boolean(),
  /** The upstream's licence as read from its LICENSE file; only permissive ones are used. */
  licence: z.enum(["MIT", "Apache-2.0", "BSD-3-Clause", "MIT OR Apache-2.0"]),
  repositories: z.array(RepositorySchema).min(1).max(2),
  patch: PatchSchema.optional(),
}).strict().superRefine((entry, context) => {
  if ((entry.expectedClass === "private_package") !== (entry.patch !== undefined)) {
    context.addIssue({ code: "custom", message: "a patch belongs to the private-package entry, and that entry has one", path: ["patch"] });
  }
  if (entry.patch !== undefined && entry.repositories.length !== 1) context.addIssue({ code: "custom", message: "a patch is for a single repository", path: ["repositories"] });
});

export const SetupEvalReposFileSchema = z.object({ version: z.literal(1), repos: z.array(EntrySchema).min(1) }).strict().superRefine((file, context) => {
  const seen = (label: string, values: string[]): void => {
    if (new Set(values).size !== values.length) context.addIssue({ code: "custom", message: `${label} must be unique`, path: ["repos"] });
  };
  seen("names", file.repos.map((entry) => entry.name));
  seen("projects", file.repos.map((entry) => entry.project));
  seen("upstreams", file.repos.flatMap((entry) => entry.repositories.map((repository) => repository.upstream)));
  seen("forks", file.repos.flatMap((entry) => entry.repositories.map((repository) => repository.fork)));
});

export type SetupEvalReposFile = z.infer<typeof SetupEvalReposFileSchema>;
export type SetupEvalRepo = z.infer<typeof EntrySchema>;

/** The entries of the small pass, in the file's order. */
export function quickRepos(repos: readonly SetupEvalRepo[]): SetupEvalRepo[] {
  return repos.filter((repo) => repo.quick);
}

/** The commit a fork's default branch must be at for this entry: the patch commit when there is a patch, else the pinned upstream commit of each repository. Null while a patch commit is not made yet. */
export function expectedForkCommits(repo: SetupEvalRepo): Array<{ fork: string; commit: string }> | null {
  if (repo.patch !== undefined) {
    return repo.patch.patchedCommit === null ? null : [{ fork: repo.repositories[0]!.fork, commit: repo.patch.patchedCommit }];
  }
  return repo.repositories.map((repository) => ({ fork: repository.fork, commit: repository.commit }));
}
