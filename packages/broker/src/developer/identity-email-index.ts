// AUTH-IDENTITY #22: the verified-email index on sign-in identities (design 1209, C1 and C5). It answers ONE question for the link offer (identity-link-offer.ts): "which existing person has a
// PROVIDER-VERIFIED email equal to this one, and by which method?". It is a hint to offer a link; it never links, merges or signs anyone in.
//
//   row     `VEMAIL#<sha256 of the trimmed, lowercased email>` / `PROVIDER#<slack|github|oidc>` -> { identityId }. One row per email and provider (the latest identity to sign in with it wins). No
//           email is stored in it. It lives in the sign-in table, written only by DeveloperIdentity (a sign-in) or by the operator's backfill (scripts/identity-email-backfill.ts).
//   gate    a row is read only while the identity's own record still says so: its `provider` is the row's and its `verifiedEmailHash` is the row's. A record that signed in later with another email, a
//           row written for another provider, or a stale row therefore never matches. Nothing is deleted (the sign-in role may not delete these rows); the gate is what makes a row stale.
//   only    emails the PROVIDER verified for the install's own sign-in: GitHub's primary and verified address, Slack's `email_verified` address from the install's own workspace, and the install's own
//           OIDC email sign-in's verified address. Never an email from another Slack workspace or a company's own issuer (their admins control those addresses: providers.ts), never an unverified one.
//   people  a row names an IDENTITY (a sign-in record); the person is the end of its `mergedInto` chain, read now, so a method connected later still resolves to its person, and an unlinked one does not.
import { createHash } from "node:crypto";
import { TransactWriteCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import type { DeveloperSignInMethod } from "@agentx/contracts";
import { mergeSurvivor } from "../aws/install-company.js";

/** The methods whose verified emails are indexed, in a fixed order. */
export const VERIFIED_EMAIL_METHODS = ["slack", "github", "oidc"] as const satisfies readonly DeveloperSignInMethod[];
export type VerifiedEmailMethod = (typeof VERIFIED_EMAIL_METHODS)[number];

const HEX64 = /^[a-f0-9]{64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

/** Printable ASCII only: lowercasing other characters can fold a different address onto this one (the Kelvin sign "K" lowercases to "k"), and one address can arrive in two Unicode forms. */
const ASCII_EMAIL = /^[\x21-\x7e]+$/;

/**
 * The index's hash of an email: the same normalisation the company email index uses (trimmed, lowercased), for a printable-ASCII address only. Undefined for anything that is not one: an address with
 * other characters is never a hint (no offer), so no two different addresses can ever hash alike.
 */
export function verifiedEmailHash(email: unknown): string | undefined {
  if (typeof email !== "string" || !ASCII_EMAIL.test(email.trim())) return undefined;
  const normal = email.trim().toLowerCase();
  return normal.length <= 320 && EMAIL.test(normal) ? createHash("sha256").update(normal, "utf8").digest("hex") : undefined;
}

export const verifiedEmailKey = (hash: string, method: VerifiedEmailMethod) => ({ pk: `VEMAIL#${hash}`, sk: `PROVIDER#${method}` });
export const isVerifiedEmailMethod = (method: unknown): method is VerifiedEmailMethod => (VERIFIED_EMAIL_METHODS as readonly unknown[]).includes(method);

type Client = { send(command: unknown): Promise<unknown> };
type Item = Record<string, unknown>;
export type RecordReader = (key: { pk: string; sk: string }) => Promise<Item | undefined>;

/**
 * The two writes that index one identity's verified email, for one transaction: the row, and the identity's own record naming its hash (the gate above). The record write is conditioned on the
 * record existing and being this method's, so the index can never name a record that is not there. `at` is an ISO time.
 */
export function verifiedEmailWrites(tableName: string, input: { identityId: string; method: VerifiedEmailMethod; hash: string; at: string }): NonNullable<TransactWriteCommandInput["TransactItems"]> {
  return [
    { Put: { TableName: tableName, Item: { ...verifiedEmailKey(input.hash, input.method), entityType: "VERIFIED_EMAIL", emailHash: input.hash, provider: input.method, identityId: input.identityId, updatedAt: input.at } } },
    { Update: { TableName: tableName, Key: { pk: `DEVELOPER#${input.identityId}`, sk: "META" }, UpdateExpression: "SET verifiedEmailHash = :hash",
      ConditionExpression: "attribute_exists(pk) AND provider = :method", ExpressionAttributeValues: { ":hash": input.hash, ":method": input.method } } },
  ];
}

/** Indexes one identity's verified email now (a sign-in). `email` is only ever the provider's verified one (providers.ts); anything else, or a method not indexed, writes nothing. */
export async function indexVerifiedEmail(client: Client, tableName: string, input: { identityId: string; method: DeveloperSignInMethod; email: string | undefined; at: string }): Promise<boolean> {
  const hash = verifiedEmailHash(input.email);
  if (hash === undefined || !isVerifiedEmailMethod(input.method) || !HEX64.test(input.identityId)) return false;
  await client.send(new TransactWriteCommand({ TransactItems: verifiedEmailWrites(tableName, { identityId: input.identityId, method: input.method, hash, at: input.at }) }));
  return true;
}

/** One existing person a verified email names, and the methods through which it did. */
export interface EmailPerson { personId: string; methods: VerifiedEmailMethod[] }

/**
 * The people whose verified email is `hash`: for each method, the row's identity (checked against its own record), then the person at the end of its `mergedInto` chain (a revoked or unreadable
 * record anywhere on the walk drops it: `mergeSurvivor`). Fewer than three reads per method; never a Query. A read that FAILS throws (the caller answers `unavailable`, never "no match").
 */
export async function peopleWithVerifiedEmail(read: RecordReader, hash: string): Promise<EmailPerson[]> {
  if (!HEX64.test(hash)) return [];
  const people = new Map<string, VerifiedEmailMethod[]>();
  for (const method of VERIFIED_EMAIL_METHODS) {
    const key = verifiedEmailKey(hash, method);
    const row = await read(key);
    if (row === undefined || row.pk !== key.pk || row.sk !== key.sk || row.entityType !== "VERIFIED_EMAIL" || row.emailHash !== hash || row.provider !== method || typeof row.identityId !== "string" || !HEX64.test(row.identityId)) continue;
    const identityKey = { pk: `DEVELOPER#${row.identityId}`, sk: "META" };
    const identity = await read(identityKey);
    if (identity === undefined || identity.pk !== identityKey.pk || identity.sk !== identityKey.sk || identity.provider !== method || identity.verifiedEmailHash !== hash || identity.revoked !== false) continue;
    let survivorId: string;
    try { survivorId = (await mergeSurvivor(async (id) => read({ pk: `DEVELOPER#${id}`, sk: "META" }), row.identityId)).survivorId; } catch (error) {
      if (error instanceof Error && error.name === "InstallCompanyRefused") continue;
      throw error;
    }
    people.set(survivorId, [...(people.get(survivorId) ?? []), method]);
  }
  return [...people].map(([personId, methods]) => ({ personId, methods }));
}

// ---- The backfill (idempotent, resumable, bounded) ----

/** The backfill's cursor row: where the scan stands, so a stopped or timed-out run goes on from there. One row, `IDENTITY_EMAIL_BACKFILL` / `STATE`. */
export const BACKFILL_STATE_KEY = { pk: "IDENTITY_EMAIL_BACKFILL", sk: "STATE" } as const;
export interface BackfillState { cursor?: Record<string, unknown>; scanned: number; indexed: number; skipped: number; runs: number; startedAt: string; updatedAt: string; doneAt?: string }

export interface BackfillIo {
  /** One page of `DEVELOPER#*` / `META` rows after `cursor` (DynamoDB's LastEvaluatedKey), at most `limit` rows read. `next` undefined: the table is done. */
  scan(cursor: Record<string, unknown> | undefined, limit: number): Promise<{ items: Item[]; next?: Record<string, unknown> }>;
  /** Writes one identity's index row and hash (`verifiedEmailWrites`). */
  index(input: { identityId: string; method: VerifiedEmailMethod; hash: string; at: string }): Promise<void>;
  loadState(): Promise<BackfillState | undefined>;
  saveState(state: BackfillState): Promise<void>;
}

/** Why a record is not indexed (counted, never listed with a value). */
export type BackfillSkip = "no_email" | "bad_email" | "method_not_indexed" | "foreign_issuer" | "revoked" | "not_a_record";

/**
 * What one scanned row becomes: an index entry, or the reason it is skipped. The row's `email` was stored only for a provider-verified address (providers.ts). A company's own sign-in issuer is
 * not the install's: an OIDC record counts only when its issuer is `installOidcIssuer` (any doubt is a skip). A turned-off record is not indexed (the gate would drop it anyway).
 */
export function backfillEntry(item: Item, installOidcIssuer: string | undefined): { identityId: string; method: VerifiedEmailMethod; hash: string } | BackfillSkip {
  if (item.entityType !== "DEVELOPER" || item.sk !== "META" || typeof item.pk !== "string" || !item.pk.startsWith("DEVELOPER#")) return "not_a_record";
  const identityId = item.pk.slice("DEVELOPER#".length);
  if (!HEX64.test(identityId)) return "not_a_record";
  if (item.email === undefined) return "no_email";
  const hash = verifiedEmailHash(item.email);
  if (hash === undefined) return "bad_email";
  const method = item.provider;
  if (!isVerifiedEmailMethod(method)) return "method_not_indexed";
  if (method === "oidc" && (installOidcIssuer === undefined || item.issuer !== installOidcIssuer)) return "foreign_issuer";
  // Another Slack workspace's member (subject `<team>:<user>`, DEC 254e): its admins control the address, so it is never indexed (as the live sign-in never does).
  if (method === "slack" && (typeof item.subject !== "string" || item.subject.includes(":"))) return "foreign_issuer";
  if (item.revoked !== false) return "revoked";
  return { identityId, method, hash };
}

/** One scanned page: each row indexed or counted as skipped (by reason, never by value). */
async function indexPage(io: BackfillIo, items: Item[], options: { now: () => number; installOidcIssuer: string | undefined }, tally: Partial<Record<BackfillSkip, number>>): Promise<{ indexed: number; skipped: number }> {
  let indexed = 0; let skipped = 0;
  for (const item of items) {
    const entry = backfillEntry(item, options.installOidcIssuer);
    if (typeof entry === "string") { skipped += 1; tally[entry] = (tally[entry] ?? 0) + 1; continue; }
    await io.index({ ...entry, at: new Date(options.now()).toISOString() });
    indexed += 1;
  }
  return { indexed, skipped };
}

export interface BackfillResult { done: boolean; scannedThisRun: number; indexedThisRun: number; skippedThisRun: Partial<Record<BackfillSkip, number>>; state: BackfillState }

/**
 * One bounded pass: pages of `pageSize` rows until the table is done or `budgetMs` is spent (the clock is checked before each page, so a pass ends within one page of the budget). The state is saved after
 * EVERY page, so a pass that stops anywhere is resumed from its last saved cursor; running it again is safe (a row is written with the same values, the hash is the same). A finished backfill
 * (`doneAt`) does nothing again unless `restart` is set. Records are indexed with the clock's time.
 */
export async function runVerifiedEmailBackfill(io: BackfillIo, options: { budgetMs: number; pageSize: number; now: () => number; installOidcIssuer: string | undefined; restart?: boolean; maxPages?: number }): Promise<BackfillResult> {
  const startedAt = new Date(options.now()).toISOString();
  const kept = await io.loadState();
  const fresh = options.restart === true || kept === undefined;
  let state: BackfillState = fresh ? { scanned: 0, indexed: 0, skipped: 0, runs: 0, startedAt, updatedAt: startedAt } : kept;
  const result: BackfillResult = { done: state.doneAt !== undefined, scannedThisRun: 0, indexedThisRun: 0, skippedThisRun: {}, state };
  if (state.doneAt !== undefined) return result;
  const deadline = options.now() + options.budgetMs;
  state = { ...state, runs: state.runs + 1 };
  for (let page = 0; options.now() < deadline && (options.maxPages === undefined || page < options.maxPages); page += 1) {
    const answer = await io.scan(state.cursor, Math.max(1, options.pageSize));
    const { indexed, skipped } = await indexPage(io, answer.items, options, result.skippedThisRun);
    const at = new Date(options.now()).toISOString();
    const { cursor: _before, ...rest } = state;
    void _before;
    state = { ...rest, ...(answer.next === undefined ? {} : { cursor: answer.next }), scanned: state.scanned + answer.items.length, indexed: state.indexed + indexed, skipped: state.skipped + skipped, updatedAt: at, ...(answer.next === undefined ? { doneAt: at } : {}) };
    result.scannedThisRun += answer.items.length; result.indexedThisRun += indexed;
    await io.saveState(state);
    if (answer.next === undefined) { result.done = true; break; }
  }
  if (!result.done) await io.saveState(state);
  result.state = state;
  return result;
}

/**
 * The sign-in's own write of the index (server.ts): only when `eligible` (a company-aware install, the install's own provider, not a connected sign-in) and the identity gave a verified email. Best effort,
 * after the record exists: a sign-in never fails for it, and the operator's backfill (scripts/identity-email-backfill.ts) heals a missed write. Logs the error's name only.
 */
export async function indexSignInEmail(input: { client: Client; tableName: string; log: (entry: Record<string, unknown>) => void; eligible: boolean; identityId: string; method: DeveloperSignInMethod; email: string | undefined; at: string }): Promise<void> {
  if (!input.eligible || input.email === undefined) return;
  await indexVerifiedEmail(input.client, input.tableName, { identityId: input.identityId, method: input.method, email: input.email, at: input.at })
    .catch((error: unknown) => input.log({ event: "identity_email.index_failed", developerId: input.identityId, error: error instanceof Error ? error.name : "UnknownError" }));
}
