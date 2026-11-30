// The product route's wires that carry the project's own key as a plain token (PRODUCT-AI design v2 section 2.3): OpenAI Chat
// Completions (with inline images), OpenAI Responses, OpenRouter and Anthropic Messages. One entry each: the path it answers, the pass-through
// guard, the usage reader and the (one) transport. Gemini, Vertex and Bedrock keep their own admission (a federation token, a role session)
// in product-route.ts and are not in this table. The route's rules (resolve, key after the hold, warnings, fixed words, overrun, eval scope,
// spend-first) are not the wire's: they live once in product-route.ts.
import type { GuardFailure, ModelLimitsSource } from "./guard.js";
import { guardRequest } from "./guard.js";
import { guardOpenAi, OpenAiUsageCollector } from "./learning-openai.js";
import { guardOpenAiResponses, OpenAiResponsesUsageCollector } from "./product-openai.js";
import type { OpenRouterRows } from "./openrouter-policy.js";
import type { ProductProvider } from "./product-keys.js";
import type { ProviderTransport } from "./provider.js";
import { UsageCollector } from "./usage.js";
import type { RouteCall, UsageReader } from "./server.js";

export type ProductWireId = "openai_chat" | "openai_responses" | "openrouter_chat" | "anthropic_messages";
export interface ProductWireContext { modelLimits: ModelLimitsSource; openRouter?: OpenRouterRows }
export interface ProductWire {
  readonly id: ProductWireId;
  /** The project's source this wire needs (the store's provider). */
  readonly provider: Extract<ProductProvider, "openai" | "openrouter" | "anthropic">;
  /** The price, ledger and log provider name (what the money core resolves the model's price under). */
  readonly priced: "openai" | "openrouter" | "anthropic";
  /** The label on the charge line ("paid by this project's OpenAI key"). */
  readonly label: string;
  /** The exact route path and the one query it may carry; nothing else answers. */
  readonly path: string;
  readonly queries: readonly string[];
  guard(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, context: ProductWireContext): RouteCall | GuardFailure;
  usage(): UsageReader;
}
const PREFIX = "/v1/product/";
export const PRODUCT_WIRES: readonly ProductWire[] = Object.freeze([
  { id: "openai_chat", provider: "openai", priced: "openai", label: "Product OpenAI", path: `${PREFIX}openai/v1/chat/completions`, queries: [""],
    guard: (bytes, headers, c) => guardOpenAi(bytes, headers, c.modelLimits, { provider: "openai", product: {} }), usage: () => new OpenAiUsageCollector("openai") },
  { id: "openai_responses", provider: "openai", priced: "openai", label: "Product OpenAI", path: `${PREFIX}openai/v1/responses`, queries: [""],
    guard: (bytes, headers, c) => guardOpenAiResponses(bytes, headers, c.modelLimits), usage: () => new OpenAiResponsesUsageCollector() },
  { id: "openrouter_chat", provider: "openrouter", priced: "openrouter", label: "Product OpenRouter", path: `${PREFIX}openrouter/api/v1/chat/completions`, queries: [""],
    guard: (bytes, headers, c) => guardOpenAi(bytes, headers, c.modelLimits, { provider: "openrouter", product: { ...(c.openRouter === undefined ? {} : { openRouter: c.openRouter }) } }), usage: () => new OpenAiUsageCollector("openrouter") },
  // The Anthropic SDK's beta client adds `?beta=true` (as on the agent route): that one query and none other.
  { id: "anthropic_messages", provider: "anthropic", priced: "anthropic", label: "Product Anthropic", path: `${PREFIX}anthropic/v1/messages`, queries: ["", "beta=true"],
    guard: (bytes, headers, c) => guardRequest(bytes, headers, [], c.modelLimits, { product: true }), usage: () => new UsageCollector() },
]);
/** The wire a request path and query name, among the wires this route mounts. */
export function productWireOf(path: string, query: string, mounted: ReadonlySet<ProductWireId>): ProductWire | undefined {
  const wire = PRODUCT_WIRES.find((w) => w.path === path && w.queries.includes(query));
  return wire !== undefined && mounted.has(wire.id) ? wire : undefined;
}
/** The transports a route needs, one per wire provider; a wire whose transport (and for OpenRouter its list) is not given is not mounted. */
export interface ProductWireTransports { openai?: ProviderTransport; openrouter?: ProviderTransport; anthropic?: ProviderTransport }
export function mountedWires(transports: ProductWireTransports, openRouter: OpenRouterRows | undefined): ReadonlySet<ProductWireId> {
  return new Set(PRODUCT_WIRES.filter((w) => transports[w.provider] !== undefined && (w.provider !== "openrouter" || openRouter !== undefined)).map((w) => w.id));
}
