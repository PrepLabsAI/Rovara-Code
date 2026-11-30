// The Environment of a repository, as a client reads and saves it (ENVREC). One record per repository of a project: the lines that install what the repository needs, and the checks a task is held to, in the order
// they run. Revisions are immutable and numbered per repository; the project keeps one `current` revision per repository and a task pins the revision it started with. A repository with no record is "not set up yet":
// a task runs with nothing installed there, and says so.
//
// A line is TEXT: one shell line, exactly as a person would type it (`npm ci`, `source .venv/bin/activate && pip install -r requirements.txt`). Where a line came from (`source`) is set by Code, never by the caller.
//
// Readers are tolerant (unknown members pass through, an unknown source reads as `unknown`, an unknown check kind is dropped, no length cap is enforced on read); the save request is strict about what it accepts.
// This package imports nothing of Code's: the fixed words below are the ones Code and a client both say.
import { z } from "zod";
import { ProjectSecretNamesSchema } from "./project-secrets.js";

/** The most lines and checks one repository's record holds, and the longest line (a save above them is refused; a stored record is read whatever its size). */
export const ENVIRONMENT_LIMITS = { install: 64, checks: 32, lineChars: 1024, labelChars: 80 } as const;
/** What all of a project's repositories may hold together: the worker takes at most 64 setup steps, and the workflow at most 32 required checks beside the project's own optional ones. A save that would go over is refused; a task that finds a project over (records saved before a limit) leaves out the repositories that do not fit and says so. */
export const ENVIRONMENT_PROJECT_LIMITS = { install: 64, checks: 32 } as const;
/** Where the Get ready session may say it looked for tests (fixed words; the contract's list). */
export const ENVIRONMENT_TEST_PLACES = ["pytest_config", "tests_folder", "test_py_files", "conftest", "package_scripts", "js_test_files", "go_test_files", "java_src_test", "makefile", "ci_workflows", "readme"] as const;

/** What a check is for (the contract's check kinds). A check with none is any command the project wants run. */
export const ENVIRONMENT_CHECK_KINDS = ["test", "lint", "typecheck", "security", "migration", "build", "smoke", "other"] as const;
/** Where a line came from. Only `person` is written today; the others are what a scan, a CI file, the Get ready session and a learned fix will write. */
export const ENVIRONMENT_SOURCE_KINDS = ["scan", "ci", "agent", "person", "learned"] as const;
/** Who or what saved a revision, and through which door. */
export const ENVIRONMENT_SAVED_VIA = ["person", "auto_save", "session", "cli"] as const;
/** How a repository stands for the person reading it. `address_changed` means the project's repository is now at another address than the record was made for: the record is not used. */
export const ENVIRONMENT_STATES = ["set_up", "not_set_up", "unreadable", "address_changed", "too_large"] as const;
export type EnvironmentState = (typeof ENVIRONMENT_STATES)[number];

/** The sentences the Environment says in fixed words (a task's pull request and a client's tab use these). */
export const ENVIRONMENT_WORDS = {
  stale: "The Environment changed since you opened it. Reload it and try again.",
  notSetUp: "No setup is saved for this repository yet. Run Get ready to save one.",
  unreadable: "The saved setup for this repository could not be read.",
  addressChanged: "This repository is at another address than the one its saved setup was made for.",
  tooLarge: (field: string) => `The project's repositories together would hold more ${field} than a task can run; remove some from the other repositories first.`,
  projectGone: "The project is not active, so nothing was saved.",
  invalid: "The Environment is not valid.",
  strictUnusable: (repos: readonly string[]) => `The saved setup for ${list(repos)} could not be used, so the setup was not checked.`,
  prNotSetUp: (repos: readonly string[]) => `No setup is saved for ${list(repos)}, so nothing was installed there before this work started.`,
  prUnreadable: (repos: readonly string[]) => `The saved setup for ${list(repos)} could not be read, so nothing was installed there before this work started.`,
  prTooLarge: (repos: readonly string[]) => `The saved setup for ${list(repos)} was left out because the project's saved setups together hold more than a task can run, so nothing was installed there before this work started.`,
  prAddressChanged: (repos: readonly string[]) => `The saved setup for ${list(repos)} was made for another repository address, so nothing was installed there before this work started.`,
} as const;
function list(repos: readonly string[]): string {
  const shown = repos.slice(0, 5).join(", ");
  return repos.length > 5 ? `${shown} and ${repos.length - 5} more` : shown;
}

const NoHidden = /^[^\p{Cc}\p{Cf}]*$/u;
const RelativePath = z.string().min(1).max(256).regex(/^[A-Za-z0-9_@%+=:,./-]+$/u).refine((path) => !path.startsWith("/") && !path.split("/").includes(".."), "a relative path");

/** Where a line came from, read tolerantly: a kind this release does not know is `unknown` (never a failed read). */
export const EnvironmentSourceSchema = z.union([
  z.object({ kind: z.literal("scan"), detector: z.string().max(80).optional(), file: z.string().max(256).optional(), quote: z.string().max(1024).optional() }).passthrough(),
  z.object({ kind: z.literal("ci"), file: z.string().max(256).optional(), quote: z.string().max(1024).optional() }).passthrough(),
  z.object({ kind: z.literal("agent") }).passthrough(),
  z.object({ kind: z.literal("person") }).passthrough(),
  z.object({ kind: z.literal("learned"), taskId: z.string().max(80).optional() }).passthrough(),
  z.object({ kind: z.literal("unknown") }).passthrough(),
]).catch({ kind: "unknown" });
export type EnvironmentSource = z.infer<typeof EnvironmentSourceSchema>;

/** `secrets` (SECRETS): the names of the project secrets this line may be given as environment variables. Only a line whose `source` is `person` carries any; a reader that does not know the member passes it through. */
export const EnvironmentLineSchema = z.object({ text: z.string().min(1), source: EnvironmentSourceSchema, secrets: z.array(z.string()).optional().catch(undefined) }).passthrough();
export type EnvironmentLine = z.infer<typeof EnvironmentLineSchema>;

export const EnvironmentCheckSchema = z.object({
  /** The stable id of the check (a lowercase word with dashes or underscores). */
  id: z.string().min(1),
  label: z.string().min(1),
  /** The command, as one line of text. */
  text: z.string().min(1),
  kind: z.enum(ENVIRONMENT_CHECK_KINDS).optional().catch(undefined),
  reportPath: z.string().optional(),
  coveragePath: z.string().optional(),
  sarifPath: z.string().optional(),
  selectArgs: z.array(z.string()).optional(),
  source: EnvironmentSourceSchema,
}).passthrough();
export type EnvironmentCheck = z.infer<typeof EnvironmentCheckSchema>;

/** "The project's code has no automated tests": where the Get ready session looked (fixed words). Means something only while the repository has no check. */
export const EnvironmentNoTestsSchema = z.object({ at: z.string(), looked: z.array(z.string()) }).passthrough();

/** One saved revision of one repository's Environment, as a client reads it. */
export const EnvironmentRevisionSchema = z.object({
  repo: z.string(),
  revision: z.number().int().min(1),
  /** The revision this one was edited from (0 for the first). */
  parent: z.number().int().min(0),
  /** The address the project's repository had when this was saved: the record is used only while the repository is still there. */
  repoUrl: z.string(),
  githubRepositoryId: z.number().int().optional(),
  install: z.array(EnvironmentLineSchema),
  checks: z.array(EnvironmentCheckSchema),
  noAutomatedTests: EnvironmentNoTestsSchema.optional(),
  /** What the revision holds, as a 64-digit hash: a task pins it. */
  digest: z.string(),
  savedAt: z.string(),
  savedBy: z.object({ kind: z.enum(["person", "agent", "system"]).catch("system"), id: z.string() }).passthrough(),
  via: z.enum(ENVIRONMENT_SAVED_VIA).catch("person"),
}).passthrough();
export type EnvironmentRevision = z.infer<typeof EnvironmentRevisionSchema>;

/** One repository of the project, as `GET /v1/dev/projects/{project}/environment` shows it. `current` is present only for `set_up`. */
export const EnvironmentRepoViewSchema = z.object({
  repo: z.string(),
  state: z.enum(ENVIRONMENT_STATES).catch("unreadable"),
  words: z.string().optional(),
  current: EnvironmentRevisionSchema.optional(),
}).passthrough();
export const EnvironmentViewSchema = z.object({ repos: z.array(EnvironmentRepoViewSchema) }).passthrough();
export type EnvironmentView = z.infer<typeof EnvironmentViewSchema>;

/** What the save answers. */
export const EnvironmentSavedSchema = z.object({ repo: z.string(), revision: z.number().int().min(1), digest: z.string() }).passthrough();
export type EnvironmentSaved = z.infer<typeof EnvironmentSavedSchema>;

// ---- what a caller sends (strict about what it accepts; a `source` a caller sends is ignored: Code sets it)

const OneLine = (max: number) => z.string().min(1).max(max).regex(NoHidden, "one plain line");
const SaveLine = z.object({ text: OneLine(ENVIRONMENT_LIMITS.lineChars), secrets: ProjectSecretNamesSchema.optional() });
const SaveCheck = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  label: OneLine(ENVIRONMENT_LIMITS.labelChars),
  text: OneLine(ENVIRONMENT_LIMITS.lineChars),
  kind: z.enum(ENVIRONMENT_CHECK_KINDS).optional(),
  reportPath: RelativePath.optional(),
  coveragePath: RelativePath.optional(),
  sarifPath: RelativePath.optional(),
  selectArgs: z.array(z.string().min(1).max(256)).max(8).optional(),
});

/** The Environment a person saves for one repository. `expectedRevision` is the revision they opened (0 when none is saved yet); a different current revision refuses the save. */
export const EnvironmentSaveRequestSchema = z.object({
  expectedRevision: z.number().int().min(0),
  install: z.array(SaveLine).max(ENVIRONMENT_LIMITS.install),
  checks: z.array(SaveCheck).max(ENVIRONMENT_LIMITS.checks),
  /** "The code has no automated tests", with where the session looked. When it was saved is Code's word (the save's own time), never the caller's. */
  noAutomatedTests: z.object({ looked: z.array(z.enum(ENVIRONMENT_TEST_PLACES)).max(ENVIRONMENT_TEST_PLACES.length) }).optional(),
});
export type EnvironmentSaveRequest = z.infer<typeof EnvironmentSaveRequestSchema>;

export const ENVIRONMENT_EXAMPLE: EnvironmentView = {
  repos: [{
    repo: "api", state: "set_up",
    current: {
      repo: "api", revision: 1, parent: 0, repoUrl: "https://github.com/example/api.git", digest: "a".repeat(64), savedAt: "2026-11-29T12:00:00.000Z", savedBy: { kind: "person", id: "person-1" }, via: "person",
      install: [{ text: "npm ci", source: { kind: "person" } }],
      checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "person" } }],
    },
  }, { repo: "web", state: "not_set_up", words: ENVIRONMENT_WORDS.notSetUp }],
};
