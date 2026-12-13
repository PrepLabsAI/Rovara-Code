// AI behaviour checks on the plan card (PROMPT-CHECKS-DESIGN-1213 4.1, INTEGRATION-CHECK-1213 issues 2 and 6). No new plan-card member, no new form: the cases are the `prompt_checks` GROUP of the card's `alsoApproving`
// (`{ kind, title, lines, after? }`, the shape JOURNEY-CODE sends and Cloud's "Also approving" block draws), and the three moves are registry actions whose forms are the registry's own `InputField` list. This file is the pure
// part both need: the group from a plan, the fields of each action, and the reducer that turns a press into the new list of cases (or the sentence that says why not). Approving the plan approves the cases, their cost cap and the
// runner; an edit is a plan revision, so the cases are frozen again under the new digest.
// Browser-safe and pure.
import { PROMPT_CHECK_LIMITS, PromptCheckSchema, PromptChecksSchema, isProvesCase, type PromptCheck, type PromptRule } from "./prompt-checks.js";
import type { InputField } from "./task-actions.js";

export const PROMPT_CHECK_ACTION_IDS = ["prompt_check.edit", "prompt_check.delete", "prompt_check.add"] as const;
export type PromptCheckActionId = (typeof PROMPT_CHECK_ACTION_IDS)[number];

/** The group as the plan card's `alsoApproving` holds it. */
export interface PromptChecksGroup { kind: "prompt_checks"; title: string; lines: string[]; after?: string | undefined }

const one = (text: string, max: number): string => { const flat = text.replace(/\s+/gu, " ").trim(); return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`; };
const ruleWords = (rule: PromptRule): string => (rule.kind === "json_valid" ? "valid JSON" : rule.kind === "max_chars" ? `at most ${String(rule.max)} characters` : rule.kind === "rubric" ? rule.text : `${rule.kind === "contains" ? "contains" : rule.kind === "not_contains" ? "does not contain" : "matches"} "${rule.text}"`);
const SOURCE_WORDS = { drafted: "drafted by Rovara", project_eval: "from your eval set", golden_file: "from your golden file" } as const;

/** What the plan card says of where the calls run and who pays (fixed words; the source name is the project's own AI source's label, never a key). */
export interface PromptChecksCardFacts { runsOn?: string | undefined; capUsd?: number | undefined; estimateUsd?: number | undefined; judge?: string | undefined }

/**
 * The `prompt_checks` group of a plan: one line per case ("Proves R1: <input>. Passes when: <rules>. (drafted by Rovara)" or "Guards: ..."), and the one sentence the person approves with the plan. Absent when the plan has no case. Lines are cut
 * to the card's own line bound; an input is a customer-typed sentence of the PLAN (approved text), never model output.
 */
export function promptChecksGroupOf(plan: { promptChecks?: readonly PromptCheck[] | undefined }, facts: PromptChecksCardFacts = {}): PromptChecksGroup | undefined {
  const cases = plan.promptChecks ?? [];
  if (cases.length === 0) return undefined;
  const lines = cases.map((check) => one(`${check.id} ${isProvesCase(check) ? `proves ${check.proves.join(", ")}` : "guards"}: "${one(check.input, 110)}". Passes when ${check.rules.map(ruleWords).join("; ")}. (${SOURCE_WORDS[check.source]})`, 300));
  const money = facts.capUsd === undefined ? "" : ` Limit $${facts.capUsd.toFixed(2)}${facts.estimateUsd === undefined ? "" : `, about $${facts.estimateUsd.toFixed(2)} expected`}.`;
  const where = facts.runsOn === undefined ? "" : ` Runs on your project's AI key (${one(facts.runsOn, 60)}).`;
  const judge = facts.judge === undefined ? "" : ` ${facts.judge}.`;
  return { kind: "prompt_checks", title: "AI behaviour checks", lines, after: one(`Rovara will run the old and the new prompt on these ${String(cases.length)} ${cases.length === 1 ? "input" : "inputs"}, ${String(PROMPT_CHECK_LIMITS.runs)} times each, and an independent judge scores the answers. Approving the plan approves them.${where}${money}${judge}`, 300) };
}

/** The `InputField` list of each action: the registry draws them, validates the press against the same list and calls `applyPromptCheckAction`. `claims` are the plan's requirement ids and texts. */
export function promptCheckActionFields(action: PromptCheckActionId, plan: { promptChecks?: readonly PromptCheck[] | undefined }, claims: ReadonlyArray<{ id: string; text: string }> = []): InputField[] {
  const cases = plan.promptChecks ?? [];
  const caseOptions = cases.map((check) => ({ value: check.id, label: one(`${check.id}: ${check.input}`, 100) }));
  const input: InputField = { kind: "text", id: "input", label: "The input", required: true, max: PROMPT_CHECK_LIMITS.inputChars, multiline: true };
  const rubric = (required: boolean): InputField => ({ kind: "text", id: "rule", label: "Passes when (one sentence)", required, max: PROMPT_CHECK_LIMITS.rubricChars });
  if (action === "prompt_check.delete") return caseOptions.length === 0 ? [] : [{ kind: "choice", id: "case", label: "Which input", options: caseOptions, required: true }];
  if (action === "prompt_check.edit") return caseOptions.length === 0 ? [] : [{ kind: "choice", id: "case", label: "Which input", options: caseOptions, required: true }, { ...input, required: false }, rubric(false)];
  return [
    input, rubric(true),
    { kind: "choice", id: "role", label: "What it is for", options: [{ value: "proves", label: "Proves a requirement" }, { value: "guards", label: "Must not break" }], required: true, initial: "guards" },
    ...(claims.length === 0 ? [] : [{ kind: "choice" as const, id: "claim", label: "Requirement it proves (when it proves one)", options: claims.slice(0, 100).map((claim) => ({ value: claim.id, label: one(`${claim.id}: ${claim.text}`, 100) })), required: false }]),
  ];
}

export type PromptCheckActionResult = { ok: true; checks: PromptCheck[] | undefined } | { ok: false; why: string };
const refuse = (why: string): PromptCheckActionResult => ({ ok: false, why });

/**
 * The plan's cases after a press, or the fixed sentence that says why not. An edited case that came from the project is the person's own now (`drafted`, no source file). Only the plan's own schema decides what a case may hold, so a press
 * can never put a case the planner could not have written. Deleting the last case leaves the plan with none (`undefined`).
 */
export function applyPromptCheckAction(action: PromptCheckActionId, plan: { promptChecks?: readonly PromptCheck[] | undefined }, values: Readonly<Record<string, string | undefined>>, claimIds: readonly string[] = []): PromptCheckActionResult {
  const cases = [...(plan.promptChecks ?? [])];
  if (action === "prompt_check.add") return addPromptCheck(cases, values, claimIds);
  const target = cases.findIndex((check) => check.id === values["case"]);
  if (target < 0) return refuse("That input is not in the plan.");
  if (action === "prompt_check.delete") return settleChecks(cases.filter((_, index) => index !== target));
  return settleChecks(cases.map((check, index) => (index === target ? editedPromptCheck(check, values) : check)));
}

/** The values of a form field, trimmed, or nothing when blank. */
function formText(values: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const value = values[key]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** Only the plan's own schema decides what a set of cases may hold; none left means the plan has none. */
function settleChecks(next: PromptCheck[]): PromptCheckActionResult {
  if (next.length === 0) return { ok: true, checks: undefined };
  const parsed = PromptChecksSchema.safeParse(next);
  return parsed.success ? { ok: true, checks: parsed.data } : refuse("That input or rule does not fit an AI behaviour check.");
}

/** The rules with the one rubric replaced by the sentence (the rubric first), or the rules as they were when there is no sentence. */
function withRubric(rules: readonly PromptRule[], sentence: string | undefined): PromptRule[] {
  return sentence === undefined ? [...rules] : [{ kind: "rubric", text: sentence }, ...rules.filter((rule) => rule.kind !== "rubric")];
}

function addPromptCheck(cases: PromptCheck[], values: Readonly<Record<string, string | undefined>>, claimIds: readonly string[]): PromptCheckActionResult {
  if (cases.length >= PROMPT_CHECK_LIMITS.cases) return refuse(`A plan holds at most ${String(PROMPT_CHECK_LIMITS.cases)} AI behaviour inputs.`);
  const role = values["role"] === "proves" ? "proves" : "guards";
  const claim = formText(values, "claim");
  if (role === "proves" && (claim === undefined || !claimIds.includes(claim))) return refuse("An input that proves a requirement names the requirement.");
  const taken = new Set(cases.map((check) => check.id));
  const id = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `ai${String(n)}`).find((candidate) => !taken.has(candidate));
  const sentence = formText(values, "rule"); const inputText = formText(values, "input");
  if (id === undefined || sentence === undefined || inputText === undefined) return refuse("An input needs its text and one sentence it must pass.");
  const made = PromptCheckSchema.safeParse({ id, role, proves: role === "proves" && claim !== undefined ? [claim] : [], input: inputText, source: "drafted", rules: [{ kind: "rubric", text: sentence }] });
  return made.success ? settleChecks([...cases, made.data]) : refuse("That input or rule does not fit an AI behaviour check.");
}

/** An edited case that came from the project is the person's own now (`drafted`, no source file). */
function editedPromptCheck(current: PromptCheck, values: Readonly<Record<string, string | undefined>>): PromptCheck {
  const edited = { ...current, input: formText(values, "input") ?? current.input, rules: withRubric(current.rules, formText(values, "rule")) };
  const changed = edited.input !== current.input || edited.rules.length !== current.rules.length || edited.rules.some((rule, index) => JSON.stringify(rule) !== JSON.stringify(current.rules[index]));
  if (!changed || current.source === "drafted") return edited;
  const { sourceRef: _drop, ...rest } = edited;
  void _drop;
  return { ...rest, source: "drafted" as const };
}
