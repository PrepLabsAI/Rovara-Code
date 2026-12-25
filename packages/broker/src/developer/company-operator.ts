// Imported only by the sign-in Lambda's server. No broker route builds operator-only events.
import { z } from "zod";
import { CompanySelfServeNameSchema, CompanyInviteCodeHashSchema, CompanyInviteCodeIdSchema, CompanyInviteExpiryHoursSchema, IMPLICIT_COMPANY_ID, SignInClientRecordSchema, OrgIdSchema, type CompanyInviteList } from "@agentx/contracts";
import { CompanyEmail, CompanyExpiryHours, CompanyPersonId, generateCompanyId, type CompanySignInStore } from "./company-membership.js";
import { emailIndexKey, type DeveloperSignInStore } from "./store.js";
import { CompanyMemberRefusal, MemberListInput, type CompanyMemberReply } from "./company-member-contract.js";
import { CompanyIssuerSettings } from "./company-issuer.js";
import type { SignupChecks } from "./github-signup.js";
import type { CompanyInviteStore, SelfCreateResult } from "./company-invites.js";
import { JoinPolicySchema } from "@preplabsai/rovara-code-api";
import { JoinSignal, type CompanyJoinStore, type JoinReply } from "./company-join.js";
import { InstallCompanyName, type EnsureInstallCompanyResult, type InstallCompanyStore } from "./install-company.js";

/** A company an operator event may name: never the built-in placeholder (#1650). */
const RealCompanyId = OrgIdSchema.refine((id) => id !== IMPLICIT_COMPANY_ID);
const request = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("company-create"), name: z.string().trim().min(1).max(80), firstAdminEmail: CompanyEmail, expiresInHours: CompanyExpiryHours }).strict(),
  // DEC 254h: `inviteHash`, the SHA-256 of the invite link secret the broker made for this pre-approval (never the secret).
  z.object({ kind: z.literal("company-preapprove"), companyId: RealCompanyId, email: CompanyEmail, role: z.enum(["admin", "member"]), expiresInHours: CompanyExpiryHours, createdBy: CompanyPersonId.optional(), inviteHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  z.object({ kind: z.literal("company-preapproval-withdraw"), companyId: RealCompanyId, email: CompanyEmail.optional(), emailHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), createdBy: CompanyPersonId.optional() }).strict().refine((value) => (value.email === undefined) !== (value.emailHash === undefined)),
  z.object({ kind: z.literal("company-preapproval-resend"), companyId: RealCompanyId, emailHash: z.string().regex(/^[a-f0-9]{64}$/), expiresInHours: CompanyExpiryHours, createdBy: CompanyPersonId, inviteHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ kind: z.literal("company-preapprovals-list"), companyId: RealCompanyId }).strict(),
  // DEC 254zzz84 (5): a removal with a hand-over fences the role the remover saw and a live successor inside its own transaction (both optional: an operator's revoke names neither).
  z.object({ kind: z.literal("company-member-revoke"), companyId: RealCompanyId, personId: CompanyPersonId, createdBy: CompanyPersonId.optional(), expectedRole: z.enum(["member", "admin", "owner"]).optional(), successorId: CompanyPersonId.optional() }).strict(),
  z.object({ kind: z.literal("company-member-restore"), companyId: RealCompanyId, personId: CompanyPersonId, createdBy: CompanyPersonId.optional() }).strict(),
  z.object({ kind: z.literal("company-member-role-set"), companyId: RealCompanyId, personId: CompanyPersonId, role: z.enum(["member", "admin", "owner"]), createdBy: CompanyPersonId.optional() }).strict(),
  MemberListInput.extend({ kind: z.literal("company-member-list"), companyId: RealCompanyId }).strict(),
  z.object({ kind: z.literal("company-signin-client-set"), client: SignInClientRecordSchema }).strict(),
  CompanyIssuerSettings.extend({ kind: z.literal("company-issuer-set"), companyId: RealCompanyId }).strict(),
  // DEC 254a: the install's invite codes and self-serve switch (an install administrator's applied change, or a direct operator invoke). Hashes only.
  z.object({ kind: z.literal("company-invite-create"), codeHash: CompanyInviteCodeHashSchema, expiresInHours: CompanyInviteExpiryHoursSchema, createdBy: CompanyPersonId.optional() }).strict(),
  z.object({ kind: z.literal("company-invite-list") }).strict(),
  z.object({ kind: z.literal("company-invite-revoke"), codeId: CompanyInviteCodeIdSchema, createdBy: CompanyPersonId.optional() }).strict(),
  z.object({ kind: z.literal("company-self-serve-set"), open: z.boolean(), createdBy: CompanyPersonId.optional() }).strict(),
  // Only an operator may open or pause the public path. The broker may check or submit only for the authenticated session.
  z.object({ kind: z.literal("company-public-signup-set"), open: z.boolean() }).strict(),
  z.object({ kind: z.literal("company-github-check"), personId: CompanyPersonId, sessionId: z.uuid() }).strict(),
  z.object({ kind: z.literal("company-github-create"), personId: CompanyPersonId, sessionId: z.uuid(), name: CompanySelfServeNameSchema, requestId: z.uuid() }).strict(),
  // DEC 253z: a signed-in person with no company makes their own, with a code. The broker pins the person; the name is checked again here.
  z.object({ kind: z.literal("company-self-create"), personId: CompanyPersonId, name: CompanySelfServeNameSchema, codeHash: CompanyInviteCodeHashSchema }).strict(),
  // #1612: the install's own company: made once (or adopted, when an operator already moved the install into a named company) and read. Idempotent.
  z.object({ kind: z.literal("company-install-ensure"), name: InstallCompanyName, ownerEmail: CompanyEmail.optional(), adoptCompanyId: RealCompanyId.optional() }).strict(),
  z.object({ kind: z.literal("company-install-read") }).strict(),
  // Join policy and requests to join (item 23). The broker pins the person (the caller's own sign-in) and the actor (their live membership); no kind here carries a role, and an approval only ever makes a plain member.
  // `signal` is the person's own Slack workspace and user, which the sign-in service checks against the person's sign-in record; the broker has checked the workspace is the company's and the person a full member.
  z.object({ kind: z.literal("company-join-try"), personId: CompanyPersonId }).strict(),
  z.object({ kind: z.literal("company-join-request"), companyId: RealCompanyId, personId: CompanyPersonId, signal: JoinSignal, defaultPolicy: z.enum(["invite_only", "request"]) }).strict(),
  z.object({ kind: z.literal("company-join-auto"), companyId: RealCompanyId, personId: CompanyPersonId, signal: JoinSignal }).strict(),
  z.object({ kind: z.literal("company-join-cancel"), companyId: RealCompanyId, personId: CompanyPersonId }).strict(),
  // An approval carries the broker's attestation that it checked the person's Slack standing just now; a decline needs none.
  z.object({ kind: z.literal("company-join-decide"), companyId: RealCompanyId, personId: CompanyPersonId, createdBy: CompanyPersonId, decision: z.enum(["approve", "decline"]), slackCheck: z.literal("full_member").optional() }).strict()
    .refine((value) => value.decision === "decline" || value.slackCheck === "full_member"),
  z.object({ kind: z.literal("company-join-policy-set"), companyId: RealCompanyId, createdBy: CompanyPersonId, policy: JoinPolicySchema.optional(), discoverable: z.boolean().optional() }).strict(),
  // #1613: the company's new name, by a live owner or admin the broker pins (`createdBy`); the store checks that person again inside the write. Never the built-in company.
  z.object({ kind: z.literal("company-rename"), companyId: RealCompanyId, name: CompanySelfServeNameSchema, createdBy: CompanyPersonId.optional() }).strict(),
]);
export type CompanyOperatorRequest = z.infer<typeof request>;
export type CompanyOperatorResponse = JoinReply | { ok: true; companyId?: string; expiresAt?: number; preapprovals?: Awaited<ReturnType<CompanySignInStore["list"]>>["preapprovals"]; more?: boolean }
  | CompanyMemberReply | { ok: true; codeId: string } | ({ ok: true } & CompanyInviteList) | SelfCreateResult | { ok: true; eligible: boolean } | ({ ok: true } & EnsureInstallCompanyResult);
export async function companyOperator(deps: { store: CompanySignInStore; invites?: CompanyInviteStore; signup?: SignupChecks; join?: CompanyJoinStore | undefined; installCompany?: InstallCompanyStore; clients?: DeveloperSignInStore; now: () => number; log: (entry: Record<string, unknown>) => void; newCompanyId?: () => string }, event: unknown): Promise<CompanyOperatorResponse> {
  const parsed = request.safeParse(event);
  if (!parsed.success) return { ok: false, error: "invalid_request" };
  try {
    const input = parsed.data;
    if (isInviteRequest(input)) return await invitationOperator(deps, input);
    if (isDelegated(input)) return await delegatedOperator(deps, input);
    if (input.kind === "company-signin-client-set") {
      const companyId = await signInClientCompany(deps, input.client);
      if (deps.clients === undefined || companyId === undefined || !await deps.store.companyExists(companyId)) return { ok: false, error: "invalid_request" };
      await deps.clients.putClient(input.client, companyId, { operator: true, commit: (writes) => deps.store.operatorWrite(companyId, input.kind, writes) });
      deps.log({ event: input.kind, companyId });
      return { ok: true };
    }
    const companyId = input.kind === "company-create" ? (deps.newCompanyId?.() ?? generateCompanyId()) : input.companyId;
    switch (input.kind) {
      case "company-create": await deps.store.create(companyId, input.name, input.firstAdminEmail, input.expiresInHours); break;
      case "company-preapprove": {
        const expiresAt = await deps.store.preapprove(companyId, input.email, input.role, input.expiresInHours, input.createdBy, input.inviteHash);
        deps.log({ event: input.kind, companyId });
        // DEC 254h: the broker answers the link's expiry, which is the pre-approval's.
        return input.inviteHash === undefined ? { ok: true } : { ok: true, expiresAt };
      }
      case "company-preapproval-withdraw": if (!await deps.store.withdraw(companyId, (input.emailHash ?? emailIndexKey(input.email!).pk.slice(6)), input.createdBy)) return { ok: false, error: "not_found" }; break;
      case "company-preapproval-resend": {
        const expiresAt = await deps.store.resend(companyId, input.emailHash, input.expiresInHours, input.createdBy, input.inviteHash);
        deps.log({ event: input.kind, companyId });
        return { ok: true, expiresAt };
      }
      case "company-preapprovals-list": {
        const listed = await deps.store.list(companyId);
        await deps.store.operatorWrite(companyId, input.kind, []);
        deps.log({ event: input.kind, companyId });
        return { ok: true, ...listed };
      }
      case "company-member-revoke": case "company-member-restore": {
        // Only a revoke's schema carries the fences (a restore's has neither field).
        const fence = { ...("expectedRole" in input && input.expectedRole !== undefined ? { expectedRole: input.expectedRole } : {}), ...("successorId" in input && input.successorId !== undefined ? { successorId: input.successorId } : {}) };
        if (!await deps.store.setRevoked(companyId, input.personId, input.kind === "company-member-revoke", input.createdBy, fence)) return { ok: false, error: "not_found" };
        break;
      }
      case "company-member-role-set": {
        const result = await deps.store.setRole(companyId, input.personId, input.role, input.createdBy);
        if (result === "not_found") return { ok: false, error: "not_found" };
        if (result === "unchanged") return { ok: true };
        break;
      }
      case "company-member-list": return { ok: true, ...await deps.store.listMembers(companyId, input.cursor, input.limit) };
      case "company-rename": return await renameCompany(deps, input);
      case "company-issuer-set": {
        const settings = { issuer: input.issuer, clientId: input.clientId, displayName: input.displayName,
          requiredValues: input.requiredValues, enabled: input.enabled,
          ...(input.since === undefined ? {} : { since: input.since }),
          ...(input.requiredClaim === undefined ? {} : { requiredClaim: input.requiredClaim }) };
        await deps.store.setIssuer(companyId, settings); break;
      }
    }
    deps.log({ event: input.kind, companyId });
    return input.kind === "company-create" ? { ok: true, companyId } : { ok: true };
  } catch (error) { return error instanceof CompanyMemberRefusal ? error.response : { ok: false, error: "unavailable" }; }
}

type InvitationOperations = Pick<Parameters<typeof companyOperator>[0], "invites" | "signup" | "log">;

// Only fixed outcomes and opaque ids, never the name or the code hash.
function logCreation(deps: InvitationOperations, input: Extract<InviteRequest, { kind: "company-github-create" | "company-self-create" }>, result: SelfCreateResult) {
  deps.log({ event: input.kind, personId: input.personId, ...(result.ok ? { companyId: result.companyId } : { refused: result.error }) });
}

async function invitationOperator(deps: InvitationOperations, input: InviteRequest): Promise<CompanyOperatorResponse> {
  const invites = deps.invites;
  if (invites === undefined) return { ok: false, error: "unavailable" };
  switch (input.kind) {
    case "company-invite-create": {
      const codeId = await invites.create(input.codeHash, input.expiresInHours, input.createdBy);
      deps.log({ event: input.kind, codeId });
      return { ok: true, codeId };
    }
    case "company-invite-list": return { ok: true, ...await invites.list() };
    case "company-invite-revoke": {
      if (!await invites.revoke(input.codeId, input.createdBy)) return { ok: false, error: "not_found" };
      deps.log({ event: input.kind, codeId: input.codeId });
      return { ok: true };
    }
    case "company-self-serve-set": await invites.setSelfServe(input.open, input.createdBy); deps.log({ event: input.kind, open: input.open }); return { ok: true };
    case "company-public-signup-set":
      await invites.setPublicSignup(input.open);
      deps.log({ event: input.kind, open: input.open });
      return { ok: true };
    case "company-github-check": case "company-github-create": {
      if (deps.signup === undefined) return { ok: false, error: "unavailable" };
      const result = await invites.github(input, deps.signup);
      if (input.kind === "company-github-create" && !("eligible" in result)) logCreation(deps, input, result);
      return result;
    }
    case "company-self-create": {
      const result = await invites.selfCreate({ personId: input.personId, name: input.name, codeHash: input.codeHash });
      logCreation(deps, input, result);
      return result;
    }
  }
}

/** #1650: an install-level client has no company scope, so its company-log row is the install's own company's; any other client names its company (none: undefined, refused). */
async function signInClientCompany(deps: { installCompany?: InstallCompanyStore }, client: { installLevel?: boolean | undefined; companyId?: string | undefined }): Promise<string | undefined> {
  return client.installLevel === true ? await deps.installCompany?.companyId() : client.companyId;
}

/** #1613: the company's new name; the store checks the named actor again inside its write. */
async function renameCompany(deps: Pick<Parameters<typeof companyOperator>[0], "store" | "log">, input: Extract<CompanyOperatorRequest, { kind: "company-rename" }>): Promise<CompanyOperatorResponse> {
  if (await deps.store.rename(input.companyId, input.name, input.createdBy) === "not_found") return { ok: false, error: "not_found" };
  deps.log({ event: input.kind, companyId: input.companyId });
  return { ok: true };
}

type InviteRequest = Extract<CompanyOperatorRequest, { kind: "company-invite-create" | "company-invite-list" | "company-invite-revoke" | "company-self-serve-set" | "company-self-create" | "company-public-signup-set" | "company-github-create" | "company-github-check" }>;
type InstallRequest = Extract<CompanyOperatorRequest, { kind: "company-install-ensure" | "company-install-read" }>;
const INVITE_KINDS: ReadonlySet<string> = new Set<InviteRequest["kind"]>(["company-invite-create", "company-invite-list", "company-invite-revoke", "company-self-serve-set", "company-self-create", "company-public-signup-set", "company-github-create", "company-github-check"]);
const INSTALL_KINDS: ReadonlySet<string> = new Set<InstallRequest["kind"]>(["company-install-ensure", "company-install-read"]);
type JoinKind = "company-join-try" | "company-join-request" | "company-join-auto" | "company-join-cancel" | "company-join-decide" | "company-join-policy-set";
const JOIN_KINDS: ReadonlySet<string> = new Set<JoinKind>(["company-join-try", "company-join-request", "company-join-auto", "company-join-cancel", "company-join-decide", "company-join-policy-set"]);
type JoinRequestInput = Extract<CompanyOperatorRequest, { kind: JoinKind }>;
const isJoinRequest = (input: CompanyOperatorRequest): input is JoinRequestInput => JOIN_KINDS.has(input.kind);
/** The kinds another operator answers (the install's own company, join policy and requests). */
const isDelegated = (input: CompanyOperatorRequest): input is JoinRequestInput | InstallRequest => isJoinRequest(input) || isInstallRequest(input);
function delegatedOperator(deps: Parameters<typeof companyOperator>[0], input: JoinRequestInput | InstallRequest): Promise<CompanyOperatorResponse> {
  return isJoinRequest(input) ? joinOperator(deps, input) : installCompanyOperator(deps, input);
}
const isInviteRequest = (input: CompanyOperatorRequest): input is InviteRequest => INVITE_KINDS.has(input.kind);
const isInstallRequest = (input: CompanyOperatorRequest): input is InstallRequest => INSTALL_KINDS.has(input.kind);

/** #1612: the install's company events. A read before the company is made answers `not_found`. */
async function installCompanyOperator(
  deps: { installCompany?: InstallCompanyStore; log: (entry: Record<string, unknown>) => void },
  input: InstallRequest,
): Promise<CompanyOperatorResponse> {
  const store = deps.installCompany;
  if (store === undefined) return { ok: false, error: "unavailable" };
  if (input.kind === "company-install-read") {
    const companyId = await store.companyId();
    return companyId === undefined ? { ok: false, error: "not_found" } : { ok: true, companyId, outcome: "existing" };
  }
  const result = await store.ensure({ name: input.name, ...(input.ownerEmail === undefined ? {} : { ownerEmail: input.ownerEmail }), ...(input.adoptCompanyId === undefined ? {} : { adoptCompanyId: input.adoptCompanyId }) });
  // Only the outcome and the opaque id: never the name or the email.
  deps.log({ event: input.kind, companyId: result.companyId, outcome: result.outcome });
  return { ok: true, ...result };
}

/** Join policy and requests (company-join.ts). Only fixed outcomes and opaque ids are logged: never a name, an email or a Slack id. */
async function joinOperator(deps: { join?: CompanyJoinStore | undefined; log: (entry: Record<string, unknown>) => void }, input: JoinRequestInput): Promise<CompanyOperatorResponse> {
  const join = deps.join;
  if (join === undefined) return { ok: false, error: "unavailable" };
  let answer: JoinReply;
  switch (input.kind) {
    case "company-join-try": answer = await join.tryOnce(input.personId, "found") ? { ok: true } : { ok: false, error: "rate_limited" }; break;
    case "company-join-request": answer = await join.request({ personId: input.personId, companyId: input.companyId, signal: input.signal, defaultPolicy: input.defaultPolicy }); break;
    case "company-join-auto": answer = await join.joinAuto({ personId: input.personId, companyId: input.companyId, signal: input.signal }); break;
    case "company-join-cancel": answer = await join.cancel({ personId: input.personId, companyId: input.companyId }); break;
    case "company-join-decide": answer = await join.decide({ companyId: input.companyId, personId: input.personId, createdBy: input.createdBy, decision: input.decision }); break;
    case "company-join-policy-set": answer = await join.setPolicy({ companyId: input.companyId, createdBy: input.createdBy, ...(input.policy === undefined ? {} : { policy: input.policy }), ...(input.discoverable === undefined ? {} : { discoverable: input.discoverable }) }); break;
  }
  deps.log(answer.ok ? { event: input.kind, companyId: "companyId" in input ? input.companyId : undefined } : { event: input.kind, refused: answer.error });
  return answer;
}
