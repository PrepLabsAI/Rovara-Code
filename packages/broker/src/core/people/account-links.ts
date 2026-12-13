// R1 + L1 (6.1): which member of a company an outside account is (a Linear user today; Jira later), so a ticket's act can be placed as a member. One generic store keyed by provider, so a second
// tracker needs no new rows. GitHub's links stay on their own file (github-links.ts) until a later lane moves them.
//
// Two rows per link, written in ONE transaction, both under the company (so the company purge, which removes every `ORG#<company>#...` partition, removes them):
//   - by account: `ORG#<company>#ACCOUNT_LINK` / `ACCT#<provider>#<tenant>#<account id>` -> the person. Written only where none exists (first link wins): one outside account links to at most one
//     member per company; a second member never takes it over.
//   - by person:  `ORG#<company>#ACCOUNT_OF` / `PERSON#<person>#<provider>` -> the account. Written only where none exists: a person links at most one account per provider (unlink first to change it).
// Kept: the account id (the provider's stable subject), the tenant (the provider's workspace or site, never empty), the display text the provider showed (text only, never matched on) and when. Never an
// email, a token or a code. The audit events carry person ids and the provider only, never the account id or its display text.
//
// Reads are always under the asking company, and a row counts only when it names that company, provider, tenant, account and person; a copied or malformed row is nobody. The person is read live
// afterwards by the identity point (`getPrincipal`), so a removed member, or one now in another company, is nobody. The link's `linkedAt` is returned so a reader can refuse an act older than the
// link (a past act is not consent now).
//
// How a person proves the account is theirs is the writer's business (aws/linear-account-link-routes.ts: the provider's own sign-in, never a body or a header); nothing here proves anything.
import { createHash } from "node:crypto";
import { change, companyEventStage } from "../../events/company-events.js";
import { OrgIdSchema, orgScoped, queryAll, when, type DocumentKey, type DocumentStore, type StoredDocument } from "@agentx/contracts";

export const ACCOUNT_LINK = "ACCOUNT_LINK";
export const ACCOUNT_OF = "ACCOUNT_OF";

/** The provider ids of the outside accounts a company's members can link (the identity port's `ExternalAccountRef.provider`). */
const PROVIDER = /^[a-z][a-z0-9_.:-]{0,63}$/u;
/** A workspace or site id and an account id: plain id characters, so each is safe in a key (no `#`, no whitespace). Never empty. */
const KEY_PART = /^[A-Za-z0-9_.:-]{1,100}$/u;
const PERSON_ID = /^[A-Za-z0-9_.-]{1,100}$/u;
/** The most links one company's list reads (past this the whole read is refused, never cut). */
export const ACCOUNT_LINKS_MAX = 1_000;

export const isLinkProvider = (value: unknown): value is string => typeof value === "string" && PROVIDER.test(value);
export const isLinkKeyPart = (value: unknown): value is string => typeof value === "string" && KEY_PART.test(value);
const isPersonId = (value: unknown): value is string => typeof value === "string" && PERSON_ID.test(value);

/** Display text as the provider showed it: bounded, no control characters; empty when it is not usable. */
export function cleanDisplay(value: unknown): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 100);
}

/** An outside account: the provider, its workspace or site, and its own id for the person. */
export interface LinkedAccountRef { provider: string; tenant: string; accountId: string }
/**
 * One link as stored. `via: "self"`: the person proved the account with the provider's own sign-in. `via: "admin"`: a company owner or admin matched the account to the member (a source with no sign-in for the member, Jira first); it is audited and
 * only a company admin can make it. `confirmedAt`: the member themselves confirmed an admin's link (see `confirmAccountLink`). An admin's link serves intake and attribution; only a link the member made or confirmed may DECIDE (`linkMayDecide`).
 */
export interface AccountLink extends LinkedAccountRef { personId: string; display: string; via: "self" | "admin"; linkedAt: string; confirmedAt?: string }

/** Whether this link may stand for the member in a DECISION (approve, reject, ask for changes, answer, merge, stop): the member made it, or confirmed it. An admin's unconfirmed link is for intake and attribution only. */
export const linkMayDecide = (link: AccountLink): boolean => link.via === "self" || link.confirmedAt !== undefined;

export const accountLinksPk = (companyId: string): string => orgScoped(OrgIdSchema.parse(companyId), ACCOUNT_LINK);
export const accountOfPk = (companyId: string): string => orgScoped(OrgIdSchema.parse(companyId), ACCOUNT_OF);

export function accountLinkKey(companyId: string, account: LinkedAccountRef): DocumentKey {
  if (!isLinkProvider(account.provider) || !isLinkKeyPart(account.tenant) || !isLinkKeyPart(account.accountId)) throw new Error("the account link is not valid");
  return { pk: accountLinksPk(companyId), sk: `ACCT#${account.provider}#${account.tenant}#${account.accountId}` };
}
export function accountOfKey(companyId: string, personId: string, provider: string): DocumentKey {
  if (!isPersonId(personId) || !isLinkProvider(provider)) throw new Error("the account link is not valid");
  return { pk: accountOfPk(companyId), sk: `PERSON#${personId}#${provider}` };
}

/** Who did it and how, for the audit record of a link or an unlink: the actor's person id (never the outside account). `by: admin` is a company owner or admin removing someone else's link. */
export interface AccountLinkAudit { at: string; actor: string; by: "self" | "admin" }
function auditItem(companyId: string, action: "tracker.account_linked" | "tracker.account_unlinked" | "tracker.account_confirmed", provider: string, personId: string, audit: AccountLinkAudit): ReturnType<typeof companyEventStage> {
  // The audit event of the link or unlink (an outbox row in the transaction of the change). Person ids and the provider only: never the outside account's id or its display text.
  return companyEventStage({ action, id: `company_${createHash("sha256").update(`${action}\0${companyId}\0${personId}\0${provider}\0${audit.at}`).digest("hex").slice(0, 40)}`, company: companyId, at: audit.at, actor: audit.actor, people: [personId], changes: [...change("provider", provider), ...change("by", audit.by)] });
}

/** A stored row as a link: every field plain and the row's own key the one its fields give (`keyOf`), else nobody. */
function linkOfRow(companyId: string, row: StoredDocument | undefined, entityType: string, keyOf: (link: AccountLink) => DocumentKey): AccountLink | undefined {
  if (row === undefined || row["entityType"] !== entityType || row["companyId"] !== companyId) return undefined;
  const { provider, tenant, accountId, personId, display, linkedAt } = row;
  if (!isLinkProvider(provider) || !isLinkKeyPart(tenant) || !isLinkKeyPart(accountId) || !isPersonId(personId) || (row["via"] !== "self" && row["via"] !== "admin") || typeof linkedAt !== "string") return undefined;
  const confirmedAt = row["confirmedAt"];
  const link: AccountLink = { provider, tenant, accountId, personId, display: cleanDisplay(display), via: row["via"], linkedAt, ...(typeof confirmedAt === "string" && confirmedAt !== "" ? { confirmedAt } : {}) };
  const key = keyOf(link);
  return row["pk"] === key.pk && row["sk"] === key.sk ? link : undefined;
}
const byAccount = (companyId: string) => (link: AccountLink): DocumentKey => accountLinkKey(companyId, link);
const byPerson = (companyId: string) => (link: AccountLink): DocumentKey => accountOfKey(companyId, link.personId, link.provider);

/** The link an outside account holds in this company (the account's own row, read by its key), or undefined for anything else (no row, another company's row, a malformed row). */
export async function accountLinkOf(store: Pick<DocumentStore, "get">, companyId: string, account: LinkedAccountRef): Promise<AccountLink | undefined> {
  const company = OrgIdSchema.parse(companyId);
  if (!isLinkProvider(account.provider) || !isLinkKeyPart(account.tenant) || !isLinkKeyPart(account.accountId)) return undefined;
  const link = linkOfRow(company, await store.get(accountLinkKey(company, account)), ACCOUNT_LINK, byAccount(company));
  return link !== undefined && link.provider === account.provider && link.tenant === account.tenant && link.accountId === account.accountId ? link : undefined;
}

/** The link a person holds for one provider in this company (both rows must agree), or undefined. */
export async function personAccountLink(store: Pick<DocumentStore, "get">, companyId: string, personId: string, provider: string): Promise<AccountLink | undefined> {
  const company = OrgIdSchema.parse(companyId);
  if (!isPersonId(personId) || !isLinkProvider(provider)) return undefined;
  const link = linkOfRow(company, await store.get(accountOfKey(company, personId, provider)), ACCOUNT_OF, byPerson(company));
  if (link === undefined || link.personId !== personId || link.provider !== provider) return undefined;
  // The account's own row must name this person and say the same (a person row alone, left over or copied, is nobody).
  const held = await accountLinkOf(store, company, link);
  // Both rows must agree on whether the member confirmed it (a confirm is written to both in one transaction; a lone confirmed row, copied or left over, decides nothing).
  return held !== undefined && held.personId === personId && held.linkedAt === link.linkedAt && held.confirmedAt === link.confirmedAt ? held : undefined;
}

export type AccountLinkOutcome = "linked" | "same" | "taken" | "person_has_another";

/**
 * Links an outside account to a person. The caller has proved, with the provider's own sign-in in this request, that the account is the person's, that the person is a live member of
 * `companyId`, and that `tenant` is the workspace the company is connected to. `linked`: written now. `same`: this person already holds exactly this account. `taken`: another person of the company
 * holds the account (nothing changed). `person_has_another`: this person holds a different account for the provider (nothing changed; unlink first).
 */
export async function linkAccount(store: Pick<DocumentStore, "get" | "transact">, input: LinkedAccountRef & { companyId: string; personId: string; display: string; linkedAt: string; audit?: AccountLinkAudit; /** `admin`: an owner or admin matched it (default `self`). */ via?: "self" | "admin"; /** Set when the member made the link themselves under `via: "admin"` (an admin matching their own account): it needs no confirm. */ confirmedAt?: string }): Promise<AccountLinkOutcome> {
  const companyId = OrgIdSchema.parse(input.companyId);
  if (!isPersonId(input.personId)) throw new Error("the account link is not valid");
  const accountKey = accountLinkKey(companyId, input);
  const personKey = accountOfKey(companyId, input.personId, input.provider);
  const fields = { companyId, provider: input.provider, tenant: input.tenant, accountId: input.accountId, personId: input.personId, display: cleanDisplay(input.display), via: input.via ?? "self", linkedAt: input.linkedAt, ...(input.confirmedAt === undefined ? {} : { confirmedAt: input.confirmedAt }) };
  const written = await store.transact([
    { kind: "put", item: { ...accountKey, entityType: ACCOUNT_LINK, ...fields }, condition: when.absent() },
    { kind: "put", item: { ...personKey, entityType: ACCOUNT_OF, ...fields }, condition: when.absent() },
    ...(input.audit === undefined ? [] : [auditItem(companyId, "tracker.account_linked", input.provider, input.personId, input.audit)]),
  ]);
  if (written.applied) return "linked";
  const holder = await accountLinkOf(store, companyId, input);
  if (holder !== undefined && holder.personId !== input.personId) return "taken";
  const held = await personAccountLink(store, companyId, input.personId, input.provider);
  if (held !== undefined) return held.tenant === input.tenant && held.accountId === input.accountId ? "same" : "person_has_another";
  // A half-written pair cannot come from this writer (one transaction); anything else is a fault for the caller to report, never a guess.
  throw new Error("the account link could not be written");
}

export type AccountConfirmOutcome = "confirmed" | "already" | "none";

/**
 * The member confirms THEIR OWN link (the caller is the member, signed in as themselves). Only an admin's link needs it: a link the member made is already theirs (`already`). `none`: the person holds no link for the provider. Both rows
 * are set in ONE transaction, each only while it still names this person and account, so a link removed or replaced meanwhile is never confirmed by a stale press.
 */
export async function confirmAccountLink(store: Pick<DocumentStore, "get" | "transact">, companyId: string, personId: string, provider: string, audit: { at: string; actor: string }): Promise<AccountConfirmOutcome> {
  const company = OrgIdSchema.parse(companyId);
  const link = await personAccountLink(store, company, personId, provider);
  if (link === undefined) return "none";
  if (linkMayDecide(link)) return "already";
  const unchanged = when.and(when.eq("personId", personId), when.eq("accountId", link.accountId), when.eq("linkedAt", link.linkedAt), when.notExists("confirmedAt"));
  const ops = [{ op: "set" as const, path: ["confirmedAt"] as const, value: audit.at }];
  const written = await store.transact([
    { kind: "update", key: accountLinkKey(company, link), ops, condition: unchanged },
    { kind: "update", key: accountOfKey(company, personId, provider), ops, condition: unchanged },
    auditItem(company, "tracker.account_confirmed", provider, personId, { at: audit.at, actor: audit.actor, by: "self" }),
  ]);
  if (written.applied) return "confirmed";
  const after = await personAccountLink(store, company, personId, provider);
  return after !== undefined && linkMayDecide(after) ? "already" : "none";
}

/**
 * Removes the person's link for one provider in this company: both rows, the account row only while it still names this person. `true`: there was a link. With `audit`, the removal and its audit
 * record are one transaction; the person erase and a disconnect's sweep pass none (they have their own records).
 */
export async function unlinkAccount(store: Pick<DocumentStore, "get" | "delete" | "transact">, companyId: string, personId: string, provider: string, options: { audit?: AccountLinkAudit } = {}): Promise<boolean> {
  const company = OrgIdSchema.parse(companyId);
  if (!isPersonId(personId) || !isLinkProvider(provider)) return false;
  const personKey = accountOfKey(company, personId, provider);
  const row = await store.get(personKey);
  if (row === undefined) return false;
  const tenant = row["tenant"]; const accountId = row["accountId"];
  const held = isLinkKeyPart(tenant) && isLinkKeyPart(accountId) ? await accountLinkOf(store, company, { provider, tenant, accountId }) : undefined;
  const accountKeyOfPerson = held !== undefined && held.personId === personId ? accountLinkKey(company, held) : undefined;
  const accountText = typeof accountId === "string" ? accountId : "";
  // Each delete only while the row still names this person and account, so a racing second unlink never removes a row another member has written since.
  const removals = [
    ...(accountKeyOfPerson === undefined ? [] : [{ kind: "delete" as const, key: accountKeyOfPerson, condition: when.eq("personId", personId) }]),
    { kind: "delete" as const, key: personKey, condition: when.eq("accountId", accountText) },
  ];
  if (options.audit !== undefined) {
    const removed = await store.transact([...removals, auditItem(company, "tracker.account_unlinked", provider, personId, options.audit)]);
    if (!removed.applied) throw new Error("the account link could not be removed");
    return true;
  }
  for (const removal of removals) await store.delete({ key: removal.key, condition: removal.condition });
  return true;
}

/** Every provider's link of one person in this company, removed (a member's removal and the person erase). No audit row: those have their own records. */
export async function unlinkPersonEverywhere(store: Pick<DocumentStore, "get" | "delete" | "transact" | "query">, companyId: string, personId: string): Promise<number> {
  const company = OrgIdSchema.parse(companyId);
  if (!isPersonId(personId)) return 0;
  const rows = await queryAll(store, { pk: accountOfPk(company), sk: { op: "beginsWith", prefix: `PERSON#${personId}#` } });
  let removed = 0;
  for (const row of rows) {
    const provider = row["provider"];
    if (isLinkProvider(provider) && await unlinkAccount(store, company, personId, provider)) removed += 1;
  }
  return removed;
}

/** The links of one provider in this company, newest first. At most ACCOUNT_LINKS_MAX: more refuses the whole read. A row that does not check out is left out. */
export async function listAccountLinks(store: Pick<DocumentStore, "query">, companyId: string, provider: string): Promise<AccountLink[]> {
  const company = OrgIdSchema.parse(companyId);
  if (!isLinkProvider(provider)) return [];
  const rows = await queryAll(store, { pk: accountLinksPk(company), sk: { op: "beginsWith", prefix: `ACCT#${provider}#` } });
  if (rows.length > ACCOUNT_LINKS_MAX) throw new Error("too many account links to list");
  const links: AccountLink[] = [];
  for (const row of rows) {
    const link = linkOfRow(company, row, ACCOUNT_LINK, byAccount(company));
    if (link !== undefined && link.provider === provider) links.push(link);
  }
  return links.sort((a, b) => (a.linkedAt < b.linkedAt ? 1 : a.linkedAt > b.linkedAt ? -1 : 0));
}

/**
 * Removes every link of one provider in this company (the company disconnected that provider's workspace: a stale link that revived on a later reconnect would be a hidden identity grant).
 * Returns how many people were unlinked. Rows are removed one person at a time, each conditionally; a failure part-way throws and a repeat finishes the rest.
 */
export async function unlinkProviderForCompany(store: Pick<DocumentStore, "get" | "delete" | "transact" | "query">, companyId: string, provider: string): Promise<number> {
  const company = OrgIdSchema.parse(companyId);
  if (!isLinkProvider(provider)) return 0;
  // Read raw (not through `listAccountLinks`): a row that does not check out is still removed.
  const rows = await queryAll(store, { pk: accountLinksPk(company), sk: { op: "beginsWith", prefix: `ACCT#${provider}#` } });
  let removed = 0;
  for (const row of rows) {
    const personId = row["personId"];
    if (isPersonId(personId) && await unlinkAccount(store, company, personId, provider)) { removed += 1; continue; }
    // An account row with no matching person row (cannot come from this writer): removed alone, by the key its own fields give.
    const { tenant, accountId } = row;
    if (isLinkKeyPart(tenant) && isLinkKeyPart(accountId)) await store.delete({ key: accountLinkKey(company, { provider, tenant, accountId }) });
  }
  return removed;
}
