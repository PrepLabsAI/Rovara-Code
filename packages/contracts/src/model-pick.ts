// What a task step runs on, and why (model system slice 4, the kept part): the pick record, its fixed reason codes and the one set of words every surface shows (the task page, the pull request, Slack and Linear).
//
// The record names the job, the model and where it runs, ONE reason code, and who decided: a company's pin, a pin kept from before, an owner's accept of a model below the bar, or a person's change for this one task.
// Rovara decides none of it: there is no rule here that picks a model by a change's tier or a model's rating (owner decisions 2026-12-07). It holds no model table and no model id of its own: every model in it is one a
// person set. It is stored beside the step it is about (the operation's recorded model choice) and read tolerantly: a record from a build that did not write one reads as "no pick recorded", and a record with a code
// this build does not know reads as no pick.
//
// A low monthly budget never changes a model anywhere (owner decision 2026-12-06): money stops a task and asks.
import { z } from "zod";
import { prettyModelName } from "./model-display-name.js";

/** The jobs a pick is recorded for. The understand and plan steps share one. */
export const PICK_JOBS = ["plan", "build", "plan_check", "code_review", "security_review"] as const;
export const PickJobSchema = z.enum(PICK_JOBS);
export type PickJob = z.infer<typeof PickJobSchema>;

/** The version of the words and codes, written with every pick, so a stored pick says which build made it. */
export const PICK_RULE_VERSION = 1;

/** The ONE reason of a pick. */
export const PICK_RULE_CODES = ["PINNED", "KEPT_FROM_BEFORE", "CHANGED_FOR_TASK", "BELOW_BAR_ACCEPTED"] as const;
export const PickRuleCodeSchema = z.enum(PICK_RULE_CODES);
export type PickRuleCode = z.infer<typeof PickRuleCodeSchema>;

const Name = z.string().min(1).max(64);
const Person = z.string().min(1).max(200);
const Instant = z.string().datetime();

/** Who decided: a pin of the company, or a person's change for this one task. */
export const PICK_DECIDERS = ["pin", "task_override"] as const;

export const ModelPickSchema = z.object({
  job: PickJobSchema,
  model: z.object({ provider: Name, modelId: z.string().min(1).max(200) }).strict(),
  /** Where it runs: `rovara` is Rovara's own AI; otherwise the company's own source. */
  source: Name,
  rule: PickRuleCodeSchema,
  by: z.enum(PICK_DECIDERS),
  /** The person behind a pin, an accept or a change for this task, and when. */
  who: z.object({ by: Person, at: Instant }).strict().optional(),
  ruleVersion: z.number().int().min(1),
}).strict();
export type ModelPick = z.infer<typeof ModelPickSchema>;

const day = (at: string): string => at.slice(0, 10);

/** The one set of words for a pick, the same on every surface. `who` is a person's own text: the caller makes the line inert for its surface. */
export function pickWords(pick: Pick<ModelPick, "rule" | "who">): string {
  const person = pick.who?.by ?? "a person";
  const when = pick.who === undefined ? "" : ` on ${day(pick.who.at)}`;
  switch (pick.rule) {
    case "PINNED": return `pinned by ${person}${when}`;
    case "KEPT_FROM_BEFORE": return "kept from your earlier settings";
    case "CHANGED_FOR_TASK": return `changed for this task by ${person}`;
    case "BELOW_BAR_ACCEPTED": return `below Rovara's bar, accepted by ${person}${when}`;
  }
}

const JOB_WORDS: Readonly<Record<PickJob, string>> = { plan: "Plan", build: "Build", plan_check: "Plan check", code_review: "Code review", security_review: "Security review" };
export const pickJobWords = (job: PickJob): string => JOB_WORDS[job];

/** One line for a pick: "Code review: Claude Opus 5.5 (pinned by Priya on 2026-12-01)". The model name is the pretty name of its id. */
export function pickLine(pick: ModelPick): string {
  return `${JOB_WORDS[pick.job]}: ${prettyModelName(pick.model.modelId).slice(0, 60)} (${pickWords(pick)})`;
}

// ---- A person's change for one task ----

/**
 * The changes a person can make for ONE task. Today one: a model for one job. (A later release may add more; the `mode` field is there so that is additive.) A task's own change is read only by the model choice for that
 * task, as the person's setting (above a company pin, below a company lock).
 */
export const TASK_MODEL_CHANGE_MODES = ["one_job"] as const;

/** What a person sends: the job and the model. The server writes who and when. */
export const TaskModelChangeInputSchema = z.object({
  mode: z.enum(TASK_MODEL_CHANGE_MODES),
  job: PickJobSchema,
  model: z.object({ provider: Name, modelId: z.string().min(1).max(200) }).strict(),
}).strict();
export type TaskModelChangeInput = z.infer<typeof TaskModelChangeInputSchema>;

/** What a person changed for ONE task, as the task record keeps it. `by` and `at` are the live person and the time of the change. */
export const TaskModelChangeSchema = TaskModelChangeInputSchema.extend({ by: Person, at: Instant }).strict();
export type TaskModelChange = z.infer<typeof TaskModelChangeSchema>;

// ---- What a task shows of its picks ----

const PICK_ORDER: readonly PickJob[] = ["plan", "plan_check", "build", "code_review", "security_review"];

/** The newest pick of each job (the list is oldest first), in the order the task page shows jobs. A record this build cannot read is not a pick (it never fails a read). */
export function latestPicks(picks: ReadonlyArray<unknown>): ModelPick[] {
  const newest = new Map<PickJob, ModelPick>();
  for (const candidate of picks) {
    const parsed = ModelPickSchema.safeParse(candidate);
    if (parsed.success) newest.set(parsed.data.job, parsed.data);
  }
  return PICK_ORDER.flatMap((job) => { const found = newest.get(job); return found === undefined ? [] : [found]; });
}

/** The lines a task shows for its picks (the same words on the task page, the pull request, Slack and Linear); each line is for the caller to make inert for its surface. */
export const modelPickLines = (picks: readonly ModelPick[]): string[] => picks.map(pickLine);
