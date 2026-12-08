// The words of a change to the company record (design 6.6): what changes, what it was, what it becomes and what that does, in FIXED sentences. Preview shows them and Save keeps them (one function, so the two agree).
// A sentence is a constant with a model's or a job's name in it; nothing here is worked out by an AI and nothing says more than the rule does today:
//   - a rule is recorded now and read by the pick rule (design 3), so its sentence says what it will do;
//   - a model's rating is said only where the install has rating data (`ratings.ts`); an install without it does not claim "not rated".
import { PATTERN_STEPS, SETUP_KIND_FOR, SETUP_KIND_WORDS, SLOT_WORDS, modelCompany, modelDisplayName, type ModelIdentifier, type ModelPin, type ModelPins, type ModelPolicyChange, type ModelRules, type ModelSetup, type StageId } from "@agentx/contracts";
import { belowTheBar, type CheckingJob, type ModelRatingsReader } from "./ratings.js";

export const JOB_LABEL: Record<StageId, string> = {
  understand: "Understand", plan: "Plan", plan_check: "Plan check", build: "Build", code_review: "Code review", security_review: "Security review", pull_request: "Pull request",
};
const CHECKING: ReadonlySet<StageId> = new Set<StageId>(["plan_check", "code_review", "security_review"]);
/** The jobs, in the order a task runs them. */
const ORDER: readonly StageId[] = ["understand", "plan", "plan_check", "build", "code_review", "security_review", "pull_request"];

export interface RecordView { rules: ModelRules; pins: ModelPins; setup?: ModelSetup | undefined }
export interface DescribeInput {
  before: RecordView;
  after: RecordView;
  ratings: ModelRatingsReader;
  /** The models this install can serve now (to count the models a rule takes out of or puts into Rovara's picks). */
  servable: readonly ModelIdentifier[];
}

const nameOf = (model: ModelIdentifier): string => modelDisplayName(model.modelId);
const sameModel = (a: ModelIdentifier | undefined, b: ModelIdentifier | undefined): boolean => a?.provider === b?.provider && a?.modelId === b?.modelId;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** "6 Dec" (UTC), the date an accept shows. */
const dayOf = (iso: string): string => { const date = new Date(iso); return `${String(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]!}`; };

/** What a pin reads as: the model, and whether a person made it. A pin that carries only a setting reads as Rovara picking, with that setting. */
export function pinWords(pin: ModelPin | undefined): string {
  if (pin === undefined) return "Rovara picks";
  if (pin.model === undefined) return "Rovara picks, with your settings";
  return `${nameOf(pin.model)}${pin.keptFromBefore === true ? " (kept from your earlier settings)" : ""}`;
}

/** Whether two pins are the same choice (the model and the settings that travel with it); who made it, when, and a lock do not count. */
export function sameChoice(a: ModelPin | undefined, b: ModelPin | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return sameModel(a.model, b.model) && a.thinkingLevel === b.thinkingLevel && sameModel(a.fallbackModel, b.fallbackModel) && JSON.stringify(a.differentFrom) === JSON.stringify(b.differentFrom);
}

const listWords = (value: "all" | readonly string[]): string => (value === "all" ? "all" : value.length === 0 ? "none" : value.join(", "));

export const RULE_WORDS = {
  sources: "Sources Rovara may use",
  rovaraAi: "If your own key cannot do a job",
  makers: "Model makers allowed",
  minimumTier: "Always use the strongest checks, even for small changes",
} as const;
const ROVARA_AI_WORDS: Record<ModelRules["rovaraAi"], string> = { fallback: "Use Rovara's AI, and say so on the task", never: "Never. Only our own keys" };
const TIER_WORDS: Record<ModelRules["minimumTier"], string> = { small: "Off", standard: "Standard checks at least", risky: "On" };

function ruleChanges(input: DescribeInput): ModelPolicyChange[] {
  const { before, after } = input;
  const out: ModelPolicyChange[] = [];
  if (JSON.stringify(before.rules.sources) !== JSON.stringify(after.rules.sources)) {
    out.push({ what: RULE_WORDS.sources, before: listWords(before.rules.sources), after: listWords(after.rules.sources), effects: ["Rovara picks only from these sources. A job pinned to a model on another source keeps it until you change the pin."] });
  }
  if (before.rules.rovaraAi !== after.rules.rovaraAi) {
    out.push({
      what: RULE_WORDS.rovaraAi, before: ROVARA_AI_WORDS[before.rules.rovaraAi], after: ROVARA_AI_WORDS[after.rules.rovaraAi],
      effects: [after.rules.rovaraAi === "never" ? "A job your own key cannot do will not run on Rovara's AI." : "A job your own key cannot do may run on Rovara's AI, and the task will say so."],
    });
  }
  if (JSON.stringify(before.rules.makersAllowed) !== JSON.stringify(after.rules.makersAllowed)) out.push(...makerChanges(input));
  if (before.rules.minimumTier !== after.rules.minimumTier) {
    out.push({
      what: RULE_WORDS.minimumTier, before: TIER_WORDS[before.rules.minimumTier], after: TIER_WORDS[after.rules.minimumTier],
      effects: [after.rules.minimumTier === "risky" ? "Every change gets the strongest checks, even a small one." : after.rules.minimumTier === "standard" ? "No change gets lighter checks than a standard one." : "Small changes may get lighter checks again."],
    });
  }
  return out;
}

const allowed = (rules: ModelRules, maker: string): boolean => rules.makersAllowed === "all" || rules.makersAllowed.includes(maker);
const countWords = (count: number): string => `${String(count)} model${count === 1 ? "" : "s"}`;

function makerChanges(input: DescribeInput): ModelPolicyChange[] {
  const { before, after, servable } = input;
  const makers = [...new Set(servable.map(modelCompany))].sort();
  const leaving = makers.filter((maker) => allowed(before.rules, maker) && !allowed(after.rules, maker));
  const joining = makers.filter((maker) => !allowed(before.rules, maker) && allowed(after.rules, maker));
  const effects: string[] = [];
  for (const maker of leaving) {
    const count = servable.filter((model) => modelCompany(model) === maker).length;
    const pinned = ORDER.filter((stage) => { const model = after.pins[stage]?.model; return model !== undefined && modelCompany(model) === maker; });
    effects.push(`${countWords(count)} of ${maker} leave Rovara's picks. ${pinned.length === 0 ? "No job is pinned to one." : `${pinned.map((stage) => JOB_LABEL[stage]).join(", ")} ${pinned.length === 1 ? "is" : "are"} pinned to one and keep${pinned.length === 1 ? "s" : ""} it until you change the pin.`}`);
  }
  for (const maker of joining) effects.push(`${countWords(servable.filter((model) => modelCompany(model) === maker).length)} of ${maker} join Rovara's picks.`);
  if (effects.length === 0) effects.push("Rovara picks only from the makers allowed.");
  return [{ what: RULE_WORDS.makers, before: listWords(before.rules.makersAllowed), after: listWords(after.rules.makersAllowed), effects }];
}

function pinEffects(stage: StageId, was: ModelPin | undefined, now: ModelPin | undefined, input: DescribeInput): string[] {
  const job = JOB_LABEL[stage];
  if (now === undefined) return [`${job} goes back to Rovara picks.`];
  const effects: string[] = [];
  if (now.keptFromBefore === true) return [`${job} keeps running on this model until you change it or let Rovara pick.`];
  if (now.model !== undefined && CHECKING.has(stage)) {
    const name = nameOf(now.model);
    if (belowTheBar(input.ratings, now.model, stage as CheckingJob)) {
      if (now.accept !== undefined) {
        effects.push(`${now.accept.by} accepts that ${name} may miss problems and may block correct changes. Recorded with the name and the date, ${dayOf(now.accept.at)}. Shown on every task.`);
      } else {
        effects.push(`${name} is not rated for ${job.toLowerCase()}. ${job} will give notes only and cannot block. Every task and pull request will say so.`);
      }
    }
  }
  if (stage === "security_review") effects.push("Code review is not changed.");
  if (stage === "code_review") effects.push("Security review is not changed.");
  if (was === undefined && now !== undefined && effects.length === 0) effects.push(`${job} uses this model on every task until you change it or let Rovara pick.`);
  return effects;
}

function pinChanges(input: DescribeInput): ModelPolicyChange[] {
  const out: ModelPolicyChange[] = [];
  for (const stage of ORDER) {
    const was = input.before.pins[stage];
    const now = input.after.pins[stage];
    const acceptChanged = JSON.stringify(was?.accept) !== JSON.stringify(now?.accept);
    if (sameChoice(was, now) && !acceptChanged && (was?.keptFromBefore === true) === (now?.keptFromBefore === true)) continue;
    out.push({ what: JOB_LABEL[stage], before: pinWords(was), after: pinWords(now), effects: pinEffects(stage, was, now, input).slice(0, 8) });
  }
  return out;
}

/** What a setup reads as: its pattern, and for a pattern the two models. */
export function setupWords(setup: ModelSetup | undefined): string {
  if (setup === undefined) return "No setup: each step follows its own setting";
  if (setup.pattern === "customize") return setup.slots === undefined ? "Customize" : `Customize (Strong ${nameOf(setup.slots.strong)}, Fast ${nameOf(setup.slots.fast)})`;
  return setup.slots === undefined ? SETUP_KIND_WORDS[setup.pattern] : `${SETUP_KIND_WORDS[setup.pattern]} (Strong ${nameOf(setup.slots.strong)}, Fast ${nameOf(setup.slots.fast)})`;
}

const sameSetup = (a: ModelSetup | undefined, b: ModelSetup | undefined): boolean => {
  const strip = (setup: ModelSetup | undefined): unknown => (setup === undefined ? null : { pattern: setup.pattern, slots: setup.slots, stepUp: setup.stepUp, replaced: setup.replaced });
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
};

function setupChanges(input: DescribeInput): ModelPolicyChange[] {
  const { before, after } = input;
  if (sameSetup(before.setup, after.setup)) return [];
  const now = after.setup;
  const effects: string[] = [];
  if (now === undefined) effects.push("Every step follows its own setting again.");
  else if (now.pattern === "customize") effects.push("Each step runs on the model set for it in the table below.");
  else {
    const pattern = now.pattern;
    const slotOf = PATTERN_STEPS[pattern];
    const onStrong = ORDER.filter((stage) => slotOf[stage] === "strong").map((stage) => JOB_LABEL[stage]);
    const onFast = ORDER.filter((stage) => slotOf[stage] === "fast").map((stage) => JOB_LABEL[stage]);
    effects.push(SETUP_KIND_FOR[pattern]);
    if (onStrong.length > 0) effects.push(`${SLOT_WORDS.strong}: ${onStrong.join(", ")}.`);
    if (onFast.length > 0) effects.push(`${SLOT_WORDS.fast}: ${onFast.join(", ")}.`);
    if (pattern === "lowest_cost") effects.push("The security review moves to the Strong model for a change that is High risk.");
    effects.push("The settings of a single step in the table (its model, its \"different model from\" rule, its fallback model and its thinking level) are not used while a pattern is chosen; choose Customize to use them again.");
  }
  if (now !== undefined && now.slots !== undefined && now.stepUp) effects.push("Rovara moves one step to the Strong model when the checks still fail after a fix, an answer cannot be written in its format, or the change is High risk. Each switch is said on the task.");
  if (now !== undefined && now.slots !== undefined && !now.stepUp) effects.push("Rovara will not move any step to the Strong model by itself.");
  return [{ what: "Model setup", before: setupWords(before.setup), after: setupWords(now), effects: effects.slice(0, 8) }];
}

/** Every change from `before` to `after`, the setup first, then rules, then the jobs in the order a task runs them, each in its fixed words. */
export function describeChanges(input: DescribeInput): ModelPolicyChange[] {
  return [...setupChanges(input), ...ruleChanges(input), ...pinChanges(input)];
}

const TIER_ORDER: Record<ModelRules["minimumTier"], number> = { small: 0, standard: 1, risky: 2 };
/** The changes of a company's RULES that make it less safe (the pin changes are read by `classify.ts`): more of Rovara's AI, lighter checks, a new AI company. Each needs the same approval a weaker model needs. */
export function ruleLessSafe(before: ModelRules, after: ModelRules): string[] {
  const found: string[] = [];
  if (before.rovaraAi === "never" && after.rovaraAi === "fallback") found.push("Lets a job your own key cannot do run on Rovara's AI");
  if (TIER_ORDER[after.minimumTier] < TIER_ORDER[before.minimumTier]) found.push("Lowers the checks that small changes get");
  if (after.makersAllowed === "all") {
    if (before.makersAllowed !== "all") found.push("Allows the models of every AI company");
  } else if (before.makersAllowed !== "all") {
    for (const maker of after.makersAllowed) if (!before.makersAllowed.includes(maker)) found.push(`Lets Rovara send data to a new AI company (${maker})`);
  }
  return found;
}
