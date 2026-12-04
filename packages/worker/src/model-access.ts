// A task's model access (ruling R29): the proxy's address and a key minted for this task alone, from the
// control plane through the operation's callback capability. The worker holds no provider secret; the key
// stays in memory until shortly before it expires, is asked for once at a time, and is never logged.
import { MODEL_ACCESS_ADDRESS_CA_HEADER, type RateQuoteV1, type RunPrice, agentXError } from "@agentx/contracts";
import type { TaskCallLimit } from "@agentx/model-runtime";
import { parseModelAccess, refuseModelAccess } from "./cx-c/model-access-response.js";
import { acceptedRunPrice } from "./cx-c/run-price-ceiling.js";

/** Asked for again this long before the key OR the run price expires, so no request carries either about to lapse (the gateway aborts a call still running when the run price expires: INFRA-BETA-1202). */
export const MODEL_ACCESS_MARGIN_MS = 60_000;

export interface ModelAccess {
  runPrice?: RunPrice;
  /** The gateway's rate quote for this model and company's source (base rates, every band, both cache-write rates), sent beside the run price, for PRICING only (never signed into the token). Absent: an older broker. */
  rateQuote?: RateQuoteV1;
  /** The run price this run accepted (the first one, kept inside across renewals): what pricing uses when there is no quote. Absent: the answer had none. */
  acceptedRunPrice?: RunPrice;
  /** LIMIT-001: the limit the task is held to and what it had spent when this answer was given; every call is checked against it before it is made (model-runtime call-limit.ts). Absent: an older broker, or a run with no task. */
  taskLimit?: TaskCallLimit;
  baseUrl: string;
  /** #1690: the authority that issued `baseUrl`'s certificate, when the install issued it (the gateway's internal entrance): requests to that origin trust it alone. */
  caCertificate?: string;
  apiKey: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface ModelAccessSourceInput {
  controlPlaneUrl: string;
  /** The operation's callback capability, which grants this one request. */
  capability: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** DR5: the key slot of one design reviewer. The broker mints a key for that slot alone; without it the request is the operation's own key, as always. */
  slot?: string;
  /** Boot proxy used only when this answer has no usable address. */
  fallbackBaseUrl?: string;
  requiredPriceModel?: string;
  allowLocalHttp?: boolean;
}

/**
 * What the runtime needs of the proxy, without asking for a key: the proxy's origin (the worker's own configuration names it) and
 * the key as often as it is asked for. Nothing is minted until a request actually needs the proxy, so a ChatGPT-plan task whose
 * requests go direct to OpenAI never mints one unless its plan falls back to the proxy's models.
 */
export function lazyModelProxy(input: { baseUrl: string; source: () => Promise<ModelAccess> }): { baseUrl: string; apiKey: () => Promise<string>; runPrice: () => Promise<RunPrice | undefined>; taskLimit: () => Promise<TaskCallLimit | undefined>; gatewayPricing: () => Promise<{ rateQuote?: RateQuoteV1 | undefined; runPrice?: RunPrice | undefined }> } {
  let origin: URL | undefined;
  try { origin = new URL(input.baseUrl); } catch { origin = undefined; }
  if (origin === undefined || !/^https?:$/u.test(origin.protocol)) throw agentXError("CONFIG_INVALID", "the worker's model proxy address is not an http or https URL");
  return { baseUrl: input.baseUrl, runPrice: async () => (await input.source()).runPrice, taskLimit: async () => (await input.source()).taskLimit,
    gatewayPricing: async () => { const answer = await input.source(); return { rateQuote: answer.rateQuote, runPrice: answer.acceptedRunPrice === undefined ? answer.runPrice : { ...answer.acceptedRunPrice, expiresAt: Math.max(answer.acceptedRunPrice.expiresAt, answer.runPrice?.expiresAt ?? 0) } }; }, async apiKey(this: { baseUrl: string; caCertificate?: string }) {
    const answer = await input.source();
    // The runtime binds this method to a fresh request-local proxy object. URL and key are taken from ONE answer,
    // before returning either to the transport; simultaneous requests cannot overwrite each other's address.
    this.baseUrl = answer.baseUrl;
    // #1690: and the address's own certificate authority, from the same answer (an answer without one clears it: never another address's authority).
    if (answer.caCertificate === undefined) delete this.caCertificate;
    else this.caCertificate = answer.caCertificate;
    return answer.apiKey;
  } };
}

/** The current model access, fetched when there is none or it is about to expire; concurrent callers share one fetch. */
export function modelAccessSource(input: ModelAccessSourceInput): () => Promise<ModelAccess> {
  const transport = input.fetch ?? fetch;
  const now = input.now ?? Date.now;
  const url = `${input.controlPlaneUrl.replace(/\/$/u, "")}/v1/internal/model-access${input.slot === undefined ? "" : `?slot=${encodeURIComponent(input.slot)}`}`;
  let current: ModelAccess | undefined;
  let ceiling: RunPrice | undefined;
  let pending: Promise<ModelAccess> | undefined;
  return async () => {
    if (current !== undefined && Math.min(current.expiresAt, current.runPrice?.expiresAt ?? Infinity) - MODEL_ACCESS_MARGIN_MS > now()) return current;
    pending ??= (async () => {
      try {
        // #1690: this worker trusts an address's own certificate authority when the answer sends one (model-runtime pinned-origin-fetch.ts), so it may be told the gateway's internal entrance.
        const response = await transport(url, { method: "GET", headers: { "x-agentx-callback-capability": input.capability, [MODEL_ACCESS_ADDRESS_CA_HEADER]: "1" } });
        if (!response.ok) await refuseModelAccess(response, input.requiredPriceModel);
        const answer = parseModelAccess(await response.json().catch(() => undefined), input.fallbackBaseUrl, input.allowLocalHttp);
        ceiling = acceptedRunPrice(answer.runPrice, input.requiredPriceModel, ceiling, now);
        current = { ...answer, ...(ceiling === undefined ? {} : { acceptedRunPrice: ceiling }) };
        return current;
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  };
}
