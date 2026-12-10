// The typed stops of the steps a person sees stop most: a planning (or reading) step that failed, and the model call under it. One place, so every end of such a step words and types its stop the same way.
// The decision is made on the model-call monitor's class and signal (modelCallStopOf), never on a sentence; an end with nothing typed to go on is the last-resort PLATFORM_ERROR, with a reference support can look up.
import { GATEWAY_STOPS, ROVARA_AI_PAUSED_MESSAGE, RUN_PRICE_ROSE_MESSAGE, RUN_PRICE_ROSE_SIGNAL, modelCallFactsOfNote, stopOf, type GatewayStopCode, type TypedStop } from "@agentx/contracts";
import { RUN_PRICE_REFUSED_MESSAGE, RUN_PRICE_REFUSED_SIGNAL, modelCallStopOf } from "@agentx/model-runtime/provider-failure";

/** A short reference a person can quote to support: the first characters of the operation that ended. */
export const stopRefOf = (operationId: string): string => operationId.replace(/[^A-Za-z0-9]/gu, "").slice(0, 8).toUpperCase();

/** The stop of a planning or reading step whose run ended with `error` (the worker's text; a failed model call carries the monitor's fixed note in it). */
export function stepEndStopOf(error: string | undefined, input: { operationId: string; step: "plan" | "read" }): TypedStop {
  const facts = modelCallFactsOfNote(error);
  if (facts !== undefined) return modelCallStopOf({ ...facts, ...(facts.attempts === undefined ? {} : { attempts: facts.attempts }) });
  return stopOf("PLATFORM_ERROR", { step: input.step }, { incidentRef: stopRefOf(input.operationId) });
}

/** The stop of a plan the model wrote that could not be read, once the automatic second run is spent. */
export const planUnreadableStop = (attempts: boolean): TypedStop => stopOf("MODEL_BAD_ANSWER", { step: "plan" }, attempts ? { attempts: 2 } : {});

/** The gateway's fixed stops by the sentence a step ends with when it is refused (the worker's error text is the sentence; Pi carries only text), each with its typed stop, so the typed stop is read from the same row as the sentence and never matched again. */
export const GATEWAY_REFUSALS: ReadonlyArray<{ words: string; stop: TypedStop }> = [
  ...(Object.keys(GATEWAY_STOPS) as GatewayStopCode[]).map((code) => ({ words: GATEWAY_STOPS[code].message, stop: modelCallStopOf({ class: "request-rejected", signal: GATEWAY_STOPS[code].signal, status: GATEWAY_STOPS[code].status }) })),
  { words: ROVARA_AI_PAUSED_MESSAGE, stop: stopOf("AI_NOT_SET_UP", { reason: "paused" }) },
  { words: RUN_PRICE_REFUSED_MESSAGE, stop: modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_REFUSED_SIGNAL, status: 409 }) },
  { words: RUN_PRICE_ROSE_MESSAGE, stop: modelCallStopOf({ class: "request-rejected", signal: RUN_PRICE_ROSE_SIGNAL, status: 409 }) },
];

/** The typed stop of a planning or reading step that ended in failure; a planned gate (a limit pause, a re-approval) is never a stop. */
export const workflowStepStop = (planned: boolean, error: string | undefined, operation: { id: string; workflowMode?: string | undefined }): TypedStop | undefined =>
  planned ? undefined : stepEndStopOf(error, { operationId: operation.id, step: operation.workflowMode === "UNDERSTAND" ? "read" : "plan" });
