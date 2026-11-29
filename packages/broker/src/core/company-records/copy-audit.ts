// The audit event of the operator's one-time copy of a company's settings into Code's records (COMPANY-MOVE): one per record written, the actor the operator's tool (a system, never a person), the source row named by key and
// no value. Built here so the action name is written beside the broker's other audit write sites (the action list of the Code API is checked against them).
import type { AuditEvent, JsonObject } from "@agentx/contracts";

export const COMPANY_RECORDS_COPIED = "company.records_copied";

export function companyRecordsCopiedEvent(input: { company: string; record: string; version: number; source: string; at: string }): AuditEvent {
  const details: JsonObject = { record: input.record, version: input.version, source: input.source };
  return {
    eventId: `${COMPANY_RECORDS_COPIED}:${input.company}:${input.record}:${String(input.version)}`, companyId: input.company, at: input.at,
    actor: { type: "system", id: "operator:company-move" }, action: "company.records_copied", subject: { type: "company", id: input.company }, details,
  };
}
