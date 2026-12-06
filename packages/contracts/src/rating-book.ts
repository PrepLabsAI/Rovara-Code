// What this process has been told about each model's ratings, by the gateway's offered list (the one reader of it, the broker's offered-models-http.ts, calls `rememberOfferedRatings` with every list it reads).
// Code keeps no model table: the book holds only what a gateway sent, keyed by the model's canonical name so one model offered over two routes is one entry, and the review gate, the strength comparison
// and the classifier read it through `ratingFor` and `strengthOrderFor`. A model the book has no rating for is unrated.
import { agentModelIdentity } from "./agent-model-choice.js";
import { canonicalModelName, type ModelIdentifier } from "./models-node.js";
import type { OfferedJobRating, OfferedRatings, RatingJob } from "./model-ratings.js";

interface Held { ratings: OfferedRatings; strengthOrder?: number }
const held = new Map<string, Held>();

/** The most models the book holds (the offered list's own limit is 512 per company; several companies' lists merge here). */
const BOOK_MAX = 4096;

type ListedModel = { model: string; ratings?: OfferedRatings | undefined; strengthOrder?: number | undefined };

/** Takes every rating a gateway's list carries. A listed model with ratings replaces what the book held for it; one without keeps what it held (a gateway older than this change sends none). */
export function rememberOfferedRatings(models: readonly ListedModel[]): void {
  for (const entry of models) {
    if (entry.ratings === undefined) continue;
    const key = canonicalModelName(agentModelIdentity(entry.model));
    if (!held.has(key) && held.size >= BOOK_MAX) continue;
    held.set(key, { ratings: entry.ratings, ...(entry.strengthOrder === undefined ? {} : { strengthOrder: entry.strengthOrder }) });
  }
}

/** TESTS ONLY (it throws outside a test run): holds `ratings` for each model identity given (a stand-in a test scripts), under its own canonical name. */
export function rememberRatingsForTests(models: readonly ModelIdentifier[], ratings: OfferedRatings): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("rememberRatingsForTests is for tests only");
  for (const model of models) held.set(canonicalModelName(model), { ratings });
}

/** The rating the gateway sent for this model and job, or undefined (never told: unrated). */
export function ratingFor(model: ModelIdentifier, job: RatingJob): OfferedJobRating | undefined {
  return held.get(canonicalModelName(model))?.ratings[job];
}

/** The model's place in the strength order (1 the strongest), or undefined when the gateway sent none. */
export function strengthOrderFor(model: ModelIdentifier): number | undefined {
  return held.get(canonicalModelName(model))?.strengthOrder;
}

/** TESTS ONLY (it throws outside a test run): puts the book back to empty. */
export function clearOfferedRatings(): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("clearOfferedRatings is for tests only");
  held.clear();
}
