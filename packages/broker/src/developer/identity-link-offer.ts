// AUTH-IDENTITY #21 (design 1209, S4 "Is this you?", C5, C11): the link offer from a COMPANYLESS session, inside DeveloperIdentity (the only writer of the sign-in table).
//
// The person signed in with method B and has no company. If B's provider-verified email is the verified email of exactly ONE existing person who has a company, signs in with method A and may take B,
// the session is OFFERED the link. The offer carries method names only: never a company, a person, a role or an email. Email is only the hint; it never links anything.
//
//   status   (`identity-link-status`) the caller's live company-less session: is it offered a link, and where does a started one stand? Nothing is written.
//   start    (`identity-link-start`) the caller picks one of the existing person's methods (A). A pending-link record (`IDLINK#<id>`) is written, bound to THIS session (a digest of its id, never the id),
//            the person it must prove, the method, the browser's PKCE challenge and its return address (one of the web app's registered ones). Its id is also the OAuth state. Ten minutes, single use,
//            at most five starts per session. The answer is A's authorize address.
//   callback A's provider sends the browser back to /v1/auth/callback/<A> with state = the link id. The record is consumed (once), the code is exchanged, and the proved identity must be the ONE person
//            the record names (an identity that is another person's, unknown, or turned off is refused, and the record stays spent). Only then is a one-time code made and its hash stored; only the
//            browser that completed A's OAuth receives it, in its redirect back to the web app.
//   finish   (`identity-link-finish`) the SAME session, with that browser's code and the web app's PKCE verifier. One attempt (a wrong code or verifier spends it). It checks everything again and writes ONE
//            transaction: the empty identity B's record is adopted onto the person (`mergedInto`, the very merge a connected sign-in uses: B's own record is "retired" as a person, its sessions end),
//            the person's connected-method row, the audit event of the company, and conditions that the person's membership still stands, B still has NO membership, and the session is live.
//   decline  (`identity-link-decline`) "No, keep these separate": ends this session's offer and voids any link it started.
//
// Never: a merge on email alone (A's live proof in this very session is always required); an offer to a person who has a company or a membership of any kind (not even a removed one); an offer from an email
// the provider did not verify, or one the install's own sign-in did not give (the index only holds those: identity-email-index.ts); a link into a company that signs in with its own issuer; an offer when the
// email names no person, or more than one; a second use, another session's use, or a use after ten minutes of one pending link. Logs carry fixed reasons and opaque ids only.
import { randomBytes } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  IDENTITY_LINK_SECONDS, IDENTITY_LINK_STARTS_MAX, IDENTITY_LINK_TEXT, IMPLICIT_COMPANY_ID, IdentityLinkDeclineRequestSchema, IdentityLinkFinishRequestSchema, IdentityLinkStartRequestSchema, IdentityLinkStatusRequestSchema,
  OrgIdSchema, type DeveloperSignInMethod, type IdentityLinkDeclineResponse, type IdentityLinkFinishResponse, type IdentityLinkOffer, type IdentityLinkRefusal, type IdentityLinkStartResponse, type IdentityLinkState,
  type IdentityLinkStatusResponse, type LinkableSignInMethod,
} from "@agentx/contracts";
import { membershipKey } from "../aws/company-check.js";
import { change } from "../events/company-events.js";
import { ownerKeyForSubject } from "../aws/lambda.js";
import { mergeSurvivor } from "../aws/install-company.js";
import type { CompanySignInStore } from "./company-membership.js";
import { peopleWithVerifiedEmail, verifiedEmailHash } from "./identity-email-index.js";
import { adoptWrite, adoptableCompanyLessRecord, claimChanges, conditionFailed, ConnectedRow, page, sameSecret, type AdoptableRecord, type Proved, type SignInLinkOptions } from "./sign-in-links.js";
import { SESSION_BINDING_PATTERN, sameSessionBinding, sessionBindingOf } from "./session-binding.js";
import { endedByAdmin, type DeveloperRecord, type SessionRecord } from "./store.js";
import type { createSignInLinks } from "./sign-in-links.js";

type SignInLinks = ReturnType<typeof createSignInLinks>;
import { pkceChallengeMatches, sha256Hex } from "./tokens.js";
import { signInAlertStep } from "./person-security.js";

type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
interface HttpResult { statusCode: number; headers: Record<string, string>; body: string }
type Item = Record<string, unknown>;

const LINK_ID = /^idl_[A-Za-z0-9_-]{43}$/;
const HEX64 = /^[a-f0-9]{64}$/;
/** The methods a person may connect from an offer (the connected-method row and unlink know these two). */
const CONNECTABLE = ["slack", "github"] as const;
const isConnectable = (method: unknown): method is LinkableSignInMethod => method === "slack" || method === "github";
const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");
const refusal = (error: IdentityLinkRefusal["error"], message: string): IdentityLinkRefusal => ({ ok: false, error, message });
const REFUSED = () => refusal("refused", IDENTITY_LINK_TEXT.refused);
const METHODS = z.enum(["slack", "github", "oidc"]);

export const linkKey = (id: string) => ({ pk: `IDLINK#${id}`, sk: "META" });
export const sessionRowKey = (binding: string) => ({ pk: `IDLINK_SESSION#${binding}`, sk: "META" });

const LinkRow = z.object({
  entityType: z.literal("IDENTITY_LINK"), id: z.string().regex(LINK_ID), developerId: z.string().regex(HEX64), sessionBinding: z.string().regex(SESSION_BINDING_PATTERN),
  companyId: OrgIdSchema, targetPersonId: z.string().regex(HEX64), signedInMethod: z.enum(CONNECTABLE), proofMethod: METHODS, nonce: z.string().min(1), challenge: z.string().min(43),
  returnTo: z.string().url(), clientState: z.string().min(1), expiresAt: z.number().int(),
  consumedAt: z.string().optional(), verifiedAt: z.string().optional(), provedId: z.string().regex(HEX64).optional(), codeHash: z.string().regex(HEX64).optional(), attemptAt: z.string().optional(), finishedAt: z.string().optional(),
}).strict();
type Link = z.infer<typeof LinkRow>;
/** A link whose callback has proved it: the proof's one-time code hash and the proved identity are there. */
type LinkWithProof = Link & { codeHash: string; provedId: string; verifiedAt: string };
const SessionRow = z.object({
  entityType: z.literal("IDENTITY_LINK_SESSION"), developerId: z.string().regex(HEX64), starts: z.number().int().min(0).optional(), activeLinkId: z.string().regex(LINK_ID).optional(),
  declinedAt: z.string().optional(), finishedAt: z.string().optional(), expiresAt: z.number().int().optional(),
}).strict();

/** Who the offer is for and who it would link to; everything finish checks again. */
interface Candidate {
  /** The empty identity (the caller). */
  signedIn: Proved;
  /** The existing person, their company, and the methods they can prove (the offer's `existingMethods`). */
  personId: string; companyId: string; methods: DeveloperSignInMethod[];
}

function backTo(returnTo: string, clientState: string, params: Record<string, string>): HttpResult {
  const url = new URL(returnTo);
  for (const [key, value] of Object.entries({ ...params, state: clientState })) url.searchParams.set(key, value);
  return { statusCode: 302, headers: { location: url.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" }, body: "" };
}

export function createIdentityLinkOffers(options: SignInLinkOptions) {
  const { store } = options;
  const { documentClient, tableName } = store.table();
  const seconds = () => Math.floor(options.now() / 1000);
  const iso = () => new Date(options.now()).toISOString();
  const read = async (key: { pk: string; sk: string }): Promise<Item | undefined> =>
    ((await documentClient.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }))) as { Item?: Item }).Item;
  const parsedRow = async <T>(schema: z.ZodType<T>, key: { pk: string; sk: string }): Promise<T | undefined> => {
    const { pk, sk, ...fields } = await read(key) ?? {};
    if (pk !== key.pk || sk !== key.sk) return undefined;
    const parsed = schema.safeParse(fields);
    return parsed.success ? parsed.data : undefined;
  };
  const linkOf = async (id: string): Promise<Link | undefined> => {
    if (!LINK_ID.test(id)) return undefined;
    const link = await parsedRow(LinkRow, linkKey(id));
    return link?.id === id ? link : undefined;
  };
  const refuse = (event: string, developerId: string, reason: string): IdentityLinkRefusal => {
    options.log({ event, developerId, reason });
    return REFUSED();
  };
  async function guarded<T>(operation: string, work: () => Promise<T>): Promise<T | IdentityLinkRefusal> {
    try { return await work(); } catch (error) {
      options.log({ event: "identity_link.operation_failed", operation, error: errorName(error) });
      return refusal("unavailable", IDENTITY_LINK_TEXT.unavailable);
    }
  }

  /** The caller's live session, read from this table: theirs, not revoked, not ended, their record on, its method still on (as sign-in-links.ts reads it). */
  async function liveSession(developerId: string, sessionId: string): Promise<{ session: SessionRecord; developer: DeveloperRecord & { developerId: string } } | IdentityLinkRefusal> {
    const signedOut = refusal("signed_out", IDENTITY_LINK_TEXT.signedOut);
    const session = await store.getSession(sessionId);
    if (session === undefined || session.developerId !== developerId || session.revokedAt !== undefined || !(session.endsAt > seconds())) return signedOut;
    const developer = await store.getDeveloper(developerId);
    if (developer === undefined || developer.revoked !== false || endedByAdmin(session.startedAt, developer.sessionsEndedAt) || !options.methodLive(session)) return signedOut;
    return { session, developer: { ...developer, developerId } };
  }
  /** The web app's own sign-in client the session was issued to, and whether `returnTo` is exactly one of its registered addresses (undefined: any is fine, for a read). */
  async function webClientAllows(session: SessionRecord, returnTo: string | undefined): Promise<boolean> {
    if (session.clientId === undefined) return false;
    const client = await options.registeredClient(session.clientId);
    if (client === undefined || client.webApp !== true || client.fullAccess !== true || client.installLevel !== true) return false;
    return returnTo === undefined || client.redirectUris.includes(returnTo);
  }
  /** A live person's membership of `companyId` (a read that fails throws: the caller answers `unavailable`, never "no offer"). */
  async function liveMemberOf(company: CompanySignInStore, personId: string): Promise<{ companyId: string } | undefined> {
    const member = await company.membership(personId);
    return member === undefined || member.revokedAt !== undefined || member.companyId === IMPLICIT_COMPANY_ID ? undefined : { companyId: member.companyId };
  }
  async function personsMethods(person: DeveloperRecord & { developerId: string }): Promise<DeveloperSignInMethod[]> {
    const answer = await documentClient.send(new QueryCommand({ TableName: tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `SIGNIN_LINKS#${person.developerId}` }, ConsistentRead: true, Limit: 11 })) as { Items?: unknown[] };
    const items = answer.Items ?? [];
    if (items.length > 10) throw new Error("too many connected sign-ins");
    const connected = items.map((item) => {
      const { pk, sk, ...fields } = (item ?? {}) as Item;
      const row = ConnectedRow.safeParse(fields);
      if (!row.success || pk !== `SIGNIN_LINKS#${person.developerId}` || row.data.personId !== person.developerId || sk !== `METHOD#${row.data.method}`) throw new Error("unreadable connected sign-in");
      return row.data.method;
    });
    return [...new Set<DeveloperSignInMethod>([person.provider, ...connected])];
  }

  type Live = { session: SessionRecord; developer: DeveloperRecord & { developerId: string } };
  type None = { none: string };
  const none = (reason: string): None => ({ none: reason });

  /** Stage 1: a COMPANY-LESS session: no company named, the install's web app, a record the company-less sign-in wrote, pointing at nobody, with no membership row of any kind (a removed member keeps theirs). */
  async function companyLessStage({ session, developer }: Live): Promise<None | undefined> {
    if (session.companyId !== undefined || developer.mergedInto !== undefined || developer.companyless !== true || !isConnectable(developer.provider)) return none("not_company_less");
    if (!await webClientAllows(session, undefined)) return none("not_web_app");
    if (await read(membershipKey(developer.developerId)) !== undefined) return none("has_membership");
    return undefined;
  }

  /** Stage 2: the hint. The email this install's own sign-in gave and the provider verified; the record names its hash only when the index took it (identity-email-index.ts). Exactly one OTHER person has it. */
  async function matchStage(developer: Live["developer"]): Promise<None | { personId: string }> {
    const hash = verifiedEmailHash(developer.email);
    if (hash === undefined || (developer as { verifiedEmailHash?: unknown }).verifiedEmailHash !== hash) return none("no_verified_email");
    const matches = (await peopleWithVerifiedEmail(read, hash)).filter((person) => person.personId !== developer.developerId);
    if (matches.length !== 1) return none(matches.length === 0 ? "no_match" : "ambiguous");
    return { personId: matches[0]!.personId };
  }

  /** Stage 3: the same method and workspace rules a connected sign-in follows (sign-in-links.ts methodAllowed, slackAllowed). */
  async function methodStage(developer: Live["developer"], person: DeveloperRecord & { developerId: string }, companyId: string): Promise<None | undefined> {
    if (!options.methodEnabled(developer.provider)) return none("method_refused");
    if (developer.provider !== "slack") return undefined;
    if (developer.slackUserId === undefined) return developer.slackTeamId === undefined || await options.slackTeamCompany(developer.slackTeamId) !== companyId ? none("workspace_refused") : undefined;
    const bound = await options.installSlackCompany();
    if (!(bound === undefined || bound === IMPLICIT_COMPANY_ID || bound === companyId)) return none("workspace_refused");
    return (person.slackUserId !== undefined && person.slackUserId !== developer.slackUserId) || person.linkedSlackUserId !== undefined ? none("other_slack") : undefined;
  }

  /**
   * Whether this live session is offered a link, and to whom. Every refusal is "no offer" for a fixed reason (logged, never answered). Reads only. Used by status, start and finish alike, so a
   * link is only ever started or finished for a person the offer itself would name now.
   */
  async function candidateOf(live: Live): Promise<Candidate | None> {
    const company = options.company();
    if (company === undefined) return none("not_set_up");
    const { developer } = live;
    const notCompanyLess = await companyLessStage(live);
    if (notCompanyLess !== undefined) return notCompanyLess;
    const matched = await matchStage(developer);
    if ("none" in matched) return matched;
    const personId = matched.personId;
    const personRecord = await store.getDeveloper(personId);
    if (personRecord === undefined || personRecord.revoked !== false || personRecord.mergedInto !== undefined) return none("person_unavailable");
    const person = { ...personRecord, developerId: personId };
    const member = await liveMemberOf(company, personId);
    if (member === undefined) return none("person_has_no_company");
    // A company with its own sign-in is never linked into from the install's methods, and its people cannot prove an install method.
    if (await company.hasOwnIssuer(member.companyId)) return none("company_own_signin");
    const methods = await personsMethods(person);
    if (methods.includes(developer.provider)) return none("person_has_method");
    const refused = await methodStage(developer, person, member.companyId);
    if (refused !== undefined) return refused;
    const provable = methods.filter((method) => options.methodEnabled(method));
    if (provable.length === 0) return none("no_method_to_prove");
    const signedIn: Proved = {
      // Stage 1 already refused any provider that is not connectable.
      method: developer.provider as LinkableSignInMethod, issuer: developer.issuer, subject: developer.subject, displayName: developer.displayName.slice(0, 200),
      ...(developer.slackUserId === undefined ? {} : { slackUserId: developer.slackUserId }), ...(developer.slackTeamId === undefined ? {} : { slackTeamId: developer.slackTeamId }),
    };
    return { signedIn, personId, companyId: member.companyId, methods: provable };
  }

  /** The link is this very session's and identity's, proved by its callback, unexpired, never tried, and still this session's ACTIVE one (a decline or a newer start voids it). */
  async function usableLink(live: Live, binding: string, linkId: string): Promise<LinkWithProof | IdentityLinkRefusal> {
    const developerId = live.developer.developerId;
    const link = await linkOf(linkId);
    if (link === undefined || link.developerId !== developerId || !sameSessionBinding(link.sessionBinding, binding) || link.verifiedAt === undefined || link.codeHash === undefined || link.provedId === undefined
      || link.attemptAt !== undefined || link.finishedAt !== undefined || link.expiresAt <= seconds()) return refuse("identity_link.refused", developerId, "link_not_usable");
    const sessionRow = await parsedRow(SessionRow, sessionRowKey(binding));
    if (sessionRow === undefined || sessionRow.activeLinkId !== linkId || sessionRow.declinedAt !== undefined || sessionRow.finishedAt !== undefined) return refuse("identity_link.refused", developerId, "link_not_active");
    return link as LinkWithProof;
  }

  /** Marks the link tried (a second finish finds it spent). Returns the time it was marked. */
  async function spendAttempt(link: Link, binding: string): Promise<string | IdentityLinkRefusal> {
    const attemptAt = iso();
    try {
      await documentClient.send(new UpdateCommand({ TableName: tableName, Key: linkKey(link.id), UpdateExpression: "SET attemptAt = :at",
        ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(attemptAt) AND attribute_exists(verifiedAt) AND sessionBinding = :sid AND developerId = :dev AND expiresAt > :now",
        ExpressionAttributeValues: { ":at": attemptAt, ":sid": binding, ":dev": link.developerId, ":now": seconds() } }));
    } catch (error) {
      if (conditionFailed(error)) return refuse("identity_link.refused", link.developerId, "link_not_usable");
      throw error;
    }
    return attemptAt;
  }

  /** The offer, evaluated again after the proof: the same person, the same company, the proof's method still on, and the empty identity's own adoptable record. */
  async function planAdoption(live: Live, link: Link): Promise<{ candidate: Candidate; adopted: AdoptableRecord } | IdentityLinkRefusal> {
    const developerId = live.developer.developerId;
    const candidate = await candidateOf(live);
    if ("none" in candidate) return refuse("identity_link.refused", developerId, candidate.none);
    if (candidate.personId !== link.targetPersonId || candidate.companyId !== link.companyId || candidate.signedIn.method !== link.signedInMethod || !candidate.methods.includes(link.proofMethod)) return refuse("identity_link.refused", developerId, "offer_changed");
    const row = await read({ pk: `DEVELOPER#${developerId}`, sk: "META" });
    if (row === undefined) return refuse("identity_link.refused", developerId, "no_record");
    const adoptable = await adoptableCompanyLessRecord({ read, linkedId: developerId, record: row, method: link.signedInMethod, retiring: true });
    if (!adoptable.ok) return refuse("identity_link.refused", developerId, adoptable.reason);
    if (ownerKeyForSubject(candidate.signedIn.issuer, candidate.signedIn.subject) !== developerId) return refuse("identity_link.refused", developerId, "not_the_identitys_record");
    return { candidate, adopted: adoptable.record };
  }

  /** The one transaction of a finish: the link and the session's rows, the empty identity adopted onto the person, the connected-method row, the guards, and the audit event. */
  function adoptionWrites(input: { company: CompanySignInStore; link: LinkWithProof; binding: string; sessionId: string; attemptAt: string; at: string; candidate: Candidate; adopted: AdoptableRecord; alertStep: Write }): Write[] {
    const { company, link, binding, sessionId, attemptAt, at, candidate, adopted, alertStep } = input;
    const identity = candidate.signedIn;
    const developerId = link.developerId;
    const slackUserId = identity.method === "slack" ? identity.slackUserId : undefined;
    return [
      { Update: { TableName: tableName, Key: linkKey(link.id), UpdateExpression: "SET finishedAt = :at", ConditionExpression: "attribute_not_exists(finishedAt) AND attemptAt = :attempt", ExpressionAttributeValues: { ":at": at, ":attempt": attemptAt } } },
      { Update: { TableName: tableName, Key: sessionRowKey(binding), UpdateExpression: "SET finishedAt = :at REMOVE activeLinkId",
        ConditionExpression: "activeLinkId = :id AND attribute_not_exists(declinedAt) AND attribute_not_exists(finishedAt)", ExpressionAttributeValues: { ":at": at, ":id": link.id } } },
      // The empty identity's own record, adopted onto the person it proved (the existing merge); its own sessions end with it.
      adoptWrite(tableName, developerId, candidate.personId, adopted, identity, at),
      personGuard(candidate.personId, identity.method, slackUserId),
      { Put: { TableName: tableName, ConditionExpression: "attribute_not_exists(pk)", Item: {
        pk: `SIGNIN_LINKS#${candidate.personId}`, sk: `METHOD#${identity.method}`, entityType: "SIGNIN_LINK_ROW", personId: candidate.personId, method: identity.method, linkedId: developerId, linkedAt: at, linkedBy: candidate.personId } } },
      // The person still has the company, and the empty identity still has no membership of any kind.
      { ConditionCheck: { TableName: tableName, Key: membershipKey(candidate.personId), ConditionExpression: "companyId = :company AND attribute_not_exists(revokedAt)", ExpressionAttributeValues: { ":company": candidate.companyId } } },
      { ConditionCheck: { TableName: tableName, Key: membershipKey(developerId), ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: tableName, Key: { pk: `SESSION#${sessionId}`, sk: "META" }, ConditionExpression: "developerId = :dev AND attribute_not_exists(revokedAt) AND endsAt > :now", ExpressionAttributeValues: { ":dev": developerId, ":now": seconds() } } },
      // The audit event, in this same transaction: the existing "sign-in linked" event of the person's company, adopted, with how it was offered and which method proved it. No email in it.
      company.eventStep({ action: "company.signin_linked", company: candidate.companyId, at, actor: candidate.personId, people: [candidate.personId],
        changes: [...change("method", identity.method), ...claimChanges({ kind: "adopt", adopt: adopted }, developerId), ...change("offered_by", "verified_email"), ...change("proved_with", link.proofMethod), ...change("proved_id", link.provedId)] }),
      // AUTH-SESSIONS: the person's "a sign-in method was added" alert, in this same transaction (person-security.ts): the link and its alert commit together or not at all.
      alertStep,
    ];
  }

  /** The person's own record must still be the person (not turned off, not merged) and must not already have this method; a Slack identity also lands on the person's Slack link. */
  function personGuard(personId: string, method: DeveloperSignInMethod, slackUserId: string | undefined): Write {
    const key = { pk: `DEVELOPER#${personId}`, sk: "META" };
    if (slackUserId === undefined) {
      return { ConditionCheck: { TableName: tableName, Key: key, ConditionExpression: "attribute_exists(pk) AND revoked = :false AND attribute_not_exists(mergedInto) AND provider <> :method", ExpressionAttributeValues: { ":false": false, ":method": method } } };
    }
    return { Update: { TableName: tableName, Key: key, UpdateExpression: "SET linkedSlackUserId = :su, slackUserId = :su",
      ConditionExpression: "attribute_exists(pk) AND revoked = :false AND attribute_not_exists(mergedInto) AND provider <> :method AND attribute_not_exists(linkedSlackUserId) AND (attribute_not_exists(slackUserId) OR slackUserId = :su)",
      ExpressionAttributeValues: { ":false": false, ":method": method, ":su": slackUserId } } };
  }

  const offerOf = (candidate: Candidate): IdentityLinkOffer => ({ signedInWith: candidate.signedIn.method, existingMethods: candidate.methods });

  const operations = {
    async status(event: unknown): Promise<IdentityLinkStatusResponse> {
      const parsed = IdentityLinkStatusRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", IDENTITY_LINK_TEXT.invalid);
      if (options.company() === undefined) return refusal("not_set_up", IDENTITY_LINK_TEXT.notSetUp);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const row = await parsedRow(SessionRow, sessionRowKey(sessionBindingOf(sessionId)));
      if (row?.declinedAt !== undefined) return { ok: true, state: "declined" };
      const candidate = await candidateOf(live);
      if ("none" in candidate) return { ok: true, state: "none" };
      let state: IdentityLinkState = "offered";
      let linkId: string | undefined;
      const active = row?.activeLinkId === undefined ? undefined : await linkOf(row.activeLinkId);
      if (active !== undefined && active.expiresAt > seconds() && active.finishedAt === undefined && active.attemptAt === undefined && sameSessionBinding(active.sessionBinding, sessionBindingOf(sessionId))) {
        state = active.verifiedAt === undefined ? "started" : "proved";
        linkId = active.id;
      }
      return { ok: true, state, offer: offerOf(candidate), ...(linkId === undefined ? {} : { linkId }) };
    },

    async start(event: unknown): Promise<IdentityLinkStartResponse> {
      const parsed = IdentityLinkStartRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", IDENTITY_LINK_TEXT.invalid);
      if (options.company() === undefined) return refusal("not_set_up", IDENTITY_LINK_TEXT.notSetUp);
      const { developerId, sessionId, method, challenge, returnTo, state } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      if (!await webClientAllows(live.session, returnTo)) return refuse("identity_link.refused", developerId, "return_not_registered");
      const binding = sessionBindingOf(sessionId);
      const sessionRow = await parsedRow(SessionRow, sessionRowKey(binding));
      if (sessionRow?.declinedAt !== undefined || sessionRow?.finishedAt !== undefined || (sessionRow?.starts ?? 0) >= IDENTITY_LINK_STARTS_MAX) return refuse("identity_link.refused", developerId, "session_closed");
      const candidate = await candidateOf(live);
      if ("none" in candidate) return refuse("identity_link.refused", developerId, candidate.none);
      if (!candidate.methods.includes(method)) return refuse("identity_link.refused", developerId, "method_not_offered");
      const id = `idl_${randomBytes(32).toString("base64url")}`;
      const nonce = randomBytes(32).toString("base64url");
      const authorizeUrl = await options.provider(method).authorizeUrl({ state: id, nonce, redirectUri: options.endpoint(`/callback/${method}`) });
      const expiresAt = seconds() + IDENTITY_LINK_SECONDS;
      try {
        await documentClient.send(new TransactWriteCommand({ TransactItems: [
          { Put: { TableName: tableName, ConditionExpression: "attribute_not_exists(pk)", Item: {
            ...linkKey(id), entityType: "IDENTITY_LINK", id, developerId, sessionBinding: binding, companyId: candidate.companyId, targetPersonId: candidate.personId,
            signedInMethod: candidate.signedIn.method, proofMethod: method, nonce, challenge, returnTo, clientState: state, expiresAt } } },
          // A concurrent workspace creation cannot leave a new link offer waiting on an already seated identity.
          { ConditionCheck: { TableName: tableName, Key: membershipKey(developerId), ConditionExpression: "attribute_not_exists(pk)" } },
          // The session's own row: one active link (a new start voids the last), a count of starts, and the end marks a decline or a finish leaves. TTL: a day after the last link.
          { Update: { TableName: tableName, Key: sessionRowKey(binding),
            UpdateExpression: "SET entityType = :type, developerId = :dev, activeLinkId = :id, starts = if_not_exists(starts, :zero) + :one, expiresAt = :ttl",
            ConditionExpression: "attribute_not_exists(declinedAt) AND attribute_not_exists(finishedAt) AND (attribute_not_exists(starts) OR starts < :max)",
            ExpressionAttributeValues: { ":type": "IDENTITY_LINK_SESSION", ":dev": developerId, ":id": id, ":zero": 0, ":one": 1, ":max": IDENTITY_LINK_STARTS_MAX, ":ttl": expiresAt + 86_400 } } },
        ] }));
      } catch (error) {
        if (conditionFailed(error)) return refuse("identity_link.refused", developerId, "session_closed");
        throw error;
      }
      options.log({ event: "identity_link.started", developerId, method });
      return { ok: true, authorizeUrl, linkId: id, expiresInSeconds: IDENTITY_LINK_SECONDS };
    },

    async decline(event: unknown): Promise<IdentityLinkDeclineResponse> {
      const parsed = IdentityLinkDeclineRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", IDENTITY_LINK_TEXT.invalid);
      if (options.company() === undefined) return refusal("not_set_up", IDENTITY_LINK_TEXT.notSetUp);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      try {
        await documentClient.send(new UpdateCommand({ TableName: tableName, Key: sessionRowKey(sessionBindingOf(sessionId)),
          UpdateExpression: "SET entityType = :type, developerId = :dev, declinedAt = :at, expiresAt = :ttl REMOVE activeLinkId",
          ConditionExpression: "attribute_not_exists(finishedAt)",
          ExpressionAttributeValues: { ":type": "IDENTITY_LINK_SESSION", ":dev": developerId, ":at": iso(), ":ttl": seconds() + IDENTITY_LINK_SECONDS + 86_400 } }));
      } catch (error) {
        if (conditionFailed(error)) return refuse("identity_link.refused", developerId, "already_finished");
        throw error;
      }
      options.log({ event: "identity_link.declined", developerId });
      return { ok: true };
    },

    async finish(event: unknown): Promise<IdentityLinkFinishResponse> {
      const parsed = IdentityLinkFinishRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", IDENTITY_LINK_TEXT.invalid);
      const company = options.company();
      if (company === undefined) return refusal("not_set_up", IDENTITY_LINK_TEXT.notSetUp);
      const { developerId, sessionId, linkId, linkCode, verifier } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const binding = sessionBindingOf(sessionId);
      const usable = await usableLink(live, binding, linkId);
      if ("ok" in usable) return usable;
      const link = usable;
      // One attempt per link: a wrong code or verifier spends it.
      const attempt = await spendAttempt(link, binding);
      if (typeof attempt !== "string") return attempt;
      if (!sameSecret(linkCode, link.codeHash) || !pkceChallengeMatches(verifier, link.challenge)) return refuse("identity_link.refused", developerId, "wrong_proof");
      const planned = await planAdoption(live, link);
      if ("ok" in planned) return planned;
      const at = iso();
      const alerted = signInAlertStep({ tableName, personId: planned.candidate.personId, kind: "added", method: planned.candidate.signedIn.method, by: "self", at, nowSeconds: seconds() });
      const writes = adoptionWrites({ company, link, binding, sessionId, attemptAt: attempt, at, ...planned, alertStep: alerted.step });
      try { await documentClient.send(new TransactWriteCommand({ TransactItems: writes })); }
      catch (error) {
        if (conditionFailed(error)) return refuse("identity_link.refused", developerId, "changed_meanwhile");
        throw error;
      }
      options.log({ event: "identity_link.linked", developerId, method: planned.candidate.signedIn.method, proofMethod: link.proofMethod });
      return { ok: true, method: planned.candidate.signedIn.method, signInAgain: true, alert: alerted.alert };
    },
  };

  /** Whether a callback's state names an identity link (rather than a sign-in request or a connect link). */
  const isLinkState = (state: string | null) => state !== null && state.startsWith("idl_");

  /**
   * A's provider answer for the link: the proved identity must BE the existing person (its own record, followed through its merges to the person the link names). Anyone else (another person's account,
   * an unknown one, one turned off) is refused the same way and the spent record cannot be used again. The proved identity's id, or the fixed `link_error` to hand back.
   */
  async function proveTarget(method: DeveloperSignInMethod, link: Link, code: string): Promise<string | { error: "refused" | "failed" }> {
    try {
      const result = await options.provider(method).complete({ code, nonce: link.nonce, redirectUri: options.endpoint(`/callback/${method}`) });
      if (!result.ok) {
        options.log({ event: "identity_link.refused", developerId: link.developerId, reason: "provider_refused" });
        return { error: "refused" };
      }
      const provedId = ownerKeyForSubject(result.identity.issuer, result.identity.subject);
      if (await survivorOf(provedId) !== link.targetPersonId) {
        options.log({ event: "identity_link.refused", developerId: link.developerId, reason: "proof_not_the_person" });
        return { error: "refused" };
      }
      return provedId;
    } catch (error) {
      options.log({ event: "identity_link.operation_failed", operation: "callback", error: errorName(error) });
      return { error: "failed" };
    }
  }
  async function survivorOf(identityId: string): Promise<string | undefined> {
    try { return (await mergeSurvivor(async (personId) => (await read({ pk: `DEVELOPER#${personId}`, sk: "META" })), identityId)).survivorId; } catch (error) {
      if (error instanceof Error && error.name === "InstallCompanyRefused") return undefined;
      throw error;
    }
  }

  /**
   * A's callback for an identity link (`state` is the link id; undefined when no link row has it, so an ordinary sign-in whose state starts like one is answered by the sign-in path). The record is
   * consumed first (once). Every later failure goes back to the web app with a fixed `link_error`, never the provider's words. A proof that is not the ONE person the record names burns the record
   * and gets the same fixed `refused`. Only the browser that completed A's OAuth receives the one-time code.
   */
  async function callback(method: DeveloperSignInMethod, query: URLSearchParams): Promise<HttpResult | undefined> {
    const expired = () => page("This connect link has expired", "Start connecting the sign-in again.");
    const id = query.get("state") ?? "";
    if (!LINK_ID.test(id) || await read(linkKey(id)) === undefined) return undefined;
    const link = await linkOf(id);
    if (link === undefined || link.proofMethod !== method || link.expiresAt <= seconds() || link.consumedAt !== undefined) return expired();
    const consumedAt = iso();
    try {
      await documentClient.send(new UpdateCommand({ TableName: tableName, Key: linkKey(id), UpdateExpression: "SET consumedAt = :at",
        ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(consumedAt) AND expiresAt > :now AND proofMethod = :method",
        ExpressionAttributeValues: { ":at": consumedAt, ":now": seconds(), ":method": method } }));
    } catch (error) {
      if (conditionFailed(error)) return expired();
      throw error;
    }
    const code = query.get("code");
    if (code === null) return backTo(link.returnTo, link.clientState, { link_error: "cancelled" });
    const proof = await proveTarget(method, link, code);
    if (typeof proof !== "string") return backTo(link.returnTo, link.clientState, { link_error: proof.error });
    const provedId = proof;
    const linkCode = `idc_${randomBytes(32).toString("base64url")}`;
    try {
      await documentClient.send(new UpdateCommand({ TableName: tableName, Key: linkKey(id), UpdateExpression: "SET verifiedAt = :at, provedId = :proved, codeHash = :hash",
        ConditionExpression: "consumedAt = :consumed AND attribute_not_exists(verifiedAt)", ExpressionAttributeValues: { ":at": iso(), ":proved": provedId, ":hash": sha256Hex(linkCode), ":consumed": consumedAt } }));
    } catch (error) {
      if (conditionFailed(error)) return expired();
      throw error;
    }
    return backTo(link.returnTo, link.clientState, { link_id: id, link_code: linkCode });
  }

  return {
    isLinkState,
    callback,
    status: (event: unknown) => guarded("status", () => operations.status(event)),
    start: (event: unknown) => guarded("start", () => operations.start(event)),
    finish: (event: unknown) => guarded("finish", () => operations.finish(event)),
    decline: (event: unknown) => guarded("decline", () => operations.decline(event)),
  };
}

export type IdentityLinkOffers = ReturnType<typeof createIdentityLinkOffers>;

/**
 * The two link families behind ONE door each, so the sign-in server asks one question: is this state a link's (`lnk_` the connected sign-ins', `idl_` the identity link's), and which function answers this
 * event kind. `handle` is undefined for a kind that is neither's.
 */
export function linkFamily(signIn: SignInLinks, identity: IdentityLinkOffers) {
  const handlers: Record<string, (event: unknown) => Promise<unknown>> = {
    "sign-in-link-start": signIn.start, "sign-in-link-finish": signIn.finish, "sign-in-links-list": signIn.list, "sign-in-unlink": signIn.unlink,
    "identity-link-status": identity.status, "identity-link-start": identity.start, "identity-link-finish": identity.finish, "identity-link-decline": identity.decline,
  };
  return {
    isLinkState: (state: string | null) => signIn.isLinkState(state) || identity.isLinkState(state),
    callback: (method: DeveloperSignInMethod, query: URLSearchParams): Promise<HttpResult | undefined> => (identity.isLinkState(query.get("state")) ? identity : signIn).callback(method, query),
    handle: (event: { kind: string }): Promise<unknown> | undefined => (Object.hasOwn(handlers, event.kind) ? handlers[event.kind]!(event) : undefined),
  };
}
