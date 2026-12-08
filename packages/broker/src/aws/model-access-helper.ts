// The helper function's logic (BrokerModelAccess, entry broker-model-access.ts). It runs as the broker's own role, because only that role may sign for the model gateway, so what it answers is the whole of what the
// dispatcher's invoke permission reaches. It therefore accepts ONLY the events of MODEL_ACCESS_SOURCES, each in its own strict shape, and answers anything else with a 400 before reading, signing or writing. It never calls the
// broker's router or HTTP adapter, reads no `requestContext` or claims, and has no Slack, GitHub or admin path.
import type { DocumentStore, InvocationModelRoute, OrgId } from "@agentx/contracts";
import { MODEL_ACCESS_SOURCES, modelCheckRefreshCompanyOf, type ModelAccessSource } from "./model-check-refresh.js";
import { companyEngineModelRoute, type EngineModelOfferedReader } from "../core-host/company-engine-model.js";
import { createOfferedModelsView, type OfferedModelsReader } from "../core-host/gateway-model-selection.js";
import { gatewayModelAccessFromEnvironment, gatewayModelRoute, taskTokensFromEnvironment } from "../core-host/gateway-model-access.js";
import type { TaskKeyTokens } from "../core-host/offered-models-http.js";
import { hostedSourcePinFromEnvironment, withSourcePin } from "../core-host/gateway-source-pin.js";
import { adminOfferedModelsFromEnvironment, offeredModelsReaderFromEnvironment } from "../core-host/offered-models-http.js";
import { publishAgentModelChoice } from "../core-host/stored-agent-model-choice.js";
import { nextCallReaderFromEnvironment } from "../core-host/next-call-bound.js";
import { answerNextCallBound, nextCallBoundEventOf, type NextCallBoundDeps } from "./next-call-bound-request.js";
import { answerEndpointHosts, endpointHostsEventOf, type EndpointHostsDeps } from "./endpoint-hosts-request.js";
import { answerCompanyTaskCap, companyTaskCapEventOf, type CompanyTaskCapDeps } from "./company-task-cap-request.js";
import { endpointHostsReader } from "../core-host/endpoint-hosts-http.js";
import { companyTaskFiguresStrictReader } from "../core-host/company-task-cap-read.js";
import { readGatewayUrl } from "../core-host/gateway-model-access.js";

export interface ModelAccessAnswer { statusCode: number; body: string }
/** One source's handler: gets the event only after the allowlist passed; returns the answer's body, or throws (answered as a 500 with fixed words). A source with none is "not wired". */
export type ModelAccessHandlers = { [S in ModelAccessSource]?: (event: unknown) => Promise<Record<string, unknown>> };

const answer = (statusCode: number, body: Record<string, unknown>): ModelAccessAnswer => ({ statusCode, body: JSON.stringify(body) });

/** The helper function's handler over its handlers. Anything outside the allowlist is a 400 whatever else the event carries. */
export function createModelAccessHandler(handlers: ModelAccessHandlers): (event: unknown) => Promise<ModelAccessAnswer> {
  return async (event) => {
    const source = event !== null && typeof event === "object" && !Array.isArray(event) ? (event as { source?: unknown }).source : undefined;
    if (typeof source !== "string" || !(MODEL_ACCESS_SOURCES as readonly string[]).includes(source)) return answer(400, { error: "unsupported_event" });
    const handler = handlers[source as ModelAccessSource];
    if (handler === undefined) return answer(400, { error: "not_wired" });
    try { return answer(200, await handler(event)); } catch (error) {
      return error instanceof RefusedEvent ? answer(400, { error: "unsupported_event" }) : answer(500, { error: "failed" });
    }
  };
}

/** The event is not the exact shape its source names (an extra key, a missing or malformed company). */
export class RefusedEvent extends Error {}

/** The model-check refresh event: exactly `{ source, companyId }` (anything else is refused, never acted on); then `republish` for that company. */
export function modelCheckRefreshHandler(republish: (companyId: OrgId) => Promise<void>): (event: unknown) => Promise<Record<string, unknown>> {
  return async (event) => {
    const companyId = modelCheckRefreshCompanyOf(event);
    if (companyId === undefined) throw new RefusedEvent();
    await republish(companyId);
    return { refreshed: true };
  };
}

/**
 * Publishes the company's validated model choice again, exactly as the broker does before a handoff (`publishAgentModelChoice`): the company's list read now through the given reader, the install default as the broker
 * names it (the company's own engine model, else the gateway's agent model), the same validation and the same revision-fenced write. Throws when any part fails, and writes nothing then.
 */
export async function publishFreshModelCheck(input: { store: Pick<DocumentStore, "get" | "put" | "transact">; companyId: OrgId; reader: OfferedModelsReader; engineOffered?: EngineModelOfferedReader | undefined; install: { route(): Promise<InvocationModelRoute | undefined> }; now: () => number }): Promise<void> {
  const modelAccess = companyEngineModelRoute({ store: input.store, companyId: input.companyId, offered: input.engineOffered, install: input.install, now: input.now });
  const declared = await modelAccess.route();
  if (declared === undefined) throw new Error("no default model");
  const models = await createOfferedModelsView({ reader: input.reader, companyId: input.companyId, now: input.now }).list();
  await publishAgentModelChoice({ store: input.store, companyId: input.companyId, offered: { version: 1, models }, defaultModel: declared.alias, now: input.now });
}

/**
 * SOURCE-PIN (#1954 on #1963 and #1964): this function's readers of the gateway (the offered list the republish reads, the rate quote of the next-call bound) take their tokens through the pin reader, like every other Code-side
 * reader, so a pinned company's list and bound cover only the sources its "Use AI from" choice allows. `log` is the helper's own fixed-words sink: a refusal writes `{ event: "source_pin_refused", companyId, reason }` (no error text), as the broker's does. The reader is over the company's policy row in the given store; a pin that cannot be read refuses (the republish fails, the bound is unknown).
 */
function pinnedTokensFromEnvironment(env: NodeJS.ProcessEnv, store: () => Pick<DocumentStore, "get">, kms: () => Parameters<typeof taskTokensFromEnvironment>[1], log?: (entry: Record<string, unknown>) => void): () => TaskKeyTokens | undefined {
  const pin = hostedSourcePinFromEnvironment(env, { store: async () => store(), ...(log === undefined ? {} : { log }) });
  return withSourcePin(() => taskTokensFromEnvironment(env, kms()), pin);
}

/** The deployed republish: the broker's own readers and signing, built from the function's environment (the task key, the issuer, the gateway). Throws when the gateway or the signer is not set up. */
export function republisherFromEnvironment(input: { env: NodeJS.ProcessEnv; store: Pick<DocumentStore, "get" | "put" | "transact">; kms: Parameters<typeof taskTokensFromEnvironment>[1]; now: () => number; log?: ((entry: Record<string, unknown>) => void) | undefined }): (companyId: OrgId) => Promise<void> {
  const tokens = pinnedTokensFromEnvironment(input.env, () => input.store, () => input.kms, input.log);
  return async (companyId) => {
    const settings = gatewayModelAccessFromEnvironment(input.env);
    const reader = offeredModelsReaderFromEnvironment(input.env, tokens);
    if (settings === undefined || reader === undefined) throw new Error("the model gateway is not set up here");
    await publishFreshModelCheck({ store: input.store, companyId, reader, engineOffered: adminOfferedModelsFromEnvironment(input.env, tokens), install: gatewayModelRoute(settings), now: input.now });
  };
}

/** The next-call bound event: exactly `{ source, companyId, taskId, project? }` (anything else is refused, never acted on); then the broker's own answer (known, or unknown with a fixed reason). */
export function nextCallBoundHandler(deps: NextCallBoundDeps): (event: unknown) => Promise<Record<string, unknown>> {
  return async (event) => {
    if (nextCallBoundEventOf(event) === undefined) throw new RefusedEvent();
    return { ...await answerNextCallBound(event, deps) };
  };
}

/**
 * The deployed next-call answer: the company's rows are read from the State table through the given store, and the bound is the broker's own reader over it (the gateway's rate quotes signed with the task key, the company's
 * engine model route), so the function's environment is the republish's (the store and the KMS client are built only when an event has passed the allowlist and its strict shape): STATE_TABLE_NAME, the gateway settings (AGENTX_SETTINGS), TASK_TOKEN_KEY_ARN and DEVELOPER_TOKEN_ISSUER. One reader is kept (its one-minute memo too).
 */
export function nextCallBoundDepsFromEnvironment(input: { env: NodeJS.ProcessEnv; store: () => Pick<DocumentStore, "get" | "put" | "transact" | "query">; kms: () => Parameters<typeof taskTokensFromEnvironment>[1]; now: () => number; log?: ((entry: Record<string, unknown>) => void) | undefined }): NextCallBoundDeps {
  let reader: ReturnType<typeof nextCallReaderFromEnvironment>;
  return {
    store: async () => input.store(),
    reader: (store) => {
      if (reader !== undefined) return reader;
      const tokens = pinnedTokensFromEnvironment(input.env, input.store, input.kms, input.log);
      return (reader = nextCallReaderFromEnvironment(input.env, tokens, store as DocumentStore, () => new Date(input.now()), adminOfferedModelsFromEnvironment(input.env, tokens)));
    },
  };
}

/** The endpoint-hosts event: exactly `{ source, companyId, project }` (anything else is refused, never acted on); then the host names the gateway gave (known), or unknown with a fixed reason. */
export function endpointHostsHandler(deps: EndpointHostsDeps): (event: unknown) => Promise<Record<string, unknown>> {
  return async (event) => {
    if (endpointHostsEventOf(event) === undefined) throw new RefusedEvent();
    return { ...await answerEndpointHosts(event, deps) };
  };
}

/**
 * The deployed host reader: the gateway's address and the task key (signed by the broker's role), the function's own four environment values; none where either is not set up (unknown). SOURCE-PIN (#1954): the tokens are taken
 * through the pin reader like every reader of this function (this call picks no source, so the claim is not added to it; a reader that cannot be built from the pin is never used unpinned). The KMS client is built only for an event that passed the allowlist.
 */
export function endpointHostsDepsFromEnvironment(input: { env: NodeJS.ProcessEnv; store: () => Pick<DocumentStore, "get">; kms: () => Parameters<typeof taskTokensFromEnvironment>[1]; log?: ((entry: Record<string, unknown>) => void) | undefined }): EndpointHostsDeps {
  const tokens = pinnedTokensFromEnvironment(input.env, input.store, input.kms, input.log);
  return {
    reader: (companyId) => {
      const gatewayUrl = readGatewayUrl(input.env);
      const signing = typeof gatewayUrl === "string" ? tokens() : undefined;
      return typeof gatewayUrl === "string" && signing !== undefined ? endpointHostsReader({ gatewayUrl, ...signing }, companyId) : undefined;
    },
  };
}

/** The company-task-cap event: exactly `{ source, companyId, taskId, project? }` (anything else is refused, never acted on); then the gateway's figures for the task's own project (known), or unknown with a fixed reason. */
export function companyTaskCapHandler(deps: CompanyTaskCapDeps): (event: unknown) => Promise<Record<string, unknown>> {
  return async (event) => {
    if (companyTaskCapEventOf(event) === undefined) throw new RefusedEvent();
    return { ...await answerCompanyTaskCap(event, deps) };
  };
}

/** The deployed company-budget answer: the company's task rows from the State table, the figures from the gateway over the task key (the STRICT reader: a read that fails is unknown, never "no cap"). Tokens go through the pin reader (SOURCE-PIN, #1954) like every reader of this function. */
export function companyTaskCapDepsFromEnvironment(input: { env: NodeJS.ProcessEnv; store: () => Pick<DocumentStore, "get">; kms: () => Parameters<typeof taskTokensFromEnvironment>[1]; log?: ((entry: Record<string, unknown>) => void) | undefined }): CompanyTaskCapDeps {
  const tokens = pinnedTokensFromEnvironment(input.env, input.store, input.kms, input.log);
  let reader: ReturnType<typeof companyTaskFiguresStrictReader> | undefined;
  return {
    store: async () => input.store(),
    figures: () => {
      const gatewayUrl = readGatewayUrl(input.env);
      const signing = typeof gatewayUrl === "string" ? tokens() : undefined;
      return typeof gatewayUrl === "string" && signing !== undefined ? (reader ??= companyTaskFiguresStrictReader({ gatewayUrl, ...signing })) : undefined;
    },
  };
}
