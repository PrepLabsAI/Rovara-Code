// AI behaviour checks, the VIEW contract for Cloud's Proof tab (PROMPT-CHECKS-VIEW-CONTRACT-1213.md). A display contract: read TOLERANTLY (unknown fields ignored, a malformed optional member left out, a bad item dropped).
// It carries what the Proof tab draws from the saved artifact: the results per input, side by side. PRIVATE: inputs, answers, rules and judge reasons are for a signed-in reader who may read the task's source (`withAnswers`); every
// other reader, and every public text, gets counts and fixed words only. The plan card needs nothing here: its cases are the `prompt_checks` group of `alsoApproving` (prompt-checks-card.ts).
// Pure zod, browser-safe.
import { z } from "zod";
import { maybe, listOf, shortText } from "./tolerant-read.js";
import { TaskViewActionSchema, type TaskViewAction } from "./task-view-action.js";
import {
  PROMPT_CASE_OUTCOME_WORDS, PROMPT_CASE_OUTCOMES, PROMPT_CHANGE_WORDS, PROMPT_NOT_COMPARED, PROMPT_NOT_COMPARED_WORDS, PROMPT_NOT_RUN_NEEDS_KEY, PROMPT_NOT_RUN_WORDS, PROMPT_RUNS, PROMPT_SAME_FAMILY_NOTE,
  promptCheckCountsOf, promptJudgeMeterLines, type PromptCheck, type PromptChecksArtifact,
} from "./prompt-checks.js";
import type { PromptRule, PromptSide } from "./prompt-checks.js";

export interface PromptAnswerView { text: string; printed?: string | undefined; passed: boolean; reasons?: string[] | undefined }
export interface PromptSideView { runs: number; passes: number; answers?: PromptAnswerView[] | undefined }
export const PromptSideViewSchema: z.ZodType<PromptSideView, unknown> = z.looseObject({
  runs: z.number().int().min(0).max(PROMPT_RUNS), passes: z.number().int().min(0).max(PROMPT_RUNS),
  /** Only for a reader who may see answers. At most 3, in run order. */
  answers: maybe(listOf(z.looseObject({ text: shortText(8000), printed: maybe(shortText(300)), passed: z.boolean(), reasons: maybe(listOf(shortText(200), 5)) }), PROMPT_RUNS)),
});

export interface PromptCaseView {
  id: string; number: number; role: "proves" | "guards"; proves: string[]; source: "drafted" | "project_eval" | "golden_file"; result: string;
  outcome?: (typeof PROMPT_CASE_OUTCOMES)[number] | undefined; notCompared?: (typeof PROMPT_NOT_COMPARED)[number] | undefined; old?: PromptSideView | undefined; new?: PromptSideView | undefined; input?: string | undefined; rules?: string[] | undefined;
}
export const PromptCaseViewSchema: z.ZodType<PromptCaseView, unknown> = z.looseObject({
  id: z.string().min(1).max(8), number: z.number().int().min(1).max(8), role: z.enum(["proves", "guards"]), proves: listOf(shortText(60), 10),
  source: z.enum(["drafted", "project_eval", "golden_file"]),
  /** Fixed words: "Changed as required", "Held", "Broke"..., or the not-compared sentence. */
  result: shortText(120), outcome: maybe(z.enum(PROMPT_CASE_OUTCOMES)), notCompared: maybe(z.enum(PROMPT_NOT_COMPARED)),
  old: maybe(PromptSideViewSchema), new: maybe(PromptSideViewSchema),
  /** Only for a reader who may see answers: the input and the rules in words. */
  input: maybe(shortText(2000)), rules: maybe(listOf(shortText(300), 5)),
});

export interface PromptChecksView {
  state: "done" | "not_run" | "unplanned"; why?: string | undefined; actionIds: string[];
  /** Link-style moves beside `why`, for the ids that are a page and not a registry press: `add_ai_key` opens the project's AI screen (`href`). Absent: draw the ids as before. Never carries a registry press. */
  actions?: TaskViewAction[] | undefined; judgeLine?: string | undefined; sameFamily?: boolean | undefined; runsOn?: string | undefined; cases: PromptCaseView[];
  counts?: { inputs: number; changed: number; held: number; fixed: number; broke: number; failed: number; unsteady: number; notCompared: number } | undefined; changed: string[]; sample: string;
  goldenFile?: "committed" | "missing" | "different" | undefined; withAnswers: boolean;
  /** Review 1213: fixed lines on how the judge's spend was held (by calls when its price was not stated; its cap reached). */
  notes?: string[] | undefined;
}
export const PromptChecksViewSchema: z.ZodType<PromptChecksView, unknown> = z.looseObject({
  /** "done": the run happened. "not_run": it could not (`why` says why, `actions` what can be done). "unplanned": the plan had no prompt checks and the change touched AI behaviour. */
  state: z.enum(["done", "not_run", "unplanned"]),
  /** The "Couldn't check: ..." sentence, for not_run; the honest "AI behaviour changed ... not checked" line for unplanned. */
  why: maybe(shortText(300)),
  /** Buttons beside `why`, by action id: "retry", "add_ai_key" (no key), "add_prompt_checks" (unplanned). The registry's own ids and forms; Cloud draws them as any action. */
  actionIds: listOf(z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/u), 3),
  actions: maybe(listOf(TaskViewActionSchema, 3)),
  /** "judged by Claude Haiku 5.5 (a different AI company from your app's model)" or "... (judged by the same vendor family as your app's model)". */
  judgeLine: maybe(shortText(200)), sameFamily: maybe(z.boolean()),
  /** "Runs on: Vertex AI". Never a key or an address. */
  runsOn: maybe(shortText(160)),
  cases: listOf(PromptCaseViewSchema, 8),
  counts: maybe(z.looseObject({ inputs: z.number().int().min(0), changed: z.number().int().min(0), held: z.number().int().min(0), fixed: z.number().int().min(0), broke: z.number().int().min(0), failed: z.number().int().min(0), unsteady: z.number().int().min(0), notCompared: z.number().int().min(0) })),
  /** "system prompt, temperature": the kinds the detector found changed, as words. */
  changed: listOf(shortText(60), 11),
  /** Always: "These N inputs are a sample. They do not measure every case." */
  sample: shortText(120),
  /** The golden file the plan asked for: "committed", "missing" or "different" (a note, never a block). */
  goldenFile: maybe(z.enum(["committed", "missing", "different"])),
  /** True when answers and inputs are included (the reader may see them). */
  withAnswers: z.boolean(),
  notes: listOf(shortText(300), 3).transform((rows) => (rows.length === 0 ? undefined : rows)),
});

/** Where a person adds the project's AI key: the web app's own page (the stop links' pattern, `typed-stop-words.ts`: Code names the address, a surface opens it). */
export const promptKeyPath = (project: string): string => `/app/admin/product-ai?project=${encodeURIComponent(project)}&manage=1`;
export const ADD_AI_KEY_LABEL = "Add an AI key";

const sideView = (side: PromptSide | undefined, withAnswers: boolean): PromptSideView | undefined => (side === undefined ? undefined : {
  runs: side.runs, passes: side.passes,
  ...(withAnswers ? { answers: side.answers.map((answer) => ({ text: answer.text, ...(answer.printed === undefined ? {} : { printed: answer.printed }), passed: answer.passed, ...(answer.reasons === undefined ? {} : { reasons: answer.reasons }) })) } : {}),
});

const ruleWords = (rule: PromptRule): string => {
  if (rule.kind === "json_valid") return "valid JSON";
  if (rule.kind === "max_chars") return `at most ${String(rule.max)} characters`;
  if (rule.kind === "rubric") return rule.text;
  return `${rule.kind === "contains" ? "contains" : rule.kind === "not_contains" ? "does not contain" : "matches"} "${rule.text}"`;
};

function caseViewOf(found: PromptChecksArtifact["cases"][number], index: number, plan: { promptChecks?: readonly PromptCheck[] | undefined }, withAnswers: boolean): PromptCaseView {
  const planned = withAnswers ? (plan.promptChecks ?? []).find((check) => check.id === found.id) : undefined;
  return {
    id: found.id, number: index + 1, role: found.role, proves: [...found.proves], source: found.source,
    result: found.notCompared !== undefined ? PROMPT_NOT_COMPARED_WORDS[found.notCompared] : PROMPT_CASE_OUTCOME_WORDS[found.outcome!],
    ...(found.outcome === undefined ? {} : { outcome: found.outcome }), ...(found.notCompared === undefined ? {} : { notCompared: found.notCompared }),
    ...(found.old === undefined ? {} : { old: sideView(found.old, withAnswers)! }), ...(found.new === undefined ? {} : { new: sideView(found.new, withAnswers)! }),
    ...(planned === undefined ? {} : { input: planned.input, rules: planned.rules.map(ruleWords) }),
  };
}

/** Why the run said nothing about the cases: the fixed sentence for a run that could not happen, or for a change that had no planned checks. */
function whyOf(artifact: PromptChecksArtifact): { why?: string } {
  if (artifact.outcome === "not_run") return { why: `${PROMPT_NOT_RUN_WORDS[artifact.notRunReason ?? "not_connected"]}.` };
  if (artifact.outcome === "unplanned") return { why: `AI behaviour changed (${(artifact.changes ?? []).map((kind) => PROMPT_CHANGE_WORDS[kind]).join(", ") || "the model call"}) and the plan had no prompt checks: ${artifact.unplanned === "guards_run" ? "the project's own guard cases were run" : "not checked"}.` };
  return {};
}

/** The presses the card offers beside the view. */
function actionIdsOf(artifact: PromptChecksArtifact): string[] {
  const reason = artifact.notRunReason;
  if (artifact.outcome === "not_run") return [...(reason !== undefined && PROMPT_NOT_RUN_NEEDS_KEY.has(reason) ? ["add_ai_key"] : []), "retry"];
  return artifact.outcome === "unplanned" && artifact.unplanned !== "guards_run" ? ["add_prompt_checks"] : [];
}

/** The link-style moves beside a not-run line: "Add an AI key" opens the project's AI screen, only for the no-key reasons and a known project. */
function actionsOf(artifact: PromptChecksArtifact, project: string | undefined): { actions?: TaskViewAction[] } {
  const reason = artifact.notRunReason;
  if (artifact.outcome !== "not_run" || reason === undefined || !PROMPT_NOT_RUN_NEEDS_KEY.has(reason) || project === undefined || project === "") return {};
  return { actions: [{ id: "add_ai_key", label: ADD_AI_KEY_LABEL, allowed: true, href: promptKeyPath(project) } satisfies TaskViewAction] };
}

/**
 * The view from the saved artifact and the approved plan's cases (for the input and the rules in words, only with `withAnswers`). A case's `result` is fixed words. Never throws; undefined when there is no artifact (the Proof tab draws nothing).
 */
export function promptChecksViewOf(artifact: PromptChecksArtifact | undefined, plan: { promptChecks?: readonly PromptCheck[] | undefined } = {}, options: { withAnswers: boolean; project?: string | undefined } = { withAnswers: false }): PromptChecksView | undefined {
  if (artifact === undefined) return undefined;
  const withAnswers = options.withAnswers;
  const cases = artifact.cases.map((found, index): PromptCaseView => caseViewOf(found, index, plan, withAnswers));
  const counts = promptCheckCountsOf(artifact);
  return {
    state: artifact.outcome,
    ...whyOf(artifact),
    actionIds: actionIdsOf(artifact),
    ...actionsOf(artifact, options.project),
    ...(artifact.judge === undefined ? {} : { judgeLine: `judged by ${artifact.judge.model}${artifact.judge.sameFamily ? ` (${PROMPT_SAME_FAMILY_NOTE})` : " (a different AI company from your app's model)"}`, sameFamily: artifact.judge.sameFamily }),
    ...(artifact.runsOn === undefined ? {} : { runsOn: artifact.runsOn }),
    cases, counts, changed: (artifact.changes ?? []).map((kind) => PROMPT_CHANGE_WORDS[kind]),
    sample: `These ${String(cases.length)} ${cases.length === 1 ? "input is a sample" : "inputs are a sample"}. They do not measure every case.`,
    ...(artifact.goldenFile === undefined ? {} : { goldenFile: artifact.goldenFile }), withAnswers,
    ...(promptJudgeMeterLines(artifact).length === 0 ? {} : { notes: promptJudgeMeterLines(artifact) }),
  };
}
