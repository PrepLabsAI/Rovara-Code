// A call to one model on a company's OWN source was refused for that model (C-DISCOVER). The company's reachable-models snapshot is told, so the model stops being offered at once and the lists are read again at the next look.
// It is a notice and nothing else: a failure or a throw here never changes the call, and only the source, the model name the call used and a fixed reason leave this function (no provider text, no key).
export type ModelDenied = (iss: string, cid: string, source: "openai" | "openrouter" | "bedrock", model: string, why: "key_cannot_use" | "not_switched_on") => void;

/** `status` is the provider's answer: only a 403 is about the model (a 401 is the key, marked elsewhere). */
export function notifyModelDenied(hook: ModelDenied | undefined, status: number, who: { iss: string; cid: string } | undefined, source: "openai" | "openrouter" | "bedrock", model: string | undefined, why: "key_cannot_use" | "not_switched_on"): void {
  if (status !== 403 || hook === undefined || who === undefined || model === undefined) return;
  try { hook(who.iss, who.cid, source, model, why); } catch { /* never changes a call */ }
}
