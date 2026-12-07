// Where the company's own credentials meet the reachable-models refresh (C-DISCOVER): one function, called by process.ts, that turns "which sources has THIS company connected" into adapters whose ports hold only that company's
// key, Rovara role session or endpoint account. A key is fetched when a call needs it (never copied into a snapshot, a log or a field), the Rovara role session is the broker role assuming the company's role with the company's
// external id (bedrock-byo-sessions.ts), and the endpoint is read through the same address guard as a call. Nothing here logs.
import type { CredentialSource } from "./aws.js";
import type { ByoBedrock } from "./agent-ai.js";
import { endpointTarget } from "./endpoint-guard.js";
import { getEndpointJson, parseEndpointConnect } from "./endpoint-source.js";
import { readGatewayModels } from "./endpoint-prices.js";
import type { LearningKeySource } from "./learning-route.js";
import { anthropicMessages, anthropicModels, bedrockAvailability, bedrockControl, bedrockRuntimePost, jsonFetcher, openAiChat, openAiModels, openRouterChat, openRouterModelEndpoints, openRouterUserModels, type JsonFetch } from "./model-catalog-ports.js";
import type { PriceSource } from "./price.js";
import { anthropicAdapter, bedrockAdapter, endpointAdapter, openAiAdapter, openRouterAdapter, unreadableSource } from "./reachable-models-sources.js";
import { SourceFailure, type SourceAdapter } from "./reachable-models-refresh.js";

export interface ReachableWiringInput {
  keys: LearningKeySource;
  /** The company's own Bedrock, when the install has it. */
  byo?: Pick<ByoBedrock, "connection" | "sessions">;
  prices?: PriceSource;
  fetchFn?: typeof fetch;
  http?: JsonFetch;
  now?: () => number;
  /** The price ceiling the endpoint ladder uses for a model nothing knows (default: its own). */
  ceiling?: number;
}
/** The key of one provider for one company, or the fixed failure a refused credential is. */
const keyOf = (keys: LearningKeySource, iss: string, cid: string, provider: "openai" | "anthropic" | "openrouter"): (() => Promise<string>) => async () => {
  const key = await keys.keyFor(iss, cid, provider);
  if (key === undefined) throw new SourceFailure("key_refused", true);
  return key;
};

/**
 * The adapters for the sources this company has connected now. A source the store says is NOT connected is left out (the snapshot then holds none of its models). A source that could not be looked up just now (the key
 * store or the Bedrock connection threw) is neither: it is an adapter that says it did not answer, so the refresh keeps that source's last rows instead of wiping them. Nothing is thrown for either.
 */
export function reachableAdapters(input: ReachableWiringInput): (iss: string, cid: string) => Promise<SourceAdapter[]> {
  const http = input.http ?? jsonFetcher(input.fetchFn);
  return async (iss, cid) => {
    const out: SourceAdapter[] = [];
    // `unknown`: the key store did not answer.
    const connected = async (provider: "openai" | "anthropic" | "openrouter" | "endpoint"): Promise<boolean | "unknown"> => { try { return await input.keys.connected(iss, cid, provider); } catch { return "unknown"; } };
    const [openai, anthropic, openrouter, endpoint] = await Promise.all([connected("openai"), connected("anthropic"), connected("openrouter"), connected("endpoint")]);
    for (const [source, state] of [["openai", openai], ["anthropic", anthropic], ["openrouter", openrouter], ["endpoint", endpoint]] as const) if (state === "unknown") out.push(unreadableSource(source));
    if (openai === true) { const ports = { http, key: keyOf(input.keys, iss, cid, "openai") }; out.push(openAiAdapter({ list: openAiModels(ports), chat: openAiChat(ports) }, input.prices)); }
    if (anthropic === true) { const ports = { http, key: keyOf(input.keys, iss, cid, "anthropic") }; out.push(anthropicAdapter({ list: anthropicModels(ports), messages: anthropicMessages(ports) }, input.prices)); }
    if (openrouter === true) { const ports = { http, key: keyOf(input.keys, iss, cid, "openrouter") }; out.push(openRouterAdapter({ user: openRouterUserModels(ports), endpoints: openRouterModelEndpoints(ports), chat: openRouterChat(ports) })); }
    if (endpoint === true) { const adapter = await endpointAdapterOf(input, iss, cid); if (adapter !== undefined) out.push(adapter); }
    if (input.byo !== undefined) { const adapter = await bedrockAdapterOf(input, input.byo, http, iss, cid); if (adapter !== undefined) out.push(adapter); }
    return out;
  };
}

async function endpointAdapterOf(input: ReachableWiringInput, iss: string, cid: string): Promise<SourceAdapter | undefined> {
  let text: string | undefined;
  try { text = await input.keys.keyFor(iss, cid, "endpoint"); } catch { return unreadableSource("endpoint"); }
  const connection = text === undefined ? undefined : parseEndpointConnect(text, { project: false });
  // An address the agent route's own guard refuses offers nothing (the route would refuse it).
  const target = connection === undefined ? undefined : endpointTarget(connection.baseUrl);
  if (connection === undefined || target === undefined) return undefined;
  return endpointAdapter({
    models: connection.models,
    list: () => readGatewayModels(target.path, (path) => getEndpointJson(target, path, connection.key, AbortSignal.timeout(5_000), { company: cid })),
    ...(input.prices === undefined ? {} : { prices: input.prices }), ...(input.ceiling === undefined ? {} : { ceiling: input.ceiling }),
  });
}

async function bedrockAdapterOf(input: ReachableWiringInput, byo: NonNullable<ReachableWiringInput["byo"]>, http: JsonFetch, iss: string, cid: string): Promise<SourceAdapter | undefined> {
  let found: Awaited<ReturnType<ByoBedrock["connection"]>>;
  try { found = await byo.connection(iss, cid); } catch { return unreadableSource("bedrock"); }
  if (found === undefined) return undefined;
  const { row, connection } = found;
  // The company's own role, assumed as the company (the session name is the company id); a refusal is the fixed failure, never AWS's words.
  const credentials: CredentialSource = async () => {
    const got = await byo.sessions.credentials(row, connection);
    if (!got.ok) throw new SourceFailure(got.reason === "refused" ? "role_refused" : "list_unavailable", got.reason === "refused");
    return got.credentials;
  };
  const ports = { region: connection.region, credentials, http, ...(input.now === undefined ? {} : { now: input.now }) };
  // The role's own list: the agents' models (their names), never the product-only ids (the agents cannot call those).
  const roleIds = new Map(Object.entries(connection.models).map(([name, id]) => [id, name] as const));
  return bedrockAdapter({ region: connection.region, allowGlobal: connection.allowGlobal, roleIds, control: bedrockControl(ports), availability: bedrockAvailability(ports), invoke: bedrockRuntimePost(ports) }, input.prices);
}
