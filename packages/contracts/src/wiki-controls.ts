// Lead 4 W4 (DEC 254zh, 254zi): the wiki build CONTROLS on a project's setup page: Build, Stop, Continue, Refresh now, "Give the wiki to agents", Delete wiki. Browser-safe: no Node import.
//
// What the schemas guarantee: every body is strict (a request id and the one choice the person made; limits, payer, commits and goal never come from a client), and every sentence a person is
// told is fixed here (never a model's, a worker's or a repository's words). The answers are built from the build run's own view (`WikiBuildView`) plus what the setup page also shows.
import { z } from "zod";
import { WIKI_BUILD_WORDS, WIKI_BUILD_END_WORDS, WikiBuildLimitsSchema, WikiBuildSummarySchema } from "./wiki-build.js";
import { WikiAutoSwitchViewSchema } from "./wiki-auto.js";

/** "Give the wiki to agents": a person's choice, on or off. With no choice made it is ON once the project has a good build (owner decision 2026-12-13). */
export const WikiAgentSwitchBodySchema = z.object({ requestId: z.string().uuid(), on: z.boolean() }).strict();
export type WikiAgentSwitchBody = z.infer<typeof WikiAgentSwitchBodySchema>;
/** "Refresh now": a new build run over the pages whose cited files changed, the pages people marked wrong, and planned pages that have no page yet. */
export const WikiRefreshBodySchema = z.object({ requestId: z.string().uuid() }).strict();
export type WikiRefreshBody = z.infer<typeof WikiRefreshBodySchema>;
/** "Delete wiki": removes the pages, notes, flags, build records, saved answers, the agents switch and the build's own rows. */
export const WikiDeleteBodySchema = z.object({ requestId: z.string().uuid() }).strict();
export type WikiDeleteBody = z.infer<typeof WikiDeleteBodySchema>;

/** Whether the company has an AI key connected, as far as this install can tell. `unknown`: the gateway says at the first call (a run then ends "needs an AI key"). */
export const WIKI_AI_KEY_STATES = ["connected", "missing", "unknown"] as const;
export type WikiAiKeyState = (typeof WIKI_AI_KEY_STATES)[number];

/** The words of the controls that are not the build run's own (`WIKI_BUILD_WORDS`). */
export const WIKI_CONTROLS_WORDS = {
  notAllowed: WIKI_BUILD_WORDS.notAllowed,
  projectNotFound: "project not found",
  unreadable: "The project's wiki could not be read just now. Try again.",
  unavailable: "Building the wiki isn't available for this company yet.",
  auditUnavailable: "The record of this change could not be written, so nothing was done. Try again.",
  nothingToRefresh: "No page is marked wrong, changed or missing, so there is nothing to refresh.",
  buildFirst: "Build the wiki first, then refresh it.",
  deleteWhileRunning: "Stop the wiki build, then delete the wiki.",
  deleted: "The wiki was deleted.",
} as const satisfies Record<string, string>;

/** What the controls show beside the build's own state. `refreshPages`: pages Refresh now would rewrite for sure (changed files or marked wrong); planned pages with no page yet are found when it starts. */
export const WikiControlsExtraSchema = z.object({
  canManage: z.boolean(),
  aiKey: z.enum(WIKI_AI_KEY_STATES),
  /** The fixed sentence shown with Build when no AI key is connected. */
  connectKey: z.string().optional(),
  agents: z.object({ on: z.boolean() }).strict(),
  /** Batch WIKI-AUTO-SWITCH: "Build and keep this project's wiki up to date automatically" (no row: off). */
  auto: WikiAutoSwitchViewSchema,
  wiki: z.object({ pages: z.number().int().min(0).max(10_000), refreshPages: z.number().int().min(0).max(10_000) }).strict(),
}).strict();
export type WikiControlsExtra = z.infer<typeof WikiControlsExtraSchema>;

// ---- Routes and answers (the contract the setup page reads) ----------------------------------------------------------------------------------------------------------------------------

/** The route family, under a project. GET reads the state; every other act is a POST with a strict body. Hosted and laptop serve the same paths and answers. */
export const WIKI_BUILD_ROUTES = {
  state: { method: "GET", path: "/v1/app/projects/{project}/wiki-build" },
  start: { method: "POST", path: "/v1/app/projects/{project}/wiki-build" },
  continue: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/continue" },
  stop: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/stop" },
  refresh: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/refresh" },
  agents: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/agents" },
  auto: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/auto" },
  delete: { method: "POST", path: "/v1/app/projects/{project}/wiki-build/delete" },
} as const;

/**
 * The state every route answers with (start, continue, stop, refresh and the agents switch answer it too: 202 when a run was started or stopped, 200 otherwise and for a repeat of a request id).
 * `limits.budgetCents` is the build's own hard cap and `summary.spentCents` what it spent, in cents; both are placeholders until the first measured build, so the page shows PAGES (`summary`) and
 * only names the cap once priced. `payer` is always the project's monthly limit. Every sentence (`message`, `connectKey`) is fixed.
 */
export const WikiControlsViewSchema = z.object({
  status: z.enum(["none", "running", "built", "stopped"]),
  limits: WikiBuildLimitsSchema,
  taskId: z.string().optional(),
  startedAt: z.string().optional(),
  stop: z.enum(WIKI_BUILD_END_WORDS).optional(),
  message: z.string().optional(),
  summary: WikiBuildSummarySchema.optional(),
  /** A stopped build with pages left that a Continue would be accepted for now: it resumes within what is left of the build's own spending limit (the gateway's limits are asked again on the first page). */
  canContinue: z.boolean().optional(),
  /** A stopped build with pages left but no room under its own spending limit: Continue is not offered, and `nextStep` says what is true (that limit cannot be changed from the page yet). */
  needsLimit: z.boolean().optional(),
  nextStep: z.string().optional(),
  /** Pages the build finished without writing (the model's answer could not be read, or every sentence lost its source): the report lists them, and Refresh now writes them again. */
  notWritten: z.number().int().min(0).max(1_000).optional(),
  payer: z.literal("project"),
  stoppedBy: z.object({ name: z.string(), at: z.string() }).strict().optional(),
}).strict().and(WikiControlsExtraSchema);
export type WikiControlsViewAnswer = z.infer<typeof WikiControlsViewSchema>;

/** The answer of Delete wiki. */
export const WikiDeleteAnswerSchema = z.object({ deleted: z.literal(true), message: z.string(), view: WikiControlsViewSchema }).strict();
export type WikiDeleteAnswer = z.infer<typeof WikiDeleteAnswerSchema>;
