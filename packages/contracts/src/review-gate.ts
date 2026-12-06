// No silent weak gate (owner decision 2026-12-06). A checking step (plan check, code review, security review) may BLOCK only when the model that ran it is rated "full" for that job (review-gate-ratings.ts).
// Any other model, and any model nobody has rated, still runs and its findings are still shown, but as notes: they never send the work back and never stop the task, and the task and the pull request say so in plain words.
// There is no way yet for an owner to accept a weaker gatekeeper, so until there is, "not full" always means notes only.
import { z } from "zod";
import { canonicalModelName, type ModelIdentifier } from "./models-node.js";
import { prettyModelName } from "./model-display-name.js";
import { GATE_RATING_ROWS, GATE_RATINGS_AS_OF, GATE_RATINGS_STATUS, type GateJob } from "./review-gate-ratings.js";

export { GATE_RATINGS_AS_OF, GATE_RATINGS_STATUS, type GateJob };

/** `unrated`: the model is not in the ratings list. `notes only`: the list says it may not block in this job. */
export type GateRating = "full" | "notes only" | "unrated";

const JOB_INDEX: Readonly<Record<GateJob, 0 | 1 | 2>> = { plan_check: 0, code_review: 1, security_review: 2 };
/** The gating job a review report's role stands for. */
export const GATE_JOB_OF_ROLE = { CRITIC: "code_review", SECURITY: "security_review" } as const;
const JOB_WORDS: Readonly<Record<GateJob, string>> = { plan_check: "plan check", code_review: "code review", security_review: "security review" };

/** How `model` is rated for `job`. A model that is not in the list is `unrated`. */
export function gateRatingFor(model: ModelIdentifier, job: GateJob): GateRating {
  const row = Object.hasOwn(GATE_RATING_ROWS, canonicalModelName(model)) ? GATE_RATING_ROWS[canonicalModelName(model)] : undefined;
  return row === undefined ? "unrated" : row[JOB_INDEX[job]];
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
  // Every rating in the list is still unmeasured (GATE_RATINGS_STATUS), so a model the list holds as "notes only" is, in the customer's words, also "not yet rated": one sentence for both until ratings are measured.
  return `${subject} by ${name} (not yet rated for ${word}): ${gate.job === "plan_check" ? "points" : "findings"} shown as notes, not blocking. To make it block, choose a model rated for this job.`;
}

/**
 * The gate applies only to reviews recorded at or after this instant (the report's own `recordedAt`). A review recorded before it was made by a build that had no gate: it keeps the blocking meaning it had
 * when it was recorded, so a task that already finished, or is waiting on a decision, never changes outcome or wording when this build is deployed. Set no earlier than this build reaches production; a
 * later value only delays the gate (a weak review keeps blocking, as before), an earlier one could flip a review an older build recorded.
 */
export const GATE_APPLIES_FROM = "2026-12-08T00:00:00.000Z";
const GATE_APPLIES_FROM_MS = Date.parse(GATE_APPLIES_FROM);

/** Whether a review recorded at `recordedAt` falls under the gate: only one recorded at or after `GATE_APPLIES_FROM`. A missing or unreadable time is an older report and is not gated. */
export function gateAppliesToReviewAt(recordedAt: unknown): boolean {
  const at = typeof recordedAt === "string" ? Date.parse(recordedAt) : Number.NaN;
  return Number.isFinite(at) && at >= GATE_APPLIES_FROM_MS;
}

/**
 * The gate a review report is under: set when the report's model (its `provider` and `version`) is not rated "full" for the review's job, else undefined. Only a review that gave an answer (PASS or FINDINGS) is
 * gated: one that could not finish blocks as it always did, and is not shown as a weak gate. A review recorded before `GATE_APPLIES_FROM` is not gated (it keeps its original blocking meaning). Anything that is not a
 * readable report is not gated. Read each time, from the report as stored, never stored itself.
 */
export function reviewGateOfReport(report: { role?: unknown; provider?: unknown; version?: unknown; status?: unknown; recordedAt?: unknown }): ReviewGate | undefined {
  const { role, provider, version, status, recordedAt } = report;
  if ((role !== "CRITIC" && role !== "SECURITY") || typeof provider !== "string" || typeof version !== "string" || (status !== "PASS" && status !== "FINDINGS")) return undefined;
  if (!gateAppliesToReviewAt(recordedAt)) return undefined;
  return reviewGateFor({ provider, modelId: version }, GATE_JOB_OF_ROLE[role]);
}

/**
 * A plan check's outcome as a gate leaves it: a model rated "full" for the plan check keeps its points and verdict; any other model's blocking points become notes and its verdict cannot ask for a revision.
 * The critique records only the model; the gate is read from it (`reviewGateFor(model, "plan_check")`).
 */
export function gatedPlanCheck<P extends { severity: "blocking" | "note" }>(model: ModelIdentifier, outcome: { points: P[]; verdict: "ok" | "revise" }): { points: P[]; verdict: "ok" | "revise" } {
  if (reviewGateFor(model, "plan_check") === undefined) return { points: outcome.points, verdict: outcome.verdict };
  return { points: outcome.points.map((point) => (point.severity === "blocking" ? { ...point, severity: "note" as const } : point)), verdict: "ok" };
}

/**
 * TESTS ONLY (it throws outside a test run): rates a test stand-in model "full" in every gating job, so a scripted reviewer can block in a test of the whole flow. The ratings list is for real models and holds no stand-in.
 * Rows are keyed by canonical name, as the list's are.
 */
export function registerStandInGateRatings(models: readonly ModelIdentifier[]): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("registerStandInGateRatings is for tests only");
  for (const model of models) GATE_RATING_ROWS[canonicalModelName(model)] = ["full", "full", "full"];
}
