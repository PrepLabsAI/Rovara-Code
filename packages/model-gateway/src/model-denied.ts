// A call to one model on a company's OWN source was refused for that model (C-DISCOVER). The company's reachable-models snapshot is told, so the model stops being offered at once and the lists are read again at the next look.
// It is a notice and nothing else: a failure or a throw here never changes the call, and only the source, the model name the call used and a fixed reason leave this function (no provider text, no key).
export type ModelDeniedWhy = "key_cannot_use" | "not_switched_on" | "recheck";
export type ModelDenied = (iss: string, cid: string, source: "openai" | "openrouter" | "bedrock", model: string, why: ModelDeniedWhy) => void;

/** `status` is the provider's answer: only a 403 is about the model (a 401 is the key, marked elsewhere). */
export function notifyModelDenied(hook: ModelDenied | undefined, status: number, who: { iss: string; cid: string } | undefined, source: "openai" | "openrouter" | "bedrock", model: string | undefined, why: ModelDeniedWhy): void {
  if (status !== 403 || hook === undefined || who === undefined || model === undefined) return;
  try { hook(who.iss, who.cid, source, model, why); } catch { /* never changes a call */ }
}

/** Words in an OpenRouter 403 that say THIS key or model is not allowed (the key's guardrails, a model or provider the account excludes). Read only to classify; never stored or echoed. */
const NOT_ALLOWED_WORDS = /(?:model|provider|key|guardrail|workspace)[^"]{0,80}(?:not allowed|not permitted|not enabled|is restricted|are restricted|no access)|(?:not allowed|not permitted|no access|do not have access|does not have access)[^"]{0,80}(?:model|provider)|guardrail|allowed (?:models|providers)/iu;
/** Words of a refusal about the request's content (OpenRouter's moderation 403), which says nothing about the key or the model. */
const CONTENT_WORDS = /moderation|flagged|content policy|safety/iu;
/**
 * What a 403 from a real chat call says about the model. OpenAI's 403 is the key's project not allowing the model. OpenRouter also answers 403 for a moderation refusal of the request's content, which says nothing about
 * the key or the model: only a body that says the key or model is not allowed marks the model unavailable; any other 403 only schedules a new check (`recheck`), so one flagged prompt never hides a model.
 */
export function chatDeniedWhy(provider: "openai" | "openrouter", body: Uint8Array | undefined): "key_cannot_use" | "recheck" {
  if (provider !== "openrouter") return "key_cannot_use";
  const text = body === undefined ? "" : Buffer.from(body.subarray(0, 4096)).toString("utf8");
  if (CONTENT_WORDS.test(text)) return "recheck";
  return NOT_ALLOWED_WORDS.test(text) ? "key_cannot_use" : "recheck";
}
