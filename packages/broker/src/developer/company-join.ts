// Who can join a company, and requests to join (auth and onboarding redesign 1209, item 23; design C1, C6, C7, C11). Sign-in table only; the sign-in Lambda makes every write here.
// What the rows are:
//   JOIN_POLICY / SETTING                a company's "who can join" (optional policy, discoverable). No row, or no policy in it: the default for the company's Slack connection.
//   JOIN_REQUEST / PERSON#<person>       one person's request to one company (what the company's owners and admins read and decide).
//   JOIN_REQUEST_BY_PERSON#<person> / COMPANY#<company>    the same row for the person (what they read and cancel). Always written and changed in the same transaction as the company's row.
//   COMPANY_JOIN_RATE#<person> / HOUR#n  tries per person per clock hour.
// Rules this file keeps (the Opus review reads these first):
//   - A request or an auto-join never makes anything but a plain member. No role is read from any input, and no input names one.
//   - Approval is by a live owner or admin of THIS company, read now and checked again inside the transaction; never the requester, and the request must be pending and unexpired inside the transaction.
//   - One company per person (Phase 3 changes it): every path that writes a membership requires no membership row for the person, in the same transaction.
//   - The Slack facts (the workspace is the company's, the person is a full member and not a guest) are the broker's to check with the company's own Slack token; here the person's own sign-in record must carry the
//     same Slack workspace and user, so a caller cannot name a Slack identity that is not the person's.
//   - Every refusal is a fixed word; nothing a caller sent is echoed. Every change commits with its audit event (an outbox row in the State table) in one transaction.
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  JOIN_ASK_TRIES_PER_HOUR, JOIN_CANCEL_COOLDOWN_MINUTES, JOIN_DECLINE_COOLDOWN_DAYS, JOIN_FOUND_TRIES_PER_HOUR, JOIN_OPEN_REQUESTS_MAX, JOIN_REQUEST_DAYS, JoinPolicySchema, defaultJoinPolicy, type JoinPolicy,
} from "@preplabsai/rovara-code-api";
import { OrgIdSchema, cleanDisplayName, companyScoped } from "@agentx/contracts";
import { membershipKey } from "../aws/company-check.js";
import { readingMembership } from "../core/membership-read.js";
import { CompanyPersonId, isUnreadableMembershipRow, type CompanySignInStore } from "./company-membership.js";
import { roleMay } from "./role-may.js";
import { change } from "../events/company-events.js";

type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
const HEX64 = /^[a-f0-9]{64}$/u;
/** Rows outlive their request by this long, so a decline's wait, a cancel's wait and the person's "answered" screen are all still there (the table's TTL removes them after). */
const KEEP_AFTER_SECONDS = 8 * 86_400;

export const joinPolicyKey = (companyId: string) => ({ pk: companyScoped(OrgIdSchema.parse(companyId), "JOIN_POLICY"), sk: "SETTING" });
export const joinRequestKey = (companyId: string, personId: string) => ({ pk: companyScoped(OrgIdSchema.parse(companyId), "JOIN_REQUEST"), sk: `PERSON#${CompanyPersonId.parse(personId)}` });
export const joinRequestByPersonKey = (personId: string, companyId: string) => ({ pk: `JOIN_REQUEST_BY_PERSON#${CompanyPersonId.parse(personId)}`, sk: `COMPANY#${OrgIdSchema.parse(companyId)}` });
export const joinRateKey = (personId: string, bucket: "ask" | "found", hour: number) => ({ pk: `COMPANY_JOIN_RATE#${CompanyPersonId.parse(personId)}`, sk: `${bucket.toUpperCase()}#${z.number().int().nonnegative().parse(hour)}` });

const Iso = z.iso.datetime();
// The shapes of a Slack workspace and user id (the same patterns as contracts' browser-ids.ts), kept here so this module names no Slack contract (tests/contract/slack-boundary.test.ts).
const TeamId = z.string().regex(/^[TE][A-Z0-9]{2,31}$/u);
const UserId = z.string().regex(/^[UW][A-Z0-9]{2,31}$/u);
export const JoinSignal = z.object({ kind: z.literal("slack"), teamId: TeamId, slackUserId: UserId }).strict();
export type JoinSignalValue = z.infer<typeof JoinSignal>;
export const JoinPolicyRecord = z.object({
  entityType: z.literal("COMPANY_JOIN_POLICY"), companyId: OrgIdSchema, policy: JoinPolicySchema.optional(), discoverable: z.boolean(), updatedAt: Iso, updatedBy: CompanyPersonId,
}).strict();
const requestFields = {
  companyId: OrgIdSchema, personId: CompanyPersonId, status: z.enum(["pending", "approved", "declined", "cancelled"]),
  requestedAt: Iso,
  /** Epoch seconds: the request waits until here (14 days). */
  validUntil: z.number().int().positive(),
  /** Epoch seconds: the earliest a new request to this company may be made. While pending, the end of the request. */
  askAgainAt: z.number().int().positive(),
  signal: JoinSignal, name: z.string().min(1).max(200), email: z.string().min(3).max(320).optional(),
  decidedAt: Iso.optional(), decidedBy: z.union([CompanyPersonId, z.literal("auto-join")]).optional(),
  /** The sign-in table's TTL attribute. */
  expiresAt: z.number().int().positive(),
};
export const JoinRequestRecord = z.object({ entityType: z.literal("COMPANY_JOIN_REQUEST"), ...requestFields }).strict();
const JoinRequestViewRecord = z.object({ entityType: z.literal("COMPANY_JOIN_REQUEST_VIEW"), ...requestFields }).strict();
export type JoinRequestRow = z.infer<typeof JoinRequestRecord>;

/** The status a reader shows: a pending request past its end is expired. */
export const effectiveJoinStatus = (row: Pick<JoinRequestRow, "status" | "validUntil">, nowSeconds: number): "pending" | "approved" | "declined" | "cancelled" | "expired" =>
  row.status === "pending" && row.validUntil <= nowSeconds ? "expired" : row.status;

/** The Slack workspace and user a person's sign-in record carries (it came from Slack's own signed token), or undefined for a person who signed in another way. */
export function slackIdentityOf(record: unknown): JoinSignalValue | undefined {
  const parsed = z.object({ provider: z.literal("slack"), subject: z.string().max(100), slackTeamId: z.string().max(40) }).passthrough().safeParse(record);
  if (!parsed.success) return undefined;
  const user = UserId.safeParse(parsed.data.subject.includes(":") ? parsed.data.subject.split(":")[1] : parsed.data.subject);
  const team = TeamId.safeParse(parsed.data.slackTeamId);
  if (!user.success || !team.success) return undefined;
  // A foreign workspace's subject is `<team>:<user>`: its team must be the record's.
  if (parsed.data.subject.includes(":") && parsed.data.subject.split(":")[0] !== team.data) return undefined;
  return { kind: "slack", teamId: team.data, slackUserId: user.data };
}

/** Whether two Slack identities are the same workspace and user. */
export const sameSignal = (a: JoinSignalValue | undefined, b: JoinSignalValue): boolean => a !== undefined && a.teamId === b.teamId && a.slackUserId === b.slackUserId;

/** A name safe to show in a sentence and to send in a Slack message: one line, no markup characters. */
export const safeJoinName = (value: unknown): string => {
  const cleaned = typeof value === "string" ? cleanDisplayName(value) : undefined;
  const plain = (cleaned ?? "").replace(/[<>&`*_~|\\]/gu, "").replace(/\s+/gu, " ").trim();
  return plain.length === 0 ? "Someone" : plain;
};

export type JoinRefusal = "not_found" | "already_member" | "membership_ended" | "closed" | "use_join" | "too_many_open" | "ask_again_later" | "rate_limited" | "forbidden" | "own_request" | "already_decided" | "expired" | "requester_gone" | "unavailable";
export type JoinReply =
  | { ok: true; request?: { companyId: string; requestedAt: string; validUntil: number; askAgainAt: number; status: "pending" | "approved" | "declined" | "cancelled" }; /** This very call made the request (not a repeat of a waiting one): the broker messages the admins only then. */ created?: true; joined?: true; outcome?: "approved" | "declined" | "policy" | "cancelled"; companyId?: string }
  | { ok: false; error: JoinRefusal; askAgainAt?: number };

const refuse = (error: JoinRefusal, askAgainAt?: number): JoinReply => ({ ok: false, error, ...(askAgainAt === undefined ? {} : { askAgainAt }) });
const unavailableWords = () => new Error("company join unavailable");
const failedCondition = (error: unknown) => error instanceof Error && (error.name === "ConditionalCheckFailedException" || (error.name === "TransactionCanceledException" && ((error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? []).some((reason) => reason.Code === "ConditionalCheckFailed")));

/** Strict read of one stored row: the keys and the row's own company and person must agree, or it is not trusted. */
function bare(item: unknown, key: { pk: string; sk: string }): unknown {
  if (item === null || typeof item !== "object") return undefined;
  const { pk, sk, ...rest } = item as Record<string, unknown>;
  return pk === key.pk && sk === key.sk ? rest : undefined;
}

export class CompanyJoinStore {
  constructor(private readonly input: { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string; now: () => number; company: CompanySignInStore }) {}
  private iso() { return new Date(this.input.now()).toISOString(); }
  private seconds() { return Math.floor(this.input.now() / 1000); }
  private async get(key: { pk: string; sk: string }): Promise<unknown> {
    const answer = await this.input.documentClient.send(new GetCommand({ TableName: this.input.tableName, Key: key, ConsistentRead: true })) as { Item?: unknown };
    if (answer.Item !== undefined && Buffer.byteLength(JSON.stringify(answer.Item)) > 409_600) throw unavailableWords();
    return answer.Item;
  }
  /** The company's setting row. Unreadable or in another company's name: a thrown refusal (fail closed). */
  async policyRow(companyId: string): Promise<z.infer<typeof JoinPolicyRecord> | undefined> {
    const key = joinPolicyKey(companyId);
    const raw = await this.get(key);
    if (raw === undefined) return undefined;
    const parsed = JoinPolicyRecord.safeParse(bare(raw, key));
    if (!parsed.success || parsed.data.companyId !== companyId) throw unavailableWords();
    return parsed.data;
  }
  /** Counted before anything else is read. A conditional increment: the try past the limit fails. */
  async tryOnce(personId: string, bucket: "ask" | "found"): Promise<boolean> {
    const hour = Math.floor(this.seconds() / 3600);
    const limit = bucket === "ask" ? JOIN_ASK_TRIES_PER_HOUR : JOIN_FOUND_TRIES_PER_HOUR;
    try {
      await this.input.documentClient.send(new UpdateCommand({ TableName: this.input.tableName, Key: joinRateKey(personId, bucket, hour),
        UpdateExpression: "SET #count = if_not_exists(#count, :zero) + :one, entityType = :entity, expiresAt = :ttl",
        ConditionExpression: "attribute_not_exists(#count) OR #count < :limit", ExpressionAttributeNames: { "#count": "count" },
        ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":entity": "COMPANY_JOIN_RATE", ":ttl": (hour + 2) * 3600, ":limit": limit } }));
      return true;
    } catch (error) { if (failedCondition(error)) return false; throw error; }
  }
  /** The person's own rows, bounded. A row that does not read, or names another person or another key, is not trusted: the whole read refuses. */
  async ownRequests(personId: string): Promise<JoinRequestRow[]> {
    const pk = `JOIN_REQUEST_BY_PERSON#${CompanyPersonId.parse(personId)}`;
    const answer = await this.input.documentClient.send(new QueryCommand({ TableName: this.input.tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, Limit: 50 })) as { Items?: unknown[]; LastEvaluatedKey?: unknown };
    if (!Array.isArray(answer.Items) || answer.Items.length > 50 || answer.LastEvaluatedKey !== undefined) throw unavailableWords();
    return answer.Items.map((item) => {
      const { pk: p, sk, ...rest } = item as Record<string, unknown>;
      const row = JoinRequestViewRecord.safeParse(rest);
      if (p !== pk || !row.success || row.data.personId !== personId || sk !== `COMPANY#${row.data.companyId}`) throw unavailableWords();
      const { entityType: _entity, ...fields } = row.data;
      void _entity;
      return { entityType: "COMPANY_JOIN_REQUEST" as const, ...fields };
    });
  }
  private async person(personId: string): Promise<{ identity: JoinSignalValue | undefined; name: string; email?: string } | undefined> {
    const raw = await readingMembership(() => this.get({ pk: `DEVELOPER#${personId}`, sk: "META" })) as Record<string, unknown> | undefined;
    const parsed = z.object({ entityType: z.literal("DEVELOPER"), revoked: z.literal(false), displayName: z.string().max(400), email: z.string().max(320).optional(), mergedInto: z.undefined().optional() }).passthrough().safeParse(raw);
    if (!parsed.success) return undefined;
    return { identity: slackIdentityOf(parsed.data), name: safeJoinName(parsed.data.displayName), ...(parsed.data.email !== undefined && z.email().safeParse(parsed.data.email).success ? { email: parsed.data.email } : {}) };
  }
  /** Who is in the way of a new membership: nobody (undefined), or the fixed refusal. A membership read that fails throws (the caller answers "unavailable"). */
  private async membershipBlocker(personId: string): Promise<JoinRefusal | undefined> {
    let row: unknown;
    try { row = await readingMembership(() => this.get(membershipKey(personId))); } catch (error) { if (isUnreadableMembershipRow(error)) return "already_member"; throw error; }
    if (row === undefined) return undefined;
    return (row as { revokedAt?: unknown }).revokedAt === undefined ? "already_member" : "membership_ended";
  }
  /** The company the person may be asked for: real, active and with no sign-in of its own (a company with SSO has its own door). */
  private async companyOpen(companyId: string): Promise<boolean> {
    return await this.input.company.companyExists(companyId) && !await this.input.company.hasOwnIssuer(companyId);
  }
  /** The policy now, and the fence that holds it to the commit: the stored row's exact value, or the row's absence. */
  private async policyNow(companyId: string, defaultPolicy: JoinPolicy): Promise<{ policy: JoinPolicy; discoverable: boolean; fence: Write }> {
    const row = await this.policyRow(companyId);
    const fence: Write = row === undefined
      ? { ConditionCheck: { TableName: this.input.tableName, Key: joinPolicyKey(companyId), ConditionExpression: "attribute_not_exists(pk)" } }
      : { ConditionCheck: { TableName: this.input.tableName, Key: joinPolicyKey(companyId), ConditionExpression: "updatedAt = :at AND discoverable = :disc" + (row.policy === undefined ? " AND attribute_not_exists(policy)" : " AND policy = :policy"),
        ExpressionAttributeValues: { ":at": row.updatedAt, ":disc": row.discoverable, ...(row.policy === undefined ? {} : { ":policy": row.policy }) } } };
    return { policy: row?.policy ?? defaultPolicy, discoverable: row?.discoverable ?? true, fence };
  }
  private noMembership(personId: string): Write {
    return { ConditionCheck: { TableName: this.input.tableName, Key: membershipKey(personId), ConditionExpression: "attribute_not_exists(pk)" } };
  }
  /** The request's two rows, changed together. `condition` guards the company's row (the person's copy follows it inside the same transaction). */
  private requestWrites(row: JoinRequestRow, condition?: { expression: string; values: Record<string, unknown>; names?: Record<string, string> }): Write[] {
    const { entityType: _entity, ...fields } = row;
    void _entity;
    return [
      { Put: { TableName: this.input.tableName, Item: { ...joinRequestKey(row.companyId, row.personId), ...row },
        ...(condition === undefined ? {} : { ConditionExpression: condition.expression, ExpressionAttributeValues: condition.values, ...(condition.names === undefined ? {} : { ExpressionAttributeNames: condition.names }) }) } },
      { Put: { TableName: this.input.tableName, Item: { ...joinRequestByPersonKey(row.personId, row.companyId), ...fields, entityType: "COMPANY_JOIN_REQUEST_VIEW" } } },
    ];
  }
  private async commit(writes: Write[]): Promise<void> {
    await this.input.documentClient.send(new TransactWriteCommand({ TransactItems: writes }));
  }

  /** What every ask and every auto-join must pass first: the hourly count, no membership, a company open to the person, the person's own Slack identity, and discovery on. Otherwise the one refusal. */
  private async entry(personId: string, companyId: string, signal: JoinSignalValue, defaultPolicy: JoinPolicy): Promise<{ refusal: JoinReply } | { who: { name: string; email?: string }; setting: { policy: JoinPolicy; discoverable: boolean; fence: Write } }> {
    if (!await this.tryOnce(personId, "ask")) return { refusal: refuse("rate_limited") };
    const blocker = await this.membershipBlocker(personId);
    if (blocker !== undefined) return { refusal: refuse(blocker) };
    const [open, who, setting] = await Promise.all([this.companyOpen(companyId), this.person(personId), this.policyNow(companyId, defaultPolicy)]);
    if (!open || who === undefined || !sameSignal(who.identity, signal) || !setting.discoverable) return { refusal: refuse("not_found") };
    return { who, setting };
  }
  /** Is this person a live owner or admin of this company, right now (the transaction checks it again)? */
  private async managesCompany(personId: string, companyId: string): Promise<boolean> {
    const actor = await this.input.company.membership(personId);
    return actor !== undefined && actor.companyId === companyId && actor.revokedAt === undefined && roleMay(actor.role, "company.join.manage");
  }
  /** The one way this module makes a member: a plain member (never another role), the person's own row and its company mirror, only if the person has no membership at all. */
  private plainMemberWrites(personId: string, companyId: string, at: string, via: "request" | "auto_join"): Write[] {
    const member = { entityType: "COMPANY_MEMBERSHIP" as const, personId, companyId, role: "member" as const, joinedAt: at, joinedVia: via };
    return [{ Put: { TableName: this.input.tableName, Item: { ...membershipKey(personId), ...member }, ConditionExpression: "attribute_not_exists(pk)" } }, this.input.company.memberMirror(member),
      // AUTH-IDENTITY #21: the person's own sign-in record is still a live person of its own. A request made before the identity was linked into another person (identity-link-offer.ts) never makes it a member.
      { ConditionCheck: { TableName: this.input.tableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConditionExpression: "attribute_exists(pk) AND revoked = :false AND attribute_not_exists(mergedInto)", ExpressionAttributeValues: { ":false": false } } }];
  }
  /** The writes of one decision: the request's new state (only if it is still the pending, unexpired one read), the actor's live membership, a plain member on approval (never otherwise), and the audit event. */
  private async decisionWrites(row: JoinRequestRow, ctx: { createdBy: string; approve: boolean; now: number; at: string }): Promise<{ refusal: JoinReply } | { writes: Write[] }> {
    const { createdBy, approve, now, at } = ctx;
    const { companyId, personId } = row;
    const next: JoinRequestRow = { ...row, status: approve ? "approved" : "declined", decidedAt: at, decidedBy: createdBy, askAgainAt: now + JOIN_DECLINE_COOLDOWN_DAYS * 86_400, expiresAt: now + KEEP_AFTER_SECONDS };
    const writes: Write[] = this.requestWrites(next, { expression: "#status = :pending AND requestedAt = :requested AND validUntil > :now", names: { "#status": "status" }, values: { ":pending": "pending", ":requested": row.requestedAt, ":now": now } });
    writes.push(this.input.company.liveMemberCheck(companyId, createdBy, false));
    if (approve) {
      const blocker = await this.membershipBlocker(personId);
      if (blocker !== undefined) return { refusal: refuse(blocker) };
      // A person whose sign-in was since linked into another person, deleted or turned off is nobody to approve (the transaction checks it again). The request is closed too, so it does not wait for a person who is gone.
      if (await this.person(personId) === undefined) return { refusal: await this.closeGone(row, { createdBy, now, at }) };
      writes.push(...this.plainMemberWrites(personId, companyId, at, "request"));
    }
    writes.push(this.input.company.eventStep({ action: approve ? "company.join_approved" : "company.join_declined", company: companyId, at, actor: createdBy, people: [personId], ...(approve ? { changes: [...change("role", "member")] } : {}) }));
    return { writes };
  }
  /**
   * Closes a pending request whose requester's sign-in is no longer live (deleted, linked into another person, or turned off): marked cancelled by the system (no `decidedBy`), with a system audit event,
   * and the refusal for the caller. Only the exact pending request read here is changed, and only in one transaction with the actor's live owner or admin membership and the requester's sign-in still gone
   * (no record, turned off, or linked into another person: the opposite of the approval's own check). A lost race (someone answered first, the actor lost the role, the sign-in came back) closes nothing.
   */
  private async closeGone(row: JoinRequestRow, ctx: { createdBy: string; now: number; at: string }): Promise<JoinReply> {
    const { createdBy, now, at } = ctx;
    const next: JoinRequestRow = { ...row, status: "cancelled", decidedAt: at, askAgainAt: now, expiresAt: now + KEEP_AFTER_SECONDS };
    try {
      await this.commit([
        ...this.requestWrites(next, { expression: "#status = :pending AND requestedAt = :requested", names: { "#status": "status" }, values: { ":pending": "pending", ":requested": row.requestedAt } }),
        this.input.company.liveMemberCheck(row.companyId, createdBy, false),
        { ConditionCheck: { TableName: this.input.tableName, Key: { pk: `DEVELOPER#${row.personId}`, sk: "META" }, ConditionExpression: "attribute_not_exists(pk) OR NOT revoked = :false OR attribute_exists(mergedInto)", ExpressionAttributeValues: { ":false": false } } },
        this.input.company.eventStep({ action: "company.join_cancelled", company: row.companyId, at, people: [row.personId] }),
      ]);
    } catch (error) { if (failedCondition(error)) return refuse("already_decided"); throw error; }
    return refuse("requester_gone");
  }
  /**
   * A person asks to join. `defaultPolicy` is what the broker says the company has with no choice made (it knows whether the Slack app is connected); the policy row decides when there is one.
   * The caller's Slack identity must be the one on the person's own sign-in record.
   */
  async request(input: { personId: string; companyId: string; signal: JoinSignalValue; defaultPolicy: JoinPolicy }): Promise<JoinReply> {
    try {
      const { personId, companyId, signal } = input;
      const entry = await this.entry(personId, companyId, signal, input.defaultPolicy);
      if ("refusal" in entry) return entry.refusal;
      const { who, setting } = entry;
      if (setting.policy === "invite_only") return refuse("closed");
      if (setting.policy === "auto_join") return refuse("use_join");
      const own = await this.ownRequests(personId);
      const now = this.seconds();
      const open3 = own.filter((row) => effectiveJoinStatus(row, now) === "pending" && row.companyId !== companyId).length;
      const same = own.find((row) => row.companyId === companyId);
      if (same !== undefined && effectiveJoinStatus(same, now) === "pending") return { ok: true, request: { companyId, requestedAt: same.requestedAt, validUntil: same.validUntil, askAgainAt: same.askAgainAt, status: "pending" } };
      if (same !== undefined && same.askAgainAt > now) return refuse("ask_again_later", same.askAgainAt);
      if (open3 >= JOIN_OPEN_REQUESTS_MAX) return refuse("too_many_open");
      const at = this.iso();
      const validUntil = now + JOIN_REQUEST_DAYS * 86_400;
      const row: JoinRequestRow = { entityType: "COMPANY_JOIN_REQUEST", companyId, personId, status: "pending", requestedAt: at, validUntil, askAgainAt: validUntil, signal, name: who.name, ...(who.email === undefined ? {} : { email: who.email }), expiresAt: validUntil + KEEP_AFTER_SECONDS };
      try {
        await this.commit([
          ...this.requestWrites(row, { expression: "attribute_not_exists(pk) OR askAgainAt <= :now", values: { ":now": now } }),
          this.noMembership(personId), setting.fence,
          // A pending request can only be made by the same live Slack identity. A direct GitHub identity cannot race this check.
          { ConditionCheck: { TableName: this.input.tableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" },
            ConditionExpression: "#provider = :slack AND revoked = :no AND attribute_not_exists(mergedInto)",
            ExpressionAttributeNames: { "#provider": "provider" }, ExpressionAttributeValues: { ":slack": "slack", ":no": false } } },
          this.input.company.eventStep({ action: "company.join_requested", company: companyId, at, actor: personId, people: [personId], changes: [...change("signal", "slack")] }),
        ]);
      } catch (error) {
        if (!failedCondition(error)) throw error;
        // A lost race (a second request at once, a membership made, the policy changed): say nothing about which; the person asks again and reads the new state.
        return refuse("unavailable");
      }
      return { ok: true, created: true, request: { companyId, requestedAt: at, validUntil, askAgainAt: validUntil, status: "pending" } };
    } catch { return refuse("unavailable"); }
  }

  /** A person joins a company that turned auto-join on: a plain member, in one transaction with the policy fence and the audit event. */
  async joinAuto(input: { personId: string; companyId: string; signal: JoinSignalValue }): Promise<JoinReply> {
    try {
      const { personId, companyId, signal } = input;
      const entry = await this.entry(personId, companyId, signal, "invite_only");
      if ("refusal" in entry) return entry.refusal;
      const { setting } = entry;
      // Auto-join is only ever a stored choice: the default is never auto-join.
      if (setting.policy !== "auto_join") return refuse("closed");
      const at = this.iso();
      const now = this.seconds();
      const earlier = (await this.ownRequests(personId)).find((row) => row.companyId === companyId && effectiveJoinStatus(row, now) === "pending");
      const settled: Write[] = earlier === undefined ? [] : this.requestWrites({ ...earlier, status: "approved", decidedAt: at, decidedBy: "auto-join", askAgainAt: now + JOIN_DECLINE_COOLDOWN_DAYS * 86_400, expiresAt: now + KEEP_AFTER_SECONDS },
        { expression: "#status = :pending AND requestedAt = :requested", names: { "#status": "status" }, values: { ":pending": "pending", ":requested": earlier.requestedAt } });
      try {
        await this.commit([
          ...this.plainMemberWrites(personId, companyId, at, "auto_join"), setting.fence, ...settled,
          this.input.company.eventStep({ action: "company.joined_auto", company: companyId, at, actor: personId, people: [personId], changes: [...change("role", "member")] }),
        ]);
      } catch (error) { if (failedCondition(error)) return refuse("unavailable"); throw error; }
      return { ok: true, joined: true, companyId };
    } catch { return refuse("unavailable"); }
  }

  /** A person takes back their own request. The same wait as after any answer, so ask, cancel, ask is not a loop. */
  async cancel(input: { personId: string; companyId: string }): Promise<JoinReply> {
    try {
      const { personId, companyId } = input;
      if (!await this.tryOnce(personId, "ask")) return refuse("rate_limited");
      const key = joinRequestKey(companyId, personId);
      const row = JoinRequestRecord.safeParse(bare(await this.get(key), key));
      if (!row.success || row.data.companyId !== companyId || row.data.personId !== personId || effectiveJoinStatus(row.data, this.seconds()) !== "pending") return refuse("not_found");
      const now = this.seconds(), at = this.iso();
      const next: JoinRequestRow = { ...row.data, status: "cancelled", decidedAt: at, askAgainAt: now + JOIN_CANCEL_COOLDOWN_MINUTES * 60, expiresAt: now + KEEP_AFTER_SECONDS };
      const writes = this.requestWrites(next, { expression: "#status = :pending AND requestedAt = :requested", names: { "#status": "status" }, values: { ":pending": "pending", ":requested": row.data.requestedAt } });
      try { await this.commit([...writes, this.input.company.eventStep({ action: "company.join_cancelled", company: companyId, at, actor: personId, people: [personId] })]); }
      catch (error) { if (failedCondition(error)) return refuse("not_found"); throw error; }
      return { ok: true, outcome: "cancelled", companyId };
    } catch { return refuse("unavailable"); }
  }

  /**
   * Commits one decision. A lost condition is an answer someone else gave, except when the requester's sign-in went between the read and the commit: then the request is closed as `closeGone` does.
   * Undefined: committed.
   */
  private async commitDecision(writes: Write[], row: JoinRequestRow, ctx: { approve: boolean; createdBy: string }): Promise<JoinReply | undefined> {
    try { await this.commit(writes); return undefined; } catch (error) {
      if (!failedCondition(error)) throw error;
      return ctx.approve && await this.person(row.personId) === undefined ? this.closeGone(row, { createdBy: ctx.createdBy, now: this.seconds(), at: this.iso() }) : refuse("already_decided");
    }
  }

  /**
   * An owner or admin of this company approves (a plain member, never another role) or declines. The actor is read now and checked again inside the transaction; the request must still be the pending, unexpired one read here;
   * the person must still have no membership. `createdBy` is the broker's live-membership read of the caller, never a body field.
   */
  async decide(input: { companyId: string; personId: string; decision: "approve" | "decline"; createdBy: string }): Promise<JoinReply> {
    try {
      const { companyId, personId, decision, createdBy } = input;
      if (createdBy === personId) return refuse("own_request");
      if (!await this.managesCompany(createdBy, companyId)) return refuse("forbidden");
      const key = joinRequestKey(companyId, personId);
      const row = JoinRequestRecord.safeParse(bare(await this.get(key), key));
      if (!row.success || row.data.companyId !== companyId || row.data.personId !== personId) return refuse("not_found");
      const now = this.seconds();
      const status = effectiveJoinStatus(row.data, now);
      if (status !== "pending") return refuse(status === "expired" ? "expired" : "already_decided");
      const at = this.iso();
      const approve = decision === "approve";
      // A company that has since gone, or that turned on a sign-in of its own (SSO), takes no one through this door: the request stays for a decline.
      if (approve && !await this.companyOpen(companyId)) return refuse("closed");
      const built = await this.decisionWrites(row.data, { createdBy, approve, now, at });
      if ("refusal" in built) return built.refusal;
      const lost = await this.commitDecision(built.writes, row.data, { approve, createdBy });
      if (lost !== undefined) return lost;
      return { ok: true, outcome: approve ? "approved" : "declined", companyId };
    } catch { return refuse("unavailable"); }
  }

  /** An owner or admin changes who can join. Either field alone is fine: the stored row keeps its other value, and a company that never chose a policy keeps following the default. */
  async setPolicy(input: { companyId: string; createdBy: string; policy?: JoinPolicy; discoverable?: boolean }): Promise<JoinReply> {
    try {
      const { companyId, createdBy } = input;
      if (input.policy === undefined && input.discoverable === undefined) return refuse("unavailable");
      if (!await this.managesCompany(createdBy, companyId)) return refuse("forbidden");
      if (!await this.input.company.companyExists(companyId)) return refuse("not_found");
      const previous = await this.policyRow(companyId);
      const at = this.iso();
      const next: z.infer<typeof JoinPolicyRecord> = JoinPolicyRecord.parse({ entityType: "COMPANY_JOIN_POLICY", companyId, discoverable: input.discoverable ?? previous?.discoverable ?? true,
        ...(input.policy ?? previous?.policy) === undefined ? {} : { policy: input.policy ?? previous?.policy }, updatedAt: at, updatedBy: createdBy });
      const guard = policyGuard(previous);
      try {
        await this.commit([
          { Put: { TableName: this.input.tableName, Item: { ...joinPolicyKey(companyId), ...next }, ...guard } },
          this.input.company.liveMemberCheck(companyId, createdBy, false),
          this.input.company.eventStep({ action: "company.join_policy_set", company: companyId, at, actor: createdBy, changes: [...change("policy", next.policy ?? null, previous?.policy ?? null), ...change("discoverable", next.discoverable, previous?.discoverable ?? true)] }),
        ]);
      } catch (error) { if (failedCondition(error)) return refuse("unavailable"); throw error; }
      return { ok: true, outcome: "policy" };
    } catch { return refuse("unavailable"); }
  }

  /** The default for a company with no stored choice (exposed so the broker and the tests say one thing). */
  static defaultPolicy(slackConnected: boolean): JoinPolicy { return defaultJoinPolicy(slackConnected); }
}

/** The condition a policy save writes under: no row yet, or the very row that was read (a second save at once loses). */
const policyGuard = (previous: { updatedAt: string } | undefined) => previous === undefined ? { ConditionExpression: "attribute_not_exists(pk)" }
  : { ConditionExpression: "updatedAt = :previous", ExpressionAttributeValues: { ":previous": previous.updatedAt } };

/** The company's requests, as the broker reads them to show an owner or admin: bounded, each row strictly the company's own. */
export async function readCompanyJoinRequests(client: { send(command: unknown): Promise<unknown> }, tableName: string, companyId: string): Promise<JoinRequestRow[]> {
  const pk = joinRequestKey(companyId, "0".repeat(64)).pk;
  const answer = await client.send(new QueryCommand({ TableName: tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, Limit: 200 })) as { Items?: unknown[] };
  if (!Array.isArray(answer.Items) || answer.Items.length > 200 || Buffer.byteLength(JSON.stringify(answer)) > 1_100_000) throw unavailableWords();
  return answer.Items.map((item) => {
    const { pk: p, sk, ...rest } = item as Record<string, unknown>;
    const row = JoinRequestRecord.safeParse(rest);
    if (p !== pk || !row.success || row.data.companyId !== companyId || sk !== `PERSON#${row.data.personId}`) throw unavailableWords();
    return row.data;
  });
}
export const isJoinPersonId = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);
