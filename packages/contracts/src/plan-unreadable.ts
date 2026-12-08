// Why a plan the planner wrote could not be used, in fixed words (never the validator's words, which quote the model's own answer). One place for the owner's message when a plan could not be read
// (the broker's task card and notices) and for the one line the activity feed says when the planner is asked to write its plan again (the worker's progress), so they never say different things.

import { PLAN_MISSING_DESIGN } from "./plan-design.js";

export const PLAN_UNREADABLE_CATEGORIES = ["e2e-shape", "checks-shape", "claims-shape", "too-long", "wrong-e2e-version", "work-breakdown", "other"] as const;
export type PlanUnreadableCategory = (typeof PLAN_UNREADABLE_CATEGORIES)[number];

/** What the owner is told when a plan could not be read: one fixed sentence per category, never the validator's words. */
export const PLAN_UNREADABLE_SENTENCES: Readonly<Record<PlanUnreadableCategory, string>> = {
  "e2e-shape": "the browser and API checks part did not match the required format",
  "checks-shape": "the checks it proposed did not match the required format",
  "claims-shape": "the claims or decisions did not match the required format",
  "too-long": "the plan was longer than the limit",
  "wrong-e2e-version": "the browser and API checks part used a format version this project does not offer",
  "work-breakdown": "the work breakdown did not match the required format",
  "other": "its answer did not match the required format",
};

/** The category a task's stored unreadable-plan record names: its own when it is one this release knows, else worked out from the stored problems. */
export function storedPlanUnreadableCategory(stored: { category?: string | undefined; errors?: readonly string[] | undefined }): PlanUnreadableCategory {
  const known = (PLAN_UNREADABLE_CATEGORIES as readonly string[]).includes(stored.category ?? "") ? stored.category as PlanUnreadableCategory : undefined;
  return known ?? planUnreadableCategory(stored.errors ?? []);
}

/**
 * The one sentence that says why a plan could not be used, in fixed words: what Slack, Linear and the web card all say first (the stop record's `reason` is this sentence). `name` is the document ("plan", "coding plan"); with no category
 * the sentence says only that it could not be read. `autoRetried`: Rovara already asked once more by itself and got the same problem.
 */
export function planUnreadableWords(input: { name: string; category?: PlanUnreadableCategory | undefined; autoRetried?: boolean | undefined }): string {
  const again = input.autoRetried === true ? " It tried once more by itself and got the same problem." : "";
  return input.category === undefined ? `Rovara couldn't read the ${input.name} it wrote.${again}` : `Rovara couldn't read the ${input.name} it wrote: ${PLAN_UNREADABLE_SENTENCES[input.category]}.${again}`;
}

/** What a person can do about an unreadable plan, after the sentence above. */
export const PLAN_UNREADABLE_NEXT = "Choose Retry planning (it gets the problems found), or Close.";

/**
 * The category of an unreadable plan, from the fixed field words the validator puts at the start of each problem (its
 * `<subject>: <field> <problem>` form) and from the broker's own fixed sentences (too long, version not offered, ordered work, the task graph's checks), never from the model's own text. Several categories: the most telling one wins.
 */
export function planUnreadableCategory(errors: readonly string[]): PlanUnreadableCategory {
  const found = new Set<PlanUnreadableCategory>();
  for (const error of errors) {
    const whole = error.trim();
    const colon = whole.indexOf(": ");
    const rest = colon < 0 ? whole : whole.slice(colon + 2);
    if (/^e2e schemaVersion (?:must be|\d+ was not offered)\b/u.test(rest)) found.add("wrong-e2e-version");
    else if (whole === "the answer is too long" || whole === "the plan is too long once saved") found.add("too-long");
    else if (/^ordered work is available only\b/u.test(whole) || /^graph(?:\.|:)/u.test(whole)) found.add("work-breakdown");
    else if (/^(?:e2e\b|E2E intent\b|scenarioProves\b)/u.test(rest) || /^scenarioProves\b/u.test(whole)) found.add("e2e-shape");
    else if (/^checks?\b/u.test(rest) || /^check\s/u.test(whole)) found.add("checks-shape");
    else if (/^work(?:Breakdown|\s+breakdown)\b/u.test(rest)) found.add("work-breakdown");
    else if (/^(?:the plan|claim|decision)\b/u.test(whole) || /^(?:why|title|claims|decisions|notChanging|risks)\b/u.test(rest)) found.add("claims-shape");
    else found.add("other");
  }
  return (["wrong-e2e-version", "e2e-shape", "checks-shape", "work-breakdown", "too-long", "claims-shape", "other"] as const).find((category) => found.has(category)) ?? "other";
}

/** What was wrong with a planner's answer, as the worker found it on one try. */
export interface PlanTryProblems {
  /** The reader's problems with the answer's shape (empty when it read). */
  readErrors: readonly string[];
  /** How many places the plan cites code that does not match the files. */
  citationIssues: number;
  /** The answer is longer than the limit. */
  tooLong: boolean;
}

/** The reason when a design had no `design` member and nothing else was wrong (said in its own words: the answer's format was fine). */
export const PLAN_DESIGN_MISSING_REASON = "the design had no design section (the approach and the changes)";

/** The line the activity feed says when the one more try still gave no `design` member: the design is kept in the older form, and the agent is not asked again. */
export const PLAN_DESIGN_KEPT_OLD_LINE = "The design still has no design section. It is kept in the older form (the requirements with how they work), and the agent is not asked again.";

const onlyMissingDesign = (errors: readonly string[]): boolean => errors.length > 0 && errors.every((error) => error === PLAN_MISSING_DESIGN);

/** The reasons a try failed, in plain words, most telling first. Empty when nothing was wrong. */
export function planTryReasons(problems: PlanTryProblems): string[] {
  return [
    ...(problems.readErrors.length === 0 ? [] : [onlyMissingDesign(problems.readErrors) ? PLAN_DESIGN_MISSING_REASON : PLAN_UNREADABLE_SENTENCES[planUnreadableCategory(problems.readErrors)]]),
    ...(problems.tooLong && planUnreadableCategory(problems.readErrors) !== "too-long" ? [PLAN_UNREADABLE_SENTENCES["too-long"]] : []),
    ...(problems.citationIssues > 0 ? ["the plan cites code that does not match the files"] : []),
  ];
}

/** The line the activity feed says when the planner is asked once more: the reason, and that this is the one more try. */
export const planAskedAgainLine = (problems: PlanTryProblems): string => `The plan could not be used: ${planTryReasons(problems).join(", and ")}. The agent is asked to write it again, once.`;

/** The line the activity feed says when that one more try failed too: the reason, and that Rovara stops asking the agent in this step. */
export const planGaveUpLine = (problems: PlanTryProblems): string => `The plan still could not be used: ${planTryReasons(problems).join(", and ")}. The agent is not asked again in this step.`;

/** The line the activity feed says when the one more try worked: that Rovara fixed the plan (its format, when the format was what was wrong) and went on. Said once, only after a try that really worked. */
export const planFixedLine = (problems: PlanTryProblems): string => `Rovara fixed the plan${problems.readErrors.length > 0 ? "'s format" : ""} and continued.`;

/** The line for the end of the one more try: that it worked (`planFixedLine`, of the first try's problems), or that it failed too (`planGaveUpLine`, of the second try's). */
export const planSecondTryLine = (first: PlanTryProblems, second: PlanTryProblems): string => (planTryReasons(second).length === 0 ? planFixedLine(first) : planGaveUpLine(second));

/** A minimal valid `claims`, `notChanging`, `risks` and `decisions`, shown to a planner whose claims or decisions did not read (a test reads it back with the plan reader, so it cannot drift from the format). */
export const PLAN_REPAIR_CLAIMS_EXAMPLE = {
  why: [{ text: "Append a line to the end of README.md", author: "the person who asked" }],
  claims: [{ id: "1", text: "README.md ends with the new line", children: [{ id: "1.1", text: "Nothing else in README.md changes" }] }],
  notChanging: ["Every other line of README.md"],
  risks: ["None"],
  decisions: [{
    id: "d1", claimId: "1", question: "Add a blank line before the new line?",
    options: [{ id: "no-blank-line", label: "No blank line", consequence: "The new line follows the last line directly" }, { id: "blank-line", label: "A blank line first", consequence: "The new line is set apart from the text above" }],
    recommended: "no-blank-line",
  }],
} as const;

/** A minimal valid `checks` member: a file check, and a program with its arguments (a whole script is ONE argument). */
export const PLAN_REPAIR_CHECKS_EXAMPLE = {
  checks: [
    { label: "README has the new line", kind: "file-contains", cwd: "repo", path: "README.md", text: "<the exact new line>", proves: ["1"], expectOnBase: "fail" },
    { label: "README ends with the new line", kind: "file-ends-with", cwd: "repo", path: "README.md", text: "<the exact new line>", proves: ["1"], expectOnBase: "fail" },
    { label: "The new test passes", cwd: "repo", executable: "npm", args: ["test", "--", "<the test file you add or update>"], proves: ["1"], expectOnBase: "fail" },
  ],
  none_reason: null,
} as const;

/** A minimal valid `e2e` intent (version 1); a plan with nothing to run in a browser or against an API leaves `e2e` out altogether. */
export const PLAN_REPAIR_E2E_EXAMPLE = {
  schemaVersion: 1, requestedTargetIds: ["web"], accountContextRefs: [], semanticExportDeltas: [],
  scenarios: [{
    scenarioId: "s1", requirementId: "1", requestedTargetIds: ["web"], required: true, accountProfileId: "rovara-anonymous", minimumEvidence: "runtime", requiredRealComponentIds: [],
    steps: [{ kind: "navigate", path: "/" }], assertions: [{ kind: "visible", testId: "home", equals: true }],
  }],
} as const;

const fenced = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

const REPAIR_PARTS: Partial<Record<PlanUnreadableCategory, string>> = {
  "claims-shape": `The part to fix is the claims or decisions: \`why\` (1 to 10 entries, each text and author), \`claims\` (ranked; ids 1, 1.1, 1.1.1; text up to 300 characters), \`notChanging\` and \`risks\` (1 to 10 strings each, ["None"] when empty), and \`decisions\` (up to 20; each with id, claimId of a claim that exists, question, 2 to 4 options of id, label and consequence, and recommended: the id of exactly one option). A minimal valid example of these members:\n${fenced(PLAN_REPAIR_CLAIMS_EXAMPLE)}`,
  "checks-shape": `The part to fix is the \`checks\` member: each check has a label, a cwd (a repository path), either \`kind\` ("file-contains", "file-not-contains" or "file-ends-with") with path and text, or an executable (one program name, no spaces) with args (a whole script is ONE argument), and proves (claim IDs of this plan). A check that reads a file proves only text (a document, a comment, a constant, a Not changing line); a claim about what code does is proved by a check that runs the change's own test, as in the third check below. A minimal valid example of this member:\n${fenced(PLAN_REPAIR_CHECKS_EXAMPLE)}`,
  "e2e-shape": `The part to fix is the browser and API checks (the \`e2e\` member). When the task has nothing to run in a browser or against an API, leave \`e2e\` out of the plan completely; never write an empty or partial one. When it has, \`e2e\` needs exactly these members: schemaVersion, requestedTargetIds, accountContextRefs, scenarios and semanticExportDeltas, and each scenario has a scenarioId, requirementId, requestedTargetIds, required, accountProfileId, minimumEvidence, requiredRealComponentIds, steps and assertions. A minimal valid example:\n${fenced(PLAN_REPAIR_E2E_EXAMPLE)}`,
  "wrong-e2e-version": "The part to fix is the `e2e` member: this planning step does not offer the format version you used. Use schemaVersion 1 (the portable intent), or leave `e2e` out of the plan.",
  "work-breakdown": "The part to fix is the `workBreakdown` member. Leave it out unless the request needs several ordered coding pieces; when it does, follow the exact shape given above.",
  "too-long": "The plan is over the size limit. Keep the most important claims and decisions, drop the rest, and keep each claim to about 15 words.",
};

/** What each member of an `e2e` intent, of one of its scenarios and of one check must be, said short and in the planner's own field names (fixed words, never the model's text). */
const E2E_FIELD_SHAPES: Readonly<Record<string, string>> = {
  requestedTargetIds: "a list of target ids as text, for example [\"web\"] (a single id is still written inside [ ])",
  scenarios: "a list of scenario objects (a single scenario is still written inside [ ])",
  accountContextRefs: "a list; write [] when there are none",
  semanticExportDeltas: "a list; write [] when there are none",
  schemaVersion: "the number 1 (not text)",
};
const SCENARIO_FIELD_SHAPES: Readonly<Record<string, string>> = {
  scenarioId: "text, unique in the plan",
  requirementId: "the id of a claim, as text",
  requestedTargetIds: "a list of target ids as text, every one also in the e2e requestedTargetIds",
  required: "true or false",
  accountProfileId: "text, for example \"rovara-anonymous\"",
  minimumEvidence: "one of \"source\", \"mock-contract\", \"runtime\", \"external-live\"",
  requiredRealComponentIds: "a list of text; write [] when there are none",
  steps: "a list of step objects, each with a kind (for example {\"kind\":\"navigate\",\"path\":\"/\"}); a single step is still written inside [ ]",
  assertions: "a list of 1 to 20 assertion objects, each with a kind (for example {\"kind\":\"visible\",\"testId\":\"home\",\"equals\":true})",
};
const CHECK_FIELD_SHAPES: Readonly<Record<string, string>> = {
  label: "text of 1 to 80 characters on one line",
  cwd: "a repository folder path as text, for example \"repo\"",
  executable: "ONE program name as text, no spaces or shell operators",
  args: "a list of text arguments (a whole script is ONE argument); write [] for none",
  proves: "a list of claim ids as text, for example [\"1\"]",
  expectOnBase: "\"pass\" or \"fail\"",
  timeoutSeconds: "a whole number from 1 to 1800",
  kind: "\"file-contains\", \"file-not-contains\" or \"file-ends-with\"",
  path: "a file path as text",
  text: "the exact text to look for, as text",
};
const MEMBER_OF_E2E = /\be2e (?!scenarios \d)(\w+)/u;
const MEMBER_OF_SCENARIO = /\be2e scenarios \d+ (\w+)/u;
const MEMBER_OF_CHECK = /^check [^:]*: (\w+)\b/u;
const MEMBERS_SHOWN_MAX = 6;

/**
 * One line for each field a problem names (the first six, in the order found): `Field \`e2e.scenarios[].steps\`: expected a list of step objects ...`. The field comes from the validator's own field words
 * (its `<subject>: <field> <problem>` form) and is looked up in a fixed table, so only Rovara's words are said, and a field it does not know says nothing.
 */
export function planRepairFieldLines(errors: readonly string[]): string[] {
  const lines = new Map<string, string>();
  for (const error of errors) {
    const rest = error.slice(error.indexOf(": ") + 2);
    const scenario = MEMBER_OF_SCENARIO.exec(rest)?.[1];
    const e2e = scenario === undefined ? MEMBER_OF_E2E.exec(rest)?.[1] : undefined;
    const check = MEMBER_OF_CHECK.exec(error)?.[1];
    const found: [string, string | undefined] | undefined = scenario !== undefined ? [`e2e.scenarios[].${scenario}`, SCENARIO_FIELD_SHAPES[scenario]]
      : e2e !== undefined ? [`e2e.${e2e}`, E2E_FIELD_SHAPES[e2e]]
      : check !== undefined ? [`checks.checks[].${check}`, CHECK_FIELD_SHAPES[check]]
      : undefined;
    if (found?.[1] !== undefined && !lines.has(found[0])) lines.set(found[0], `Field \`${found[0]}\`: expected ${found[1]}.`);
  }
  return [...lines.values()].slice(0, MEMBERS_SHOWN_MAX);
}

/** The most parts a repair message explains (the first two kinds of problem found, most telling first). */
const REPAIR_PARTS_MAX = 2;

/**
 * What the planner is told, beyond the validator's own problem lines, when its answer did not read: which part of the plan was wrong, and a minimal valid example of that part. Fixed words and fixed examples only
 * (never the model's own text), and empty when the problems say nothing about a known part. It is only ever added to the repair message: the format check itself is not touched.
 */
export function planRepairGuidance(errors: readonly string[]): string {
  const found = new Set<PlanUnreadableCategory>(errors.map((error) => planUnreadableCategory([error])));
  const order = ["wrong-e2e-version", "e2e-shape", "checks-shape", "work-breakdown", "too-long", "claims-shape"] as const;
  const parts = order.filter((category) => found.has(category)).slice(0, REPAIR_PARTS_MAX).flatMap((category) => REPAIR_PARTS[category] ?? []);
  const fields = planRepairFieldLines(errors);
  const fieldBlock = fields.length === 0 ? [] : [`The exact fields to fix, and the shape each must have:\n${fields.join("\n")}`];
  return [...fieldBlock, ...parts].join("\n\n");
}

/** `planRepairGuidance` as the end of a repair message: a blank line and the guidance, or nothing when there is none. */
export function planRepairSuffix(errors: readonly string[]): string {
  const guidance = planRepairGuidance(errors);
  return guidance === "" ? "" : `\n\n${guidance}`;
}
