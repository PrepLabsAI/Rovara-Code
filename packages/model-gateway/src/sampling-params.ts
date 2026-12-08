// The sampling controls (`temperature`, `top_p`, `top_k`) a Claude model refuses, and the one place the gateway drops them before a call leaves.
// Anthropic's thinking guide ("Sampling parameters", platform.claude.com/docs/en/build-with-claude/thinking) says: on Claude Fable and Mythos (every version, Mythos Preview included), Claude Opus 4.7 and later (4.7, 4.8, 5, 5.5),
// Claude Sonnet 5 and later (5, 5.5) and Claude Haiku 5.5, a non-default `temperature`, `top_p` or `top_k` returns a 400 on every request (the Haiku 5.5, Sonnet 5.5 and Opus 5.5 migration guides: "omit
// `temperature`, `top_p`, and `top_k`"). Bedrock's InvokeModel words the same refusal "`temperature` is deprecated for this model". Opus 4.6 and Sonnet 4.6, Haiku 4.5 and every older model still take them.
// The model that answers is only known after admission (an answers call on a company's own Bedrock may be answered by a substitute model, byo-substitute.ts), so the decision is made on the model the
// call is SENT to, in the same functions that shape the call for each upstream (rovara-ai-call.ts invokeCall for Bedrock, anthropicKeyCall for an Anthropic key), never on the token's model name.
// The gateway has no per-model capability row for this (the catalog carries prices and limits), so it is a rule on the model family and version.
import type { RouteCall } from "./server.js";

/** The request fields a refusing model does not take. */
export const SAMPLING_FIELDS: readonly string[] = Object.freeze(["temperature", "top_p", "top_k"]);

/** `claude-<family>-<major>[-<minor>]` inside an Anthropic name or a Bedrock id (a Bedrock id such as us.anthropic.claude-haiku-5-5-v1:0 or anthropic.claude-opus-4-8); an older `claude-3-5-haiku` name has no match and keeps its fields. */
const FAMILY = /(?:^|[./])claude-(opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2})(?!\d))?/u;

/** Fable and Mythos have refused them from their first release, whatever follows the family (`claude-mythos-preview` has no version number; the thinking guide lists it). */
const ALWAYS_REFUSING = /(?:^|[./])claude-(?:fable|mythos)(?:-|$)/u;

/** The first version of each other family that refuses sampling controls, as [major, minor]. */
const FIRST_REFUSING: Readonly<Record<string, readonly [number, number]>> = Object.freeze({ opus: [4, 7], sonnet: [5, 0], haiku: [5, 0] });

/** The family and version of a recognisable Claude name or Bedrock id (sonnet 5-5 is sonnet 5.5, opus 4 alone is opus 4.0), else undefined. Fable and Mythos are not here: they have no per-version rule (`ALWAYS_REFUSING`). */
export function claudeVersion(model: string): { readonly family: string; readonly major: number; readonly minor: number } | undefined {
  const found = FAMILY.exec(model);
  return found === null ? undefined : { family: found[1]!, major: Number(found[2]), minor: Number(found[3] ?? "0") };
}

/** Whether this Claude model (an Anthropic name or a Bedrock id) refuses `temperature`, `top_p` and `top_k`. A name that is not a recognisable Claude name never does: its request is left as it was. */
export function refusesSampling(model: string): boolean {
  if (ALWAYS_REFUSING.test(model)) return true;
  const found = FAMILY.exec(model);
  if (found === null) return false;
  const [major, minor] = [Number(found[2]), Number(found[3] ?? "0")];
  const [firstMajor, firstMinor] = FIRST_REFUSING[found[1]!]!;
  return major > firstMajor || (major === firstMajor && minor >= firstMinor);
}

/**
 * The same JSON body without the sampling fields a model that refuses them was given; the body itself when the model takes them or none is present (byte for byte, so a prompt cache and every
 * older model's call are untouched). `body` is the parsed request, never mutated.
 */
export function withoutRefusedSampling(body: Record<string, unknown>, model: string): Record<string, unknown> {
  if (!refusesSampling(model) || !SAMPLING_FIELDS.some((name) => Object.hasOwn(body, name))) return body;
  return Object.fromEntries(Object.entries(body).filter(([name]) => !SAMPLING_FIELDS.includes(name)));
}

/** The checked call, with the sampling fields dropped from its body when the model it is sent to refuses them; the call itself when nothing changes (or the body cannot be read: the upstream's own answer then stands). */
export function dropRefusedSampling(call: RouteCall, model: string): RouteCall {
  if (!refusesSampling(model)) return call;
  let body: Record<string, unknown>;
  try { body = JSON.parse(call.bytes.toString("utf8")) as Record<string, unknown>; } catch { return call; }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return call;
  const kept = withoutRefusedSampling(body, model);
  return kept === body ? call : { ...call, bytes: Buffer.from(JSON.stringify(kept)) };
}
