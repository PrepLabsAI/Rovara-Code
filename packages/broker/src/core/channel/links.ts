// Linking a chat person to the person Rovara knows, for the in-process channel adapters (owner decision 58). A message or a click from a chat tool says who is speaking only as the adapter heard it; the core acts for a
// person only when that chat account was linked to them, and the link is made by the person themselves on a surface that proves who they are (on a laptop: the owner's own terminal, `rovara channel link <code>`).
//
// The keys are the company-scoped ones (`ORG#<company>#CHANNEL_LINK#<channel>/<tenant>`, `...#DEVELOPER_CHANNEL_LINKS#<person>`, `...#CHANNEL_LINK_CODE#<hash>`), so a company's links are its own. A code is short-lived and one use:
// only its hash is stored, it is deleted in the transaction that makes the link, and every read also checks its expiry (the store deletes late).
import { createHash } from "node:crypto";
import { change, companyEventStage } from "../../events/company-events.js";
import {
  ActorRefSchema, ChannelLinkCodeRecordSchema, ChannelLinkSchema, INDEX_EXPIRY_ATTRIBUTE, LINK_CODE_TTL_SECONDS, LinkCodeSchema, agentXError, generateLinkCode, linkCodeHash, maskChannelUserId, orgChannelLinkCodeKey,
  orgChannelLinkKey, orgDeveloperChannelLinkKey, orgScoped, queryAll, when,
  type ActorRef, type ChannelLink, type DocumentKey, type DocumentStore, type OrgId, type StoredDocument, type TransactItem,
} from "@agentx/contracts";

export interface ChannelLinkDeps {
  store: DocumentStore;
  orgId: OrgId;
  now: () => number;
}

const STORAGE_FIELDS = new Set(["pk", "sk", "entityType", INDEX_EXPIRY_ATTRIBUTE]);
const nowSeconds = (deps: ChannelLinkDeps): number => Math.floor(deps.now() / 1000);

/** A stored row without its key, entity type and expiry attribute, for the strict schemas. */
const bare = (item: StoredDocument | undefined): Record<string, unknown> | undefined => (item === undefined ? undefined : Object.fromEntries(Object.entries(item).filter(([field]) => !STORAGE_FIELDS.has(field))));

/** The person a chat account is linked to, or undefined. */
export async function linkedPerson(deps: ChannelLinkDeps, actor: ActorRef): Promise<string | undefined> {
  const parsed = ChannelLinkSchema.safeParse(bare(await deps.store.get(orgChannelLinkKey(deps.orgId, actor))));
  return parsed.success ? parsed.data.developerId : undefined;
}

/**
 * The check a write made for a linked chat account carries in its OWN transaction: the link row still names this person. The sink reads the link once per item; an unlink (or a re-link to someone
 * else) that commits between that read and the write makes the write fail, so the account's rights end at the unlink with no window (the earlier hosted line's link fence, as Code's rule).
 * `eq` on a missing row is false, so a removed link fails it too.
 */
export function channelLinkFence(orgId: OrgId, actor: ActorRef, personId: string): TransactItem {
  return { kind: "check", key: orgChannelLinkKey(orgId, actor), condition: when.eq("developerId", personId) };
}

/** A one-time code bound to the chat account. Only its hash is stored; the code itself is shown once, to the person on that account. */
export async function issueChannelLinkCode(deps: ChannelLinkDeps, actor: ActorRef): Promise<{ code: string; expiresAt: number }> {
  const parsedActor = ActorRefSchema.parse(actor);
  const code = generateLinkCode();
  const expiresAt = nowSeconds(deps) + LINK_CODE_TTL_SECONDS;
  const record = ChannelLinkCodeRecordSchema.parse({ actor: parsedActor, expiresAt, createdAt: new Date(deps.now()).toISOString() });
  const written = await deps.store.put({ item: { ...orgChannelLinkCodeKey(deps.orgId, linkCodeHash(code)), entityType: "CHANNEL_LINK_CODE", ...record, [INDEX_EXPIRY_ATTRIBUTE]: expiresAt }, condition: when.absent() });
  if (!written.applied) throw agentXError("RUNTIME_UNAVAILABLE", "a link code could not be made; try again");
  return { code, expiresAt };
}

async function readCode(deps: ChannelLinkDeps, code: string) {
  if (!LinkCodeSchema.safeParse(code).success) return undefined;
  const key = orgChannelLinkCodeKey(deps.orgId, linkCodeHash(code));
  const parsed = ChannelLinkCodeRecordSchema.safeParse(bare(await deps.store.get(key)));
  if (!parsed.success || parsed.data.expiresAt <= nowSeconds(deps)) return undefined;
  return { key, record: parsed.data };
}

/** What a confirmation names (the channel and the account, masked). Undefined for an unknown, used or expired code. */
export async function previewChannelLinkCode(deps: ChannelLinkDeps, code: string): Promise<{ channel: string; tenant: string; userId: string; maskedUserId: string; expiresAt: number; codeKey: DocumentKey } | undefined> {
  const found = await readCode(deps, code);
  const actor = found?.record.actor;
  // The page is the owner's own: the whole account (its workspace and its id) is shown, because a masked id is nothing to check a stranger's code against.
  return actor === undefined || found === undefined ? undefined : { channel: actor.channel, tenant: actor.tenant, userId: actor.userId, maskedUserId: maskChannelUserId(actor.userId), expiresAt: found.record.expiresAt, codeKey: found.key };
}

/**
 * Links the code's chat account to `personId`, once. The code is deleted in the same transaction, on the condition that it is still unexpired, and the link is written only if the account is not linked already.
 * The caller proves who `personId` is (the owner's session); nothing here believes a name a chat message gave.
 */
export async function redeemChannelLinkCode(deps: ChannelLinkDeps, personId: string, code: string): Promise<ChannelLink> {
  const found = await readCode(deps, code);
  if (found === undefined) throw agentXError("NOT_FOUND", "this code has expired or was already used; send Rovara a new message in the chat to get another");
  const outcome = await linkChatAccount(deps, personId, found.record.actor, { codeKey: found.key });
  if (outcome.state === "linked" || outcome.state === "already_yours") return outcome.link;
  if (outcome.state === "expired") throw agentXError("NOT_FOUND", "this code has expired or was already used; send Rovara a new message in the chat to get another");
  throw agentXError("CHANGE_STALE", "this code was already used, or that account is already linked; remove the old link first");
}

/** Who did a link or an unlink, for its audit row: the acting person and how (`self`: the person on the Account page or the link page; `admin`: a company owner or admin; `sign_in`: the person finished Connected sign-ins with that account). */
export interface ChannelLinkAudit { actor: string; by: "self" | "admin" | "sign_in" }

export type LinkChatAccountOutcome =
  | { state: "linked"; link: ChannelLink }
  | { state: "already_yours"; link: ChannelLink }
  | { state: "linked_to_other" }
  | { state: "already_have_other" }
  | { state: "expired" };

/** The row that holds one person's place for one chat workspace (`slack/<team>`), written with the link and removed with it: a second account of the same workspace cannot be linked to the person even by two requests at once. */
export const CHANNEL_SLOT_PREFIX = "SLOT#";
const slotKey = (deps: ChannelLinkDeps, personId: string, actor: ActorRef) => ({ pk: channelLinksPartition(deps.orgId, personId), sk: `${CHANNEL_SLOT_PREFIX}${actor.channel}/${actor.tenant}` });
/** The row that rate-limits the "link your account" notice for one chat account (aws/slack-person.ts slackLinkNotice); a link makes it moot, so it goes in the link's transaction and the next message from an unlinked account gets a fresh code. */
export const linkNoticeClaimKey = (orgId: OrgId, actor: ActorRef) => ({ pk: orgScoped(orgId, `CHANNEL_CLAIM#${actor.channel}/LINK_NOTICE#${actor.tenant}/${actor.userId}`), sk: "CLAIM" });

/** The audit row's id is the same for the same link at the same instant, so a retried write is one event. */
function linkAudit(deps: ChannelLinkDeps, action: "company.slack_linked" | "company.slack_unlinked", personId: string, actor: ActorRef, audit: ChannelLinkAudit, at: string) {
  const id = `company_${createHash("sha256").update(`${action}\0${deps.orgId}\0${personId}\0${actor.channel}\0${actor.tenant}\0${actor.userId}\0${at}`).digest("hex").slice(0, 40)}`;
  // The person's id, the company, the provider, the workspace and the MASKED chat account: never the whole chat id.
  return companyEventStage({ action, id, company: deps.orgId, at, actor: audit.actor, people: [personId],
    changes: [...change("provider", actor.channel), ...change("team", actor.tenant), ...change("account", maskChannelUserId(actor.userId)), ...change("by", audit.by)] });
}

/** The person's own links to accounts of one chat workspace. */
const ofWorkspace = (links: readonly ChannelLink[], actor: ActorRef): ChannelLink[] => links.filter((link) => link.actor.channel === actor.channel && link.actor.tenant === actor.tenant);

/**
 * Links a chat account to a person: the one writer of a link (the code's redeem and Connected sign-ins' Slack finish both come here). One transaction: the code (when there is one), the account's row (first link wins), the person's list row,
 * the person's place for that workspace, the audit row, and the notice claim. A person holds ONE account per workspace (unlink first to change it): checked by a read first and again by the place row, so two requests at once cannot both
 * pass. Idempotent: the account already this person's is `already_yours` and changes nothing. Another person's account is never taken over (`linked_to_other`).
 */
export async function linkChatAccount(deps: ChannelLinkDeps, personId: string, rawActor: ActorRef, options: { codeKey?: DocumentKey; audit?: ChannelLinkAudit } = {}): Promise<LinkChatAccountOutcome> {
  const actor = ActorRefSchema.parse(rawActor);
  const spendCode = async (): Promise<void> => { if (options.codeKey !== undefined) await deps.store.delete({ key: options.codeKey }).catch(() => undefined); };
  const settled = async (): Promise<LinkChatAccountOutcome | undefined> => {
    const held = ChannelLinkSchema.safeParse(bare(await deps.store.get(orgChannelLinkKey(deps.orgId, actor))));
    if (held.success) { await spendCode(); return held.data.developerId === personId ? { state: "already_yours", link: held.data } : { state: "linked_to_other" }; }
    if (ofWorkspace(await listChannelLinks(deps, personId), actor).length > 0) return { state: "already_have_other" };
    return undefined;
  };
  const early = await settled();
  if (early !== undefined) return early;
  const at = new Date(deps.now()).toISOString();
  const link = ChannelLinkSchema.parse({ actor, developerId: personId, linkedAt: at });
  const outcome = await deps.store.transact([
    ...(options.codeKey === undefined ? [] : [{ kind: "delete" as const, key: options.codeKey, condition: when.and(when.present(), when.gt("expiresAt", nowSeconds(deps))) }]),
    { kind: "put", item: { ...orgChannelLinkKey(deps.orgId, link.actor), entityType: "CHANNEL_LINK", ...link }, condition: when.absent() },
    { kind: "put", item: { ...orgDeveloperChannelLinkKey(deps.orgId, personId, link.actor), entityType: "DEVELOPER_CHANNEL_LINK", ...link } },
    { kind: "put", item: { ...slotKey(deps, personId, actor), entityType: "DEVELOPER_CHANNEL_SLOT", userId: actor.userId, linkedAt: at }, condition: when.absent() },
    { kind: "delete", key: linkNoticeClaimKey(deps.orgId, actor) },
    ...(options.audit === undefined ? [] : [linkAudit(deps, "company.slack_linked", personId, actor, options.audit, at)]),
  ]);
  if (outcome.applied) return { state: "linked", link };
  // Something changed since the reads: say what is now true. A code that is gone, with nothing linked, is a used or expired code.
  const now = await settled();
  if (now !== undefined) return now;
  if (options.codeKey !== undefined && await deps.store.get(options.codeKey) === undefined) return { state: "expired" };
  throw agentXError("CHANGE_STALE", "the link could not be written; try again");
}

/** The company-scoped partition a person's links are listed from (exported for the erase walk and tests). */
export const channelLinksPartition = (orgId: OrgId, personId: string): string => orgScoped(orgId, `DEVELOPER_CHANNEL_LINKS#${personId}`);

/** A person's own links. */
export async function listChannelLinks(deps: ChannelLinkDeps, personId: string): Promise<ChannelLink[]> {
  const rows = await queryAll(deps.store, { pk: channelLinksPartition(deps.orgId, personId) });
  return rows.flatMap((row) => {
    const parsed = ChannelLinkSchema.safeParse(bare(row));
    return parsed.success ? [parsed.data] : [];
  });
}

/** Removes a link. A person removes only a link to themselves; the answer is NOT_FOUND for anyone else's, so it does not say whether it exists. With `audit`, the removal and its audit row are one transaction. */
export async function removeChannelLink(deps: ChannelLinkDeps, actor: ActorRef, personId: string, options: { audit?: ChannelLinkAudit } = {}): Promise<ChannelLink> {
  const parsed = ChannelLinkSchema.safeParse(bare(await deps.store.get(orgChannelLinkKey(deps.orgId, actor))));
  if (!parsed.success || parsed.data.developerId !== personId) throw agentXError("NOT_FOUND", "link not found");
  const link = parsed.data;
  const outcome = await deps.store.transact([
    { kind: "delete", key: orgChannelLinkKey(deps.orgId, link.actor), condition: when.eq("developerId", link.developerId) },
    { kind: "delete", key: orgDeveloperChannelLinkKey(deps.orgId, link.developerId, link.actor) },
    { kind: "delete", key: slotKey(deps, link.developerId, link.actor) },
    ...(options.audit === undefined ? [] : [linkAudit(deps, "company.slack_unlinked", link.developerId, link.actor, options.audit, new Date(deps.now()).toISOString())]),
  ]);
  if (!outcome.applied) throw agentXError("NOT_FOUND", "link not found");
  return link;
}
