// The Environment of a repository, as a client reads and saves it (ENVREC). One record per repository of a project: the lines that install what the repository needs, and the checks a task is held to, in the order
// they run. Revisions are immutable and numbered per repository; the project keeps one `current` revision per repository and a task pins the revision it started with. A repository with no record is "not set up yet":
// a task runs with nothing installed there, and says so.
//
// A line is TEXT: one shell line, exactly as a person would type it (`npm ci`, `source .venv/bin/activate && pip install -r requirements.txt`). Where a line came from (`source`) is set by Code, never by the caller.
//
// Readers are tolerant (unknown members pass through, an unknown source reads as `unknown`, an unknown check kind is dropped, no length cap is enforced on read); the save request is strict about what it accepts.
// This package imports nothing of Code's: the fixed words below are the ones Code and a client both say.
import { z } from "zod";
import { PendingSchema } from "./package-key-words.js";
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
  pending: "Saved. It still waits for a package token or value you have not given yet, so it has not been checked on a clean copy.",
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

/** Each saved check's own time limit: what a check gets when none is stored, and the most a project administrator may give it (seconds). A reader that finds no `timeoutSeconds` uses the default. */
export const ENVIRONMENT_CHECK_TIMEOUT = { defaultSeconds: 600, maxSeconds: 1800 } as const;
/** The seconds a check may run: the one reader of a stored `timeoutSeconds` (CHECKS, PACKAGE-KEY-WIRING) must use this, never the stored value as it is. None or an unusable value gives the default; one above the ceiling gives the ceiling. */
export function checkTimeoutSeconds(check: { timeoutSeconds?: number | undefined }): number {
  const stored = check.timeoutSeconds;
  if (typeof stored !== "number" || !Number.isFinite(stored) || stored < 1) return ENVIRONMENT_CHECK_TIMEOUT.defaultSeconds;
  return Math.min(Math.floor(stored), ENVIRONMENT_CHECK_TIMEOUT.maxSeconds);
}
/**
 * What a person must look at before a draft is saved (SAVE, owner 2026-11-30): each edit the AI made against what the repository's files, the scan or the saved revision said. Bounded (`ENVIRONMENT_REVIEW_MAX` items, the rest
 * counted in `more`); `words` is the whole sentence in fixed words, built from the line or check text (already refused if it held a secret) and the AI's one-line reason, never from free text.
 */
export const ENVIRONMENT_REVIEW_MAX = 10;
export const ENVIRONMENT_REVIEW_KINDS = ["added", "changed", "removed"] as const;
export const ENVIRONMENT_REVIEW_AREAS = ["install", "check", "claim"] as const;
export const EnvironmentReviewItemSchema = z.object({
  kind: z.enum(ENVIRONMENT_REVIEW_KINDS).catch("changed"), area: z.enum(ENVIRONMENT_REVIEW_AREAS).catch("check"),
  /** The line or check as it reads now (for `removed`, as it read before). */
  text: z.string(),
  /** `changed` only: what it read before (a check whose command changed). */
  before: z.string().optional(),
  /** Where the line stood before the edit (absent for `added`): the kind of source and the file it was found in. */
  from: z.object({ kind: z.string(), file: z.string().optional() }).passthrough().optional(),
  /** The AI's one-line reason, when it gave one. */
  why: z.string().optional(),
  words: z.string(),
}).passthrough();
export type EnvironmentReviewItem = z.infer<typeof EnvironmentReviewItemSchema>;
export const EnvironmentReviewSchema = z.object({ items: z.array(EnvironmentReviewItemSchema), /** How many more edits there are than the items listed. */ more: z.number().int().min(0).catch(0) }).passthrough();
export type EnvironmentReview = z.infer<typeof EnvironmentReviewSchema>;
/** The fixed words of a review item. */
export const ENVIRONMENT_REVIEW_WORDS = {
  added: (area: string, text: string, why?: string): string => `Added by Rovara's AI: ${area === "check" ? "check " : ""}\`${text}\`${why === undefined ? "" : ` (${why})`}`,
  /** A line or check the saved version does not hold, found in the repository's own files (a person may have taken it out on purpose). */
  addedFrom: (area: string, text: string, from: string, why?: string): string => `Not in your saved version, added (${from}): ${area === "check" ? "check " : ""}\`${text}\`${why === undefined ? "" : ` (${why})`}`,
  reordered: "Changed: the order of the install lines",
  reorderedChecks: "Changed: the order of the checks",
  removed: (area: string, text: string, from: string, why?: string): string => `Removed: ${area === "check" ? "check " : ""}\`${text}\` (${from})${why === undefined ? "" : ` (${why})`}`,
  changed: (text: string, before: string, from: string, why?: string): string => `Changed: check \`${before}\` (${from}) -> \`${text}\`${why === undefined ? "" : ` (${why})`}`,
  changedFields: (text: string, fields: string, from: string, why?: string): string => `Changed: check \`${text}\` (${from}): its ${fields} changed${why === undefined ? "" : ` (${why})`}`,
  noTests: "AI said: no automated tests",
  claim: "Rovara's AI says this repository has no automated tests",
  more: (count: number): string => `and ${count} more`,
} as const;

/** What a check did before any task touched the repository: `failing` means it was already broken, so a task is judged only on checks it newly breaks. Set by Code (the checks lane), never by a caller. */
export const EnvironmentBaselineSchema = z.object({ status: z.enum(["passing", "failing"]), at: z.string() }).passthrough();
export type EnvironmentBaseline = z.infer<typeof EnvironmentBaselineSchema>;
/** A package token or value the install needs that nobody gave yet (a name only, never a value). A repository with these is saved and reads as pending. */
export const EnvironmentPendingSchema = z.object({ kind: z.enum(["token", "secret"]).catch("secret"), name: z.string().max(100).optional() }).passthrough();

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
  /** SAVE: this check's own time limit in seconds (reader-tolerant: absent or unreadable = `ENVIRONMENT_CHECK_TIMEOUT.defaultSeconds`; a reader never uses more than `maxSeconds`). */
  timeoutSeconds: z.number().int().min(1).optional().catch(undefined),
  /** SAVE: how the check stood before any task (absent: not measured). */
  baseline: EnvironmentBaselineSchema.optional().catch(undefined),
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
  /** SAVE: set when this revision is an earlier revision put back (its lines are that revision's). */
  restoredFrom: z.number().int().min(1).optional().catch(undefined),
  /** SAVE: a Get ready run proved exactly these lines on a clean copy (a save of its draft with the lines unchanged, Rovara's own save, or a restore of such a revision). Absent: nobody proved them. */
  proved: z.boolean().optional().catch(undefined),
  /** SAVE: what the install still waits for (names of package tokens or values nobody gave yet). The setup is saved anyway; the repository reads as pending. */
  pending: z.array(EnvironmentPendingSchema).optional().catch(undefined),
}).passthrough();
export type EnvironmentRevision = z.infer<typeof EnvironmentRevisionSchema>;

/** How a repository stands on the Environment tab, in fixed words (Cloud draws them; it never words them). `ready`: proved on a clean copy; `works_with_limits`: saved, not proved; `needs_you`: the saved record cannot be used; `not_ready`: nothing saved. */
export const ENVIRONMENT_READINESS_KEYS = ["ready", "works_with_limits", "needs_you", "not_ready"] as const;
export const ENVIRONMENT_READINESS_WORDS: Record<(typeof ENVIRONMENT_READINESS_KEYS)[number], { words: string; detail: string }> = {
  ready: { words: "Ready", detail: "Rovara installed this repository and ran its checks on a clean copy of the code." },
  works_with_limits: { words: "Works with limits", detail: "A setup is saved, but nobody has checked it on a clean copy. Run Get ready to check it." },
  needs_you: { words: "Needs you", detail: "The saved setup cannot be used. Run Get ready, or save a new one." },
  not_ready: { words: "Not ready", detail: ENVIRONMENT_WORDS.notSetUp },
};
export const EnvironmentReadinessSchema = z.object({ key: z.enum(ENVIRONMENT_READINESS_KEYS).catch("needs_you"), words: z.string(), detail: z.string() }).passthrough();
export type EnvironmentReadiness = z.infer<typeof EnvironmentReadinessSchema>;
/** How a repository stands, from its state and whether its saved lines were proved. ONE function: Cloud draws the answer and never words it. */
export function environmentReadiness(input: { state: EnvironmentState; proved?: boolean | undefined; pending?: boolean | undefined }): EnvironmentReadiness {
  if (input.state === "set_up" && input.pending === true) return { key: "works_with_limits", words: "Works with limits", detail: ENVIRONMENT_WORDS.pending };
  const key = input.state === "set_up" ? (input.proved === true ? "ready" : "works_with_limits") : input.state === "not_set_up" ? "not_ready" : "needs_you";
  return { key, ...ENVIRONMENT_READINESS_WORDS[key] };
}
/** The project's line: how many repositories are ready of all, and a headline. */
export const EnvironmentSummarySchema = z.object({ ready: z.number().int().min(0), total: z.number().int().min(0), headline: z.string() }).passthrough();
export type EnvironmentSummary = z.infer<typeof EnvironmentSummarySchema>;
export function environmentSummaryOf(repos: ReadonlyArray<{ readiness: { key: string } }>): EnvironmentSummary {
  const ready = repos.filter((repo) => repo.readiness.key === "ready").length;
  const total = repos.length;
  return { ready, total, headline: total === 0 ? "There are no repositories to get ready." : ready === total ? (total === 1 ? "The repository is ready." : `All ${total} repositories are ready.`) : `${ready} of ${total} ${total === 1 ? "repository is" : "repositories are"} ready.` };
}

/** One repository of the project, as `GET /v1/dev/projects/{project}/environment` shows it. `current` is present only for `set_up`. */
export const EnvironmentRepoViewSchema = z.object({
  repo: z.string(),
  state: z.enum(ENVIRONMENT_STATES).catch("unreadable"),
  words: z.string().optional(),
  current: EnvironmentRevisionSchema.optional(),
  /** SAVE (G1): the revision number the pointer names, also for a repository that reads `unreadable` or `address_changed`, so a Save over it can send `expectedRevision`. */
  revision: z.number().int().min(1).optional().catch(undefined),
  /** SAVE (G2): how the repository stands, in fixed words. */
  readiness: EnvironmentReadinessSchema.optional().catch(undefined),
  /** SAVE: what the latest Get ready run's AI changed in this repository that nobody has saved yet (absent when there is nothing waiting). Shown so a person knows what to review. */
  review: EnvironmentReviewSchema.optional().catch(undefined),
  /** What the repository waits for, from the project's last Get ready run (a package token), with the person's skip. Absent when nothing is pending or on an older Code. */
  pending: z.array(PendingSchema).optional().catch(undefined),
}).passthrough();
export const EnvironmentViewSchema = z.object({ repos: z.array(EnvironmentRepoViewSchema), /** SAVE (G2): the project's line. */ summary: EnvironmentSummarySchema.optional().catch(undefined) }).passthrough();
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
  /** A project administrator's time limit for this check, at most `ENVIRONMENT_CHECK_TIMEOUT.maxSeconds`. */
  timeoutSeconds: z.number().int().min(1).max(ENVIRONMENT_CHECK_TIMEOUT.maxSeconds).optional(),
  reportPath: RelativePath.optional(),
  coveragePath: RelativePath.optional(),
  sarifPath: RelativePath.optional(),
  selectArgs: z.array(z.string().min(1).max(256)).max(8).optional(),
});

/**
 * The Environment a person saves for one repository. `expectedRevision` is the revision they opened (0 when none is saved yet); a different current revision refuses the save. Required, except with `draft`: Code then takes
 * it from the draft's own row (the revision the run was made against) and a different one sent is refused as stale. `checks` and `noAutomatedTests` left out mean "unchanged" (SAVE, G13): an edit of the install lines
 * does not have to send back every check field. A `draft` is the Get ready run whose row for this repository the lines were started from: lines equal to the row's keep the row's source, so a Save of Rovara's own
 * work still reads "added by Rovara".
 */
export const EnvironmentSaveRequestSchema = z.object({
  expectedRevision: z.number().int().min(0).optional(),
  install: z.array(SaveLine).max(ENVIRONMENT_LIMITS.install),
  checks: z.array(SaveCheck).max(ENVIRONMENT_LIMITS.checks).optional(),
  /** "The code has no automated tests", with where the session looked. When it was saved is Code's word (the save's own time), never the caller's. */
  noAutomatedTests: z.object({ looked: z.array(z.enum(ENVIRONMENT_TEST_PLACES)).max(ENVIRONMENT_TEST_PLACES.length) }).optional(),
  draft: z.object({ taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/u) }).strict().optional(),
});
export type EnvironmentSaveRequest = z.infer<typeof EnvironmentSaveRequestSchema>;

// ---- SAVE: earlier revisions, putting one back, and builds

/** One saved revision in a repository's history (no lines: a client opens a revision to read them). */
export const EnvironmentRevisionRowSchema = z.object({
  revision: z.number().int().min(1), parent: z.number().int().min(0), digest: z.string(), savedAt: z.string(),
  savedBy: z.object({ kind: z.enum(["person", "agent", "system"]).catch("system"), id: z.string() }).passthrough(), via: z.enum(ENVIRONMENT_SAVED_VIA).catch("person"),
  restoredFrom: z.number().int().min(1).optional().catch(undefined), installLines: z.number().int().min(0), checks: z.number().int().min(0),
}).passthrough();
/** `GET .../environment/{repo}/revisions`: newest first, at most `ENVIRONMENT_REVISIONS_PAGE`; `current` is the revision the next task uses. */
export const ENVIRONMENT_REVISIONS_PAGE = 50;
export const EnvironmentRevisionsSchema = z.object({ repo: z.string(), current: z.number().int().min(0), revisions: z.array(EnvironmentRevisionRowSchema) }).passthrough();
export type EnvironmentRevisions = z.infer<typeof EnvironmentRevisionsSchema>;

/** Put an earlier revision back as a NEW revision (history only goes forward). `expectedRevision` is the revision the person is looking at, as for a save. */
export const EnvironmentRestoreRequestSchema = z.object({ revision: z.number().int().min(1), expectedRevision: z.number().int().min(0) }).strict();
export type EnvironmentRestoreRequest = z.infer<typeof EnvironmentRestoreRequestSchema>;

/** Why a build exists, in fixed words (the saved-image registry's own reasons). */
export const ENVIRONMENT_BUILD_REASONS = ["no_image", "key_changed", "max_age", "stale", "reset"] as const;
/** `ready` is a usable saved machine, `stale` one a task fell back from, `building` and `queued` a rebuild now, `failed` the last build that did not work (the good one, when there is one, stays in use). */
export const ENVIRONMENT_BUILD_RESULTS = ["ready", "stale", "queued", "building", "failed"] as const;
export const EnvironmentBuildSchema = z.object({
  id: z.string(),
  reason: z.enum(ENVIRONMENT_BUILD_REASONS).optional().catch(undefined),
  result: z.enum(ENVIRONMENT_BUILD_RESULTS).catch("failed"),
  /** When the build finished (a ready or stale one) or failed. */
  at: z.string().optional(),
  /** Tasks start from this one now. */
  inUse: z.boolean(),
  /** The fixed word of a failure. */
  failure: z.string().optional(),
}).passthrough();
export type EnvironmentBuild = z.infer<typeof EnvironmentBuildSchema>;
export const EnvironmentBuildsSchema = z.object({
  builds: z.array(EnvironmentBuildSchema),
  /** The person may press Rebuild now (a project administrator). */
  canRebuild: z.boolean(),
  /** The project's own on/off for saved machines; off means every task sets up fresh. */
  enabled: z.boolean().optional(),
}).passthrough();
export type EnvironmentBuilds = z.infer<typeof EnvironmentBuildsSchema>;
export const EnvironmentBuildStartRequestSchema = z.object({ requestId: z.string().uuid() }).strict();
/** `queued`: a rebuild now waits (also the answer to the same press sent again); `in_flight`: one already waits or runs; `cooldown`: pressed less than 15 minutes ago; `nothing_to_do`: nothing to build from yet. */
export const EnvironmentBuildStartedSchema = z.object({ status: z.enum(["queued", "in_flight", "cooldown", "nothing_to_do"]).catch("nothing_to_do"), builds: EnvironmentBuildsSchema }).passthrough();
export type EnvironmentBuildStarted = z.infer<typeof EnvironmentBuildStartedSchema>;
/** The sentence for each answer of Rebuild now. */
export const ENVIRONMENT_BUILD_WORDS = {
  off: "Saved machines are off for this install.",
  queued: "A rebuild is queued.",
  in_flight: "A rebuild is already waiting or running.",
  cooldown: "Rebuild now was pressed a few minutes ago. Try again later.",
  nothing_to_do: "There is nothing to build from yet. Get ready first.",
} as const;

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
