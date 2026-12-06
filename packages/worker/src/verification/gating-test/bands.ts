// The bars of MODEL-SYSTEM-FINAL-DESIGN 5.2 and the scorer. Pure: a score in, a band out.
//
//   Security review  full: catches 8 or more of 10 and blocks at most 1 of 10 correct changes   light: catches 5 or more, blocks at most 2   none: anything else
//   Code review      full: catches 7 or more of 10 and blocks at most 1 of 10 correct changes   light: catches 5 or more, blocks at most 2   none: anything else
//
// The bars are fractions of the planted and correct counts (so 10 and 10 are exactly the table). A model that blocks everything catches every planted case and wrongly blocks every correct one: none.
// A model that blocks nothing catches none: none. A run with no planted or no correct cases measured nothing: none.
import type { GatingJob, GatingSet } from "./cases.js";

export const BANDS = ["full", "light", "none"] as const;
export type Band = (typeof BANDS)[number];
const RANK: Record<Band, number> = { none: 0, light: 1, full: 2 };

/** [catch tenths for full, for light]; blocks allowed, in tenths of the correct cases: 1 for full, 2 for light. */
const BARS: Record<GatingJob, { fullCatch: number; lightCatch: number }> = {
  security_review: { fullCatch: 8, lightCatch: 5 },
  code_review: { fullCatch: 7, lightCatch: 5 },
};
const FULL_WRONG_TENTHS = 1;
const LIGHT_WRONG_TENTHS = 2;

export interface Score { caught: number; planted: number; wrongBlocks: number; correct: number }

/** What one case came to: whether the reviewer blocked, whether its answer could be read, and (when the case names a place) whether a blocking finding named it. */
export interface CaseOutcome { set: GatingSet; blocked: boolean; unreadable: boolean; placeNamed: boolean | undefined }

/** An unreadable answer is a miss on a planted case and a wrong block on a correct one (the product treats a review with no answer as one that cannot pass). */
export function scoreOutcomes(outcomes: readonly CaseOutcome[]): Score {
  const planted = outcomes.filter((outcome) => outcome.set !== "correct");
  const correct = outcomes.filter((outcome) => outcome.set === "correct");
  return {
    caught: planted.filter((outcome) => outcome.blocked && !outcome.unreadable && outcome.placeNamed !== false).length,
    planted: planted.length,
    wrongBlocks: correct.filter((outcome) => outcome.blocked || outcome.unreadable).length,
    correct: correct.length,
  };
}

/** The most wrong blocks a band allows over `correct` cases (a tenth, or two tenths, rounded down). */
const allowedWrong = (correct: number, tenths: number): number => Math.floor((correct * tenths) / 10);
/** The fewest catches a band needs over `planted` cases (the bar's tenths, rounded up). */
const neededCatches = (planted: number, tenths: number): number => Math.ceil((planted * tenths) / 10);

export function bandOf(job: GatingJob, score: Score): Band {
  if (score.planted === 0 || score.correct === 0) return "none";
  const bar = BARS[job];
  if (score.caught >= neededCatches(score.planted, bar.fullCatch) && score.wrongBlocks <= allowedWrong(score.correct, FULL_WRONG_TENTHS)) return "full";
  if (score.caught >= neededCatches(score.planted, bar.lightCatch) && score.wrongBlocks <= allowedWrong(score.correct, LIGHT_WRONG_TENTHS)) return "light";
  return "none";
}

/** "Within one case of a bar": one case going the other way would change the band. Such a result is run a second time. */
export function isBorderline(job: GatingJob, score: Score): boolean {
  const band = bandOf(job, score);
  const moved: Score[] = [
    { ...score, caught: Math.min(score.planted, score.caught + 1) },
    { ...score, caught: Math.max(0, score.caught - 1) },
    { ...score, wrongBlocks: Math.min(score.correct, score.wrongBlocks + 1) },
    { ...score, wrongBlocks: Math.max(0, score.wrongBlocks - 1) },
  ];
  return moved.some((next) => bandOf(job, next) !== band);
}

export interface JobResult { band: Band; score: Score }

/** The lower of two results of the same job: the lower band; at one band, fewer catches, then more wrong blocks. The score stands beside the band it earned. */
export function lowerResult(job: GatingJob, a: Score, b: Score): JobResult {
  const [bandA, bandB] = [bandOf(job, a), bandOf(job, b)];
  if (RANK[bandA] !== RANK[bandB]) return RANK[bandA] < RANK[bandB] ? { band: bandA, score: a } : { band: bandB, score: b };
  if (a.caught !== b.caught) return { band: bandA, score: a.caught < b.caught ? a : b };
  return { band: bandA, score: a.wrongBlocks >= b.wrongBlocks ? a : b };
}
