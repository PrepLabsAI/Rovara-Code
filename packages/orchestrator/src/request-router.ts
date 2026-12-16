// Task 21: sorts a plain top-level Slack request into a question, a small change, a large change or unclear, with the
// action gate's own classifier model, runtime and deadline. It only suggests: nothing that changes code starts from it.
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { PROVIDER_BUSY_WORDS, createModelRuntimeWithFallback } from "@agentx/model-runtime";
import { PROVIDER_REFUSED_DETAIL, REQUEST_ROUTER_SYSTEM_PROMPT, readRequestRoute, requestRouterPrompt, type ModelRefusal, type RequestRouteInvalidReason, type RequestRouteKind, type RequestRouteOutcome } from "@agentx/contracts";
import { ClassifierError, ClassifierTimeoutError, completeBeforeDeadline, usableClassifierTimeout } from "./action-classifier.js";

/** The router's sorting and how it went. Anything but a usable answer is `unclear`; never the model's reason. */
export interface RequestRoute {
  kind: RequestRouteKind;
  outcome: RequestRouteOutcome;
  /** Set when the company's gateway REFUSED the call with a typed reason (its AI source cannot serve it, its allowance or limit is used up, the project's own AI account is paused, no AI is connected, ...): the card says it in the chat's own fixed words. Never the gateway's own words. */
  refusal?: Exclude<ModelRefusal, "unavailable">;
  /**
   * SLACK-UX-1208: set when the AI provider answered the call with one of its fixed ends: it `refused` the request (the gateway's 502 `provider_error`, header `x-rovara-provider-error: rejected`) or stayed `busy` through every
   * retry. The card says which, in fixed words. Matched whole against the model runtime's own fixed sentences; never the provider's text.
   */
  provider?: "refused" | "busy";
  /** Set with outcome `invalid`: the shape of the reply that was not a route, as a fixed word (REQUEST_ROUTE_INVALID_REASONS). For the log only; never any of the model's text. */
  invalidReason?: RequestRouteInvalidReason;
  /**
   * Set with outcome `ok` when the route was read from a reply that was not the route object alone (a sentence around it, an array, other objects): the reply may be quoting an object rather than answering, so the
   * kind is good for the card's suggestion, but a small change is never started without a press from it (Decision 134's auto-start needs the bare form).
   */
  wrapped?: true;
}

/** The model runtime ends a provider-refused call in `<source label> request failed; <PROVIDER_REFUSED_DETAIL>` and a call whose provider stayed busy in PROVIDER_BUSY_WORDS: matched whole, anything else is neither. */
const PROVIDER_REFUSED_END = new RegExp(`^[^;\\n]{1,60} request failed; ${PROVIDER_REFUSED_DETAIL}$`, "u");
export function providerFailureOf(errorMessage: string | undefined): "refused" | "busy" | undefined {
  if (errorMessage === PROVIDER_BUSY_WORDS) return "busy";
  return errorMessage !== undefined && PROVIDER_REFUSED_END.test(errorMessage) ? "refused" : undefined;
}

/** What an unreadable reply was, told apart further by how the call ended: no text but thinking blocks is `thinking_only`, and no object at all when the output cap was reached is `truncated`. */
function emptyReplyReason(reason: RequestRouteInvalidReason, answer: { stopReason: string; content: ReadonlyArray<{ type: string }> }): RequestRouteInvalidReason {
  if (reason === "empty" && answer.content.some((block) => block.type === "thinking")) return "thinking_only";
  return (reason === "empty" || reason === "prose") && answer.stopReason === "length" ? "truncated" : reason;
}

export type RequestRouter = (message: string, signal?: AbortSignal) => Promise<RequestRoute>;

/**
 * The most the router's model may write. The route object is about 40 tokens, but a Claude 5.x model may think first and the cap counts that: at 120 a reply could be cut off before the object (the broker's start
 * router had the same fault and has had 800 since 12-06). Room for the thinking and the object; the reply is still read only if it holds exactly one route.
 */
export const REQUEST_ROUTER_MAX_OUTPUT_TOKENS = 800;

/** Routing waits for the model at most this long, however long the classifier's own timeout is. */
export const REQUEST_ROUTER_TIMEOUT_MAX_MS = 4_000;

/**
 * A router on the classifier model. An unknown model throws here when `failOnUnknownModel` is set; once made, it never
 * throws: a timeout says `timeout`, and an error or an answer that is not exactly one route says `invalid`, both
 * `unclear`.
 */
export async function createModelRequestRouter(options: {
  model: { provider: string; modelId: string };
  timeoutMs?: number;
  modelRuntime?: ModelRuntime;
  failOnUnknownModel?: boolean;
}): Promise<RequestRouter> {
  const resolved = options.modelRuntime ? { runtime: options.modelRuntime, model: options.model }
    : await createModelRuntimeWithFallback(options.model, "classifier");
  const runtime = resolved.runtime;
  const model = runtime.getModel(resolved.model.provider, resolved.model.modelId);
  if (!model && options.failOnUnknownModel === true) throw new ClassifierError("the classifier model is unavailable");
  const timeoutMs = Math.min(usableClassifierTimeout(options.timeoutMs), REQUEST_ROUTER_TIMEOUT_MAX_MS);
  return async (message, signal) => {
    if (!model) return { kind: "unclear", outcome: "unavailable" };
    try {
      const answer = await completeBeforeDeadline(runtime, model, {
        systemPrompt: REQUEST_ROUTER_SYSTEM_PROMPT,
        messages: [{ role: "user", content: requestRouterPrompt(message), timestamp: 0 }],
      }, { timeoutMs, signal, maxTokens: REQUEST_ROUTER_MAX_OUTPUT_TOKENS });
      if (answer.stopReason === "error" || answer.stopReason === "aborted") {
        const provider = answer.stopReason === "error" ? providerFailureOf(answer.errorMessage) : undefined;
        return { kind: "unclear", outcome: "invalid", invalidReason: "provider_error", ...(provider === undefined ? {} : { provider }) };
      }
      const read = readRequestRoute(answer.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n"));
      if (read.ok) return read.bare ? { kind: read.route.kind, outcome: "ok" } : { kind: read.route.kind, outcome: "ok", wrapped: true };
      return { kind: "unclear", outcome: "invalid", invalidReason: emptyReplyReason(read.reason, answer) };
    } catch (error) {
      return error instanceof ClassifierTimeoutError ? { kind: "unclear", outcome: "timeout" } : { kind: "unclear", outcome: "invalid", invalidReason: "call_failed" };
    }
  };
}
