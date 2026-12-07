// SOURCE-PIN: a company's "Use AI from" choice, enforced at the gateway. Code signs the sources the choice allows into the task token (`srcs`, see the gateway client's token claims) and every place that picks
// an AI source for a call reads it here, so the choice holds for every call and every model: a model name that several sources serve (a Claude name through the company's Anthropic key, Rovara's AI or its own
// Bedrock; a Bedrock id through Rovara's AI or its own Bedrock) can never go to a source the company did not choose.
//
//   - `srcs` absent: the LEGACY behaviour, exactly as before this existed (the company's saved order, else the default). The company has not saved a setup, or chose everything, or the gateway that signed was not yet
//     able to carry the claim (rollout order: the gateway first, then Code).
//   - `srcs` present: only those sources are considered, in the company's saved order when that names any of them, else in the order Code signed them. A source outside the list is never tried, never read, never a
//     fallback, whatever the saved order or the default says. When no allowed source can serve the call the answer is `source_not_allowed`, in plain words, and nothing is held or sent.
import type { AgentAiSource, ResolvedAgentSource } from "./agent-ai.js";
import { parseAllowedSources } from "./model-gateway-token.js";
import type { RouteRefusal } from "./server.js";

/** The refusal code of a call no allowed source can serve (the same on every route). */
export const SOURCE_NOT_ALLOWED = "source_not_allowed";
const NAME_MAX = 128;
/** "This company's AI settings don't allow a source that serves <model>." (the token's own model names, already checked against the model-name pattern). */
export function sourceNotAllowed(models: readonly string[]): RouteRefusal {
  const named = models.join(", ").slice(0, NAME_MAX);
  return Object.freeze({ ok: false as const, status: 403, code: SOURCE_NOT_ALLOWED, message: `This company's AI settings don't allow a source that serves ${named}.` });
}

/** The allowed sources of a call as the agent source names the gateway uses (the token's list is checked against the same words when it is read). Undefined: no pin. */
export const allowedSourcesOf = (claims: { srcs?: readonly string[] | undefined }): readonly AgentAiSource[] | undefined => claims.srcs as readonly AgentAiSource[] | undefined;

/** Whether a source may be used for a call under its pin (always, with none). */
export const sourceAllowed = (allowed: readonly string[] | undefined, source: string): boolean => allowed === undefined || allowed.includes(source);

/**
 * The sources to try for a pinned call, first choice first. The company's saved order, cut down to the allowed sources, when that leaves any; otherwise (no saved order, or one that names none of them: the
 * choice made in "Use AI from" is the newer word on where its data may go) the allowed sources in the order they were signed. Never a source that is not allowed. With no pin the saved order is returned as is.
 */
export function pinnedOrder(resolved: Pick<ResolvedAgentSource, "source" | "via" | "fallback">, allowed: readonly AgentAiSource[] | undefined): AgentAiSource[] {
  const saved: AgentAiSource[] = resolved.source === undefined ? [] : [resolved.source, ...(resolved.fallback ?? [])];
  if (allowed === undefined) return saved;
  const kept = resolved.via === "chosen" ? saved.filter((source) => allowed.includes(source)) : [];
  return kept.length > 0 ? kept : [...allowed];
}

/** The audit line's mark of a pinned call (nothing for a call with no pin). */
export const pinnedLog = (allowed: readonly string[] | undefined): { pinned?: true } => (allowed === undefined ? {} : { pinned: true });

/** Whether a provider the learning and answers routes also serve can serve a pinned call at all: Gemini and Vertex are no source of "Use AI from"; the OpenAI key only when the list names it. No pin: always. */
export const providerAllowedByPin = (provider: string, allowed: readonly string[] | undefined): boolean =>
  allowed === undefined || (provider !== "gemini" && provider !== "vertex" && (provider !== "openai" || allowed.includes("openai_key")));

/** The learning and answers routes' own-account path where no saved order is read: the company's own account of that provider, which on the Anthropic path is its Anthropic key (allowed only when the list names it). */
export const ownPathServing = (provider: string, allowed: readonly string[] | undefined): "own" | "pause" => (provider === "anthropic" && !sourceAllowed(allowed, "anthropic_key") ? "pause" : "own");

/** A pin that names no source at all (the company allows none): nothing can serve it. */
export const pinsNone = (allowed: readonly string[] | undefined): boolean => allowed !== undefined && allowed.length === 0;

/** The sources a service call walks, first choice first: the pinned list as `pinnedOrder` makes it, else the saved order as it always was (its first choice, `firstDefault` when none was saved, then its fallbacks). */
export function sourceOrderOf<D extends AgentAiSource | undefined>(resolved: Pick<ResolvedAgentSource, "source" | "via" | "fallback">, allowed: readonly AgentAiSource[] | undefined, firstDefault: D): Array<AgentAiSource | D> {
  return allowed === undefined ? [resolved.source ?? firstDefault, ...(resolved.fallback ?? [])] : pinnedOrder(resolved, allowed);
}

/** Whether a call must test that each source serves its model: more than one source to walk, or any pin (a pinned call is never answered by a source that does not serve it). */
export const choosingAmong = (order: readonly unknown[], allowed: readonly string[] | undefined): boolean => order.length > 1 || allowed !== undefined;

/** How many claims a service token may carry beyond the seven: one (`srcs`) when it names a pin, and then it must be a valid list. Undefined: the claims are not acceptable. */
export function serviceClaimCount(claims: Record<string, unknown>, base: number, pinAllowed = true): number | undefined {
  if (!pinAllowed || !Object.hasOwn(claims, "srcs")) return base;
  return parseAllowedSources(claims.srcs) === undefined ? undefined : base + 1;
}
