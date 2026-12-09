// AUTH-SESSIONS (design doc C8, C11, D #24 and #25), inside DeveloperIdentity (the only writer of the sign-in table).
//
//   sessions   a person lists their own live sessions (the review-page cookie sign-in, the web app's, the CLI's: device hint, method, created and last-renewed times, never a token or a session id), ends one, ends
//              all but the one they are using, or signs out everywhere. Every session is a row (`SESSION#<id>`) the broker reads on EVERY request and the refresh reads at each renewal, so a revoked or ended session is refused
//              on its next request and cannot refresh. The list reads the person's session index (`PERSON_SECURITY#<person>` / `SESSION#<handle>`, written with each session by `DeveloperSignInStore`, `indexSessions`).
//              A session older than the index is not listed but is ended by "end all" and "end all but this one", which work on the person's `sessionsEndedAt` (every session that started before it ends) and spare only
//              the session kept by `keptAt` (store.ts `sessionEndBasis`).
//   alerts     a connected sign-in method that is added or removed writes an alert row (`PERSON_SECURITY#<person>` / `ALERT#<id>`) in the SAME transaction as the change (`signInAlertStep`, called by sign-in-links.ts and by any
//              later link path), single use, expiring after SIGN_IN_ALERT_SECONDS. The person sees it in the web app, and the broker sends it on Slack. "This wasn't me" removes the method (when it was added) and ends every
//              session; it is spent once, and only by a live session of the person the alert names.
//
// Refusals are fixed answers that never say which check failed: a session or alert that is not this person's, is spent or has expired reads as `not_found`.
import { randomBytes } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import {
  PERSON_SECURITY_TEXT, PersonSessionRevokeRequestSchema, PersonSessionsEndAllRequestSchema, PersonSessionsListRequestSchema, PersonSessionsRevokeOthersRequestSchema, SIGN_IN_ALERT_SECONDS,
  SignInAlertIdSchema, SignInAlertResolveRequestSchema, SignInAlertsListRequestSchema,
  type LinkableSignInMethod, type PersonSecurityRefusal, type PersonSessionView, type PersonSessionRevokeResponse, type PersonSessionsEndAllResponse, type PersonSessionsListResponse,
  type PersonSessionsRevokeOthersResponse, type SignInAlertKind, type SignInAlertRef, type SignInAlertResolveResponse, type SignInAlertsListResponse, type SignInAlertView, type SignInUnlinkResponse,
} from "@agentx/contracts";
import { csrfOf, personSecurityKey, sessionRefOf } from "./session-ref.js";
import { endedByAdmin, sessionEndBasis, type DeveloperRecord, type DeveloperSignInStore, type SessionRecord } from "./store.js";

type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

/** The most index rows one list reads, newest first by start time; a person with more in one session lifetime still ends them all with "end all". */
const INDEX_ROWS_MAX = 500;
/** The most sessions one list shows. */
const LIST_MAX = 100;
const READ_AT_ONCE = 10;
/** Alert rows read per page, and the most pages one list reads (500 rows). Spent and expired rows sit among the open ones until they are cleaned up, so one page is not enough. */
const ALERT_PAGE_ROWS = 50;
const ALERT_PAGES_MAX = 10;
/** The most open alerts one list shows, newest first. */
const ALERTS_SHOWN_MAX = 50;
const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");
const conditionFailed = (error: unknown) => error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException");
const refusal = (error: PersonSecurityRefusal["error"], message: string): PersonSecurityRefusal => ({ ok: false, error, message });
const NOT_FOUND = () => refusal("not_found", PERSON_SECURITY_TEXT.notFound);
const SIGNED_OUT = () => refusal("signed_out", PERSON_SECURITY_TEXT.signedOut);

/**
 * The alert a connected sign-in change writes, as ONE more item of that change's own transaction (so a change and its alert commit together or not at all), and the alert's reference for the caller to announce.
 * Any later path that adds or removes a sign-in method calls this with its own transaction and puts `step` in it; then the broker tells the person (`announceSignInChange`, aws/sign-in-alerts-announce.ts).
 * `personId` is the person whose methods changed (an admin's removal alerts the person, not the admin).
 */
export function signInAlertStep(input: { tableName: string; personId: string; kind: SignInAlertKind; method: LinkableSignInMethod; by: "self" | "admin"; at: string; nowSeconds: number }): { step: Write; alert: SignInAlertRef } {
  const id = `sal_${randomBytes(32).toString("base64url")}`;
  const step: Write = { Put: { TableName: input.tableName, ConditionExpression: "attribute_not_exists(pk)", Item: {
    pk: personSecurityKey(input.personId), sk: `ALERT#${id}`, entityType: "SIGNIN_ALERT", id, personId: input.personId, kind: input.kind, method: input.method, by: input.by, at: input.at,
    expiresAt: input.nowSeconds + SIGN_IN_ALERT_SECONDS,
  } } };
  return { step, alert: { id, personId: input.personId, kind: input.kind, method: input.method, by: input.by } };
}

export interface PersonSecurityOptions {
  store: DeveloperSignInStore;
  /** As a request checks a session: its method is still on, and was on when it started (sign-in-links.ts `methodLive`). */
  methodLive: (session: SessionRecord) => boolean;
  /** Removes a connected method of the CALLER (no alert of its own: this module resolves the alert it came from). The sign-in link store's `unlink`. */
  unlinkMethod: (input: { developerId: string; sessionId: string; method: LinkableSignInMethod }) => Promise<SignInUnlinkResponse>;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

export function createPersonSecurity(options: PersonSecurityOptions) {
  const { store } = options;
  const { documentClient, tableName } = store.table();
  const seconds = () => Math.floor(options.now() / 1000);
  const iso = () => new Date(options.now()).toISOString();
  const read = async (key: { pk: string; sk: string }): Promise<Record<string, unknown> | undefined> =>
    ((await documentClient.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }))) as { Item?: Record<string, unknown> }).Item;

  /** The caller's live session, read from this table: theirs, not revoked, not ended, their record on, its method still on (the checks a request makes). */
  async function liveSession(developerId: string, sessionId: string): Promise<{ session: SessionRecord; developer: DeveloperRecord } | PersonSecurityRefusal> {
    const session = await store.getSession(sessionId);
    if (session === undefined || session.developerId !== developerId || session.revokedAt !== undefined || !(session.endsAt > seconds())) return SIGNED_OUT();
    const developer = await store.getDeveloper(developerId);
    if (developer === undefined || developer.revoked !== false || endedByAdmin(sessionEndBasis(session), developer.sessionsEndedAt) || !options.methodLive(session)) return SIGNED_OUT();
    return { session, developer };
  }

  /** A person's index rows (handle and start time), newest first. */
  async function indexRows(developerId: string): Promise<Array<{ ref: string; sessionId: string; startedAt: string }>> {
    const rows: Array<{ ref: string; sessionId: string; startedAt: string }> = [];
    let start: Record<string, unknown> | undefined;
    do {
      const answer = await documentClient.send(new QueryCommand({
        TableName: tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": personSecurityKey(developerId), ":prefix": "SESSION#" },
        ConsistentRead: true, ...(start === undefined ? {} : { ExclusiveStartKey: start }),
      })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
      for (const item of answer.Items ?? []) {
        if (typeof item.sessionId !== "string" || typeof item.startedAt !== "string" || typeof item.sk !== "string" || item.pk !== personSecurityKey(developerId)) continue;
        const ref = item.sk.slice("SESSION#".length);
        // A row whose handle is not its session's is not read: the handle is derived, never stored on trust.
        if (sessionRefOf(item.sessionId) === ref) rows.push({ ref, sessionId: item.sessionId, startedAt: item.startedAt });
      }
      start = answer.LastEvaluatedKey;
    } while (start !== undefined && rows.length < INDEX_ROWS_MAX);
    return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, INDEX_ROWS_MAX);
  }

  /** Whether a session still stands, as a request would judge it. */
  const standing = (session: SessionRecord, developer: DeveloperRecord): boolean =>
    session.revokedAt === undefined && session.endsAt > seconds() && !endedByAdmin(sessionEndBasis(session), developer.sessionsEndedAt);

  const kindOf = (session: SessionRecord): PersonSessionView["kind"] => (session.reviewExpiresAt !== undefined ? "browser" : session.clientId === undefined ? "cli" : "web");
  const viewOf = (session: SessionRecord, currentId: string): PersonSessionView => ({
    ref: sessionRefOf(session.sessionId), kind: kindOf(session), method: session.amr, ...(session.device === undefined ? {} : { device: session.device }),
    createdAt: session.startedAt, lastSeenAt: session.lastRefreshAt ?? session.startedAt, expiresAt: new Date(session.endsAt * 1000).toISOString(), current: session.sessionId === currentId,
  });

  /** Revokes one session of `developerId`: false when it is not theirs or does not exist (a condition on the row itself, whatever an index row said). */
  async function revokeOf(developerId: string, sessionId: string, reason: string): Promise<boolean> {
    try {
      await documentClient.send(new UpdateCommand({
        TableName: tableName, Key: { pk: `SESSION#${sessionId}`, sk: "META" }, UpdateExpression: "SET revokedAt = if_not_exists(revokedAt, :at), revokedReason = if_not_exists(revokedReason, :reason)",
        ConditionExpression: "attribute_exists(pk) AND developerId = :dev", ExpressionAttributeValues: { ":at": iso(), ":reason": reason, ":dev": developerId },
      }));
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }

  /** Revokes the person's indexed sessions other than `except` (all of them when undefined), a few at a time. The end in force is `sessionsEndedAt`; this makes each one's refresh answer "ended" and tidies the list. */
  async function revokeIndexed(developerId: string, except: string | undefined, reason: string): Promise<void> {
    const rows = (await indexRows(developerId)).filter((row) => row.sessionId !== except);
    for (let at = 0; at < rows.length; at += READ_AT_ONCE) {
      await Promise.all(rows.slice(at, at + READ_AT_ONCE).map((row) => revokeOf(developerId, row.sessionId, reason).catch((error: unknown) => {
        options.log({ event: "signin.session_revoke_failed", developerId, error: errorName(error) });
      })));
    }
  }

  const operations = {
    async listSessions(event: unknown): Promise<PersonSessionsListResponse> {
      const parsed = PersonSessionsListRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const sessions = new Map<string, PersonSessionView>([[sessionId, viewOf(live.session, sessionId)]]);
      const rows = (await indexRows(developerId)).filter((row) => row.sessionId !== sessionId).slice(0, LIST_MAX);
      for (let at = 0; at < rows.length; at += READ_AT_ONCE) {
        const found = await Promise.all(rows.slice(at, at + READ_AT_ONCE).map((row) => store.getSession(row.sessionId)));
        for (const session of found) {
          // Only the person's own live sessions: a row that names another person, or one that has ended, is left out.
          if (session !== undefined && session.developerId === developerId && standing(session, live.developer)) sessions.set(session.sessionId, viewOf(session, sessionId));
        }
      }
      const ordered = [...sessions.values()].sort((a, b) => Number(b.current) - Number(a.current) || b.createdAt.localeCompare(a.createdAt));
      return { ok: true, sessions: ordered, csrf: csrfOf(sessionId) };
    },

    async revokeSession(event: unknown): Promise<PersonSessionRevokeResponse> {
      const parsed = PersonSessionRevokeRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId, ref } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      // The caller's own session is always theirs to end, listed or not.
      let target: string | undefined = sessionRefOf(sessionId) === ref ? sessionId : undefined;
      if (target === undefined) {
        // Only THIS person's index is read: another person's handle is not a row here.
        const row = await read({ pk: personSecurityKey(developerId), sk: `SESSION#${ref}` });
        if (row !== undefined && row.pk === personSecurityKey(developerId) && row.sk === `SESSION#${ref}` && typeof row.sessionId === "string" && sessionRefOf(row.sessionId) === ref) target = row.sessionId;
      }
      if (target === undefined || !await revokeOf(developerId, target, "signed_out_from_list")) return NOT_FOUND();
      const current = target === sessionId;
      options.log({ event: "signin.session_ended_by_person", developerId, current });
      return { ok: true, current };
    },

    async revokeOthers(event: unknown): Promise<PersonSessionsRevokeOthersResponse> {
      const parsed = PersonSessionsRevokeOthersRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const at = iso();
      // The end the caller's session was judged live against: a later one (an admin's end, an unlink) landing between that read and this write must fail the write, or `keptAt` would bring the ended session back.
      const seen = live.developer.sessionsEndedAt;
      try {
        // One transaction: every session that started before `at` ends, and the caller's own is kept past this end (and no later one). Conditioned on the caller's session still being live.
        await documentClient.send(new TransactWriteCommand({ TransactItems: [
          { Update: { TableName: tableName, Key: { pk: `DEVELOPER#${developerId}`, sk: "META" }, UpdateExpression: "SET sessionsEndedAt = :at",
            ConditionExpression: `attribute_exists(pk) AND revoked = :false AND ${seen === undefined ? "attribute_not_exists(sessionsEndedAt)" : "sessionsEndedAt = :seen AND sessionsEndedAt < :at"}`,
            ExpressionAttributeValues: { ":at": at, ":false": false, ...(seen === undefined ? {} : { ":seen": seen }) } } },
          { Update: { TableName: tableName, Key: { pk: `SESSION#${sessionId}`, sk: "META" }, UpdateExpression: "SET keptAt = :at",
            ConditionExpression: "developerId = :dev AND attribute_not_exists(revokedAt) AND endsAt > :now", ExpressionAttributeValues: { ":at": at, ":dev": developerId, ":now": seconds() } } },
        ] }));
      } catch (error) {
        // A condition failed: an end at this very moment or later, or the caller's session changed. Nothing was ended; the person tries again.
        if (conditionFailed(error)) return refusal("unavailable", PERSON_SECURITY_TEXT.unavailable);
        throw error;
      }
      await revokeIndexed(developerId, sessionId, "signed_out_elsewhere");
      options.log({ event: "signin.other_sessions_ended_by_person", developerId });
      return { ok: true };
    },

    async endAll(event: unknown): Promise<PersonSessionsEndAllResponse> {
      const parsed = PersonSessionsEndAllRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      await endEverySession(developerId);
      options.log({ event: "signin.all_sessions_ended_by_person", developerId });
      return { ok: true };
    },

    async listAlerts(event: unknown): Promise<SignInAlertsListResponse> {
      const parsed = SignInAlertsListRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const alerts: SignInAlertView[] = [];
      // Page through the alert rows (the ids are random, so the newest are not first) until they run out or the cap is hit; keep the open ones, then show the newest.
      let start: Record<string, unknown> | undefined;
      for (let page = 0; page < ALERT_PAGES_MAX; page += 1) {
        const answer = await documentClient.send(new QueryCommand({
          TableName: tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": personSecurityKey(developerId), ":prefix": "ALERT#" },
          ConsistentRead: true, Limit: ALERT_PAGE_ROWS, ...(start === undefined ? {} : { ExclusiveStartKey: start }),
        })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
        for (const item of answer.Items ?? []) {
          const alert = openAlertOf(item, developerId);
          if (alert !== undefined) alerts.push({ id: alert.id, kind: alert.kind, method: alert.method, by: alert.by, at: alert.at, expiresAt: new Date(alert.expiresAt * 1000).toISOString() });
        }
        start = answer.LastEvaluatedKey;
        if (start === undefined) break;
      }
      // Rows past the cap are not read (an open alert among them is missed until spent rows expire): logged, so a person this happens to can be found.
      if (start !== undefined) options.log({ event: "signin.alert_list_capped", developerId, rows: ALERT_PAGE_ROWS * ALERT_PAGES_MAX });
      alerts.sort((a, b) => b.at.localeCompare(a.at));
      return { ok: true, alerts: alerts.slice(0, ALERTS_SHOWN_MAX), csrf: csrfOf(sessionId) };
    },

    async resolveAlert(event: unknown): Promise<SignInAlertResolveResponse> {
      const parsed = SignInAlertResolveRequestSchema.safeParse(event);
      if (!parsed.success) return refusal("invalid_request", PERSON_SECURITY_TEXT.invalid);
      const { developerId, sessionId, alertId, action } = parsed.data;
      const live = await liveSession(developerId, sessionId);
      if ("ok" in live) return live;
      const key = { pk: personSecurityKey(developerId), sk: `ALERT#${alertId}` };
      // The alert is read under THIS person's key: another person's alert is no row here, and one that names a different person (a row written under the wrong key) is refused too.
      const alert = openAlertOf(await read(key), developerId);
      if (alert === undefined || alert.id !== alertId) return NOT_FOUND();
      if (dismissFromNewMethod(action, alert, live.session)) return refusal("forbidden", PERSON_SECURITY_TEXT.otherSignIn);
      // Single use: spent first, conditioned on being unspent, unexpired and this person's. A second use (or a concurrent one) finds it spent.
      try {
        await documentClient.send(new UpdateCommand({ TableName: tableName, Key: key, UpdateExpression: "SET usedAt = :at, resolution = :action",
          ConditionExpression: "attribute_exists(pk) AND personId = :dev AND attribute_not_exists(usedAt) AND expiresAt > :now", ExpressionAttributeValues: { ":at": iso(), ":action": action, ":dev": developerId, ":now": seconds() } }));
      } catch (error) {
        if (conditionFailed(error)) return NOT_FOUND();
        throw error;
      }
      if (action === "dismiss") return { ok: true, signedOut: false };
      const undone = alert.kind === "added" ? await undoAdded({ developerId, sessionId, method: alert.method }, key) : { removed: undefined };
      if ("ok" in undone) return undone;
      const { removed } = undone;
      await endEverySession(developerId);
      options.log({ event: "signin.alert_not_me", developerId, kind: alert.kind, method: alert.method, removed: removed !== undefined });
      return { ok: true, ...(removed === undefined ? {} : { removed }), signedOut: true };
    },
  };

  /**
   * "That was me" on an added method is never taken from a session signed in WITH that method: whoever added it (with a stolen session) could sign in with it and hide the alert before the
   * person sees it. "This wasn't me" stays open to every session of the person: it only removes the method and signs everyone out.
   */
  function dismissFromNewMethod(action: "not_me" | "dismiss", alert: { kind: SignInAlertKind; method: LinkableSignInMethod }, session: SessionRecord): boolean {
    return action === "dismiss" && alert.kind === "added" && session.amr === alert.method;
  }

  /** Ends every session of the person: the end in force for the sessions of every age, and a revoke for each listed one. */
  async function endEverySession(developerId: string): Promise<void> {
    await store.endSessions(developerId, iso());
    await revokeIndexed(developerId, undefined, "signed_out_everywhere");
  }

  /**
   * Removes the method an alert says was added. Already removed: nothing to put back (`removed` is undefined) and the sessions still end. Any other answer means the method is still connected,
   * so the alert is open again and the person tries again (never "signed out" with the method left in place).
   */
  async function undoAdded(input: { developerId: string; sessionId: string; method: LinkableSignInMethod }, key: { pk: string; sk: string }): Promise<{ removed: LinkableSignInMethod | undefined } | PersonSecurityRefusal> {
    const undone = await options.unlinkMethod(input);
    if (undone.ok) return { removed: input.method };
    if (undone.error === "not_found") return { removed: undefined };
    await unspend(key);
    return undone.error === "signed_out" ? SIGNED_OUT() : refusal("unavailable", PERSON_SECURITY_TEXT.unavailable);
  }

  /** A claimed alert whose work could not be done is open again (best effort: the alert also expires). */
  async function unspend(key: { pk: string; sk: string }): Promise<void> {
    await documentClient.send(new UpdateCommand({ TableName: tableName, Key: key, UpdateExpression: "REMOVE usedAt, resolution", ConditionExpression: "attribute_exists(pk)" })).catch(() => undefined);
  }

  /** An alert row that reads, is this person's, is unspent and has not expired; anything else is no alert. */
  function openAlertOf(item: Record<string, unknown> | undefined, developerId: string): { id: string; kind: SignInAlertKind; method: LinkableSignInMethod; by: "self" | "admin"; at: string; expiresAt: number } | undefined {
    if (item === undefined || item.entityType !== "SIGNIN_ALERT" || item.pk !== personSecurityKey(developerId) || item.personId !== developerId || item.usedAt !== undefined) return undefined;
    if (!SignInAlertIdSchema.safeParse(item.id).success || item.sk !== `ALERT#${String(item.id)}`) return undefined;
    if ((item.kind !== "added" && item.kind !== "removed") || (item.method !== "slack" && item.method !== "github") || (item.by !== "self" && item.by !== "admin")) return undefined;
    if (typeof item.at !== "string" || typeof item.expiresAt !== "number" || item.expiresAt <= seconds()) return undefined;
    return { id: item.id as string, kind: item.kind, method: item.method, by: item.by, at: item.at, expiresAt: item.expiresAt };
  }

  /** Each operation answers a fault as `unavailable` and logs only its name. */
  async function guarded<T>(operation: string, work: () => Promise<T>): Promise<T | PersonSecurityRefusal> {
    try { return await work(); } catch (error) {
      options.log({ event: "signin.person_security_failed", operation, error: errorName(error) });
      return refusal("unavailable", PERSON_SECURITY_TEXT.unavailable);
    }
  }

  return {
    listSessions: (event: unknown) => guarded("list-sessions", () => operations.listSessions(event)),
    revokeSession: (event: unknown) => guarded("revoke-session", () => operations.revokeSession(event)),
    revokeOthers: (event: unknown) => guarded("revoke-others", () => operations.revokeOthers(event)),
    endAll: (event: unknown) => guarded("end-all", () => operations.endAll(event)),
    listAlerts: (event: unknown) => guarded("list-alerts", () => operations.listAlerts(event)),
    resolveAlert: (event: unknown) => guarded("resolve-alert", () => operations.resolveAlert(event)),
  };
}
