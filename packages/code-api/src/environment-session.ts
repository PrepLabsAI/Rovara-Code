// The Get ready session of a project (SESSION-1): an ordinary agent session that proposes each repository's Environment (install lines and checks), proves it on a clean copy, and ends with ONE row per repository.
// The rows are drafts: nothing is saved until a person saves them with the Environment's own `PUT .../environment/{repo}`. A client reads the run through `GET .../environment/session` and the commands it ran
// through `GET .../environment/session/journal`; both are tolerant readers (unknown members pass through). The words and the one derivation of "how a repository stands" are here, so Code and a client say the same thing.
// This package imports nothing of Code's.
import { z } from "zod";
import { EnvironmentCheckSchema, EnvironmentLineSchema, EnvironmentNoTestsSchema } from "./environment.js";

/** How a repository's part of the run ended. */
export const SESSION_OUTCOMES = ["ok", "limits", "needs_you", "failed"] as const;
/** Why, in a closed list (never a message): what a client words from. */
export const SESSION_REASONS = [
  "install_failed", "needs_code_change", "needs_token", "needs_secret", "needs_address", "needs_version", "needs_choice", "line_refused", "run_budget_used", "slow", "not_checked", "ai_not_set_up", "unreadable",
] as const;
/** How the run itself stands. */
export const SESSION_STATUSES = ["none", "running", "done", "stopped", "failed"] as const;
export const SESSION_TODO_STATES = ["todo", "doing", "done", "skipped"] as const;
export const SESSION_ASK_KINDS = ["token", "secret", "address", "version", "choice"] as const;
/** Where a repository's first lines came from: the saved record, an earlier run's draft that is newer than the record, the free scan, or nothing readable. */
export const SESSION_STARTED_FROM = ["record", "draft", "scan", "none"] as const;
/** How a repository's lines compare with what is saved: nothing saved yet, the same, or different. */
export const SESSION_CHANGES = ["new", "same_as_saved", "differs_from_saved"] as const;
export const SESSION_READINESS_KEYS = ["ready", "works_with_limits", "needs_you", "failed", "getting_ready", "not_started"] as const;
export type SessionReadinessKey = (typeof SESSION_READINESS_KEYS)[number];

/** The most the AI may spend: the whole run, and each repository (a cap, not a floor). Fixed numbers, not a setting. */
export const SESSION_BUDGET_CENTS = { run: 300, repo: 100 } as const;

/** Fixed words. "Checked on a clean copy" is what the run proves; it never says "fresh machine" (a task starting from a saved build is START's proof). */
export const SESSION_WORDS = {
  ready: { words: "Ready", detail: "Every install line ran and passed on a clean copy of the code." },
  works_with_limits: { words: "Works with limits", detail: "The setup is a draft; it was not fully proved on a clean copy. Read the notes before you save." },
  needs_you: { words: "Needs you", detail: "Rovara needs something only a person can give before this repository is ready." },
  failed: { words: "Could not get ready", detail: "Rovara could not make the install lines work. Nothing was saved." },
  getting_ready: { words: "Getting ready", detail: "Rovara is working on this repository now." },
  not_started: { words: "Not started", detail: "Rovara has not looked at this repository in this run." },
  busy: "Rovara is already getting this project ready.",
  none: "No run yet. Press Get ready to start one.",
} as const;

/** The reason each ask kind needs, in plain words (names only; a value is never asked for here). */
export const SESSION_ASK_WORDS: Record<(typeof SESSION_ASK_KINDS)[number], string> = {
  token: "A token for a private package registry is needed. Add it in the project's secrets, then run Get ready again.",
  secret: "A secret the install needs. Add it in the project's secrets, then run Get ready again.",
  address: "The install reaches an address an administrator has not allowed yet.",
  version: "The install needs a tool version Rovara cannot choose for you.",
  choice: "The install needs a choice only a person can make.",
};

const Ask = z.object({ kind: z.enum(SESSION_ASK_KINDS).catch("choice"), name: z.string().max(200).optional(), host: z.string().max(300).optional(), why: z.string().max(400).optional() }).passthrough();
export type SessionAsk = z.infer<typeof Ask>;

export const SessionReadinessSchema = z.object({ key: z.enum(SESSION_READINESS_KEYS).catch("not_started"), words: z.string(), detail: z.string() }).passthrough();
export type SessionReadiness = z.infer<typeof SessionReadinessSchema>;

/** One repository's part of the run: what Rovara proposes (`draft`, the same shape as a saved revision's lines), whether it was proved, and what is open. */
export const SessionRepoSchema = z.object({
  repo: z.string(),
  commit: z.string().optional(),
  startedFrom: z.enum(SESSION_STARTED_FROM).catch("none"),
  readiness: SessionReadinessSchema,
  outcome: z.enum(SESSION_OUTCOMES).optional().catch(undefined),
  reason: z.enum(SESSION_REASONS).optional().catch(undefined),
  draft: z.object({ install: z.array(EnvironmentLineSchema), checks: z.array(EnvironmentCheckSchema), noAutomatedTests: EnvironmentNoTestsSchema.optional() }).passthrough().optional(),
  verified: z.boolean().optional(),
  /** The saved revision this row was made against (absent when nothing was saved). A Save of this row is refused when the repository's revision moved since. */
  baseRevision: z.number().int().min(0).optional().catch(undefined),
  change: z.enum(SESSION_CHANGES).optional().catch(undefined),
  /** The earlier run this row was kept from (Continue): the repository was not run again. */
  carriedFrom: z.string().max(100).optional().catch(undefined),
  asks: z.array(Ask).default([]),
  notes: z.array(z.string()).default([]),
  aiCents: z.number().int().min(0).default(0),
}).passthrough();
export type SessionRepo = z.infer<typeof SessionRepoSchema>;

export const SessionTodoSchema = z.object({ id: z.string(), label: z.string(), state: z.enum(SESSION_TODO_STATES).catch("todo") }).passthrough();
export type SessionTodo = z.infer<typeof SessionTodoSchema>;

/** The ONE read of a run (`GET .../environment/session`). `status: "none"` when the project has never had one. */
export const EnvironmentRunViewSchema = z.object({
  status: z.enum(SESSION_STATUSES).catch("failed"),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  startedAt: z.string().optional(),
  reason: z.enum(["first", "again"]).optional().catch(undefined),
  stop: z.string().optional(),
  failure: z.string().optional(),
  todos: z.array(SessionTodoSchema).default([]),
  repos: z.array(SessionRepoSchema).default([]),
  promptLocations: z.array(z.unknown()).default([]),
  /** Press Continue to run only the repositories that are not ready; derived from the rows. */
  continue: z.object({ available: z.boolean(), repos: z.array(z.string()).default([]) }).passthrough().default({ available: false, repos: [] }),
  /** The AI spent in this run, and in the earlier runs this one continued (a chain of presses shows what each cost). */
  cost: z.object({ aiCents: z.number().int().min(0), earlierAiCents: z.number().int().min(0).optional().catch(undefined) }).passthrough().default({ aiCents: 0 }),
}).passthrough();
export type EnvironmentRunView = z.infer<typeof EnvironmentRunViewSchema>;

/**
 * `continueOf`: the project's last run (ended): repositories that were proved there are kept, the others run (with `repos`: the named ones always run). `note`: what the person typed with the press (1 to 500 characters,
 * never text a program made); it reaches the AI as a framed message from the person. An older Code refuses both (the request is strict), so a client never starts a full run that it labels Continue.
 */
export const EnvironmentSessionStartRequestSchema = z.object({
  requestId: z.string().uuid(), repos: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u)).min(1).max(32).optional(),
  continueOf: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/u).optional(), note: z.string().min(1).max(500).optional(),
}).strict();
export type EnvironmentSessionStartRequest = z.infer<typeof EnvironmentSessionStartRequestSchema>;
export const EnvironmentSessionStartedSchema = z.object({
  sessionId: z.string(), taskId: z.string(), repos: z.array(z.object({ repo: z.string(), startedFrom: z.enum(SESSION_STARTED_FROM).catch("none") }).passthrough()),
  /** Repositories kept from the earlier run (a Continue): they are not run again. */
  carried: z.array(z.object({ repo: z.string() }).passthrough()).optional(),
}).passthrough();
export type EnvironmentSessionStarted = z.infer<typeof EnvironmentSessionStartedSchema>;
export const EnvironmentSessionStopRequestSchema = z.object({ requestId: z.string().uuid() }).strict();

/** The commands the run ran, in order (the read-only Terminal): redacted, each with the last 4 KiB of its output. */
export const EnvironmentSessionJournalSchema = z.object({
  entries: z.array(z.object({ n: z.number().int(), command: z.string(), exitCode: z.number().int().nullable().optional(), tail: z.string().optional() }).passthrough()),
  hosts: z.array(z.object({ host: z.string(), state: z.string() }).passthrough()).default([]),
}).passthrough();

/**
 * How a repository stands, from its row and the run. ONE function: the session read and (later) the Environment read use it. A row with `ok` that was proved on a clean copy is `ready`; an `ok` that was not,
 * or `limits`, is `works_with_limits`; open asks or `needs_you` is `needs_you`; no row is `getting_ready` while the run goes and `not_started` otherwise.
 */
export function repoReadiness(input: { row?: { outcome?: string | undefined; verified?: boolean | undefined; asks?: readonly unknown[] | undefined } | undefined; running: boolean }): SessionReadiness {
  const pick = (key: SessionReadinessKey): SessionReadiness => ({ key, words: SESSION_WORDS[key].words, detail: SESSION_WORDS[key].detail });
  const row = input.row;
  if (row === undefined) return pick(input.running ? "getting_ready" : "not_started");
  if (row.outcome === "failed") return pick("failed");
  if (row.outcome === "needs_you" || (row.asks?.length ?? 0) > 0) return pick("needs_you");
  if (row.outcome === "ok" && row.verified === true) return pick("ready");
  return pick("works_with_limits");
}

/**
 * The run's to-do list, derived from its state and rows (never stored, so a reload shows it). `repos` is in run order; `fixed` is true for a repository whose row spent the AI on a fix.
 * Ids: `scan`, then `install:<repo>`, `fix:<repo>` (only once a fix happened) and `verify:<repo>` per repository, then `report`.
 */
export function todosOf(input: { status: (typeof SESSION_STATUSES)[number]; repos: ReadonlyArray<{ repo: string; hasRow: boolean; fixed?: boolean; carried?: boolean }> }): SessionTodo[] {
  const running = input.status === "running";
  // The first repository without a row, among the ones this run works on, is the one being worked on.
  const current = running ? input.repos.findIndex((repo) => repo.carried !== true && !repo.hasRow) : -1;
  const stateOf = (index: number, hasRow: boolean, working: SessionTodo["state"]): SessionTodo["state"] => (hasRow ? "done" : !running ? "skipped" : index === current ? working : "todo");
  const perRepo = input.repos.flatMap((repo, index): SessionTodo[] => repo.carried === true ? [{ id: `kept:${repo.repo}`, label: `Kept from the earlier run: ${repo.repo}`, state: "done" as const }] : [
    { id: `install:${repo.repo}`, label: `Run the install lines of ${repo.repo}`, state: stateOf(index, repo.hasRow, "doing") },
    ...(repo.fixed === true ? [{ id: `fix:${repo.repo}`, label: `Fix what failed in ${repo.repo}`, state: "done" as const }] : []),
    { id: `verify:${repo.repo}`, label: `Check ${repo.repo} on a clean copy`, state: stateOf(index, repo.hasRow, "todo") },
  ]);
  const scan: SessionTodo = { id: "scan", label: "Read each repository's own files and CI", state: input.repos.some((repo) => repo.hasRow && repo.carried !== true) || !running ? "done" : "doing" };
  return [scan, ...perRepo, { id: "report", label: "Report what is ready", state: reportState(input.status, input.repos.length > 0 && input.repos.every((repo) => repo.hasRow)) }];
}

/**
 * Whether pressing Continue would do anything, and for which repositories: a run that has ended (done, stopped or failed) and has a repository that is not `ready` (no row, or a row that was not proved). A run with
 * every repository ready shows no Continue; a run that is going shows none.
 */
export function continueFor(input: { status: (typeof SESSION_STATUSES)[number]; repos: ReadonlyArray<{ repo: string; row?: { outcome?: string | undefined; verified?: boolean | undefined; asks?: readonly unknown[] | undefined } | undefined }> }): { available: boolean; repos: string[] } {
  if (input.status === "none" || input.status === "running") return { available: false, repos: [] };
  const open = input.repos.filter((entry) => repoReadiness({ row: entry.row, running: false }).key !== "ready").map((entry) => entry.repo);
  return { available: open.length > 0, repos: open };
}

function reportState(status: (typeof SESSION_STATUSES)[number], allRows: boolean): SessionTodo["state"] {
  if (status === "done") return "done";
  if (status !== "running") return "skipped";
  return allRows ? "doing" : "todo";
}

export const ENVIRONMENT_SESSION_EXAMPLE: EnvironmentRunView = {
  status: "done", sessionId: "a1b2c3", taskId: "a1b2c3", startedAt: "2026-11-29T12:00:00.000Z", reason: "first",
  todos: [{ id: "scan", label: "Read each repository's own files and CI", state: "done" }, { id: "install:api", label: "Run the install lines of api", state: "done" }, { id: "verify:api", label: "Check api on a clean copy", state: "done" }, { id: "report", label: "Report what is ready", state: "done" }],
  repos: [{
    repo: "api", commit: "a".repeat(40), startedFrom: "scan", readiness: { key: "ready", words: SESSION_WORDS.ready.words, detail: SESSION_WORDS.ready.detail }, outcome: "ok", verified: true,
    draft: { install: [{ text: "npm ci", source: { kind: "scan", detector: "node", file: "package-lock.json" } }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "scan", detector: "node", file: "package.json" } }] }, asks: [], notes: [], aiCents: 0,
  }],
  promptLocations: [], continue: { available: false, repos: [] }, cost: { aiCents: 0 },
};
