// What a model is rated for as a checker (design 2.2), read through ONE port, so the rule that compares models never reads a model's name for it.
//
// The data is the rating the gateway sent with its offered list, or Code's stop-gap rows where it sent none (`packages/contracts/src/rating-book.ts`, read through `gateRatingFor`): GATE_RATINGS, the one reader every host
// hands the model-selection service (it is a required dependency; there is no "no ratings" reader in the product), so the accept, the change's words and the less-safe check read the same ratings the review gate does.
import { gateRatingFor, type ModelIdentifier } from "@agentx/contracts";

export type CheckingJob = "plan_check" | "code_review" | "security_review";
/** `full`: may block. `notes only`: runs, but its findings are notes. `unrated`: nobody has rated it for this job (treated as notes only). */
export type CheckerRating = "full" | "notes only" | "unrated";

export interface ModelRatingsReader {
  /** How the model is rated for the job; undefined when this install has no rating data at all for it (it is then neither a blocker nor a note-giver by rating: the older rule stands). */
  ratingFor(model: ModelIdentifier, job: CheckingJob): CheckerRating | undefined;
}

/** The ratings the review gate reads (the gateway's, else the stop-gap rows Code ships; a model in neither is unrated). The reader every host gives the model-selection service. */
export const GATE_RATINGS: ModelRatingsReader = { ratingFor: (model, job) => gateRatingFor(model, job) };

const RANK: Record<CheckerRating, number> = { full: 0, "notes only": 1, unrated: 2 };
/** 0 is the strongest; a model not rated at all is last. */
export const ratingRank = (rating: CheckerRating): number => RANK[rating];

/** Whether a model below the bar for the job would be given a say it cannot have: it is not rated "full" (data says so). */
export const belowTheBar = (reader: ModelRatingsReader, model: ModelIdentifier, job: CheckingJob): boolean => {
  const rating = reader.ratingFor(model, job);
  return rating !== undefined && rating !== "full";
};
