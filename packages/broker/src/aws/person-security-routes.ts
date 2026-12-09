// AUTH-SESSIONS (design doc C8, C11, D #24 and #25): the person's own sessions and sign-in alerts on the developer API, for the web app's Account screen. The web app calls them AS the signed-in person, through its
// full-access web-app sign-in client.
//
//   GET    /v1/dev/me/sessions                          the caller's live sessions: { sessions: [{ ref, kind, method, device?, createdAt, lastSeenAt, expiresAt, current }], csrf }  (never a token or a session id)
//   DELETE /v1/dev/me/sessions/{ref}                    end one session (any of the caller's own, the current one too): { revoked: true, current }
//   POST   /v1/dev/me/sessions/revoke-others    {}      end every session but the one making the call: { revoked: true }
//   POST   /v1/dev/me/sessions/revoke-all       {}      sign out everywhere, this session too: { revoked: true }
//   GET    /v1/dev/me/sign-in-alerts                    the caller's open alerts that a sign-in method was added or removed: { alerts: [{ id, kind, method, by, at, expiresAt }], csrf }
//   POST   /v1/dev/me/sign-in-alerts/{id}/not-me  {}    "This wasn't me": removes the method (when it was added) and signs out everywhere: { removed?, signedOut: true }
//   POST   /v1/dev/me/sign-in-alerts/{id}/dismiss {}    "That was me": spends the alert: { dismissed: true }
//
// Web app only (`caller.webApp`), the caller is the verified person (never a body or an address), and EVERY write carries the session's CSRF value in the `x-rovara-csrf` header (a list answers it): a missing or wrong
// one is a 403 before anything is forwarded. A session or alert that is not the caller's, is spent or has expired is a 404 with the same words for each. The broker may not write the sign-in table: every route forwards to
// DeveloperIdentity (developer/person-security.ts), naming the caller ONLY by the developer id and session id of the verified token.
import { z } from "zod";
import {
  PERSON_CSRF_HEADER, PERSON_SECURITY_TEXT, SessionRefSchema, SignInAlertIdSchema, agentXError, routeNotServed,
  type PersonSecurityAnswer, type PersonSecurityRefusal, type PersonSecurityRequest, type SignInAlertRef,
} from "@agentx/contracts";
import { sameCsrf } from "../developer/session-ref.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";

/** One call to DeveloperIdentity; a refusal of its own (`unavailable`) when it cannot be reached or answers something that does not read. */
export type PersonSecurityForward = (request: PersonSecurityRequest) => Promise<PersonSecurityAnswer>;
/** Tells the person on Slack that a sign-in method changed (best effort, never throws what could undo the change). */
export type SignInAlertAnnounce = (alert: SignInAlertRef) => Promise<void>;

export const PERSON_SECURITY_PATH = /^\/v1\/dev\/me\/(?:sessions(?:\/([^/]+))?|sign-in-alerts(?:\/([^/]+)\/(not-me|dismiss))?)$/u;
/** The two named session routes (the rest of the sessions' paths carry a handle). */
const REVOKE_OTHERS_PATH = "/v1/dev/me/sessions/revoke-others";
const REVOKE_ALL_PATH = "/v1/dev/me/sessions/revoke-all";
const NoBody = z.object({}).strict();
const NOT_SET_UP = PERSON_SECURITY_TEXT.notSetUp;

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

/** DeveloperIdentity's refusal as the API's error, with its fixed words. */
function refused(answer: PersonSecurityRefusal): never {
  switch (answer.error) {
    case "signed_out": throw agentXError("AUTH_REQUIRED", PERSON_SECURITY_TEXT.signedOut);
    case "not_found": throw agentXError("NOT_FOUND", PERSON_SECURITY_TEXT.notFound);
    case "forbidden": throw agentXError("FORBIDDEN", PERSON_SECURITY_TEXT.otherSignIn);
    case "not_set_up": throw agentXError("NOT_FOUND", NOT_SET_UP);
    case "invalid_request": throw agentXError("CONFIG_INVALID", PERSON_SECURITY_TEXT.invalid);
    default: throw agentXError("RUNTIME_UNAVAILABLE", PERSON_SECURITY_TEXT.unavailable);
  }
}
function okOrRefused<T extends { ok: true }>(answer: T | PersonSecurityRefusal): Omit<T, "ok"> {
  if (answer.ok !== true) refused(answer);
  const { ok: _ok, ...rest } = answer;
  void _ok;
  return rest;
}

type Who = { developerId: string; sessionId: string };

/** Who may call these routes, and the CSRF check of every write: before the body is read or anything is forwarded. */
function admitted(forward: PersonSecurityForward | undefined, caller: DeveloperCaller, request: AdaptedHttpRequest): { forward: PersonSecurityForward; who: Who } {
  // A session that is not a sign-in session (a registered service's own token has none) is never a person managing their own sign-ins.
  if (caller.sessionId === "") throw agentXError("AUTH_REQUIRED", PERSON_SECURITY_TEXT.signedOut);
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", PERSON_SECURITY_TEXT.webOnly);
  if (forward === undefined) throw agentXError("NOT_FOUND", NOT_SET_UP);
  if (request.method !== "GET") {
    // CSRF: every write names the session's own CSRF value.
    if (!sameCsrf(caller.sessionId, request.headers[PERSON_CSRF_HEADER])) throw agentXError("FORBIDDEN", PERSON_SECURITY_TEXT.csrf);
    if (!NoBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", PERSON_SECURITY_TEXT.invalid);
  }
  return { forward, who: { developerId: caller.developerId, sessionId: caller.sessionId } };
}

async function routeSessions(forward: PersonSecurityForward, who: Who, method: string, path: string, ref: string | undefined): Promise<unknown> {
  if (method === "GET" && ref === undefined) return okOrRefused(await forward({ kind: "person-sessions-list", ...who }) as Extract<PersonSecurityAnswer, { sessions: unknown }>);
  if (method === "POST" && path === REVOKE_OTHERS_PATH) { okOrRefused(await forward({ kind: "person-sessions-revoke-others", ...who })); return { revoked: true as const }; }
  if (method === "POST" && path === REVOKE_ALL_PATH) { okOrRefused(await forward({ kind: "person-sessions-end-all", ...who })); return { revoked: true as const }; }
  if (method !== "DELETE" || ref === undefined || path === REVOKE_OTHERS_PATH || path === REVOKE_ALL_PATH) throw routeNotServed();
  const handle = SessionRefSchema.safeParse(ref);
  // A handle that is not one names no session of anyone: the same answer as a session that is not the caller's.
  if (!handle.success) throw agentXError("NOT_FOUND", PERSON_SECURITY_TEXT.notFound);
  const ended = okOrRefused(await forward({ kind: "person-session-revoke", ...who, ref: handle.data }) as Extract<PersonSecurityAnswer, { current: boolean }>);
  return { revoked: true as const, current: ended.current };
}

async function routeAlerts(forward: PersonSecurityForward, who: Who, method: string, alertId: string | undefined, alertAction: string | undefined): Promise<unknown> {
  if (method === "GET" && alertId === undefined) return okOrRefused(await forward({ kind: "sign-in-alerts-list", ...who }) as Extract<PersonSecurityAnswer, { alerts: unknown }>);
  if (method !== "POST" || alertId === undefined || (alertAction !== "not-me" && alertAction !== "dismiss")) throw routeNotServed();
  const id = SignInAlertIdSchema.safeParse(alertId);
  if (!id.success) throw agentXError("NOT_FOUND", PERSON_SECURITY_TEXT.notFound);
  const dismiss = alertAction === "dismiss";
  const answer = okOrRefused(await forward({ kind: "sign-in-alert-resolve", ...who, alertId: id.data, action: dismiss ? "dismiss" : "not_me" }) as Extract<PersonSecurityAnswer, { signedOut: boolean }>);
  return dismiss ? { dismissed: true as const } : answer;
}

export async function routePersonSecurity(forward: PersonSecurityForward | undefined, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const match = PERSON_SECURITY_PATH.exec(url.pathname);
  if (match === null) throw routeNotServed();
  const admit = admitted(forward, caller, request);
  const [, ref, alertId, alertAction] = match;
  if (url.pathname.startsWith("/v1/dev/me/sessions")) return routeSessions(admit.forward, admit.who, request.method, url.pathname, ref);
  return routeAlerts(admit.forward, admit.who, request.method, alertId, alertAction);
}

/** The forward through the sign-in Lambda (as the other DeveloperIdentity requests): a fault or a reply that does not read is `unavailable`. */
export function personSecurityThroughLambda(invoke: (payload: Uint8Array) => Promise<{ FunctionError?: string | undefined; Payload?: Uint8Array | undefined }>): PersonSecurityForward {
  const unavailable = { ok: false as const, error: "unavailable" as const, message: PERSON_SECURITY_TEXT.unavailable };
  return async (request) => {
    try {
      const response = await invoke(Buffer.from(JSON.stringify(request)));
      if (response.FunctionError !== undefined || response.Payload === undefined) return unavailable;
      const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as unknown;
      if (reply === null || typeof reply !== "object" || typeof (reply as { ok?: unknown }).ok !== "boolean") return unavailable;
      return reply as PersonSecurityAnswer;
    } catch { return unavailable; }
  };
}
