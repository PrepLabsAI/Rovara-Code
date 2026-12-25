import { z } from "zod";
import { REQUIREMENT_KINDS, requirementKindOf } from "./requirement-kind.js";

/**
 * The independent review of a test Rovara wrote in its own change (owner decision, 2026-12-10). The test counts as proof of a requirement ONLY after a reviewer that is a separate model call, not the
 * builder, passes it. The reviewer sees only the requirement, the test file diff and the base and candidate test-proof results, and answers three questions, each with a one-line reason:
 *
 *  1. `checks`: does the test really check what the requirement asks (the named element or text, the named role)?
 *  2. `failsForRightReason`: does it fail on the old code for the right reason (an assertion about the requirement, not a load error or an unrelated failure)?
 *  3. `real`: is it a real test, not rigged to pass (no always-true asserts, no mocking the thing under test, no skipped branches)?
 *
 * All three must pass, or the requirement reads "Not proven: Rovara's test didn't pass review (<fixed sentence for the failed question>)". A reviewer that could not run (a model error, a spending limit, an answer that does not
 * read) is "not checked", never proven. The verdict and its reasons are kept on the proof record (`ProofRequirement.testReview`). Pure zod, browser-safe.
 */

export const TEST_REVIEW_QUESTIONS = ["checks", "failsForRightReason", "real"] as const;
export type TestReviewQuestion = (typeof TEST_REVIEW_QUESTIONS)[number];

/** The longest reason kept. A reason is a model's words: one line, cut, and never more than this on any page. */
export const TEST_REVIEW_REASON_MAX = 160;

/** One line, no control or format characters, cut at the limit. Nothing a model wrote reaches a page in any other shape. */
export function oneLineReason(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, TEST_REVIEW_REASON_MAX).trim();
}

/**
 * WHY QUESTION 1 FAILED, in Rovara's own words (S2 gap 2, 1213). The reviewer's `reason` is a model's text and stays off pages; these are what Rovara's OWN checks of the stated conditions and of the named members found (`test-review.ts`
 * `conditionsAnswerOf`, `membersAnswerOf`), kept as a code and worded by a fixed sentence (`GAP_WORDS`) that holds no test, claim or file text, so a page can say why without a word of the model's or the test's. Only Rovara sets it
 * (a `gap` in a reviewer's reply is dropped before the reply is read).
 */
export const CHECK_GAPS = ["condition_not_created", "dependency_not_changed", "startup_not_run", "member_not_exercised", "member_masked"] as const;
export type CheckGap = (typeof CHECK_GAPS)[number];
const GAP_WORDS: Readonly<Record<CheckGap, string>> = {
  condition_not_created: "the test never creates the condition the requirement states",
  dependency_not_changed: "the test never makes the dependency unreachable or unconfigured",
  startup_not_run: "the test never starts the app, so startup behaviour isn't exercised",
  member_not_exercised: "the test never exercises every case the requirement names",
  member_masked: "the test never shows a case the requirement names on its own, because another rule already gives the result",
};

const AnswerSchema = z.object({ pass: z.boolean(), reason: z.string().max(TEST_REVIEW_REASON_MAX).transform((value) => oneLineReason(value)) }).strict();
const ChecksAnswerSchema = z.object({ pass: z.boolean(), reason: z.string().max(TEST_REVIEW_REASON_MAX).transform((value) => oneLineReason(value)), gap: z.enum(CHECK_GAPS).optional() }).strict();
export type TestReviewAnswer = z.infer<typeof AnswerSchema>;

/** What the reviewer answered. A pass with no reason is accepted; a refusal with no reason is not (a "no" has to say why). */
export const TestReviewVerdictSchema = z.object({
  checks: ChecksAnswerSchema,
  failsForRightReason: AnswerSchema,
  real: AnswerSchema,
  /**
   * Batch P (P3, owner D3): the reviewer's own reading of the requirement's kind. The proof table uses the planner's tag only where the independent reviewer reads the same kind (`row-kind.ts` `confirmedKindOf`); on any other answer, or
   * none (a review kept before this member), the stricter rule applies. It never makes a review pass: `testReviewPasses` reads the three questions only.
   */
  kind: z.enum(REQUIREMENT_KINDS).optional(),
  /** Batch P (P3, owner D1): present only when the requirement carried a plan-check `cannot_prove` doubt: the reviewer's answer to it (pass: the test does show this requirement despite the doubt). */
  doubt: AnswerSchema.optional(),
}).strict().superRefine((verdict, context) => {
  for (const question of [...TEST_REVIEW_QUESTIONS, ...(verdict.doubt === undefined ? [] : ["doubt" as const])]) {
    const answer = verdict[question];
    if (answer !== undefined && !answer.pass && answer.reason === "") context.addIssue({ code: "custom", path: [question, "reason"], message: "a question that fails needs a reason" });
  }
});
export type TestReviewVerdict = z.infer<typeof TestReviewVerdictSchema>;

/**
 * The version of the review rules a kept review was asked under (REVIEW PER REQUIREMENT, 1214). 1: one review per test check, one yes or no answering for every requirement the check covers (the requirements joined and cut
 * at 4,000 characters), so one failed requirement sank every other one and a kept review answered for requirements it was never shown. 2: the reviewer answers each requirement by its id, every requirement it is shown whole (the
 * list is split over several calls, never cut), and each answer is kept under that requirement's own key (`testReviewKeyForRequirement`). A kept row below this version is read as nothing reviewed and asked again
 * (`test-review-run.ts` `readKeptRow`); it is never a reason to skip a review (`REVIEW_RULES_SINCE` is about the proof's stamp, not this).
 */
export const TEST_REVIEW_RULES_VERSION = 2;

/** The verdict as the record keeps it: the reviewer's answers, or that it could not run. */
export type TestReviewOutcome = { ran: true; verdict: TestReviewVerdict } | { ran: false; failure: string };

/** Reads a reviewer's reply. The reply is untrusted: anything that is not exactly the three answers is `undefined` (the review did not run). A reason longer than the limit is cut, not refused. */
export function readTestReviewVerdict(reply: unknown): TestReviewVerdict | undefined {
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return undefined;
  if (Object.keys(reply).some((key) => !(VERDICT_KEYS as readonly string[]).includes(key))) return undefined;
  const record = reply as Record<string, unknown>;
  const cut = Object.fromEntries(TEST_REVIEW_QUESTIONS.map((question) => [question, cutAnswer(record[question])]));
  // P3: the kind and the answer to a doubt are extra: one that does not read is left out (no kind: the stricter rule; no answer: the doubt holds), never a reason to refuse the three answers.
  const kind = requirementKindOf(record["kind"]);
  const doubt = AnswerSchema.safeParse(cutAnswer(record["doubt"]));
  const doubtField = doubt.success && (doubt.data.pass || doubt.data.reason !== "") ? { doubt: doubt.data } : {};
  const parsed = TestReviewVerdictSchema.safeParse({ ...cut, ...(kind === undefined ? {} : { kind }), ...doubtField });
  return parsed.success ? parsed.data : undefined;
}

/** One answer with its reason made one line and cut (anything else is returned as it is, for the schema to refuse). */
function cutAnswer(answer: unknown): unknown {
  const reason = answer !== null && typeof answer === "object" ? (answer as { reason?: unknown }).reason : undefined;
  return answer !== null && typeof answer === "object" && typeof reason === "string" ? { ...answer, reason: oneLineReason(reason) } : answer;
}

/** The members a verdict may hold: the three questions, the reviewer's kind and its answer to a doubt. */
const VERDICT_KEYS = [...TEST_REVIEW_QUESTIONS, "kind", "doubt"] as const;


/** All three questions passed. */
export const testReviewPasses = (verdict: TestReviewVerdict): boolean => TEST_REVIEW_QUESTIONS.every((question) => verdict[question].pass);

/** The first question that failed, in the order asked, with its reason. */
export function firstFailedReview(verdict: TestReviewVerdict): { question: TestReviewQuestion; reason: string } | undefined {
  const question = TEST_REVIEW_QUESTIONS.find((asked) => !verdict[asked].pass);
  return question === undefined ? undefined : { question, reason: verdict[question].reason };
}

/** The sentence of a test that did not pass review: a fixed sentence keyed by the question that failed (the reason code). The reviewer's own words (`reason`) are kept on the record and are never part of this sentence, so no model text reaches a page or a pull request. */
const QUESTION_WORDS: Readonly<Record<TestReviewQuestion, string>> = {
  checks: "it does not check what the requirement asks",
  failsForRightReason: "it does not fail on the old code for the right reason",
  real: "it is not a real test",
};
export function testReviewFailureWords(verdict: TestReviewVerdict): string {
  const failed = firstFailedReview(verdict);
  if (failed === undefined) throw new Error("the review passed");
  // A failure Rovara's own check found says so in its own fixed words; the reviewer's text is never shown.
  if (failed.question === "checks" && verdict.checks.gap !== undefined) return `Not proven: Rovara's test didn't pass review (${GAP_WORDS[verdict.checks.gap]})`;
  return `Not proven: Rovara's test didn't pass review (${QUESTION_WORDS[failed.question]})`;
}
