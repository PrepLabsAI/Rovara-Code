// AI-STORES V3-3 (owner 2026-11-30): a project's own OpenAI-compatible address as its app's AI (LiteLLM and any gateway with the same calling
// pattern: `POST <base>/chat/completions`, a bearer key, OpenAI-shaped answer and `usage`). One company admin connects it (product-keys.ts);
// the address, key and models are sealed together as ONE project account, like the Coding AI endpoint, and this file reuses that endpoint's pieces:
// the address rules and the per-call DNS check (endpoint-guard.ts: https, port 443, public hosts only, pinned connection, no redirect) and the
// transport (endpoint-source.ts, answer passed through). What it adds: the Chat Completions guard for the registered models only, and the price.
// A model is priced by the catalog model it stands for (that row's price and limit) or by the price the admin typed; neither = no call.
import type { GuardFailure, ModelLimitsSource } from "./guard.js";
import { PRODUCT_MODEL_UNPRICED } from "./guard.js";
import { guardOpenAi } from "./learning-openai.js";
import type { EndpointConnection, EndpointModel } from "./endpoint-source.js";
import type { EndpointTarget } from "./endpoint-guard.js";
import type { RouteCall } from "./server.js";

/** The one path a project's endpoint answers: the OpenAI Chat Completions shape (no responses, embeddings, model list or anything else). */
export const PRODUCT_ENDPOINT_PATH = "/v1/product/endpoint/v1/chat/completions";
/** A model the admin did not register for this project's address. Before any hold; fixed words, never the address or the list. */
export const PRODUCT_ENDPOINT_MODEL: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not one the admin registered for this project's own address." });
/** The checked call, and the registered model it named (the route prices and logs by it). */
export type EndpointCall = RouteCall & { registered: EndpointModel };

const wholeAtLeastOne = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
/**
 * The checked Chat Completions call for the connection's registered models. The output ceiling is the catalog row's own limit for a catalog model, the
 * default for a typed price. A catalog model whose row has no limit (so no price in the snapshot) is refused (no price, no call); a typed price
 * rides on the call (`typedPrice`) and the money core prices from it.
 */
export function guardEndpointProduct(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, connection: EndpointConnection, target: EndpointTarget, modelLimits: ModelLimitsSource): EndpointCall | GuardFailure {
  const limitOf = (name: string): unknown => {
    const model = connection.models.find((m) => m.name === name);
    if (model?.catalog === undefined) return undefined;
    try { return modelLimits.maxOutputTokens(model.catalog.provider, model.catalog.modelId); } catch { return undefined; }
  };
  const checked = guardOpenAi(bytes, headers, { maxOutputTokens: (_provider, model) => limitOf(model) }, { provider: "openai", product: {}, endpoint: { path: target.path } });
  if (!checked.ok) return checked;
  const registered = connection.models.find((m) => m.name === checked.model);
  if (registered === undefined) return PRODUCT_ENDPOINT_MODEL;
  if (registered.catalog !== undefined) {
    if (!wholeAtLeastOne(limitOf(registered.name))) return { ok: false, status: 400, code: "invalid_request", message: PRODUCT_MODEL_UNPRICED };
    // Priced and limited as the catalog model it stands for; the endpoint is still sent the name it serves (the forwarded bytes keep it).
    return { ...checked, model: registered.catalog.modelId, registered };
  }
  return { ...checked, typedPrice: { inputMicrosPerMTok: registered.price.inputMicrosPerMTok, outputMicrosPerMTok: registered.price.outputMicrosPerMTok }, registered };
}
