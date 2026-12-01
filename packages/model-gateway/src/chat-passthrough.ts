// An OpenAI-style answer passed through byte for byte (learning, answers and the product route read OpenAI's own shape, unlike the agent
// route, which translates it to Anthropic's: agent-openai.ts translatedAnswer). OpenAI's bytes need no reading here (the usage reader
// of the route reads them). OpenRouter's cost does: `usage.cost` is what the money core settles at (ProviderResponse.reportedCostMicros),
// read with the same rules the translating converter applies (ChatStreamToSse): a cost is "complete" only when parseReportedCost reads it, never
// goes down, and is "final" only when it came at or after the finish reason with no answer output after it. The tap reads counts only, never
// text, never throws and never changes a byte; anything it cannot read leaves the cost at its floor (not complete), and the route's usage
// reader then falls back to the hold as it does for any unreadable answer.
import { record } from "./model-gateway-token.js";
import { MAX_RESPONSE_BYTES, type ProviderResponse } from "./provider.js";
import { parseReportedCost, reportedCostFloor } from "./reported-cost.js";
import { gatewayCostMicros } from "./gateway-cost.js";
import type { OpenAiAgentProvider } from "./agent-openai.js";

const MAX_EVENT = 4 * 1024 * 1024;

/** How a `usage` object's cost is read: the complete figure (undefined when the provider's own rules do not read it) and the known floor. */
export interface UsageCostReader { complete(usage: unknown): number | undefined; floor(usage: unknown): number | undefined }
const OPENROUTER_COST: UsageCostReader = { complete: (usage) => parseReportedCost("openrouter", usage), floor: reportedCostFloor };
/** GATEWAY-PRICING-1: a project's own gateway (LiteLLM): `usage.cost` in dollars, read strictly (gateway-cost.ts); a figure it reads is the whole figure. */
export const GATEWAY_USAGE_COST: UsageCostReader = { complete: (usage) => gatewayCostMicros(record(usage)?.cost), floor: (usage) => gatewayCostMicros(record(usage)?.cost) };

export class ChatCostTap {
  #pending = ""; #data: string[] = []; #eventBytes = 0; #total = 0; #whole: Buffer[] = [];
  #broken = false; #finished = false; #cost: number | undefined; #complete = false; #regressed = false; #last = false;
  readonly #decoder = new TextDecoder("utf-8");
  constructor(private readonly streaming: boolean, private readonly reader: UsageCostReader = OPENROUTER_COST) {}
  get cost(): number | undefined { return this.#cost; }
  get complete(): boolean { return this.#complete && !this.#broken; }
  get final(): boolean { return this.complete && this.#last; }
  push(bytes: Uint8Array): void {
    if (this.#broken) return;
    this.#total += bytes.byteLength;
    if (this.#total > MAX_RESPONSE_BYTES) { this.#broken = true; return; }
    try {
      if (!this.streaming) { this.#whole.push(Buffer.from(bytes)); return; }
      this.#pending += this.#decoder.decode(bytes, { stream: true });
      let at: number;
      while ((at = this.#pending.indexOf("\n")) >= 0) {
        const line = this.#pending.slice(0, at).replace(/\r$/u, ""); this.#pending = this.#pending.slice(at + 1);
        this.#eventBytes += line.length; if (this.#eventBytes > MAX_EVENT) { this.#broken = true; return; }
        if (line === "") { this.#frame(); this.#eventBytes = 0; }
        else if (line.startsWith("data:")) this.#data.push(line.slice(5).replace(/^ /u, ""));
      }
      if (this.#pending.length > MAX_EVENT) this.#broken = true;
    } catch { this.#broken = true; }
  }
  finish(): void {
    if (this.#broken) return;
    try {
      if (!this.streaming) {
        const parsed = record(JSON.parse(Buffer.concat(this.#whole).toString("utf8")) as unknown);
        this.#read(parsed?.usage, true, false);
        this.#whole = [];
        return;
      }
      this.#pending += this.#decoder.decode();
      if (this.#pending.trim().startsWith("data:")) this.#data.push(this.#pending.trim().slice(5).replace(/^ /u, ""));
      this.#pending = ""; this.#frame();
    } catch { this.#broken = true; }
  }
  #read(usage: unknown, whole: boolean, afterFinish: boolean): void {
    if (usage === undefined || usage === null) return;
    const complete = this.reader.complete(usage);
    const amount = complete ?? this.reader.floor(usage);
    if (this.#cost !== undefined && (amount === undefined || amount < this.#cost)) this.#regressed = true;
    if (amount !== undefined) this.#cost = Math.max(this.#cost ?? 0, amount);
    this.#complete = complete !== undefined && !this.#regressed;
    this.#last = whole || afterFinish;
  }
  #frame(): void {
    if (this.#data.length === 0) return;
    const data = this.#data.join("\n"); this.#data = [];
    if (data.trim() === "[DONE]") return;
    const chunk = record(JSON.parse(data) as unknown);
    if (chunk === undefined) { this.#broken = true; return; }
    const choice = Array.isArray(chunk.choices) && chunk.choices.length > 0 ? record(chunk.choices[0]) : undefined;
    const finishBefore = this.#finished;
    if (choice !== undefined && typeof choice.finish_reason === "string") this.#finished = true;
    const withUsage = chunk.usage !== undefined && chunk.usage !== null;
    if (withUsage) this.#read(chunk.usage, false, this.#finished);
    else if (choice !== undefined && this.#hasOutput(choice)) this.#last = false;
    // The last answer chunk may carry the finish reason and the usage together: that cost covers it.
    if (withUsage && !finishBefore && this.#finished) this.#last = true;
    // Answer output on a chunk that follows the finish reason makes a cost read there partial.
    else if (withUsage && finishBefore && choice !== undefined && this.#hasOutput(choice)) this.#last = false;
  }
  #hasOutput(choice: Record<string, unknown>): boolean {
    const delta = record(choice.delta);
    if (delta === undefined) return false;
    return (typeof delta.content === "string" && delta.content !== "") || (typeof delta.refusal === "string" && delta.refusal !== "") || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0);
  }
}

/**
 * A 2xx answer of `provider` passed through unchanged. OpenRouter's reported cost is read on the way (the tap); OpenAI's needs nothing.
 * `gateway` (a project's own OpenAI-compatible gateway, GATEWAY-PRICING-1): its `usage.cost` is read on the way too, and the larger of that and the cost header (`headerCostMicros`,
 * read from the answer's head by the transport) is the call's reported cost.
 */
export function passthroughAnswer(provider: OpenAiAgentProvider, facts: { streaming: boolean }, status: number, raw: AsyncIterable<Uint8Array>, cancel: () => void, gateway?: { headerCostMicros?: number }): ProviderResponse {
  if (gateway !== undefined) {
    const tap = new ChatCostTap(facts.streaming, GATEWAY_USAGE_COST);
    const header = gateway.headerCostMicros;
    const cost = (): number | undefined => (tap.cost === undefined ? header : header === undefined ? tap.cost : Math.max(header, tap.cost));
    return {
      status, cancel, reportedCostMicros: cost, reportedCostComplete: () => cost() !== undefined, reportedCostFinal: () => cost() !== undefined,
      body: (async function* () {
        for await (const chunk of raw) { tap.push(chunk); yield chunk; }
        tap.finish();
      })(),
    };
  }
  if (provider !== "openrouter") return { status, body: raw, cancel };
  const tap = new ChatCostTap(facts.streaming);
  return {
    status, cancel, reportedCostMicros: () => tap.cost, reportedCostComplete: () => tap.complete, reportedCostFinal: () => tap.final,
    body: (async function* () {
      for await (const chunk of raw) { tap.push(chunk); yield chunk; }
      tap.finish();
    })(),
  };
}
