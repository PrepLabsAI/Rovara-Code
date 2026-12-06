// The People confirmation in the web app (owner decision 2026-12-05, deep dive F10). An AI tool or script proposes a role or ownership change on a task and hands a person a link; confirming it is a human-in-the-loop security
// step. The page used to be Code's own (people-confirm-web.ts, on the API host, behind the bare browser sign-in chooser). It is now the app's page, which the app signs in itself; Code answers it as the signed-in person:
//
//   GET  /v1/dev/me/people-confirm/{token}   what the pending request would do: { taskId, requestId, status: "pending", requestedBy, change, effect, companyName?, expiresAt } | { taskId, requestId, status: "complete" }
//        `change` is { kind: "takeOwnership" } or { kind: "role", personName, role, roleLabel }; `effect` is the same change in one sentence; `requestedBy` is the name of the signed-in person (a request is only ever the proposer's own: an AI tool
//        or script acting for them proposed it, and no one else can read or confirm it); `companyName` is the caller's company, when it can be read.
//   POST /v1/dev/me/people-confirm/{token}   {}   confirm it as the caller: { taskId, requestId, status: "COMMITTED" | "PENDING" } (the old page's own words, which the website already reads)
//
// `{token}` is `<taskId>.<requestId>`: the two UUIDs of the old page's address, lower-case, joined by a dot. The app's page is `<web app>/app/people/confirm/{token}`; the old `/review/<task>/task/people/confirm/<request>` answers a 302 to it
// when the broker knows the web app's origin (WEB_APP_ORIGIN) and serves its own page otherwise. A refusal is an ERROR with the old page's statuses (what the website's reader maps to its fixed sentences): 404 `NOT_FOUND` (not yours
// and no such task read the same), 409 `IDEMPOTENCY_CONFLICT` (the request changed or expired) and 503 `RUNTIME_UNAVAILABLE` (try again shortly).
//
// The same rules as the page: web app only, the caller is the verified person (never a body), the request is theirs or it is `not_found`, and the work is the task actions' own (`getTaskPeopleProposal`, `confirmTaskPeopleProposal`).
import { z } from "zod";
import { agentXError, routeNotServed, type AgentXError } from "@agentx/contracts";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { HIDDEN, pendingEffect, type PeopleConfirmActions } from "./people-confirm-web.js";

export const PEOPLE_CONFIRM_APP_PREFIX = "/v1/dev/me/people-confirm/";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN = new RegExp(`^(${UUID})\\.(${UUID})$`, "iu");
const PATH = /^\/v1\/dev\/me\/people-confirm\/([^/]+)$/u;
const NoBody = z.object({}).strict();
const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";

export const PEOPLE_CONFIRM_WEB_ONLY = "Confirming a People change is done in the Rovara web app.";
export const isPeopleConfirmAppPath = (path: string): boolean => PATH.test(path);

/** The token of a task's request, as the app's address carries it. */
export const peopleConfirmToken = (taskId: string, requestId: string): string => `${taskId.toLowerCase()}.${requestId.toLowerCase()}`;

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

/** What a refused read or confirmation throws: the same 404 for not yours and no such task, 409 for a request that changed, else a retryable 503 (the old page's statuses; fixed words, never the cause). */
function refusal(error: unknown): AgentXError {
  const { code } = (error ?? {}) as { code?: unknown };
  if (typeof code === "string" && HIDDEN.has(code)) return agentXError("NOT_FOUND", "this request is not yours, or it does not exist");
  if (code === "IDEMPOTENCY_CONFLICT" || code === "CONFIG_INVALID" || code === "TASK_BUSY" || code === "WORKSPACE_BUSY") return agentXError("IDEMPOTENCY_CONFLICT", "this request changed or expired");
  return agentXError("RUNTIME_UNAVAILABLE", "the request could not be read just now; try again shortly");
}

/** What GET answers: the pending change in parts and words, or `complete`. */
async function readRequest(actions: PeopleConfirmActions, caller: DeveloperCaller, named: { taskId: string; requestId: string }, companyName: (() => Promise<string | undefined>) | undefined): Promise<unknown> {
  const pending = await pendingEffect(actions, caller, named.taskId, named.requestId);
  if (pending === "complete") return { ...named, status: "complete" as const };
  const company = await companyName?.().catch(() => undefined);
  return { ...named, status: "pending" as const, requestedBy: caller.name, change: pending.change, effect: pending.effect, ...(company === undefined ? {} : { companyName: company }), expiresAt: pending.expiresAt };
}

/** What POST answers: `COMMITTED` for a request already done or just confirmed, `PENDING` while it still waits. */
async function confirmRequest(actions: PeopleConfirmActions, caller: DeveloperCaller, named: { taskId: string; requestId: string }): Promise<unknown> {
  if ((await actions.getRequest(caller, named.taskId, named.requestId)).status === "COMMITTED") return { ...named, status: "COMMITTED" as const };
  const result = await actions.confirm(caller, named.taskId, named.requestId);
  return { ...named, status: result.status === "PENDING" ? "PENDING" as const : "COMMITTED" as const };
}

export async function routePeopleConfirmApp(actions: PeopleConfirmActions, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL, companyName?: () => Promise<string | undefined>): Promise<unknown> {
  if (caller.sessionId === "") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", PEOPLE_CONFIRM_WEB_ONLY);
  const found = PATH.exec(url.pathname);
  const confirming = request.method === "POST";
  if (found === null || (!confirming && request.method !== "GET")) throw routeNotServed("not found");
  const parts = TOKEN.exec(found[1]!);
  // A token that is not two UUIDs names nothing: the same answer as a request that is not the caller's.
  if (parts === null) throw refusal({ code: "NOT_FOUND" });
  const named = { taskId: parts[1]!.toLowerCase(), requestId: parts[2]!.toLowerCase() };
  try {
    if (!confirming) return await readRequest(actions, caller, named, companyName);
    if (!NoBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", "confirming a People change takes no body");
    return await confirmRequest(actions, caller, named);
  } catch (error) {
    // A malformed body is the caller's mistake (its own error); everything the actions refuse with is the refusal above.
    if ((error as { code?: unknown } | null)?.code === "CONFIG_INVALID" && !NoBody.safeParse(body(request)).success) throw error;
    throw refusal(error);
  }
}
