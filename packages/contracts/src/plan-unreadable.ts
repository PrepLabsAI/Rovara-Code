// Why a plan the planner wrote could not be used, in fixed words (never the validator's words, which quote the model's own answer). One place for the owner's message when a plan could not be read
// (the broker's task card and notices) and for the one line the activity feed says when the planner is asked to write its plan again (the worker's progress), so they never say different things.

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

/** The reasons a try failed, in plain words, most telling first. Empty when nothing was wrong. */
export function planTryReasons(problems: PlanTryProblems): string[] {
  return [
    ...(problems.readErrors.length === 0 ? [] : [PLAN_UNREADABLE_SENTENCES[planUnreadableCategory(problems.readErrors)]]),
    ...(problems.tooLong && planUnreadableCategory(problems.readErrors) !== "too-long" ? [PLAN_UNREADABLE_SENTENCES["too-long"]] : []),
    ...(problems.citationIssues > 0 ? ["the plan cites code that does not match the files"] : []),
  ];
}

/** The line the activity feed says when the planner is asked once more: the reason, and that this is the one more try. */
export const planAskedAgainLine = (problems: PlanTryProblems): string => `The plan could not be used: ${planTryReasons(problems).join(", and ")}. The agent is asked to write it again, once.`;

/** The line the activity feed says when that one more try failed too: the reason, and that Rovara stops asking the agent in this step. */
export const planGaveUpLine = (problems: PlanTryProblems): string => `The plan still could not be used: ${planTryReasons(problems).join(", and ")}. The agent is not asked again in this step.`;
