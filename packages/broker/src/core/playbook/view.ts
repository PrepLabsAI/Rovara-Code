// "How we work" in Rovara Code: the effective view of a project's process, read-only. It is Cloud's view (`HowWeWorkView`: one stage at a time, six rows each, every value marked with where it comes
// from), worked out from the recipe the project runs (Rovara Code, then the playbook file's layer), the project definition and the project's code settings. A value written in the file is the
// project's; anything else is Rovara's. There is no company guardrail layer in Code, so nothing is locked by "company" (the company's rules are the standing block's, a separate file). A value that
// Rovara keeps for safety is locked by Rovara.
//
// Reviewing stages (the plan check, the review that runs the code and security reviewers, and the pull request feedback review) are not given the file's project-wide rules (`wholeAgentLayers`), so
// those rules are left out of their instructions here too, and the stage carries a fixed note the page can show.
import { mutationCheckItem } from "./mutation-check-item.js";
import {
  HOW_WE_WORK_INSTRUCTION_MAX,
  HOW_WE_WORK_ITEMS_MAX,
  HOW_WE_WORK_LAYERS_MAX,
  HOW_WE_WORK_LINE_MAX,
  HOW_WE_WORK_OVERLAP_NOTE,
  HOW_WE_WORK_REVIEWER_NOTE,
  HOW_WE_WORK_TOOLS_MAX,
  HOW_WE_WORK_WHEN_WORDS,
  HOW_WE_WORK_TOOL_MAX,
  READ_ONLY_TOOLS,
  PLAYBOOK_FILE_PATH,
  ROVARA_CODE_AGENT_ID,
  agentXError,
  developerTaskPolicy,
  redactText,
  type CodeSettings,
  type HowWeWorkFromLesson,
  type HowWeWorkSource,
  type HowWeWorkStage,
  type HowWeWorkView,
  type InstructionLayer,
  type Marked,
  type PlaybookFile,
  type ResolvedRecipe,
  type ResolvedStep,
  type StoredProjectDefinition,
} from "@agentx/contracts";
import { PROJECT_RULE_STAGES, type ProjectRule } from "@preplabsai/rovara-code-api";
import { runningProcessOf, type RunningProcess } from "./process.js";
import { isReviewingStage, wholeAgentLayers } from "./process-reviewers.js";

type Lock = "company" | "rovara";
const mark = <T>(value: T, source: HowWeWorkSource, lockedBy?: Lock): Marked<T> => (lockedBy === undefined ? { value, source, locked: false } : { value, source, locked: true, lockedBy });
/** A line of the page: redacted and cut to the contract's limit after it is composed, by code points. */
const fit = (text: string): string => clip(redactText(text), HOW_WE_WORK_LINE_MAX);
const rovara = (text: string, lockedBy?: Lock): Marked<string> => mark(fit(text), "rovara", lockedBy);
const project = (text: string): Marked<string> => mark(fit(text), "project");

const clip = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
};
/** A line a person wrote, redacted and bounded for the page. */
const line = fit;
const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

interface Inputs {
  running: RunningProcess;
  definition: StoredProjectDefinition | undefined;
  environmentChecks: ReadonlyArray<{ label: string }>;
  /** What the check stage says about whether Rovara can run any check for the project, and the CI steps it could not read; undefined when it could not tell. */
  checkCoverage: HowWeWorkStage["checkCoverage"];
  codeSettings: CodeSettings;
  /** Set on the hosted broker: the rules kept in the app, shown after the file's rows, each as its own row. Absent: the file's rows only, as before. */
  appRules?: readonly ProjectRule[] | undefined;
}

type StepSettings = { model?: { provider: string; modelId: string; thinkingLevel?: string } | null; thinkingLevel?: string | null; tools?: string[]; differentCompanyFrom?: string | null; instructions?: InstructionLayer[] };

/** Who a layer of instructions is from, by the chain entry of the agent that wrote it. */
function layerSource(recipe: ResolvedRecipe, layer: InstructionLayer): HowWeWorkSource {
  const entry = recipe.chain.find((candidate) => candidate.name === layer.agentName);
  if (entry === undefined || entry.builtin) return "rovara";
  return entry.process === true ? "project" : "company";
}
/** A layer the project's process wrote is read from the repository's playbook file, and says so (`file`); Rovara's own layers and a company's are not from that file. */
const layerRows = (recipe: ResolvedRecipe, layers: readonly InstructionLayer[]): Array<Marked<string>> =>
  layers.filter((layer) => layer.text.length > 0).slice(0, HOW_WE_WORK_LAYERS_MAX).map((layer) => {
    const source = layerSource(recipe, layer);
    return { ...mark(clip(redactText(layer.text), HOW_WE_WORK_INSTRUCTION_MAX), source), ...(source === "project" ? { file: PLAYBOOK_FILE_PATH } : {}) };
  });

/** One rule the app keeps, as a row of the page: the project's text with its own id, saying it is set in the app, and the repository it is for when it is for one. */
const ruleRow = (rule: ProjectRule): Marked<string> => ({ ...mark(clip(redactText(rule.text), HOW_WE_WORK_INSTRUCTION_MAX), "project"), id: rule.id, from: "app", ...(rule.repo === undefined ? {} : { repo: rule.repo }) });

/** A rule Rovara made from a lesson a person made permanent (a team rule): its words as a step is told them, the lesson it came from, and the repository it is for when it is for exactly one. It lives in the app, so it says so (`from: "app"`). */
export interface TeamRuleRow { id: string; text: string; /** The lesson it was made from, when that lesson can still be read; absent: the rule is shown without it. */ fromLesson?: HowWeWorkFromLesson | undefined; repo?: string | undefined }
const teamRuleRow = (rule: TeamRuleRow): Marked<string> => ({ ...mark(clip(redactText(rule.text), HOW_WE_WORK_INSTRUCTION_MAX), "project"), id: rule.id, from: "app", ...(rule.fromLesson === undefined ? {} : { fromLesson: { title: clip(fit(rule.fromLesson.title), 80), day: rule.fromLesson.day } }), ...(rule.repo === undefined ? {} : { repo: rule.repo }) });

/** The kinds whose tools are read-only by design, and the kinds that may not change the repository at all. */
const READ_ONLY_KINDS = new Set<string>(["plan", "plan_critic", "review"]);
const CANNOT_WRITE_KINDS = new Set<string>(["plan", "plan_critic", "review", "agent", "approval"]);

/** The check stage, and only it, carries what Rovara can run and the CI steps it could not read; `{}` when it could not tell. */
function coverageFields(kind: string, checkCoverage: HowWeWorkStage["checkCoverage"]): Pick<HowWeWorkStage, "checkCoverage"> {
  return kind === "check" && checkCoverage !== undefined ? { checkCoverage } : {};
}

/**
 * What a stage is told: the layers as before (the file's rows say they are from the repository when the app also keeps rules), then the rules saved in the app that apply to it, each its own row with its id and repository:
 * the whole-project ones (not for a reviewing stage, as the file's) and the ones written for this stage.
 */
function instructionRowsOf(recipe: ResolvedRecipe, step: ResolvedStep, settings: StepSettings, appRules: readonly ProjectRule[] | undefined): Array<Marked<string>> {
  const fromFile = layerRows(recipe, [...wholeAgentLayers(recipe, step), ...(settings.instructions ?? [])]);
  if (appRules === undefined) return fromFile;
  const mine = appRules.filter((rule) => (rule.stage === undefined ? !isReviewingStage(step) : rule.stage === step.id));
  return [...fromFile.map(repoRow), ...mine.map(ruleRow)].slice(0, HOW_WE_WORK_LAYERS_MAX);
}

/** A row of the repository's file, on a project that also keeps rules in the app: it says so. Rovara's and the company's rows are left as they are. */
const repoRow = (row: Marked<string>): Marked<string> => (row.source === "project" ? { ...row, from: "repo" } : row);

/** The places where the file and the app both give instructions: the whole project, and each stage the app writes a rule for that the file also writes for. Nothing is dropped; the page says both are told. */
function overlapsOf(file: PlaybookFile | undefined, appRules: readonly ProjectRule[]): Array<{ scope: string; note: string }> {
  const said = (text: string | readonly string[] | undefined): boolean => (text === undefined ? false : (typeof text === "string" ? text : text.join("")).trim().length > 0);
  const overlaps: Array<{ scope: string; note: string }> = [];
  if (said(file?.rules) && appRules.some((rule) => rule.stage === undefined)) overlaps.push({ scope: "project", note: HOW_WE_WORK_OVERLAP_NOTE });
  for (const id of PROJECT_RULE_STAGES) if (said(file?.stages?.[id]?.instructions) && appRules.some((rule) => rule.stage === id)) overlaps.push({ scope: id, note: HOW_WE_WORK_OVERLAP_NOTE });
  return overlaps;
}

/** The project's optional checks, each saying the repository it is for (none: the whole project). */
const optionalCheckRows = (definition: StoredProjectDefinition): Array<Marked<string>> =>
  (developerTaskPolicy(definition).optionalWorkflowChecks ?? []).map((optional) => ({ ...project(`Optional: ${line(optional.label)}`), ...(optional.repo === undefined ? {} : { repo: optional.repo }), when: HOW_WE_WORK_WHEN_WORDS.picked }));

function stageOf(step: ResolvedStep, inputs: Inputs): HowWeWorkStage {
  const { running, definition, environmentChecks, checkCoverage, codeSettings } = inputs;
  const { recipe, base, overlay } = running;
  const settings = step.settings as StepSettings;
  const baseSettings = base.steps.find((candidate) => candidate.id === step.id)?.settings as StepSettings | undefined;
  /** The project's when its process layer set the field; the company's when a layer between set it; otherwise Rovara's. */
  const origin = (field: keyof StepSettings): HowWeWorkSource => {
    const written = (overlay?.steps?.[step.id] as StepSettings | undefined)?.[field];
    if (written !== undefined) return "project";
    return sameJson(settings[field], baseSettings?.[field]) ? "rovara" : "company";
  };

  // Who
  // V3: no model is decided here. The stage models (what runs, why, and what can be chosen) come from the model resolver's own read (`GET /v1/app/projects/{p}/stage-models`); these two rows
  // stay in the view's shape for older readers and always say "not decided here".
  const model = mark<string | null>(null, "rovara");
  const thinking = mark<string | null>(null, "rovara");
  // No company guardrail in Code: the only way a stage must differ in company from an earlier one is its own setting.
  const named = settings.differentCompanyFrom;
  const targets = typeof named === "string" ? [named] : [];
  const differentCompanyFrom = targets.length > 0 ? mark(targets, origin("differentCompanyFrom")) : mark<string[]>([], "rovara");

  // Knows
  const reviewing = isReviewingStage(step);
  const instructions = instructionRowsOf(recipe, step, settings, inputs.appRules);

  // May
  const tools = READ_ONLY_KINDS.has(step.kind)
    ? mark<string[] | null>([...(settings.tools ?? READ_ONLY_TOOLS)].slice(0, HOW_WE_WORK_TOOLS_MAX).map((tool) => clip(tool, HOW_WE_WORK_TOOL_MAX)), settings.tools === undefined ? "rovara" : origin("tools"), "rovara")
    : mark<string[] | null>(settings.tools === undefined ? null : settings.tools.slice(0, HOW_WE_WORK_TOOLS_MAX).map((tool) => clip(tool, HOW_WE_WORK_TOOL_MAX)), settings.tools === undefined ? "rovara" : origin("tools"));

  const checked: Array<Marked<string>> = [];
  const evidence: Array<Marked<string>> = [];
  const approves: Array<Marked<string>> = [];

  if (step.kind === "check") {
    for (const check of environmentChecks) checked.push({ ...project(`Required: ${clip(fit(check.label), 80)}`), when: HOW_WE_WORK_WHEN_WORDS.every });
    if (definition !== undefined) checked.push(...optionalCheckRows(definition));
    // "Test the tests" (mutation on the changed lines): the project's setting once it has saved the code settings, Rovara's default (Auto) until then.
    checked.push(mutationCheckItem(codeSettings, { project, rovara }));
    const capture = definition?.e2e?.capture;
    if (capture !== undefined) {
      for (const [name, on] of [["Screenshots", capture.screenshots], ["Traces", capture.traces], ["Video", capture.video], ["Downloads", capture.downloads]] as const) evidence.push(project(`${name}: ${on ? "on" : "off"}`));
    }
  }
  if (step.kind === "review") {
    for (const reviewer of step.reviewers) checked.push(rovara(reviewer === "code" ? "Code review" : "Security review"));
    if (step.onFindings !== undefined) {
      const back = recipe.steps.find((candidate) => candidate.id === step.onFindings?.backTo);
      const rounds = step.onFindings.maxRounds;
      checked.push(rovara(`Findings go back to ${line(back?.name ?? step.onFindings.backTo)}, up to ${String(rounds)} ${rounds === 1 ? "round" : "rounds"}`));
    }
  }
  if (step.kind === "plan") approves.push(rovara("A person approves the plan before any code is written", "rovara"));
  if (step.kind === "pull_request") {
    for (const section of ["Plan summary", "What changed", "Tests", "Reviews", "Risk"]) evidence.push(rovara(section));
    approves.push(rovara("Rovara never merges on its own: a person merges the pull request", "rovara"));
    // The code settings are the project's once it has saved them (a saved item has a revision); until then these are Rovara's defaults.
    const own = (text: string): Marked<string> => (codeSettings.revision > 0 ? project(text) : rovara(text));
    approves.push(own(`Self-approval: ${codeSettings.allowSelfApproval ? "allowed" : "not allowed"}`));
    approves.push(own(`Merge method: ${codeSettings.mergeMethod}`));
    if (codeSettings.codeReviewers.length > 0) approves.push(own(`Reviewers asked: ${codeSettings.codeReviewers.join(", ")}`));
  }

  return {
    id: step.id,
    name: line(step.name),
    kind: step.kind,
    who: { model, thinking, differentCompanyFrom },
    knows: { instructions, ...(reviewing ? { note: HOW_WE_WORK_REVIEWER_NOTE } : {}) },
    may: { tools, readOnly: CANNOT_WRITE_KINDS.has(step.kind) },
    checked: { items: checked.slice(0, HOW_WE_WORK_ITEMS_MAX) },
    evidence: { items: evidence.slice(0, HOW_WE_WORK_ITEMS_MAX) },
    approves: { items: approves.slice(0, HOW_WE_WORK_ITEMS_MAX) },
    ...coverageFields(step.kind, checkCoverage),
  };
}

/** What the view is made from: the project's name, the playbook revision stored for it, the file as read (undefined: none), the project definition and the code settings. */
export interface HowWeWorkInput {
  project: string;
  playbookRevision: number;
  file: PlaybookFile | undefined;
  definition: StoredProjectDefinition | undefined;
  /** The checks of the project's Environment, in the order they run (their labels are what the page lists as required). */
  environmentChecks?: ReadonlyArray<{ label: string }>;
  /** The check stage's coverage (see `HowWeWorkStageSchema`); left out: the page says nothing about it. */
  checkCoverage?: HowWeWorkStage["checkCoverage"];
  codeSettings: CodeSettings;
  /** Hosted: the project's rules kept in the app, shown in addition to `file`'s. Each rule is its own row, with its id, saying it is from the app, and its repository when it has one. */
  appRules?: readonly ProjectRule[] | undefined;
  /** Hosted: the rules made from lessons (team rules), shown after the others on the project-wide list, each with the lesson it came from. Absent: none. */
  teamRules?: readonly TeamRuleRow[] | undefined;
  /** The languages the free scan found (see `languagesFoundOf`). Absent or empty: the page says none. */
  languages?: readonly string[] | undefined;
}

/**
 * The project's process as the How we work page shows it. Pure: nothing is read or written here. The process is always Rovara Code (a file is a layer on it, not another process); where the
 * file's layer has something to say, its text is marked as the project's.
 */
export function computeHowWeWork(input: HowWeWorkInput): HowWeWorkView {
  const running = runningProcessOf(input.file);
  if (running.recipe.steps.length === 0) throw agentXError("CONFIG_INVALID", "this project's process has no stages");
  const inputs: Inputs = { running, definition: input.definition, environmentChecks: input.environmentChecks ?? [], checkCoverage: input.checkCoverage, codeSettings: input.codeSettings, appRules: input.appRules };
  const own = input.appRules === undefined ? layerRows(running.recipe, running.recipe.instructions) : [...layerRows(running.recipe, running.recipe.instructions).map(repoRow), ...input.appRules.filter((rule) => rule.stage === undefined).map(ruleRow)];
  const all = [...own, ...(input.teamRules ?? []).map(teamRuleRow)];
  const rules = all.slice(0, HOW_WE_WORK_LAYERS_MAX);
  return {
    project: input.project,
    playbookRevision: input.playbookRevision,
    process: { kind: "builtin", agentId: ROVARA_CODE_AGENT_ID },
    stages: running.recipe.steps.map((step) => stageOf(step, inputs)),
    rules,
    ...(all.length > rules.length ? { moreRules: all.length - rules.length } : {}),
    ...(input.languages === undefined || input.languages.length === 0 ? {} : { languagesFound: [...input.languages] }),
    modelsEditable: false,
    ...(input.appRules === undefined || overlapsOf(input.file, input.appRules).length === 0 ? {} : { overlaps: overlapsOf(input.file, input.appRules) }),
  };
}
