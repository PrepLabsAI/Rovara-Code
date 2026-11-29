import { randomUUID } from "node:crypto";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { OrgIdSchema } from "@agentx/contracts";
import { stageAuditEvent } from "../events/stage.js";

export const COMPANY_SIGN_IN_METHODS = ["web", "slack", "github", "cli", "invite"] as const;
export const COMPANY_SIGN_IN_CAUSES = ["not_invited", "member_elsewhere", "member_revoked", "person_revoked", "company_signin_mismatch", "sign_in_failed"] as const;
export type CompanySignInMethod = typeof COMPANY_SIGN_IN_METHODS[number];
export type CompanySignInCause = typeof COMPANY_SIGN_IN_CAUSES[number];
export interface CompanySignInAuditInput {
  companyId: string;
  developerId: string;
  method: CompanySignInMethod;
  outcome: "succeeded" | "refused";
  cause?: CompanySignInCause;
}

interface AuditWriterDependencies {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table: the event is staged there as an outbox row, and the broker's relay sends it to the event log. */
  tableName: string;
  now: () => number;
}

/**
 * Stages one sign-in outcome as an audit event (EVENTS-3). Nothing changes beside a sign-in's outcome, so the staged row is the whole save; its id starts `signin_`, the only prefix this role may write (infra/lib/developer-signin.ts),
 * and the relay sends such a row only to the audit queue (`OUTSIDE_WRITER_ID`). Callers must supply company attribution from membership.
 */
export function createCompanySignInAuditWriter(deps: AuditWriterDependencies): (input: CompanySignInAuditInput) => Promise<void> {
  return async (input) => {
    if (!OrgIdSchema.safeParse(input.companyId).success || !/^[a-f0-9]{64}$/u.test(input.developerId)
      || !COMPANY_SIGN_IN_METHODS.includes(input.method)
      || (input.outcome !== "succeeded" && input.outcome !== "refused")
      || (input.outcome === "refused" && (input.cause === undefined || !COMPANY_SIGN_IN_CAUSES.includes(input.cause)))
      || (input.outcome === "succeeded" && input.cause !== undefined)) throw new TypeError("sign-in audit input is not valid");
    const now = new Date(deps.now());
    const step = stageAuditEvent({
      v: 2, id: `signin_${randomUUID()}`, company: input.companyId, time: now.toISOString(),
      action: input.outcome === "succeeded" ? "signin.succeeded" : "signin.refused",
      outcome: input.outcome === "succeeded" ? { result: "success" } : { result: "denied", reason: input.cause },
      actor: { type: "person", id: input.developerId },
      client: { kind: input.method === "cli" ? "cli" : input.method === "slack" ? "slack" : "web", via: input.method },
    }, () => now);
    await deps.documentClient.send(new PutCommand({ TableName: deps.tableName, Item: step.item, ConditionExpression: "attribute_not_exists(pk)" }));
  };
}
