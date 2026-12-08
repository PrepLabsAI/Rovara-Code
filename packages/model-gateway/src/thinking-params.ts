// The `thinking` settings a Claude model refuses, and the one place the gateway rewrites them before a call leaves (the sibling of sampling-params.ts, applied in the same three places: rovara-ai-call.ts invokeCall and anthropicKeyCall, learning-route.ts forSource).
// Anthropic's thinking guide ("Thinking", platform.claude.com/docs/en/build-with-claude/thinking, the table of what each model does with each `thinking` value) says:
//  - `{type:"enabled", budget_tokens}` returns a 400 on Claude Fable and Mythos 5 to 5.2, Opus 4.7 and later (4.7, 4.8, 5, 5.5), Sonnet 5 and later (5, 5.5) and Haiku 5.5; adaptive thinking is the only on-mode there. Mythos Preview, Opus 4.6 and Sonnet 4.6 and older still take it.
//  - `{type:"disabled"}` returns a 400 on Fable (every version), Mythos (every version, Preview too), Opus 5.5 and Sonnet 5.5; on Opus 5 and Haiku 5.5 it works only at effort `high` or below (400 at `xhigh` and `max`). Sonnet 5.5's lowest setting is
//    `{type:"between_tools"}` (accepted at effort `high` or below, no other field with it). Opus 4.x, Sonnet 5 and Sonnet 4.6 and older accept `disabled`.
//  - The adaptive form is `{type:"adaptive"}` (optionally with `display`); depth is `output_config.effort`. The guide gives no mapping from `budget_tokens` to an effort ("no exact 1:1 mapping"), so none is invented: the caller's own
//    `output_config` is left alone and the model's default effort applies. Thinking tokens count toward `max_tokens`, but the budget rule (`budget_tokens` < `max_tokens`) goes away with the budget, and `max_tokens` is never touched.
// Like the sampling rule, it is decided on the model the call is SENT to (a body built for haiku-4-5 with `enabled` may be sent to haiku-5-5: the answers substitute, byo-substitute.ts), never on the token's model name.
// A model that accepts the setting gets the body byte for byte. The product routes (the customer's own app) are not here: they pass thinking through as it is.
import { claudeVersion } from "./sampling-params.js";
import type { RouteCall } from "./server.js";

const MYTHOS_PREVIEW = /(?:^|[./])claude-mythos-preview(?:-|$)/u;
const FABLE_OR_MYTHOS = /(?:^|[./])claude-(?:fable|mythos)(?:-|$)/u;

/** Whether `[major, minor]` of this family is at or above `[fromMajor, fromMinor]`. */
const atLeast = (model: string, family: string, fromMajor: number, fromMinor: number): boolean => {
  const found = claudeVersion(model);
  return found !== undefined && found.family === family && (found.major > fromMajor || (found.major === fromMajor && found.minor >= fromMinor));
};

/** Whether this model returns a 400 for `thinking: {type:"enabled", budget_tokens}` (adaptive only). Mythos Preview, Opus/Sonnet 4.6 and every older name still take it; an unrecognisable name never refuses. */
export function refusesBudgetThinking(model: string): boolean {
  if (MYTHOS_PREVIEW.test(model)) return false;
  return FABLE_OR_MYTHOS.test(model) || atLeast(model, "opus", 4, 7) || atLeast(model, "sonnet", 5, 0) || atLeast(model, "haiku", 5, 0);
}

/** How a model treats `thinking: {type:"disabled"}`: always a 400 (`never`), a 400 only at effort `xhigh` or `max` (`high_or_below`), the `between_tools` setting in its place (`between_tools`), or accepted. */
export function disabledThinkingRule(model: string): "never" | "between_tools" | "high_or_below" | "accepted" {
  if (FABLE_OR_MYTHOS.test(model) || atLeast(model, "opus", 5, 5)) return "never";
  if (atLeast(model, "sonnet", 5, 5)) return "between_tools";
  if (atLeast(model, "opus", 5, 0) || atLeast(model, "haiku", 5, 0)) return "high_or_below";
  return "accepted";
}

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** Whether the request's effort is `xhigh` or `max` (an absent or other effort is `high` or below: the lowest default of any current model is `medium`, the highest `high`). */
function effortAboveHigh(body: Record<string, unknown>): boolean {
  const effort = record(body.output_config)?.effort;
  return effort === "xhigh" || effort === "max";
}

/** The thinking setting the model is sent in place of the one it was given: `undefined` to send none, or the same object when it already works. */
function thinkingFor(thinking: Record<string, unknown>, body: Record<string, unknown>, model: string): Record<string, unknown> | undefined {
  if (thinking.type === "enabled" && refusesBudgetThinking(model)) {
    return { type: "adaptive", ...Object.fromEntries(Object.entries(thinking).filter(([name]) => name !== "budget_tokens" && name !== "type")) };
  }
  if (thinking.type === "disabled") {
    const rule = disabledThinkingRule(model);
    if (rule === "never") return undefined;
    if (rule === "high_or_below" && effortAboveHigh(body)) return undefined;
    if (rule === "between_tools") return effortAboveHigh(body) ? undefined : { type: "between_tools" };
  }
  return thinking;
}

/**
 * The same JSON body with `thinking` rewritten for the model it is sent to: `enabled` with a budget becomes `{type:"adaptive"}` where only adaptive is taken (the budget goes, `display` stays); `disabled` becomes `between_tools` on Sonnet 5.5,
 * or is left out (the model's own default, adaptive) where it is refused. The body itself (the very object) when the model takes what it was given or none is present, so every older model's call and a prompt cache are untouched.
 * `max_tokens`, `output_config` and every other field are kept as they were, in the same order. `body` is never mutated.
 */
export function withoutRefusedThinking(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const given = record(body.thinking);
  if (given === undefined) return body;
  const next = thinkingFor(given, body, model);
  if (next === given) return body;
  return Object.fromEntries(Object.entries(body).flatMap(([name, value]): [string, unknown][] => (name !== "thinking" ? [[name, value]] : next === undefined ? [] : [[name, next]])));
}

/** The checked call, with `thinking` rewritten for the model it is sent to; the call itself when nothing changes (or the body cannot be read: the upstream's own answer then stands). */
export function dropRefusedThinking(call: RouteCall, model: string): RouteCall {
  let body: Record<string, unknown>;
  try { body = JSON.parse(call.bytes.toString("utf8")) as Record<string, unknown>; } catch { return call; }
  if (record(body) === undefined) return call;
  const kept = withoutRefusedThinking(body, model);
  return kept === body ? call : { ...call, bytes: Buffer.from(JSON.stringify(kept)) };
}
