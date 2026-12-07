// #1696, #1697, #1698: the model each step of the company's tasks runs on.
//   rovara company models                          GET  /v1/app/agent-models (any member): each step's setting and model, and the models the gateway offers the company
//   rovara company models set <step> <model-id>    POST /v1/app/agent-models {action: "set", stage, choice, expectedRevision} (a company owner or admin)
//   rovara company models clear <step>             POST /v1/app/agent-models {action: "clear", stage, expectedRevision}
// Steps that share one setting (understand and plan; code review and security review) change together, and the command says so. A model must be on the gateway's list now;
// the provider follows from the model's name (agentModelIdentity), as the server reads it. The revision read first fences the change: a change made meanwhile is refused
// in the server's words and nothing is retried. A change prints what it will do on stderr and asks first, unless --yes.
import {
  ModelSelectionStateReaderSchema, STAGE_EDIT_GROUPS, STAGE_IDS, StepThinkingLevelSchema, agentModelIdentity, agentModelName, agentXError,
  type ModelIdentifier, type StageId, type StageModelChoice,
} from "@agentx/contracts";
import type { DeveloperSessionDeps } from "../developer/session.js";
import { appRequest, result, terminalSafe, type AppResult, type Body } from "../session/app-request.js";
import type { ChangeIo } from "./people.js";

const AGENT_MODELS_PATH = "/v1/app/agent-models";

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

export async function companyStepModels(deps: DeveloperSessionDeps, env: string | undefined): Promise<AppResult> {
  const page = await readPage(deps, env);
  const { state } = page;
  const lines = [
    `The model each step of your company's tasks runs on (setting revision ${state.revision}):`,
    ...state.steps.map(stepLine),
    "Understand and plan share one setting. Code review and security review are each their own.",
    state.reviewDefault === "different-company"
      ? "Rovara picks the model for each step nobody set, by how risky the change is: lower cost where a model is rated for the job, the strongest checker where the change is risky."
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
