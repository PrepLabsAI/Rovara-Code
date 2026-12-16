// The Get ready session of a project (SESSION-1): an ordinary agent session that proposes each repository's Environment (install lines and checks), proves it on a clean copy, and ends with ONE row per repository.
// The rows are drafts: nothing is saved until a person saves them with the Environment's own `PUT .../environment/{repo}`. A client reads the run through `GET .../environment/session` and the commands it ran
// through `GET .../environment/session/journal`; both are tolerant readers (unknown members pass through). The words and the one derivation of "how a repository stands" are here, so Code and a client say the same thing.
// This package imports nothing of Code's.
import { z } from "zod";
import { EnvironmentCheckSchema, EnvironmentLineSchema, EnvironmentNoTestsSchema, EnvironmentReviewSchema } from "./environment.js";
import { PendingSchema, SESSION_PACKAGE_KEY_DETAILS, packageKeyWords, packageRegistryName } from "./package-key-words.js";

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
/** The asks a person answers on the Environment tab: every kind but an address, which the website card carries until NETWORK-B (ASK slice 1). */
export const SESSION_ASK_NEEDS = ["token", "secret", "version", "choice"] as const satisfies readonly (typeof SESSION_ASK_KINDS)[number][];
export type SessionAskNeed = (typeof SESSION_ASK_NEEDS)[number];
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

/** How a repository's lines were found, in fixed words, for the sentence that says where a repository's setup came from. */
export const SESSION_SOURCE_WORDS = { scan: "found in the repository's files", ci: "from CI", agent: "added by Rovara", person: "saved earlier", learned: "learned from a task", unknown: "of unknown origin" } as const;
/** What a person can do about a repository that is not finished, in fixed words (Cloud draws them; it never words them). */
export const SESSION_FIX_KINDS = ["ask", "update", "save", "code_change", "continue"] as const;
export const SESSION_FIX_WORDS = {
  update: "Press Update with Rovara to try again. You can add a note about what to try.",
  save: "Review the setup Rovara found and save it.",
  code_change: "The setup needs a change in the repository's own code, which Rovara does not make. Change it, then run Get ready again.",
  continue: "Press Continue to run the repositories that are not finished.",
  ai: "Rovara needs its AI for this repository and the AI is not available to this company yet. Set it up, then press Continue.",
} as const;
/** The words of the headline, from counts only. */
export const SESSION_HEADLINES = {
  none: "There are no repositories to get ready.",
  all: (total: number) => (total === 1 ? "The repository is ready." : `All ${total} repositories are ready.`),
  some: (ready: number, total: number) => `${ready} of ${total} ${total === 1 ? "repository is" : "repositories are"} ready.`,
  /** Appended when repositories wait only for a package token: the run is finished for the rest, and tasks may start (those repositories are read and edited, never tested). */
  needsToken: (count: number) => `${count} ${count === 1 ? "needs" : "need"} a package token, so tasks can start now and will read and edit ${count === 1 ? "it" : "them"}, never test ${count === 1 ? "it" : "them"}.`,
} as const;

const Ask = z.object({
  kind: z.enum(SESSION_ASK_KINDS).catch("choice"), name: z.string().max(200).optional(), host: z.string().max(300).optional(), why: z.string().max(400).optional(),
  /** A package-token ask made by the run's own check: the npm scopes routed to the registry, and whether the token is missing, refused, or stored but not usable here. */
  scopes: z.array(z.string().max(100)).max(8).optional().catch(undefined), detail: z.enum(SESSION_PACKAGE_KEY_DETAILS).optional().catch(undefined),
}).passthrough();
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
  /** SAVE: this draft was saved as `revision` (by `via`: Rovara itself when the repository was clean, or a person), so it is no longer waiting for a Save. */
  saved: z.object({ revision: z.number().int().min(1), via: z.enum(["auto_save", "session"]).catch("session"), at: z.string() }).passthrough().optional().catch(undefined),
  /** SAVE: what the AI changed against the repository's files, the scan or the saved revision, for a person to review before saving. Absent when it changed nothing. */
  review: EnvironmentReviewSchema.optional().catch(undefined),
  asks: z.array(Ask).default([]),
  /** What the repository waits for (a package token), with the person's skip. Derived from the row; absent when nothing is pending. */
  pending: z.array(PendingSchema).default([]),
  notes: z.array(z.string()).default([]),
  aiCents: z.number().int().min(0).default(0),
}).passthrough();
export type SessionRepo = z.infer<typeof SessionRepoSchema>;

export const SessionSummarySchema = z.object({
  ready: z.number().int().min(0), worksWithLimits: z.number().int().min(0), needsYou: z.number().int().min(0), failed: z.number().int().min(0), notStarted: z.number().int().min(0), gettingReady: z.number().int().min(0),
  total: z.number().int().min(0), headline: z.string(),
  /** How many repositories wait only for a package token (read and edited, never tested). */
  needsToken: z.number().int().min(0).optional().catch(undefined),
}).passthrough();
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** One repository's proof, in numbers and fixed words: what ran, what passed, and whether it was checked on a clean copy ("checked on a clean copy", never "fresh machine"). */
export const SessionValidationSchema = z.object({
  repo: z.string(),
  install: z.enum(["passed", "failed", "not_checked", "not_run"]).catch("not_run"),
  checks: z.object({ passed: z.number().int().min(0), failed: z.number().int().min(0), slow: z.number().int().min(0), notRun: z.number().int().min(0), total: z.number().int().min(0) }).passthrough(),
  cleanCopy: z.enum(["checked", "not_checked"]).catch("not_checked"),
  sources: z.string(),
}).passthrough();
export const SessionActionSchema = z.object({ repo: z.string(), fix: z.enum(SESSION_FIX_KINDS).catch("continue"), words: z.string() }).passthrough();
export const SessionReportSchema = z.object({ headline: z.string(), validation: z.array(SessionValidationSchema).default([]), actionRequired: z.array(SessionActionSchema).default([]) }).passthrough();
export type SessionReport = z.infer<typeof SessionReportSchema>;

/** A place the run found that decides what goes into every later task's prompt (a rules or knowledge folder) or a tool a repository names (an MCP server). Found, NOT saved: nothing here is ever written by the run. */
export const SESSION_LOCATION_KINDS = ["rule", "skill", "spec", "runbook", "keyDoc", "mcp_server"] as const;
export const PromptLocationSchema = z.object({ repo: z.string(), kind: z.enum(SESSION_LOCATION_KINDS).catch("keyDoc"), path: z.string().max(300).optional(), name: z.string().max(100).optional() }).passthrough();
export type PromptLocation = z.infer<typeof PromptLocationSchema>;

export const SessionTodoSchema = z.object({ id: z.string(), label: z.string(), state: z.enum(SESSION_TODO_STATES).catch("todo") }).passthrough();
export type SessionTodo = z.infer<typeof SessionTodoSchema>;

/**
 * A Get ready run that waits in line for an open-workspace place (owner decision 8, 2026-12-15): the same line and words as a queued task ("Queued (2nd in line). ..."). `position` 1 is next. `reason` says why it waits (`waiting`, `all_need_you`,
 * `some_running`, `company_full`); `holders` are the tasks that hold the person's places now (so a page can offer to open or close one). Absent on a run that is not waiting.
 */
export const SessionQueuedSchema = z.object({
  position: z.number().int().min(1), words: z.string(), reason: z.string().optional(),
  holders: z.array(z.object({ taskId: z.string(), sessionId: z.string().optional(), title: z.string(), needsPerson: z.boolean() }).passthrough()).default([]),
}).passthrough();
export type SessionQueued = z.infer<typeof SessionQueuedSchema>;

/** The ONE read of a run (`GET .../environment/session`). `status: "none"` when the project has never had one. A run that waits in line reads `running` with `queued` set: the page says where it stands instead of its progress. */
// A project with no run may also carry `getReady` (an extra member, read untyped: the schema is `.passthrough()`, so the contract surface and its version are unchanged): `{ state: "waiting" | "not_started", reason?: string, words?: string, since: string }`.
// `waiting`: its Get ready was owed by a create and will start by itself (a few at a time, in the order the projects were made); `not_started`: it will not, with a typed `reason` (`no_access`, `project_gone`, `not_a_member`, `revoked`,
// `refused`, `gave_up`, `expired`, `not_recorded`), the fixed `words` for it and `since` (an ISO time). Never present when the project has a run. A person's own press of Get ready still works and clears it.
export const EnvironmentRunViewSchema = z.object({
  status: z.enum(SESSION_STATUSES).catch("failed"),
  sessionId: z.string().optional(),
  taskId: z.string().optional(),
  startedAt: z.string().optional(),
  queued: SessionQueuedSchema.optional().catch(undefined),
  reason: z.enum(["first", "again"]).optional().catch(undefined),
  stop: z.string().optional(),
  failure: z.string().optional(),
  todos: z.array(SessionTodoSchema).default([]),
  repos: z.array(SessionRepoSchema).default([]),
  /** Places the run found that a person may want in every task's prompt: found, not saved. Only a person's Save writes them (MCP servers are never written from here). */
  promptLocations: z.array(PromptLocationSchema).default([]),
  /** How many repositories stand how, and the one headline sentence (the same function the Environment read uses). */
  summary: SessionSummarySchema.optional().catch(undefined),
  /** The end of the run in fixed words: set once the run is not going. */
  report: SessionReportSchema.optional().catch(undefined),
  /** Press Continue to run the repositories that are not finished; derived from the rows. `repos` is AT LEAST what a Continue runs (a ready repository whose code, saved setup or machine image changed runs too): the start's answer (`repos`, `carried`) is the truth. */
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
  /** With `continueOf` and `repos`: run ONLY the named repositories (Try again for one repository). Every other repository of the earlier run is kept as its row stands, whatever its state. Without it `repos` means "these always run" and Continue still runs every other repository that is not finished. */
  only: z.literal(true).optional(),
}).strict();
export type EnvironmentSessionStartRequest = z.infer<typeof EnvironmentSessionStartRequestSchema>;
export const EnvironmentSessionStartedSchema = z.object({
  sessionId: z.string(), taskId: z.string(), repos: z.array(z.object({ repo: z.string(), startedFrom: z.enum(SESSION_STARTED_FROM).catch("none") }).passthrough()),
  /** Repositories kept from the earlier run (a Continue): they are not run again. */
  carried: z.array(z.object({ repo: z.string() }).passthrough()).optional(),
  /** Set when the run waits in line for an open-workspace place instead of starting now (a press at the limit queues, it is not refused). */
  queued: SessionQueuedSchema.optional().catch(undefined),
}).passthrough();
export type EnvironmentSessionStarted = z.infer<typeof EnvironmentSessionStartedSchema>;
export const EnvironmentSessionStopRequestSchema = z.object({ requestId: z.string().uuid() }).strict();
/** `POST .../environment/session/skip`: the person chose to go on without a package token for one repository (`skipped: true`) or took that back (`false`). Kept per project and repository, for the run whose row says the repository waits for a token: a later run's row replaces it. */
export const EnvironmentSessionSkipRequestSchema = z.object({ repo: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u), skipped: z.boolean() }).strict();
export type EnvironmentSessionSkipRequest = z.infer<typeof EnvironmentSessionSkipRequestSchema>;
export const EnvironmentSessionSkippedSchema = z.object({ repo: z.string(), skipped: z.boolean() }).passthrough();

/** The commands the run ran, in order (the read-only Terminal): redacted, each with the last 4 KiB of its output. */
export const EnvironmentSessionJournalSchema = z.object({
  entries: z.array(z.object({ n: z.number().int(), command: z.string(), exitCode: z.number().int().nullable().optional(), tail: z.string().optional(), /** The repository the command ran in (a Get ready run): the Terminal groups by it. Absent on commands of an older run. */ repo: z.string().optional() }).passthrough()),
  hosts: z.array(z.object({ host: z.string(), state: z.string() }).passthrough()).default([]),
}).passthrough();

/** The detail of a repository whose install lines passed on a clean copy but whose check did not. */
export const SESSION_CHECK_FAILED_DETAIL = "The install lines passed on a clean copy of the code, but a check failed. Read the check before you save.";
const anyCheckFailed = (checks: readonly unknown[] | undefined): boolean => (checks ?? []).some((check) => (check as { result?: { status?: unknown } } | null)?.result?.status === "failed");

/**
 * How a repository stands, from its row and the run. ONE function: the session read and (later) the Environment read use it. A row with `ok` that was proved on a clean copy is `ready`; an `ok` that was not,
 * or `limits`, is `works_with_limits`; open asks or `needs_you` is `needs_you`; no row is `getting_ready` while the run goes and `not_started` otherwise.
 */
export function repoReadiness(input: { row?: { outcome?: string | undefined; verified?: boolean | undefined; asks?: readonly unknown[] | undefined; checks?: readonly unknown[] | undefined } | undefined; running: boolean }): SessionReadiness {
  const pick = (key: SessionReadinessKey): SessionReadiness => ({ key, words: SESSION_WORDS[key].words, detail: SESSION_WORDS[key].detail });
  const row = input.row;
  if (row === undefined) return pick(input.running ? "getting_ready" : "not_started");
  if (row.outcome === "failed") return pick("failed");
  if (row.outcome === "needs_you" || (row.asks?.length ?? 0) > 0) return pick("needs_you");
  // A check that failed on the clean copy is not "Ready": the words must not say every step passed while the page also says a check failed.
  if (row.outcome === "ok" && row.verified === true) return anyCheckFailed(row.checks) ? { ...pick("works_with_limits"), detail: SESSION_CHECK_FAILED_DETAIL } : pick("ready");
  return pick("works_with_limits");
}

/** How many repositories stand how, and the headline, from the same readiness every repository's own words come from. ONE function: the run's read and the Environment's read both use it. */
export function summaryOf(repos: ReadonlyArray<{ readiness: { key: string }; reason?: string | undefined }>): SessionSummary {
  const count = (key: SessionReadinessKey): number => repos.filter((repo) => repo.readiness.key === key).length;
  const ready = count("ready");
  const total = repos.length;
  // Repositories that wait only for a package token (they are not broken: read and edited, never tested). Said in the headline so "ready, N untested" is plain.
  const needsToken = repos.filter((repo) => repo.readiness.key === "needs_you" && repo.reason === "needs_token").length;
  const base = total === 0 ? SESSION_HEADLINES.none : ready === total ? SESSION_HEADLINES.all(total) : SESSION_HEADLINES.some(ready, total);
  const headline = needsToken > 0 && total > 0 ? `${base} ${SESSION_HEADLINES.needsToken(needsToken)}` : base;
  return { ready, worksWithLimits: count("works_with_limits"), needsYou: count("needs_you"), failed: count("failed"), notStarted: count("not_started"), gettingReady: count("getting_ready"), total, headline, ...(needsToken > 0 ? { needsToken } : {}) };
}

type ReportRepo = Pick<SessionRepo, "repo" | "readiness" | "outcome" | "reason" | "verified" | "asks" | "change"> & { draft?: { install?: ReadonlyArray<{ source?: unknown }>; checks?: ReadonlyArray<{ source?: unknown; result?: { status?: string } | undefined }> } | undefined };

/** The sentence that says where a repository's lines came from: counts by source, in fixed words ("2 from CI, 1 added by Rovara"). */
function sourcesOf(repo: ReportRepo): string {
  const lines = [...(repo.draft?.install ?? []), ...(repo.draft?.checks ?? [])];
  const counts = new Map<string, number>();
  for (const line of lines) {
    const kind = (line.source as { kind?: unknown } | undefined)?.kind;
    const key = typeof kind === "string" && kind in SESSION_SOURCE_WORDS ? kind : "unknown";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([kind, count]) => `${count} ${SESSION_SOURCE_WORDS[kind as keyof typeof SESSION_SOURCE_WORDS]}`).join(", ");
}

function validationOf(repo: ReportRepo): z.infer<typeof SessionValidationSchema> {
  const results = (repo.draft?.checks ?? []).map((check) => check.result?.status);
  const known = (status: string): number => results.filter((entry) => entry === status).length;
  const hasRow = repo.outcome !== undefined;
  const install = !hasRow ? "not_run" : repo.verified === true ? "passed" : repo.outcome === "failed" ? "failed" : "not_checked";
  return {
    repo: repo.repo, install, checks: { passed: known("passed"), failed: known("failed"), slow: known("slow"), notRun: results.filter((entry) => entry === undefined).length, total: results.length },
    cleanCopy: repo.verified === true ? "checked" : "not_checked", sources: sourcesOf(repo),
  };
}

/** What a person does next about one repository, or undefined when nothing is needed. Words come from fixed tables only. */
function actionOf(repo: ReportRepo): z.infer<typeof SessionActionSchema> | undefined {
  const act = (fix: (typeof SESSION_FIX_KINDS)[number], words: string) => ({ repo: repo.repo, fix, words });
  const key = repo.readiness.key;
  if (key === "ready") return repo.change === "same_as_saved" ? undefined : act("save", SESSION_FIX_WORDS.save);
  const ask = repo.asks[0];
  if (ask !== undefined) return act("ask", ask.kind === "token" && ask.detail !== undefined ? packageKeyWords(ask.detail, packageRegistryName(ask.host), ask.scopes ?? []) : SESSION_ASK_WORDS[ask.kind]);
  if (repo.reason === "needs_code_change") return act("code_change", SESSION_FIX_WORDS.code_change);
  if (repo.reason === "ai_not_set_up") return act("continue", SESSION_FIX_WORDS.ai);
  if (key === "not_started" || key === "getting_ready" || repo.reason === "run_budget_used") return act("continue", SESSION_FIX_WORDS.continue);
  return act("update", SESSION_FIX_WORDS.update);
}

/**
 * The end of a run, in fixed words only (no model-written prose): the headline, what each repository proved, and what a person does next. Undefined while the run is going or when there never was one. Cloud draws it; it
 * never words it.
 */
export function reportOf(input: { status: (typeof SESSION_STATUSES)[number]; repos: readonly ReportRepo[] }): SessionReport | undefined {
  if (input.status === "none" || input.status === "running") return undefined;
  return { headline: summaryOf(input.repos).headline, validation: input.repos.map(validationOf), actionRequired: input.repos.flatMap((repo) => actionOf(repo) ?? []) };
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
    draft: { install: [{ text: "npm ci", source: { kind: "scan", detector: "node", file: "package-lock.json" } }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", source: { kind: "scan", detector: "node", file: "package.json" } }] }, asks: [], pending: [], notes: [], aiCents: 0,
  }],
  promptLocations: [], summary: { ready: 1, worksWithLimits: 0, needsYou: 0, failed: 0, notStarted: 0, gettingReady: 0, total: 1, headline: SESSION_HEADLINES.all(1) },
  report: { headline: SESSION_HEADLINES.all(1), validation: [{ repo: "api", install: "passed", checks: { passed: 0, failed: 0, slow: 0, notRun: 1, total: 1 }, cleanCopy: "checked", sources: "2 found in the repository's files" }], actionRequired: [{ repo: "api", fix: "save", words: SESSION_FIX_WORDS.save }] },
  continue: { available: false, repos: [] }, cost: { aiCents: 0 },
};
