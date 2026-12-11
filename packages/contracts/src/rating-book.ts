// What this process has been told about each model's ratings, by the gateway's offered list (the one reader of it, the broker's offered-models-http.ts, calls `rememberOfferedRatings` with every list it reads).
// Code keeps no model table: the book holds only what a gateway sent, keyed by the model's canonical name so one model offered over two routes is one entry, and the review gate, the strength comparison
// and the classifier read it through `ratingFor` and `strengthOrderFor`. A model the gateway sent NO ratings for (an older gateway, a gateway that is down or slow, a list that came by another path, a broker that has not read one yet)
// answers from the stop-gap rows Code ships (the ratings table of the model policy, release-model-register.ts, source "stop-gap": the same rows as the gateway's seed, which is generated from it), never "unrated": the prod pilot's checkers must not silently drop to notes only. A model the gateway DID send ratings for
// is answered by those alone (the stored ratings win, and an operator's removal is "none"); a model in neither is unrated.
//
// FAIL-OPEN, ACCEPTED (an operator's removal): the book is only as new as the last list this process read. Where it has read none with ratings (a gateway older than slice 1, a gateway that cannot read its
// ratings yet, a broker that has not read a list), a model whose rating an operator removed answers from its stop-gap row. Accepted because: a gateway-served step or second review only runs after a list read
// (a model is servable only from a list read within its TTL; the reviewer authority reads uncached), and every such read refreshes the book, removals included; the stop-gap rows are a short, conservative list;
// and a removal is rare. An operator who needs a model to stop at once also HIDES it (`hide`, model-catalog-operator.ts): the offered list drops it and the agent route refuses new calls on it, whatever any broker remembers.
import { agentModelIdentity } from "./agent-model-choice.js";
import { canonicalModelName, type ModelIdentifier } from "./models-node.js";
import type { OfferedJobRating, OfferedRatings, RatingJob } from "./model-ratings.js";
import { RELEASE_MODEL_REGISTER } from "./release-model-register.js";

interface Held { ratings: OfferedRatings; strengthOrder?: number }
const held = new Map<string, Held>();

/** The most models the book holds (the offered list's own limit is 512 per company; several companies' lists merge here). */
const BOOK_MAX = 4096;

type ListedModel = { model: string; ratings?: OfferedRatings | undefined; strengthOrder?: number | undefined };

/** Takes every rating a gateway's list carries. A listed model with ratings replaces what the book held for it; one without keeps what it held (a gateway older than this change sends none, and the stop-gap rows answer for it). */
export function rememberOfferedRatings(models: readonly ListedModel[]): void {
  for (const entry of models) {
    if (entry.ratings === undefined || Object.keys(entry.ratings).length === 0) continue;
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

const STOP_GAP_AS_OF = RELEASE_MODEL_REGISTER.ratingsAsOf;
const stopGapRow = (key: string) => (Object.hasOwn(RELEASE_MODEL_REGISTER.ratings, key) ? RELEASE_MODEL_REGISTER.ratings[key] : undefined);

/**
 * The rating for this model and job: the one the gateway sent when it sent ratings for the model (undefined for a job it did not rate), else the stop-gap row Code ships (source "stop-gap"), else undefined (unrated).
 */
export function ratingFor(model: ModelIdentifier, job: RatingJob): OfferedJobRating | undefined {
  const key = canonicalModelName(model);
  const sent = held.get(key);
  if (sent !== undefined) return sent.ratings[job];
  const band = stopGapRow(key)?.jobs[job];
  return band === undefined ? undefined : { band, source: "stop-gap", at: STOP_GAP_AS_OF };
}

/**
 * The model's place in the strength order (1 the strongest): the gateway's when it sent one, else, for a model it sent nothing for, the stop-gap row's tier (1 to 3, the same direction), else undefined. A model the gateway sent
 * ratings for but no place is undefined (the weakest for the classifier).
 */
export function strengthOrderFor(model: ModelIdentifier): number | undefined {
  const key = canonicalModelName(model);
  const sent = held.get(key);
  if (sent !== undefined) return sent.strengthOrder;
  const row = stopGapRow(key);
  return row === undefined ? undefined : row.order + 1;
}

/** TESTS ONLY (it throws outside a test run): puts the book back to empty. */
export function clearOfferedRatings(): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("clearOfferedRatings is for tests only");
  held.clear();
}
