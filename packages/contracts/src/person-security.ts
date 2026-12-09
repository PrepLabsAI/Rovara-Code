// AUTH-SESSIONS (design doc C8, C11, D #24 and #25): a person's own sign-in sessions and the alerts that tell them a sign-in method was added or removed.
// The broker may not write the sign-in table, so each request below goes to DeveloperIdentity, which owns it. Each names the CALLER by the developer id and session id of their verified
// access token (never body values of a public route); DeveloperIdentity reads that session from its own table and acts only on that person's rows.
import { z } from "zod";
import { DeveloperSignInMethodSchema } from "./developer-web.js";
import { LinkableSignInMethodSchema } from "./sign-in-links.js";

const DeveloperId = z.string().regex(/^[a-f0-9]{64}$/);
const SessionId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

// ---- sessions ----
/** What a session is: the review-page cookie sign-in (`browser`), the web app's own sign-in (`web`), or the Rovara CLI's (`cli`). */
export const PERSON_SESSION_KINDS = ["browser", "web", "cli"] as const;
export const PersonSessionKindSchema = z.enum(PERSON_SESSION_KINDS);
export type PersonSessionKind = z.infer<typeof PersonSessionKindSchema>;
/**
 * The handle of one session in a list: 32 lower-case hex characters, a digest of the session id. The session id itself is a login credential (the browser's cookie), so it never leaves the sign-in server;
 * the handle is only meaningful in the list of the person who owns the session.
 */
export const SessionRefSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const PersonSessionViewSchema = z.object({
  ref: SessionRefSchema, kind: PersonSessionKindSchema, method: DeveloperSignInMethodSchema,
  /** A coarse browser and system name ("Chrome on macOS"); absent when the sign-in sent none, and for a session older than this field. Never the raw user agent. */
  device: z.string().max(80).optional(),
  createdAt: z.iso.datetime(),
  /** The last time the session's token was renewed (a browser session is never renewed, so it is the sign-in time). Not a per-request time: the sign-in table is not written on every request. */
  lastSeenAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  current: z.boolean(),
}).strict();
export type PersonSessionView = z.infer<typeof PersonSessionViewSchema>;
/** A write on the person's sessions carries the session's CSRF value (the list answers it) in this header; a missing or wrong one is refused with 403. */
export const PERSON_CSRF_HEADER = "x-rovara-csrf";
export const CsrfValueSchema = z.string().regex(/^[a-f0-9]{64}$/);

// ---- alerts ----
export const SIGN_IN_ALERT_KINDS = ["added", "removed"] as const;
export const SignInAlertKindSchema = z.enum(SIGN_IN_ALERT_KINDS);
export type SignInAlertKind = z.infer<typeof SignInAlertKindSchema>;
/** An alert's id: `sal_` and 43 base64url characters (256 random bits). It names one alert of one person and is single use; it is not a credential (using it needs the person's own live sign-in). */
export const SignInAlertIdSchema = z.string().regex(/^sal_[A-Za-z0-9_-]{43}$/);
export const SignInAlertViewSchema = z.object({
  id: SignInAlertIdSchema, kind: SignInAlertKindSchema, method: LinkableSignInMethodSchema, by: z.enum(["self", "admin"]),
  at: z.iso.datetime(), expiresAt: z.iso.datetime(),
}).strict();
export type SignInAlertView = z.infer<typeof SignInAlertViewSchema>;
/** What a sign-in change tells its caller, so the broker can send the Slack message: the alert is already written (in the change's own transaction). */
export const SignInAlertRefSchema = z.object({ id: SignInAlertIdSchema, personId: DeveloperId, kind: SignInAlertKindSchema, method: LinkableSignInMethodSchema, by: z.enum(["self", "admin"]) }).strict();
export type SignInAlertRef = z.infer<typeof SignInAlertRefSchema>;
/** How long an alert waits to be answered (seconds). */
export const SIGN_IN_ALERT_SECONDS = 14 * 24 * 60 * 60;

// ---- the broker's requests to DeveloperIdentity ----
const Caller = { developerId: DeveloperId, sessionId: SessionId } as const;
export const PersonSessionsListRequestSchema = z.object({ kind: z.literal("person-sessions-list"), ...Caller }).strict();
export type PersonSessionsListRequest = z.infer<typeof PersonSessionsListRequestSchema>;
export const PersonSessionRevokeRequestSchema = z.object({ kind: z.literal("person-session-revoke"), ...Caller, ref: SessionRefSchema }).strict();
export type PersonSessionRevokeRequest = z.infer<typeof PersonSessionRevokeRequestSchema>;
/** Ends every session of the caller except the one named in the request (the caller's own current session). */
export const PersonSessionsRevokeOthersRequestSchema = z.object({ kind: z.literal("person-sessions-revoke-others"), ...Caller }).strict();
export type PersonSessionsRevokeOthersRequest = z.infer<typeof PersonSessionsRevokeOthersRequestSchema>;
/** Sign out everywhere: every session of the caller ends, the current one too. */
export const PersonSessionsEndAllRequestSchema = z.object({ kind: z.literal("person-sessions-end-all"), ...Caller }).strict();
export type PersonSessionsEndAllRequest = z.infer<typeof PersonSessionsEndAllRequestSchema>;
export const SignInAlertsListRequestSchema = z.object({ kind: z.literal("sign-in-alerts-list"), ...Caller }).strict();
export type SignInAlertsListRequest = z.infer<typeof SignInAlertsListRequestSchema>;
/** `not_me`: remove the method (when it was added) and sign out everywhere. `dismiss`: "that was me". Either spends the alert. */
export const SignInAlertResolveRequestSchema = z.object({ kind: z.literal("sign-in-alert-resolve"), ...Caller, alertId: SignInAlertIdSchema, action: z.enum(["not_me", "dismiss"]) }).strict();
export type SignInAlertResolveRequest = z.infer<typeof SignInAlertResolveRequestSchema>;

/** Every request above, and every answer. */
export type PersonSecurityRequest = PersonSessionsListRequest | PersonSessionRevokeRequest | PersonSessionsRevokeOthersRequest | PersonSessionsEndAllRequest | SignInAlertsListRequest | SignInAlertResolveRequest;

/**
 * `signed_out`: the caller's session is not live. `not_found`: no such session or alert of THIS person (another person's, an expired or spent one: the same answer).
 * `forbidden`: "That was me" on an added method, from a session signed in WITH that method (whoever added it could otherwise hide the alert): the person confirms from another sign-in.
 */
export type PersonSecurityRefusal = { ok: false; error: "signed_out" | "not_found" | "forbidden" | "not_set_up" | "invalid_request" | "unavailable"; message: string };
export type PersonSessionsListResponse = { ok: true; sessions: PersonSessionView[]; csrf: string } | PersonSecurityRefusal;
export type PersonSessionRevokeResponse = { ok: true; current: boolean } | PersonSecurityRefusal;
export type PersonSessionsRevokeOthersResponse = { ok: true } | PersonSecurityRefusal;
export type PersonSessionsEndAllResponse = { ok: true } | PersonSecurityRefusal;
export type SignInAlertsListResponse = { ok: true; alerts: SignInAlertView[]; csrf: string } | PersonSecurityRefusal;
export type SignInAlertResolveResponse = { ok: true; removed?: LinkableSignInMethodRemoved; signedOut: boolean } | PersonSecurityRefusal;
type LinkableSignInMethodRemoved = z.infer<typeof LinkableSignInMethodSchema>;
export type PersonSecurityAnswer = PersonSessionsListResponse | PersonSessionRevokeResponse | PersonSessionsRevokeOthersResponse | PersonSessionsEndAllResponse | SignInAlertsListResponse | SignInAlertResolveResponse;

/** Fixed words, never echoing anything a request carried. */
export const PERSON_SECURITY_TEXT = {
  signedOut: "Your Rovara sign-in has ended. Sign in again.",
  notFound: "That session or alert was not found.",
  notSetUp: "Sessions are not set up on this install.",
  invalid: "That request is not one Rovara understands.",
  unavailable: "Rovara could not finish this just now. Try again in a moment.",
  csrf: "That request could not be checked. Reload the page and try again.",
  webOnly: "Your sessions are managed in the Rovara web app.",
  otherSignIn: "Confirm this from a sign-in that does not use the new method.",
} as const;
