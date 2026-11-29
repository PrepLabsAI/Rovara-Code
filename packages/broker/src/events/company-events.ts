// EVENTS-3: the company-level audit events that were `COMPANY_LOG` rows: who changed a company's people, sign-in and settings, written in the SAME transaction as the change. Each is an audit event staged as an outbox row in the State
// table (the table the relay reads, whichever table the change itself is in: a transaction may span both), as a raw DynamoDB step because these writers build their own `TransactWriteItems`.
//
// The id starts `company_`: the only id prefix besides `signin_` that a role outside the broker may write (infra/lib/developer-signin.ts), and the relay sends such a row only to the audit queue (`OUTSIDE_WRITER_ID`).
// Old `COMPANY_LOG` rows stay where they are: nothing read them, and nothing is migrated.
import { randomUUID } from "node:crypto";
import { AuditLogError } from "@agentx/contracts";
import type { AuditEventV2, CodeAuditAction } from "@preplabsai/rovara-code-api";
import { rawOutboxPut } from "./outbox-put.js";
import { stageAuditEvent } from "./stage.js";

/** What each operator event of the old company log is called in the audit trail (the log's old event names, in the trail's words, past tense). The member events are named where the member store builds them (developer/company-membership.ts). */
export const COMPANY_EVENT_ACTIONS = {
  "company-create": "company.created",
  "company-rename": "company.renamed",
  "company-self-create": "company.self_created",
  "company-import": "company.imported",
  "company-import-undo": "company.import_undone",
  "company-install-create": "company.install_created",
  "company-install-adopt": "company.install_adopted",
  "company-install-owner": "company.install_owner_set",
  "company-install-ensure": "company.install_ensured",
  "company-install-read": "company.install_read",
  "company-preapprove": "company.preapproved",
  "company-preapproval-withdraw": "company.preapproval_withdrawn",
  "company-preapproval-resend": "company.preapproval_resent",
  "company-preapprovals-list": "company.preapprovals_listed",
  "company-invite-create": "company.invite_created",
  "company-invite-revoke": "company.invite_revoked",
  "company-invite-use": "company.invite_used",
  "company-invite-list": "company.invites_listed",
  "company-issuer-set": "company.issuer_set",
  "company-self-serve-set": "company.self_serve_set",
  "company-signin-client-set": "company.signin_client_set",
  "company-signin-link": "company.signin_linked",
  "company-signin-unlink": "company.signin_unlinked",
} as const satisfies Record<string, CodeAuditAction>;
export type CompanyEventKind = keyof typeof COMPANY_EVENT_ACTIONS;

type Change = NonNullable<AuditEventV2["changes"]>[number];
type Value = string | number | boolean | null;
const PERSON = /^[A-Za-z0-9_.:-]{1,200}$/u;
const TEXT_MAX = 500;

/** A value an event's change may show: text up to 500 characters, a whole number, true/false or nothing. A fraction or a list is written as text. */
export function changeValue(value: unknown): Value | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text;
}

/** A change entry, or none when the value is nothing. Keys are the log's own field names (lower-case words). */
export function change(key: string, after: unknown, before?: unknown): Change[] {
  const value = changeValue(after);
  const previous = changeValue(before);
  return value === undefined && previous === undefined ? [] : [{ key, ...(previous === undefined ? {} : { before: previous }), ...(value === undefined ? {} : { after: value }) }];
}

export interface CompanyEvent {
  action: CodeAuditAction;
  company: string;
  at: string;
  /** The person who did it; none (or not a plain id) is a system actor: `system` (default the operator, acting without a person). */
  actor?: string | undefined;
  system?: string | undefined;
  /** Its id, when the writer must know it (to read the event back): `company_` or any id of the audit trail's pattern. Default: a new `company_` id. */
  id?: string | undefined;
  /** What it was done to: people, up to eight. */
  people?: readonly string[];
  project?: string;
  changes?: readonly Change[];
}

/** The event, as the log's format. The id is new each time: these events have no request id to repeat. */
export function companyEvent(input: CompanyEvent): AuditEventV2 {
  const actor = input.actor !== undefined && PERSON.test(input.actor) && input.actor !== "operator" ? { type: "person" as const, id: input.actor } : { type: "system" as const, id: input.system ?? "operator" };
  const targets = (input.people ?? []).map((id) => ({ type: "person", id }));
  return {
    v: 2, id: input.id ?? `company_${randomUUID()}`, company: input.company, time: new Date(input.at).toISOString(), action: input.action, outcome: { result: "success" }, actor,
    ...(targets.length === 0 ? {} : { targets }),
    ...(input.project === undefined ? {} : { scope: { project: input.project } }),
    ...(input.changes === undefined || input.changes.length === 0 ? {} : { changes: input.changes.slice(0, 20) }),
  };
}

/** The raw step of one company event, for `tableName` (the State table: the one the relay reads). A bad event refuses the write site's change, as for every audit event. */
export function companyEventStep(tableName: string, input: CompanyEvent): ReturnType<typeof rawOutboxPut> {
  try {
    return rawOutboxPut(tableName, stageAuditEvent(companyEvent(input)));
  } catch (error) {
    if (error instanceof AuditLogError) throw error;
    throw new AuditLogError("the company event could not be staged", { cause: error });
  }
}

/** One event per eight people (an event names at most eight): the steps for a batch of people. At least one event, even for none. */
export function companyEventSteps(tableName: string, input: Omit<CompanyEvent, "people"> & { people: readonly string[] }): Array<ReturnType<typeof rawOutboxPut>> {
  const groups: string[][] = [];
  for (let index = 0; index < input.people.length; index += 8) groups.push(input.people.slice(index, index + 8));
  return (groups.length === 0 ? [[]] : groups).map((people) => companyEventStep(tableName, { ...input, people }));
}

/** The same event as a step of a document-store transaction (`stageAuditEvent`'s form), for the write sites built on the document store port. */
export function companyEventStage(input: CompanyEvent): ReturnType<typeof stageAuditEvent> {
  try {
    return stageAuditEvent(companyEvent(input));
  } catch (error) {
    if (error instanceof AuditLogError) throw error;
    throw new AuditLogError("the company event could not be staged", { cause: error });
  }
}
