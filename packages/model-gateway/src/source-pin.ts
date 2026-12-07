// SOURCE-PIN: a company's "Use AI from" choice, enforced at the gateway. Code signs the sources the choice allows into the task token (`srcs`, see the gateway client's token claims) and every place that picks
// an AI source for a call reads it here, so the choice holds for every call and every model: a model name that several sources serve (a Claude name through the company's Anthropic key, Rovara's AI or its own
// Bedrock; a Bedrock id through Rovara's AI or its own Bedrock) can never go to a source the company did not choose.
//
//   - `srcs` absent: the LEGACY behaviour, exactly as before this existed (the company's saved order, else the default). The company has not saved a setup, or chose everything, or the gateway that signed was not yet
//     able to carry the claim (rollout order: the gateway first, then Code).
//   - `srcs` present: only those sources are considered, in the company's saved order when that names any of them, else in the order Code signed them. A source outside the list is never tried, never read, never a
//     fallback, whatever the saved order or the default says. When no allowed source can serve the call the answer is `source_not_allowed`, in plain words, and nothing is held or sent.
import type { AgentAiSource, ResolvedAgentSource } from "./agent-ai.js";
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
