// What Rovara picked for a task, and why (model system design 2.6, 3.5): the pick record, the fixed rule codes and the one set of words every surface shows (the task page, the pull request, Slack and Linear).
//
// The record names the job, the model and where it runs, the change tier and its reasons, ONE rule code, how the model is rated for the job, and who decided (Rovara's rule, a company pin, or a person's change for this task).
// It holds no model table and no model id of its own: every model in it is one the rule was handed. It is stored beside the step it is about (the operation's recorded model choice) and read tolerantly: a record
// from a build that did not write one reads as "no pick recorded", and a record with a code this build does not know shows the generic line.
//
// A low monthly budget is not an input of the rule anywhere (owner decision 2026-12-06): money stops a task and asks; it never swaps a model.
import { z } from "zod";
import type { ModelPin } from "./app-model-selection.js";
import { prettyModelName } from "./model-display-name.js";
import { RatingSourceSchema } from "./model-ratings.js";
import { canonicalModelName, modelCompany, type ModelIdentifier } from "./models-node.js";

/** How strong the checks of a change are: a small change may get a lower-cost builder, a risky one always gets the strongest checks. */
export const MODEL_TIERS = ["small", "standard", "risky"] as const;
export const ModelTierSchema = z.enum(MODEL_TIERS);

/** The jobs the rule picks for. `quick` (quick answers, summaries, lessons) has no tier. */
export const PICK_JOBS = ["plan", "build", "plan_check", "code_review", "security_review", "quick"] as const;
export const PickJobSchema = z.enum(PICK_JOBS);
export type PickJob = z.infer<typeof PickJobSchema>;
export type PickTier = z.infer<typeof ModelTierSchema>;
/** The checking jobs: a model runs them only as a measured checker (or as notes). */
export const PICK_CHECK_JOBS: readonly PickJob[] = ["plan_check", "code_review", "security_review"];
export const isCheckJob = (job: PickJob): boolean => PICK_CHECK_JOBS.includes(job);

/** The version of the rule, written with every pick, so a stored pick says which rule made it. */
export const PICK_RULE_VERSION = 1;

/** The ONE reason of a pick (design 3.5). */
export const PICK_RULE_CODES = [
  "LOWEST_COST_RATED", "LOWER_COST_SMALL", "STRONGER_THAN_BUILDER", "STRONGEST_RISKY", "PINNED", "KEPT_FROM_BEFORE", "CHANGED_FOR_TASK",
  "ROVARA_AI_FALLBACK", "NOTES_ONLY_NO_RATED", "BELOW_BAR_ACCEPTED", "SAME_AS_BUILDER", "NEXT_BEST_DOING",
] as const;
export const PickRuleCodeSchema = z.enum(PICK_RULE_CODES);
export type PickRuleCode = z.infer<typeof PickRuleCodeSchema>;

const Name = z.string().min(1).max(64);
const Person = z.string().min(1).max(200);
const Instant = z.string().datetime();
const Reason = z.object({ code: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/u), path: z.string().min(1).max(200).optional() }).strict();
export type PickTierReason = z.infer<typeof Reason>;

/** Who decided: Rovara's rule, a pin of the company, or a person's change for this one task. */
export const PICK_DECIDERS = ["rovara", "pin", "task_override"] as const;

/** Why a model somebody set or named was not used. `weaker_than_builder`: a checker that would block, weaker than the model it checks, with no owner's accept (owner decision 2026-12-06: checkers are stronger than the builder). */
export const INSTEAD_OF_WHY = ["refused", "retiring", "not_offered", "failed", "weaker_than_builder"] as const;
const INSTEAD_OF_WORDS: Readonly<Record<(typeof INSTEAD_OF_WHY)[number], string>> = {
  refused: "this company's account refused it", retiring: "it is being retired", not_offered: "it is not offered now", failed: "it failed", weaker_than_builder: "it is a weaker checker than the model it checks",
};

export const ModelPickSchema = z.object({
  job: PickJobSchema,
  model: z.object({ provider: Name, modelId: z.string().min(1).max(200) }).strict(),
  /** Where it runs: `rovara` is Rovara's own AI; otherwise the company's own source. */
  source: Name,
  tier: ModelTierSchema,
  /** Up to three of the tier's own reason codes ("sensitive_path" with the path it touched). */
  reasons: z.array(Reason).max(3),
  rule: PickRuleCodeSchema,
  /** How the model is rated for the job when picked: `unrated` when nobody has rated it. */
  band: z.enum(["full", "light", "none", "unrated"]),
  ratingFrom: z.union([RatingSourceSchema, z.literal("carried")]).optional(),
  by: z.enum(PICK_DECIDERS),
  /** The person behind a pin, an accept or a change for this task, and when. */
  who: z.object({ by: Person, at: Instant }).strict().optional(),
  /** The model this one stands in for, and why (a refusal, a retirement, a model that is no longer offered). */
  insteadOf: z.object({ model: z.string().min(1).max(200), why: z.enum(INSTEAD_OF_WHY) }).strict().optional(),
  /** The company's own source that had no rated model, when Rovara's AI stood in (`ROVARA_AI_FALLBACK`). */
  ownSource: Name.optional(),
  ruleVersion: z.number().int().min(1),
}).strict();
export type ModelPick = z.infer<typeof ModelPickSchema>;

/** The tier's reason in words (the change's own reason code and the path it touched). */
const REASON_WORDS: Readonly<Record<string, string>> = {
  sensitive_path: "a sensitive path", instruction_file: "an instruction file", hook_file: "a hook", env_file: "an environment file", infra_file: "infrastructure",
  large_change: "a large change", ci_privileged: "a privileged CI file", dependency_source: "where dependencies come from", install_script: "an install script",
  incomplete_diff: "a change that could not be read in full",
};
export function tierReasonWords(reasons: readonly PickTierReason[]): string {
  const first = reasons[0];
  if (first === undefined) return "a risky area";
  const what = REASON_WORDS[first.code] ?? first.code.replaceAll("_", " ");
  return first.path === undefined ? what : `${what} (${first.path.slice(0, 80)})`;
}

const day = (at: string): string => at.slice(0, 10);

/** The one set of words for a pick (design 3.5), the same on every surface. `who` is a person's own text: the caller makes the line inert for its surface. */
export function pickWords(pick: Pick<ModelPick, "rule" | "reasons" | "who" | "ownSource">): string {
  const person = pick.who?.by ?? "a person";
  const when = pick.who === undefined ? "" : ` on ${day(pick.who.at)}`;
  switch (pick.rule) {
    case "LOWEST_COST_RATED": return "lowest-cost model rated for this job";
    case "LOWER_COST_SMALL": return "lower-cost model; this change is documents only";
    case "STRONGER_THAN_BUILDER": return "a different model that scores higher than the builder";
    case "STRONGEST_RISKY": return `strongest rated checker, because this change touches ${tierReasonWords(pick.reasons)}`;
    case "PINNED": return `pinned by ${person}${when}`;
    case "KEPT_FROM_BEFORE": return "kept from your earlier settings";
    case "CHANGED_FOR_TASK": return `changed for this task by ${person}`;
    case "ROVARA_AI_FALLBACK": return `on Rovara's AI: no model on ${pick.ownSource ?? "your own sources"} is rated for this job`;
    case "NOTES_ONLY_NO_RATED": return "notes only: no model you can use is rated for this job";
    case "BELOW_BAR_ACCEPTED": return `below Rovara's bar, accepted by ${person}${when}`;
    case "SAME_AS_BUILDER": return "same model as the builder: no other rated model is available";
    case "NEXT_BEST_DOING": return "Rovara has not measured this model for building";
  }
}

const JOB_WORDS: Readonly<Record<PickJob, string>> = { plan: "Plan", build: "Build", plan_check: "Plan check", code_review: "Code review", security_review: "Security review", quick: "Quick answers" };
export const pickJobWords = (job: PickJob): string => JOB_WORDS[job];

/** One line for a pick: "Code review: Claude Opus 5.5 (strongest rated checker, because ...)", and the model it stands in for and why, when it does. The model name is the pretty name of its id. */
export function pickLine(pick: ModelPick): string {
  const instead = pick.insteadOf === undefined ? "" : `; ${prettyModelName(pick.insteadOf.model.slice(pick.insteadOf.model.indexOf("/") + 1)).slice(0, 60)} was not used: ${INSTEAD_OF_WORDS[pick.insteadOf.why]}`;
  return `${JOB_WORDS[pick.job]}: ${prettyModelName(pick.model.modelId).slice(0, 60)} (${pickWords(pick)}${instead})`;
}

/** The maker word a company's rules name: the provider's own word when the list gave one, else the company Rovara recognises the model as. */
export const makerKeyOf = (model: ModelIdentifier, maker?: string): string => (maker !== undefined && maker.length > 0 ? maker.toLowerCase() : modelCompany(model));

/** Whether a person's pin names this model (by canonical name), for the accept that rides on it. */
export const pinNames = (pin: Pick<ModelPin, "model"> | undefined, model: ModelIdentifier): boolean => pin?.model !== undefined && canonicalModelName(pin.model) === canonicalModelName(model);

// ---- A person's change for one task (design 6.5) ----

export const TASK_MODEL_CHANGE_MODES = ["stronger_checks", "lower_cost", "one_job"] as const;
/** One model for one job names the job and the model; the other two changes name neither. */
const namesJobAndModelOnlyForOneJob = (change: { mode: string; job?: unknown; model?: unknown }): boolean =>
  change.mode === "one_job" ? change.job !== undefined && change.model !== undefined : change.job === undefined && change.model === undefined;
/**
 * What a person changed for ONE task: stronger checks (every checking job is picked as for a risky change), lower cost (the build may use a lower-cost model; the checks stay rated), or one model for one job. Kept on the
 * task record beside the workflow; only the rule reads it, as the person's change (step 2 of the rule). `by` and `at` are the live person and the time of the change.
 */
export const TaskModelChangeSchema = z.object({
  mode: z.enum(TASK_MODEL_CHANGE_MODES),
  job: PickJobSchema.optional(),
  model: z.object({ provider: Name, modelId: z.string().min(1).max(200) }).strict().optional(),
  by: Person,
  at: Instant,
}).strict().superRefine((change, context) => {
  if (!namesJobAndModelOnlyForOneJob(change)) context.addIssue({ code: "custom", path: ["job"], message: "one model for one job names the job and the model, and nothing else does" });
});
export type TaskModelChange = z.infer<typeof TaskModelChangeSchema>;
/** What the person sends: the change without who and when (the server writes those). */
export const TaskModelChangeInputSchema = z.object({
  mode: z.enum(TASK_MODEL_CHANGE_MODES),
  job: PickJobSchema.optional(),
  model: z.object({ provider: Name, modelId: z.string().min(1).max(200) }).strict().optional(),
}).strict().superRefine((change, context) => {
  if (!namesJobAndModelOnlyForOneJob(change)) context.addIssue({ code: "custom", path: ["job"], message: "one model for one job names the job and the model, and nothing else does" });
});
export type TaskModelChangeInput = z.infer<typeof TaskModelChangeInputSchema>;

// ---- What a task shows of its picks ----

const PICK_ORDER: readonly PickJob[] = ["plan", "plan_check", "build", "code_review", "security_review", "quick"];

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
