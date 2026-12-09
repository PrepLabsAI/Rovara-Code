// AUTH-IDENTITY #28 (design 1209, C5): the support tool that RELEASES an unused identity, for people already stuck by creating a company from the wrong sign-in method. The identity is the record
// of one sign-in (`DEVELOPER#<id>`); it is "unused" when its person has no tasks, no other member of its company, no connected sign-in and nothing else in the company's own records. Releasing it
// removes the mistaken company (its record, the person's membership and the member mirror), ends the person's sessions and leaves the record company-less again, so the next sign-in is offered the
// link (identity-link-offer.ts) like anyone's. It runs from an operator's machine with the operator's own credentials (scripts/identity-release.ts): the sign-in role may not scan or delete these rows.
//
// Pure planning over two reads (`ReleaseReader`), so every refusal is unit-tested without AWS. A refusal is a list of fixed reasons, never a partial release: one reason refuses the whole release.
// Each release writes ONE audit row (`IDENTITY_RELEASE_LOG`, operator, reason, the person, the company's id, name and creation time, the removed membership's role) in the same transaction.
import { randomUUID } from "node:crypto";
import { TransactWriteCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { OrgIdSchema } from "@agentx/contracts";
import { membershipKey } from "../aws/company-check.js";
import { companyKey, companyMemberKey } from "./company-membership.js";

type Item = Record<string, unknown>;
type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
const HEX64 = /^[a-f0-9]{64}$/;

export const RELEASE_LOG_PK = "IDENTITY_RELEASE_LOG";
/** Free text from the operator is bounded and printable only: it lands in a log row. */
export const RELEASE_REASON_MAX = 200;

export type ReleaseRefusal =
  | "identity_not_found" | "identity_revoked" | "identity_is_connected_sign_in" | "identity_not_company_less" | "nothing_to_release"
  | "has_connected_sign_ins" | "has_tasks" | "company_not_self_made" | "company_has_other_members" | "company_has_other_records" | "company_unreadable"
  | "reason_invalid" | "operator_invalid" | "membership_unreadable";

/** What the planner reads. Every method reads CONSISTENTLY; the executor re-checks every fact it relied on inside the transaction. */
export interface ReleaseReader {
  get(key: { pk: string; sk: string }): Promise<Item | undefined>;
  /** Up to `limit` rows of one partition of the sign-in table. */
  queryPartition(pk: string, limit: number): Promise<Item[]>;
  /** Up to `limit` rows of the sign-in table whose partition key begins with `prefix` (an operator's bounded scan). */
  scanPrefix(prefix: string, limit: number): Promise<Item[]>;
  /** How many workspaces (tasks) of the state table name this person as owner, or this company (an operator's bounded scan, stopping at `limit`). */
  countTasks(input: { personId: string; companyId?: string }, limit: number): Promise<number>;
}

export interface ReleaseInput { identityId: string; operator: string; reason: string; at: string;
  /** The operator said they checked Cloud's own records for the company (this tool cannot see them); the log row keeps it. */
  cloudChecked?: true }
export type ReleasePlan =
  | { ok: false; reasons: ReleaseRefusal[] }
  | { ok: true; identityId: string; companyId?: string; companyName?: string; role?: string; writes: (tableName: string) => Write[]; summary: string[] };

const printable = (value: string, max: number) => value.length > 0 && value.length <= max && /^[\x20-\x7e]+$/.test(value);

/** What the identity itself must be: its own, live, company-less person with no connected sign-in. Refusals, or the record's key. */
async function identityStage(io: ReleaseReader, input: ReleaseInput): Promise<ReleaseRefusal[] | undefined> {
  if (!HEX64.test(input.identityId)) return ["identity_not_found"];
  const record = await io.get({ pk: `DEVELOPER#${input.identityId}`, sk: "META" });
  if (record === undefined || record.entityType !== "DEVELOPER") return ["identity_not_found"];
  if (record.revoked !== false) return ["identity_revoked"];
  // A sign-in that is another person's connected sign-in is released by unlinking it, never here.
  if (record.mergedInto !== undefined) return ["identity_is_connected_sign_in"];
  if (record.companyless !== true) return ["identity_not_company_less"];
  return undefined;
}

/** The company the person made: its readable rows, and every reason it is not an unused self-made one. */
async function companyStage(io: ReleaseReader, personId: string, membership: Item): Promise<{ reasons: ReleaseRefusal[]; companyId?: string; companyName?: string; createdAt?: string }> {
  const companyId = OrgIdSchema.safeParse(membership.companyId);
  if (membership.entityType !== "COMPANY_MEMBERSHIP" || membership.personId !== personId || !companyId.success || membership.revokedAt !== undefined || typeof membership.role !== "string") return { reasons: ["membership_unreadable"] };
  const company = await io.get(companyKey(companyId.data));
  if (company === undefined || company.entityType !== "COMPANY" || company.companyId !== companyId.data || typeof company.name !== "string" || typeof company.createdAt !== "string") return { reasons: ["company_unreadable"] };
  const reasons: ReleaseRefusal[] = [];
  // Only a company this person made themselves, by the self-serve door: never an operator's, an import's, or one somebody else made.
  if (company.createdBy !== "self-serve" || company.selfServedBy !== personId) reasons.push("company_not_self_made");
  // Every row of the company's own partitions must be the company record, this person's mirror and nothing else (a second member, a pre-approval, an invite link, an issuer, an import).
  const mirrorKey = companyMemberKey(companyId.data, personId);
  const own = await io.scanPrefix(`ORG#${companyId.data}#`, 50);
  const others = own.filter((row) => !((row.pk === companyKey(companyId.data).pk && row.sk === "META") || (row.pk === mirrorKey.pk && row.sk === mirrorKey.sk)));
  if (others.some((row) => row.pk === mirrorKey.pk)) reasons.push("company_has_other_members");
  if (others.some((row) => row.pk !== mirrorKey.pk) || own.length >= 50) reasons.push("company_has_other_records");
  return { reasons, companyId: companyId.data, companyName: company.name, createdAt: company.createdAt };
}

/** Plans one release. Reads only; every reason found is returned together. */
export async function planIdentityRelease(io: ReleaseReader, input: ReleaseInput): Promise<ReleasePlan> {
  const reasons: ReleaseRefusal[] = [];
  if (!printable(input.reason, RELEASE_REASON_MAX)) reasons.push("reason_invalid");
  if (!printable(input.operator, 80)) reasons.push("operator_invalid");
  const refused = await identityStage(io, input);
  if (refused !== undefined) return { ok: false, reasons: [...reasons, ...refused] };
  if ((await io.queryPartition(`SIGNIN_LINKS#${input.identityId}`, 2)).length > 0) reasons.push("has_connected_sign_ins");

  const membership = await io.get(membershipKey(input.identityId));
  if (membership === undefined) {
    // No company: nothing is stuck on a membership. The identity is already linkable (the link offer takes any empty company-less record), so there is nothing to release.
    reasons.push("nothing_to_release");
    if (await io.countTasks({ personId: input.identityId }, 1) > 0) reasons.push("has_tasks");
    return { ok: false, reasons };
  }
  const company = await companyStage(io, input.identityId, membership);
  reasons.push(...company.reasons);
  if (company.companyId === undefined) return { ok: false, reasons };
  if (await io.countTasks({ personId: input.identityId, companyId: company.companyId }, 1) > 0) reasons.push("has_tasks");
  if (reasons.length > 0) return { ok: false, reasons: [...new Set(reasons)] };
  const role = membership.role as string;
  return {
    ok: true, identityId: input.identityId, companyId: company.companyId, companyName: company.companyName!, role,
    writes: (tableName) => releaseWrites(tableName, input, { companyId: company.companyId!, companyName: company.companyName!, createdAt: company.createdAt!, role }),
    summary: [`remove the membership of ${input.identityId.slice(0, 12)}... (${role}) and its mirror`, `remove the self-made company ${company.companyId} (${company.companyName})`, "end this identity's sessions", "write one IDENTITY_RELEASE_LOG row"],
  };
}

/** The release's one transaction. Every delete is conditioned on exactly the row read, so a plan gone stale fails whole. */
function releaseWrites(tableName: string, input: ReleaseInput, company: { companyId: string; companyName: string; createdAt: string; role: string }): Write[] {
  const key = { pk: `DEVELOPER#${input.identityId}`, sk: "META" };
  return [
    { Delete: { TableName: tableName, Key: membershipKey(input.identityId), ConditionExpression: "entityType = :entity AND personId = :person AND companyId = :company AND attribute_not_exists(revokedAt)",
      ExpressionAttributeValues: { ":entity": "COMPANY_MEMBERSHIP", ":person": input.identityId, ":company": company.companyId } } },
    { Delete: { TableName: tableName, Key: companyMemberKey(company.companyId, input.identityId), ConditionExpression: "personId = :person AND companyId = :company", ExpressionAttributeValues: { ":person": input.identityId, ":company": company.companyId } } },
    { Delete: { TableName: tableName, Key: companyKey(company.companyId), ConditionExpression: "createdBy = :self AND selfServedBy = :person AND companyId = :company",
      ExpressionAttributeValues: { ":self": "self-serve", ":person": input.identityId, ":company": company.companyId } } },
    // The identity stays company-less (its flag is never cleared by a company: sign-in-links.ts) and every session it holds, made while it had the company, ends.
    { Update: { TableName: tableName, Key: key, UpdateExpression: "SET sessionsEndedAt = :at", ConditionExpression: "attribute_exists(pk) AND revoked = :false AND companyless = :true AND attribute_not_exists(mergedInto)",
      ExpressionAttributeValues: { ":at": input.at, ":false": false, ":true": true } } },
    { Put: { TableName: tableName, ConditionExpression: "attribute_not_exists(pk)",
      Item: { pk: RELEASE_LOG_PK, sk: `${input.at}#${randomUUID()}`, entityType: "IDENTITY_RELEASE_LOG", at: input.at, operator: input.operator, reason: input.reason, identityId: input.identityId,
        companyId: company.companyId, companyName: company.companyName, companyCreatedAt: company.createdAt, role: company.role, cloudChecked: input.cloudChecked === true } } },
  ];
}

/** Applies a plan in one transaction. A condition that no longer holds (the plan is stale) throws; nothing is half-done. */
export async function applyIdentityRelease(client: { send(command: unknown): Promise<unknown> }, tableName: string, plan: ReleasePlan & { ok: true }): Promise<void> {
  await client.send(new TransactWriteCommand({ TransactItems: plan.writes(tableName) }));
}
