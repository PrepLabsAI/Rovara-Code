// DEC 254a: operator invite codes, the self-serve switch, and DEC 253z's self-serve company create. Sign-in table only;
// the sign-in Lambda makes every write here. A code is stored only as its SHA-256 (the CLI makes the code and sends the
// hash); no row, answer or log line ever holds the code. Every write commits with its audit row in one transaction.
import { readingMembership } from "../core/membership-read.js";
import { createHash, randomUUID } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { CompanySelfServeNameSchema, CompanyInviteCodeHashSchema, CompanyInviteCodeIdSchema, CompanyInviteExpiryHoursSchema, OrgIdSchema, companyInviteCodeId, type CompanyInviteList, type CompanyInviteView } from "@agentx/contracts";
import { membershipKey } from "../aws/company-check.js";
import { CompanyPersonId, CompanyRecord, companyKey, generateCompanyId, type CompanySignInStore } from "./company-membership.js";
import { CompanyJoinStore, effectiveJoinStatus } from "./company-join.js";
import { sessionBindingOf } from "./session-binding.js";
import { sessionRowKey } from "./identity-link-offer.js";
import { signupSession, type SignupChecks } from "./github-signup.js";

export const PUBLIC_SIGNUP_KEY = { pk: "COMPANY_SELF_SERVE", sk: "PUBLIC_SIGNUP_V1" };
export const signupClaimKey = (personId: string) => ({ pk: `PUBLIC_SIGNUP#${CompanyPersonId.parse(personId)}`, sk: "CLAIM" });
const nameHash = (name: string) => createHash("sha256").update(name).digest("hex");
const PublicSetting = z.object({ entityType: z.literal("PUBLIC_SIGNUP_SETTING"), open: z.boolean(), updatedAt: z.iso.datetime(), policy: z.literal(1) }).strict();
const SignupClaim = z.object({ entityType: z.literal("PUBLIC_SIGNUP_CLAIM"), companyId: z.string().regex(/^org_plg1[a-z0-9]{16}$/), personId: CompanyPersonId,
  requestId: z.uuid(), nameHash: z.string().regex(/^[a-f0-9]{64}$/), policy: z.literal(1), mode: z.literal("github"), initialFunding: z.literal("pending"), createdAt: z.iso.datetime() }).strict();
const DeclinedLink = z.object({ entityType: z.literal("IDENTITY_LINK_SESSION"), developerId: CompanyPersonId, declinedAt: z.iso.datetime(), activeLinkId: z.undefined().optional(), finishedAt: z.undefined().optional() });
type GithubCreation = { kind: "company-github-create"; personId: string; sessionId: string; name: string; requestId: string };
type GithubCheck = { kind: "company-github-check"; personId: string; sessionId: string };

type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
/** One partition for every code, so the operator's list is one bounded query. */
export const INVITE_CODES_PK = "COMPANY_INVITE_CODES";
export const companyInviteKey = (codeHash: string) => ({ pk: INVITE_CODES_PK, sk: `CODE#${CompanyInviteCodeHashSchema.parse(codeHash)}` });
/** The install-level audit partition: one row per create, revoke, use and switch change. */
export const INVITE_LOG_PK = "COMPANY_INVITE_LOG";
/** The operator's self-serve switch. Absent: open (DEC 253z, self-serve now). */
export const SELF_SERVE_KEY = { pk: "COMPANY_SELF_SERVE", sk: "SETTING" } as const;
/** Per-person tries at self-serve create, per clock hour. `expiresAt` is the sign-in table's TTL attribute. */
export const selfCreateRateKey = (personId: string, hour: number) => ({ pk: `COMPANY_SELF_CREATE_RATE#${CompanyPersonId.parse(personId)}`, sk: `HOUR#${z.number().int().nonnegative().parse(hour)}` });
/** Tries per person per hour, counted before any code is read. The broker's request adapter exposes no source IP, so there is no per-IP counter. */
export const SELF_CREATE_TRIES_PER_HOUR = 5;

const Actor = z.union([z.literal("operator"), CompanyPersonId]);
export const CompanyInviteRecord = z.object({
  entityType: z.literal("COMPANY_INVITE_CODE"), status: z.enum(["live", "used", "revoked"]),
  expiresAt: z.number().int().positive(), createdAt: z.iso.datetime(), createdBy: Actor,
  usedBy: CompanyPersonId.optional(), usedAt: z.iso.datetime().optional(), companyId: OrgIdSchema.optional(),
  revokedAt: z.iso.datetime().optional(), revokedBy: Actor.optional(),
}).strict();
type InviteRecord = z.infer<typeof CompanyInviteRecord>;
const SelfServeRecord = z.object({ entityType: z.literal("COMPANY_SELF_SERVE_SETTING"), open: z.boolean(), updatedAt: z.iso.datetime(), updatedBy: Actor }).strict();

export type SelfCreateResult = { ok: true; companyId: string; companyName: string } | { ok: false; error: "refused" | "already_member" | "conflict" | "rate_limited" | "unavailable" };
const unavailable = () => new Error("company invites unavailable");
const conditional = (error: unknown) => error instanceof Error && (error.name === "ConditionalCheckFailedException" || error.name === "TransactionCanceledException");
// A conflict or service failure is retryable, even if another item in the same transaction failed a condition.
function conditionLost(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ConditionalCheckFailedException") return true;
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  return error.name === "TransactionCanceledException" && Array.isArray(reasons)
    && reasons.some((item) => item.Code === "ConditionalCheckFailed")
    && reasons.every((item) => item.Code === "None" || item.Code === "ConditionalCheckFailed");
}
const strip = (item: unknown, key: { pk: string; sk: string }): unknown => {
  if (item === null || typeof item !== "object") return item;
  const { pk, sk, ...rest } = item as Record<string, unknown>;
  return pk === key.pk && sk === key.sk ? rest : undefined;
};

export class CompanyInviteStore {
  /**
   * `selfServeAllowed`: always given. False: every create is the uniform refusal, whatever the stored setting says. #1614: the deployment passes true (there is no stack switch
   * any more), so the stored self-serve setting decides, behind an operator's invite code.
   */
  constructor(private readonly input: { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string; now: () => number; company: CompanySignInStore; selfServeAllowed: boolean; publicSignup?: boolean; newCompanyId?: () => string }) {}
  private iso() { return new Date(this.input.now()).toISOString(); }
  private seconds() { return Math.floor(this.input.now() / 1000); }
  private async get(key: { pk: string; sk: string }): Promise<unknown> {
    const answer = await this.input.documentClient.send(new GetCommand({ TableName: this.input.tableName, Key: key, ConsistentRead: true })) as { Item?: unknown };
    if (answer.Item !== undefined && Buffer.byteLength(JSON.stringify(answer.Item)) > 409_600) throw unavailable();
    return answer.Item;
  }
  private audit(event: "company-invite-create" | "company-invite-revoke" | "company-invite-use" | "company-self-serve-set" | "company-public-signup-set" | "company-github-create", fields: { mode?: "github" | "invite"; policy?: 1; codeId?: string; createdBy: string; companyId?: string; personId?: string; open?: boolean }): Write {
    return { Put: { TableName: this.input.tableName, ConditionExpression: "attribute_not_exists(pk)",
      Item: { pk: INVITE_LOG_PK, sk: `${this.iso()}#${randomUUID()}`, entityType: "COMPANY_INVITE_LOG", event, at: this.iso(), ...fields } } };
  }
  private async commit(writes: Write[]): Promise<void> {
    await this.input.documentClient.send(new TransactWriteCommand({ TransactItems: writes }));
  }

  /** A new live code, stored by hash. A hash already stored (a repeat or a clash) is refused, never overwritten. */
  async create(codeHash: string, hours: number, createdBy: string = "operator"): Promise<string> {
    const hash = CompanyInviteCodeHashSchema.parse(codeHash);
    const record: InviteRecord = CompanyInviteRecord.parse({ entityType: "COMPANY_INVITE_CODE", status: "live", expiresAt: this.seconds() + CompanyInviteExpiryHoursSchema.parse(hours) * 3600, createdAt: this.iso(), createdBy: Actor.parse(createdBy) });
    const codeId = companyInviteCodeId(hash);
    await this.commit([
      { Put: { TableName: this.input.tableName, Item: { ...companyInviteKey(hash), ...record }, ConditionExpression: "attribute_not_exists(pk)" } },
      this.audit("company-invite-create", { codeId, createdBy: record.createdBy }),
    ]);
    return codeId;
  }

  /** At most 100 codes, in hash order; each shows only its id, status and times. Any unreadable row refuses the whole list. */
  async list(): Promise<CompanyInviteList> {
    const started = this.input.now();
    const answer = await this.input.documentClient.send(new QueryCommand({ TableName: this.input.tableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": INVITE_CODES_PK }, ConsistentRead: true, Limit: 100 })) as { Items?: unknown[]; LastEvaluatedKey?: unknown };
    if (!Array.isArray(answer.Items) || answer.Items.length > 100 || Buffer.byteLength(JSON.stringify(answer)) > 1_100_000 || this.input.now() - started > 10_000) throw unavailable();
    const now = this.seconds();
    const invites = answer.Items.map((item): CompanyInviteView => {
      const sk = (item as { sk?: unknown } | null)?.sk;
      const hash = typeof sk === "string" ? /^CODE#([a-f0-9]{64})$/.exec(sk)?.[1] : undefined;
      if (hash === undefined) throw unavailable();
      const row = CompanyInviteRecord.safeParse(strip(item, companyInviteKey(hash)));
      if (!row.success) throw unavailable();
      const status = row.data.status === "live" && row.data.expiresAt <= now ? "expired" : row.data.status;
      return { codeId: companyInviteCodeId(hash), status, expiresAt: new Date(row.data.expiresAt * 1000).toISOString(), createdAt: row.data.createdAt,
        ...(row.data.usedAt === undefined ? {} : { usedAt: row.data.usedAt }), ...(row.data.revokedAt === undefined ? {} : { revokedAt: row.data.revokedAt }) };
    });
    return { invites, more: answer.LastEvaluatedKey !== undefined, selfServe: await this.selfServeOpen() ? "open" : "closed" };
  }

  /** Revokes one live code by its id. Not found: no code has that id, or it is no longer live (used or revoked). */
  async revoke(codeId: string, createdBy: string = "operator"): Promise<boolean> {
    const id = CompanyInviteCodeIdSchema.parse(codeId);
    const answer = await this.input.documentClient.send(new QueryCommand({ TableName: this.input.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :id)",
      ExpressionAttributeValues: { ":pk": INVITE_CODES_PK, ":id": `CODE#${id}` }, ConsistentRead: true, Limit: 2 })) as { Items?: unknown[] };
    if (!Array.isArray(answer.Items) || answer.Items.length !== 1) return false;
    const hash = /^CODE#([a-f0-9]{64})$/.exec(String((answer.Items[0] as { sk?: unknown }).sk))?.[1];
    if (hash === undefined) return false;
    const row = CompanyInviteRecord.safeParse(strip(answer.Items[0], companyInviteKey(hash)));
    if (!row.success || row.data.status !== "live") return false;
    try {
      await this.commit([
        { Update: { TableName: this.input.tableName, Key: companyInviteKey(hash), UpdateExpression: "SET #status = :revoked, revokedAt = :at, revokedBy = :by",
          ConditionExpression: "#status = :live AND createdAt = :created", ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":revoked": "revoked", ":at": this.iso(), ":by": Actor.parse(createdBy), ":live": "live", ":created": row.data.createdAt } } },
        this.audit("company-invite-revoke", { codeId: id, createdBy }),
      ]);
    } catch (error) { if (conditional(error)) return false; throw error; }
    return true;
  }

  /** The operator's switch. Closed: every create is the uniform refusal. */
  async setSelfServe(open: boolean, createdBy: string = "operator"): Promise<void> {
    const record = SelfServeRecord.parse({ entityType: "COMPANY_SELF_SERVE_SETTING", open, updatedAt: this.iso(), updatedBy: createdBy });
    await this.commit([{ Put: { TableName: this.input.tableName, Item: { ...SELF_SERVE_KEY, ...record } } }, this.audit("company-self-serve-set", { createdBy, open })]);
  }
  /** The stack switch off: closed, with nothing read. Absent: open. Unreadable: closed (fail closed). */
  async selfServeOpen(): Promise<boolean> {
    if (this.input.selfServeAllowed !== true) return false;
    const item = await this.get(SELF_SERVE_KEY);
    if (item === undefined) return true;
    const parsed = SelfServeRecord.safeParse(strip(item, SELF_SERVE_KEY));
    return parsed.success && parsed.data.open;
  }

  /**
   * DEC 253z: may this person hold a session with no company? Only with no membership row at all (a removed member keeps theirs), and
   * no sign-in record from before (a legacy person joins the built-in company) unless it is one this path wrote, and never one that now points at a person
   * (DEC 254zzz39: a kept unlinked sign-in linked again). Any doubt: no.
   */
  async companylessEligible(personId: string): Promise<boolean> {
    if (!CompanyPersonId.safeParse(personId).success) return false;
    // Both are reads: one that FAILS is the retryable failure (membership-read.ts), never "not companyless" (which at a refresh would end the person's session as `company_changed`).
    if (await readingMembership(() => this.get(membershipKey(personId))) !== undefined) return false;
    const developer = await readingMembership(() => this.get({ pk: `DEVELOPER#${personId}`, sk: "META" })) as Record<string, unknown> | undefined;
    return developer === undefined || (developer.entityType === "DEVELOPER" && developer.revoked === false && developer.companyless === true && developer.mergedInto === undefined);
  }

  /** Both creation modes write identical ownership records. The membership key belongs to the person across all companies. */
  private ownership(personId: string, companyId: string, name: string, at: string): Write[] {
    const TableName = this.input.tableName;
    const company = CompanyRecord.parse({ entityType: "COMPANY", companyId, name, status: "active", createdAt: at, createdBy: "self-serve", selfServedBy: personId });
    const membership = { entityType: "COMPANY_MEMBERSHIP" as const, personId, companyId, role: "owner" as const, joinedAt: at, joinedVia: "self-serve" as const };
    return [
      { Put: { TableName, Item: { ...companyKey(companyId), ...company }, ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName, Item: { ...membershipKey(personId), ...membership }, ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { ...this.input.company.memberMirror(membership).Put!, ConditionExpression: "attribute_not_exists(pk)" } },
      this.input.company.eventStep({ action: "company.self_created", company: companyId, at, actor: personId, people: [personId] }),
      { ConditionCheck: { TableName, Key: SELF_SERVE_KEY, ConditionExpression: "attribute_not_exists(pk) OR (entityType = :type AND #open = :yes)",
        ExpressionAttributeNames: { "#open": "open" }, ExpressionAttributeValues: { ":yes": true, ":type": "COMPANY_SELF_SERVE_SETTING" } } },
    ];
  }

  /** Operator-only, independent of existing invitation creation. Once introduced the row remains even while paused. */
  async setPublicSignup(open: boolean): Promise<void> {
    if (open && !this.input.publicSignup) throw unavailable();
    const record = PublicSetting.parse({ entityType: "PUBLIC_SIGNUP_SETTING", open, updatedAt: this.iso(), policy: 1 });
    await this.commit([{ Put: { TableName: this.input.tableName, Item: { ...PUBLIC_SIGNUP_KEY, ...record } } },
      this.audit("company-public-signup-set", { createdBy: "operator", open })]);
  }

  /** A retry may recover an existing result even during a pause. A claim alone never confers current ownership. */
  private async recover(input: GithubCreation | GithubCheck, raw: unknown, sessionCompany: string | undefined): Promise<SelfCreateResult> {
    if (input.kind === "company-github-check") return { ok: false, error: "refused" };
    const claim = SignupClaim.safeParse(strip(raw, signupClaimKey(input.personId)));
    if (!claim.success || claim.data.personId !== input.personId || claim.data.requestId !== input.requestId) return { ok: false, error: "already_member" };
    const { companyId } = claim.data;
    const [member, company] = await Promise.all([this.input.company.membership(input.personId), this.get(companyKey(companyId))]);
    const record = CompanyRecord.safeParse(company);
    if (!record.success || record.data.selfServedBy !== input.personId || record.data.companyId !== companyId
      || (sessionCompany !== undefined && sessionCompany !== companyId) || member?.companyId !== companyId || member.revokedAt !== undefined || member.role !== "owner") return { ok: false, error: "refused" };
    if (claim.data.nameHash !== nameHash(input.name)) return { ok: false, error: "conflict" };
    return { ok: true, companyId, companyName: record.data.name };
  }

  /** The read-only offer and the explicit submit share all admission checks. Fail closed on missing or incomplete evidence. */
  async github(input: GithubCreation | GithubCheck, checks: SignupChecks): Promise<SelfCreateResult | { ok: true; eligible: boolean }> {
    const { personId, sessionId } = input;
    const denied = { ok: false as const, error: "refused" as const };
    if (input.kind === "company-github-check" && !this.input.publicSignup) return denied;
    try {
      const proof = await signupSession(checks, personId, sessionId, this.input.now(), (key) => this.get(key));
      if (proof === undefined) return denied;
      const claimKey = signupClaimKey(personId);
      const previous = await this.get(claimKey);
      if (previous !== undefined) return await this.recover(input, previous, proof.session.companyId);
      if (proof.session.companyId !== undefined || proof.person.companyless !== true || !this.input.publicSignup) return denied;
      if (input.kind === "company-github-create" && !await this.countTry(personId)) return { ok: false, error: "rate_limited" };
      const policy = await this.signupPolicy(personId, sessionId, checks);
      if (policy === "seated") return await this.recover(input, await this.get(claimKey), proof.session.companyId);
      if (policy === undefined) return denied;
      if (input.kind === "company-github-check") return { ok: true, eligible: await this.hasAttempts(personId) };
      return await this.createGithubCompany(input, proof, policy);
    } catch { return { ok: false, error: "unavailable" }; }
  }

  private async hasAttempts(personId: string): Promise<boolean> {
    const rate = await this.get(selfCreateRateKey(personId, Math.floor(this.seconds() / 3600)));
    const current = z.object({ entityType: z.literal("COMPANY_SELF_CREATE_RATE"), count: z.number().int().nonnegative().lt(SELF_CREATE_TRIES_PER_HOUR) });
    return rate === undefined || current.safeParse(rate).success;
  }

  private async signupPolicy(personId: string, sessionId: string, checks: SignupChecks) {
    const join = new CompanyJoinStore(this.input);
    const linkKey = sessionRowKey(sessionBindingOf(sessionId));
    const [open, raw, member, requests, noOffer, link] = await Promise.all([this.selfServeOpen(), this.get(PUBLIC_SIGNUP_KEY), this.get(membershipKey(personId)),
      join.ownRequests(personId), checks.noLinkOffer(personId, sessionId), this.get(linkKey)]);
    if (member !== undefined) return "seated";
    const policy = PublicSetting.safeParse(strip(raw, PUBLIC_SIGNUP_KEY));
    if (!open || !policy.success || !policy.data.open || !noOffer || requests.some((row) => effectiveJoinStatus(row, this.seconds()) === "pending")
      || (link !== undefined && !DeclinedLink.extend({ developerId: z.literal(personId) }).safeParse(link).success)) return undefined;
    return policy.data;
  }

  private async createGithubCompany(input: GithubCreation, proof: NonNullable<Awaited<ReturnType<typeof signupSession>>>, policy: z.infer<typeof PublicSetting>): Promise<SelfCreateResult> {
    const { personId, sessionId } = input;
    const claimKey = signupClaimKey(personId);
    const linkKey = sessionRowKey(sessionBindingOf(sessionId));
    const companyId = generateCompanyId("plg1");
    const at = this.iso();
    const TableName = this.input.tableName;
    const claim = SignupClaim.parse({ entityType: "PUBLIC_SIGNUP_CLAIM", companyId, personId, requestId: input.requestId, nameHash: nameHash(input.name),
      policy: 1, mode: "github", initialFunding: "pending", createdAt: at });
    try {
      await this.commit([
        ...proof.fences(this.seconds()),
        { ConditionCheck: { TableName, Key: linkKey, ConditionExpression: "attribute_not_exists(pk) OR (entityType = :type AND developerId = :person AND attribute_exists(declinedAt) AND attribute_not_exists(activeLinkId) AND attribute_not_exists(finishedAt))",
          ExpressionAttributeValues: { ":type": "IDENTITY_LINK_SESSION", ":person": personId } } },
        { ConditionCheck: { TableName, Key: PUBLIC_SIGNUP_KEY, ConditionExpression: "entityType = :type AND #open = :yes AND #policy = :one AND updatedAt = :at",
          ExpressionAttributeNames: { "#open": "open", "#policy": "policy" }, ExpressionAttributeValues: { ":type": "PUBLIC_SIGNUP_SETTING", ":yes": true, ":one": 1, ":at": policy.updatedAt } } },
        { Put: { TableName, Item: { ...claimKey, ...claim }, ConditionExpression: "attribute_not_exists(pk)" } },
        ...this.ownership(personId, companyId, input.name, at),
        this.audit("company-github-create", { createdBy: personId, companyId, personId, mode: "github", policy: 1 }),
      ]);
    } catch (error) {
      const winner = await this.get(claimKey);
      if (winner !== undefined) return await this.recover(input, winner, proof.session.companyId);
      if (!conditionLost(error)) throw error;
      return await this.get(membershipKey(personId)) === undefined ? { ok: false, error: "refused" } : { ok: false, error: "already_member" };
    }
    return { ok: true, companyId, companyName: input.name };
  }

  /** Counted before any code is read, so guessing is throttled. A conditional increment: the sixth try in an hour fails. */
  private async countTry(personId: string): Promise<boolean> {
    const hour = Math.floor(this.seconds() / 3600);
    try {
      await this.input.documentClient.send(new UpdateCommand({ TableName: this.input.tableName, Key: selfCreateRateKey(personId, hour),
        UpdateExpression: "SET #count = if_not_exists(#count, :zero) + :one, entityType = :entity, expiresAt = :ttl",
        ConditionExpression: "attribute_not_exists(#count) OR #count < :limit", ExpressionAttributeNames: { "#count": "count" },
        ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":entity": "COMPANY_SELF_CREATE_RATE", ":ttl": (hour + 2) * 3600, ":limit": SELF_CREATE_TRIES_PER_HOUR } }));
      return true;
    } catch (error) { if (conditional(error)) return false; throw error; }
  }

  // The public switch persists through a pause. Once enabled, operator codes remain in the capped cohort.
  private async invitationCompany() {
    const cohort = this.input.publicSignup === true || await this.get(PUBLIC_SIGNUP_KEY) !== undefined;
    const companyId = OrgIdSchema.parse(cohort ? generateCompanyId("inv1") : (this.input.newCompanyId?.() ?? generateCompanyId()));
    return { cohort, companyId };
  }

  /**
   * One person makes their own company with one live code (DEC 253z, 254a). The same reads happen for every code problem, and every code
   * problem (and a closed switch) gets one answer. One transaction spends the code, writes the company, the owner membership and its
   * mirror, the company log and the invite audit row, so a code makes exactly one company and a person gets exactly one.
   */
  async selfCreate(input: { personId: string; name: string; codeHash: string }): Promise<SelfCreateResult> {
    const parsed = z.object({ personId: CompanyPersonId, name: CompanySelfServeNameSchema, codeHash: CompanyInviteCodeHashSchema }).strict().safeParse(input);
    if (!parsed.success) return { ok: false, error: "unavailable" };
    const { personId, name, codeHash } = parsed.data;
    try {
      if (!await this.countTry(personId)) return { ok: false, error: "rate_limited" };
      const [member, open, raw] = await Promise.all([this.get(membershipKey(personId)), this.selfServeOpen(), this.get(companyInviteKey(codeHash))]);
      if (member !== undefined) return { ok: false, error: "already_member" };
      const code = CompanyInviteRecord.safeParse(strip(raw, companyInviteKey(codeHash)));
      if (!open || !code.success || code.data.status !== "live" || code.data.expiresAt <= this.seconds()) return { ok: false, error: "refused" };
      const { cohort, companyId } = await this.invitationCompany();
      const at = this.iso();
      const codeId = companyInviteCodeId(codeHash);
      const writes: Write[] = [
        { Update: { TableName: this.input.tableName, Key: companyInviteKey(codeHash), UpdateExpression: "SET #status = :used, usedBy = :person, usedAt = :at, companyId = :company",
          ConditionExpression: "#status = :live AND expiresAt > :now AND expiresAt = :expires AND createdAt = :created", ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":used": "used", ":person": personId, ":at": at, ":company": companyId, ":live": "live", ":now": this.seconds(), ":expires": code.data.expiresAt, ":created": code.data.createdAt } } },
        ...this.ownership(personId, companyId, name, at),
        this.audit("company-invite-use", { codeId, createdBy: personId, companyId, personId, ...(cohort ? { mode: "invite", policy: 1 } : {}) }),
        ...(!cohort ? [{ ConditionCheck: { TableName: this.input.tableName, Key: PUBLIC_SIGNUP_KEY, ConditionExpression: "attribute_not_exists(pk)" } }] : []),
      ];
      try { await this.commit(writes); }
      catch (error) {
        // Only a failed condition is an answer about the code or the person; a conflict or anything else is "try again" (503), never the code refusal.
        if (!conditionLost(error)) throw error;
        // A lost race: whoever won, this person either has a company now or the code is spent.
        return await this.get(membershipKey(personId)) !== undefined ? { ok: false, error: "already_member" } : { ok: false, error: "refused" };
      }
      return { ok: true, companyId, companyName: name };
    } catch { return { ok: false, error: "unavailable" }; }
  }
}
