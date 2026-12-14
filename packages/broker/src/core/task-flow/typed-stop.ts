// W-STOP (b): the typed stop of an operation's end. The worker sends `stop: { limit }` beside its error text; the broker keeps it on the operation as `stopLimit` (beside `stopReason`) and hands it to every handler of the
// end, which read it and never the text. A run the broker itself stopped for money (`stopReason`, money-stop.ts) carries the stop of that cap.
import { change, readStop, type Stop } from "@agentx/contracts";
import { figuresOf, isSpendStopCode, spendStopOf } from "./money-stop.js";

/** The stop a worker's result body carries (read tolerantly), as a field to spread into the result. */
export const stopOfBody = (body: Record<string, unknown>): { stop?: Stop } => {
  const stop = readStop(body["stop"]);
  return stop === undefined ? {} : { stop };
};

/** The stop an operation ends with: the worker's own, else the cap the broker stopped it at (a run stopped for money has no worker's word when its worker was lost). */
export const stopOfEnd = (reported: Stop | undefined, operation: { stopReason?: string | undefined; stopSpentMicros?: number | undefined; stopLimitMicros?: number | undefined; stopNextMicros?: number | undefined }): Stop | undefined =>
  reported ?? (isSpendStopCode(operation.stopReason) ? spendStopOf(operation.stopReason, figuresOf(operation)) : undefined);

/** The stop recorded on an ended operation (`stopLimit`), as a field to spread into what the handlers of its end are given. */
export const recordedStopOf = (operation: { stopLimit?: string | undefined; stopOverMicros?: number | undefined; stopSpentMicros?: number | undefined; stopLimitMicros?: number | undefined; stopNextMicros?: number | undefined }): { stop?: Stop } => {
  const stop = readStop({ limit: operation.stopLimit, overMicros: operation.stopOverMicros, spentMicros: operation.stopSpentMicros, limitMicros: operation.stopLimitMicros, nextMicros: operation.stopNextMicros });
  return stop === undefined || operation.stopLimit === undefined ? {} : { stop };
};

/** The write that keeps an end's stop on the operation (`stopLimit`, beside `stopReason`); none when there is no stop. */
export const stopOps = (stop: Stop | undefined): Array<ReturnType<typeof change.set>> => (stop === undefined ? [] : [change.set("stopLimit", stop.limit), ...(stop.overMicros === undefined ? [] : [change.set("stopOverMicros", stop.overMicros)]), ...(stop.spentMicros === undefined || stop.limitMicros === undefined ? [] : [change.set("stopSpentMicros", stop.spentMicros), change.set("stopLimitMicros", stop.limitMicros), ...(stop.nextMicros === undefined ? [] : [change.set("stopNextMicros", stop.nextMicros)])])]);
