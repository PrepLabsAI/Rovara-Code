import { record } from "./model-gateway-token.js";
import { UNSEEN_REASONING_BOUND_PROVIDERS } from "./failed-call.js";
/**
 * GT-1220 (REVIEW-BC2-2279 B1): the timing of a call's stream, for the `settled` log line, so one Logs Insights query can say whether a Claude call's FIRST stream event
 * (`message_start`, where the billing clock starts, failed-call.ts) arrives well before its first VISIBLE output (the gap is the hidden thinking time).
 * Every figure is a number of milliseconds from the call's send, read on the gateway's own clock. Nothing of the answer, the request, a key or a company is logged: numbers and fixed words only.
 */
const MAX_PENDING = 1024 * 1024;
const HIDDEN_BLOCKS: ReadonlySet<string> = new Set(["thinking", "redacted_thinking"]);
const nonEmpty = (v: unknown): boolean => typeof v === "string" && v !== "";
/** An Anthropic stream event that shows the caller something: a content block that is not reasoning, or a delta that carries answer text or tool-call input. Reasoning blocks and their (possibly empty) deltas never count. */
function visible(event: Record<string, unknown>): boolean {
  if (event.type === "content_block_start") { const type = record(event.content_block)?.type; return typeof type === "string" && !HIDDEN_BLOCKS.has(type); }
  if (event.type === "content_block_delta") { const d = record(event.delta); return nonEmpty(d?.text) || nonEmpty(d?.partial_json); }
  return false;
}
/** Reads the Anthropic-shaped SSE a Claude route streams (the Anthropic API, and Bedrock converted by bedrock-transport.ts), for the first visible output. It stops reading once it has seen it, or if one line grows past a megabyte. */
export class VisibleOutputSpotter {
  #pending = ""; #done = false;
  readonly #decoder = new TextDecoder("utf-8");
  /** True only for the push that carries the first visible output; false for every other (and for every push after it). */
  push(bytes: Uint8Array): boolean {
    if (this.#done) return false;
    this.#pending += this.#decoder.decode(bytes, { stream: true });
    let at: number;
    while ((at = this.#pending.indexOf("\n")) >= 0) {
      const line = this.#pending.slice(0, at).replace(/\r$/u, ""); this.#pending = this.#pending.slice(at + 1);
      if (!line.startsWith("data:")) continue;
      let event: Record<string, unknown> | undefined;
      try { event = record(JSON.parse(line.slice(5)) as unknown); } catch { event = undefined; }
      if (event !== undefined && visible(event)) { this.#done = true; this.#pending = ""; return true; }
    }
    if (this.#pending.length > MAX_PENDING) { this.#done = true; this.#pending = ""; }
    return false;
  }
}
/** The Claude line of a model id as fixed words and one number (`opus-5`, `sonnet-4`), so a query can pick Claude 5.x without the id (a request's own text) being logged. Anything else: undefined. */
export function claudeLine(model: string): string | undefined {
  const match = /claude-(opus|sonnet|haiku)-(\d{1,2})(?!\d)/u.exec(model.toLowerCase());
  return match === null ? undefined : `${match[1]}-${match[2]}`;
}
export interface StreamTimingFields {
  streamOutcome?: "complete" | "broken"; providerFamily?: string; claudeLine?: string; reasoningUnseen?: boolean;
  firstHeadMs?: number; firstEventMs?: number; firstVisibleOutputMs?: number; endMs?: number;
}
const since = (sentAt: number, at: number): number | undefined => Number.isFinite(sentAt) && Number.isFinite(at) ? Math.max(0, Math.round(at - sentAt)) : undefined;
/** A provider word as the logs already print one (the same shape as server.ts `PAYER`): lower-case words, digits and underscores, at most 32. Anything else is not logged. */
const WORD = /^[a-z0-9_]{1,32}$/u;
/**
 * What one call knows of its stream's timing, for the `settled` line. The gateway's clock is read by the caller and passed in; a time that never happened stays NaN and is left out of the line,
 * and a call that was never sent (`sentAt` NaN) has none of the times.
 */
export class StreamTimes {
  #headAt = Number.NaN; #visibleAt = Number.NaN; #endedAt = Number.NaN; #complete = false;
  #spotter: VisibleOutputSpotter | undefined;
  /** The provider's response head arrived (the answer that is settled, after a retry). Only a streamed answer of a Claude route is read for visible output. */
  answered(at: number, streaming: boolean, provider: string): void {
    this.#headAt = at;
    this.#spotter = streaming && UNSEEN_REASONING_BOUND_PROVIDERS.has(provider) ? new VisibleOutputSpotter() : undefined;
  }
  /** Bytes of the answer were read: the clock is read once, at the first visible output. */
  read(bytes: Uint8Array, clock: () => number): void { if (this.#spotter?.push(bytes) === true) this.#visibleAt = clock(); }
  /** The provider's stream ended cleanly. */
  ended(at: number): void { this.#endedAt = at; this.#complete = true; }
  /** The call failed: the end is now, unless the stream had already ended. */
  failed(at: number): void { if (Number.isNaN(this.#endedAt)) this.#endedAt = at; }
  /** The `settled` fields. `failure` is the call's failure record (any value: the stream broke), `firstEventAt` the gateway clock at the first stream event. */
  fields(input: { sentAt: number; firstEventAt: number; failure: unknown; provider: string; model: string | undefined; hold: { reasoningUnseen: boolean } | undefined }): StreamTimingFields {
    const { sentAt } = input;
    const head = since(sentAt, this.#headAt), event = since(sentAt, input.firstEventAt), seen = since(sentAt, this.#visibleAt), end = since(sentAt, this.#endedAt);
    const line = input.model === undefined ? undefined : claudeLine(input.model);
    const outcome = input.failure !== undefined ? "broken" as const : this.#complete ? "complete" as const : undefined;
    return {
      ...(outcome === undefined ? {} : { streamOutcome: outcome }), ...(WORD.test(input.provider) ? { providerFamily: input.provider } : {}), ...(line === undefined ? {} : { claudeLine: line }),
      ...(input.hold === undefined ? {} : { reasoningUnseen: input.hold.reasoningUnseen }),
      ...(head === undefined ? {} : { firstHeadMs: head }), ...(event === undefined ? {} : { firstEventMs: event }), ...(seen === undefined ? {} : { firstVisibleOutputMs: seen }), ...(end === undefined ? {} : { endMs: end }),
    };
  }
}
