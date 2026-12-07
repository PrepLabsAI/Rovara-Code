// No silent weak gate (owner decision 2026-12-06). A checking step (plan check, code review, security review) may BLOCK only when the model that ran it is rated "full" for that job: the rating the gateway sent with its offered list (rating-book.ts).
// Any other model, and any model nobody has rated, still runs and its findings are still shown, but as notes: they never send the work back and never stop the task, and the task and the pull request say so in plain words.
// ONE way past it (owner decision 2026-12-06, "an unrated model blocks only with an owner's accept"): a company OWNER's accept of that model for that job, kept on the job's pin in the company's record. The accept is read LIVE
// (accept-book.ts): a report stamped with the accept it was recorded under blocks only while the company still holds that accept for the report's model and job, so taking the accept away makes the model's findings notes again
// at once. Without a live accept, "not full" means notes only.
import { z } from "zod";
import { type ModelIdentifier } from "./models-node.js";
import { prettyModelName } from "./model-display-name.js";
import { ratingFor, rememberRatingsForTests } from "./rating-book.js";
import { liveAcceptFor, type LiveAccept, type ReviewAcceptStamp } from "./accept-book.js";
import type { OfferedJobRating, OfferedRatings, RatingSource } from "./model-ratings.js";

/** The jobs a model may be a gatekeeper in (the first three of the rating jobs). */
export type GateJob = "plan_check" | "code_review" | "security_review";

/** `unrated`: the gateway sent no rating for the model and job. `notes only`: the rating is below "full" (light or none), so it may not block in this job. */
export type GateRating = "full" | "notes only" | "unrated";

/** The gating job a review report's role stands for. */
export const GATE_JOB_OF_ROLE = { CRITIC: "code_review", SECURITY: "security_review" } as const;
const JOB_WORDS: Readonly<Record<GateJob, string>> = { plan_check: "plan check", code_review: "code review", security_review: "security review" };

/** How `model` is rated for `job`, from the rating the gateway sent. A model the gateway sent no rating for is `unrated`. Anything below "full" (light, none, an operator's removal) may not block. */
export function gateRatingFor(model: ModelIdentifier, job: GateJob): GateRating {
  const rating = ratingFor(model, job);
  return rating === undefined ? "unrated" : rating.band === "full" ? "full" : "notes only";
}

/** Where the rating comes from: the gate's word, the source the gateway named (stop-gap, gating-test, real-tasks, operator-removed) and its date. `source` and `at` are absent for an unrated model. */
export function gateRatingBasisFor(model: ModelIdentifier, job: GateJob): { rating: GateRating; source?: RatingSource; at?: string } {
  const found: OfferedJobRating | undefined = ratingFor(model, job);
  return found === undefined ? { rating: "unrated" } : { rating: gateRatingFor(model, job), source: found.source, at: found.at };
}

/**
 * The gate a review report or plan critique is under: the job and the rating used. NEVER STORED: it is worked out from the model the report or critique already records (its provider and version, or its model), so no
 * new key enters the strict task record that a build before this one, the web, the API readers and the Cloud mirror all parse (a rollback or a mixed-version fleet must never strand a task).
 */
export const ReviewGateSchema = z.object({ job: z.enum(["plan_check", "code_review", "security_review"]), rating: z.enum(["notes only", "unrated"]) }).strict();
export type ReviewGate = z.infer<typeof ReviewGateSchema>;

/** The gate `model` runs `job` under; undefined when the model is rated "full" and may block. */
export function reviewGateFor(model: ModelIdentifier, job: GateJob): ReviewGate | undefined {
  const rating = gateRatingFor(model, job);
  return rating === "full" ? undefined : { job, rating };
}

/** The plain sentence for a gate, the same words on the task page, the pull request, Slack and the checks view. `model` is the report's own text: the caller makes the line inert for its surface. */
export function reviewGateLine(gate: ReviewGate, model: ModelIdentifier): string {
  const name = prettyModelName(model.modelId).slice(0, 60);
  const word = JOB_WORDS[gate.job];
  const subject = gate.job === "plan_check" ? "Plan check" : gate.job === "code_review" ? "Code review" : "Security review";
  // Every rating is still the unmeasured stop-gap (source "stop-gap"), so a model the list holds as "notes only" is, in the customer's words, also "not yet rated": one sentence for both until ratings are measured.
  return `${subject} by ${name} (not yet rated for ${word}): ${gate.job === "plan_check" ? "points" : "findings"} shown as notes, not blocking. To make it block, choose a model rated for this job.`;
}

/**
 * The marker a gate-aware broker writes on every review report it records (`WorkflowReviewReport.reviewGate`). Only a marked report is gated: a report recorded by a build without the gate carries no marker and keeps the
 * blocking meaning it had, so deploying this build never changes the outcome or wording of a task that already finished or is waiting on a decision. The broker writes it itself; a worker's own value is dropped.
 */
export const REVIEW_GATE_MARKER = "v1" as const;

/**
 * The gate a review report is under: set when the report's model (its `provider` and `version`) is not rated "full" for the review's job, else undefined. Only a review that gave an answer (PASS or FINDINGS) is
 * gated: one that could not finish blocks as it always did, and is not shown as a weak gate. A report without `REVIEW_GATE_MARKER` (recorded by a build without the gate) is not gated: it keeps its original
 * blocking meaning. Anything that is not a readable report is not gated. Read each time, from the report as stored, never stored itself.
 */
export function reviewGateOfReport(report: { role?: unknown; provider?: unknown; version?: unknown; status?: unknown; reviewGate?: unknown; reviewAccept?: unknown }): ReviewGate | undefined {
  const { role, provider, version, status, reviewGate } = report;
  if ((role !== "CRITIC" && role !== "SECURITY") || typeof provider !== "string" || typeof version !== "string" || (status !== "PASS" && status !== "FINDINGS")) return undefined;
  if (reviewGate !== REVIEW_GATE_MARKER) return undefined;
  const model = { provider, modelId: version }, job = GATE_JOB_OF_ROLE[role];
  const gate = reviewGateFor(model, job);
  // A company owner's live accept of THIS model for THIS job lets its findings block (the stamp names the company; the book says whether the accept still stands).
  return gate !== undefined && liveAcceptOfStamp(report.reviewAccept, model, job) !== undefined ? undefined : gate;
}

/** The live accept a stamp stands on: the stamp's company still holds an accept for this model and job, under the words the company accepted. Undefined for no stamp, a stamp that is not readable, or an accept taken away. */
function liveAcceptOfStamp(stamp: unknown, model: ModelIdentifier, job: GateJob): LiveAccept | undefined {
  if (typeof stamp !== "object" || stamp === null || typeof (stamp as { org?: unknown }).org !== "string") return undefined;
  return liveAcceptFor((stamp as ReviewAcceptStamp).org, model, job);
}

/**
 * The accept a review blocks under: set when the report's model is below the bar for its job and a company owner's accept for that model and job is live. Read each time from the report's own model and its stamp, never stored
 * itself (the stamp is the broker's record that an accept was used; this is whether it still stands and who made it).
 */
export function reviewAcceptOfReport(report: { role?: unknown; provider?: unknown; version?: unknown; status?: unknown; reviewGate?: unknown; reviewAccept?: unknown }): { job: GateJob; accept: LiveAccept } | undefined {
  const { role, provider, version, status, reviewGate } = report;
  if ((role !== "CRITIC" && role !== "SECURITY") || typeof provider !== "string" || typeof version !== "string" || (status !== "PASS" && status !== "FINDINGS") || reviewGate !== REVIEW_GATE_MARKER) return undefined;
  const model = { provider, modelId: version }, job = GATE_JOB_OF_ROLE[role];
  if (reviewGateFor(model, job) === undefined) return undefined;
  const accept = liveAcceptOfStamp(report.reviewAccept, model, job);
  return accept === undefined ? undefined : { job, accept };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const shortDay = (at: string): string => `${String(Number(at.slice(8, 10)))} ${MONTHS[Math.max(0, Math.min(11, Number(at.slice(5, 7)) - 1))]!}`;

/** The plain sentence for a review that blocks under an owner's accept ("Security review by GLM 5, below Rovara's bar, accepted by Priya on 3 Dec."), the same words on every surface. `model` and `by` are text from records: the caller makes the line inert. */
export function reviewAcceptLine(job: GateJob, model: ModelIdentifier, accept: Pick<LiveAccept, "by" | "at">): string {
  const subject = job === "plan_check" ? "Plan check" : job === "code_review" ? "Code review" : "Security review";
  return `${subject} by ${prettyModelName(model.modelId).slice(0, 60)}, below Rovara's bar, accepted by ${accept.by.slice(0, 80)} on ${shortDay(accept.at)}.`;
}

/**
 * A plan check's outcome as a gate leaves it: a model rated "full" for the plan check keeps its points and verdict; any other model's blocking points become notes and its verdict cannot ask for a revision.
 * The critique records only the model; the gate is read from it (`reviewGateFor(model, "plan_check")`).
 */
export function gatedPlanCheck<P extends { severity: "blocking" | "note" }>(model: ModelIdentifier, outcome: { points: P[]; verdict: "ok" | "revise" }, accepted?: boolean): { points: P[]; verdict: "ok" | "revise" } {
  if (reviewGateFor(model, "plan_check") === undefined || accepted === true) return { points: outcome.points, verdict: outcome.verdict };
  return { points: outcome.points.map((point) => (point.severity === "blocking" ? { ...point, severity: "note" as const } : point)), verdict: "ok" };
}

/**
 * TESTS ONLY (it throws outside a test run): rates a test stand-in model "full" in every gating job, so a scripted reviewer can block in a test of the whole flow. The gateway's ratings are for real models and hold no stand-in.
 * The book is keyed by canonical name, as the gateway's ratings are.
 */
export function registerStandInGateRatings(models: readonly ModelIdentifier[]): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("registerStandInGateRatings is for tests only");
  const full: OfferedJobRating = { band: "full", source: "gating-test", at: "2026-12-06" };
  const ratings: OfferedRatings = { plan_check: full, code_review: full, security_review: full };
  rememberRatingsForTests(models, ratings);
}
