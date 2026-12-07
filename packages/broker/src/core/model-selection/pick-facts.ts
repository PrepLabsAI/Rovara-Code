// The facts the pick rule reads about each model on offer (design 2.2, 3.1): built from the gateway's offered list and the ratings book, never from a model's name. One builder, read by the broker's own choice and
// stored beside the company's validated list for the dispatcher (which cannot ask the gateway).
//
//   works    the model is offered now and its real check has not failed or is not still waiting;
//   source   `rovara` (Rovara's AI) or the company's own source: a key the company brought (OpenAI, OpenRouter and Anthropic names are served only that way; a Bedrock or Claude name is Rovara's AI unless the list's
//            reviewer attestation says the company's own key serves it);
//   cost     how cheap the model is among the offered ones for the job's OWN mix of tokens (a check reads far more than it writes), from the exact list prices. Only the ORDER is kept (0 is cheapest): no price is stored.
//            A model with no exact price has no cost and is never picked;
//   ratings  the book's (the gateway's, else Code's dated stop-gap rows): see `rating-book.ts`.
import { z } from "zod";
import { OfferedRatingScoreSchema, RatingBandSchema, RatingJobSchema, RatingSourceSchema, agentModelIdentity, ratingFor, strengthOrderFor, type OfferedAgentModel, type RatingJob } from "@agentx/contracts";
import { defaultProfiles, type TokenProfile } from "../cost/token-profile.js";
import type { PickFact, PickRating } from "./pick.js";

const RATING_JOBS: readonly RatingJob[] = ["plan_check", "code_review", "security_review", "build", "quick"];

/** A company's own sources: the providers a key is brought for. Everything else is Rovara's AI. */
const OWN_KEY_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openrouter"]);

/** The tokens one call of a job reads and writes, from the default profile of the stage (cached reads and writes are input). */
function mixOf(profile: TokenProfile): { input: number; output: number } {
  return { input: profile.input + profile.cacheRead + profile.cacheWrite, output: profile.output };
}

/** What the offered list says about who serves a model: the reviewer attestation names the models a company's own key serves. */
export interface OfferedListForPick { models: readonly OfferedAgentModel[]; reviewerAccess?: { models: ReadonlyArray<{ model: string; ownKey?: true | undefined }> } | undefined }

/** The ratings book's rating of a model for each job it is rated for. */
function ratingsOf(model: ReturnType<typeof agentModelIdentity>): Partial<Record<RatingJob, PickRating>> {
  const ratings: Partial<Record<RatingJob, PickRating>> = {};
  for (const job of RATING_JOBS) {
    const found = ratingFor(model, job);
    if (found !== undefined) ratings[job] = { band: found.band, source: found.source, ...(found.score === undefined ? {} : { score: found.score }) };
  }
  return ratings;
}

export function pickFactsOf(list: OfferedListForPick, refused: ReadonlySet<string> = new Set()): PickFact[] {
  const profiles = defaultProfiles("TASK");
  const mixes = { doing: mixOf(profiles.build.typical), checking: mixOf(profiles.code_review.typical) };
  const ownKeyNames = new Set((list.reviewerAccess?.models ?? []).filter((entry) => entry.ownKey === true).map((entry) => entry.model));
  const priced = list.models.filter((entry) => entry.price !== undefined && entry.priceKnown !== false);
  // The order of each mix among the priced models (dense: equal cost, equal place).
  const rankOf = (mix: { input: number; output: number }): Map<string, number> => {
    const costs = priced.map((entry) => ({ model: entry.model, cost: mix.input * entry.price!.inputUsdPerMillion + mix.output * entry.price!.outputUsdPerMillion }));
    const distinct = [...new Set(costs.map((entry) => entry.cost))].sort((a, b) => a - b);
    return new Map(costs.map((entry) => [entry.model, distinct.indexOf(entry.cost)]));
  };
  const doing = rankOf(mixes.doing), checking = rankOf(mixes.checking);
  return list.models.map((entry) => {
    const model = agentModelIdentity(entry.model);
    const ownKey = ownKeyNames.has(entry.model) || OWN_KEY_PROVIDERS.has(model.provider);
    const ratings = ratingsOf(model);
    const order = strengthOrderFor(model);
    const status = entry.status;
    const lifecycle = entry.lifecycle;
    const cost = doing.has(entry.model) && checking.has(entry.model) ? { doing: doing.get(entry.model)!, checking: checking.get(entry.model)! } : undefined;
    return {
      model, source: ownKey ? model.provider : "rovara", ownKey,
      ...(entry.maker === undefined ? {} : { maker: entry.maker }),
      works: status === undefined || status.state === "ok", cost, ratings,
      ...(order === undefined ? {} : { strengthOrder: order }),
      ...(lifecycle?.state === "retiring" && lifecycle.endOfLifeAt !== undefined ? { endOfLifeAt: lifecycle.endOfLifeAt } : {}),
      ...(refused.has(entry.model) ? { refused: true as const } : {}),
    };
  });
}

/** The facts worth keeping beside the stored list: a model a check or a build could be picked on is one somebody has rated; the rest cannot meet any bar, so the stored copy stays small. */
export const ratedFacts = (facts: readonly PickFact[]): PickFact[] => facts.filter((fact) => Object.keys(fact.ratings).length > 0);

/**
 * The facts as the dispatcher keeps them beside the company's validated list (a sibling attribute of the policy row, never a key of the validated copy: an older dispatcher reads that copy strictly). The same facts, no
 * dollar amount (the dispatcher keeps no price, DEC 254zzz96): the order of cost is the whole of it. A copy that does not parse is no facts, and the rule then does not pick.
 */
export const StoredPickFactSchema = z.object({
  model: z.object({ provider: z.string().min(1).max(64), modelId: z.string().min(1).max(200) }).strict(),
  source: z.string().min(1).max(64), ownKey: z.boolean(), maker: z.string().min(1).max(100).optional(), works: z.boolean(),
  cost: z.object({ doing: z.number().int().min(0), checking: z.number().int().min(0) }).strict().optional(),
  ratings: z.partialRecord(RatingJobSchema, z.object({ band: RatingBandSchema, source: RatingSourceSchema, score: OfferedRatingScoreSchema.optional() }).strict()),
  strengthOrder: z.number().int().min(1).optional(), endOfLifeAt: z.string().max(40).optional(),
}).strict();
export const StoredPickFactsSchema = z.object({
  revision: z.number().int().min(0), facts: z.array(StoredPickFactSchema).max(200), validatedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(),
}).strict();

/** The facts to store for a company: the rated models only (a model nobody rated cannot meet any bar), as plain JSON. */
export const storedFactsOf = (facts: readonly PickFact[]): z.input<typeof StoredPickFactSchema>[] =>
  ratedFacts(facts).map((fact) => StoredPickFactSchema.parse(JSON.parse(JSON.stringify({
    model: fact.model, source: fact.source, ownKey: fact.ownKey, maker: fact.maker, works: fact.works, cost: fact.cost, ratings: fact.ratings, strengthOrder: fact.strengthOrder, endOfLifeAt: fact.endOfLifeAt,
  }))));

/** The facts as the rule reads them, from a stored copy. */
export const factsOfStored = (stored: readonly z.infer<typeof StoredPickFactSchema>[]): PickFact[] => stored.map((fact) => ({ ...fact, cost: fact.cost }));
