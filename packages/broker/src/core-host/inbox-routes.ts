// The in-app inbox's routes on the core host (web task channel C7): `GET /v1/app/inbox` (the caller's own attention rows, newest first, one bounded page with a cursor) and `POST /v1/app/inbox/read` (`{ requestId, ids }`,
// marks only the caller's own rows), `POST /v1/app/inbox/hide` and `/unhide` (dismiss or snooze the caller's own items, and bring them back; they never change the task) and `GET /v1/app/inbox?view=hidden` (what the caller hid). Served by the core host only; the legacy engine has no inbox (D6).
//
// The company is the live membership's (the host mounts this per company and checks the principal is that company's); the person is the verified principal's. Nothing about who or which company comes from a query or
// a body. Every row is checked again against the person's session access now (`core/notify/inbox.ts`), so a person who lost access reads nothing. Refusals are fixed words that echo nothing.
import { routeNotServed, errorBody, agentXError } from "@agentx/contracts";
import { listInbox, markInboxRead, type InboxDeps, type InboxPerson } from "../core/notify/inbox.js";
import { hideInboxItems, unhideInboxItems } from "../core/notify/inbox-hide-actions.js";
import { writeNotifyPrefs } from "../core/notify/prefs.js";
import { verifyUnsubscribeToken } from "../core/notify/unsubscribe-token.js";
import { listProjectNotices, type ProjectNoticeDeps } from "../core/notify/project-notices.js";
import { createSessionAccess, requestMembers, type SessionMembers } from "../core/sessions/access.js";
import { isListReadBudget } from "../core/ordered-reads.js";
import { requestReads } from "../core/request-reads.js";
import { sessionOpenPath } from "../core/decisions/open-path.js";
import { developerIdOf } from "../core/sessions/create.js";
import type { TaskCaller } from "../core/task-flow/deps.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import type { AgentSessionRecord, DocumentStore, OrgId } from "@agentx/contracts";

export const INBOX_PATH = /^\/v1\/app\/(?:inbox(?:\/read|\/hide|\/unhide|\/project-notices)?|notify\/unsubscribe)$/u;
/** The methods this module serves on a path it owns (any other is the old broker's): the list and the project notices are GETs, a read mark and the unsubscribe are POSTs. */
export const inboxOwns = (path: string, method: string): boolean => (path.endsWith("/read") || path.endsWith("/hide") || path.endsWith("/unhide") || path.endsWith("/unsubscribe") ? method === "POST" : method === "GET");
export const INBOX_SIGN_IN_AGAIN = "Sign in again.";
export const INBOX_BAD_REQUEST = "That request is not valid.";
const HIDE_FIELDS = ["requestId", "ids", "mode", "until"];
/** The fields a read mark and an unhide take. */
const UNHIDE_FIELDS = ["requestId", "ids"];
export const UNSUBSCRIBE_BAD_LINK = "That link is not valid for you. Open it from the email while signed in as the person it was sent to.";
const CURSOR_MAX = 200;

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });
/** The body as an object holding only these fields and a requestId (a UUID); anything else is a fixed refusal. */
function bodyOf(text: string | undefined, allowed: readonly string[]): Record<string, unknown> {
  let body: unknown;
  try { body = text === undefined || text === "" ? undefined : JSON.parse(text); } catch { body = undefined; }
  const fields = typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
  if (fields === undefined || Object.keys(fields).some((key) => !allowed.includes(key)) || typeof fields["requestId"] !== "string" || !REQUEST_ID.test(fields["requestId"])) throw agentXError("CONFIG_INVALID", INBOX_BAD_REQUEST);
  return fields;
}
/** The same, with a list of ids as well (a read mark, a hide and an unhide all name inbox ids). */
function idsBodyOf(text: string | undefined, allowed: readonly string[]): { requestId: string; ids: unknown[]; fields: Record<string, unknown> } {
  const fields = bodyOf(text, allowed);
  if (!Array.isArray(fields["ids"])) throw agentXError("CONFIG_INVALID", INBOX_BAD_REQUEST);
  return { requestId: fields["requestId"] as string, ids: fields["ids"] as unknown[], fields };
}
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type RequestReadsStore = ReturnType<typeof requestReads>["store"];

export interface InboxRoutesDeps {
  store: Pick<DocumentStore, "get" | "put" | "query" | "update" | "delete" | "getMany">;
  companyId: OrgId;
  origin: () => string;
  members: SessionMembers;
  /** The key that verifies the signed link of an attention email (the hosted core with the attention email switch on). Absent: the unsubscribe route is not served. */
  unsubscribeKey?: Buffer;
  now?: () => number;
  /** One structured line per inbox listing (`inbox.list_timing`: counts and milliseconds only). Absent: no line. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** L4-U5b: the live reads the project notices are checked against (does the person still administer the project, is its setup still broken). Absent: no project notice is ever shown. */
  projectNotices?: Pick<ProjectNoticeDeps, "administers" | "setupRead"> | undefined;
}

/** `POST /v1/app/inbox/hide` (dismiss or snooze the caller's own items) and `/unhide` (bring them back): each acts on the caller's own hide rows only and never changes a task. */
function hideRoute(ctx: { deps: InboxRoutesDeps; now: () => number; access: InboxDeps["access"]; who: InboxPerson }, hiding: boolean, text: string | undefined): Promise<unknown> {
  const { requestId, ids, fields } = idsBodyOf(text, hiding ? HIDE_FIELDS : UNHIDE_FIELDS);
  const base = { store: ctx.deps.store, now: ctx.now };
  if (!hiding) return unhideInboxItems(base, ctx.who, { requestId, ids });
  return hideInboxItems({ ...base, link: (sessionId) => `${ctx.deps.origin()}${sessionOpenPath(sessionId)}`, access: ctx.access }, ctx.who, { requestId, ids, mode: fields["mode"], until: fields["until"] });
}

export function createInboxRoutes(deps: InboxRoutesDeps): (request: BrokerRequest, caller: TaskCaller) => Promise<BrokerResponse | undefined> {
  const now = deps.now ?? (() => Date.now());
  // A person with no access to a session reads as nothing; the read budget running out says nothing about the person, so it goes up and the page ends before the row.
  // `store` is the request's own (the listing reads its records through the request's map); `existsOnly`: the caller needs only whether the person may read the session, and whether they own it.
  const accessOf = (caller: TaskCaller, store: InboxRoutesDeps["store"] | RequestReadsStore = deps.store, existsOnly = false) => {
    // The rows of one request are checked together, so the person's company role and project grants are read once for the request (`requestMembers`), never kept past it; each row still has its own access check.
    const access = createSessionAccess({ store, members: requestMembers(deps.members) });
    const options = existsOnly ? { readOnlyPath: true as const, existsOnly: true as const } : { readOnlyPath: true as const };
    return async (session: AgentSessionRecord): Promise<{ owner: boolean } | undefined> => { try { const found = await access.of(caller.principal, session, options); return { owner: found.owner }; } catch (error) { if (isListReadBudget(error)) throw error; return undefined; } };
  };
  return async (request, caller) => {
    const url = new URL(request.path, "http://core");
    if (!INBOX_PATH.test(url.pathname)) return undefined;
    // The host mounts one runtime per company the caller's membership names; a principal of any other company is never served from it.
    if (caller.principal.companyId !== deps.companyId) return json(401, errorBody({ code: "UNAUTHENTICATED", message: INBOX_SIGN_IN_AGAIN }));
    const who = { companyId: deps.companyId, developerId: developerIdOf(caller.principal) };
    if (url.pathname === "/v1/app/notify/unsubscribe") {
      if (request.method !== "POST") return undefined;
      if (deps.unsubscribeKey === undefined) throw agentXError("NOT_FOUND", "That is not on the core engine on this install yet.");
      const fields = bodyOf(request.body, ["requestId", "token"]);
      // The link only says which person it was sent to: it stops emails for the signed-in person it names, and for nobody else. Anything wrong with it (not signed here, expired, someone else's) is one answer.
      const named = verifyUnsubscribeToken(deps.unsubscribeKey, fields["token"], now());
      if (named === undefined || named.orgId !== who.companyId || named.developerId !== who.developerId) throw agentXError("CONFIG_INVALID", UNSUBSCRIBE_BAD_LINK);
      await writeNotifyPrefs({ store: deps.store, now: () => new Date(now()) }, who.companyId, who.developerId, { emailUnsubscribed: true });
      return json(200, { emailUnsubscribed: true });
    }
    if (url.pathname === "/v1/app/inbox/read") {
      if (request.method !== "POST") return undefined;
      const read = idsBodyOf(request.body, UNHIDE_FIELDS);
      return json(200, { marked: await markInboxRead({ store: deps.store, now }, who, read.ids) });
    }
    if (url.pathname === "/v1/app/inbox/hide" || url.pathname === "/v1/app/inbox/unhide") {
      if (request.method !== "POST") return undefined;
      return json(200, await hideRoute({ deps, now, access: accessOf(caller), who }, url.pathname.endsWith("/hide"), request.body));
    }
    if (request.method !== "GET") return undefined;
    if (url.pathname === "/v1/app/inbox/project-notices") {
      if (url.search !== "") throw agentXError("CONFIG_INVALID", INBOX_BAD_REQUEST);
      // The project notices are written under the recipient's PERSON id (what the hosted recipient read names and `administers` is asked about), not the session inbox's hashed developer id.
      return json(200, deps.projectNotices === undefined ? { items: [] } : await listProjectNotices({ store: deps.store, now, ...deps.projectNotices }, { companyId: deps.companyId, developerId: caller.principal.personId }));
    }
    const limitText = url.searchParams.get("limit");
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const view = url.searchParams.get("view") ?? "inbox";
    if (view !== "hidden" && view !== "inbox") throw agentXError("CONFIG_INVALID", INBOX_BAD_REQUEST);
    if (cursor !== undefined && cursor.length > CURSOR_MAX) throw agentXError("CONFIG_INVALID", INBOX_BAD_REQUEST);
    const limit = limitText === null ? undefined : /^[0-9]{1,3}$/u.test(limitText) ? Number(limitText) : Number.NaN;
    // The listing's records are read together through the request's own map (the sessions, their tasks and People lists: a few calls for a hundred rows), and each row's access check asks only whether the person may read it.
    const reads = requestReads(deps.store);
    const page = await listInbox({
      store: reads.store, now,
      link: (sessionId) => `${deps.origin()}${sessionOpenPath(sessionId)}`,
      access: accessOf(caller, reads.store, true),
      prime: (keys) => reads.prime(keys), calls: () => reads.calls(), ...(deps.log === undefined ? {} : { log: deps.log }),
    }, who, { limit, cursor, view });
    return json(200, page);
  };
}

/** The host's one line for an inbox path: not wired (no session members) is the fixed "not on the core yet"; a method this route does not own is the unmatched route's answer (NOT_FOUND "route not found" with reason `route_not_served`). */
export async function inboxAnswer(routes: ReturnType<typeof createInboxRoutes> | undefined, request: BrokerRequest, caller: TaskCaller): Promise<BrokerResponse> {
  if (routes === undefined) throw agentXError("NOT_FOUND", "That is not on the core engine on this install yet.");
  return (await routes(request, caller)) ?? json(404, errorBody(routeNotServed()));
}
