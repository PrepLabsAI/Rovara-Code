// AI behaviour checks, the "Old vs new prompt" check (PROMPT-CHECKS-DESIGN-1213). A coding plan may carry `promptChecks`: a few inputs for the customer's own AI feature, each with pass rules and the requirements it speaks to.
// They are DATA, never code, drafted by the planner (or taken from the project's own eval cases), shown on the plan card, approved with the plan and frozen under its digest. The worker runs the customer's own code on the base
// commit and on the change in the sealed check round, takes the model's answers at the model helper (never from the agent), and judges them: exact rules in code, `rubric` rules by an independent judge that cannot tell old from new.
//
// The proof rule (`promptCheckProofOf`) is a pure function written to be read next to `pageCheckProofOf`: the same four results, the same weakest-wins join in `requirementProofOf`.
//   1. A `proves` case needs the requirement's new behaviour: it FAILED on the old code (at most 1 of 3 runs passed) and passes on the change in every run (3 of 3).
//   2. A case that held before is "already true before" and never proves; a run that is only 2 of 3 is "unsteady", never Proven and never Failed; 0 or 1 of 3 on the change is Failed.
//   3. The case counts only if the changed prompt was really in a model request of the new run (the coverage guard). The cases and their rules are the approved plan's (digest match).
//   4. A `guards` case that BROKE (held before, fails now) keeps every requirement of the task from Proven and is its own red row.
// Owner decision 12-13: an approved prompt check CAN say Proven. The judge's vendor family is NOT a hard rule: a judge of the same family as the app is shown as a note ("judged by the same vendor family") and the verdict does not depend on it.
// Pure: nothing here reads a file or runs anything (the digest of the checks is in prompt-checks-digest.ts).
import { z } from "zod";
import { modelBelongsToFamily, VENDOR_FAMILIES, type VendorFamily } from "./vendor-family.js";
import { PROMPT_CHANGE_KINDS, type PromptChangeKind } from "./prompt-change.js";
import { LEDGER_VERDICT_WORDS, type LedgerVerdictReason } from "./proof-ledger.js";

/** The worker feature that takes `promptChecks` in a CHECKS run. */
export const PROMPT_CHECKS_FEATURE = "task.promptChecks.v1" as const;
/** The artifact a CHECKS run saves: the per-case results, bound to the candidate digest and the checks digest. */
export const PROMPT_CHECKS_ARTIFACT = "prompt-checks.json" as const;
export const PROMPT_CHECKS_ARTIFACT_MAX_BYTES = 512 * 1024;
/** Where the approved inputs are committed in the task's own pull request (owner decision 12-13, item 4): the starter golden file the next task finds as "the project's own cases". */
export const PROMPT_CASES_FILE = "rovara/prompt-cases.jsonl" as const;
/** Where the worker puts the frozen cases for the runner, and where the runner writes what it printed. Both are inside the sealed checkout. */
export const PROMPT_CASES_PACK_PATH = ".rovara/prompt-cases.json" as const;
export const PROMPT_ANSWERS_PATH = ".rovara/prompt-answers.json" as const;

/** The defaults (owner decision 12-13, item 7): 8 inputs, 3 runs a side, $4 of the project's own AI calls, $0.50 of judge, 10 minutes, on for every project. */
export const PROMPT_CHECK_LIMITS = Object.freeze({
  cases: 8, rules: 5, runs: 3, minGuards: 2, callsPerRun: 10,
  appCalls: 400, appCostMicros: 4_000_000, judgeCostMicros: 500_000, stageMs: 10 * 60_000,
  inputChars: 2_000, answerChars: 8_000, shownChars: 300, reasonChars: 200, rubricChars: 300, exactChars: 120, regexChars: 120,
} as const);
export const PROMPT_RUNS = PROMPT_CHECK_LIMITS.runs;

// ---- the plan's member

const NO_HIDDEN = /^[^\p{Cc}\p{Cf}]*$/u;
/** Plain text of one or more lines: no control or invisible character except a line break or tab. */
const PlainBlock = (max: number) => z.string().min(1).max(max).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\n\t]/gu, "")), "plain text").refine((value) => value.trim() === value && value.trim() !== "", "no leading or trailing space");
const PlainLine = (max: number) => z.string().min(1).max(max).regex(NO_HIDDEN, "one plain line").refine((value) => value === value.trim(), "no leading or trailing space");

/** A pattern that cannot run for long: short, and no repeated group that itself repeats or holds an alternation (`(a|aa)+`: review 1213, the usual ways a pattern gets slow). */
const NESTED_REPEAT = /\([^)]*[+*][^)]*\)\s*[+*{]|\([^)]*\{\d*,\d*\}[^)]*\)\s*[+*{]|\([^)]*\|[^)]*\)\s*[+*{]/u;
export const isSafeRegexSource = (pattern: string): boolean => {
  if (pattern.length === 0 || pattern.length > PROMPT_CHECK_LIMITS.regexChars || NESTED_REPEAT.test(pattern) || /\\[1-9]/u.test(pattern)) return false;
  try { new RegExp(pattern, "iu"); return true; } catch { return false; }
};

export const PROMPT_EXACT_RULE_KINDS = ["contains", "not_contains", "regex", "json_valid", "max_chars"] as const;
export const PROMPT_RULE_KINDS = ["rubric", ...PROMPT_EXACT_RULE_KINDS] as const;
export type PromptRuleKind = (typeof PROMPT_RULE_KINDS)[number];

/** One pass rule. `rubric` is read by the judge; the others are exact and evaluated in code on every answer (no model, no cost). */
export const PromptRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rubric"), text: PlainLine(PROMPT_CHECK_LIMITS.rubricChars) }).strict(),
  z.object({ kind: z.literal("contains"), text: PlainLine(PROMPT_CHECK_LIMITS.exactChars) }).strict(),
  z.object({ kind: z.literal("not_contains"), text: PlainLine(PROMPT_CHECK_LIMITS.exactChars) }).strict(),
  z.object({ kind: z.literal("regex"), text: PlainLine(PROMPT_CHECK_LIMITS.regexChars).refine(isSafeRegexSource, "a short pattern with no repeated group") }).strict(),
  z.object({ kind: z.literal("json_valid") }).strict(),
  z.object({ kind: z.literal("max_chars"), max: z.number().int().min(1).max(PROMPT_CHECK_LIMITS.answerChars) }).strict(),
]);
export type PromptRule = z.infer<typeof PromptRuleSchema>;

export const PROMPT_CHECK_ROLES = ["proves", "guards"] as const;
export type PromptCheckRole = (typeof PROMPT_CHECK_ROLES)[number];
export const PROMPT_CHECK_SOURCES = ["drafted", "project_eval", "golden_file"] as const;
export type PromptCheckSource = (typeof PROMPT_CHECK_SOURCES)[number];

/** A case's id in a plan: `ai1`, `ai2`... (at most eight). */
export const PROMPT_CHECK_ID = /^ai[1-8]$/u;
const SafeRepoPath = z.string().min(1).max(200).regex(/^[A-Za-z0-9._@+/-]+$/u, "a path").refine((value) => !value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === "." || part === ""), "a path inside the repository");

/** One input of the customer's AI feature, the rules an answer must pass, and the requirements it speaks to. */
export const PromptCheckSchema = z.object({
  id: z.string().regex(PROMPT_CHECK_ID, "should be ai1, ai2 and so on"),
  /** The requirement ids this case speaks to. A `proves` case names at least one. */
  proves: z.array(z.string().min(1).max(60)).max(10),
  role: z.enum(PROMPT_CHECK_ROLES),
  input: PlainBlock(PROMPT_CHECK_LIMITS.inputChars),
  source: z.enum(PROMPT_CHECK_SOURCES),
  sourceRef: SafeRepoPath.optional(),
  rules: z.array(PromptRuleSchema).min(1).max(PROMPT_CHECK_LIMITS.rules),
}).strict().superRefine((value, context) => {
  if (value.role === "proves" && value.proves.length === 0) context.addIssue({ code: "custom", path: ["proves"], message: "a proves case names the requirement it proves" });
  if (value.source !== "drafted" && value.sourceRef === undefined) context.addIssue({ code: "custom", path: ["sourceRef"], message: "a case from the project says which file it came from" });
  if (value.source === "drafted" && value.sourceRef !== undefined) context.addIssue({ code: "custom", path: ["sourceRef"], message: "a drafted case has no source file" });
});
export type PromptCheck = z.infer<typeof PromptCheckSchema>;

/**
 * The runner: one small command of the project that takes the frozen cases and makes the app answer them. An argv (no shell), run in `cwd` inside the sealed checkout. It reads `ROVARA_EVAL_IDS` (the case ids to run, comma separated),
 * `ROVARA_EVAL_RUNS` (how many times each) and the cases from `PROMPT_CASES_PACK_PATH`, calls the app once per case per run, and writes `PROMPT_ANSWERS_PATH` (what the app printed, and how many model calls each run made). `file`
 * is the runner's own file when the task adds one: it is read from the change and put on the base checkout too, so the same runner runs on both sides.
 */
export const PromptRunnerSchema = z.object({
  command: z.array(PlainLine(200)).min(1).max(12),
  cwd: SafeRepoPath.optional(),
  file: SafeRepoPath.optional(),
}).strict();
export type PromptRunner = z.infer<typeof PromptRunnerSchema>;

/** The plan's `promptChecks`. At most eight cases, each id once; a project that has guards gets at least `minGuards` (the plan-quality rule asks, the schema only bounds). */
export const PromptChecksSchema = z.array(PromptCheckSchema).min(1).max(PROMPT_CHECK_LIMITS.cases).superRefine((checks, context) => {
  if (new Set(checks.map((check) => check.id)).size !== checks.length) context.addIssue({ code: "custom", message: "each prompt check id is used once" });
  if (new Set(checks.map((check) => check.input)).size !== checks.length) context.addIssue({ code: "custom", message: "each input is used once" });
});

/** Whether a case is a proving one. */
export const isProvesCase = (check: Pick<PromptCheck, "role">): boolean => check.role === "proves";

// ---- the starter golden file (owner decision 12-13, item 4)

const GOLDEN_HEADER = { rovara: "prompt-cases", v: 1 } as const;
/**
 * The canonical text of the golden file the task's own pull request adds: a header line with the runner, then one JSON line per approved case. The plan names it in `filesChanged`; the build agent is given exactly this text, and the
 * worker compares what the change really holds with it (`promptCasesFileState`). The next task finds these as "the project's own cases".
 */
export function promptCasesFileOf(checks: readonly PromptCheck[], runner: PromptRunner | undefined): string {
  const lines = [JSON.stringify({ ...GOLDEN_HEADER, ...(runner === undefined ? {} : { runner }) }), ...checks.map((check) => JSON.stringify({ id: check.id, role: check.role, proves: check.proves, input: check.input, rules: check.rules }))];
  return `${lines.join("\n")}\n`;
}

export type PromptCasesFileState = "committed" | "missing" | "different";
/** Whether the change's copy of the golden file is the approved one (`committed`), absent (`missing`), or something else (`different`): a note on the evidence, never a block. */
export function promptCasesFileState(text: string | undefined, checks: readonly PromptCheck[], runner: PromptRunner | undefined): PromptCasesFileState {
  if (text === undefined) return "missing";
  return text.replace(/\r\n/gu, "\n") === promptCasesFileOf(checks, runner) ? "committed" : "different";
}

/** What a golden file of an earlier task holds: its runner and its cases, or undefined when it is not one (never a throw). Used by the unplanned-change path to find the project's own guard cases. */
export function readPromptCasesFile(text: string): { runner: PromptRunner | undefined; cases: PromptCheck[] } | undefined {
  try {
    const rows = text.split("\n").filter((line) => line.trim() !== "");
    if (rows.length < 2 || rows.length > PROMPT_CHECK_LIMITS.cases + 1) return undefined;
    const header = JSON.parse(rows[0]!) as Record<string, unknown>;
    if (header["rovara"] !== "prompt-cases" || header["v"] !== 1) return undefined;
    const runner = header["runner"] === undefined ? undefined : PromptRunnerSchema.parse(header["runner"]);
    const cases = rows.slice(1).map((row) => {
      const parsed = JSON.parse(row) as Record<string, unknown>;
      return PromptCheckSchema.parse({ ...parsed, source: "golden_file", sourceRef: PROMPT_CASES_FILE });
    });
    return PromptChecksSchema.safeParse(cases).success ? { runner, cases } : undefined;
  } catch { return undefined; }
}

// ---- exact rules

/** The result of one rule on one answer. `undefined` for a rubric rule that no judge verdict was given for. */
export function exactRuleHolds(rule: PromptRule, answer: string): boolean | undefined {
  switch (rule.kind) {
    case "rubric": return undefined;
    case "contains": return answer.toLowerCase().includes(rule.text.toLowerCase());
    case "not_contains": return !answer.toLowerCase().includes(rule.text.toLowerCase());
    case "regex": return isSafeRegexSource(rule.text) ? new RegExp(rule.text, "iu").test(answer.slice(0, PROMPT_CHECK_LIMITS.answerChars)) : undefined;
    case "json_valid": try { JSON.parse(answer.trim()); return true; } catch { return false; }
    case "max_chars": return answer.length <= rule.max;
  }
}
export const hasRubricRule = (check: Pick<PromptCheck, "rules">): boolean => check.rules.some((rule) => rule.kind === "rubric");

/**
 * Whether an answer passes a case: every rule holds. `judged` gives the judge's verdict for the answer's rubric rules in the order the rubric rules appear (a missing or short list reads as "not judged": the answer has no verdict).
 * Returns undefined when a rubric rule has no verdict, so "could not judge" is never read as a pass or a fail.
 */
export function answerPasses(rules: readonly PromptRule[], answer: string, judged: readonly boolean[] | undefined): { passed: boolean; perRule: boolean[] } | undefined {
  let rubricIndex = 0;
  const perRule: boolean[] = [];
  for (const rule of rules) {
    if (rule.kind === "rubric") {
      const verdict = judged?.[rubricIndex];
      rubricIndex += 1;
      if (verdict === undefined) return undefined;
      perRule.push(verdict);
    } else perRule.push(exactRuleHolds(rule, answer) === true);
  }
  return { passed: perRule.every(Boolean), perRule };
}

// ---- the per-case table (design 3.6)

export const PROMPT_CASE_OUTCOMES = ["changed", "already_true", "unsteady_before", "unsteady_after", "failed", "held", "fixed", "broke", "already_failing"] as const;
export type PromptCaseOutcome = (typeof PROMPT_CASE_OUTCOMES)[number];

/** Why a case was not compared: fixed codes, never an app's or a judge's own words. */
export const PROMPT_NOT_COMPARED = ["input_not_sent", "changed_prompt_not_used", "app_did_not_answer", "too_many_calls", "judge_unreadable", "base_not_run", "stopped", "edited_by_change", "answer_unreadable"] as const;
export type PromptNotCompared = (typeof PROMPT_NOT_COMPARED)[number];

/**
 * The outcome of one case from how many of its runs passed on each side. With 3 runs: new 3 of 3 and old 0 or 1: changed (a guard: fixed); both 3: already true before (a guard: held); old 2, new 3: unsteady before (a guard: held);
 * new 2: unsteady after (shown, never a failure for a guard); new 0 or 1 with old 2 or 3: failed (a guard: broke); new 0 or 1 with old 0 or 1: failed (a guard: already failing before, not this change).
 */
export function promptCaseOutcomeOf(role: PromptCheckRole, oldPasses: number, newPasses: number, runs: number = PROMPT_RUNS): PromptCaseOutcome {
  const proves = role === "proves";
  const oldLow = oldPasses <= 1;
  if (newPasses >= runs) return outcomeWhenNewHeld(proves, oldLow, oldPasses >= runs);
  if (newPasses > 1) return "unsteady_after";
  if (!oldLow) return proves ? "failed" : "broke";
  return proves ? "failed" : "already_failing";
}

/** The outcome when the new side passed every run: the old side decides whether the change made it so, or it was already so. */
function outcomeWhenNewHeld(proves: boolean, oldLow: boolean, oldAll: boolean): PromptCaseOutcome {
  if (oldLow) return proves ? "changed" : "fixed";
  if (oldAll) return proves ? "already_true" : "held";
  return proves ? "unsteady_before" : "held";
}

export const PROMPT_CASE_OUTCOME_WORDS: Readonly<Record<PromptCaseOutcome, string>> = Object.freeze({
  changed: "Changed as required", already_true: "Already true before", unsteady_before: "Unsteady before", unsteady_after: "Unsteady after", failed: "Failed",
  held: "Held", fixed: "Fixed", broke: "Broke", already_failing: "Already failing before",
});
export const PROMPT_NOT_COMPARED_WORDS: Readonly<Record<PromptNotCompared, string>> = Object.freeze({
  input_not_sent: "Not compared: the model call did not carry this input",
  changed_prompt_not_used: "Not compared: the changed prompt was not used for this input",
  app_did_not_answer: "Not compared: the app gave no answer",
  too_many_calls: "Not compared: the app made too many model calls for one run",
  judge_unreadable: "Not compared: the judge gave no readable answer",
  base_not_run: "Not compared: the check did not run on the unchanged code",
  stopped: "Not compared: the check was stopped",
  edited_by_change: "Not compared: the change edits this case",
  answer_unreadable: "Not compared: the model's answer could not be read",
});

// ---- why the whole run could not happen (never a block)

export const PROMPT_NOT_RUN_REASONS = [
  "no_ai_key", "budget_not_held", "provider_unavailable", "app_did_not_start", "runner_missing", "runner_wrote_nothing", "judge_unavailable", "stopped", "timed_out", "not_connected", "model_not_known", "checks_failed", "not_the_approved_checks", "no_fresh_sandbox", "passes_used", "no_install_recipe",
] as const;
export type PromptNotRunReason = (typeof PROMPT_NOT_RUN_REASONS)[number];
export const PROMPT_NOT_RUN_WORDS: Readonly<Record<PromptNotRunReason, string>> = Object.freeze({
  no_ai_key: "Couldn't check: no AI key is connected for this project",
  budget_not_held: "Couldn't check: the AI budget for this check could not be held",
  provider_unavailable: "Couldn't check: the AI provider refused, throttled or was down",
  app_did_not_start: "Couldn't check: the app would not start in the sealed check round",
  runner_missing: "Couldn't check: the plan's runner is not in the change",
  runner_wrote_nothing: "Couldn't check: the runner wrote no answers",
  judge_unavailable: "Couldn't check: the judge was unavailable",
  stopped: "Couldn't check: the check was stopped",
  timed_out: "Couldn't check: time ran out",
  not_connected: "Couldn't check: AI behaviour checks are not connected on this worker",
  model_not_known: "Couldn't check: the app's model calls did not reach a known model address",
  checks_failed: "Couldn't check: the project's own checks failed first",
  not_the_approved_checks: "Couldn't check: these results are not for the approved checks",
  no_fresh_sandbox: "Couldn't check: no fresh sandbox was available",
  passes_used: "Couldn't check: this task already used its two AI behaviour check runs and their AI budget",
  no_install_recipe: "Couldn't check: Rovara cannot install this app's dependencies in a sealed check round yet",
});
/** The reasons that offer an "Add a key" action beside Retry. */
export const PROMPT_NOT_RUN_NEEDS_KEY: ReadonlySet<PromptNotRunReason> = new Set<PromptNotRunReason>(["no_ai_key"]);

// ---- the artifact

const Count = z.number().int().min(0).max(1_000_000);
/** Micro-dollars (review 1213: `Count`'s bound is $1, so a run that spent more than $1 of its $4 read as no artifact at all). */
const Micros = z.number().int().min(0).max(100_000_000_000);
const Short = (max: number) => z.string().max(max);
const Digest = z.string().regex(/^[a-f0-9]{64}$/u);

/** One answer of the app, kept private (behind sign-in): the text the helper saw, its verdict and the judge's reason per rule. Public text never carries any of it. */
export const PromptAnswerSchema = z.object({
  /** At most `answerChars` characters of the last model answer of the run. */
  text: Short(PROMPT_CHECK_LIMITS.answerChars),
  /** What the app itself printed for the run (shown beside the answer, never judged), at most `shownChars`. */
  printed: Short(PROMPT_CHECK_LIMITS.shownChars).optional(),
  passed: z.boolean(),
  /** Per rule, in the case's order: whether it held. */
  rules: z.array(z.boolean()).max(PROMPT_CHECK_LIMITS.rules),
  /** The judge's reason per rubric rule (at most 200 characters each), in the order the rubric rules appear. */
  reasons: z.array(Short(PROMPT_CHECK_LIMITS.reasonChars)).max(PROMPT_CHECK_LIMITS.rules).optional(),
}).strict();
export type PromptAnswer = z.infer<typeof PromptAnswerSchema>;

export const PromptSideSchema = z.object({
  runs: Count.max(PROMPT_RUNS),
  passes: Count.max(PROMPT_RUNS),
  answers: z.array(PromptAnswerSchema).max(PROMPT_RUNS),
}).strict();
export type PromptSide = z.infer<typeof PromptSideSchema>;

export const PromptCaseResultSchema = z.object({
  id: z.string().regex(PROMPT_CHECK_ID),
  role: z.enum(PROMPT_CHECK_ROLES),
  proves: z.array(z.string().min(1).max(60)).max(10),
  source: z.enum(PROMPT_CHECK_SOURCES),
  /** The count of model calls whose request carried a changed item (the coverage guard), on the new side. */
  changedCalls: Count.optional(),
  old: PromptSideSchema.optional(),
  new: PromptSideSchema.optional(),
  outcome: z.enum(PROMPT_CASE_OUTCOMES).optional(),
  notCompared: z.enum(PROMPT_NOT_COMPARED).optional(),
}).strict().superRefine((value, context) => {
  if ((value.outcome === undefined) === (value.notCompared === undefined)) context.addIssue({ code: "custom", message: "a case has an outcome or a reason it was not compared, never both or neither" });
});
export type PromptCaseResult = z.infer<typeof PromptCaseResultSchema>;

export const PromptJudgeSchema = z.object({
  /** The judge's model and version, printed on every surface. */
  model: Short(128), family: z.enum(VENDOR_FAMILIES).optional(),
  /** The app's model family, when it could be told, and whether the judge shares it. A note on every surface, never a refusal. */
  appFamily: z.enum(VENDOR_FAMILIES).optional(), sameFamily: z.boolean(),
}).strict();
export type PromptJudge = z.infer<typeof PromptJudgeSchema>;

/** What changed in the model call (the static detector's kinds on the real diff). */
export const PROMPT_CHANGE_WORDS: Readonly<Record<PromptChangeKind, string>> = Object.freeze({
  prompt_file: "a prompt file", prompt_text: "a prompt in code", system_prompt: "the system prompt", model_name: "the model", provider: "the AI provider", model_endpoint: "the model address", model_setting: "a model setting",
  tool_schema: "a tool or answer schema", retrieval: "retrieval", context_assembly: "how the prompt is put together", output_parsing: "how the answer is parsed",
});

export const PromptChecksArtifactSchema = z.object({
  schemaVersion: z.literal(1),
  candidateDigest: Digest,
  /** The digest of the approved plan's checks these results answer (`undefined`: the unplanned-change path ran project guards). */
  checksDigest: Digest.optional(),
  /** 1 on the first run, 2 after the one fix round. */
  pass: z.union([z.literal(1), z.literal(2)]),
  outcome: z.enum(["done", "not_run", "unplanned"]),
  notRunReason: z.enum(PROMPT_NOT_RUN_REASONS).optional(),
  judge: PromptJudgeSchema.optional(),
  cases: z.array(PromptCaseResultSchema).max(PROMPT_CHECK_LIMITS.cases),
  /** What the static detector found changed in the real diff (kinds only). */
  changes: z.array(z.enum(PROMPT_CHANGE_KINDS)).max(PROMPT_CHANGE_KINDS.length).optional(),
  /** Whether the golden file the plan asked for is in the change. */
  goldenFile: z.enum(["committed", "missing", "different"]).optional(),
  /** The unplanned-change path: the plan had no prompt checks and the detector found AI behaviour changed; what was done about it. */
  unplanned: z.enum(["guards_run", "no_guards", "not_checked"]).optional(),
  /**
   * `judgeMeteredBy` (review 1213): "dollars" when every judge call was priced at the gateway's stated rates and held to the $0.50 cap; "calls" when one could not be priced and the judge was held to its call cap instead (said on the
   * surfaces). `judgeCapReached`: the judge's cap stopped judging before every case was judged.
   */
  usage: z.object({ calls: Count, costMicros: Micros.optional(), judgeCalls: Count.optional(), judgeCostMicros: Micros.optional(), judgeMeteredBy: z.enum(["dollars", "calls"]).optional(), judgeCapReached: z.literal(true).optional() }).strict(),
  /** The project's AI source and model the app's calls went to, for the plan card's "Runs on" line. */
  runsOn: Short(160).optional(),
}).strict();
export type PromptChecksArtifact = z.infer<typeof PromptChecksArtifactSchema>;

/** A strict read of an artifact the worker saved; undefined when it does not read (never a throw). */
export function readPromptChecksArtifact(value: unknown): PromptChecksArtifact | undefined {
  const parsed = PromptChecksArtifactSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// ---- the judge's family (owner decision 12-13, item 6)

/** The family of a model name, or undefined when it cannot be told. */
export function modelFamilyOf(model: string | undefined): VendorFamily | undefined {
  return model === undefined ? undefined : VENDOR_FAMILIES.find((family) => modelBelongsToFamily(model, family));
}
/** The note shown beside a judge that shares the app's family. Fixed words; the verdict does not depend on it. */
export const PROMPT_SAME_FAMILY_NOTE = "judged by the same vendor family as your app's model";
export const promptJudgeLine = (judge: Pick<PromptJudge, "model" | "sameFamily">): string => `judged by ${judge.model}${judge.sameFamily ? ` (${PROMPT_SAME_FAMILY_NOTE})` : " (a different AI company from your app's model)"}`;

// ---- the proof rule

export const PROMPT_PROOF_RESULTS = ["proven", "checked_not_proven", "failed", "could_not_check"] as const;
export type PromptProofResult = (typeof PROMPT_PROOF_RESULTS)[number];

export const PROMPT_PROOF_REASONS = [
  "changed_as_required", "candidate_failed", "already_true_before", "unsteady_before", "unsteady_after", "changed_prompt_not_used", "guard_broke", "not_compared", "not_run", "not_the_approved_checks",
] as const;
/** A run that could not happen says why in the run's own fixed reason (no key, the provider down, ...), so the note beside a proven requirement is the real one. */
export type PromptProofReason = (typeof PROMPT_PROOF_REASONS)[number] | PromptNotRunReason | LedgerVerdictReason;

/** The fixed sentences, in the same register as the page-check ones. */
export const PROMPT_PROOF_WORDS: Readonly<Record<PromptProofReason, string>> = Object.freeze({
  ...PROMPT_NOT_RUN_WORDS,
  // P1: a planned check no run took, with the ledger's reason (`proof-ledger.ts`).
  ...LEDGER_VERDICT_WORDS,
  changed_as_required: "Old and new prompt run on the same inputs: old failed, new passed",
  candidate_failed: "AI behaviour check: it fails on the change",
  already_true_before: "Not proven: the old prompt already did this",
  unsteady_before: "Not proven: the old prompt was unsteady (2 of 3 runs)",
  unsteady_after: "Not proven: it passed 2 of 3 runs on the change",
  changed_prompt_not_used: "Not proven: the changed prompt was not used by the app for these inputs",
  guard_broke: "Not proven: a behaviour that must not break did break",
  not_compared: "Couldn't check: an input could not be compared",
  not_run: "Couldn't check: the AI behaviour check did not run",
  not_the_approved_checks: "Couldn't check: the results are not for the approved checks",
});
/** What a proof row's evidence label says for each reason: short, fixed. */
export const PROMPT_PROVEN_LABEL = "Proven: old and new prompt run on the same inputs; old failed, new passed";

export interface PromptCheckClaim { claimId: string; text: string }
export interface PromptCheckProofInput {
  /** The approved plan's checks. */
  checks: readonly PromptCheck[];
  claims: readonly { claimId: string }[];
  /** The run's artifact, or undefined when none was saved ("could not check"). */
  artifact: PromptChecksArtifact | undefined;
  /** The digest of the approved plan's checks; the artifact answers them only when equal. */
  checksDigest: string | undefined;
}
export interface PromptCheckProofVerdict { claimId: string; result: PromptProofResult; reason: PromptProofReason; caseIds: string[] }

type CaseClass = "ok" | "failed" | "against" | "unknown";
const classOf = (found: PromptCaseResult | undefined): { klass: CaseClass; reason: PromptProofReason; changed: boolean } => {
  if (found === undefined || found.notCompared !== undefined) {
    return found?.notCompared === "changed_prompt_not_used" ? { klass: "against", reason: "changed_prompt_not_used", changed: false } : { klass: "unknown", reason: "not_compared", changed: false };
  }
  switch (found.outcome) {
    case "changed": return { klass: "ok", reason: "changed_as_required", changed: true };
    case "already_true": return { klass: "ok", reason: "already_true_before", changed: false };
    case "failed": return { klass: "failed", reason: "candidate_failed", changed: false };
    case "unsteady_before": return { klass: "against", reason: "unsteady_before", changed: false };
    case "unsteady_after": return { klass: "against", reason: "unsteady_after", changed: false };
    default: return { klass: "unknown", reason: "not_compared", changed: false };
  }
};

/** One verdict per requirement that a `proves` case is linked to, in the order of `claims`. A requirement no prompt check is linked to has no verdict here (another kind of evidence carries it). */
export function promptCheckProofOf(input: PromptCheckProofInput): PromptCheckProofVerdict[] {
  const proving = input.checks.filter(isProvesCase);
  const artifact = input.artifact;
  const approved = artifact !== undefined && artifact.checksDigest !== undefined && artifact.checksDigest === input.checksDigest;
  const guardBroke = approved && artifact.cases.some((found) => found.role === "guards" && found.outcome === "broke");
  return input.claims.flatMap((claim) => {
    const linked = proving.filter((check) => check.proves.includes(claim.claimId));
    if (linked.length === 0) return [];
    const caseIds = linked.map((check) => check.id);
    const verdict = (result: PromptProofResult, reason: PromptProofReason): PromptCheckProofVerdict[] => [{ claimId: claim.claimId, result, reason, caseIds }];
    if (artifact === undefined) return verdict("could_not_check", "not_run");
    // An artifact for other checks says nothing about these, whatever it says of itself.
    if (!approved) return verdict("could_not_check", "not_the_approved_checks");
    if (artifact.outcome !== "done") return verdict("could_not_check", artifact.notRunReason ?? "not_run");
    const classes = linked.map((check) => classOf(artifact.cases.find((found) => found.id === check.id)));
    // Weakest wins: a failure, then a measurement against the requirement, then "could not check"; only then is a requirement Proven.
    const failed = classes.find((entry) => entry.klass === "failed");
    if (failed !== undefined) return verdict("failed", failed.reason);
    const against = classes.find((entry) => entry.klass === "against");
    if (against !== undefined) return verdict("checked_not_proven", against.reason);
    if (classes.some((entry) => entry.klass === "unknown")) return verdict("could_not_check", "not_compared");
    if (!classes.some((entry) => entry.changed)) return verdict("checked_not_proven", "already_true_before");
    if (guardBroke) return verdict("checked_not_proven", "guard_broke");
    return verdict("proven", "changed_as_required");
  });
}

/** A guard case that broke: its own red row under the checks, and the one fix request's subject. */
export const brokenGuardIds = (artifact: PromptChecksArtifact | undefined): string[] => (artifact?.cases ?? []).filter((found) => found.role === "guards" && found.outcome === "broke").map((found) => found.id);
/** The cases that ask for the one fix round: a failed `proves` case, or a guard that broke. */
export const promptFixCaseIds = (artifact: PromptChecksArtifact | undefined): string[] => (artifact?.cases ?? []).filter((found) => (found.role === "proves" && found.outcome === "failed") || (found.role === "guards" && found.outcome === "broke")).map((found) => found.id);

// ---- the counts every surface prints (public text: counts and fixed words only)

export interface PromptCheckCounts { inputs: number; changed: number; held: number; fixed: number; broke: number; failed: number; unsteady: number; notCompared: number }
export function promptCheckCountsOf(artifact: PromptChecksArtifact): PromptCheckCounts {
  const counts: PromptCheckCounts = { inputs: artifact.cases.length, changed: 0, held: 0, fixed: 0, broke: 0, failed: 0, unsteady: 0, notCompared: 0 };
  for (const found of artifact.cases) {
    if (found.notCompared !== undefined) counts.notCompared += 1;
    else if (found.outcome === "changed") counts.changed += 1;
    else if (found.outcome === "held" || found.outcome === "already_true") counts.held += 1;
    else if (found.outcome === "fixed") counts.fixed += 1;
    else if (found.outcome === "broke") counts.broke += 1;
    else if (found.outcome === "failed" || found.outcome === "already_failing") counts.failed += 1;
    else counts.unsteady += 1;
  }
  return counts;
}

/** One line for a one-line surface (Slack, Linear, the GitHub check): from the same artifact. Never an input, an answer or a reason. */
export function promptCheckLineOf(artifact: PromptChecksArtifact | undefined): string | undefined {
  if (artifact === undefined) return undefined;
  if (artifact.outcome === "not_run") return `AI behaviour: couldn't check (${PROMPT_NOT_RUN_WORDS[artifact.notRunReason ?? "not_connected"].replace(/^Couldn't check: /u, "")}).`;
  if (artifact.outcome === "unplanned") return `AI behaviour changed (${(artifact.changes ?? []).map((kind) => PROMPT_CHANGE_WORDS[kind]).join(", ") || "the model call"}) and the plan had no prompt checks: ${artifact.unplanned === "guards_run" ? "the project's own guard cases were run" : "not checked"}.`;
  const counts = promptCheckCountsOf(artifact);
  const bad = promptCheckBadLine(artifact, counts);
  if (bad !== undefined) return bad;
  return `AI behaviour: ${promptCountParts(counts).join(", ") || "nothing compared"} (${String(counts.inputs)} ${counts.inputs === 1 ? "input" : "inputs"}, old vs new prompt).`;
}

/** The one-line summary when an input broke or fails on the change, else nothing. */
function promptCheckBadLine(artifact: PromptChecksArtifact, counts: PromptCheckCounts): string | undefined {
  const broke = artifact.cases.filter((found) => found.outcome === "broke").map((found) => found.id);
  if (broke.length > 0) return `AI behaviour: ${broke.length === 1 ? "an input broke" : `${String(broke.length)} inputs broke`}. See Proof.`;
  if (counts.failed > 0) return `AI behaviour: ${String(counts.failed)} ${counts.failed === 1 ? "input fails" : "inputs fail"} on the change. See Proof.`;
  return undefined;
}

/** The count phrases of the one-line summary, in their fixed order, left out when zero. */
function promptCountParts(counts: PromptCheckCounts): string[] {
  const parts = [counts.changed > 0 ? `${String(counts.changed)} changed as required` : undefined, counts.held + counts.fixed > 0 ? `${String(counts.held + counts.fixed)} held` : undefined, counts.unsteady > 0 ? `${String(counts.unsteady)} unsteady` : undefined, counts.notCompared > 0 ? `${String(counts.notCompared)} not compared` : undefined];
  return parts.filter((part): part is string => part !== undefined);
}

/** The judge's call cap when its calls cannot be priced: two blind calls per case (old, new), each with its one retry. */
export const PROMPT_JUDGE_CALLS_MAX = 4 * PROMPT_CHECK_LIMITS.cases;
/** How the judge's spend was held, in fixed words: nothing when it was held in dollars and never reached its cap. */
export function promptJudgeMeterLines(artifact: Pick<PromptChecksArtifact, "usage">): string[] {
  const usage = artifact.usage;
  return [
    ...(usage.judgeMeteredBy === "calls" ? [`The judge's price was not stated, so its spend was held by a call cap (${String(PROMPT_JUDGE_CALLS_MAX)} calls), not by the $${(PROMPT_CHECK_LIMITS.judgeCostMicros / 1_000_000).toFixed(2)} limit.`] : []),
    ...(usage.judgeCapReached === true ? ["The judge's limit was reached before every input was judged."] : []),
  ];
}

// ---- the pull request section (design 4.3). PUBLIC text: counts, fixed words, the judge's name and case numbers. Never an input, an answer, a rule or a judge's reason.

const countWord = (count: number, one: string): string => `${String(count)} ${one}${count === 1 ? "" : "s"}`;
const ratio = (side: PromptSide | undefined): string => (side === undefined ? "-" : `${String(side.passes)}/${String(side.runs)}`);

/** The "AI behaviour checks" lines of the pull request's checks drawer, or none when the run said nothing (no artifact, or a detector that found nothing). */
export function promptCheckSectionLines(artifact: PromptChecksArtifact | undefined): string[] {
  if (artifact === undefined) return [];
  if (artifact.outcome === "not_run") return ["### AI behaviour checks", PROMPT_NOT_RUN_WORDS[artifact.notRunReason ?? "not_connected"] + "."];
  const changed = (artifact.changes ?? []).map((kind) => PROMPT_CHANGE_WORDS[kind]);
  if (artifact.outcome === "unplanned" && artifact.cases.length === 0) return ["### AI behaviour checks", `${promptCheckLineOf(artifact) ?? ""}`];
  const rows = artifact.cases.map((found, index) => `| ${String(index + 1)}${found.role === "guards" ? " guard" : found.proves.length > 0 ? ` (${found.proves.join(", ")})` : ""} | ${ratio(found.old)} | ${ratio(found.new)} | ${found.notCompared !== undefined ? PROMPT_NOT_COMPARED_WORDS[found.notCompared] : PROMPT_CASE_OUTCOME_WORDS[found.outcome!]} |`);
  return [
    "### AI behaviour checks",
    `Old and new prompt run on ${countWord(artifact.cases.length, "input")}, ${String(PROMPT_RUNS)} times each.${artifact.judge === undefined ? "" : ` Judged by ${artifact.judge.model}${artifact.judge.sameFamily ? ", the same vendor family as your app's model" : ", a different AI company from your app's model"}.`}`,
    "", "| Input | Old | New | Result |", "| --- | --- | --- | --- |", ...rows, "",
    ...(changed.length === 0 ? [] : [`Changed in the model call: ${changed.join(", ")}.`]),
    ...promptJudgeMeterLines(artifact),
    ...(artifact.goldenFile === "missing" ? ["The approved inputs are not committed in this change (rovara/prompt-cases.jsonl)."] : artifact.goldenFile === "different" ? ["The inputs committed in this change are not the approved ones."] : []),
    "These inputs are a sample. They do not measure every case.",
  ];
}
