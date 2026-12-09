// AUTH-IDENTITY (design 1209, S4 "Is this you?", C5, C11): the link offer made from a companyless session.
//
// A person signs in with method B and has no company. If B's provider-verified email equals a verified email of ONE existing person who signs in with method A (and has a company), the
// session is OFFERED the link. The offer shows method names only. To link, the person must PROVE method A in the same browser session: A's own OAuth, started with a pending-link record
// bound to this session, the OAuth state (the link id) and the browser's PKCE challenge; single use, ten minutes. Only then is identity B adopted onto the existing person (B's empty
// record points at the person, as every connected sign-in does) and B's own session ends. Email is only the hint: it never links anything by itself.
//
// Every request names the CALLER by the developer id and session id of the verified access token (never body values of a public route), as the connected sign-ins' requests do
// (sign-in-links.ts). DeveloperIdentity (the only writer of the sign-in table) reads that session from its own table.
import { z } from "zod";
import { DeveloperSignInMethodSchema, type DeveloperSignInMethod } from "./developer-web.js";
import type { SignInAlertRef } from "./person-security.js";

/** How long a started identity link may take, start to finish (seconds): ten minutes (design C5), single use. */
export const IDENTITY_LINK_SECONDS = 600;
/** How many links one companyless session may start (a rate limit; a decline or a finished link ends the session's offer). */
export const IDENTITY_LINK_STARTS_MAX = 5;

const DeveloperId = z.string().regex(/^[a-f0-9]{64}$/);
const SessionId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const Pkce = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const ClientState = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
/** The id of a started identity link (`idl_` and 43 base64url characters: also the OAuth state) and the one-time code its callback hands the browser (`idc_`). */
export const IdentityLinkIdSchema = z.string().regex(/^idl_[A-Za-z0-9_-]{43}$/);
export const IdentityLinkCodeSchema = z.string().regex(/^idc_[A-Za-z0-9_-]{43}$/);

// ---- The public routes' bodies (the broker validates them strictly before anything else) ----
export const IdentityLinkStartBodySchema = z.object({ method: DeveloperSignInMethodSchema, challenge: Pkce, returnTo: z.string().url().max(2_048), state: ClientState }).strict();
export type IdentityLinkStartBody = z.infer<typeof IdentityLinkStartBodySchema>;
export const IdentityLinkFinishBodySchema = z.object({ linkId: IdentityLinkIdSchema, linkCode: IdentityLinkCodeSchema, verifier: Pkce }).strict();
export type IdentityLinkFinishBody = z.infer<typeof IdentityLinkFinishBodySchema>;

// ---- The broker's requests to DeveloperIdentity ----
/** Status: the caller's live companyless session asks whether it is offered a link, and where a started one stands. */
export const IdentityLinkStatusRequestSchema = z.object({ kind: z.literal("identity-link-status"), developerId: DeveloperId, sessionId: SessionId }).strict();
export type IdentityLinkStatusRequest = z.infer<typeof IdentityLinkStatusRequestSchema>;
/** Start: prove `method` (one of the person's existing methods the offer named); the answer is where to send the browser. */
export const IdentityLinkStartRequestSchema = z.object({
  kind: z.literal("identity-link-start"), developerId: DeveloperId, sessionId: SessionId, method: DeveloperSignInMethodSchema, challenge: Pkce, returnTo: z.string().url().max(2_048), state: ClientState,
}).strict();
export type IdentityLinkStartRequest = z.infer<typeof IdentityLinkStartRequestSchema>;
/** Finish: the SAME session, with the browser's one-time code and the web app's verifier, adopts the caller's identity onto the person it proved. */
export const IdentityLinkFinishRequestSchema = z.object({
  kind: z.literal("identity-link-finish"), developerId: DeveloperId, sessionId: SessionId, linkId: IdentityLinkIdSchema, linkCode: IdentityLinkCodeSchema, verifier: Pkce,
}).strict();
export type IdentityLinkFinishRequest = z.infer<typeof IdentityLinkFinishRequestSchema>;
/** Decline ("No, keep these separate"): ends this session's offer and voids any link it started. */
export const IdentityLinkDeclineRequestSchema = z.object({ kind: z.literal("identity-link-decline"), developerId: DeveloperId, sessionId: SessionId }).strict();
export type IdentityLinkDeclineRequest = z.infer<typeof IdentityLinkDeclineRequestSchema>;

/**
 * Where the caller's offer stands. `none`: no offer (no match, or the session is not a companyless one). `offered`: shown. `started`: a link was started and its proof has not come back.
 * `proved`: the proof came back, finish is next. `declined`: the person said no for this session.
 */
export type IdentityLinkState = "none" | "offered" | "started" | "proved" | "declined";
/** What the offer shows: the method the person signed in with, and the methods the existing account signs in with (names only: never a company, a person, a role or an email). */
export interface IdentityLinkOffer { signedInWith: DeveloperSignInMethod; existingMethods: DeveloperSignInMethod[] }

export type IdentityLinkRefusal = { ok: false; error: "refused" | "signed_out" | "not_set_up" | "invalid_request" | "unavailable"; message: string };
export type IdentityLinkStatusResponse = { ok: true; state: IdentityLinkState; offer?: IdentityLinkOffer; linkId?: string } | IdentityLinkRefusal;
export type IdentityLinkStartResponse = { ok: true; authorizeUrl: string; linkId: string; expiresInSeconds: number } | IdentityLinkRefusal;
/**
 * Finish's answer. The caller's session is over once it succeeds (its record now points at the person): the app signs in again with the same method and lands in the person's company. `alert` (AUTH-SESSIONS) is the
 * "a sign-in method was added" alert written to the person in the same transaction; it goes no further than the broker, which tells the person and drops it from the web app's answer.
 */
export type IdentityLinkFinishResponse = { ok: true; method: DeveloperSignInMethod; signInAgain: true; alert?: SignInAlertRef } | IdentityLinkRefusal;
export type IdentityLinkDeclineResponse = { ok: true } | IdentityLinkRefusal;

/** Fixed words, never echoing anything a request or a provider sent. `refused` is the ONE answer for every reason a link cannot be made, so it never says which. */
export const IDENTITY_LINK_TEXT = {
  refused: "That sign-in can't be connected to an account.",
  signedOut: "Your Rovara sign-in has ended. Sign in again.",
  notSetUp: "Connecting sign-ins is not set up on this install.",
  invalid: "That request is not one Rovara understands.",
  unavailable: "Rovara could not finish this just now. Try again in a moment.",
} as const;
