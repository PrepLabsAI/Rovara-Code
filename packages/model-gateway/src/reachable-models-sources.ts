// The five source adapters of the reachable-models refresh (C-DISCOVER). Each is a closure over ONE company's own credential (its key, its Rovara role session, its endpoint account) handed in as a port, so nothing here
// can read another company's or Rovara's own: the ports are made in process.ts per request from `LearningKeySource.keyFor` / `ByoBedrock.connection` for the company in the signed token.
//
// Prices come from the model's own list (the gateway's price source for a key provider and for Bedrock; OpenRouter's list and its endpoints; the endpoint ladder), never from a guess: a model with no price is a row with
// none, and the proposal drops it. Nothing here logs.
import type { ReachableModel, ReachablePrices, PriceBasis, ReachableSource } from "@preplabsai/rovara-gateway-client/reachable-models";
import type { Price, PriceSource, ResolvedPrice } from "./price.js";
import { gatewayDisplayName } from "./model-display-name.js";
import type { OpenRouterPolicy } from "./openrouter-policy.js";
import { sameModelKey } from "./model-catalog-discovery.js";
import { BEDROCK_MODEL_ACCESS_WORDS } from "./bedrock-byo-sessions.js";
import { probeRequest } from "./model-catalog-probe.js";
import type { BedrockControl, JsonAnswer } from "./model-catalog-ports.js";
import { CatalogCallError } from "./model-catalog-ports.js";
import { anthropicReachable, bedrockAccessOf, bedrockCandidates, bedrockReachable, endpointReachable, openAiReachable, openRouterEndpointFacts, openRouterReachable, type BedrockAccess } from "./reachable-models-parse.js";
import { SourceFailure, type SourceAdapter, type SourceRead } from "./reachable-models-refresh.js";
import { ANTHROPIC_KEY_AGENT_MODELS, OPENAI_KEY_AGENT_MODELS } from "./offered-models.js";
import { resolveEndpointPrice, servedKey, type GatewayModels } from "./endpoint-prices.js";
import type { EndpointModel } from "@preplabsai/rovara-gateway-client/endpoint-connection";
import { record } from "./model-gateway-token.js";

const BASE = (price: Price | ResolvedPrice, basis: PriceBasis): ReachablePrices | undefined => {
  if ((price as { operatorReview?: true }).operatorReview === true) return undefined;
  const whole = (v: number | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 1_000_000_000_000;
  if (!whole(price.inputMicrosPerMTok) || !whole(price.outputMicrosPerMTok)) return undefined;
  const write = price.cacheWrite5mMicrosPerMTok ?? price.cacheWriteMicrosPerMTok;
  return { inputMicrosPerMTok: price.inputMicrosPerMTok, outputMicrosPerMTok: price.outputMicrosPerMTok, basis,
    ...(whole(price.cacheReadMicrosPerMTok) ? { cacheReadMicrosPerMTok: price.cacheReadMicrosPerMTok } : {}), ...(whole(write) ? { cacheWriteMicrosPerMTok: write } : {}) };
};
/** A model's price from the gateway's own price source (the list price of that provider's row), or none. A source that throws or does not know the model gives none. */
async function priced(prices: Pick<PriceSource, "priceFor"> | undefined, provider: string, rows: ReachableModel[]): Promise<ReachableModel[]> {
  if (prices === undefined) return rows;
  return Promise.all(rows.map(async (m) => {
    if (m.prices !== undefined) return m;
    let price: Price | undefined;
    try { price = await prices.priceFor(provider, m.id); } catch { price = undefined; }
    const found = price === undefined ? undefined : BASE(price, "list");
    return found === undefined ? m : { ...m, prices: found };
  }));
}
const ready = (rows: readonly ReachableModel[]): SourceRead => (rows.length === 0 ? { models: [], state: "needs_attention", reason: "no_models" } : { models: [...rows], state: "ok" });

type Send = (body: Buffer, path?: string) => Promise<JsonAnswer>;
const keyProbe = (source: "openai" | "anthropic", send: Send): NonNullable<SourceAdapter["probe"]> => ({
  request: (m) => probeRequest(source, { name: m.name, id: m.id }, undefined, "structured"),
  send: (_m, request) => send(request.body, request.path),
});

// ---- Key providers ---------------------------------------------------------------------------------------------------------------
/** A list the provider refused with 403 (a restricted key without the right to read Models); a 401 is a key the provider did not accept, which is another word. */
const listForbidden = (error: unknown): boolean => error instanceof CatalogCallError && error.reason === "access_denied" && error.detail === "http 403";
/**
 * What Rovara offers for a provider whose key cannot list models: the models it already knows for that provider (its own catalog), each with its access not yet known, so the real check of each settles it.
 * The source says `key_cannot_list`, in its own words: the key is fine for calls, it just cannot read the list.
 */
async function catalogRead(source: "openai" | "anthropic", names: readonly string[], prices: Pick<PriceSource, "priceFor"> | undefined): Promise<SourceRead> {
  const rows = names.map((name): ReachableModel => ({
    source, name, id: name, identity: sameModelKey(name), displayName: gatewayDisplayName(name), maker: source, availability: { state: "unchecked" }, toolUse: "unchecked", structuredOutput: "unchecked",
  }));
  return { models: await priced(prices, source, rows), state: "needs_attention", reason: "key_cannot_list" };
}
export function openAiAdapter(ports: { list(): Promise<unknown>; chat: Send }, prices?: Pick<PriceSource, "priceFor">): SourceAdapter {
  return {
    source: "openai",
    async read() {
      let answer: unknown;
      try { answer = await ports.list(); } catch (error) { if (listForbidden(error)) return catalogRead("openai", OPENAI_KEY_AGENT_MODELS, prices); throw error; }
      return ready(await priced(prices, "openai", openAiReachable(answer)));
    },
    probe: keyProbe("openai", ports.chat),
  };
}
export function anthropicAdapter(ports: { list(): Promise<unknown>; messages: Send }, prices?: Pick<PriceSource, "priceFor">): SourceAdapter {
  return {
    source: "anthropic",
    async read() {
      let answer: unknown;
      try { answer = await ports.list(); } catch (error) { if (listForbidden(error)) return catalogRead("anthropic", ANTHROPIC_KEY_AGENT_MODELS, prices); throw error; }
      return ready(await priced(prices, "anthropic", anthropicReachable(answer)));
    },
    probe: keyProbe("anthropic", ports.messages),
  };
}

// ---- OpenRouter -------------------------------------------------------------------------------------------------------------------
/** The most models whose endpoints are read in one refresh (the dearest first: the proposal rule works from the dear end), and how many at once. */
export const OPENROUTER_ENDPOINT_READS_MAX = 24;
const OPENROUTER_ENDPOINT_PARALLEL = 4;
const higher = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
export function openRouterAdapter(ports: { user(): Promise<unknown>; endpoints(modelId: string): Promise<unknown>; chat: (body: Buffer) => Promise<JsonAnswer> }): SourceAdapter {
  let policies: ReadonlyMap<string, OpenRouterPolicy> = new Map();
  return {
    source: "openrouter",
    async read(nowMs, signal) {
      const made = openRouterReachable(await ports.user(), nowMs);
      policies = made.policies;
      const rows = [...made.models];
      // Endpoints of the dearest models: the dearest provider's price is what a call may be billed at; no endpoint at all means the company's settings leave this model with no provider.
      const order = rows.map((m, i) => ({ m, i })).filter(({ m }) => m.toolUse !== "failed").sort((a, b) => (b.m.prices!.outputMicrosPerMTok - a.m.prices!.outputMicrosPerMTok) || a.i - b.i).slice(0, OPENROUTER_ENDPOINT_READS_MAX);
      for (let at = 0; at < order.length; at += OPENROUTER_ENDPOINT_PARALLEL) {
        if (signal.aborted) break;
        await Promise.all(order.slice(at, at + OPENROUTER_ENDPOINT_PARALLEL).map(async ({ m, i }) => {
          let facts: ReturnType<typeof openRouterEndpointFacts>;
          try { facts = openRouterEndpointFacts(await ports.endpoints(m.id)); } catch { return; }
          if (facts === undefined) return;
          // An endpoint over the wire's price ceiling: the dearest endpoint is what a call may be billed at, so the model is left with no price (never checked, never proposed), not at the cheaper list price.
          if (facts.absurd === true) { const unpriced: ReachableModel = { ...m }; delete unpriced.prices; rows[i] = unpriced; return; }
          if (facts.endpoints === 0) { rows[i] = { ...m, availability: { state: "unavailable", reason: "provider_settings", message: `Your OpenRouter settings leave no provider for ${m.displayName ?? m.name}. Change them at openrouter.ai, or choose another model.` } }; return; }
          const dearest = facts.prices;
          const prices: ReachablePrices = dearest === undefined ? m.prices! : {
            inputMicrosPerMTok: Math.max(m.prices!.inputMicrosPerMTok, dearest.inputMicrosPerMTok), outputMicrosPerMTok: Math.max(m.prices!.outputMicrosPerMTok, dearest.outputMicrosPerMTok), basis: "endpoint_dearest",
            ...(higher(m.prices!.cacheReadMicrosPerMTok, dearest.cacheReadMicrosPerMTok) === undefined ? {} : { cacheReadMicrosPerMTok: higher(m.prices!.cacheReadMicrosPerMTok, dearest.cacheReadMicrosPerMTok)! }),
            ...(higher(m.prices!.cacheWriteMicrosPerMTok, dearest.cacheWriteMicrosPerMTok) === undefined ? {} : { cacheWriteMicrosPerMTok: higher(m.prices!.cacheWriteMicrosPerMTok, dearest.cacheWriteMicrosPerMTok)! }),
          };
          rows[i] = { ...m, prices, ...(facts.tools || m.toolUse !== "unchecked" ? {} : { toolUse: "failed" as const }) };
        }));
      }
      return ready(rows);
    },
    probe: {
      request: (m) => probeRequest("openrouter", { name: m.name, id: m.id }, policies.get(m.id), "structured"),
      send: (_m, request) => ports.chat(request.body),
    },
  };
}

// ---- Bedrock ----------------------------------------------------------------------------------------------------------------------
export interface BedrockPortsForCompany {
  region: string; allowGlobal: boolean;
  /** The ids the company's role allows (its connection's models and product models), each with the agent name the connection gives it. */
  roleIds: ReadonlyMap<string, string>;
  control: BedrockControl;
  /** GetFoundationModelAvailability for one foundation model. */
  availability(foundationId: string): Promise<unknown>;
  /** One signed bedrock-runtime POST. */
  invoke(path: string, body: Buffer): Promise<JsonAnswer>;
}
const PARALLEL_AVAILABILITY = 6;
/** Bedrock's words for an account rule that stops a call (read only to classify; never stored). */
const BEDROCK_ACCOUNT_RULE_WORDS = /explicit deny|service control polic|permissions? boundary|not authorized to perform|no identity-based policy|no resource-based policy/iu;
/** The role's own list as rows, for a role that cannot list the account's models (made before the lists existed): each model it allows, its access not yet known (a check settles it). */
function roleRows(ports: BedrockPortsForCompany): ReachableModel[] {
  return [...ports.roleIds].map(([id, name]): ReachableModel => ({
    source: "bedrock", name, id, identity: sameModelKey(id), displayName: gatewayDisplayName(id), availability: { state: "unchecked" }, toolUse: "unchecked", structuredOutput: "unchecked",
    ...(/^(?:us|eu|apac|jp|au|ca|global)\./u.test(id) ? { routing: id.slice(0, id.indexOf(".")) } : {}),
  }));
}
export function bedrockAdapter(ports: BedrockPortsForCompany, prices?: Pick<PriceSource, "priceFor">): SourceAdapter {
  return {
    source: "bedrock",
    async read(_nowMs, signal) {
      let modelsAnswer: unknown; let profilesAnswer: unknown;
      try { [modelsAnswer, profilesAnswer] = await Promise.all([ports.control.models(), ports.control.profiles()]); } catch (error) {
        // A role made before the lists existed: it keeps working for calls; its own list stands in, and the company is told to update the role.
        if (error instanceof CatalogCallError && error.reason === "access_denied") return { models: await priced(prices, "bedrock", roleRows(ports)), state: "needs_attention", reason: "role_needs_update", region: ports.region };
        throw error;
      }
      const candidates = bedrockCandidates(modelsAnswer, profilesAnswer, ports.region, ports.allowGlobal, ports.roleIds);
      const access = new Map<string, BedrockAccess>(); let denied = 0;
      for (let at = 0; at < candidates.length; at += PARALLEL_AVAILABILITY) {
        // Out of time: the rows would be half checked and look whole, so the source says it did not answer and keeps its last list.
        if (signal.aborted) throw new SourceFailure("list_unavailable", false);
        await Promise.all(candidates.slice(at, at + PARALLEL_AVAILABILITY).map(async (c) => {
          try { access.set(c.foundationId, bedrockAccessOf(await ports.availability(c.foundationId))); } catch (error) {
            if (error instanceof CatalogCallError && error.reason === "access_denied") denied++;
            else if (error instanceof CatalogCallError && error.reason === "refused" && error.detail === "http 404") access.set(c.foundationId, { ready: false, reason: "not_in_region" });
          }
        }));
      }
      if (signal.aborted) throw new SourceFailure("list_unavailable", false);
      const rows = bedrockReachable({ candidates, access, roleIds: ports.roleIds, region: ports.region });
      const priced1 = await priced(prices, "bedrock", rows);
      if (priced1.length === 0) return { models: [], state: "needs_attention", reason: "no_models", region: ports.region };
      // The availability call is its own permission: a role that lists but cannot check access still works, and is told to update.
      // Nothing says these models are open in the account, so none is called ready until a real call settles it.
      if (denied > 0 && denied === candidates.length) return { models: priced1.map((m) => (m.availability.state === "ready" ? { ...m, availability: { state: "unchecked" as const } } : m)), state: "needs_attention", reason: "role_needs_update", region: ports.region };
      return { models: priced1, state: "ok", region: ports.region };
    },
    probe: {
      request: (m) => probeRequest("rovara", { name: m.name, id: m.id }, undefined, "structured"),
      send: (_m, request) => ports.invoke(request.path!, request.body),
      // AWS words a model that is not switched on as an access error: that is the company's step in the model catalog. Its own words for a rule that stops the call (an explicit deny, a service control policy, a
      // permissions boundary, a role without the action) are the account's rules. A 404 is a model or profile this Region does not serve. A 403 with none of those words (an expired or unrecognised session, a
      // signature AWS did not accept) says nothing about the model or the account's rules: it is the session.
      refusedReason: (_m, answer) => {
        const words = JSON.stringify(record(answer.json) ?? {});
        if (answer.status === 404) return "not_in_region";
        if (BEDROCK_MODEL_ACCESS_WORDS.test(words)) return "not_switched_on";
        return BEDROCK_ACCOUNT_RULE_WORDS.test(words) ? "blocked_by_account" : "session_problem";
      },
    },
  };
}

// ---- The company's own endpoint -----------------------------------------------------------------------------------------------------
export interface EndpointPortsForCompany {
  models: readonly EndpointModel[];
  /** The endpoint's own model list (names, and prices when it lists them), read through the address guard; undefined when it cannot be read. */
  list(): Promise<GatewayModels | undefined>;
  /** The price source and ceiling the endpoint price ladder uses. */
  prices?: PriceSource;
  ceiling?: number;
}
export function endpointAdapter(ports: EndpointPortsForCompany): SourceAdapter {
  return {
    source: "endpoint",
    async read() {
      let gateway: GatewayModels | undefined;
      try { gateway = await ports.list(); } catch { gateway = undefined; }
      const registered = await Promise.all(ports.models.map(async (m) => {
        const row = gateway?.get(servedKey(m.name));
        const { price, source } = await resolveEndpointPrice(ports.prices, ports.ceiling, { name: m.name, ...(m.price === undefined ? {} : { typed: m.price }), ...(m.catalog === undefined ? {} : { catalog: m.catalog }), ...(m.confirm === undefined ? {} : { confirm: m.confirm }), ...(row === undefined ? {} : { gateway: row }) });
        // An estimated price (no source knew the model) is the cautious rate, not a price: none is shown.
        const basis: PriceBasis = source === "typed" ? "typed" : source === "gateway" ? "gateway" : "list";
        const prices = source === "unknown" ? undefined : BASE(price, basis);
        return { name: m.name, ...(prices === undefined ? {} : { prices }), ...(row?.maxOutputTokens === undefined ? {} : { maxOutputTokens: row.maxOutputTokens }) };
      }));
      const rows = endpointReachable({ registered, listed: gateway === undefined ? undefined : new Set(gateway.keys()) });
      return ready(rows);
    },
  };
}

/**
 * A source that IS connected but could not be opened just now (the key store or the Bedrock connection did not answer): it says it did not answer, so the refresh keeps that source's last rows. Leaving it out
 * would read as "disconnected" and wipe them.
 */
export const unreadableSource = (source: ReachableSource): SourceAdapter => ({ source, read: async () => { throw new SourceFailure("list_unavailable", false); } });

/** Throws the fixed failure an adapter's caller reads (used by process.ts when a source's credential is gone between the connected check and the read). */
export const sourceGone = (reason: "key_refused" | "role_refused"): SourceFailure => new SourceFailure(reason, true);
