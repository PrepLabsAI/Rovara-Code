// The Code API's ONE route table (F3 cut 1, DEC 254zzz459/468): every route Rovara Code's developer API serves, by method and path, with what a caller's token needs to reach it.
// Moved here unchanged from packages/broker/src/aws/dev-route-scopes.ts (the rows and their comments are the same text, in the same order); the broker keeps only the selectors over
// these rows (devRouteOf, appRouteOf) and the worker rows, which are not part of this API. This file imports nothing but the scopes and the standing's reader (zod schemas): it is data, and a browser may load it.
//
// A request whose method and path match no row is refused before anyone is authenticated (fail closed), so a new route is unreachable until it is given a row. A sign-in client's token
// reaches a row only with the row's scope; the Rovara CLI's own token reaches every row, as before. Migration plan v3.2, lane ID part 1 (DEC 214 decision 7): named scopes.
import { z } from "zod";
import type { ClientScope } from "./scopes.js";
import { SCAN_EXAMPLE, ScanRepoSchema } from "./environment-scan.js";
import { ENVIRONMENT_SESSION_EXAMPLE, EnvironmentRunViewSchema, EnvironmentSessionJournalSchema, EnvironmentSessionStartRequestSchema, EnvironmentSessionStartedSchema, EnvironmentSessionStopRequestSchema, EnvironmentSessionSkipRequestSchema, EnvironmentSessionSkippedSchema } from "./environment-session.js";
import { COMPANY_SPEND_EXAMPLE, CompanySpendSplitSchema } from "./company-spend.js";
import { COMPANY_LIMITS_EXAMPLE, CompanyAiSourceSaveRequestSchema, CompanyAiSourceViewSchema, CompanyLearningSwitchSaveRequestSchema, CompanyLearningSwitchViewSchema, CompanyLimitsSaveRequestSchema, CompanyLimitsSavedSchema, CompanyLimitsViewSchema, CompanyRulesSaveRequestSchema, CompanyRulesViewSchema } from "./company-records.js";
import { PROJECT_ADDRESSES_EXAMPLE, ProjectAddressChangeRequestSchema, ProjectAddressChangedSchema, ProjectAddressesViewSchema } from "./project-addresses.js";
import { ENVIRONMENT_EXAMPLE, EnvironmentBuildStartRequestSchema, EnvironmentBuildStartedSchema, EnvironmentBuildsSchema, EnvironmentRestoreRequestSchema, EnvironmentRevisionsSchema, EnvironmentSaveRequestSchema, EnvironmentSavedSchema, EnvironmentViewSchema } from "./environment.js";
import { ROUTE_NOT_SERVED_MESSAGE } from "./errors.js";
import { PROJECT_SECRETS_EXAMPLE, ProjectSecretDeleteRequestSchema, ProjectSecretPutRequestSchema, ProjectSecretStatusSchema, ProjectSecretsViewSchema } from "./project-secrets.js";
import { COMPANY_GITHUB_EXAMPLE, COMPANY_LINEAR_EXAMPLE, COMPANY_SLACK_EXAMPLE, CompanyGithubReadSchema, CompanyLinearReadSchema, CompanySlackReadSchema } from "./company-connections.js";
import { SLACK_CHANNEL_PICKER_EXAMPLE, SLACK_PROJECT_CHANNEL_EXAMPLE, SlackChannelPickerViewSchema, SlackProjectChannelViewSchema } from "./slack-channel.js";
import { TASK_CHANGES_EXAMPLE, TaskChangesReadSchema } from "./task-changes.js";
import { TASK_CHECKS_EXAMPLE, TaskChecksReadSchema } from "./task-checks.js";
import { PROJECT_BROWSER_EVIDENCE_EXAMPLE, ProjectBrowserEvidenceDeleteRequestSchema, ProjectBrowserEvidenceSaveRequestSchema, ProjectBrowserEvidenceViewSchema } from "./project-browser-evidence.js";
import { PROJECT_RULES_EXAMPLE, ProjectRulesSaveRequestSchema, ProjectRulesViewSchema } from "./project-rules.js";
import { TaskBlockedWireSchema } from "./task-blocked.js";
import { TASK_EXISTING_READ_EXAMPLES, TaskCommentCreateRequestSchema, TaskCommentResolveRequestSchema, TaskCommentWriteReadSchema, TaskCommentsReadSchema, TaskDiffReadSchema, TaskEventsReadSchema, TaskEvidenceListSchema, TaskPeopleReadSchema, TaskPlanReadSchema } from "./task-existing-reads.js";
import { TASK_SPEC_EXAMPLE, TaskSpecReadSchema } from "./task-spec.js";
import { TaskListRowStatusSchema, TaskReadViewMemberSchema, TaskStandingWireSchema, TaskStopReadSchema } from "./task-standing.js";
import { TASK_ACTION_PRESS_EXAMPLE, TASK_VIEW_EXAMPLE, TaskActionPressReadSchema, TaskActionPressRequestSchema, TaskViewReadSchema } from "./task-view.js";
import { TASK_TIMELINE_EXAMPLE, TaskTimelineReadSchema } from "./task-timeline.js";

/**
 * What a row needs from a sign-in client's token:
 * - a named scope: the token carries it, and the client's registration still allows it;
 * - `full`: only the Rovara CLI or a client registered with full access (spec 066), which is off unless an
 *   administrator turns it on for that client;
 * - `none`: the route checks its caller itself (the access check, or a read that shows only what the person may use).
 */
export type RouteRequirement = ClientScope | "full" | "none";

export type RouteMethod = "GET" | "POST" | "PUT" | "DELETE";

/** One refusal a route may answer with: the code and its status (`errorStatus`). Typing and examples only; the code list in errors.ts is the one list. */
export interface RouteRefusal {
  code: string;
  status: number;
}

export interface Route {
  /** A stable name for the route. Absent on a row nobody calls through the client yet; `routeIdOf` then gives `METHOD path`. A row that carries a schema names itself. */
  id?: string;
  method: RouteMethod;
  /** The path, with each `{name}` standing for one non-empty path segment. */
  path: string;
  requires: RouteRequirement;
  /** The caller must be the Rovara web app's own sign-in client. A fact about the route; Code's router enforces it. */
  webAppOnly?: boolean;
  /** The body, and the query, a caller sends. Strict: Code validates what comes in with it. Rows added by later cuts; no row in cut 1 has one. */
  request?: z.ZodType;
  /** The answer a caller reads. A tolerant reader (unknown keys ignored). Rows added by later cuts. */
  response?: z.ZodType;
  /** The refusals the route may answer with. */
  errors?: readonly RouteRefusal[];
  /** One request, one success answer and one refusal answer, as data (for journeys and for a pretend Code). */
  example?: { request?: unknown; response?: unknown; refusal?: unknown };
}

/** A row's id: its own, or `METHOD path`. */
export function routeIdOf(route: Pick<Route, "id" | "method" | "path">): string {
  return route.id ?? `${route.method} ${route.path}`;
}

/** RD-2.0: what a read the table lists but Code does not serve yet may answer, and its example refusal (the same words for every task). */
const NOT_SERVED_ERRORS: readonly RouteRefusal[] = [{ code: "TASK_NOT_FOUND", status: 404 }, { code: "ROUTE_NOT_SERVED", status: 404 }];
/** The reads a task shared for its summary does not show (the read rule's table): spec, checks and changes answer such a reader TASK_PART_NOT_SHOWN (403). */
const PART_NOT_SHOWN_ERRORS: readonly RouteRefusal[] = [...NOT_SERVED_ERRORS, { code: "TASK_PART_NOT_SHOWN", status: 403 }];
const NOT_SERVED_REFUSAL = { error: { code: "ROUTE_NOT_SERVED", message: ROUTE_NOT_SERVED_MESSAGE } } as const;

/**
 * The /v1/dev/* rows (the developer API) first, then the core engine's /v1/app/* rows (Lane L12, served on the broker's HTTP API only while the core switch serves), each group in the order it
 * has always had: the first row that matches wins, so the order is part of the table.
 */
export const ROUTES: readonly Route[] = [
  { method: "GET", path: "/v1/dev/tasks/start-requests/{requestId}", requires: "tasks:read" },
  { method: "POST", path: "/v1/dev/company/connections/impact", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/start-estimates", requires: "tasks:read" },
  { method: "GET", path: "/v1/dev/projects/{project}/machine-size", requires: "tasks:read" },
  { method: "POST", path: "/v1/dev/projects/{project}/machine-size", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{name}/settings", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{name}/settings", requires: "full" },
  // ENVREC: each repository's saved Environment (the lines that install what it needs and the checks a task is held to). Read by any member of the project; saved by the project's administrator or a company owner or admin.
  { id: "environment.read", method: "GET", path: "/v1/dev/projects/{project}/environment", requires: "full", response: EnvironmentViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: ENVIRONMENT_EXAMPLE } },
  // Row 141: the project's profile (what Rovara can read, build, test, run and see of CI, per repository), saved at the end of a Get ready run. Read by any member of the project; 404 for another company's project and while no run has saved one. Only its scope: no schema, no version bump.
  { method: "GET", path: "/v1/dev/projects/{project}/profile", requires: "full" },
  // SCAN: the free scan of ONE repository of the project at its default branch head (what its files and CI say about installing and testing it), as ENVREC lines with their sources. A read: no model, no machine. Any member of the project; `?repo=` names it and is required.
  { id: "environment.scan", method: "GET", path: "/v1/dev/projects/{project}/environment/scan", requires: "full", response: ScanRepoSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "FORBIDDEN", status: 403 }, { code: "CONFIG_INVALID", status: 400 }], example: { response: SCAN_EXAMPLE } },
  { id: "environment.session.start", method: "POST", path: "/v1/dev/projects/{project}/environment/session", requires: "full", request: EnvironmentSessionStartRequestSchema, response: EnvironmentSessionStartedSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "FORBIDDEN", status: 403 }, { code: "WORKSPACE_BUSY", status: 409 }, { code: "CONFIG_INVALID", status: 400 }], example: { request: { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e11" }, response: { sessionId: "a1b2c3", taskId: "a1b2c3", repos: [{ repo: "api", startedFrom: "scan" }] } } },
  { id: "environment.session.read", method: "GET", path: "/v1/dev/projects/{project}/environment/session", requires: "full", response: EnvironmentRunViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: ENVIRONMENT_SESSION_EXAMPLE } },
  { id: "environment.session.stop", method: "POST", path: "/v1/dev/projects/{project}/environment/session/stop", requires: "full", request: EnvironmentSessionStopRequestSchema, response: EnvironmentRunViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "FORBIDDEN", status: 403 }], example: { request: { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e12" }, response: ENVIRONMENT_SESSION_EXAMPLE } },
  { id: "environment.session.skip", method: "POST", path: "/v1/dev/projects/{project}/environment/session/skip", requires: "full", request: EnvironmentSessionSkipRequestSchema, response: EnvironmentSessionSkippedSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "FORBIDDEN", status: 403 }, { code: "CONFIG_INVALID", status: 400 }], example: { request: { repo: "api", skipped: true }, response: { repo: "api", skipped: true } } },
  { id: "environment.session.journal", method: "GET", path: "/v1/dev/projects/{project}/environment/session/journal", requires: "full", response: EnvironmentSessionJournalSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "CONFIG_INVALID", status: 400 }], example: { response: { entries: [{ n: 1, command: "npm ci", exitCode: 0, tail: "added 120 packages" }], hosts: [] } } },
  { id: "environment.save", method: "PUT", path: "/v1/dev/projects/{project}/environment/{repo}", requires: "full", request: EnvironmentSaveRequestSchema, response: EnvironmentSavedSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "ENVIRONMENT_UNREADABLE", status: 409 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "PROJECT_NOT_FOUND", status: 404 }], example: { request: { expectedRevision: 0, install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test" }] }, response: { repo: "api", revision: 1, digest: "a".repeat(64) } } },
  // NETWORK-B: a project's allowed addresses (the websites its machines may reach beyond the built-in package sites). Read by any member of the project; added and removed by a company owner or admin. Exact host names only.
  { id: "addresses.read", method: "GET", path: "/v1/dev/projects/{project}/addresses", requires: "full", response: ProjectAddressesViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: PROJECT_ADDRESSES_EXAMPLE } },
  { id: "addresses.add", method: "POST", path: "/v1/dev/projects/{project}/addresses", requires: "full", request: ProjectAddressChangeRequestSchema, response: ProjectAddressChangedSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }] },
  { id: "addresses.remove", method: "POST", path: "/v1/dev/projects/{project}/addresses/remove", requires: "full", request: ProjectAddressChangeRequestSchema, response: ProjectAddressChangedSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }] },
  // SAVE: a repository's earlier revisions and putting one back as a new revision (saved by the same people as a Save); the project's saved machines (builds) and Rebuild now (the project's administrator).
  { id: "environment.revisions", method: "GET", path: "/v1/dev/projects/{project}/environment/{repo}/revisions", requires: "full", response: EnvironmentRevisionsSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: { repo: "api", current: 2, revisions: [{ revision: 2, parent: 1, digest: "b".repeat(64), savedAt: "2026-11-30T12:00:00.000Z", savedBy: { kind: "agent", id: "get-ready" }, via: "auto_save", installLines: 1, checks: 1 }, { revision: 1, parent: 0, digest: "a".repeat(64), savedAt: "2026-11-29T12:00:00.000Z", savedBy: { kind: "person", id: "person-1" }, via: "person", installLines: 1, checks: 1 }] } } },
  { id: "environment.restore", method: "POST", path: "/v1/dev/projects/{project}/environment/{repo}/restore", requires: "full", request: EnvironmentRestoreRequestSchema, response: EnvironmentSavedSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "ENVIRONMENT_UNREADABLE", status: 409 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "PROJECT_NOT_FOUND", status: 404 }], example: { request: { revision: 1, expectedRevision: 2 }, response: { repo: "api", revision: 3, digest: "a".repeat(64) } } },
  { id: "environment.builds.read", method: "GET", path: "/v1/dev/projects/{project}/environment/builds", requires: "full", response: EnvironmentBuildsSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: { builds: [{ id: "b1c2d3e4f5a6", reason: "key_changed", result: "ready", at: "2026-11-30T12:00:00.000Z", inUse: true }], canRebuild: true, enabled: true } } },
  { id: "environment.builds.start", method: "POST", path: "/v1/dev/projects/{project}/environment/builds", requires: "full", request: EnvironmentBuildStartRequestSchema, response: EnvironmentBuildStartedSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }], example: { request: { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e13" }, response: { status: "queued", builds: { builds: [], canRebuild: true, enabled: true } } } },
  // SECRETS: a project's secrets, status only (no route answers a value). Read by anyone who may read the project; saved and deleted by the project's administrator or a company owner or admin.
  { id: "secrets.read", method: "GET", path: "/v1/dev/projects/{project}/secrets", requires: "full", response: ProjectSecretsViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: PROJECT_SECRETS_EXAMPLE } },
  { id: "secrets.save", method: "PUT", path: "/v1/dev/projects/{project}/secrets/{name}", requires: "full", request: ProjectSecretPutRequestSchema, response: ProjectSecretStatusSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e12", expectedRevision: 0, value: "example-value-0001" }, response: { name: "STRIPE_TEST_KEY", state: "set", revision: 1, setAt: "2026-11-30T12:00:00.000Z", setBy: "person-1" } } },
  { id: "secrets.delete", method: "DELETE", path: "/v1/dev/projects/{project}/secrets/{name}", requires: "full", request: ProjectSecretDeleteRequestSchema, response: ProjectSecretStatusSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "6f1f3a52-3d0e-4c1b-9a53-0f0a7c1d2e12", expectedRevision: 1 }, response: { name: "STRIPE_TEST_KEY", state: "being_removed", revision: 2, setAt: "2026-11-30T12:00:00.000Z", setBy: "person-1", removedAt: "2026-11-30T13:00:00.000Z" } } },
  // M4a slice 3 (TE-D8): the company administrator's read of every project against the company's bounds.
  { method: "GET", path: "/v1/dev/company/settings-compliance", requires: "full" },
  // DEC 253z, 254a: a person with no company makes their own with an operator's invite code; the web app only (the route checks it).
  { method: "POST", path: "/v1/dev/company", requires: "full" },
  // Spec 063 FR-004: a registered service's own route, authenticated by its secret or the person's token.
  { method: "POST", path: "/v1/dev/access", requires: "none" },
  // #634: the person chooses their own name.
  { method: "PUT", path: "/v1/dev/me/name", requires: "profile:name" },
  // DEC 254w: connected sign-ins. Full access only (the web app); DeveloperIdentity also checks the session and the person.
  { method: "GET", path: "/v1/dev/me/sign-ins", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sign-ins/link", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sign-ins/link/finish", requires: "full" },
  { method: "DELETE", path: "/v1/dev/me/sign-ins/{method}", requires: "full" },
  { method: "GET", path: "/v1/dev/company/members/{personId}/sign-ins", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/members/{personId}/sign-ins/{method}", requires: "full" },
  // AUTH-IDENTITY #21: the link offer from a company-less session ("Is this you?"). Full access, the web app's own client (the route checks it, the proof returns to it); DeveloperIdentity checks the session and every rule.
  { method: "GET", path: "/v1/dev/me/identity-link", requires: "full" },
  { method: "POST", path: "/v1/dev/me/identity-link/start", requires: "full" },
  { method: "POST", path: "/v1/dev/me/identity-link/finish", requires: "full" },
  { method: "POST", path: "/v1/dev/me/identity-link/decline", requires: "full" },
  // AUTH-SESSIONS (aws/person-security-routes.ts): a person's own sessions and sign-in alerts, for the web app's Account screen. The web app only (the handler refuses any other caller); every write carries the session's CSRF value in
  // the `x-rovara-csrf` header, which the two reads answer as `csrf`. `ref` is a handle, never a session id.
  { method: "GET", path: "/v1/dev/me/sessions", requires: "full" },
  { method: "DELETE", path: "/v1/dev/me/sessions/{ref}", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sessions/revoke-others", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sessions/revoke-all", requires: "full" },
  { method: "GET", path: "/v1/dev/me/sign-in-alerts", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sign-in-alerts/{id}/not-me", requires: "full" },
  { method: "POST", path: "/v1/dev/me/sign-in-alerts/{id}/dismiss", requires: "full" },
  // DEC 254zzz73: GET /v1/dev/me/sign-in-factors (the step-up confirmation email and passkeys) is removed with the step-up.
  // Spec 065b: a project from a repository the GitHub App can reach.
  { method: "POST", path: "/v1/dev/client/projects", requires: "projects:create" },
  // #1649: `rovara project add` registers the project it built, as the signed-in company owner or admin, in their company.
  { method: "POST", path: "/v1/dev/projects", requires: "projects:create" },
  { method: "GET", path: "/v1/dev/client/repositories", requires: "projects:create" },
  // Guided onboarding PR 6: one project per repository, and the repository picker (the company's connected repositories, marked with its projects).
  { method: "POST", path: "/v1/dev/client/projects/bulk", requires: "projects:create" },
  { method: "GET", path: "/v1/dev/client/repositories/available", requires: "projects:create" },
  // Lanes AU and EV (#649): the company's audit records and events, for a company administrator. No named scope reads them yet, so only a client with full
  // access does (off unless an administrator turns it on); a named company-read scope is a follow-up.
  { method: "GET", path: "/v1/dev/client/company/audit/records", requires: "full" },
  { method: "GET", path: "/v1/dev/client/company/events", requires: "full" },
  // Spec 065: one project the person may use; it shows only what they may use, so it needs no scope.
  { method: "GET", path: "/v1/dev/client/projects/{project}", requires: "none" },
  // Spec 065a: a project's members.
  { method: "GET", path: "/v1/dev/client/projects/{project}/members", requires: "projects:members" },
  { method: "PUT", path: "/v1/dev/client/projects/{project}/members/{developerId}", requires: "projects:members" },
  { method: "DELETE", path: "/v1/dev/client/projects/{project}/members/{developerId}", requires: "projects:members" },
  // Lane W: a project's merge rules; full access only (the route also checks the project and who may change it).
  { method: "GET", path: "/v1/dev/client/projects/{project}/code-settings", requires: "full" },
  { method: "PUT", path: "/v1/dev/client/projects/{project}/code-settings", requires: "full" },
  // Guided onboarding PR 8: a project's setup checklist state (any member of the project's company) and its skipped optional rows (company owner or admin, or the project's administrator); full access only.
  { method: "GET", path: "/v1/dev/client/projects/{project}/setup-status", requires: "full" },
  { method: "PUT", path: "/v1/dev/client/projects/{project}/setup-status/skips", requires: "full" },
  // Guided onboarding PR 16 (DEC 254n item 3): a project's archive and restore, preview first; full access only, then a live company owner or admin, or the project's administrator.
  { method: "GET", path: "/v1/dev/client/projects/{project}/archive-preview", requires: "full" },
  { method: "POST", path: "/v1/dev/client/projects/{project}/archive", requires: "full" },
  { method: "GET", path: "/v1/dev/client/projects/{project}/restore-preview", requires: "full" },
  { method: "POST", path: "/v1/dev/client/projects/{project}/restore", requires: "full" },
  // Tasks: read.
  { method: "GET", path: "/v1/dev/projects", requires: "tasks:read" },
  // M1 STATUS (Code API 1.6): the task list, ordinary, `?detail=1` and `?involved=1`. Only each row's status members are named (`standing`, `statusView`: where the task stands for the reader, and the person-free status line); the list's other members
  // (`tasks`' other row members, `nextCursor`, `involved`) pass through. A row of a Code without the members reads, with neither.
  { id: "tasks.list", method: "GET", path: "/v1/dev/tasks", requires: "tasks:read", response: z.object({ tasks: z.array(TaskListRowStatusSchema).optional() }).passthrough() },
  // Lane STOP-SHOW: the task read also names `workflow.stop` and each operation's `stopLimit` (the limit a spending stop stopped the task at, beside the unchanged words); both optional, so a Code without them reads. Code first: an older client ignores them.
  // F2-B: the task read carries `standing` (where the task stands for the person reading it). The answer is read tolerantly: only `standing` is named here, every other member passes through, and a standing that does not read leaves the answer as it is.
  // Code API 1.29: the task read also names `canRetryFeedback` and `canAnswerQuestions`, whether the person reading may retry the PR feedback and answer the task's questions (each from the function its own route judges with; `false` where the action cannot be taken on the task as it is, and for a script token). Optional and read tolerantly: an older Code serves neither, and a client then offers nothing.
  { id: "tasks.read", method: "GET", path: "/v1/dev/tasks/{taskId}", requires: "tasks:read", response: z.object({ task: TaskStopReadSchema.extend({ standing: TaskStandingWireSchema.optional().catch(undefined), view: TaskReadViewMemberSchema, canRetryFeedback: z.boolean().optional().catch(undefined), canAnswerQuestions: z.boolean().optional().catch(undefined), blocked: TaskBlockedWireSchema.optional().catch(undefined) }) }).passthrough() },
  // ONE-PLAN 1210 (Code API 1.44, M3): the task view, one per task and reader: the stage, one of six status words, the headline, whose move, the ONE action, the stop or the wait, the proof summary, the pull requests and the cost. The task read
  // carries it as `view`, each list row carries its core as `view`, and this route serves it alone with an ETag (a request with If-None-Match naming it gets a bodiless 304: a visible page asks every 3 seconds, a hidden one every 30).
  { id: "tasks.view", method: "GET", path: "/v1/dev/tasks/{taskId}/view", requires: "tasks:read", response: TaskViewReadSchema, errors: NOT_SERVED_ERRORS, example: { response: TASK_VIEW_EXAMPLE, refusal: NOT_SERVED_REFUSAL } },
  // ONE-PLAN 1210 (Code API 1.46): the ONE action door of the task view: a button's press, `{ requestId, version?, confirmed? }`, judged again for whoever presses (the registry's own who rule: the same refusals as the move's old route, nobody widened). A press of a view that has since moved on is
  // TASK_ACTION_STALE with the current `version`; the same `requestId` twice acts once; an id Code does not know is NOT_FOUND (reason `unknown_action`); a link action (an `href`) is never posted (CONFIG_INVALID, reason `link_action`).
  { id: "tasks.action", method: "POST", path: "/v1/dev/tasks/{taskId}/actions/{actionId}", requires: "tasks:act", request: TaskActionPressRequestSchema, response: TaskActionPressReadSchema, errors: [{ code: "TASK_NOT_FOUND", status: 404 }, { code: "NOT_FOUND", status: 404 }, { code: "FORBIDDEN", status: 403 }, { code: "CONFIG_INVALID", status: 400 }, { code: "TASK_ACTION_STALE", status: 409 }, { code: "TASK_ACTION_NOT_OFFERED", status: 409 }, { code: "TASK_ACTION_NEEDS_INPUT", status: 400 }, { code: "ROUTE_NOT_SERVED", status: 404 }], example: { request: TASK_ACTION_PRESS_EXAMPLE.request, response: TASK_ACTION_PRESS_EXAMPLE.response, refusal: TASK_ACTION_PRESS_EXAMPLE.stale } },
  // RD-2.0: the task page's reads. The six that Code already served now name themselves and carry a tolerant response schema (task-existing-reads.ts); the four new ones (spec, checks, changes, timeline) are listed after the proof index below.
  { id: "tasks.events", method: "GET", path: "/v1/dev/tasks/{taskId}/events", requires: "tasks:read", response: TaskEventsReadSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.events } },
  { id: "tasks.plan", method: "GET", path: "/v1/dev/tasks/{taskId}/plan", requires: "tasks:read", response: TaskPlanReadSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.plan } },
  { id: "tasks.people", method: "GET", path: "/v1/dev/tasks/{taskId}/people", requires: "tasks:read", response: TaskPeopleReadSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.people } },
  { method: "GET", path: "/v1/dev/tasks/{taskId}/people/requests/{requestId}", requires: "tasks:read" },
  { method: "GET", path: "/v1/dev/tasks/{taskId}/workflow/feedback", requires: "tasks:read" },
  // #644: comments and steering notes, a pull request's diff, plan-document comments.
  { method: "GET", path: "/v1/dev/tasks/{taskId}/messages", requires: "tasks:read" },
  { id: "tasks.diff", method: "GET", path: "/v1/dev/tasks/{taskId}/diff", requires: "tasks:read", response: TaskDiffReadSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.diff } },
  { id: "tasks.comments", method: "GET", path: "/v1/dev/tasks/{taskId}/comments", requires: "tasks:read", response: TaskCommentsReadSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.comments } },
  // Cloud's Proof tab: the task's proof index (what the proof page shows as checked for its current code, and its failing tests), under the task read's own rule.
  { id: "tasks.evidence.list", method: "GET", path: "/v1/dev/tasks/{taskId}/evidence", requires: "tasks:read", response: TaskEvidenceListSchema, example: { response: TASK_EXISTING_READ_EXAMPLES.evidence } },
  // RD-2.0: the new reads of the task page, each in one answer (core-host/task-screen-routes.ts mounts them; each answers ROUTE_NOT_SERVED until its lane fills it: RD-2a spec, RD-2b1 checks, RD-2b2 changes, RD-2c timeline). Under the task read's own rule.
  { id: "tasks.spec", method: "GET", path: "/v1/dev/tasks/{taskId}/spec", requires: "tasks:read", response: TaskSpecReadSchema, errors: PART_NOT_SHOWN_ERRORS, example: { response: TASK_SPEC_EXAMPLE, refusal: NOT_SERVED_REFUSAL } },
  { id: "tasks.checks", method: "GET", path: "/v1/dev/tasks/{taskId}/checks", requires: "tasks:read", response: TaskChecksReadSchema, errors: PART_NOT_SHOWN_ERRORS, example: { response: TASK_CHECKS_EXAMPLE, refusal: NOT_SERVED_REFUSAL } },
  { id: "tasks.changes", method: "GET", path: "/v1/dev/tasks/{taskId}/changes", requires: "tasks:read", response: TaskChangesReadSchema, errors: PART_NOT_SHOWN_ERRORS, example: { response: TASK_CHANGES_EXAMPLE, refusal: NOT_SERVED_REFUSAL } },
  { id: "tasks.timeline", method: "GET", path: "/v1/dev/tasks/{taskId}/timeline", requires: "tasks:read", response: TaskTimelineReadSchema, errors: NOT_SERVED_ERRORS, example: { response: TASK_TIMELINE_EXAMPLE, refusal: NOT_SERVED_REFUSAL } },
  // Tasks: start.
  { method: "POST", path: "/v1/dev/tasks", requires: "tasks:start" },
  // Tasks: act on a task the person may act on.
  { method: "POST", path: "/v1/dev/tasks/{taskId}/continue", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/cancel", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/model-change", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/close", requires: "tasks:act" },
  { method: "GET", path: "/v1/dev/tasks/{taskId}/close", requires: "tasks:read" },
  // CORE-PARITY: manual publication, workflow review and share below are mounted by core-host/dev-routes.
  { method: "POST", path: "/v1/dev/tasks/{taskId}/pull-requests", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/people/role", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/people/take-ownership", requires: "tasks:act" },
  // Web task channel C4: owner-only People additions from the web (the candidates list names people, so it needs `tasks:act` too).
  { method: "GET", path: "/v1/dev/tasks/{taskId}/people/candidates", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/people/add", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/retry", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/review", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/publish-retry", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/keep-pull-requests", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/send-back", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/review-findings", requires: "tasks:act" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/feedback-retry", requires: "tasks:act" },
  // S3: the owner's answers to Understand's questions (a core task's; a workflow task has none to answer). The route keeps it to the task's owner.
  { method: "POST", path: "/v1/dev/tasks/{taskId}/answers", requires: "tasks:act" },
  // #644: a comment, or steering the running step (which the route itself keeps to the task's owner).
  { method: "POST", path: "/v1/dev/tasks/{taskId}/messages", requires: "tasks:act" },
  // Hosted doc comments (Code API 1.27): a comment on a criterion or a line of the requirements, design or plan, on any version; and its resolve (the owner and People members only resolve). Plain text up to 2,000 characters. A comment
  // from the owner or a People member written while its document waits for approval is sent to Rovara with Request changes; any other (a shared reader's, an earlier version, after approval) is a note, never sent.
  { id: "tasks.comments.create", method: "POST", path: "/v1/dev/tasks/{taskId}/comments", requires: "tasks:act", request: TaskCommentCreateRequestSchema, response: TaskCommentWriteReadSchema, example: { request: { requestId: "33333333-3333-4333-8333-333333333333", document: "plan", text: "Put the banner above", anchor: "claim:1.1", version: 1 }, response: TASK_EXISTING_READ_EXAMPLES.commentWrite } },
  { id: "tasks.comments.resolve", method: "POST", path: "/v1/dev/tasks/{taskId}/comments/{commentId}/resolve", requires: "tasks:act", request: TaskCommentResolveRequestSchema, response: TaskCommentWriteReadSchema, example: { request: { resolved: true }, response: TASK_EXISTING_READ_EXAMPLES.commentWrite } },
  // Tasks: share (spec 067 readers, and the Slack share).
  { method: "POST", path: "/v1/dev/tasks/{taskId}/share", requires: "tasks:share" },
  { method: "GET", path: "/v1/dev/tasks/{taskId}/readers", requires: "tasks:share" },
  { method: "PUT", path: "/v1/dev/tasks/{taskId}/readers/{developerId}", requires: "tasks:share" },
  { method: "DELETE", path: "/v1/dev/tasks/{taskId}/readers/{developerId}", requires: "tasks:share" },
  // #1673: switch a shared task between view only and continue (`rovara admin task share-mode`): a live owner or admin of the task's company, or the project's administrator there.
  // Full access only, like the other company admin rows; anyone else gets a missing task's answer.
  { method: "POST", path: "/v1/dev/tasks/{taskId}/share-mode", requires: "full" },
  // Decisions: approve a plan or request changes; decide on the pull-request feedback proposal.
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/decision", requires: "decisions:decide" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/workflow/feedback-decision", requires: "decisions:decide" },
  // T3: invite administration is full-access only; live company admin/owner membership is still required.
  { method: "POST", path: "/v1/dev/company/preapprovals", requires: "full" },
  // #1647: the company's invites (a live owner or admin), for `rovara company invites`.
  { method: "GET", path: "/v1/dev/company/preapprovals", requires: "full" },
  // INVITE-RESEND (DEC 254zzz184): the resend stays behind full access and the route's live company role check; since #1648 the Rovara CLI's token may make it too.
  { method: "POST", path: "/v1/dev/company/preapprovals/{inviteId}/resend", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/preapprovals/{emailHash}", requires: "full" },
  // Lane LM8: the lessons API of one project of the caller's company (core-host/lessons-api.ts). Full access only, like the other company-admin routes; live membership and the project's roster still apply.
  { method: "GET", path: "/v1/dev/projects/{project}/lessons", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/retire-requests", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/weekly", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/measure", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/tuning", requires: "full" },
  // L4-RPL: compare current lesson selection to this company's finished task manifests; read-only and roster checked.
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/replay", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/mode", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{project}/lessons/mode", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/mode/trial-offer", requires: "full" },
  // Lead 4 L4-LP3W: the approved lessons by code area, and "Where Rovara learns from" with its Pause (who may set the mode may pause).
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/areas", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/learning-sources", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{project}/lessons/learning-sources/{source}", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/weekly-summary", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{project}/lessons/weekly-summary", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/approve", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/reject", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/retire", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/retire-request", requires: "full" },
  // L4-LP12b: the answer to the weekly list's "Keep it?" card (a lesson no task had needed for a long time); the people who decide lessons, read live; full access only like the rows around it.
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/keep", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/decisions", requires: "full" },
  // Lessons phase 4 (core-host/lessons-graduation.ts): this week's cards, making a proven lesson permanent, "Not now", the third conflict answer, the Tidy card, and the draft check tasks. Full access only; live membership,
  // the project's roster and the approver directory still decide, and a script token is refused.
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/graduation", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/graduate", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/graduate-later", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/both-places", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/tidy/retire-chosen", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/tidy/later", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/check-drafts/{draftId}/started", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/check-drafts/{draftId}/dismiss", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/rules/{ruleId}/retire", requires: "full" },
  // L4-AK3: Rovara skills (core-host/lessons-api.ts): list, "Make this a skill?", edit, the two approvals and retire. Full access only; live membership, the project's roster and the approver directory still decide.
  { method: "GET", path: "/v1/dev/projects/{project}/skills", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/lessons/{lessonId}/skill", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{project}/skills/{skill}", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/skills/{skill}/approve", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/skills/{skill}/retire", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/tasks/{taskId}/lessons", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/tasks/{taskId}/lessons/{lessonId}/not-helpful", requires: "full" },
  // L4-AK1H: team knowledge for a tool outside Rovara (core-host/knowledge-api.ts): a signed-in person's own token (full access, like the rows above) or a script token with the Team knowledge permission naming the project
  // (checked by the knowledge API; no sign-in client scope reaches it). At most 10 units and 2 KB an answer, 300 reads a day a person, no bulk mode.
  { method: "POST", path: "/v1/dev/projects/{project}/lessons", requires: "full" },
  { method: "POST", path: "/v1/dev/projects/{project}/knowledge/areas", requires: "full" },
  // L4-AK3H: a team SUGGESTION from a tool outside Rovara (`team_propose`; core-host/knowledge-api.ts), the same two callers and the same Team knowledge permission. A weak-source lesson that waits for a second sighting and a person; at most 10 a person a UTC day.
  { method: "POST", path: "/v1/dev/projects/{project}/knowledge/propose", requires: "full" },
  // The Home number "Corrections you had to repeat" (core-host/lessons-repeats-api.ts): one project (its roster), or the company (owners and admins). Full access only, live membership.
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/repeats", requires: "full" },
  { method: "GET", path: "/v1/dev/lessons/repeats", requires: "full" },
  // L4-JA7: "Knowledge stays in Rovara" (the company) and "local coding tools can fetch lessons" (a project) (core-host/knowledge-switch-api.ts). Full access only; live membership and role decide (company: an owner or admin; project: its admin, or a company owner or admin).
  { method: "GET", path: "/v1/dev/company/lessons/local-tools", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/lessons/local-tools", requires: "full" },
  { method: "GET", path: "/v1/dev/projects/{project}/lessons/local-tools", requires: "full" },
  { method: "PUT", path: "/v1/dev/projects/{project}/lessons/local-tools", requires: "full" },
  // L4-SRC-SL: the person's own "Don't learn from my Slack messages" switch (core-host/lessons-slack-switch-api.ts). Full access only; the person is the signed-in caller, never a path or body.
  { method: "GET", path: "/v1/dev/me/lessons-slack", requires: "full" },
  { method: "PUT", path: "/v1/dev/me/lessons-slack", requires: "full" },
  // Lane W part 4: the company administrator's routes; full access only (DEC ANSWER-4), then a live admin or owner membership to change anyone.
  { method: "GET", path: "/v1/dev/company/members", requires: "full" },
  { method: "GET", path: "/v1/dev/company/members/{personId}/removal-preview", requires: "full" },
  { method: "POST", path: "/v1/dev/company/members/{personId}/removal", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/members/{personId}/role", requires: "full" },
  // DEC 254zzz101: the hand-overs waiting to be finished, and finishing one to a successor picked now (website only, checked by the route).
  { method: "GET", path: "/v1/dev/company/members/handovers", requires: "full" },
  { method: "POST", path: "/v1/dev/company/members/{personId}/handover", requires: "full" },
  // Guided onboarding PR 1: connect the company's GitHub App installation (live owner/admin; the claim proves control on GitHub) and read the company's connections (any member).
  { method: "POST", path: "/v1/dev/company/github/connect", requires: "full" },
  { method: "POST", path: "/v1/dev/company/github/claim", requires: "full" },
  { method: "POST", path: "/v1/dev/company/github/choose", requires: "full" },
  // Code API 1.32: the three connected-app status reads (GitHub, Slack, Linear) also name `reapprove`, `missing` and `reapproveUrl` whenever the app lacks a permission Rovara needs (GitHub always with `reapproveUrl`), and GitHub gives installation ids and operator records to an owner or admin only. All optional and read tolerantly: an older Code serves none of them.
  { id: "company.github.read", method: "GET", path: "/v1/dev/company/github", requires: "full", response: CompanyGithubReadSchema, errors: [{ code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: COMPANY_GITHUB_EXAMPLE } },
  // Guided onboarding PR 3: disconnect one installation (live owner, refused while the company's projects use it).
  { method: "DELETE", path: "/v1/dev/company/github/{installationId}", requires: "full" },
  // L4-GH: a person links their own GitHub account to themselves (the web app only; Code checks the live membership and the GitHub user authorization itself).
  { method: "GET", path: "/v1/dev/me/github", requires: "full" },
  { method: "DELETE", path: "/v1/dev/me/github", requires: "full" },
  { method: "POST", path: "/v1/dev/me/github/link", requires: "full" },
  { method: "POST", path: "/v1/dev/me/github/link/claim", requires: "full" },
  // Guided onboarding PR 4: Add to Slack (live owner/admin; disconnect owner) and the company's Slack connection (any member).
  { method: "POST", path: "/v1/dev/company/slack/install", requires: "full" },
  { method: "POST", path: "/v1/dev/company/slack/install/complete", requires: "full" },
  { method: "POST", path: "/v1/dev/company/slack/disconnect", requires: "full" },
  { id: "company.slack.read", method: "GET", path: "/v1/dev/company/slack", requires: "full", response: CompanySlackReadSchema, errors: [{ code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: COMPANY_SLACK_EXAMPLE } },
  // Guided onboarding PR 5: a project's Slack channel (live owner/admin or the project's admin to link, unlink and pick; any member to read).
  { id: "slack.channels.list", method: "GET", path: "/v1/dev/company/slack/channels", requires: "full", response: SlackChannelPickerViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "SLACK_NOT_CONNECTED", status: 409 }], example: { response: SLACK_CHANNEL_PICKER_EXAMPLE } },
  { id: "slack.channel.read", method: "GET", path: "/v1/dev/company/slack/projects/{project}/channel", requires: "full", response: SlackProjectChannelViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }], example: { response: SLACK_PROJECT_CHANNEL_EXAMPLE } },
  { method: "PUT", path: "/v1/dev/company/slack/projects/{project}/channel", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/slack/projects/{project}/channel", requires: "full" },
  { method: "POST", path: "/v1/dev/company/slack/projects/{project}/channel/check", requires: "full" },
  // #1649: `rovara channel add` binds a channel it already joined, as the signed-in person, in their company.
  { method: "PUT", path: "/v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}", requires: "full" },
  // Guided onboarding PR 7: connect Linear by OAuth (live owner/admin), the connection's status (any member), disconnect (live owner), and a project's Linear team
  // (owner/admin or the project's admin).
  { method: "POST", path: "/v1/dev/company/linear/connect", requires: "full" },
  { method: "POST", path: "/v1/dev/company/linear/complete", requires: "full" },
  { id: "company.linear.read", method: "GET", path: "/v1/dev/company/linear", requires: "full", response: CompanyLinearReadSchema, errors: [{ code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: COMPANY_LINEAR_EXAMPLE } },
  { method: "DELETE", path: "/v1/dev/company/linear", requires: "full" },
  { method: "GET", path: "/v1/dev/company/linear/projects/{project}", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/linear/projects/{project}", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/linear/projects/{project}", requires: "full" },
  // CONNECTORS: the company's Connections routes, one set for every source connector (aws/source-connection-routes.ts): the cards (any member), the Jira connect (live owner or admin), disconnect (live owner), which Jira project and trigger start work in a Rovara
  // project (owner, admin or the project's admin), and the admin's matching of Jira accounts to members. Rows with no schema: they are not in the contract digest, and are folded into the one 1.48 bump of the JOURNEY-CODE batch.
  { method: "GET", path: "/v1/dev/company/sources", requires: "full" },
  { method: "POST", path: "/v1/dev/company/sources/jira/connect", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/sources/jira", requires: "full" },
  { method: "GET", path: "/v1/dev/company/sources/jira/projects/{project}", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/sources/jira/projects/{project}", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/sources/jira/projects/{project}", requires: "full" },
  { method: "GET", path: "/v1/dev/company/sources/jira/people", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/sources/jira/people/{personId}", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/sources/jira/people/{personId}", requires: "full" },
  { method: "GET", path: "/v1/dev/company/sources/jira/link", requires: "full" },
  { method: "POST", path: "/v1/dev/company/sources/jira/link/confirm", requires: "full" },
  // R1 + L1: a member links their own Linear account to themselves (the web app only; Code checks the live membership and Linear's own sign-in itself), and the company's owner/admin list who linked and remove a link.
  { method: "GET", path: "/v1/dev/me/tracker-accounts/linear", requires: "full" },
  { method: "DELETE", path: "/v1/dev/me/tracker-accounts/linear", requires: "full" },
  { method: "POST", path: "/v1/dev/me/tracker-accounts/linear/link", requires: "full" },
  { method: "POST", path: "/v1/dev/me/tracker-accounts/linear/link/claim", requires: "full" },
  { method: "GET", path: "/v1/dev/company/linear/people", requires: "full" },
  { method: "DELETE", path: "/v1/dev/company/linear/people/{personId}", requires: "full" },
  // Code API 1.31, Slack account linking (aws/slack-person-link-routes.ts): a person links their own Slack account in the web app (the app confirms the code Slack sent them), sees and unlinks it; a company owner or admin lists who linked and removes
  // one person's links. The web app only. A refusal of the pending-code routes is an ANSWER `{ error }` (expired_or_used, wrong_company, no_company, linked_to_other, already_yours, already_have_other, workspace_removed, not_set_up), not an error.
  { method: "GET", path: "/v1/dev/me/slack-links", requires: "full", webAppOnly: true },
  { method: "GET", path: "/v1/dev/me/slack-links/pending/{token}", requires: "full", webAppOnly: true },
  { method: "POST", path: "/v1/dev/me/slack-links/pending/{token}/confirm", requires: "full", webAppOnly: true },
  { method: "DELETE", path: "/v1/dev/me/slack-links/{teamId}/{linkId}", requires: "full", webAppOnly: true },
  { method: "GET", path: "/v1/dev/company/slack/people", requires: "full", webAppOnly: true },
  { method: "DELETE", path: "/v1/dev/company/slack/people/{personId}", requires: "full", webAppOnly: true },
  // Code API 1.31, the People confirmation in the web app (aws/people-confirm-app-routes.ts): `{token}` is `<taskId>.<requestId>`; the page is the app's, `/app/people/confirm/{token}`. GET answers { status: "pending" | "complete", effect?, expiresAt? }, POST { status: "COMMITTED" | "PENDING" }; a refusal is an error as the old page's: 404 NOT_FOUND, 409 IDEMPOTENCY_CONFLICT, 503 RUNTIME_UNAVAILABLE.
  { method: "GET", path: "/v1/dev/me/people-confirm/{token}", requires: "full", webAppOnly: true },
  { method: "POST", path: "/v1/dev/me/people-confirm/{token}", requires: "full", webAppOnly: true },
  // Join policy and request to join (auth and onboarding redesign 1209, item 23; aws/company-join-routes.ts, shapes in company-join.ts): a person with no company sees the companies their own Slack sign-in lets them ask, asks (or joins, where the company turned auto-join on),
  // sees and cancels their requests; a company owner or admin reads and changes "who can join" and approves or declines a request (always as a plain member). The web app only; no row carries a schema, so no version bump.
  { method: "GET", path: "/v1/dev/join/found", requires: "full", webAppOnly: true },
  { method: "GET", path: "/v1/dev/join/requests", requires: "full", webAppOnly: true },
  { method: "POST", path: "/v1/dev/join", requires: "full", webAppOnly: true },
  { method: "DELETE", path: "/v1/dev/join/requests/{companyId}", requires: "full", webAppOnly: true },
  { method: "GET", path: "/v1/dev/company/join", requires: "full", webAppOnly: true },
  { method: "PUT", path: "/v1/dev/company/join/policy", requires: "full", webAppOnly: true },
  { method: "POST", path: "/v1/dev/company/join/requests/{personId}/approve", requires: "full", webAppOnly: true },
  { method: "POST", path: "/v1/dev/company/join/requests/{personId}/decline", requires: "full", webAppOnly: true },
  // Guided onboarding PR 14 (DEC 254n item 1): the company's own engine model (read: any member; change: live owner/admin, checked against the gateway's live list for the company).
  { method: "GET", path: "/v1/dev/company/engine-model", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/engine-model", requires: "full" },
  // Model system slice 3: the company record's read and Preview (any member; neither writes) and Save (owner or admin; an accept of an unrated blocker needs an owner; the draft is a merge), on the dev/company family. Full access only; carries only `requires`, so it rides along unversioned.
  { method: "GET", path: "/v1/dev/company/model-policy", requires: "full" },
  { method: "GET", path: "/v1/dev/company/model-policy/preview", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/model-policy", requires: "full" },
  // Model system slice 6 (MODEL-SYSTEM-FINAL-DESIGN 4.3): "Test this model" on the company's own key: a live owner or admin previews the cost, then confirms it once (aws/company-test-model-routes.ts). Full access only; carries only `requires`.
  { method: "POST", path: "/v1/dev/company/test-model", requires: "full" },
  // BV9 calibration (beta only; aws/vision-cal-token-route.ts): a live owner or admin of the beta test company has the broker write a short-lived calibration gateway token into its one secret. The web app's own client only (checked in the handler, so the row carries no `webAppOnly` and the contract digest and version are untouched); answers { written, expiresAt }, never the token.
  { method: "POST", path: "/v1/dev/company/vision-cal/token", requires: "full" },
  // DEC 254zzz63: the company's own lessons learning model (read: any member; change: live owner/admin, a Claude model the gateway offers the company now).
  { method: "GET", path: "/v1/dev/company/learning-model", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/learning-model", requires: "full" },
  // #1613: the caller's own company (read: any member; rename: live owner/admin, written by the sign-in service).
  { method: "GET", path: "/v1/dev/company/details", requires: "full" },
  { method: "PUT", path: "/v1/dev/company/details", requires: "full" },
  // L4-EGR: Rovara's fixed outbound addresses (read only; a live owner or admin of the company).
  { method: "GET", path: "/v1/dev/company/egress-addresses", requires: "full" },
  // The CLI's own routes, which no named scope opens.
  { method: "GET", path: "/v1/dev/workspaces", requires: "full" },
  { method: "GET", path: "/v1/dev/channel-links", requires: "full" },
  { method: "DELETE", path: "/v1/dev/channel-links/{channel}/{workspace}/{account}", requires: "full" },
  { method: "GET", path: "/v1/dev/chatgpt/connection", requires: "full" },
  { method: "POST", path: "/v1/dev/chatgpt/connection", requires: "full" },
  { method: "DELETE", path: "/v1/dev/chatgpt/connection", requires: "full" },
  { method: "POST", path: "/v1/dev/chatgpt/connection/finish", requires: "full" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/e2e-publication-context", requires: "full" },
  { method: "POST", path: "/v1/dev/tasks/{taskId}/canvas-closeout/retry", requires: "full" },
  // ---- The core engine's own /v1/app/* routes (Lane L12; aws/core-app-routes.ts) ----
  // The same rule: a method and path with no row is refused before anyone is authenticated, and a sign-in client's token reaches a row only with its scope. Only the routes the core serves on AWS have rows (not
  // the laptop's asks, automations or page routes). Behind every row the core's own handler still takes the company from live membership and checks the person's level, grant or role.
  { method: "GET", path: "/v1/app/projects/{project}/known-failing", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/known-failing", requires: "full" },
  // Sessions (the core's session routes): reading one's own sessions is a task read; following and presence are a reader's own marks.
  { method: "GET", path: "/v1/app/sessions", requires: "tasks:read" },
  { method: "GET", path: "/v1/app/sessions/{sessionId}", requires: "tasks:read" },
  // The task's log of questions, answers and decisions (B5): the same readers as the session; one more row, nothing existing changed.
  { method: "GET", path: "/v1/app/sessions/{sessionId}/log", requires: "tasks:read" },
  // The task's agent activity (#1548, #1589): the same readers as the session and its log.
  { method: "GET", path: "/v1/app/sessions/{sessionId}/activity", requires: "tasks:read" },
  // Ask about this task (hosted, 12-14): a question answered by AI from the task's own data, read-only. It spends the company's model money, so a full sign-in only (an AI tool's token never asks); the answer is read back by the person who asked.
  { method: "POST", path: "/v1/app/sessions/{sessionId}/ask", requires: "full" },
  { method: "GET", path: "/v1/app/sessions/{sessionId}/asks/{askId}", requires: "full" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/follow", requires: "tasks:read" },
  { method: "DELETE", path: "/v1/app/sessions/{sessionId}/follow", requires: "tasks:read" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/unfollow", requires: "tasks:read" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/presence", requires: "tasks:read" },
  // The in-app inbox (web task channel C7): the person's own attention rows and marking them read; each row is checked against the person's session access again before it is shown.
  { method: "GET", path: "/v1/app/inbox", requires: "tasks:read" },
  { method: "POST", path: "/v1/app/inbox/read", requires: "tasks:read" },
  // Dismiss or snooze the person's own items and bring them back (never changes the task); a full sign-in only, like the project notices below.
  { method: "POST", path: "/v1/app/inbox/hide", requires: "full" },
  { method: "POST", path: "/v1/app/inbox/unhide", requires: "full" },
  // The signed link of an attention email stops those emails for the signed-in person it names (it changes their own notification setting, not a task read): full access only.
  { method: "POST", path: "/v1/app/notify/unsubscribe", requires: "full" },
  { method: "GET", path: "/v1/app/inbox/project-notices", requires: "full" },
  // Acting on a session's task (each also needs the person's session level).
  { method: "POST", path: "/v1/app/sessions/{sessionId}/stop", requires: "tasks:act" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/retry", requires: "tasks:act" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/messages", requires: "tasks:act" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/answers", requires: "tasks:act" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/revise-plan", requires: "tasks:act" },
  { method: "POST", path: "/v1/app/sessions/{sessionId}/close", requires: "tasks:act" },
  { method: "GET", path: "/v1/app/sessions/{sessionId}/close", requires: "tasks:read" },
  // Decision cards: the list and every act on a card (the performer checks the person's live authority).
  { method: "GET", path: "/v1/app/decisions", requires: "decisions:decide" },
  // One card (the page's read before a press): the same judgement as the list, for that card alone; a card that is not the caller's, not there or decided is NOT_FOUND.
  { method: "GET", path: "/v1/app/decisions/{kind}/{subject}", requires: "decisions:decide" },
  { method: "POST", path: "/v1/app/decisions/{kind}/{subject}/approve", requires: "decisions:decide" },
  { method: "POST", path: "/v1/app/decisions/{kind}/{subject}/reject", requires: "decisions:decide" },
  { method: "POST", path: "/v1/app/decisions/{kind}/{subject}/request-changes", requires: "decisions:decide" },
  { method: "POST", path: "/v1/app/decisions/{kind}/{subject}/evidence-opened", requires: "decisions:decide" },
  // How we work (read only): no named scope reads a project's settings, so full access only.
  { method: "GET", path: "/v1/app/projects/{project}/how-we-work", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/playbook", requires: "full" },
  // PER-REPO RULES: a project's own rules, kept in the app (core-host/project-rules-routes.ts). Read by anyone who may read the project; saved only by the web app's own client, then only by the project's administrator or a company owner or admin (the row `project.rules.set`). Each rule may name one of the project's repositories.
  { id: "project.rules.read", method: "GET", path: "/v1/app/projects/{project}/rules", requires: "full", response: ProjectRulesViewSchema, errors: [{ code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: PROJECT_RULES_EXAMPLE } },
  { id: "project.rules.save", method: "PUT", path: "/v1/app/projects/{project}/rules", requires: "full", webAppOnly: true, request: ProjectRulesSaveRequestSchema, response: ProjectRulesViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0005", expectedVersion: 1, rules: PROJECT_RULES_EXAMPLE.rules }, response: { ...PROJECT_RULES_EXAMPLE, version: 2 } } },
  // TE-H1 BROWSER EVIDENCE: a project's recipe (how Rovara shows its pages before and after a change), kept in the app (core-host/project-browser-evidence-routes.ts). Read by a live company owner or admin; saved and removed only by the web app's own client (`webAppOnly`, as `project.rules.save`: the start command runs in a sandbox, so the write is the least-access one) and then only by a live company owner or admin (the row `project.browser_testing`); a script token never reaches it. The recipe names the repository the app lives in when the project has several.
  { id: "project.browserEvidence.read", method: "GET", path: "/v1/app/projects/{project}/browser-evidence", requires: "full", response: ProjectBrowserEvidenceViewSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: PROJECT_BROWSER_EVIDENCE_EXAMPLE } },
  { id: "project.browserEvidence.save", method: "PUT", path: "/v1/app/projects/{project}/browser-evidence", requires: "full", webAppOnly: true, request: ProjectBrowserEvidenceSaveRequestSchema, response: ProjectBrowserEvidenceViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0007", expectedVersion: 0, recipe: PROJECT_BROWSER_EVIDENCE_EXAMPLE.recipe }, response: PROJECT_BROWSER_EVIDENCE_EXAMPLE } },
  { id: "project.browserEvidence.delete", method: "DELETE", path: "/v1/app/projects/{project}/browser-evidence", requires: "full", webAppOnly: true, request: ProjectBrowserEvidenceDeleteRequestSchema, response: ProjectBrowserEvidenceViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "NOT_FOUND", status: 404 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0008", expectedVersion: 1 }, response: { version: 0 } } },
  // DEC 254z-amend3: a project's test environment state (read only: whether test services are on, why they are not available here, the catalog). Like how we work, no named scope reads it: full access only.
  { method: "GET", path: "/v1/app/projects/{project}/test-environment", requires: "full" },
  // L4-B3b (DEC 254zm item 4): approving the proposal that waits (the risk-based approver rule: a company owner or admin, or the project's maintainer for low and medium risk, an owner or admin for high).
  { method: "POST", path: "/v1/app/projects/{project}/test-environment/approve", requires: "full" },
  // L4-MF1: a project's saved environment image panel (read only: fixed words, counts and times; off with the install's saved-environments switch). Like the test environment: full access only.
  { method: "GET", path: "/v1/app/projects/{project}/environment-image", requires: "full" },
  // NETWORK-B / L4-SF (d): the project's address list (core-host/host-decide-routes.ts), kept when the old setup agent's routes were removed: the run's journal with the addresses it asked for (any live role on the project reads;
  // each open ask carries `canDecide` and its `approval`), and Allow or refuse one (a company owner or admin, or the project's administrator; bound to the exact ask). Full access only.
  { method: "GET", path: "/v1/app/projects/{project}/setup-agent/journal", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/setup-agent/host-decide", requires: "full" },
  // Wiki W0: a project's free file map (code host listings only: no model call, nothing spent or stored): full access only, then a live company owner or admin, or the project's administrator, to make one;
  // any person with a role on the project reads a kept one.
  { method: "GET", path: "/v1/app/projects/{project}/wiki-map", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-map", requires: "full" },
  // Lead 4 W2: the project wiki's reads (core-host/wiki-routes.ts): full access only, then any live role on the project (a company owner or admin, or a project grant). No writes here.
  { method: "GET", path: "/v1/app/projects/{project}/wiki", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/search", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/pages/{pageId}", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/sources", requires: "full" },
  // Batch WIKI-CODE: the Cloud reader's view reads (core-host/wiki-view-routes.ts; contracts/src/wiki-view.ts): the tree, the builds, the settings drawer's data and the person's own questions. Any live role on the project; nothing is written.
  { method: "GET", path: "/v1/app/projects/{project}/wiki/tree", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/history", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/settings", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/answers", requires: "full" },
  // Lead 4 L4-MF3: the company-wide agent directory (core-host/agent-directory-routes.ts): full access only, then a LIVE company owner or administrator (anyone else gets a fixed 403). Read only.
  { method: "GET", path: "/v1/app/agents", requires: "full" },
  // Lead 4 L4-LP3W: the team's approved lessons an agent is told in the page's code area (any live role on the project; nothing is written).
  { method: "GET", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/lessons", requires: "full" },
  // medium risk, a company owner or admin for high).
  // Lead 4 C1: the wiki's corrections (core-host/wiki-corrections-routes.ts): full access only, then the caller's role on the project is read live (any role reads what it may do; a contributor adds notes and
  // marks; a maintainer approves, resolves and reads the disputed list). Additive: no existing row changed.
  { method: "GET", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/corrections", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/notes", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/notes/{noteId}/approve", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/notes/{noteId}/delete", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/notes/{noteId}/suggest-lesson", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/notes/{noteId}/acknowledge", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/flags", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki/pages/{pageId}/flags/resolve", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/disputed", requires: "full" },
  // Lead 4 A1/A2: the admin portal's cost and time report. Full access only, then a live company owner or admin (reads and feature changes), or the task's starter or a project maintainer (filing a task under a feature).
  { method: "GET", path: "/v1/app/org/report/tasks", requires: "full" },
  { method: "GET", path: "/v1/app/org/report/features", requires: "full" },
  // Code API 1.47 (SPEND-SPLIT): the month's spend by AI source and by step, and the tasks started per project (core-host/report-routes.ts); a live company owner or admin only. Code first: Cloud's Spending page reads it.
  { id: "report.spend.read", method: "GET", path: "/v1/app/org/report/spend", requires: "full", response: CompanySpendSplitSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "CONFIG_INVALID", status: 400 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: COMPANY_SPEND_EXAMPLE } },
  { method: "POST", path: "/v1/app/org/report/features", requires: "full" },
  { method: "POST", path: "/v1/app/org/report/features/{featureId}/rename", requires: "full" },
  { method: "POST", path: "/v1/app/org/report/features/{featureId}/merge", requires: "full" },
  { method: "POST", path: "/v1/app/org/report/features/{featureId}/state", requires: "full" },
  { method: "POST", path: "/v1/app/tasks/{taskId}/feature", requires: "full" },
  // Lead 4 W4: the wiki build controls (core-host/wiki-build-routes.ts): full access only, then any live role on the project reads the state; a live company owner or admin, or the project's
  // administrator, builds, continues, stops, refreshes, gives the wiki to agents and deletes it.
  { method: "GET", path: "/v1/app/projects/{project}/wiki-build", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/continue", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/stop", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/refresh", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/agents", requires: "full" },
  // Batch WIKI-AUTO-SWITCH: "Build and keep this project's wiki up to date automatically": full access only, then a live company owner or admin, or the project's administrator, changes it (audited before the change).
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/auto", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/wiki-build/delete", requires: "full" },
  // Lead 4 J3: the start box's path suggestion (core-host/start-suggest-routes.ts): full access only, then any live role on the project. Starts nothing, stores nothing.
  { method: "POST", path: "/v1/app/projects/{project}/code/suggest", requires: "full" },
  // Lead 4 J1: the smart Just answer (core-host/answer-routes.ts): full access only, then any live role on the project. It spends on the company's own key through the gateway's answers purpose.
  { method: "POST", path: "/v1/app/projects/{project}/answers", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/tasks/{taskId}/answers", requires: "full" },
  // Lead 4 J5: answers feed the wiki. "Not right" is the asker's own press (core-host/answer-routes.ts); the gap list is read from the answer records, maintainers only (core-host/wiki-corrections-routes.ts). Additive.
  { method: "POST", path: "/v1/app/projects/{project}/answers/{answerId}/not-right", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/wiki/gaps", requires: "full" },
  // Lead 4 N1: the nightly upkeep switch (core-host/upkeep-routes.ts): full access only, then any live role on the project reads it; a live company owner or admin, or the project's administrator, switches it.
  { method: "GET", path: "/v1/app/projects/{project}/upkeep", requires: "full" },
  { method: "PUT", path: "/v1/app/projects/{project}/upkeep", requires: "full" },
  // L4-EVCI2: the setup card's "Eval check from your CI" (core-host/eval-check-routes.ts): full access only, then any live role on the project reads the confirmed check; a live company owner or admin, or the project's administrator, reads the proposals and confirms one (or none).
  { method: "GET", path: "/v1/app/projects/{project}/ci-eval-check", requires: "full" },
  { method: "PUT", path: "/v1/app/projects/{project}/ci-eval-check", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/ci-eval-check/approve", requires: "full" },
  // Audit gap 11b: a project's ticket-sharing settings (core-host/ticket-updates-routes.ts, the laptop's core-host/app/intake.ts route): full access only, then any live role on the project reads; a live company
  // owner or admin, or the project's administrator, changes them.
  // R1 + L1 6.2b: a project's waiting tickets (Linear app intake on the core) at the one address the laptop, MCP and CLI use (core-host/intake-routes.ts); full access only, and the route checks the live standing on the project.
  { method: "GET", path: "/v1/app/projects/{project}/intake", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/intake/{itemId}/start", requires: "full" },
  { method: "POST", path: "/v1/app/projects/{project}/intake/{itemId}/dismiss", requires: "full" },
  { method: "GET", path: "/v1/app/projects/{project}/intake/updates", requires: "full" },
  { method: "PUT", path: "/v1/app/projects/{project}/intake/updates", requires: "full" },
  // L4-P3: the company's one control over Rovara's automatic runs (core-host/system-runs-routes.ts): full access only, then only a live company owner or admin reads it, allows it or withdraws it.
  { method: "GET", path: "/v1/app/company/system-runs", requires: "full" },
  { method: "PUT", path: "/v1/app/company/system-runs", requires: "full" },
  // Batch WIKI-AUTO-SWITCH: the company's default for new projects' automatic wiki build (core-host/wiki-auto-default-routes.ts): full access only, then only a live company owner or admin reads or changes it.
  { method: "GET", path: "/v1/app/company/wiki-auto", requires: "full" },
  { method: "PUT", path: "/v1/app/company/wiki-auto", requires: "full" },
  // COMPANY-MOVE part A: the company's own limits, rules, AI choice and lessons switch (core-host/company-records-routes.ts). Full access only; writes are the Rovara web app's own client only (`webAppOnly`, enforced where the caller is
  // authenticated), then a live company owner or admin (reads too). Cloud's pages read and save here; the AI gateway enforces what is saved.
  { id: "company.limits.read", method: "GET", path: "/v1/app/org/limits", requires: "full", response: CompanyLimitsViewSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: COMPANY_LIMITS_EXAMPLE } },
  { id: "company.limits.save", method: "PUT", path: "/v1/app/org/limits", requires: "full", webAppOnly: true, request: CompanyLimitsSaveRequestSchema, response: CompanyLimitsSavedSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0001", rows: [{ scope: { kind: "company" }, period: "month", amountMicros: 500_000_000, expectedVersion: 0 }] }, response: { rows: COMPANY_LIMITS_EXAMPLE.rows, replayed: false } } },
  { id: "company.rules.read", method: "GET", path: "/v1/app/org/rules", requires: "full", response: CompanyRulesViewSchema, errors: [{ code: "FORBIDDEN", status: 403 }], example: { response: { version: 1, rules: [{ text: "Write tests first.", priority: "required" }] } } },
  { id: "company.rules.save", method: "PUT", path: "/v1/app/org/rules", requires: "full", webAppOnly: true, request: CompanyRulesSaveRequestSchema, response: CompanyRulesViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }], example: { request: { requestId: "change-0002", expectedVersion: 0, rules: [{ text: "Write tests first.", priority: "required" }] }, response: { version: 1, rules: [{ text: "Write tests first.", priority: "required" }] } } },
  { id: "company.ai_source.read", method: "GET", path: "/v1/app/org/ai-source", requires: "full", response: CompanyAiSourceViewSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: { source: "rovara", version: 1, state: "chosen" } } },
  { id: "company.ai_source.save", method: "PUT", path: "/v1/app/org/ai-source", requires: "full", webAppOnly: true, request: CompanyAiSourceSaveRequestSchema, response: CompanyAiSourceViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0003", expectedVersion: 0, source: "rovara" }, response: { source: "rovara", version: 1, state: "chosen" } } },
  { id: "company.learning_switch.read", method: "GET", path: "/v1/app/org/learning-switch", requires: "full", response: CompanyLearningSwitchViewSchema, errors: [{ code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { response: { on: true, version: 1, state: "set" } } },
  { id: "company.learning_switch.save", method: "PUT", path: "/v1/app/org/learning-switch", requires: "full", webAppOnly: true, request: CompanyLearningSwitchSaveRequestSchema, response: CompanyLearningSwitchViewSchema, errors: [{ code: "CHANGE_STALE", status: 409 }, { code: "CONFIG_INVALID", status: 400 }, { code: "FORBIDDEN", status: 403 }, { code: "RUNTIME_UNAVAILABLE", status: 503 }], example: { request: { requestId: "change-0004", expectedVersion: 0, on: true }, response: { on: true, version: 1, state: "set" } } },
  // What Rovara may do on its own (core-host/agent-guardrails-routes.ts): full access only, then any live company member reads the maximum autonomy and only a live company owner or admin changes it. Carries only `requires`,
  // so it rides along unversioned like the rows around it (the answer's shape is `MaxAutonomyViewSchema` in the engine's contracts, read tolerantly): no schema, no version bump.
  { method: "GET", path: "/v1/app/org/agent-guardrails", requires: "full" },
  { method: "PUT", path: "/v1/app/org/agent-guardrails", requires: "full" },
  // The company's "Recognise people by their work email" switch (core-host/identity-linking-setting-routes.ts, identity linking design 1207 C2): full access only, then only a live company owner or admin reads or changes it. Carries
  // only `requires`, so it rides along unversioned: no schema, no version bump (the shapes are `IdentityLinkingSettingViewSchema` and `IdentityLinkingSettingSaveRequestSchema`, read and written strictly by the route).
  { method: "GET", path: "/v1/app/org/identity-linking", requires: "full" },
  { method: "PUT", path: "/v1/app/org/identity-linking", requires: "full" },
  // The company's design review setting (core-host/design-review-company-routes.ts, owner 2026-12-11): full access only, then only a live company owner or admin reads it or changes it (POST { action: "allow" | "save" }). Carries only
  // `requires`, so it rides along unversioned: no schema, no version bump (the shapes are the engine contracts' `DesignReviewCompanyBodySchema` and `DesignReviewCompanyStateSchema`, read and written strictly by the route).
  { method: "GET", path: "/v1/app/org/design-review", requires: "full" },
  { method: "POST", path: "/v1/app/org/design-review", requires: "full" },
  // PRIVATE-PACKAGES P1b: the company's package tokens (core-host/package-registries-routes.ts): full access only; any live member reads the status line, only a live owner or admin sets, replaces or deletes. No row answers a value.
  // CONNECTORS: the company's Connections card for every source connector (aws/source-connection-routes.ts): the cards (any member), connect with the form's fields (live owner or admin) and disconnect (live owner). No schema: not in the contract digest.
  { method: "GET", path: "/v1/app/company/connections", requires: "full" },
  { method: "PUT", path: "/v1/app/company/connections/{connector}", requires: "full" },
  { method: "DELETE", path: "/v1/app/company/connections/{connector}", requires: "full" },
  { method: "GET", path: "/v1/app/company/package-registries", requires: "full" },
  { method: "PUT", path: "/v1/app/company/package-registries", requires: "full" },
  { method: "DELETE", path: "/v1/app/company/package-registries", requires: "full" },
  // DEC 254zzz39 (6): the task owner's "Accept findings" on the web page, the one route that may accept a SECURITY finding on a core task (core-host/dev-routes.ts TASK_PAGE_FINDINGS): full access only, then the
  // web app's own client and the task's owner. Additive: no existing row changed.
  { method: "POST", path: "/v1/app/tasks/{taskId}/review-findings", requires: "full" },
  // DEC 254zzz94: the Merge button on a finished task (core-host/hosted-merge-routes.ts). Reading whether it would merge is a task read; the press is full access only, then the web app's own client
  // (DEC 254zzz91), the task owner / co-owner / project admin / company admin rule, Rovara's checks and GitHub's mergeable state. Additive: no existing row changed.
  // SOLO-OWNER-MERGE (no version bump, as the merge read's `draft` before it: the row carries no schema, so the contract digest is unchanged): the merge read also names the optional `approval` ("sole_owner") and `approvalNote` (Code's own sentence) when it is ready only because the company's one person, its owner, needs no second approval; the audit list gains `task.merge_approval_waived`. Both optional: an older client ignores them.
  // G1205-242 (version 1.38): when the merge waits for another approver, the merge read also names the optional `approvers` ([{ name, role }]: the display names and roles of the company's owners, admins and the project's
  // administrators who can approve, the task's requester left out). Additive and optional (an older client ignores it); the row carries no schema, so the contract digest is unchanged.
  { method: "GET", path: "/v1/app/tasks/{taskId}/merge", requires: "tasks:read" },
  { method: "POST", path: "/v1/app/tasks/{taskId}/merge", requires: "full" },
  // PR-SYNC-2: "Update now" beside the pull request's status line: asks Rovara to bring the branch up to date at once (the website's own client, the same who-may-merge rule as the press, at any autonomy). Carries only `requires`, so it rides
  // along unversioned like the press row (the GET merge answer also gains an optional `branch` member, read tolerantly): no new schema, no version bump.
  { method: "POST", path: "/v1/app/tasks/{taskId}/merge/update", requires: "full" },
  // G1204-168: "Mark ready for review" beside a draft pull request's reason: takes the named draft pull requests out of draft (the website's own client, the same who-may-merge rule as the press, at any autonomy); it never merges. The
  // GET merge answer also gains an optional `draft` member (why each draft is a draft and whether the press is offered), read tolerantly. Carries only `requires`: no schema, no version bump.
  { method: "POST", path: "/v1/app/tasks/{taskId}/merge/ready", requires: "full" },
  // RD-2d: the file behind a link of the checks read (core-host/task-evidence-file-routes.ts): one stored file of the task's CURRENT evidence pack (command output as text/plain, a screenshot as image/jpeg), served after the
  // task read's own rule; anyone who may not read the task, and any digest the pack does not name, reads exactly as a missing task. Carries only `requires`, so it rides along unversioned (no schema, no new code).
  { method: "GET", path: "/v1/app/tasks/{taskId}/evidence/{sha}", requires: "tasks:read" },
  // Script tokens are long-lived credentials, and a person erase deletes a removed person's records: full access only (and a live owner or admin to make a token or erase).
  // #1175: the company's per-step agent model choice (core-host/agent-model-routes.ts): full access only, then the core reads the live role (any member reads,
  // an owner or admin changes). Without these rows the broker answered 404 before auth, and Cloud's "AI and spending" step could never finish.
  // Code API 1.31: the answer (and the engine and learning model reads) also name `displayName` for every model, the name people read beside the id (optional, read tolerantly; the id stays the key).
  // Also optional and read tolerantly (this row names no schema, so the digest and the version are unchanged): `offered.sources`, which source offers which model, `[{ source, labelKey, models: [name] }]` in the company's saved source order, a model under the first source that offers it. Absent from a gateway older than the groups; `offered.models` is still the whole list.
  { method: "GET", path: "/v1/app/agent-models", requires: "full" },
  { method: "POST", path: "/v1/app/agent-models", requires: "full" },
  { method: "GET", path: "/v1/app/script-tokens", requires: "full" },
  { method: "POST", path: "/v1/app/script-tokens", requires: "full" },
  { method: "POST", path: "/v1/app/script-tokens/{tokenId}/revoke", requires: "full" },
  { method: "POST", path: "/v1/app/people/{personId}/erase", requires: "full" },
];

/** The /v1/dev/* rows, in table order. */
export const DEV_ROUTES: readonly Route[] = ROUTES.filter((route) => route.path.startsWith("/v1/dev/"));

/** The /v1/app/* rows (Lane L12), in table order. */
export const APP_ROUTES: readonly Route[] = ROUTES.filter((route) => route.path.startsWith("/v1/app/"));
