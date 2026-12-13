// The task standing as a CLIENT reads it: where one task stands for the person reading it (phase, step, the strip, the pill, who it waits on, the moves they may make). Code computes it (`taskStandingFor`) and serves it on the task read
// (`GET /v1/dev/tasks/{taskId}`, `standing`); a client builds against THIS reader, which is tolerant by design: unknown keys pass through, every key a newer Code may add a value to is a plain string (not an enum), and `actions` is read with a LOOSE
// offer reader that SKIPS any offer whose id the reader does not know, so a newer Code never fails a task answer for an older client. Words travel with the keys: an unknown key still draws with its words and tone.
//
// This package imports nothing of Code's, so the keys, tones, words and action ids a client may want to recognise are inlined below; `tests/contract/code-api-standing.test.ts` proves they equal the ones Code computes with.
import { z } from "zod";
import { TaskStatusReaderSchema } from "./task-status.js";
import { TaskRowViewWireSchema, TaskViewWireSchema } from "./task-view.js";

/** The pill keys Code serves today (a newer Code may add one: read `pill.key` as a string). */
export const STANDING_PILL_KEYS = ["needs_you", "needs_role", "working", "fixing", "waiting", "in_review", "stopped", "merged", "closed"] as const;
export const STANDING_PILL_TONES = ["attention", "running", "ok", "idle"] as const;
/** The words, tone and icon key of each pill (the `needs_role` pill's words are in `STANDING_NEEDS_ROLE_WORDS`). A client draws the words Code serves; this table is for a client that wants to recognise them. */
export const STANDING_PILLS: Readonly<Record<(typeof STANDING_PILL_KEYS)[number], { words: string; tone: (typeof STANDING_PILL_TONES)[number]; icon: string }>> = {
  needs_you: { words: "Needs you", tone: "attention", icon: "alert" },
  needs_role: { words: "Needs the task owner", tone: "attention", icon: "alert" },
  working: { words: "Rovara is working", tone: "running", icon: "arc" },
  fixing: { words: "Rovara is fixing it", tone: "running", icon: "arc" },
  waiting: { words: "Waiting", tone: "running", icon: "clock" },
  in_review: { words: "In review", tone: "ok", icon: "ring" },
  stopped: { words: "Stopped", tone: "idle", icon: "dash" },
  merged: { words: "Merged", tone: "ok", icon: "tick" },
  closed: { words: "Closed", tone: "idle", icon: "dash" },
};
export const STANDING_NEEDS_ROLE_WORDS: Readonly<Record<string, string>> = { task_owner: "Needs the task owner", project_admin: "Needs a project admin", company_admin: "Needs a company admin" };
export const STANDING_ROLE_WORDS: Readonly<Record<string, string>> = { task_owner: "task owner", co_owner: "co-owner", project_admin: "project admin", company_admin: "company admin" };
/** The action ids Code offers today. An offer whose id is not in the reader's list is skipped, never a failure. */
export const STANDING_ACTION_IDS: readonly string[] = [
  "plan.approve", "plan.approve-anyway", "plan.request-changes", "plan.reject", "hold.release",
  "step.retry", "work.send-back", "findings.resolve",
  "feedback.fix", "feedback.dismiss", "feedback.answer",
  "feedback.retry-review", "pull-request.keep", "task.close",
  "task.stop", "task.merge", "task.continue",
  "task.review", "task.retry-reviews", "pull-request.open", "task.answer",
  "people.view", "people.add", "people.set-role",
  "people.take-ownership", "task.remind-admins", "design.first", "task.keep-going",
  "prompt_check.edit", "prompt_check.delete", "prompt_check.add",
];

const Binding = z.object({ revision: z.number().int().min(0), digest: z.string().optional() }).passthrough();
/** One offer as a client reads it: ids and risks are plain strings, unknown keys pass through. */
export const LooseActionOfferSchema = z.object({ id: z.string().min(1).max(80), label: z.string().min(1).max(120), risk: z.string().min(1).max(40), needsDialog: z.boolean(), binding: Binding }).passthrough();
export type LooseActionOffer = z.infer<typeof LooseActionOfferSchema>;

/**
 * The offers a client can use: every entry that reads as an offer AND names an action the client knows (`known`, the client's own pinned list: by default this package's ids). An entry it does not know, or that does not read, is skipped,
 * never a failure. A value that is not a list reads as no offers.
 */
export function readLooseOffers(value: unknown, known: readonly string[] = STANDING_ACTION_IDS): LooseActionOffer[] {
  if (!Array.isArray(value)) return [];
  const offers: LooseActionOffer[] = [];
  for (const entry of value as unknown[]) {
    const parsed = LooseActionOfferSchema.safeParse(entry);
    if (parsed.success && known.includes(parsed.data.id)) offers.push(parsed.data);
  }
  return offers;
}

const Keyed = z.object({ key: z.string().min(1).max(60), words: z.string().max(200) }).passthrough();
const Step = z.object({ key: z.string().min(1).max(60), title: z.string().max(200), state: z.string().min(1).max(40), phase: z.string().max(60).optional() }).passthrough();

const standingShape = {
  phase: Keyed.optional(),
  step: Step.optional(),
  steps: z.array(Step).max(40).optional(),
  pill: z.object({ key: z.string().min(1).max(60), words: z.string().min(1).max(200), tone: z.string().min(1).max(40), icon: z.string().max(40).optional() }).passthrough(),
  waitingOn: z.object({ role: z.string().min(1).max(60), words: z.string().max(200) }).passthrough().optional(),
};

/** The tolerant reader of `standing` (a client that cannot be sure of its Code's version). A standing with no `actions` member reads as no offers; the offers it keeps are `readLooseOffers`'. */
export const TaskStandingSchema = z.object({ ...standingShape, actions: z.unknown().optional().transform((value) => readLooseOffers(value)) }).passthrough();
export type TaskStanding = z.infer<typeof TaskStandingSchema>;

/** The same shape as the route table names it (`tasks.read`): the offers are an untyped list here (a schema with a transform has no JSON Schema), and a client reads them with `TaskStandingSchema`. */
export const TaskStandingWireSchema = z.object({ ...standingShape, actions: z.array(z.unknown()).optional() }).passthrough();

/**
 * Where a task stands as a WORK-LIST ROW says it (`GET /v1/dev/tasks?detail=1` and `?involved=1`, member `standing`): the pill, phase, step and who it waits on for the person reading, from the same rule as the task read's `standing`. A row
 * carries neither the offers (`actions`) nor the strip (`steps`): those are the task read's. Tolerant like `TaskStandingSchema`: unknown members pass through, keys are plain strings, and the pill carries its own words and tone.
 */
export const TaskRowStandingSchema = z.object({ phase: standingShape.phase, step: standingShape.step, pill: standingShape.pill, waitingOn: standingShape.waitingOn }).passthrough();
export type TaskRowStanding = z.infer<typeof TaskRowStandingSchema>;

/**
 * What a client reads off a work-list row (or an involved-list row) for its status: `standing` (this reader's pill) and `statusView` (the person-free status line, `taskStatusText`). A member a Code without it does not serve, or one that does
 * not read, is absent (never a parse failure): the client then falls back or says "Status unavailable". Every other member of the row passes through.
 */
export const TaskListRowStatusSchema = z.object({
  standing: TaskRowStandingSchema.optional().catch(undefined),
  statusView: TaskStatusReaderSchema.optional().catch(undefined),
  /** ONE-PLAN 1210 (M3): the row's task view (status word, headline, whose move, the one action, the stop or the wait): the same core as the task read's `view`, so a row and the page cannot disagree. Absent from a Code without it. */
  view: TaskRowViewWireSchema.optional().catch(undefined),
}).passthrough();
export type TaskListRowStatus = z.infer<typeof TaskListRowStatusSchema>;

/**
 * The limit a spending stop stopped a task at, as the task read says it (`GET /v1/dev/tasks/{taskId}`), beside the words that are unchanged: `workflow.stop` (the blocked step's limit, present only while the step is blocked by that stop) and,
 * on each `operations` entry the answer carries, `stopLimit` (the limit that stopped that run). `limit` is a plain string a client reads against the limits it knows (`task`, `project_task`, `company_day`, `org`, `member`, `project`, `upkeep`, `other`):
 * a limit a newer Code adds still reads. Tolerant like the rest of the read: a value that does not read is absent, never a parse failure, and every other member passes through.
 */
export const TaskStopReadSchema = z.object({
  workflow: z.object({ stop: z.object({ limit: z.string().min(1).max(40) }).passthrough().optional().catch(undefined) }).passthrough().optional().catch(undefined),
  // An entry that is not an object passes through as it is: one odd entry never drops the list.
  operations: z.array(z.union([z.object({ stopLimit: z.string().min(1).max(40).optional().catch(undefined) }).passthrough(), z.unknown()])).optional().catch(undefined),
}).passthrough();
export type TaskStopRead = z.infer<typeof TaskStopReadSchema>;

/** ONE-PLAN 1210 (M3): the task read's `view`, the full task view for the person reading (read tolerantly: a view that does not read is absent, never a failure). */
export const TaskReadViewMemberSchema = TaskViewWireSchema.optional().catch(undefined);
