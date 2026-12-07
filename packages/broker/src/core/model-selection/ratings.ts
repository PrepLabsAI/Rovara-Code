// What a model is rated for as a checker (design 2.2), read through ONE port, so the rule that compares models never reads a model's name for it.
//
// The data is the rating the gateway sent with its offered list, or Code's stop-gap rows where it sent none (`packages/contracts/src/rating-book.ts`, read through `gateRatingFor`). Until the host hands `gateRatingFor` to the service
// as `ratings`, an install without a reader has NO rating data here (`ratingFor` answers undefined), and `classify.ts` compares by the gateway's strength order (`strengthOrderFor`) instead.
import type { ModelIdentifier } from "@agentx/contracts";

export type CheckingJob = "plan_check" | "code_review" | "security_review";
/** `full`: may block. `notes only`: runs, but its findings are notes. `unrated`: nobody has rated it for this job (treated as notes only). */
export type CheckerRating = "full" | "notes only" | "unrated";

export interface ModelRatingsReader {
  /** How the model is rated for the job; undefined when this install has no rating data at all for it (it is then neither a blocker nor a note-giver by rating: the older rule stands). */
  ratingFor(model: ModelIdentifier, job: CheckingJob): CheckerRating | undefined;
}

/** The reader of an install with no rating data. */
export const NO_RATINGS: ModelRatingsReader = { ratingFor: () => undefined };

const RANK: Record<CheckerRating, number> = { full: 0, "notes only": 1, unrated: 2 };
/** 0 is the strongest; a model not rated at all is last. */
export const ratingRank = (rating: CheckerRating): number => RANK[rating];

/** Whether a model below the bar for the job would be given a say it cannot have: it is not rated "full" (data says so). */
export const belowTheBar = (reader: ModelRatingsReader, model: ModelIdentifier, job: CheckingJob): boolean => {
  const rating = reader.ratingFor(model, job);
  return rating !== undefined && rating !== "full";
};
