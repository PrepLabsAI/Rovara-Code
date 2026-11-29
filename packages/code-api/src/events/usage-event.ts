// UsageEventV1: one charge, as a WRITER sends it and as a CLIENT reads it. A model call or a stretch of machine time costs money, and its amount is REVISED: first an estimate (what the call is expected to cost when
// it settles), later the final amount from the provider's own numbers. So one charge is one `id` that stays the same across revisions, with a `revision` that goes up (1, 2, ...) and a `basis` of `estimate` or `final`.
//
// How revisions are read (the rule a collector and every total must follow):
//   - A revision carries the WHOLE amount of the charge, never a difference. The LATEST revision of an `id` (the highest `revision`) wins; an earlier one is replaced, not added to. A repeated or lost message therefore
//     cannot add or drop money twice. A total keeps the last amount seen per `id` and counts only the change from it.
//   - `time` is the time of the CHARGE (when the call or the machine run happened). It is the same in every revision of an `id`, so a final amount that arrives after midnight stays on the day the charge was made.
//   - `priceVersion` names the price table the amount was worked out with, so a later change of prices never rewrites an old charge.
//
// A usage event is a COUNTER, not a chained record: it has no sequence number and no hash, and a writer may not add them. (Audit events are chained; money totals are summed.)
//
// UNFROZEN: the collector (EVENTS-2) stores the latest revision of each charge; the gateway's writer is a later step (EVENTS-5). Keep it minimal until it exists.
//
// As with the audit event there are two schemas: `UsageEventV1Schema` (strict, a writer's) and `UsageEventReaderSchema` (tolerant: a kind, purpose or basis a newer Code adds stays a string, an unknown member is dropped).
import { z } from "zod";
import { EventCompanySchema, EventIdSchema, EventTimeSchema, ReaderCompanySchema, ReaderEventIdSchema, ReaderTimeSchema, SubjectIdSchema, type ReadList } from "./parts.js";

/** What was bought: a model call, or machine time. */
export const USAGE_KINDS = ["ai_call", "machine_time"] as const;
/** What the spend was for (the design's list: a task, getting ready, an answer, learning, a review, an eval). */
export const USAGE_PURPOSES = ["task", "getting_ready", "answer", "learning", "review", "eval"] as const;
/** Whether the amount is still an estimate or is the final one. */
export const USAGE_BASES = ["estimate", "final"] as const;
/** The most cost tags a usage event may carry. */
export const USAGE_COST_TAGS_MAX = 10;

const whole = z.number().int().min(0);
const NameSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u);
// No `team`: there are no teams yet. It joins the scope with the feature that gives it a meaning (a reader already drops a member it does not know, so no old row breaks).
const ScopeSchema = z.strictObject({ project: SubjectIdSchema.optional(), person: SubjectIdSchema.optional(), task: SubjectIdSchema.optional(), run: SubjectIdSchema.optional() });
const CostTagsSchema = z.record(z.string().regex(/^[a-z][a-z0-9_.-]{0,39}$/u), z.string().max(64)).refine((tags) => Object.keys(tags).length <= USAGE_COST_TAGS_MAX, `at most ${String(USAGE_COST_TAGS_MAX)} cost tags`);

const common = {
  v: z.literal(1),
  id: EventIdSchema,
  /** 1 for the first amount of this charge; each later amount of the same `id` is one higher. The highest revision wins. */
  revision: z.number().int().min(1),
  basis: z.enum(USAGE_BASES),
  company: EventCompanySchema,
  /** The time of the charge; the same in every revision of this `id`. */
  time: EventTimeSchema,
  purpose: z.enum(USAGE_PURPOSES),
  scope: ScopeSchema.optional(),
  /** The whole amount of this revision, in millionths of a US dollar. */
  amountUsdMicros: whole,
  priceVersion: NameSchema,
  costTags: CostTagsSchema.optional(),
};

const AiCallSchema = z.strictObject({
  ...common,
  kind: z.literal("ai_call"),
  provider: NameSchema,
  model: z.string().regex(/^[A-Za-z0-9_.:/@-]{1,128}$/u),
  tokens: z.strictObject({ input: whole, output: whole, cacheRead: whole.optional(), cacheWrite: whole.optional() }),
});
const MachineTimeSchema = z.strictObject({
  ...common,
  kind: z.literal("machine_time"),
  machineSize: NameSchema,
  /** Whole seconds, so a total built from differences never drifts. */
  seconds: whole,
});

/** The usage event a writer sends: an AI call or machine time. No `seq`, no hash. */
export const UsageEventV1Schema = z.discriminatedUnion("kind", [AiCallSchema, MachineTimeSchema]);
export type UsageEventV1 = z.infer<typeof UsageEventV1Schema>;

// ---- the tolerant reader --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const text = (max: number) => z.string().min(1).max(max);
/** The usage event a client keeps of what Code served. Unknown kinds, purposes and bases stay strings; the members of a kind it does not know are dropped. */
export const UsageEventReaderSchema = z.object({
  v: z.number().int().min(1),
  id: ReaderEventIdSchema,
  revision: z.number().int().min(1),
  basis: text(40),
  company: ReaderCompanySchema,
  time: ReaderTimeSchema,
  kind: text(60),
  purpose: text(60),
  scope: z.object({ project: text(256).optional(), person: text(256).optional(), task: text(256).optional(), run: text(256).optional() }).optional(),
  amountUsdMicros: whole,
  priceVersion: text(64),
  costTags: z.record(z.string(), z.string()).optional(),
  provider: text(64).optional(),
  model: text(128).optional(),
  tokens: z.object({ input: whole, output: whole, cacheRead: whole.optional(), cacheWrite: whole.optional() }).optional(),
  machineSize: text(64).optional(),
  seconds: whole.optional(),
});
export type UsageEventRead = z.infer<typeof UsageEventReaderSchema>;

/** One usage event as a client reads it, or `undefined` when the value is not one. */
export function readUsageEvent(value: unknown): UsageEventRead | undefined {
  const parsed = UsageEventReaderSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The usage events of a list that read, and how many entries did not (a value that is not a list gives nothing and skips nothing). */
export function readUsageEvents(value: unknown): ReadList<UsageEventRead> {
  const list: ReadList<UsageEventRead> = { events: [], skipped: 0 };
  if (!Array.isArray(value)) return list;
  for (const entry of value as unknown[]) {
    const event = readUsageEvent(entry);
    if (event === undefined) list.skipped++;
    else list.events.push(event);
  }
  return list;
}
