// WORDS A PERSON CAN ACT ON (owner go 2026-12-13, FABLE-REVIEW-1213B-UIUX U4): the reasons a requirement is "Not proven" or "Couldn't check", said as what happened and what to do. The proof table and the test review write fixed
// sentences that name their own rule ("the test does not name what the requirement names"); these are what a person reads on the task page, in the merge card and in Slack. The rewrite changes the words only: the state, the count and the
// rule behind them stay what the proof table decided, so nothing here can make a requirement look more or less proven. Pure, browser-safe, fixed words.
import { redactText } from "./redaction.js";
import { firstFailedReview } from "./test-review-verdict.js";
import type { ProofRequirement, ProofSummary } from "./proof-record.js";

/** "Not proven: the test does not name what the requirement names" (and the page check's and scenario's twin sentences). */
const DOES_NOT_NAME = /^(Not proven): the (test|check) does not name what the requirement names\.?$/iu;
/** "Not proven: Rovara's test didn't pass review (<fixed sentence of the question that failed>)". */
const REVIEW_FAILED = /^(Not proven): Rovara's test didn't pass review \((.+)\)\.?$/iu;
const COULD_NOT_LOAD = /^(Not proven): on the unchanged code the test could not load, so it did not show the requirement failing\.?$/iu;

/**
 * The reason as a person can act on it. A reason this table does not know is returned as it is (never dropped, never guessed), so a rule added later still reads its own sentence until it is added here. The "being reviewed" sentence
 * (`TEST_REQUIREMENT_WORDS.review_not_asked`) is left as it is: the task page compares it to say "checking", and words it its own way.
 */
export function actionableReasonOf(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const text = reason.trim();
  const named = DOES_NOT_NAME.exec(text);
  if (named !== null) return `${named[1]!}: Rovara could not link any ${named[2]!.toLowerCase()} to this requirement. Ask for a ${named[2]!.toLowerCase()} that checks it, or accept it unproven.`;
  const review = REVIEW_FAILED.exec(text);
  if (review !== null) return `${review[1]!}: an independent review of the test said ${review[2]!}. Ask for a better test, or accept it unproven.`;
  if (COULD_NOT_LOAD.test(text)) return "Not proven: the test does not build on the old code, so it did not show the requirement failing. Rovara could not tell whether the new code is missing.";
  return reason;
}

/**
 * The reviewer's own reason, for the "Why" fold behind a failed review: one line, redacted again, and only where the independent review ran and a question failed. It is a model's words, so the page marks it as the AI reviewer's and never
 * lets it stand in for the fixed reason beside it. Undefined where there is none (a review that passed, did not run, or a requirement the review never judged).
 */
export function reviewerWordsOf(requirement: Pick<ProofRequirement, "testReview">): string | undefined {
  const review = requirement.testReview;
  if (review === undefined || !review.ran) return undefined;
  const failed = firstFailedReview(review.verdict);
  const words = failed === undefined ? "" : redactText(failed.reason).replace(/\s+/gu, " ").trim();
  return words === "" ? undefined : words;
}

/** The "Why" a requirement carries when it is not proven: the reviewer's words (see `reviewerWordsOf`), only for a requirement that is not proven. */
const shownNotProven = (requirement: Pick<ProofRequirement, "status" | "state">): boolean => requirement.status !== "proven" || (requirement.state !== undefined && requirement.state !== "proven");

/**
 * The proof as the task view serves it: every reason said as the table above, and the reviewer's own words kept apart for the "Why" fold (`reviewerWords`). Counts, states, evidence and checks are copied as they are. A record whose reasons
 * all read the same is returned as it is (same object).
 */
export function actionableProof(proof: ProofSummary): ProofSummary {
  let changed = false;
  const requirements = proof.requirements.map((requirement) => {
    const reason = actionableReasonOf(requirement.reason);
    const why = shownNotProven(requirement) ? reviewerWordsOf(requirement) : undefined;
    if (reason === requirement.reason && why === undefined) return requirement;
    changed = true;
    return { ...requirement, ...(reason === undefined ? {} : { reason }), ...(why === undefined ? {} : { reviewerWords: why }) };
  });
  return changed ? { ...proof, requirements } : proof;
}
