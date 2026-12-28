// REVIEW PER REQUIREMENT (1214): fixtures for the reviewer that answers each requirement by its id (`test-review.ts` `outcomesOfReply`) and for the kept answers the rule reads, one per requirement (`testReviewKeyForRequirement`).
import { testReviewKeyForRequirement, type TestReviewOutcome } from "@agentx/contracts";
import type { KeptReviewOutcome } from "../../packages/broker/src/core/proof/check-test-files.js";
import { requirementTextDigest } from "../../packages/broker/src/core/build-step/test-review-run.js";

/** The requirements one review prompt shows: the data line between the boundary markers. */
export function promptRequirements(prompt: string): Array<{ id: string; text: string; keepsBehaviour?: true; plannedToFailOnOld?: true }> {
  const lines = prompt.split("\n");
  const begin = lines.findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA"));
  const data = JSON.parse(lines[begin + 1]!) as { requirements: Array<{ id: string; text: string; keepsBehaviour?: true; plannedToFailOnOld?: true }> };
  return data.requirements;
}

/** A per-requirement reply: the same single-requirement answer (the three questions and its conditions) for every id the prompt shows, or the answer a function gives for each. */
export function replyForEach(answer: Record<string, unknown> | ((requirement: { id: string; text: string }) => Record<string, unknown>)): (prompt: string) => string {
  return (prompt) => JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...(typeof answer === "function" ? answer(requirement) : answer) })) });
}

/** The kept answers of one check's review, the same outcome under each requirement's own key. */
export const reviewedFor = (checkId: string, claimIds: readonly string[], outcome: TestReviewOutcome): Record<string, TestReviewOutcome> =>
  Object.fromEntries(claimIds.map((claimId) => [testReviewKeyForRequirement(checkId, claimId), outcome]));

/** Kept answers as `runTestReviews` keeps them now: each one that ran is marked as given on the check's own test files (`KeptReviewOutcome`). */
export const asKeptNow = (reviews: Readonly<Record<string, TestReviewOutcome>>): Record<string, KeptReviewOutcome> =>
  Object.fromEntries(Object.entries(reviews).map(([key, outcome]) => [key, outcome.ran ? { ...outcome, scoped: true as const } : outcome]));

type ClaimTree = { id: string; children?: readonly ClaimTree[] | undefined };
const idsOf = (claims: readonly ClaimTree[]): string[] => claims.flatMap((claim) => [claim.id, ...idsOf(claim.children ?? [])]);
/** The kept answers of one check's review for every requirement of a plan (each under its own key): what a review that was shown them all and passed each one keeps. */
export const reviewedForPlan = (checkId: string, plan: { claims: readonly ClaimTree[] }, outcome: TestReviewOutcome): Record<string, TestReviewOutcome> => reviewedFor(checkId, idsOf(plan.claims), outcome);

type TextTree = { id: string; text: string; children?: readonly TextTree[] | undefined };
const textsOf = (claims: readonly TextTree[]): Array<[string, string]> => claims.flatMap((claim) => [[claim.id, claim.text] as [string, string], ...textsOf(claim.children ?? [])]);
/** What a kept row records beside each answer: the digest of the words the requirement was asked in (`test-review-run.ts` `askedTexts`), for every requirement of a plan on one check. */
export const askedTextsFor = (checkId: string, plan: { claims: readonly TextTree[] }): Record<string, string> =>
  Object.fromEntries(textsOf(plan.claims).map(([id, text]) => [testReviewKeyForRequirement(checkId, id), requirementTextDigest(text)]));
