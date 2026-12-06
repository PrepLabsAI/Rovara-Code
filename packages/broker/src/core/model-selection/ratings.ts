// What a model is rated for as a checker (design 2.2), read through ONE port, so the rule that compares models never reads a model's name for it.
//
// The data is `packages/contracts/src/review-gate-ratings.ts` (the table of the no-silent-weak-gate lane, PR #1922), read through `gateRatingFor`. Until that table is merged this file holds only the port: an install
// without a reader has NO rating data (`ratingFor` answers undefined), and the older comparison by a model's name pattern (`criticCapabilityTier`) stands in `classify.ts` exactly as it did. When the table is merged the one
// change is to hand `gateRatingFor` to the service as `ratings` (the host wiring), and the name pattern is read by nobody that has the data.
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
