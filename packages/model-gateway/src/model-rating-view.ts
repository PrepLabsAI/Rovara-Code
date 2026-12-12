// The ratings as the offered list tells them: the seed's stop-gap rows as the floor, the stored ratings over them, and the strength order across all of them.
//
// A job's rating is the stored one when there is one (the gating test, real tasks, or an operator's removal), else the stop-gap row, else none (the model is unrated for that job).
// The strength order is a position, 1 the strongest, models the facts cannot tell apart sharing one. Compared in turn:
//   1. the bands: more "full" jobs, then more "light" ones (a model with no rating at all is last);
//   2. the measured score, where there is one: more caught of the planted, then fewer wrong blocks of the correct (a measured model with no equal is above a model nobody scored: "any model rated full counts as stronger than one never tested");
//   3. the typed tier of the stop-gap row (a stand-in until every model has a score).
import { POLICY_RATINGS as STOP_GAP_ROWS, POLICY_RATINGS_AS_OF as STOP_GAP_AS_OF } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
import { RATING_JOBS, type JobRating, type RatingBand, type RatingItem, type RatingJob, type RatingScore, type RatingSource } from "./model-rating-store.js";

const BEDROCK_REGION_PREFIX = /^(?:us-gov|us|eu|apac|global|au|jp|in|ca)\./u;
/** The makers whose Bedrock ids Rovara reads (the contracts' BEDROCK_VENDOR_PREFIXES; this package imports no contracts, so a contract test holds the two equal). */
export const RATING_VENDOR_PREFIXES: readonly string[] = ["ai21", "amazon", "anthropic", "cohere", "deepseek", "google", "luma", "meta", "minimax", "mistral", "moonshot", "moonshotai", "nvidia", "openai", "qwen", "stability", "twelvelabs", "writer", "xai", "zai"];
const VENDOR_NOT_IN_MODEL_NAME: readonly string[] = ["deepseek"];
const isOpenAiName = (name: string): boolean => /^(?:gpt-[0-9]|o[1-9])[a-z0-9.-]*$/u.test(name);

/**
 * The name a rating is keyed by: the contracts' `canonicalModelName` of the model the offered name stands for (one name across routes: no region, maker prefix, date or `-v1:0`; dots become dashes).
 * The route is told from the name as agentModelIdentity does: a slash is OpenRouter, `claude-` is Anthropic, an OpenAI name is OpenAI, anything else a Bedrock id. A contract test holds this equal to the contracts' function.
 */
export function ratingNameOf(offeredName: string): string {
  let id = offeredName;
  if (id.includes("/")) {
    if (/^amazon\//iu.test(id)) id = id.replace(/-v\d+$/iu, "");
    id = id.replace(/^[^/]+\//u, "").replace(/:[a-z][a-z0-9_-]*$/iu, "");
  } else if (!id.startsWith("claude-") && !isOpenAiName(id)) {
    id = id.toLowerCase().replace(BEDROCK_REGION_PREFIX, "");
    const dot = id.indexOf(".");
    const maker = dot < 1 ? "" : id.slice(0, dot);
    if (RATING_VENDOR_PREFIXES.includes(maker)) id = `${VENDOR_NOT_IN_MODEL_NAME.includes(maker) ? `${maker}-` : ""}${id.slice(dot + 1)}`;
    id = id.replace(/(?<=[a-z])-1:0$/u, "").replace(/:\d+$/u, "").replace(/-v\d+$/u, "");
  }
  return id.replace(/-v\d+:\d+$/u, "").replace(/-\d{8}$/u, "").toLowerCase().replaceAll(".", "-");
}

/** A rating as the offered list carries it: the job's band, where it came from, when, and the score of a measured one. */
export interface RatedJob { band: RatingBand; source: RatingSource; at: string; score?: RatingScore }
export interface ModelRatings { model: string; jobs: Partial<Record<RatingJob, RatedJob>>; order: number | undefined }

/** The seed's rows as ratings (each job's source stop-gap, dated). */
function seeded(): Map<string, ModelRatings> {
  const out = new Map<string, ModelRatings>();
  for (const [model, row] of Object.entries(STOP_GAP_ROWS)) {
    const jobs: Partial<Record<RatingJob, RatedJob>> = {};
    for (const job of RATING_JOBS) { const band = row.jobs[job]; if (band !== undefined) jobs[job] = { band, source: "stop-gap", at: STOP_GAP_AS_OF }; }
    out.set(model, { model, jobs, order: row.order });
  }
  return out;
}
const ratedOf = (stored: JobRating): RatedJob => ({ band: stored.band, source: stored.source, at: stored.at, ...(stored.score === undefined ? {} : { score: stored.score }) });

/** Every model's ratings: the seed's rows, each job replaced by its stored rating where there is one. */
export function mergedRatings(stored: readonly RatingItem[]): ReadonlyMap<string, ModelRatings> {
  const all = seeded();
  for (const item of stored) {
    const base = all.get(item.model) ?? { model: item.model, jobs: {}, order: undefined };
    const jobs: Partial<Record<RatingJob, RatedJob>> = { ...base.jobs };
    for (const job of RATING_JOBS) { const rating = item.jobs[job]; if (rating !== undefined) jobs[job] = ratedOf(rating); }
    all.set(item.model, { ...base, jobs });
  }
  return all;
}

const WEIGHT: Record<RatingBand, number> = { full: 2, light: 1, none: 0 };
interface Strength { full: number; light: number; scored: boolean; caught: number; wrong: number; order: number }
function strengthOf(m: ModelRatings): Strength {
  const rated = Object.values(m.jobs);
  const scores = rated.flatMap((job) => (job.score === undefined || job.score.of === 0 ? [] : [job.score]));
  const mean = (pick: (score: RatingScore) => number): number => (scores.length === 0 ? 0 : scores.reduce((sum, score) => sum + pick(score), 0) / scores.length);
  return {
    full: rated.filter((job) => job.band === "full").length, light: rated.filter((job) => WEIGHT[job.band] === 1).length,
    scored: scores.length > 0, caught: mean((score) => score.caught / score.of), wrong: mean((score) => (score.ofCorrect === 0 ? 0 : score.wrongBlocks / score.ofCorrect)),
    order: m.order ?? Number.MAX_SAFE_INTEGER,
  };
}
/** Negative when `a` is stronger than `b`. */
function compare(a: Strength, b: Strength): number {
  return b.full - a.full || b.light - a.light || Number(b.scored) - Number(a.scored) || b.caught - a.caught || a.wrong - b.wrong || a.order - b.order;
}

/** The strength position of every model that has a rating: 1 the strongest, equal strength sharing a position (the next position is the next number, not skipped). */
export function strengthPositions(all: ReadonlyMap<string, ModelRatings>): ReadonlyMap<string, number> {
  const ranked = [...all.values()].map((m) => ({ model: m.model, key: strengthOf(m) })).sort((a, b) => compare(a.key, b.key) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  const out = new Map<string, number>();
  let position = 0; let previous: Strength | undefined;
  for (const row of ranked) {
    if (previous === undefined || compare(previous, row.key) !== 0) position++;
    out.set(row.model, position);
    previous = row.key;
  }
  return out;
}
