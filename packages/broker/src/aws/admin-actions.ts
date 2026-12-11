// packages/broker/src/aws/admin-actions.ts
// Spec 025 E8, E9, E19: the admin actions 25e's change tools apply that no admin command had. Each
// is called only by a confirmed change (Task 7) or by the CLI's own change path (Tasks 14, 15).
import { readingMembership } from "../core/membership-read.js";
import type { CompanyInviteRegistry, SignInClientRegistry } from "./developer-routes.js";
import type { CompanyImportRegistry } from "./company-import-forwarding.js";
import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { type DeveloperSignInMethod, SLACK_OIDC_ISSUER, SlackUserIdSchema, agentXError, type EndDeveloperSessionsRequest, type EndDeveloperSessionsResponse } from "@agentx/contracts";
import { MAX_PER_ORGANIZATION, MAX_PER_PERSON, WORKSPACE_LIMITS_KEY, isWholeLimit } from "../developer/limits.js";
import { emailIndexKey } from "../developer/store.js";
import { profileAvatarUrl, profileDisplayName } from "../developer/github-profile.js";
import { ownerKeyForSubject } from "./lambda.js";
import { membershipKey, ownPartitionRow, resolveCompany, type CompanyMembershipReader } from "./company-check.js";
import { grantKeyFor, projectMemberRowKeyFor, projectMembersPkFor, requireNamedCompany } from "./company-layout.js";
import { OrgIdSchema, companyScoped, type AuditEvent } from "@agentx/contracts";
import { rawOutboxPut } from "../events/outbox-put.js";
import { stageAuditOf } from "../plugins/audit-sink/document/sink.js";

export interface AdminActionDependencies {
  documentClient: { send(command: unknown): Promise<unknown> };
  tableName: string;
  /** The sign-in table; absent where developer sign-in is not set up. */
  signInTableName?: string;
  slackTeamId?: string;
  limitDefaults: { member: number; organization: number };
  endDeveloperSessions?: (request: EndDeveloperSessionsRequest) => Promise<EndDeveloperSessionsResponse>;
  /** Spec 063: the sign-in clients' registry; absent where developer sign-in is not set up. */
  signInClients?: SignInClientRegistry;
  companies?: CompanyMembershipReader;
  /** DEC 254a: the install's invite codes and self-serve switch, through the sign-in Lambda; absent without the company layer. */
  companyInvites?: CompanyInviteRegistry;
  /** DEC 254b (b): the operator's company import from the install's old layout, through the sign-in Lambda; with the company layer on or off. */
  companyImport?: CompanyImportRegistry;
  now(): number;
}
export interface ResolvedDeveloper {
  developerId: string;
  via: "id" | "slack" | "email";
  slackUserId?: string;
  /** `avatarUrl`: a GitHub person's picture (DEC 254p (a)); built from their id, never taken from a stored or provided address. */
  profile?: { displayName: string; provider: DeveloperSignInMethod; slackUserId?: string; sessionsEndedAt?: string; avatarUrl?: string };
}

const HEX64 = /^[a-f0-9]{64}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
// Never the email itself: an error can reach a log, a tool result or a Slack post.
const EMAIL_NOT_SIGNED_IN = "nobody has signed in to Rovara with that email yet; name them by Slack user ID, or ask them to sign in first";
const conditional = (error: unknown) => error instanceof Error && error.name === "ConditionalCheckFailedException";
const normalEmail = (email: string) => email.trim().toLowerCase();

/** FR-008: a Slack sign-in's developer ID, so a grant can come before the first sign-in (E8). */
export function developerIdForSlackUser(userId: string): string {
  return ownerKeyForSubject(SLACK_OIDC_ISSUER, userId);
}

async function signInItem(deps: AdminActionDependencies, key: { pk: string; sk: string }): Promise<Record<string, unknown> | undefined> {
  if (deps.signInTableName === undefined) return undefined;
  const response = await deps.documentClient.send(new GetCommand({ TableName: deps.signInTableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> };
  return response.Item;
}

function profileFrom(item: Record<string, unknown> | undefined): ResolvedDeveloper["profile"] {
  if (item === undefined || typeof item.displayName !== "string" || (item.provider !== "slack" && item.provider !== "oidc" && item.provider !== "github")) return undefined;
  // DEC 254p (a): a GitHub person is named and pictured like a Slack person; the name is untrusted text (github-profile.ts), a Slack or company sign-in name is as stored.
  const avatarUrl = profileAvatarUrl(item);
  return {
    displayName: profileDisplayName(item) ?? item.displayName, provider: item.provider,
    ...(typeof item.slackUserId === "string" ? { slackUserId: item.slackUserId } : {}),
    ...(typeof item.sessionsEndedAt === "string" ? { sessionsEndedAt: item.sessionsEndedAt } : {}),
    ...(avatarUrl === undefined ? {} : { avatarUrl }),
  };
}

const developerItem = (deps: AdminActionDependencies, developerId: string) => signInItem(deps, { pk: `DEVELOPER#${developerId}`, sk: "META" });

export async function resolveDeveloper(deps: AdminActionDependencies, reference: string, companyId?: string): Promise<ResolvedDeveloper> {
  const read = async (): Promise<ResolvedDeveloper> => {
  const value = reference.trim();
  if (HEX64.test(value)) {
    const profile = profileFrom(await developerItem(deps, value));
    return { developerId: value, via: "id", ...(profile === undefined ? {} : { profile }) };
  }
  if (SlackUserIdSchema.safeParse(value).success) {
    const developerId = developerIdForSlackUser(value);
    const profile = profileFrom(await developerItem(deps, developerId));
    return { developerId, via: "slack", slackUserId: value, ...(profile === undefined ? {} : { profile }) };
  }
  if (EMAIL.test(value)) {
    const indexed = await signInItem(deps, emailIndexKey(value, companyId));
    if (companyId !== undefined && !z.object({ entityType: z.literal("DEVELOPER_EMAIL"), developerId: z.string().regex(HEX64), updatedAt: z.iso.datetime() }).safeParse(indexed).success) throw agentXError("NOT_FOUND", EMAIL_NOT_SIGNED_IN);
    // Q4: an email names only someone who signed in with it (from this release on).
    if (typeof indexed?.developerId !== "string" || !HEX64.test(indexed.developerId)) throw agentXError("NOT_FOUND", EMAIL_NOT_SIGNED_IN);
    const item = await developerItem(deps, indexed.developerId);
    // The index is never cleaned when a verified email changes, so an old entry still points at its
    // developer: it names them only while their record still holds that email.
    if (typeof item?.email !== "string" || normalEmail(item.email) !== normalEmail(value)) throw agentXError("NOT_FOUND", EMAIL_NOT_SIGNED_IN);
    const profile = profileFrom(item);
    return { developerId: indexed.developerId, via: "email", ...(profile === undefined ? {} : { profile }) };
  }
  throw agentXError("CONFIG_INVALID", "developer must be a developer ID, an email or a Slack user ID such as U0123456789");
  };
  if (companyId === undefined) return read();
  try {
    if (!OrgIdSchema.safeParse(companyId).success) throw new Error("unreadable company");
    const person = await read();
    if (await resolveCompany(deps.companies, person.developerId) !== companyId) throw new Error("no such person");
    return person;
  } catch { throw agentXError("NOT_FOUND", EMAIL_NOT_SIGNED_IN); }
}

/**
 * The membership row's role, and when it was granted (null for a row without that, such as an administrator's). The grant lives in the company's own partition
 * (`ORG#<company>#MEMBER#<person>` / `PROJECT#<name>`, company-layout.ts); a row there that names another company, or whose keys or project name disagree, is none.
 * #1650: a missing or built-in company is refused.
 */
export async function projectGrant(deps: Pick<AdminActionDependencies, "documentClient" | "tableName">, project: string, developerId: string, companyId: string): Promise<{ role: "developer" | "administrator"; grantedAt: string | null } | undefined> {
  const company = requireNamedCompany(companyId);
  const key = grantKeyFor(company, developerId, project);
  // A grant read that throws is "the read failed" (a retryable 503, membership-read.ts), never "no grant".
  const response = await readingMembership(() => deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: key, ConsistentRead: true }))) as { Item?: Record<string, unknown> & { role?: unknown; grantedAt?: unknown } };
  const row = response.Item;
  if (row === undefined || row.pk !== key.pk || row.sk !== key.sk || !ownPartitionRow(row, company) || (Object.hasOwn(row, "projectName") && row.projectName !== project)) return undefined;
  const role = response.Item?.role;
  if (role !== "developer" && role !== "administrator") return undefined;
  return { role, grantedAt: typeof response.Item?.grantedAt === "string" ? response.Item.grantedAt : null };
}

/**
 * Spec 065: the project's side of a grant, so a project's members can be listed (memberships are keyed by person). Written
 * and removed in the same transaction as the membership row. It lives in the company's own partition (company-layout.ts).
 */
export function projectMemberKey(project: string, developerId: string, companyId: string): { pk: string; sk: string } {
  return projectMemberRowKeyFor(companyId, project, developerId);
}

/** A transaction's condition failed (or a single write's): the row was not as the write needed it. */
function conditionFailed(error: unknown): boolean {
  if (conditional(error)) return true;
  const reasons = (error as { name?: unknown; CancellationReasons?: Array<{ Code?: unknown } | undefined> }).CancellationReasons;
  // A competing transaction on the same rows cancels this one with TransactionConflict: that, too, is "the rows were not as the write needed them".
  return (error as { name?: unknown }).name === "TransactionCanceledException" && (reasons ?? []).some((reason) => reason?.Code === "ConditionalCheckFailed" || reason?.Code === "TransactionConflict");
}

/** Spec 065: a project's members as its side of each grant records them, oldest first. */
/** The company's members are read from its own partition only, and a row there that names another company is never listed. */
export async function listProjectMembers(deps: AdminActionDependencies, project: string, companyId: string): Promise<Array<{ developerId: string; role: "administrator" | "developer"; grantedAt: string | null }>> {
  const members: Array<{ developerId: string; role: "administrator" | "developer"; grantedAt: string | null }> = [];
  const company = requireNamedCompany(companyId);
  const pk = projectMembersPkFor(company, project);
  let start: Record<string, unknown> | undefined;
  do {
    const page = await deps.documentClient.send(new QueryCommand({
      TableName: deps.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :developer)",
      ExpressionAttributeValues: { ":pk": pk, ":developer": "DEVELOPER#" }, ConsistentRead: true,
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
    })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    for (const item of page.Items ?? []) {
      const developerId = typeof item.sk === "string" ? item.sk.slice("DEVELOPER#".length) : "";
      if (developerId === "" || (item.role !== "administrator" && item.role !== "developer")) continue;
      if (item.pk !== pk || !ownPartitionRow(item, company)) continue;
      members.push({ developerId, role: item.role, grantedAt: typeof item.grantedAt === "string" ? item.grantedAt : null });
    }
    start = page.LastEvaluatedKey;
  } while (start !== undefined);
  return members.sort((a, b) => (a.grantedAt ?? "").localeCompare(b.grantedAt ?? ""));
}

/** FR-013.1: a `developer` ProjectMembership row. An administrator row for the same key is kept as it is. */
/** `companyId` is the company the grant is made in (the caller's LIVE membership): the grant and its reverse row go to its own partition. */
export async function grantProjectAccess(deps: AdminActionDependencies, admin: { issuer: string; subject: string }, project: string, developerId: string, companyId: string): Promise<{ granted: true; already: boolean }> {
  const current = await projectGrant(deps, project, developerId, companyId);
  if (current?.role === "administrator") throw agentXError("CONFIG_INVALID", `that developer already administers ${project}, so there is nothing to grant`);
  if (current?.role === "developer") return { granted: true, already: true };
  const grantedAt = new Date(deps.now()).toISOString();
  try {
    await deps.documentClient.send(new TransactWriteCommand({ TransactItems: [
      { Put: {
        TableName: deps.tableName,
        Item: { ...grantKeyFor(companyId, developerId, project), entityType: "MEMBERSHIP", ownerKey: developerId, projectName: project, role: "developer",
          grantId: randomUUID(), grantedBy: admin, grantedAt },
        ConditionExpression: "attribute_not_exists(pk)",
      } },
      { Put: { TableName: deps.tableName, Item: { ...projectMemberKey(project, developerId, companyId), entityType: "PROJECT_MEMBER", role: "developer", grantedAt } } },
    ] }));
  } catch (error) {
    if (!conditionFailed(error)) throw error;
    // A row appeared between the read and the write: say what it is rather than assume.
    const raced = await projectGrant(deps, project, developerId, companyId);
    if (raced?.role === "administrator") throw agentXError("CONFIG_INVALID", `that developer already administers ${project}, so there is nothing to grant`);
    return { granted: true, already: true };
  }
  return { granted: true, already: false };
}

/** The words a project role is shown by on the wire (`projectMemberRoleOf` in the contracts): the stored `administrator` grant is a maintainer, `developer` a contributor. */
export type ProjectRoleWord = "contributor" | "maintainer";
const GRANT_OF_WORD: Readonly<Record<ProjectRoleWord, "administrator" | "developer">> = { maintainer: "administrator", contributor: "developer" };
const WORD_OF_GRANT: Readonly<Record<"administrator" | "developer", ProjectRoleWord>> = { administrator: "maintainer", developer: "contributor" };
/** A project always keeps one maintainer: said in fixed words, never with a name. */
export const LAST_MAINTAINER_WORDS = "A project needs at least one maintainer. Make someone else a maintainer first.";

export interface ProjectRoleChange { from: ProjectRoleWord | "none"; to: ProjectRoleWord }
export type ProjectRoleResult = ({ outcome: "granted" | "promoted" | "demoted" } & ProjectRoleChange) | { outcome: "already_member"; role: ProjectRoleWord };

/**
 * Sets a person's role on a project (a maintainer is exactly the project administrator grant, `projectMemberRoleOf`): a new grant at either role, a contributor raised to maintainer, a maintainer lowered to contributor.
 * The caller has already checked that the person asking may change members. `audit` names the audit event of the change once every refusal is past: it is staged in the SAME transaction as the grant rows, so a change is never made without its record
 * and a record is never left for a change that was not made.
 * A maintainer is lowered only when another maintainer stays: the project's maintainers are counted from the project's side of each grant. Both rows of a grant change in one transaction, conditioned on the role they were read at.
 */
export async function setProjectMemberRole(deps: AdminActionDependencies, admin: { issuer: string; subject: string }, project: string, developerId: string, companyId: string, role: ProjectRoleWord, audit: (change: ProjectRoleChange) => AuditEvent): Promise<ProjectRoleResult> {
  const current = await projectGrant(deps, project, developerId, companyId);
  const from: ProjectRoleChange["from"] = current === undefined ? "none" : WORD_OF_GRANT[current.role];
  if (from === role) return { outcome: "already_member", role };
  const keeper = from === "maintainer" ? await requireAnotherMaintainer(deps, project, developerId, companyId) : undefined;
  const record = rawOutboxPut(deps.tableName, stageAuditOf(audit({ from, to: role })));
  const now = new Date(deps.now()).toISOString();
  try {
    await deps.documentClient.send(new TransactWriteCommand({ TransactItems: current === undefined ? newGrantItems(deps, admin, project, developerId, companyId, role, now, record) : roleChangeItems(deps, admin, project, developerId, companyId, current.role, role, now, record, keeper) }));
  } catch (error) {
    if (!conditionFailed(error)) throw error;
    // Someone changed this grant between the read and the write: say so rather than guess which of the two won.
    throw agentXError("CHANGE_STALE", "This person's role changed while you were changing it. Reload and try again.");
  }
  return { outcome: current === undefined ? "granted" : role === "maintainer" ? "promoted" : "demoted", from, to: role };
}

type RawPut = ReturnType<typeof rawOutboxPut>;

/**
 * A maintainer is lowered only while another LIVE one stays: the project's other maintainers, counted from the project's side of each grant, who are still members of this company (a grant outlives the person who left). Returns one such person, whom
 * the write itself then holds in place (see `roleChangeItems`): a plain count could be out of date by the time the write runs.
 */
async function requireAnotherMaintainer(deps: AdminActionDependencies, project: string, developerId: string, companyId: string): Promise<string> {
  const others = (await listProjectMembers(deps, project, companyId)).filter((member) => member.role === "administrator" && member.developerId !== developerId);
  for (const other of others) {
    const live = deps.companies?.membershipOf === undefined ? true : (await deps.companies.membershipOf(other.developerId))?.companyId === companyId;
    if (live) return other.developerId;
  }
  throw agentXError("CONFIG_INVALID", LAST_MAINTAINER_WORDS);
}

/** A person with no grant gets both rows of one, at the role asked, and the audit record, in one transaction. */
function newGrantItems(deps: AdminActionDependencies, admin: { issuer: string; subject: string }, project: string, developerId: string, companyId: string, role: ProjectRoleWord, now: string, record: RawPut) {
  const stored = GRANT_OF_WORD[role];
  return [
    { Put: { TableName: deps.tableName, Item: { ...grantKeyFor(companyId, developerId, project), entityType: "MEMBERSHIP", ownerKey: developerId, projectName: project, role: stored, grantId: randomUUID(), grantedBy: admin, grantedAt: now }, ConditionExpression: "attribute_not_exists(pk)" } },
    { Put: { TableName: deps.tableName, Item: { ...projectMemberKey(project, developerId, companyId), entityType: "PROJECT_MEMBER", role: stored, grantedAt: now } } },
    record,
  ];
}

/**
 * A person with a grant has the role on both rows changed, each conditioned on the role it was read at, and the audit record, in one transaction. When a maintainer is lowered, `keeper` (another live maintainer) is held by condition checks in the SAME
 * transaction: their project-side row must still say maintainer and, where the sign-in table is known, their company membership must still be live. Two maintainers lowering each other then cannot both commit: the second sees the first's change, or DynamoDB
 * cancels it as a conflict.
 */
function roleChangeItems(deps: AdminActionDependencies, admin: { issuer: string; subject: string }, project: string, developerId: string, companyId: string, was: "administrator" | "developer", role: ProjectRoleWord, now: string, record: RawPut, keeper?: string) {
  const change = { UpdateExpression: "SET #role = :to, roleChangedAt = :at, roleChangedBy = :by", ConditionExpression: "#role = :from", ExpressionAttributeNames: { "#role": "role" }, ExpressionAttributeValues: { ":to": GRANT_OF_WORD[role], ":from": was, ":at": now, ":by": admin } };
  const held = keeper === undefined ? [] : [
    { ConditionCheck: { TableName: deps.tableName, Key: projectMemberKey(project, keeper, companyId), ConditionExpression: "#role = :administrator", ExpressionAttributeNames: { "#role": "role" }, ExpressionAttributeValues: { ":administrator": "administrator" } } },
    ...(deps.signInTableName === undefined || deps.companies === undefined ? [] : [{ ConditionCheck: { TableName: deps.signInTableName, Key: membershipKey(keeper), ConditionExpression: "companyId = :company AND attribute_not_exists(revokedAt)", ExpressionAttributeValues: { ":company": companyId } } }]),
  ];
  return [
    { Update: { TableName: deps.tableName, Key: grantKeyFor(companyId, developerId, project), ...change } },
    { Update: { TableName: deps.tableName, Key: projectMemberKey(project, developerId, companyId), ...change } },
    ...held,
    record,
  ];
}

/** The most people the "who can I add" list holds, and the most member rows one read looks at. */
export const PROJECT_CANDIDATES_MAX = 200;
const CANDIDATE_ROWS_MAX = 1_000;
const CANDIDATE_NAME_BATCH = 10;

/**
 * The people a project maintainer may add: the company's live plain members (an owner or admin already has full access, so they are never listed) who hold no grant on the project, with the name each signed in under, by
 * name. Read from the company's own member list in the sign-in table (one partition, never another company's), at most `PROJECT_CANDIDATES_MAX` of them; `complete` is false when the list was cut (too many people, or
 * more member rows than one read looks at), never a guess that nobody else is left. Absent without the sign-in table (nobody can be named).
 */
export async function listProjectCandidates(deps: AdminActionDependencies, project: string, companyId: string): Promise<{ candidates: Array<{ developerId: string; name: string }>; complete: boolean } | undefined> {
  if (deps.signInTableName === undefined) return undefined;
  const company = requireNamedCompany(companyId);
  const onProject = new Set((await listProjectMembers(deps, project, company)).map((member) => member.developerId));
  const eligible = await plainMemberIds(deps, deps.signInTableName, company, onProject);
  const named = await namedCandidates(deps, eligible.ids.slice(0, PROJECT_CANDIDATES_MAX));
  return { candidates: named.sort((a, b) => a.name.localeCompare(b.name, "en") || a.developerId.localeCompare(b.developerId)), complete: eligible.complete && eligible.ids.length <= PROJECT_CANDIDATES_MAX };
}

/** The ids of the company's live plain members who are not in `except`, read from the company's own member list; `complete` is false when the read stopped at its row limit. */
async function plainMemberIds(deps: AdminActionDependencies, table: string, company: string, except: ReadonlySet<string>): Promise<{ ids: string[]; complete: boolean }> {
  const pk = companyScoped(company, "MEMBERS");
  const ids: string[] = [];
  let start: Record<string, unknown> | undefined;
  let rows = 0;
  do {
    const page = await deps.documentClient.send(new QueryCommand({
      TableName: table, KeyConditionExpression: "pk = :pk AND begins_with(sk, :member)", ExpressionAttributeValues: { ":pk": pk, ":member": "MEMBER#" }, ConsistentRead: true,
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
    })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    for (const item of page.Items ?? []) {
      rows += 1;
      const personId = item.personId;
      const own = item.pk === pk && item.entityType === "COMPANY_MEMBER_VIEW" && item.companyId === company && typeof personId === "string" && item.sk === `MEMBER#${personId}`;
      if (own && item.role === "member" && item.revokedAt === undefined && !except.has(personId)) ids.push(personId);
    }
    start = page.LastEvaluatedKey;
    if (start !== undefined && rows >= CANDIDATE_ROWS_MAX) return { ids, complete: false };
  } while (start !== undefined);
  return { ids, complete: true };
}

/** Each person with the name they signed in under (a person with no readable name, or who was removed, is left out), a few at a time. */
async function namedCandidates(deps: AdminActionDependencies, ids: readonly string[]): Promise<Array<{ developerId: string; name: string }>> {
  const named: Array<{ developerId: string; name: string }> = [];
  for (let at = 0; at < ids.length; at += CANDIDATE_NAME_BATCH) {
    const names = await Promise.all(ids.slice(at, at + CANDIDATE_NAME_BATCH).map(async (developerId) => {
      const record = await signInItem(deps, { pk: `DEVELOPER#${developerId}`, sk: "META" });
      const name = record === undefined || record.revoked === true ? undefined : profileDisplayName(record);
      return name === undefined ? undefined : { developerId, name };
    }));
    for (const one of names) if (one !== undefined) named.push(one);
  }
  return named;
}

/** Revoked where the grant lives for `companyId` (the caller's LIVE membership): the company's own partition. */
export async function revokeProjectAccess(deps: Pick<AdminActionDependencies, "documentClient" | "tableName">, project: string, developerId: string, companyId: string): Promise<{ revoked: boolean }> {
  const revokeAt = async (company: string): Promise<boolean> => {
    try {
      await deps.documentClient.send(new TransactWriteCommand({ TransactItems: [
        { Delete: {
          TableName: deps.tableName,
          Key: grantKeyFor(company, developerId, project),
          // Only a grant: an administrator row is never removed by revoking a developer's access.
          ConditionExpression: "#role = :developer",
          ExpressionAttributeNames: { "#role": "role" },
          ExpressionAttributeValues: { ":developer": "developer" },
        } },
        { Delete: { TableName: deps.tableName, Key: projectMemberKey(project, developerId, company) } },
      ] }));
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  };
  return { revoked: await revokeAt(requireNamedCompany(companyId)) };
}

/** E19, FR-053: the setting the broker reads at each workspace creation. */
/** `via` (#216): how the change was confirmed, kept so a change planned before it can say how the limits changed. */
export async function setWorkspaceLimits(deps: AdminActionDependencies, admin: { issuer: string; subject: string }, limits: { perPerson: number; perOrganization: number }, via?: string): Promise<{ perPerson: number; perOrganization: number; updatedAt: string }> {
  // The bounds readWorkspaceLimits accepts, so a written setting is never one the broker ignores.
  if (!isWholeLimit(limits.perPerson, MAX_PER_PERSON)) throw agentXError("CONFIG_INVALID", `the per-person limit must be a whole number from 1 to ${MAX_PER_PERSON}`);
  if (!isWholeLimit(limits.perOrganization, MAX_PER_ORGANIZATION)) throw agentXError("CONFIG_INVALID", `the organization limit must be a whole number from 1 to ${MAX_PER_ORGANIZATION}`);
  if (limits.perPerson > limits.perOrganization) throw agentXError("CONFIG_INVALID", `the per-person limit (${limits.perPerson}) cannot be more than the organization limit (${limits.perOrganization})`);
  const updatedAt = new Date(deps.now()).toISOString();
  await deps.documentClient.send(new PutCommand({
    TableName: deps.tableName,
    Item: { ...WORKSPACE_LIMITS_KEY, entityType: "SETTING", perPerson: limits.perPerson, perOrganization: limits.perOrganization, updatedBy: admin, ...(via === undefined ? {} : { via }), updatedAt },
  }));
  return { perPerson: limits.perPerson, perOrganization: limits.perOrganization, updatedAt };
}

export async function endSessions(deps: AdminActionDependencies, developerId: string): Promise<{ endedAt: string }> {
  if (deps.endDeveloperSessions === undefined) throw agentXError("NOT_FOUND", "developer sign-in is not set up in this deployment, so there is no sign-in to end");
  const endedAt = new Date(deps.now()).toISOString();
  const answer = await deps.endDeveloperSessions({ kind: "end-developer-sessions", developerId, at: endedAt });
  if (answer.ok) return { endedAt };
  if (answer.error === "not_found") throw agentXError("NOT_FOUND", "that developer has never signed in, so there is no sign-in to end");
  throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not reach its sign-in service; try again");
}
