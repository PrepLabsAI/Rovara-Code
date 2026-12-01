// AI-STORES V3-3 (owner 2026-11-30): a project's own OpenAI-compatible address as its app's AI (LiteLLM and any gateway with the same calling
// pattern: `POST <base>/chat/completions`, a bearer key, OpenAI-shaped answer and `usage`). One company admin connects it (product-keys.ts);
// the address, key and models are sealed together as ONE project account, like the Coding AI endpoint, and this file reuses that endpoint's pieces:
// the address rules and the per-call DNS check (endpoint-guard.ts: https, port 443, public hosts only, pinned connection, no redirect) and the
// transport (endpoint-source.ts, answer passed through). What it adds: the Chat Completions guard for the registered models only, and the price.
// GATEWAY-PRICING-1: a model's price is worked out by the ladder in endpoint-prices.ts (the admin's typed price; else the larger of the gateway's own price list and Rovara's catalog row; else the cautious rate),
// so no registered model is refused for want of a price, and the receipt's provider is always `endpoint` (a catalog row is only a price lookup).
import type { GuardFailure, ModelLimitsSource } from "./guard.js";
import { guardOpenAi, OPENAI_DEFAULT_MAX_OUTPUT_TOKENS } from "./learning-openai.js";
import type { EndpointConnection, EndpointModel } from "./endpoint-source.js";
import type { EndpointTarget } from "./endpoint-guard.js";
import { servedKey, type EndpointPricing, type GatewayModels } from "./endpoint-prices.js";
import type { RouteCall } from "./server.js";

/** The one path a project's endpoint answers: the OpenAI Chat Completions shape (no responses, embeddings, model list or anything else). */
export const PRODUCT_ENDPOINT_PATH = "/v1/product/endpoint/v1/chat/completions";
/** A model the admin did not register for this project's address. Before any hold; fixed words, never the address or the list. */
export const PRODUCT_ENDPOINT_MODEL: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not one the admin registered for this project's own address." });
/** The checked call, and the registered model it named (the route prices and logs by it). */
export type EndpointCall = RouteCall & { registered: EndpointModel };

/**
 * The checked Chat Completions call for the connection's registered models. The output ceiling is the smallest limit anything knows (the catalog row the admin pointed at, the gateway's own `max_output_tokens`),
 * else the default. The call carries what its price is worked out from (`priced`, server.ts callPrice); `model` stays the name the address serves. `models` is the gateway's own list, when it was read.
 */
export function guardEndpointProduct(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, connection: EndpointConnection, target: EndpointTarget, modelLimits: ModelLimitsSource, models?: GatewayModels): EndpointCall | GuardFailure {
  const limitOf = (name: string): unknown => {
    const model = connection.models.find((m) => m.name === name);
    let catalog: unknown;
    if (model?.catalog !== undefined) { try { catalog = modelLimits.maxOutputTokens(model.catalog.provider, model.catalog.modelId); } catch { catalog = undefined; } }
    // The gateway can only LOWER the limit: never above the catalog row's, and never above the default ceiling when there is no catalog row.
    const listed = models?.get(servedKey(name))?.maxOutputTokens; const own = listed === undefined ? undefined : Math.min(listed, OPENAI_DEFAULT_MAX_OUTPUT_TOKENS);
    const all = [catalog, own].filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1);
    return all.length === 0 ? undefined : Math.min(...all);
  };
  const checked = guardOpenAi(bytes, headers, { maxOutputTokens: (_provider, model) => limitOf(model) }, { provider: "openai", product: {}, endpoint: { path: target.path } });
  if (!checked.ok) return checked;
  const registered = connection.models.find((m) => m.name === checked.model);
  if (registered === undefined) return PRODUCT_ENDPOINT_MODEL;
  const gateway = models?.get(servedKey(registered.name));
  const priced: EndpointPricing = {
    name: registered.name,
    ...(registered.price === undefined ? {} : { typed: { inputMicrosPerMTok: registered.price.inputMicrosPerMTok, outputMicrosPerMTok: registered.price.outputMicrosPerMTok } }),
    ...(registered.catalog === undefined ? {} : { catalog: { provider: registered.catalog.provider, modelId: registered.catalog.modelId } }),
    ...(registered.confirm === undefined ? {} : { confirm: registered.confirm }),
    ...(gateway === undefined ? {} : { gateway }),
  };
  return { ...checked, priced, registered };
}
