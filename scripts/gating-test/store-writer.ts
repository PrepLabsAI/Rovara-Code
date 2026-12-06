// The gating test's writer into the gateway's ratings store (packages/model-gateway/src/model-rating-store.ts): the same records the JSON-file writer takes, written as source "gating-test" ratings, one per model and job,
// through the one writer that may raise a rating (RatingRaiser). Needs the prices table and the operator's or the scheduled task's AWS credentials; nothing here calls a model.
import type { GatingRating, RatingsWriter } from "../../packages/worker/src/verification/gating-test/index.js";
import { ratingNameOf } from "../../packages/model-gateway/src/model-rating-view.js";
import { validRatingName, type RatingEvidence, type RatingItem, type RatingRaiser } from "../../packages/model-gateway/src/model-rating-store.js";

type Store = Pick<RatingRaiser, "writeMeasured" | "get">;

/** What a gating rating keeps beside its band, as the store's evidence (ids, digests and flags; no case text). */
function evidenceOf(rating: GatingRating): RatingEvidence {
  return {
    runId: rating.runId, model: rating.model, version: rating.version, requestDigest: rating.requestDigest, casesDigest: rating.casesDigest, fingerprint: rating.fingerprint, rerun: rating.rerun,
    ...(rating.derivedFrom === undefined ? {} : { derivedFrom: rating.derivedFrom }),
  };
}

/** The gating rating a stored one stands for (what `latest` answers, so a model whose version, request and cases are unchanged is skipped). */
function ratingOf(item: RatingItem, job: GatingRating["job"]): GatingRating | undefined {
  const stored = item.jobs[job];
  const e = stored?.evidence;
  if (stored === undefined || stored.source !== "gating-test" || stored.score === undefined || e === undefined) return undefined;
  const text = (key: string): string | undefined => (typeof e[key] === "string" ? e[key] : undefined);
  const [model, version, runId, requestDigest, casesDigest, fingerprint] = [text("model"), text("version"), text("runId"), text("requestDigest"), text("casesDigest"), text("fingerprint")];
  if (model === undefined || version === undefined || runId === undefined || requestDigest === undefined || casesDigest === undefined || fingerprint === undefined) return undefined;
  return {
    model, canonical: item.model, version, job, ...(e["derivedFrom"] === "code_review" ? { derivedFrom: "code_review" as const } : {}), band: stored.band, gateRating: stored.band === "full" ? "full" : "notes only",
    score: { caught: stored.score.caught, planted: stored.score.of, wrongBlocks: stored.score.wrongBlocks, correct: stored.score.ofCorrect }, complete: true, rerun: e["rerun"] === true, runId, measuredAt: stored.at, requestDigest, casesDigest, fingerprint,
  };
}

export class StoreRatingsWriter implements RatingsWriter {
  constructor(private readonly store: Store) {}

  async latest(model: string): Promise<readonly GatingRating[]> {
    const item = await this.store.get(ratingNameOf(model));
    if (item === undefined) return [];
    return (["plan_check", "code_review", "security_review"] as const).flatMap((job) => { const found = ratingOf(item, job); return found === undefined ? [] : [found]; });
  }

  /** Writes each complete rating (a trial of fewer cases than the bars are set for is not a rating and is not written). A write the store could not make is an error, never a silent skip. */
  async write(ratings: readonly GatingRating[]): Promise<void> {
    for (const rating of ratings) {
      if (!rating.complete) continue;
      if (!validRatingName(rating.canonical)) throw new Error("the rating's model has no usable rating name");
      const written = await this.store.writeMeasured({
        model: rating.canonical, job: rating.job, band: rating.band, source: "gating-test",
        score: { caught: rating.score.caught, of: rating.score.planted, wrongBlocks: rating.score.wrongBlocks, ofCorrect: rating.score.correct }, evidence: evidenceOf(rating), at: rating.measuredAt,
      });
      if (!written) throw new Error("the ratings store kept changing; run the gating test again");
    }
  }
}
