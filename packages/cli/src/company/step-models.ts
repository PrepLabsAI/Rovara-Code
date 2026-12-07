// #1696, #1697, #1698: the model each step of the company's tasks runs on.
//   rovara company models                          GET  /v1/app/agent-models (any member): each step's setting and model, and the models the gateway offers the company
//   rovara company models set <step> <model-id>    POST /v1/app/agent-models {action: "set", stage, choice, expectedRevision} (a company owner or admin)
//   rovara company models clear <step>             POST /v1/app/agent-models {action: "clear", stage, expectedRevision}
//   rovara company models setup <pattern>          PUT  /v1/dev/company/model-policy {expectedRevision, pins: {}, setup} (a company owner or admin): two models (Strong, Fast) and a pattern, or Customize (the per-step table above)
// Steps that share one setting (understand and plan; code review and security review) change together, and the command says so. A model must be on the gateway's list now;
// the provider follows from the model's name (agentModelIdentity), as the server reads it. The revision read first fences the change: a change made meanwhile is refused
// in the server's words and nothing is retried. A change prints what it will do on stderr and asks first, unless --yes.
import {
  ModelSelectionStateReaderSchema, SETUP_KINDS, SETUP_KIND_WORDS, SLOT_WORDS, STAGE_EDIT_GROUPS, STAGE_IDS, StepThinkingLevelSchema, agentModelIdentity, agentModelName, agentXError, pickWords,
  type ModelIdentifier, type SetupKind, type SetupSlots, type StageId, type StageModelChoice,
} from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, terminalSafe, type AppResult, type Body } from "../session/app-request.js";
import type { ChangeIo } from "./people.js";

const AGENT_MODELS_PATH = "/v1/app/agent-models";
const MODEL_POLICY_PATH = "/v1/dev/company/model-policy";

type State = ReturnType<typeof ModelSelectionStateReaderSchema.parse>;
type Step = State["steps"][number];
interface OfferedModel { model: string; price?: { inputUsdPerMillion: number; outputUsdPerMillion: number } }
interface Page { env: string; url: string; state: State; offered: OfferedModel[] }

const STAGE_WORDS: Readonly<Record<string, string>> = {
  understand: "understand", plan: "plan", plan_check: "plan check", build: "build", code_review: "code review", security_review: "security review", pull_request: "pull request",
};
const REASON_WORDS: Readonly<Record<string, string>> = {
  COMPANY_LOCK: "locked by your company", PROJECT_CHOICE: "chosen for this step", COMPANY_DEFAULT: "your company's default", PROJECT_SELECTION: "the project's choice",
  PROJECT_DEFAULT: "the project's default", BUILTIN_DEFAULT: "Rovara's default", PERSONAL_PLAN_DEFAULT: "the personal plan's default", RECIPE_DEFAULT: "the recipe's default",
  APPROVED_SAME_MODEL: "the same model as the step it checks, approved", DEFAULT_DIFFERENT_COMPANY: "a different AI company than the step it checks", INSTALL_MODEL: "your company's model",
};

/** A step as the person typed it: `code_review` or `code-review`. */
export function stageOf(typed: string): StageId {
  const stage = typed.trim().toLowerCase().replace(/-/gu, "_");
  if (!(STAGE_IDS as readonly string[]).includes(stage)) throw agentXError("CONFIG_INVALID", `the step is one of ${STAGE_IDS.join(", ")}`);
  return stage as StageId;
}

/** The thinking levels a step's setting takes (the step choice's own list, which has no xhigh). */
type StepThinkingLevel = ReturnType<typeof StepThinkingLevelSchema.parse>;

export function thinkingOf(typed: string | undefined): StepThinkingLevel | undefined {
  if (typed === undefined) return undefined;
  const level = StepThinkingLevelSchema.safeParse(typed.trim().toLowerCase());
  if (!level.success) throw agentXError("CONFIG_INVALID", `the thinking level is one of ${StepThinkingLevelSchema.options.join(", ")}`);
  return level.data;
}

/** The steps that share `stage`'s setting, `stage` first. */
const groupOf = (stage: StageId): StageId[] => {
  const group = STAGE_EDIT_GROUPS.find((members) => (members as readonly string[]).includes(stage)) ?? [stage];
  return [stage, ...group.filter((member) => member !== stage)];
};
const stageWords = (stage: string) => STAGE_WORDS[stage] ?? terminalSafe(stage);
const groupWords = (group: readonly StageId[]) => (group.length === 1 ? `the ${stageWords(group[0]!)} step` : `the ${group.map(stageWords).join(" and ")} steps`);
const nameOf = (model: ModelIdentifier) => terminalSafe(agentModelName(model) ?? `${model.provider}:${model.modelId}`);
const money = (value: number) => `$${value.toFixed(2)}`;

function offeredOf(value: unknown): OfferedModel[] {
  const models = typeof value === "object" && value !== null ? (value as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return [];
  return models.flatMap((entry): OfferedModel[] => {
    if (typeof entry !== "object" || entry === null || typeof (entry as { model?: unknown }).model !== "string") return [];
    const { model, price } = entry as { model: string; price?: { inputUsdPerMillion?: unknown; outputUsdPerMillion?: unknown } };
    const priced = typeof price?.inputUsdPerMillion === "number" && typeof price.outputUsdPerMillion === "number";
    return [{ model, ...(priced ? { price: { inputUsdPerMillion: price.inputUsdPerMillion as number, outputUsdPerMillion: price.outputUsdPerMillion as number } } : {}) }];
  });
}

async function readPage(deps: DeveloperSessionDeps, env: string | undefined): Promise<Page> {
  const answer = await appRequest(deps, env, AGENT_MODELS_PATH);
  const state = ModelSelectionStateReaderSchema.safeParse(answer.body.state);
  if (!state.success) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara answered the step models with something unexpected; try again, or upgrade the CLI");
  return { env: answer.env, url: answer.url, state: state.data, offered: offeredOf(answer.body.offered) };
}

const stepOf = (state: State, stage: StageId): Step | undefined => state.steps.find((step) => step.stage === stage);
const nowWords = (step: Step | undefined) => (step?.effective === undefined ? "no model" : nameOf(step.effective.model));

function stepLine(step: Step): string {
  const label = stageWords(step.stage).padEnd(16);
  const { effective } = step;
  if (effective === undefined) return `  ${label} no model can be used: ${terminalSafe(step.refusal?.words ?? "unknown")}`;
  const notes = [step.setting === null ? "not set" : "set for this step"];
  const reason = REASON_WORDS[effective.reason];
  if (reason !== undefined) notes.push(reason);
  // A newer server's rule or pattern this CLI does not know reads as "unknown" in the reader: say nothing for it rather than guess.
  const picked: string | undefined = effective.pick === undefined ? undefined : pickWords(effective.pick as Parameters<typeof pickWords>[0]);
  if (typeof picked === "string" && !picked.includes("undefined")) notes.push(terminalSafe(picked));
  if (effective.thinkingLevel !== null) notes.push(`thinking ${terminalSafe(effective.thinkingLevel)}`);
  if (effective.sameModelAsChecked) notes.push("the same model as the step it checks");
  if (effective.fallback !== undefined) notes.push(`fell back from ${terminalSafe(effective.fallback.wanted ?? "its first choice")}: ${terminalSafe(effective.fallback.used)}`);
  const price = effective.priceUsdPerMillion === undefined ? "no price" : `${money(effective.priceUsdPerMillion.input)} in, ${money(effective.priceUsdPerMillion.output)} out per million tokens`;
  return `  ${label} ${nameOf(effective.model)} (${notes.join(", ")}; ${price})`;
}

function offeredLine(entry: OfferedModel, state: State): string {
  const choice = state.models.find((row) => agentModelName(row.model) === entry.model);
  const notes = [
    ...(entry.price === undefined ? [] : [`${money(entry.price.inputUsdPerMillion)} in, ${money(entry.price.outputUsdPerMillion)} out per million tokens`]),
    ...(choice?.usable === false ? ["refused lately"] : []),
    ...(choice?.priced === false && state.runLimit.enforced ? ["no price, so not usable under the run limit"] : []),
  ];
  return `  ${terminalSafe(entry.model)}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}`;
}

type SetupState = NonNullable<State["setup"]>;

/** The line that says which setup the company has. */
function setupHeadline(setup: SetupState): string {
  if (setup.pattern === null) return "Model setup: none yet. Every step follows its own setting.";
  const slots = setup.slots === undefined ? "" : ` (Strong ${nameOf(setup.slots.strong)}, Fast ${nameOf(setup.slots.fast)})`;
  return `Model setup: ${SETUP_KIND_WORDS[setup.pattern as SetupKind] ?? terminalSafe(String(setup.pattern))}${slots}${setup.implied === true ? " (your steps' own settings)" : ""}.`;
}

/** What Rovara suggests, said only to a company with no setup of its own: the two models, and the swaps and cautions of the proposal. */
function proposalLines(proposal: NonNullable<SetupState["proposal"]>): string[] {
  const lines = [`Rovara suggests Balanced: Strong ${nameOf(proposal.slots.strong)}, Fast ${nameOf(proposal.slots.fast)}${proposal.oneModel ? " (one model: both slots use it)" : ""}. rovara company models setup balanced`];
  if (proposal.differentMakers === true) lines.push("  Plans and reviews use a different maker than the build.");
  if (proposal.onlyKind === true) lines.push("  This is the only kind of model your source offers.");
  if (proposal.stepUp !== undefined) lines.push(`  Step-up model you can choose: ${nameOf(proposal.stepUp)}`);
  if (proposal.cheaper !== undefined) lines.push(`  A cheaper Fast model you can choose: ${nameOf(proposal.cheaper)}`);
  for (const model of proposal.newHere ?? []) lines.push(`  ${nameOf(model)}: New here, Rovara has no results for it yet.`);
  for (const slot of ["strong", "fast"] as const) { const was = proposal.was?.[slot]; if (was !== undefined) lines.push(`  ${SLOT_WORDS[slot]}: was ${nameOf(was)}.`); }
  return lines;
}

const stepUpLine = (stepUp: boolean): string => `Rovara ${stepUp ? "moves one step to the Strong model when the checks still fail after a fix, an answer cannot be written in its format, or the change is High risk" : "will not move a step to the Strong model by itself"}.`;

function cardLine(card: NonNullable<SetupState["patterns"]>[number]): string | undefined {
  if (card.price === undefined) return undefined;
  return `  ${card.name}: about ${money(card.price.small.typicalMicros / 1_000_000)} for a small change, ${money(card.price.standard.typicalMicros / 1_000_000)} for a standard one${card.price.priced ? "" : " (a rough figure: some prices are not known)"}`;
}

/** What the pattern prices are of, once under the cards: only the Quick path is priced. */
function cardBasisLine(cards: NonNullable<SetupState["patterns"]>): string | undefined {
  const words = cards.find((card) => card.price?.basisWords !== undefined)?.price?.basisWords;
  return words === undefined ? undefined : `  ${terminalSafe(words)}`;
}

/** The setup, in plain lines: its pattern and two models, what Rovara proposes when there is none, and the dated banner when a model is going away. */
function setupLines(state: State): string[] {
  const setup = state.setup;
  if (setup === undefined) return [];
  const lines = [setupHeadline(setup)];
  if (setup.pattern !== null && setup.pattern !== "customize" && setup.slots !== undefined) lines.push(stepUpLine(setup.stepUp));
  if (setup.proposal !== undefined && (setup.pattern === null || setup.implied === true)) lines.push(...proposalLines(setup.proposal));
  if (setup.health?.banner !== undefined) lines.push(terminalSafe(setup.health.banner));
  for (const card of setup.patterns ?? []) { const line = cardLine(card); if (line !== undefined) lines.push(line); }
  const basis = cardBasisLine(setup.patterns ?? []);
  if (basis !== undefined) lines.push(basis);
  return lines;
}

export async function companyStepModels(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const page = await readPage(deps, env);
  const { state } = page;
  const lines = [
    `The model each step of your company's tasks runs on (setting revision ${state.revision}):`,
    ...setupLines(state),
    ...state.steps.map(stepLine),
    "Understand and plan share one setting. Code review and security review are each their own.",
    state.reviewDefault === "different-company"
      ? "Checking steps nobody set use the strongest model of a different AI company than the step they check."
      : "Checking steps nobody set use your company's model.",
    state.runLimit.enforced ? "A run limit is held, so a model with no price can't be used." : "No run limit is held.",
    "Models a step can be set to (offered to your company now):",
    ...(page.offered.length === 0 ? ["  none"] : page.offered.map((entry) => offeredLine(entry, state))),
  ];
  return result(page, { state, offered: page.offered }, `${lines.join("\n")}\n`);
}

function offeredModel(page: Page, typed: string, what: string): ModelIdentifier {
  const name = typed.trim();
  if (!page.offered.some((entry) => entry.model === name)) {
    throw agentXError("CONFIG_INVALID", `${what} ${terminalSafe(name)} isn't offered to your company now; rovara company models lists the models a step can be set to`);
  }
  return agentModelIdentity(name);
}

export interface StepModelFlags { thinking?: StepThinkingLevel; fallback?: string }

export async function companyStepModelSet(deps: DeveloperSessionDeps, env: string | undefined, stage: StageId, model: string, flags: StepModelFlags, io: ChangeIo): Promise<AppResult> {
  const page = await readPage(deps, env);
  const choice: StageModelChoice = {
    model: offeredModel(page, model, "the model"),
    ...(flags.thinking === undefined ? {} : { thinkingLevel: flags.thinking }),
    ...(flags.fallback === undefined ? {} : { fallbackModel: offeredModel(page, flags.fallback, "the backup model") }),
  };
  const group = groupOf(stage);
  const extras = [...(flags.thinking === undefined ? [] : [`thinking ${flags.thinking}`]), ...(choice.fallbackModel === undefined ? [] : [`backup ${nameOf(choice.fallbackModel)}`])];
  io.tell(`This sets ${groupWords(group)} to ${nameOf(choice.model!)}${extras.length === 0 ? "" : ` (${extras.join(", ")})`}; ${stageWords(stage)} runs on ${nowWords(stepOf(page.state, stage))} now.`);
  if (group.length > 1) io.tell(`  ${group.map(stageWords).join(" and ")} share one setting, so both change.`);
  const chosen = page.state.setup?.pattern;
  if (chosen !== undefined && chosen !== null && chosen !== "customize") io.tell(`  Your model setup is ${SETUP_KIND_WORDS[chosen as SetupKind] ?? "a pattern"}, so this step follows it; the model set here is used when you choose customize.`);
  if (!await io.confirm("Apply this change?")) return result(page, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, AGENT_MODELS_PATH, { method: "POST", body: { action: "set", stage, choice, expectedRevision: page.state.revision } });
  const lessSafe = lessSafeOf(answer.body);
  const lines = [`${capital(groupWords(group))} now ${group.length === 1 ? "runs" : "run"} on ${nameOf(choice.model!)}.`, ...lessSafe.map((line) => `  Less safe than before: ${terminalSafe(line)}`)];
  return result(answer, { applied: true, stage, steps: group, choice, revision: answer.body.revision, lessSafe }, `${lines.join("\n")}\n`);
}

export async function companyStepModelClear(deps: DeveloperSessionDeps, env: string | undefined, stage: StageId, io: ChangeIo): Promise<AppResult> {
  const page = await readPage(deps, env);
  const group = groupOf(stage);
  if (group.every((member) => (stepOf(page.state, member)?.setting ?? null) === null)) {
    return result(page, { applied: false, stage, steps: group }, `Nothing is set for ${groupWords(group)}; ${group.length === 1 ? "it follows" : "they follow"} your company's model already.\n`);
  }
  io.tell(`This clears the model set for ${groupWords(group)} (${stageWords(stage)} runs on ${nowWords(stepOf(page.state, stage))} now), so ${group.length === 1 ? "it follows" : "they follow"} your company's model again.`);
  if (!await io.confirm("Apply this change?")) return result(page, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, AGENT_MODELS_PATH, { method: "POST", body: { action: "clear", stage, expectedRevision: page.state.revision } });
  const after = await readPage(deps, env);
  return result(answer, { applied: true, stage, steps: group, revision: answer.body.revision, lessSafe: lessSafeOf(answer.body) },
    `Cleared ${groupWords(group)}; ${stageWords(stage)} now runs on ${nowWords(stepOf(after.state, stage))}.\n`);
}

const lessSafeOf = (body: Body): string[] => (Array.isArray(body.lessSafe) ? body.lessSafe.filter((line): line is string => typeof line === "string") : []);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A pattern as the person typed it: `lowest_cost` or `lowest-cost`, or `customize`. */
export function setupKindOf(typed: string): SetupKind {
  const kind = typed.trim().toLowerCase().replace(/-/gu, "_");
  if (!(SETUP_KINDS as readonly string[]).includes(kind)) throw agentXError("CONFIG_INVALID", `the pattern is one of ${SETUP_KINDS.join(", ")}`);
  return kind as SetupKind;
}

export interface SetupFlags { strong?: string; fast?: string; stepUp?: boolean }

/**
 * `rovara company models setup <pattern>`: choose a pattern (or Customize) and, for a pattern, its two models. The models default to the ones the setup already has, else Rovara's proposal. Nothing is changed before the person says yes;
 * the refusals come back in the server's own words (a model the company cannot call, a pattern without its two models).
 */
export async function companyStepModelSetup(deps: DeveloperSessionDeps, env: string | undefined, pattern: SetupKind, flags: SetupFlags, io: ChangeIo): Promise<AppResult> {
  const page = await readPage(deps, env);
  const current = page.state.setup;
  let slots: SetupSlots | undefined;
  const strong = flags.strong === undefined ? current?.slots?.strong ?? current?.proposal?.slots.strong : offeredModel(page, flags.strong, "the Strong model");
  const fast = flags.fast === undefined ? current?.slots?.fast ?? current?.proposal?.slots.fast : offeredModel(page, flags.fast, "the Fast model");
  if (strong !== undefined && fast !== undefined) slots = { strong, fast };
  if (pattern !== "customize" && slots === undefined) throw agentXError("CONFIG_INVALID", "this pattern needs two models: pass --strong <model-id> and --fast <model-id> (rovara company models lists the models offered to your company)");
  const setup = { pattern, ...(slots === undefined ? {} : { slots }), ...(flags.stepUp === undefined ? {} : { stepUp: flags.stepUp }) };
  io.tell(`This sets your model setup to ${SETUP_KIND_WORDS[pattern]}${slots === undefined ? "" : ` (Strong ${nameOf(slots.strong)}, Fast ${nameOf(slots.fast)})`}.`);
  if (pattern !== "customize") io.tell("  The settings of a single step (its model, its \"different model from\" rule, its fallback model and its thinking level) wait while a pattern is chosen; choose customize to use them again.");
  if (!await io.confirm("Apply this change?")) return result(page, { applied: false }, "Nothing changed.\n");
  const answer = await appRequest(deps, env, MODEL_POLICY_PATH, { method: "PUT", body: { expectedRevision: page.state.revision, pins: {}, setup } });
  const lessSafe = lessSafeOf(answer.body);
  const lines = [`Your model setup is now ${SETUP_KIND_WORDS[pattern]}.`, ...lessSafe.map((line) => `  Less safe than before: ${terminalSafe(line)}`)];
  return result(answer, { applied: true, setup, revision: answer.body.revision, lessSafe }, `${lines.join("\n")}\n`);
}
