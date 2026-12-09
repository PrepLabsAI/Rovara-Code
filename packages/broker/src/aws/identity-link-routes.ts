// AUTH-IDENTITY #21: the link offer's routes on the developer API. Cloud's "Is this you?" screen (S4) calls them AS the signed-in person, through the web app's own sign-in client, from a COMPANY-LESS
// session (the one session that has no company yet). Documented in the PR body under "Interface".
//
//   GET  /v1/dev/me/identity-link           status: { state: none | offered | started | proved | declined, offer?: { signedInWith, existingMethods }, linkId? }; never a company, a person or an email
//   POST /v1/dev/me/identity-link/start     { method, challenge, returnTo, state } -> { authorizeUrl, linkId, expiresInSeconds }: send the browser to `authorizeUrl` to prove `method`
//   POST /v1/dev/me/identity-link/finish    { linkId, linkCode, verifier } -> { method, signInAgain: true }: the proof came back to `returnTo` as `link_id`, `link_code` (or `link_error`) and `state`
//   POST /v1/dev/me/identity-link/decline   {} -> {}: "No, keep these separate"
//
// The broker may not write the sign-in table: every route forwards to DeveloperIdentity (identity-link-offer.ts), naming the caller ONLY by the developer id and session id of the verified token. Bodies
// are validated strictly here first; every refusal is fixed words that never echo what was sent. The web app's own sign-in client only (the proof returns to it), and a caller that has a company is told
// the same fixed `refused` by DeveloperIdentity (a person who already has a company is never offered the link).
import {
  IDENTITY_LINK_TEXT, IdentityLinkFinishBodySchema, IdentityLinkStartBodySchema, agentXError, routeNotServed,
  type IdentityLinkDeclineResponse, type IdentityLinkFinishResponse, type IdentityLinkRefusal, type IdentityLinkStartResponse, type IdentityLinkStatusResponse,
} from "@agentx/contracts";
import type { AdaptedHttpRequest } from "./lambda.js";
import { tell, type SignInChangeAnnounce, type SignInLinkForward, type SignInLinkRequest } from "./sign-in-link-routes.js";

/** The four paths, each spelled out (the company inventory and the route table tests read them as literals). */
const PATHS: Record<string, "status" | "start" | "finish" | "decline"> = {
  "/v1/dev/me/identity-link": "status", "/v1/dev/me/identity-link/start": "start", "/v1/dev/me/identity-link/finish": "finish", "/v1/dev/me/identity-link/decline": "decline",
};
const NOT_SET_UP = "connecting sign-ins is not set up in this deployment";
export const isIdentityLinkPath = (path: string): boolean => Object.hasOwn(PATHS, path);

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}
function refused(answer: IdentityLinkRefusal): never {
  switch (answer.error) {
    case "signed_out": throw agentXError("AUTH_REQUIRED", IDENTITY_LINK_TEXT.signedOut);
    case "refused": throw agentXError("FORBIDDEN", IDENTITY_LINK_TEXT.refused);
    case "not_set_up": throw agentXError("NOT_FOUND", NOT_SET_UP);
    case "invalid_request": throw agentXError("CONFIG_INVALID", IDENTITY_LINK_TEXT.invalid);
    default: throw agentXError("RUNTIME_UNAVAILABLE", IDENTITY_LINK_TEXT.unavailable);
  }
}
function okOrRefused<T extends { ok: true }>(answer: T | IdentityLinkRefusal): Omit<T, "ok"> {
  if (answer.ok !== true) refused(answer);
  const { ok: _ok, ...rest } = answer;
  void _ok;
  return rest;
}

type Ids = { developerId: string; sessionId: string };
type Kind = "status" | "start" | "finish" | "decline";

/** The request DeveloperIdentity gets for one call: strictly validated, naming only the verified caller; or undefined when the method is not this path's. */
function requestFor(kind: Kind, method: string, ids: Ids, request: AdaptedHttpRequest): SignInLinkRequest | undefined {
  if (kind === "status") return method === "GET" ? { kind: "identity-link-status", ...ids } : undefined;
  if (method !== "POST") return undefined;
  const given = body(request);
  if (kind === "start") return { kind: "identity-link-start", ...ids, ...valid(IdentityLinkStartBodySchema.safeParse(given)) };
  if (kind === "finish") return { kind: "identity-link-finish", ...ids, ...valid(IdentityLinkFinishBodySchema.safeParse(given)) };
  if (given === undefined || typeof given !== "object" || given === null || Object.keys(given).length > 0) throw agentXError("CONFIG_INVALID", IDENTITY_LINK_TEXT.invalid);
  return { kind: "identity-link-decline", ...ids };
}
function valid<T>(parsed: { success: true; data: T } | { success: false }): T {
  if (!parsed.success) throw agentXError("CONFIG_INVALID", IDENTITY_LINK_TEXT.invalid);
  return parsed.data;
}

/**
 * One identity-link call. `caller` is the verified token's person and session (a company-less session passes: the route authenticated it as such). A session that is not a sign-in session (a
 * registered service's own token has none), and any token but the web app's own, never reaches DeveloperIdentity.
 */
export async function routeIdentityLinks(forward: SignInLinkForward | undefined, caller: { developerId: string; sessionId: string; webApp?: true | undefined }, request: AdaptedHttpRequest, url: URL, announce?: SignInChangeAnnounce): Promise<unknown> {
  if (forward === undefined) throw agentXError("NOT_FOUND", NOT_SET_UP);
  const kind = isIdentityLinkPath(url.pathname) ? PATHS[url.pathname] : undefined;
  if (kind === undefined) throw routeNotServed();
  if (caller.sessionId === "") throw agentXError("AUTH_REQUIRED", IDENTITY_LINK_TEXT.signedOut);
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", "This is done on the Rovara website, not from a tool.");
  const forwarded = requestFor(kind, request.method, { developerId: caller.developerId, sessionId: caller.sessionId }, request);
  if (forwarded === undefined) throw routeNotServed();
  const answer = okOrRefused(await forward(forwarded) as IdentityLinkStatusResponse | IdentityLinkStartResponse | IdentityLinkFinishResponse | IdentityLinkDeclineResponse);
  if (kind !== "finish") return answer;
  // AUTH-SESSIONS: the "method added" alert is already written with the link; the person is told only after that commit, best effort, and the alert goes no further than the broker.
  const { alert, ...finished } = answer as { alert?: unknown };
  await tell(announce, { alert });
  return finished;
}
