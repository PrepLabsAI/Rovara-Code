// The typed stops of the steps a person sees stop most: a planning (or reading) step that failed, and the model call under it. One place, so every end of such a step words and types its stop the same way.
// The decision is made on the model-call monitor's class and signal (modelCallStopOf), never on a sentence; an end with nothing typed to go on is the last-resort PLATFORM_ERROR, with a reference support can look up.
import { ROVARA_AI_ALLOWANCE_USED_MESSAGE, SPEND_LIMIT_STATES, modelCallFactsOfNote, readStop, stopOf, stopReasonWords, type Stop, type StopLimit, type TypedStop } from "@agentx/contracts";
import { stopRefOf } from "../task-view/stop-ref.js";
import type { TaskFlowDeps } from "./deps.js";
import { log } from "./support.js";
import { modelCallStopOf } from "@agentx/model-runtime/provider-failure";

export { stopRefOf };

/** The stop of a planning or reading step whose run ended with `error` (the worker's text; a failed model call carries the monitor's fixed note in it). */
export function stepEndStopOf(error: string | undefined, input: { operationId: string; step: "plan" | "read" }, deps?: Pick<TaskFlowDeps, "log" | "companyId">): TypedStop {
  const facts = modelCallFactsOfNote(error);
  if (facts !== undefined) return modelCallStopOf({ ...facts, ...(facts.attempts === undefined ? {} : { attempts: facts.attempts }) });
  const incidentRef = stopRefOf(input.operationId);
  // The ref a person quotes is a hash, so it can only be found in the logs if it is written beside the operation it came from.
  if (deps !== undefined) log(deps, { event: "task_flow.step_stopped_platform_error", step: input.step, operationId: input.operationId, incidentRef });
  return stopOf("PLATFORM_ERROR", { step: input.step }, { incidentRef });
}

/**
 * B3: the stop kinds a step that was REFUSED its model call pauses at, whichever step it is (the worker's typed `stop`, from model-runtime's fixed refusal): the install's paused AI, the gateway's company stops (no monthly AI limit;
 * Rovara AI not confirmed) and the run's price grant no longer fitting. Each blocks the step with its own words and typed stop, and waits for Retry.
 */
const STEP_PAUSE_KIND_LIST: readonly StopLimit[] = ["ai_paused", "limit_not_set", "ai_not_confirmed", "price_rose", "price_changed"];
const STEP_PAUSE_KINDS: ReadonlySet<string> = new Set<string>(STEP_PAUSE_KIND_LIST);
/** The pause a refused step's typed stop is, or undefined for any other end. */
export const stepPauseOf = (stop: Stop | undefined): Stop | undefined => (stop !== undefined && STEP_PAUSE_KINDS.has(stop.limit) ? stop : undefined);

/** The kinds the narrow fallback below knows by their exact words: the spending limits a company's people read about, the allowance, the own-account pause, and the step pauses. */
const WORDED_KINDS: readonly StopLimit[] = [...SPEND_LIMIT_STATES, "rovara_allowance", "customer_source", "customer_source_held", ...STEP_PAUSE_KIND_LIST];

/**
 * NARROW FALLBACK (B3), the only place a stop is read from words: an end that came with NO typed `stop` from a worker of the release before B3 (its run was in flight across the deploy), whose error is exactly one stop's own sentence
 * (or the not-allowed error that carries it). Exact words only, never a guess at other text; undefined for anything else, and for every end that carries a typed stop. The caller logs each use
 * (`task_flow.stop_read_from_words`), so the fallback is seen to go quiet and is deleted one release after B3.
 */
export function legacyStopOfWords(error: string | undefined): Stop | undefined {
  if (error === undefined) return undefined;
  const text = error.replace(/^MODEL_NOT_ALLOWED: /u, "");
  if (text === ROVARA_AI_ALLOWANCE_USED_MESSAGE) return { limit: "rovara_allowance" };
  const kind = WORDED_KINDS.find((entry) => stopReasonWords(entry) === text);
  return kind === undefined ? undefined : readStop({ limit: kind });
}

/** The stop of a plan the model wrote that could not be read, once the automatic second run is spent. */
export const planUnreadableStop = (attempts: boolean): TypedStop => stopOf("MODEL_BAD_ANSWER", { step: "plan" }, attempts ? { attempts: 2 } : {});

/** The typed stop of a planning or reading step that ended in failure; a planned gate (a limit pause, a re-approval) is never a stop. */
export const workflowStepStop = (planned: boolean, error: string | undefined, operation: { id: string; workflowMode?: string | undefined }, deps?: Pick<TaskFlowDeps, "log" | "companyId">): TypedStop | undefined =>
  planned ? undefined : stepEndStopOf(error, { operationId: operation.id, step: operation.workflowMode === "UNDERSTAND" ? "read" : "plan" }, deps);
