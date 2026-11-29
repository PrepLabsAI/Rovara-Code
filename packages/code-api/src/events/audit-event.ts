// AuditEventV2: one entry of the audit trail, as a WRITER sends it and as a CLIENT reads it. It is the one audit format that Code's broker and gateway, and a company's hosting product, are meant to share.
//
// UNFROZEN: the collector (EVENTS-2) and one write site use this format; until the package is published a field may still change. Keep it minimal and add a field only for a reader that needs it.
//
// Two schemas, because a writer and a reader want opposite things:
//   `AuditEventV2Schema`    strict, for a writer and for the collector's check: every member known, the action from Code's own list (`CODE_AUDIT_ACTIONS`), a failure or a denial naming a reason code, a sensitive change carrying a
//                           fingerprint and no readable value. It refuses a member it does not define, so a storage key (`pk`, `sk`, `entityType`) or the collector's own `seq` and `hash` can never ride in on a writer's event.
//   `AuditEventReaderSchema` tolerant, for a client that cannot be sure which Code wrote the row: an action, result, actor type or client kind it does not know stays a plain string, a member it does not know is dropped (never
//                           passed on), and a sensitive change never shows a value. A row that does not read is skipped by `readAuditEvents`, never a failure of the whole answer.
//
// The sequence number and the hash chain are added by the collector, not by a writer; the reader carries `seq` (the cursor of the read API) and nothing of the chain.
import { z } from "zod";
import { CODE_AUDIT_ACTIONS } from "./audit-actions.js";
import { DOTTED_NAME, DisplayNameSchema, EVENT_LIST_MAX, EventCompanySchema, EventIdSchema, EventTimeSchema, FingerprintSchema, REASON_CODE, ReaderCompanySchema, ReaderEventIdSchema, ReaderTimeSchema, SubjectIdSchema, type ReadList } from "./parts.js";

/** Who acted. `staff` is Rovara's own staff acting on a company's behalf; `api_key` is a key, not the person who made it. */
export const AUDIT_ACTOR_TYPES = ["person", "agent", "api_key", "system", "staff"] as const;
/** Where the request came from. */
export const AUDIT_CLIENT_KINDS = ["web", "cli", "api", "slack"] as const;
/** How it ended: it happened, it was tried and did not, or it was refused. */
export const AUDIT_OUTCOME_RESULTS = ["success", "failure", "denied"] as const;

const KIND_NAME = /^[a-z][a-z0-9_]{0,59}$/u;
/** A value a change may show: short text, a whole number, true/false or nothing. Anything bigger is not a setting; a fraction is written as a whole number in a unit named by the key (`..._usd_micros`, `..._seconds`), so every value can be committed to a record. */
const ChangeValueSchema = z.union([z.string().max(500), z.number().int(), z.boolean(), z.null()]);

const ActorRefSchema = z.strictObject({ type: z.enum(AUDIT_ACTOR_TYPES), id: SubjectIdSchema, display: DisplayNameSchema.optional() });
export type AuditActorRef = z.infer<typeof ActorRefSchema>;

const OutcomeSchema = z.strictObject({ result: z.enum(AUDIT_OUTCOME_RESULTS), reason: z.string().regex(REASON_CODE).optional() }).superRefine((outcome, context) => {
  if (outcome.result === "success" && outcome.reason !== undefined) context.addIssue({ code: "custom", message: "a success names no reason code", path: ["reason"] });
  if (outcome.result !== "success" && outcome.reason === undefined) context.addIssue({ code: "custom", message: "a failure or a denial names a reason code", path: ["reason"] });
});

// Facts that are not settings (a tier, a count, a reason a step ended) ride in `changes` too, with `after` only: the collector keeps their keys in the written-once fact row and their values in the erasable detail row.
const ChangeSchema = z.strictObject({
  key: z.string().regex(DOTTED_NAME).max(128),
  sensitive: z.boolean().optional(),
  before: ChangeValueSchema.optional(),
  after: ChangeValueSchema.optional(),
  fingerprint: FingerprintSchema.optional(),
}).superRefine((change, context) => {
  if (change.sensitive !== true) return;
  if (change.before !== undefined || change.after !== undefined) context.addIssue({ code: "custom", message: "a sensitive change carries a fingerprint only: no before or after value", path: [change.before !== undefined ? "before" : "after"] });
  if (change.fingerprint === undefined) context.addIssue({ code: "custom", message: "a sensitive change carries a fingerprint", path: ["fingerprint"] });
});

const TargetSchema = z.strictObject({ type: z.string().regex(KIND_NAME), id: SubjectIdSchema, display: DisplayNameSchema.optional() });

/** The most settings one audit entry may change: a single save that changes several settings is one entry (one actor, one approval). */
export const AUDIT_CHANGES_MAX = 20;

const eventMembers = {
  v: z.literal(2),
  id: EventIdSchema,
  company: EventCompanySchema,
  time: EventTimeSchema,
  action: z.enum(CODE_AUDIT_ACTIONS),
  outcome: OutcomeSchema,
  actor: ActorRefSchema,
  onBehalfOf: ActorRefSchema.optional(),
  approvedBy: z.array(ActorRefSchema).max(EVENT_LIST_MAX).optional(),
  runId: SubjectIdSchema.optional(),
  targets: z.array(TargetSchema).max(EVENT_LIST_MAX).optional(),
  scope: z.strictObject({ project: SubjectIdSchema.optional(), task: SubjectIdSchema.optional() }).optional(),
  changes: z.array(ChangeSchema).max(AUDIT_CHANGES_MAX).optional(),
  /** Where the request came from. `via` is the caller's own word for it (`cli`, `slack`, `client:web-app`; for a sign-in, how the person signed in). */
  client: z.strictObject({ kind: z.enum(AUDIT_CLIENT_KINDS), via: z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/u).optional(), requestId: SubjectIdSchema.optional() }).optional(),
  correlationId: SubjectIdSchema.optional(),
};
/** The audit event a writer sends. No `seq`, no hash: the collector adds them. */
export const AuditEventV2Schema = z.strictObject(eventMembers);
export type AuditEventV2 = z.infer<typeof AuditEventV2Schema>;

/**
 * The same event with the action only well formed (a dotted name), not in Code's closed list. The collector checks this one: the list is enforced where an event is written (the writer's helper, a signed route),
 * so a collector never has to be deployed before a writer that knows a new action.
 */
export const AuditEventShapeSchema = z.strictObject({ ...eventMembers, action: z.string().regex(DOTTED_NAME).max(128) });
export type AuditEventShape = z.infer<typeof AuditEventShapeSchema>;

// ---- the tolerant reader --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const text = (max: number) => z.string().min(1).max(max);
const ReaderActorSchema = z.object({ type: text(60), id: text(256), display: text(400).optional() });
const ReaderChangeSchema = z.object({ key: text(200), sensitive: z.boolean().optional(), before: z.unknown().optional(), after: z.unknown().optional(), fingerprint: text(128).optional() }).transform((change) => {
  const { before, after, ...rest } = change;
  // A change marked sensitive never shows a value, even one a faulty writer sent.
  return change.sensitive === true ? rest : { ...rest, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
});

/** The audit event a client keeps of what Code served. Unknown actions, results, actor types and client kinds stay strings; unknown members are dropped. */
export const AuditEventReaderSchema = z.object({
  v: z.number().int().min(2),
  id: ReaderEventIdSchema,
  company: ReaderCompanySchema,
  time: ReaderTimeSchema,
  action: text(128),
  outcome: z.object({ result: text(40), reason: text(100).optional() }),
  actor: ReaderActorSchema,
  onBehalfOf: ReaderActorSchema.optional(),
  approvedBy: z.array(ReaderActorSchema).max(64).optional(),
  runId: text(256).optional(),
  targets: z.array(z.object({ type: text(60), id: text(256), display: text(400).optional() })).max(64).optional(),
  scope: z.object({ project: text(256).optional(), task: text(256).optional() }).optional(),
  changes: z.array(ReaderChangeSchema).max(64).optional(),
  client: z.object({ kind: text(40), via: text(64).optional(), requestId: text(256).optional() }).optional(),
  correlationId: text(256).optional(),
  /** The company's sequence number of the entry, as the read API serves it (the cursor). A writer never sets it. */
  seq: z.number().int().min(1).optional(),
});
export type AuditEventRead = z.infer<typeof AuditEventReaderSchema>;

/** One audit event as a client reads it, or `undefined` when the value is not one. */
export function readAuditEvent(value: unknown): AuditEventRead | undefined {
  const parsed = AuditEventReaderSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The audit events of a list that read, and how many entries did not (a value that is not a list gives nothing and skips nothing). */
export function readAuditEvents(value: unknown): ReadList<AuditEventRead> {
  const list: ReadList<AuditEventRead> = { events: [], skipped: 0 };
  if (!Array.isArray(value)) return list;
  for (const entry of value as unknown[]) {
    const event = readAuditEvent(entry);
    if (event === undefined) list.skipped++;
    else list.events.push(event);
  }
  return list;
}
