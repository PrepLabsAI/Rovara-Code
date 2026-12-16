// A spent AI budget, as the model proxy reports it (docs/learnings/model-proxy-spike.md, question 3) and as the task
// ends because of it. Pi's own error drops the proxy's body, so the body is read once, classified and discarded here.
import { GATEWAY_STOPS, ROVARA_AI_PAUSED_MESSAGE, STOP_OVER_MAX_MICROS, RUN_PRICE_ROSE_MESSAGE, budgetExhaustedWords, isMoneyMicros, readStop, stopLimitOfScope, stopWords, type Stop, type StopLimit } from "@agentx/contracts";
import { RUN_PRICE_REFUSED_MESSAGE } from "./provider-failure.js";

/**
 * Whose budget ran out: the organisation's month (`org`), its day (`company_day`, the install's day limit), the member's (`member`), the task's own key (`task`), the project's (`project`), nightly upkeep's (`upkeep`) or a reviewer grant's ceiling (`reviewer`), as the gateway names
 * it in `error.limit` (W-STOP), or by its refusal's words for a gateway that sends none; an eval stage's own held budget (`stage`); the control plane's refusal to mint a key also names the agent's, a chain's (Plan 4) and a
 * member's testing allowance (the budget levels of Plan 3). `other` is a limit this release does not know: the generic stop.
 */
export type ModelBudgetScope = "org" | "company_day" | "member" | "task" | "project_task" | "project" | "upkeep" | "rovara_allowance" | "customer_source" | "customer_source_held" | "reviewer" | "stage" | "agent" | "chain" | "test" | "other";
const MODEL_BUDGET_SCOPES: readonly ModelBudgetScope[] = ["org", "company_day", "member", "task", "project_task", "project", "upkeep", "rovara_allowance", "customer_source", "customer_source_held", "reviewer", "stage", "agent", "chain", "test", "other"];

/** The model's budget ran out; a task that hits it ends with the words of the limit it reached (the generic words when the scope is not one a customer sets), and the owner can raise the budget and continue. */
export class ModelBudgetExhaustedError extends Error {
  /** The typed stop this error stands for (W-STOP): the worker sends it to the broker beside the error's words, so nothing downstream reads the words to learn the limit. */
  readonly stop: Stop;
  /**
   * `overMicros`: the call that was refused was checked AFTER it ran (the customer's own key), and the limit was passed by this much. The words then say so ("went $X over"); the stop carries the figure to the broker.
   * Absent: the limit's own words, exactly as before.
   */
  constructor(readonly scope: ModelBudgetScope, overMicros?: number, figures?: TaskFiguresRead) {
    const stop: Stop = readStop({ limit: stopLimitOfScope(scope), overMicros, ...figures }) ?? { limit: stopLimitOfScope(scope) };
    super(stop.overMicros === undefined && stop.spentMicros === undefined ? budgetExhaustedWords(scope) : stopWords(stop));
    this.name = "ModelBudgetExhaustedError";
    this.stop = stop;
  }
}

/** The gateway's names for a limit (`error.limit`) as this side names them; the company's month is the organisation's, the person's the member's. */
const GATEWAY_LIMIT_SCOPES: ReadonlyMap<string, ModelBudgetScope> = new Map<string, ModelBudgetScope>([
  ["task", "task"], ["person", "member"], ["project", "project"], ["company", "org"], ["upkeep", "upkeep"], ["reviewer", "reviewer"], ["stage", "stage"],
  // AI-ALLOWANCE 1214: the company's one-time Rovara AI allowance row.
  ["allowance", "rovara_allowance"],
  // GATEWAY-LIMIT-1215: the gateway paused the project's use of the company's OWN AI account (a call billed more than its hold): its own stop, never the organisation's month.
  ["customer_source", "customer_source"],
  // A stop only the operator clears (OpenRouter, an unexpected write): its own scope, so its words never promise 24 hours.
  ["customer_source_held", "customer_source_held"],
]);

/**
 * The scope of a proxy 422 `budget_exceeded` body, or undefined for any other answer. The gateway names the limit in `error.limit` (W-STOP): that is read first, and a limit this release does not know reads as `other` (the
 * generic stop, never a guess at a limit a customer sets). A gateway that sends none is told by its words, as before (kept for one release): `Budget has been exceeded! Team=...`, `ExceededBudget: User=...`,
 * `...Project=...` and `...Key=...`. Nothing of the body is kept.
 */
export function budgetScopeOfProxyBody(status: number, body: string): ModelBudgetScope | undefined {
  if (status !== 422) return undefined;
  let error: unknown;
  try { error = (JSON.parse(body) as { error?: unknown }).error; } catch { return undefined; }
  if (error === null || typeof error !== "object") return undefined;
  const { type, message, limit } = error as { type?: unknown; message?: unknown; limit?: unknown };
  if (type !== "budget_exceeded" || typeof message !== "string") return undefined;
  if (typeof limit === "string") return GATEWAY_LIMIT_SCOPES.get(limit) ?? "other";
  // The words, for a gateway that does not send `error.limit` yet (to be deleted one release after the gateway field is live on every install).
  if (/^Budget has been exceeded! Team=/u.test(message)) return "org";
  if (/^ExceededBudget: User=/u.test(message)) return "member";
  if (/^Budget has been exceeded! Project=/u.test(message)) return "project";
  if (/^Budget has been exceeded! Key=/u.test(message)) return "task";
  return undefined;
}

/**
 * By how much the gateway says the limit was passed (`error.overMicros`, with `error.afterSpend: true`), or undefined: not after spend, no figure, or one that is not a believable whole number of micro-dollars.
 * Read from the same 422 body as the scope; nothing of the body is kept.
 */
export function budgetOverOfProxyBody(status: number, body: string): number | undefined {
  if (status !== 422) return undefined;
  let error: unknown;
  try { error = (JSON.parse(body) as { error?: unknown }).error; } catch { return undefined; }
  if (error === null || typeof error !== "object") return undefined;
  const { afterSpend, overMicros } = error as { afterSpend?: unknown; overMicros?: unknown };
  return afterSpend === true && typeof overMicros === "number" && Number.isSafeInteger(overMicros) && overMicros >= 0 && overMicros <= STOP_OVER_MAX_MICROS ? overMicros : undefined;
}

/**
 * PRICING-REVIEW-1202 PR2: what the task had spent and its limit (micro-dollars) when the gateway refused a call at the TASK's own row (`error.spentMicros`, `error.limitMicros`, additive beside `error.limit`), or undefined:
 * not the task's row, no figures, or figures that are not believable whole micro-dollar counts. Read from the same 422 body as the scope; nothing of the body is kept.
 */
/** `nextMicros` (TODAY-SPEED 1214): the pre-call check made the stop, and this is what the next call was estimated to cost; absent for a stop real spend reached. */
export type TaskFiguresRead = { spentMicros: number; limitMicros: number; nextMicros?: number };
export function budgetFiguresOfProxyBody(status: number, body: string): TaskFiguresRead | undefined {
  if (status !== 422) return undefined;
  let error: unknown;
  try { error = (JSON.parse(body) as { error?: unknown }).error; } catch { return undefined; }
  if (error === null || typeof error !== "object") return undefined;
  const { limit, spentMicros, limitMicros } = error as { limit?: unknown; spentMicros?: unknown; limitMicros?: unknown };
  return limit === "task" && isMoneyMicros(spentMicros) && isMoneyMicros(limitMicros) ? { spentMicros, limitMicros } : undefined;
}

// The one place a budget stop is written into a stream's error text and read back out of it (Pi carries only text, so the scope travels in it). Versioned: a reader takes `v1` and the unversioned form an earlier worker wrote.
const MARKER = new RegExp(`^AI budget exhausted(?: v1)? \\((${MODEL_BUDGET_SCOPES.join("|")})\\)(?: over ([0-9]{1,13}))?(?: spent ([0-9]{1,13}) of ([0-9]{1,13}))?(?: next ([0-9]{1,13}))?$`, "u");

/** What a stream's error message says when the budget ran out. */
export const budgetExhaustedMarker = (scope: ModelBudgetScope, overMicros?: number, figures?: TaskFiguresRead): string => `AI budget exhausted v1 (${scope})${overMicros === undefined ? "" : ` over ${String(overMicros)}`}${figures === undefined ? "" : ` spent ${String(figures.spentMicros)} of ${String(figures.limitMicros)}${figures.nextMicros === undefined ? "" : ` next ${String(figures.nextMicros)}`}`}`;

/** The error a stream message stands for, when it is a budget one (see {@link budgetExhaustedMarker}). */
export function budgetExhaustedFromMarker(message: string | undefined): ModelBudgetExhaustedError | undefined {
  const found = message === undefined ? undefined : MARKER.exec(message);
  return found?.[1] === undefined ? undefined : new ModelBudgetExhaustedError(found[1] as ModelBudgetScope, found[2] === undefined ? undefined : Number(found[2]), found[3] === undefined || found[4] === undefined ? undefined : { spentMicros: Number(found[3]), limitMicros: Number(found[4]), ...(found[5] === undefined ? {} : { nextMicros: Number(found[5]) }) });
}

// ---- a model no source serves (Plan 3 Task 26)

/**
 * The control plane refused to issue a key because no AI source serves the step's model; its words say what to do. The task ends on it, with those words. B3: a refusal that is one of the fixed stops (the install's paused AI, the
 * gateway's company stops, the run's price grant) carries its typed stop reason (`stop`), which the worker sends to the broker beside the words, so the broker never reads the words to learn the stop.
 */
export class ModelNotAllowedError extends Error {
  constructor(readonly text: string, readonly stop?: Stop) {
    super(text);
    this.name = "ModelNotAllowedError";
  }
}

/** B3: the fixed sentences model-runtime itself writes for a refused call (`index.ts` `errorText`, from the typed answer it read), each with the stop kind it was written from. The in-process codec of a Pi message (Pi carries only text), never a reading of anyone else's words. */
const FIXED_REFUSALS: ReadonlyArray<{ text: string; kind: StopLimit }> = [
  { text: ROVARA_AI_PAUSED_MESSAGE, kind: "ai_paused" }, { text: RUN_PRICE_REFUSED_MESSAGE, kind: "price_changed" }, { text: RUN_PRICE_ROSE_MESSAGE, kind: "price_rose" },
  { text: GATEWAY_STOPS.company_limit_not_set.message, kind: "limit_not_set" }, { text: GATEWAY_STOPS.rovara_ai_not_confirmed.message, kind: "ai_not_confirmed" },
];

const NOT_ALLOWED_MARKER = /^Model not allowed: ([^\p{Cc}]{1,300})$/u;

/** What a stream's error message says when the control plane refused the model: Pi carries only text, so the words travel in it. */
export const modelNotAllowedMarker = (text: string): string => `Model not allowed: ${text}`;

/** The error a stream message stands for, when it is a refusal of the model (see {@link modelNotAllowedMarker}). */
export function modelNotAllowedFromMarker(message: string | undefined): ModelNotAllowedError | undefined {
  const fixed = FIXED_REFUSALS.find((entry) => entry.text === message);
  if (fixed !== undefined) return new ModelNotAllowedError(fixed.text, { limit: fixed.kind });
  const text = message === undefined ? undefined : NOT_ALLOWED_MARKER.exec(message)?.[1];
  return text === undefined ? undefined : new ModelNotAllowedError(text);
}
