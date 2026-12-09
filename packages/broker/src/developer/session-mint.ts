// packages/broker/src/developer/session-mint.ts
// The two steps every session start shares, factored out of the sign-in server (a pure move: server.ts calls these exactly as it ran them inline) so the beta canary's
// session function (canary-session.ts) builds its session with the same code and never a copy: (1) "may this person hold a session for this company right now" and
// (2) "write the SESSION row, then issue the access token". Nothing here reads a request; every input is a parameter.
import { membershipReadFailed } from "../core/membership-read.js";
import { IMPLICIT_COMPANY_ID, OrgIdSchema, type DeveloperSignInMethod, type SignInClientRecord } from "@agentx/contracts";
import { isUnreadableMembershipRow, type CompanySignInStore } from "./company-membership.js";
import type { CodeGrant, DeveloperSignInStore, SessionRecord } from "./store.js";

/** What the membership check reads: the company layer's store, the install's Slack binding, and the companyless rule (a function of the server's own state). */
export interface MintCheckDependencies {
  company: Pick<CompanySignInStore, "hasOwnIssuer" | "membership"> | undefined;
  slackCompany(): Promise<string | undefined>;
  companyless(personId: string, amr: DeveloperSignInMethod, registered: SignInClientRecord | undefined): Promise<boolean>;
}

/**
 * DEC 254b (a), 254h: whether the company the session names may be signed into by this method now. A company takes the install's shared method (`installMethod`) exactly when it
 * has no issuer of its own, GitHub only ever as the shared method, and Slack from a company with its own issuer only while the workspace is bound to it. #1650: no company is only
 * the companyless path (never the shared method), and the built-in placeholder takes nothing.
 */
async function methodFitsCompany(deps: MintCheckDependencies, company: NonNullable<MintCheckDependencies["company"]>, amr: DeveloperSignInMethod, companyId: string | undefined, installMethod: true | undefined): Promise<boolean> {
  if (companyId === undefined) return installMethod !== true;
  if (companyId === IMPLICIT_COMPANY_ID) return false;
  // DEC 254h: GitHub is only ever the shared method: its session must carry that mark.
  if (amr === "github" && installMethod !== true) return false;
  if (await company.hasOwnIssuer(companyId)) {
    // A company with its own sign-in: never the shared method; its Slack only while the install workspace is bound to it (as before).
    return installMethod !== true && (amr !== "slack" || await deps.slackCompany() === companyId);
  }
  return installMethod === true;
}

/**
 * Recheck live membership at each mint. The stored company only selects the method. DEC 254b (a), 254e: a session (OIDC or Slack) for a company must match how that company
 * signs in NOW: marked `installMethod` exactly when the company has no issuer of its own.
 */
export async function companyMayMint(deps: MintCheckDependencies, personId: string, amr: DeveloperSignInMethod, companyId: string | undefined, registered: SignInClientRecord | undefined, installMethod?: true): Promise<boolean> {
  const { company } = deps;
  if (company === undefined) return true;
  try {
    if (!await methodFitsCompany(deps, company, amr, companyId, installMethod)) return false;
    // DEC 253z: no company asked for: a session with no company, rechecked here at each mint (no membership row at all, the web app).
    if (companyId === undefined) return await deps.companyless(personId, amr, registered);
    // DEC 254e: for Slack too, the company is the session's (membership checked below), never the workspace's binding.
    if (!OrgIdSchema.safeParse(companyId).success) return false;
    const member = await company.membership(personId);
    // Company is live membership; a registered audience cannot cross its owner (#1650: a client that is not install-level and names no company is nobody's).
    return member !== undefined && member.revokedAt === undefined && member.companyId === companyId
      && (registered === undefined || registered.installLevel === true || registered.companyId === companyId);
  } catch (error) {
    // A membership row that reads and is MALFORMED is a fact about the row: no mint, as before (the person is refused, not told to retry forever).
    if (isUnreadableMembershipRow(error)) return false;
    // Everything else read above is a read of membership, the company's sign-in settings or the Slack binding: a THROW is "the read failed", never "may not mint". Only a read that answers decides a refusal,
    // so a failed read can neither refuse a person nor (at the refresh) end their session; the caller answers the retryable 503 (membership-read.ts).
    throw membershipReadFailed();
  }
}

/** One access token as the sign-in server issues it (server.ts `accessToken`, tokens.ts `issueAccessToken`). */
export type IssueAccessToken = (session: SessionRecord) => Promise<{ token: string; expiresIn: number }>;

/**
 * Writes the SESSION row (with its refresh row) and issues the session's access token. `onSession` runs between the two, as the code grant's log line did.
 * A failure of `issue` leaves the row written (as the code grant always did): a caller that must not leave one revokes it (canary-session.ts does).
 */
export async function mintSession(store: Pick<DeveloperSignInStore, "createSession">, grant: CodeGrant & { reviewExpiresAt?: number; endsAt?: number }, issue: IssueAccessToken,
  onSession?: (session: SessionRecord) => void): Promise<{ session: SessionRecord; refreshToken: string; access: { token: string; expiresIn: number } }> {
  const { session, refreshToken } = await store.createSession(grant);
  onSession?.(session);
  return { session, refreshToken, access: await issue(session) };
}

/**
 * AUTH-P1 (item 17): a companyless session whose person has since made (or joined) a company continues in that company at its next refresh, instead of being ended and signing in a second time.
 * Only when a fresh sign-in by the same method, through the same client, would be allowed into that company right now: the person's own LIVE membership (never anyone else's), a real company
 * (not the built-in placeholder), the shared method rules of `companyMayMint` (the company has no issuer of its own, so the session carries `installMethod`), and a registered client that may serve
 * that company. The session row is changed by one conditional write (still live, still without a company); a lost race or any doubt answers undefined and the caller ends the session as before.
 * A read that FAILS throws the retryable membership-read failure (the session is kept).
 */
export async function adoptNewCompany(deps: MintCheckDependencies, store: Pick<DeveloperSignInStore, "adoptSessionCompany">, session: SessionRecord, registered: SignInClientRecord | undefined): Promise<SessionRecord | undefined> {
  const { company } = deps;
  if (company === undefined || session.companyId !== undefined || registered === undefined) return undefined;
  let companyId: string | undefined;
  try {
    const member = await company.membership(session.developerId);
    if (member === undefined || member.revokedAt !== undefined || member.companyId === IMPLICIT_COMPANY_ID || !OrgIdSchema.safeParse(member.companyId).success) return undefined;
    companyId = member.companyId;
  } catch (error) {
    if (isUnreadableMembershipRow(error)) return undefined;
    throw membershipReadFailed();
  }
  if (!await companyMayMint(deps, session.developerId, session.amr, companyId, registered, true)) return undefined;
  return await store.adoptSessionCompany(session.sessionId, companyId) ? { ...session, companyId, installMethod: true } : undefined;
}
