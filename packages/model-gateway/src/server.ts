import { CUSTOMER_SOURCE_HELD_MESSAGE, CUSTOMER_SOURCE_STOP_MESSAGE } from "./source-stop.js";
import { customerSourceOverage } from "./charge-settlement.js";
import { initialCharge, finishCharge, type ChargeSource } from "./charge-producer.js";
import { fundingAllows, publicCompany, PUBLIC_ALLOWANCE, type PublicFunding } from "./public-funding.js";
import { ROVARA_AI_ALLOWANCE_USED_MESSAGE, ROVARA_AI_PAUSED, type RovaraAllowanceReader } from "./rovara-ai-stop.js";
import { taskFiguresOf } from "./limits.js";
import { withPriceRose } from "./price-rose-body.js";
import { chargeValue, type ChargeReceiptV1 } from "./charge-receipt.js";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openRouterAdmitted, openRouterAdmittedPolicy, openRouterDecimal, openRouterHold, openRouterPolicyOf, type OpenRouterPolicy, type OpenRouterRows } from "./openrouter-policy.js";
import { runPriceDenials, type RunPriceDenial } from "./run-price.js";
import { conservativePrice, isPriceDoubt, refusalIn, type DoubtCharge } from "./price-doubt.js";
import { pinnedOrder, pinnedLog, sourceNotAllowed, sourceAllowed, allowedSourcesOf } from "./source-pin.js";
import { AGENT_AI_SOURCES, agentSourceSwitchedOn, resolveAgentSource, type AgentAiSource, type ResolvedAgentSource, type AgentSourceVia, type AgentAiSourceReader, type ByoBedrock, type CompanyChatAi, type CompanyEndpointAi, type RovaraAi } from "./agent-ai.js";
import { endpointTarget, ENDPOINT_ADDRESS_REFUSED, type EndpointTarget } from "./endpoint-guard.js";
import { parseEndpointConnect, type CatalogEndpointConnection, type CatalogEndpointModel } from "./endpoint-source.js";
import { agentUpstreamRequest, OPENAI_AGENT_DEFAULT_MAX_OUTPUT_TOKENS, OPENAI_AGENT_MODEL, toChatCompletions, type OpenAiAgentProvider } from "./agent-openai.js";
import type { AwsCredentials } from "./aws.js";
import { BEDROCK_BYO_REGION } from "./bedrock-byo.js";
import { BEDROCK_MODEL_ACCESS_WORDS } from "./bedrock-byo-sessions.js";
import { chatDeniedWhy, notifyModelDenied, type ModelDenied } from "./model-denied.js";
import { ANTHROPIC_KEY_AGENT_MODELS, openAiKeySeeds } from "./offered-models.js";
import { retiredModelWords, type RetiredModelRow } from "@preplabsai/rovara-gateway-client/retired-models";
import { strictRefused, withoutStrict } from "./bedrock-tool-schema.js";
import { anthropicKeyCall, bedrockValidationReason, byoCall, byoServable, claudePricedAs, PROVIDER_ERROR, PROVIDER_REFUSED, rovaraChargeSource, rovaraGuard, rovaraProviderFailure } from "./rovara-ai-call.js";
export { BEDROCK_ANTHROPIC_VERSION, ROVARA_AI_FEATURE, ROVARA_AI_MODEL, ROVARA_AI_MODEL_NOT_ENABLED, ROVARA_AI_QUOTA, ROVARA_AI_UNAVAILABLE } from "./rovara-ai-call.js";
import { validCaps, withTaskLimit, type Caps, type CapsSource } from "./caps.js";
import type { EndedTasks } from "./ended.js";
import { estimateCall, estimateInputTokens, TOOL_INPUT_ALLOWANCE_TOKENS, type MediaEstimate } from "./estimate.js";
import type { MediaRates } from "./media-price.js";
import type { InlineImageBound } from "./inline-image.js";
import { guardRequest, MAX_BODY_BYTES, tooLarge, type GuardFailure, type ModelLimitsSource } from "./guard.js";
import { fitMicrosFor, isSourceStopRefusal, type BillLine, type Fit, type Meter, type MeterItem, type MeterScope, type Reservation, type ReserveResult } from "./meter.js";
import { LEARNING_PATH_PREFIX, LEARNING_STEP, type LearningKeySource, type LearningRouteFactory } from "./learning-route.js";
import { ANSWERS_PATH_PREFIX, ANSWERS_STEP } from "./answers-route.js";
import { isUpkeepCall, upkeepRefusal, withUpkeepCap, type UpkeepLimits } from "./upkeep-cap.js";
import { usageEstimated } from "./price-tiers.js";
import { dearerPrice, resolvePrice, UnknownPriceSource, type PriceKind, type PriceSource } from "./price.js";
import { unknownModelRate } from "@preplabsai/rovara-gateway-client/pricing";
import { gatewayCostBound } from "./gateway-cost.js";
import { resolveEndpointPrice, type EndpointPricing } from "./endpoint-prices.js";
import { AnswerScanner, addressEchoNeedles } from "./answer-scan.js";
import { AnswerBrokeError, CALL_HARD_CEILING_MS, callDurationMs, MAX_RESPONSE_BYTES, NotSentError, type ProviderKeys, type ProviderResponse, type ProviderTransport } from "./provider.js";
import { AUTH_ERROR, TASK_TOKEN_SECONDS, consumeReviewerGrant, type TaskClaims, type TaskTokenVerifier } from "./token.js";
import { closeReviewSession, REVIEW_SESSION_CLOSE_GRACE_MS, REVIEW_SESSION_SECONDS, type ReviewerGrantStore } from "./reviewer-grants.js";
import { hasUsage, settleAmount, validUsage } from "./reported-cost.js";
import { StreamTimes, type StreamTimingFields } from "./stream-timing.js";
import { cutCallMicros, failedCallPhase, FAILED_CALL_RECEIVED_BYTES_PER_TOKEN, mayReasonUnseen, providerErrorReason, firstEventTime, reasoningElapsedMs, type FailedCallCause, type FailedCallPhase, type ProviderErrorReason, type StreamProgress } from "./failed-call.js";
import type { ResolvedPrice } from "./price.js";
import type { CatalogLive } from "./model-catalog-view.js";
import type { AccessReason, CatalogSource, ProbeReason } from "./gateway-model-catalog.js";
import type { EstimatedSettlement } from "./meter.js";
import type { TokenUsage } from "./usage.js";
import { UsageCollector } from "./usage.js";
export interface GatewayRequest { method: string; url: string; headers: Readonly<Record<string, string | undefined>>; body: AsyncIterable<Uint8Array>; signal?: AbortSignal }
export interface GatewaySink { head(status: number, headers: Readonly<Record<string, string>>): void; write(bytes: Uint8Array): Promise<void>; end(): void; destroy(): void }
/**
 * The reason a call was refused (lead 4 TA12): the fixed refusal code and HTTP status, plus where it was refused. `cap` is the meter row whose cap was reached
 * (task, person, project, upkeep, company), `route` the route that answered and `payer` who pays for the call's AI (the source word, set once the company's choice
 * is read). Fixed words and numbers only: never a token, key, prompt, provider text, company or task id.
 */
export type RefusedLogReason = "bedrock_401" | "bedrock_403" | "bedrock_429" | "bedrock_other" | "upstream_validation" | "upstream_validation_tool_unions" | "upstream_validation_grammar" | "meter_busy" | RunPriceRefusedReason;
/**
 * Which run-price check refused a `run_price_authorization_required` call. Log only: the client's body, status and code never change. One fixed word per check
 * (a stable list: add, never rename): `signed_price_missing` the token carries no run price for a source that needs one; the `rovara_*`, `receipts_unavailable`
 * and `settlement_unavailable` rows are the hosted-purpose admission; `input_unbounded`, `media_unsupported`, `image_unbounded` the request shape;
 * `price_*` and `rate_above_ceiling` the price; `snapshot_mismatch`, `snapshot_version_mismatch`, `price_basis_missing`, `price_version_changed`,
 * `tariff_snapshot_changed` the price basis; `company_mismatch`, `model_mismatch`, `token_expired`, `provider_mismatch`, `source_mismatch`, `connection_changed`
 * the signed authorization against the admitted source; `cache_write_price_unknown` the cached-call rates.
 */
export type RunPriceRefusedReason = RunPriceDenial | "signed_price_missing" | "rovara_signed_price_missing" | "price_usage_estimated" | "receipts_unavailable" | "settlement_unavailable" | "input_unbounded" | "media_unsupported" | "image_unbounded" | "price_basis_missing" | "snapshot_mismatch" | "snapshot_version_mismatch" | "cache_write_price_unknown";
/**
 * `upstreamStatus` (Rovara-cloud#319): the provider's own HTTP status when the refusal is a provider's error answer (401, 404, 429, 400...),
 * so the log says why a call failed. Only the number is logged; the provider's body never is.
 */
export interface RefusedLog { event: "refused"; code: string; status: number; cap?: MeterItem; route?: "agent" | "product" | "learning" | "answers"; payer?: string; reason?: RefusedLogReason; upstreamStatus?: number; method?: string; path?: string; query?: boolean }
const REFUSAL_CODE = /^[a-z0-9_]{1,64}$/u;
/** A refusal code as it is logged: a fixed lower-case word, or "other" for anything else (a code never carries provider text). */
export const logCode = (code: string): string => REFUSAL_CODE.test(code) ? code : "other";
const PAYER = /^[a-z0-9_]{1,32}$/u;
export type GatewayLogEvent = { /** `customer_source_over_estimate` (B5-HOLDS): a bill over its hold (the fair estimate) but not over the call's ceiling; it latches no stop and is not counted by the settle-failure alarm. */ event: "customer_source_over_reservation" | "customer_source_over_estimate"; source: "bedrock_byo" | "openrouter"; company: string; costMicros: number; heldMicros: number; overageMicros: number; /** GATEWAY-LIMIT-1215 */ iss?: string; pid?: string; routeClass?: "product" | "agent" | "answers" | "learning"; stopId?: string; /** B5-HOLDS */ ceilingMicros?: number; latched?: boolean }
  | { event: "source_stop_refused"; iss: string; cid: string; pid: string; source: "bedrock_byo" | "openrouter"; routeClass: "product" | "agent" | "answers" | "learning"; stopClass: "product" | "agent" | "answers" | "learning" | "legacy"; stopPid?: string; stopId?: string; stoppedAt?: number; costMicros?: number; heldMicros?: number; overageMicros?: number } | { event: "openrouter_over_reservation"; costMicros: number; holdMicros: number; sourceId: string; failed?: true } | { event: "settled"; estimated: boolean; costMicros: number; appliedMaxOutputTokens: number; route?: "product" | "learning" | "answers"; /** B5-HOLDS, customer-paid calls only (own Bedrock, OpenRouter): the hold, the ceiling, the text size and the input tokens billed, so hold accuracy is one log query. */ payer?: "bedrock_byo" | "openrouter"; heldMicros?: number; ceilingMicros?: number; textBytes?: number; inputTokens?: number } & StreamTimingFields | { event: "overrun_busy"; company: string; cause?: "price_estimated" | "input_unbounded" | "prompt_cache" } | { event: "gateway_cost_clamped"; reportedMicros: number; boundMicros: number } | { event: "agent_source"; company: string; source: string; via: string } | { event: "answers_model_swapped"; company: string; from: string; to: string } | RefusedLog | { event: "provider_error"; reason?: ProviderErrorReason } | { event: "strict_tools_retried"; route: "agent"; payer?: string; upstreamStatus: number; retriedStatus?: number } | { event: "price_doubt_charged"; /** The fixed reason words, comma-separated (log fields are scalars). */ reasons: string; charge: DoubtCharge } | { event: "settle_failed" | "price_operator_review" | "product_key_refused" | "product_over_reservation" };
export interface GatewayDependencies {
  /** The live model catalog (model-catalog-view.ts): the own-key sources serve its offered models beyond their seeds, and an operator's hide wins. Absent: the seeds only, as before. */
  catalog?: Pick<CatalogLive, "keyModelServed"> & Partial<Pick<CatalogLive, "rovaraUnpriced" | "rovaraHidden" | "checkFailed" | "checkPassed" | "retiredAt" | "loaded">>;
  /** Notes which OpenRouter models companies use (model-catalog-store.ts DynamoModelUse): one of the two ways a model joins OpenRouter's catalog. Absent: not noted. */
  modelUse?: { note(source: "openrouter", name: string): Promise<boolean> };
  /** DEC 328: production always supplies the live install setting. Own sources never read it. */
  rovaraAiSetting?: { enabled(): Promise<boolean> };
  /**
   * AI-ALLOWANCE 1214: the company's one-time Rovara AI allowance, read before every call billed to the company by Rovara (a bill line charged "customer": the agent, answers and learning routes on Rovara's AI). A number joins the
   * call's caps as `rovaraAllowance` (the meter's lifetime row, in the same transaction as the other rows); no record: no allowance; a record that does not read, or a failed read: the call is refused before anything is held or sent.
   * Absent (standalone installs, older wiring): no allowance for anyone.
   */
  rovaraAllowance?: RovaraAllowanceReader;
  /** Required for public cohorts, even on customer-funded routes. */
  publicFunding?: PublicFunding | undefined;
  /** OpenRouter's live model list (openrouter-policy.ts): what an OpenRouter-key call is priced, held and admitted from. Absent: no OpenRouter model is served. */
  openRouter?: OpenRouterRows;
  runPriceReady?: () => number | undefined;
  /** Negotiated token-only receipts. The server supplies the actual saved source identity/revision; no inferred key identity. */
  chargeReceipts?: { source(claims: TaskClaims, model: string, resolved?: ChargeSource): ChargeSource | undefined };
  verifyToken: TaskTokenVerifier; ended: EndedTasks; meter: Meter; caps: CapsSource; prices?: PriceSource;
  metrics: { overrunBusy(issuer: string, company: string): void };
  modelLimits: ModelLimitsSource; now?: () => number;
  keys: ProviderKeys; transport: ProviderTransport; cautiousCeiling?: number; timeoutMs?: number;
  log: (event: GatewayLogEvent) => void;
  /**
   * DEC 254zzz41: the durable store of reviewer grants and of the review session each one opens (reviewer-grants.ts). Absent: a token carrying a `reviewer` grant is refused
   * (401) before anything is read, held or sent, so a gateway without it never serves a review call.
   */
  reviewerGrants?: ReviewerGrantStore;
  /** The product-AI route (calls made by the customer's tests with the project's own key). Absent: every product path is 404, as before. */
  product?: ProductRouteResolver;
  /** The learning route (DEC 226, learning-route.ts: lessons' calls on the company's own key). Absent: its path is 404. */
  learning?: LearningRouteFactory;
  /** The answers route (answers-route.ts: hosted Ask and smart Just answer on the company's own key). Absent: its path is 404. */
  answers?: LearningRouteFactory;
  /** Nightly upkeep's per-project monthly cap (upkeep-cap.ts). Absent: an upkeep-origin call is paused with no_budget. */
  upkeep?: UpkeepLimits;
  /**
   * DEC 236: the agent route on each company's OWN connected AI key (company-key mode), from the same sealed company-level store
   * the learning route reads. Set: `keys` (Rovara's install key) is never read for an agent call, a company with no usable key is
   * refused before anything is held (AGENT_KEY_MISSING), and the combined company cap applies as before. Absent: the install key.
   */
  agentKeys?: LearningKeySource;
  /**
   * DEC 240, only with `agentKeys` (company-key mode): each company's chosen agent AI source. A saved "rovara" sends the call to
   * Rovara's AI (`rovara`; refused when absent) and never reads the company's key; "anthropic_key" or no saved choice is DEC 236
   * exactly; "bedrock_byo" sends it to the company's OWN Bedrock through its own role (`byo`; refused when absent, DEC 238).
   * Absent: DEC 236 exactly.
   */
  agentAi?: {
    sources: AgentAiSourceReader; rovara?: RovaraAi; byo?: ByoBedrock;
    /** DEC 254t (A2): the company's own OpenAI / OpenRouter key through Chat Completions (agent-openai.ts). Absent: that source is refused (not offered). */
    openai?: CompanyChatAi; openrouter?: CompanyChatAi;
    /** DEC 254t (A3): the company's own OpenAI-compatible endpoint behind the SSRF guard. Absent: that source is refused (not offered). */
    endpoint?: CompanyEndpointAi;
    /**
     * DEC 254t: the company source kinds this install switched on (GATEWAY_AI_SOURCE_KINDS). A saved source whose kind is off is
     * refused at admission (AGENT_SOURCE_SWITCHED_OFF): nothing read, held or sent. Absent: none. Rovara's AI and the pre-switch
     * sources (agent-ai.ts PRE_SWITCH_AGENT_SOURCES) are not gated.
     */
    switchedOn?: ReadonlySet<string>;
    /** DEC 254zzz84(4): Rovara's AI models not enabled yet (GATEWAY_AGENT_MODELS_DISABLED). Read only to pass Rovara's AI over in a company's saved order. Absent: none. */
    rovaraDisabled?: ReadonlySet<string>;
    /**
     * C-DISCOVER: a call to one model on a company's OWN source was refused for that model (the key's project does not allow it, or AWS says the model is not switched on in the account). The company's reachable-models snapshot marks it
     * unavailable at once and refreshes at the next read. Fire and forget: it never changes the call, and it carries only the source, the model name the call used and a fixed reason (no provider text).
     */
    modelDenied?: ModelDenied;
  };
}
/** One provider call shape after its route's guard. `path` is built by the guard from checked parts, never copied from the request. */
export interface RouteCall {
  ok: true; hasTools: boolean; inputBounded: boolean; model: string; maxTokens: number; streaming: boolean; bytes: Buffer; headers: Readonly<Record<string, string>>; path?: string;
  /** Inline cache breakpoints retain a token ceiling but require cache-write pricing. */
  usesPromptCache?: boolean;
  /** Claude inline image tokens replace encoded data bytes in the hold only. */
  images?: InlineImageBound;
  /** The model's audio/video prices (product route): attached to the call's price for the estimate and the settle. */
  mediaRates?: MediaRates;
  /** Inline audio/video: estimated prompt tokens, replacing their `dataBytes` encoded bytes in the hold (DEC 228e). */
  media?: MediaEstimate & { dataBytes: number };
  /** A streamed answer's content type when it is not SSE (Bedrock's binary event stream, product-bedrock.ts). Absent: text/event-stream. */
  streamContentType?: string;
  /** The price kind of the call's model (a Titan embedding is priced as "embedding"). Absent: "chat". */
  priceKind?: PriceKind;
  /** GATEWAY-PRICING-1: what a project's own OpenAI-compatible address call is priced from (endpoint-prices.ts: typed price, the gateway's list, Rovara's catalog, else the cautious rate). It prices the call instead of the price snapshot's row for (provider, model). */
  priced?: EndpointPricing;
}
/** A call's price: a project's own address (V3-3, GATEWAY-PRICING-1) is worked out by the endpoint ladder, else the price snapshot's for (provider, model). */
async function callPrice(deps: GatewayDependencies, provider: string, guarded: RouteCall, signal: AbortSignal): Promise<ResolvedPrice> {
  if (guarded.priced !== undefined) return (await resolveEndpointPrice(deps.prices, deps.cautiousCeiling, guarded.priced, signal)).price;
  return resolvePrice(deps.prices ?? UnknownPriceSource, provider, guarded.model, deps.cautiousCeiling, signal, guarded.priceKind ?? "chat");
}
export interface UsageReader { actualInputTokens?(): number | undefined; /** The usage the provider reported as FINAL (its last usage event), whether or not the answer then ended cleanly; undefined before it. Only a reader that can tell has one (usage.ts). */ reported?(): TokenUsage | undefined; /** How far a stream got (failed-call.ts). */ progress?(): StreamProgress; push(bytes: Uint8Array): void; whole(value: unknown): void; finish(): TokenUsage | undefined }
/**
 * RETRY-PARITY-1204: a 502 the gateway answers BEFORE a response head came, after the call was sent (the connection broke, or the answer could not be read), is not an error head: the provider may have run the call, and it is settled at the
 * hold (or an estimate of use). It carries this header so a caller that sends 5xx answers again (the task runtime) never sends it twice. A provider's own 5xx head is released and carries no header. The runtime reads the same name.
 */
export const CHARGED_FAULT_HEADER = "x-rovara-call-charged";
/**
 * The positive mark the runtime needs before it sends a 5xx again: a 5xx answer of the gateway that left NOTHING charged (nothing was sent, or the provider answered an error head whose hold is released: any error head on an Anthropic key (agent and learning routes), `errorHeadReleasesHold` for the learning route's other providers and the product route). It is
 * fail-safe: a 5xx without it (a load balancer's 502/503/504 in front of the gateway, a charged error head such as a Gemini or OpenAI 408 on the learning route answered as 502, a call that broke after the send) may have been sent and charged, and is one send.
 */
export const RELEASED_FAULT_HEADER = "x-rovara-call-released";
/** The released mark for a gateway answer: only a 5xx whose call was never sent, or was released (`notSentState`). */
function releasedMark(status: number, sent: boolean, released: boolean): Readonly<Record<string, string>> {
  return status >= 500 && (!sent || released) ? { [RELEASED_FAULT_HEADER]: "1" } : {};
}
/**
 * PROVIDER-RETRY-1208: how the gateway tells the runtime what kind of error the PROVIDER answered, in fixed words (never the provider's text). `transient`: a busy or failing head the same request may get past on another try (a
 * 500, 502, 503, 504 or 529; a 429 throttle on every source, unless the provider said the quota or billing is used up: `quotaSpent`, owner 2026-12-08) AND nothing was charged. `rejected`: any other error head (a 400 the provider refused,
 * a refused key, a missing model, a spent quota), or one that was charged: the same request is refused again, so the runtime never sends it again even though the gateway passes it on as a 502. The runtime reads the same name (model-runtime PROVIDER_ERROR_HEADER).
 */
export const PROVIDER_ERROR_HEADER = "x-rovara-provider-error";
const TRANSIENT_PROVIDER_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504, 529]);
export function providerErrorMark(status: number, charged: boolean, quotaSpent = false): Readonly<Record<string, string>> {
  const transient = !charged && (TRANSIENT_PROVIDER_STATUSES.has(status) || (status === 429 && !quotaSpent));
  return { [PROVIDER_ERROR_HEADER]: transient ? "transient" : "rejected" };
}
/** The fixed `error.code` / `error.type` fields of an OpenAI-shaped error body, and nothing else of it (never its message). */
function openAiErrorFields(body: Uint8Array | undefined): { code?: unknown; type?: unknown } {
  if (body === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body).toString("utf8"));
    const error = typeof parsed === "object" && parsed !== null ? (parsed as { error?: unknown }).error : undefined;
    return typeof error === "object" && error !== null ? error : {};
  } catch { return {}; }
}
/**
 * PROVIDER-RETRY-1208 (owner 2026-12-08): whether an OpenAI-shaped 429 (OpenAI, or a company's own endpoint) says the account's quota or billing is used up, read from its FIXED fields only: `error.code` `insufficient_quota`, or
 * `error.type` `insufficient_quota` or `billing_*`. Such a 429 is refused again on every try (`rejected`); any other 429, and one whose body cannot be read, is a throttle (`transient`). No provider text is kept or passed on.
 */
export function openAiQuotaSpent(status: number, body: Uint8Array | undefined): boolean {
  if (status !== 429) return false;
  const { code, type } = openAiErrorFields(body);
  return code === "insufficient_quota" || type === "insufficient_quota" || (typeof type === "string" && type.startsWith("billing_"));
}
/** Whether a route reads a failed answer's first bytes for this status (`failureBody`). */
const readsFailureBody = (route: Pick<GatewayRoute, "failureBody">, status: number): boolean => typeof route.failureBody === "function" ? route.failureBody(status) : route.failureBody === true;
/** A fixed refusal a route answers before any money moves. */
export interface RouteRefusal { ok: false; status: number; code: string; message: string; headers?: Readonly<Record<string, string>>; /** W-STOP: the limit this refusal names (`task|person|project|upkeep|company|reviewer|stage`), sent as `error.limit` beside the unchanged words. A refusal that is not a spending limit has none. */ limit?: string; /** Logged with the refusal only; never sent. */ reason?: RefusedLogReason }
/** Everything that differs between the agent route and the product route. The money core (hold, settle, deadline, scan) is shared. */
export interface GatewayRoute {
  /** Saved source of this admitted call, when its adapter can pin the credential revision. */
  readonly chargeSource?: ChargeSource | undefined;
  /** Price, ledger and log provider name. */
  readonly provider: string;
  readonly product: boolean;
  readonly meter: Meter;
  readonly prefix: Readonly<Record<MeterItem, string>>;
  guard(bytes: Buffer, headers: Readonly<Record<string, string | undefined>>, claims: TaskClaims): RouteCall | GuardFailure;
  scope(claims: TaskClaims): MeterScope;
  /** Before the hold. A refusal here moves no money. */
  admit?(claims: TaskClaims, signal: AbortSignal): Promise<RouteRefusal | undefined>;
  /** After a successful admit: one fixed-word log line about how the call was admitted (answers: the model swapped on the company's own Bedrock). Model ids only, never company text. */
  admittedLog?(claims: TaskClaims): GatewayLogEvent | undefined;
  caps(scope: MeterScope, claims: TaskClaims, signal: AbortSignal): Promise<Caps | RouteRefusal>;
  key(claims: TaskClaims, signal: AbortSignal): Promise<string>;
  transport: ProviderTransport;
  usage(): UsageReader;
  /** A provider answer that is not 2xx. `charged: false` only for an explicit rejection before any generation. `body`: its first bytes, when `failureBody`. */
  providerFailure(status: number, body?: Uint8Array): { charged: boolean; refusal: RouteRefusal; reason?: RefusedLogReason; /** The provider said its quota or billing is used up (a 429 that is never `transient`: providerErrorMark). */ quotaSpent?: boolean };
  /**
   * A provider answer the SAME call can recover from: the call to send once more in its place, or undefined (no retry). Asked once per call, with the status and first bytes of the refusal (so the route reads `failureBody` for it),
   * for a refusal that is free (a 400, which no source charges: nothing is held against the first send; a route must never ask for a charged one). The retry is the same call as far as money goes: the same hold, settled at what the retry used; if it fails too, that
   * answer is the call's. The agent route uses it to send a request whose strict tools the provider refused for their grammar once more with `strict` off (bedrock-tool-schema.ts `withoutStrict`).
   */
  retryRefused?(status: number, body: Uint8Array | undefined, sent: RouteCall): RouteCall | undefined;
  /** Read (at most FAILURE_BODY_BYTES of) a failed provider answer for providerFailure's classification, always or for the statuses the function names. Never echoed. */
  readonly failureBody?: boolean | ((status: number) => boolean);
  /** Plain strings an answer must never carry (AI-STORES V3-4: the project's own address: host and base URL). A hit cuts the answer like a key echo. Read after admission. */
  answerEcho?(): readonly string[];
  /**
   * The answer as events (an eval stage call, product-eval.ts): the core writes through the returned sink and, after the call
   * settled, calls its finish exactly once with how the call ended.
   */
  readonly events?: { sink(real: GatewaySink): GatewaySink & { finish(outcome: { completed: boolean; code?: string }): Promise<void> } };
  /**
   * The token purpose this route serves. "learning": only learning tokens (`stp` = LEARNING_STEP); "answers": only answers tokens (`stp` = ANSWERS_STEP);
   * absent: only task tokens.
   * Either mismatch gets the fixed 401 before anything is read, held or sent.
   */
  readonly purpose?: "learning" | "answers";
  /**
   * DEC 254zzz41: true only on the agent route in company-key mode, the one route a reviewer grant (a task token carrying `reviewer`) may
   * use: it is paid by the SAME source as the task's main AI (the company's saved choice, resolved by admit for the token's company).
   * Absent: a reviewer grant is refused on this route (401), so none can reach the product, learning, answers or install-key routes.
   */
  readonly reviewerGrants?: true;
  /**
   * true: this call runs on the customer's OWN provider account even when no charge source can be named for it (the product route: every call is on a saved project or company key, Gemini and Vertex
   * included, which have no receipt). It is then checked after it runs, like every own-key call (`fit: "spend-first"`). Absent: the charge source says it (server.ts), else the call is reserved first.
   */
  readonly ownKey?: true | undefined;
  /** Who pays for this call's AI, as a fixed lower-case word (the company's source: rovara, anthropic_key, bedrock_byo, ...), for the refusal log only. Absent: the route's kind says it. */
  readonly payer?: string | undefined;
  /**
   * The response header that carries this call's settled cost (US dollars, a plain decimal of six places: whole micro-dollars). Set only on the answers route (L4-E2).
   * Sent on a complete NON-streaming success only, and only when the figure is exact: the core settles first, then sends the head, so the figure is the amount
   * the same settle wrote to the meter. Absent (never 0, never a guess) when the price is estimated, the provider reported no usage, or the meter could not settle, and it is lost if the response head is never sent. A slow meter delays the head for that route (no separate time limit, as the settle was never bounded).
   */
  readonly costHeader?: string;
  /** false: the task-ended record does not stop this route's calls (learning runs after its task ended). Absent: it does. */
  readonly stopsWithTask?: false;
  /**
   * true: the provider is Bedrock on Rovara's own account. A call that fails after it was sent, with no usage reported, settles at what was used
   * (nothing before any stream event; the input estimate, plus the output seen) instead of the full hold (failed-call.ts). Absent: the hold for
   * a stream the provider broke before any output off a Claude route; a call WE cut (client left, deadline, task ended), a stream the provider
   * broke after output began (BC-1218), and on a Claude route (Bedrock, the Anthropic API) one it broke before output (BC2-1219), settle at what
   * was used (cutCallMicros).
   */
  readonly settlesFailedCalls?: true | undefined;
  /** GATEWAY-PRICING-1: a project's own gateway reports its own cost, read as a FLOOR: counted when larger than tokens x rate, never lowering it (even an unknown price), and kept with the hold when the answer has no usage. */
  readonly reportedFloor?: true | undefined;
  /** A permanent cap refusal from the meter, in the route's own words. Absent: 422 budget_exceeded with `prefix`. */
  capRefusal?(refused: { reason: "cap" | "overrun"; item: MeterItem }, scope: MeterScope, caps: Caps, estimateMicros: number, signal: AbortSignal): Promise<RouteRefusal>;
  /** Why a call was not sent after its hold (the key port answered nothing): the route's own refusal. Absent or undefined: 502 provider_error. */
  notSent?(): RouteRefusal | undefined;
  /** After settlement: the actual cost passed the hold (DEC 165). Never throws to the caller. */
  overReservation?(claims: TaskClaims): Promise<void>;
  /**
   * More price rows for the same call (Vertex: its own vertex rows besides the Gemini rows `provider` names). Each one that is
   * known is merged in at the dearer rate per component (dearerPrice): a call is never priced below any of its rows.
   */
  alsoPricedAs?(model: string): ReadonlyArray<{ provider: string; model: string }>;
  /** DEC 240b: the billable line this call's hold carries to its ledger row (Rovara's AI). Absent or undefined: none. */
  line?(claims: TaskClaims, model: string): BillLine | undefined;
  /** An error answer's JSON when the route's callers expect another shape (the AWS SDK reads a top-level `message`). Absent: `{error:{type,message}}`. */
  refusalBody?(type: string, message: string): Readonly<Record<string, unknown>>;
}
/** A product request that is not a provider call (the eval stage hold and release): JSON in, JSON out, after the token check. */
export interface ProductControl { readonly control: true; /** Also answered after the task ended (a release only gives budget back). */ readonly afterTaskEnd?: true; handle(claims: TaskClaims, body: unknown, signal: AbortSignal): Promise<{ status: number; body: Readonly<Record<string, unknown>> }> }
/** Builds a product route for a request path, or undefined (404). Pure path parsing only; nothing is read before the token is checked. */
export interface ProductRouteResolver { route(path: string, query: string, headers: Readonly<Record<string, string | undefined>>): GatewayRoute | ProductControl | undefined }
export const CONTROL_BODY_BYTES = 16 * 1024;
export const FAILURE_BODY_BYTES = 64 * 1024;
export const OVERRUN_BUSY_MESSAGE = "Another call for this company may exceed its reserved cost right now; try again in a moment.";
export const OVERRUN_BUSY_RETRY_SECONDS = 2;
/**
 * BUSY-RETRY-1209: the mark on the gateway's OWN overrun-busy 429 (one overrun-capable call in flight per company). The call was refused before any hold, key or provider byte: nothing was reserved, sent or charged, so the runtime may send the same
 * request once more a moment later (model-runtime OVERRUN_BUSY_HEADER; a test pins the two names equal). A provider's 429 never carries it. A fixed value, never any text.
 */
export const OVERRUN_BUSY_HEADER = "x-rovara-overrun-busy";
export const ENDED_TASK_POLL_MS = 1000;
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const PREFIX: Record<MeterItem, string> = { task: "Budget has been exceeded! Key=task", person: "ExceededBudget: User=person", project: "Budget has been exceeded! Project=project", company: "Budget has been exceeded! Team=company", upkeep: "Budget has been exceeded! Upkeep=project", allowance: ROVARA_AI_ALLOWANCE_USED_MESSAGE, customer_source: CUSTOMER_SOURCE_STOP_MESSAGE, customer_source_held: CUSTOMER_SOURCE_HELD_MESSAGE };
export const PRODUCT_ROUTE_PREFIX = "/v1/product/";
/** DEC 254zzz41: a review call whose own worst-case cost is above the grant's ceiling. Before any hold; fixed words. */
export const REVIEWER_CEILING_REFUSED: RouteRefusal = Object.freeze({ ok: false as const, status: 422, code: "budget_exceeded", message: "Budget has been exceeded! Key=reviewer", limit: "reviewer" });
/** W-STOP: an error answer with the limit that stopped the call added beside its words (`error.limit`, additive: every other field is as it was). */
const withLimit = (body: Readonly<Record<string, unknown>>, limit: string | undefined, after?: AfterSpend, figures?: TaskFigures): Readonly<Record<string, unknown>> => (limit === undefined ? body : { ...body, error: { ...(body["error"] as object | undefined), limit, ...(after === undefined ? {} : { afterSpend: true, overMicros: after.overMicros }), ...figures } });
/** PRICING-REVIEW-1202 PR2: a refusal at the TASK's own row also says what that task had spent and its limit (micro-dollars; additive keys beside `error.limit`, the task's own figures only, never a company's or a person's). */
export interface TaskFigures { spentMicros: number; limitMicros: number }
const taskFigures = (reserved: Extract<ReserveResult, { ok: false }>): TaskFigures | undefined => "item" in reserved ? taskFiguresOf(reserved.item, reserved.held, reserved.limit) : undefined;
/**
 * A refusal of a call on the customer's own key (`fit: "spend-first"`) says the limit was passed by what was SPENT, and by how much (additive keys beside `error.limit`; an older reader ignores them):
 * `overMicros` is the row's settled spend minus its cap, never its headroom (which counts other calls' open holds). Only when a positive cap was reached: a $0 cap ("no AI") has nothing over it.
 */
export interface AfterSpend { overMicros: number }
const afterSpend = (fit: Fit, limit: { spentMicros: number; capMicros: number } | undefined): AfterSpend | undefined => fit === "spend-first" && limit !== undefined && limit.capMicros > 0 && limit.spentMicros >= limit.capMicros ? { overMicros: limit.spentMicros - limit.capMicros } : undefined;
/** The unbounded-image refusal (a 409 before any hold or send). Its own sentence: the shared "AI source or price changed" wording would mislead here. */
const UNBOUNDED_IMAGE_REFUSED_MESSAGE = "This image can't be priced (only inline png, jpeg, gif or webp up to the size limit can be sent). Send it inline or leave it out.";
/** The agent route's refusal in company-key mode when the company has no usable AI key connected (DEC 236). Fixed words. */
export const AGENT_KEY_MISSING: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Connect an AI key: this company has no AI provider key connected, so its agents cannot call AI." });
/** Company-key mode: the provider refused the company's own key (401/403 before any output). Free; fixed words. */
export const AGENT_KEY_REFUSED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Connect an AI key: the AI provider refused this company's connected key." });
const NOTHING_SWITCHED_ON: ReadonlySet<string> = new Set();
const AGENT_UNAVAILABLE: RouteRefusal = Object.freeze({ ok: false as const, status: 503, code: "unavailable", message: "model access unavailable" });
/** DEC 254zzz84(4): with a saved fallback, a source that does not serve the call's model is passed over; when none in the order serves it and the first refused only for that, this. Fixed words. */
/** A Rovara AI model with no exact price right now (its price row is gone, an estimate or under review). Money is never guessed, so nothing is held or sent; the company's saved choice is kept. */
export const ROVARA_AI_MODEL_UNPRICED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "This model has no confirmed price right now, so Rovara's AI will not run it (a price is never guessed). Your saved choice is kept: choose another model, or try again when its price is back." });
/** The probe's fixed reason word in plain words, for the refusal below (never provider text). */
const CHECK_FAILED_WORDS: Readonly<Record<ProbeReason | AccessReason | "unknown", string>> = Object.freeze({
  no_tool_call: "it did not call the tool it was asked to call", wrong_tool: "it called the wrong tool", refused: "the provider refused the call", provider_error: "the provider answered with an error",
  unreadable: "its answer could not be read", no_access: "this account has no access to it on Bedrock", no_quota: "this account has no Bedrock quota for it", over_cost_cap: "one call costs more than the check allows", stopped_early: "it stopped before finishing its answer", unknown: "no reason was recorded",
});
/**
 * A saved model whose tool-calling check FAILED for its current version (the live catalog's probe): refused before any hold or send, naming the model, the reason and, when one exists, a model on the
 * same source whose check passed. The company's saved choice is kept and nothing is switched. `name` is the catalog's own name and `suggestion` a name from the source's own list (both fixed shapes).
 */
export const agentModelCheckFailed = (name: string, reason: ProbeReason | AccessReason | "unknown", suggestion: string | undefined): RouteRefusal => Object.freeze({
  ok: false as const, status: 403, code: "no_ai_key",
  message: `Choose another model: ${name} failed check: ${reason} (${CHECK_FAILED_WORDS[reason]}), so Rovara does not run it. Your saved choice is kept and nothing was switched.${suggestion === undefined ? "" : ` A model that passed its check: ${suggestion}.`}`,
});
export const AGENT_MODEL_NOT_SERVED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Choose AI for your agents: none of the AI sources your company set up serves this model." });
/** DEC 240: the company chose its own Bedrock (DEC 238), and this gateway does not offer it. Nothing held or sent; no fallback. */
export const AGENT_SOURCE_NOT_OFFERED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Choose AI for your agents: your own Bedrock is not available on this install." });
/** DEC 254t: the company chose an AI source this install has not switched on. Nothing read, held or sent; no fallback. */
export const AGENT_SOURCE_SWITCHED_OFF: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Choose AI for your agents: the AI source your company chose is not switched on for this install." });
/** DEC 254t (A2): the company chose its own OpenAI or OpenRouter key, and this gateway does not offer it. Nothing held or sent; no fallback. */
export const AGENT_CHAT_NOT_OFFERED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Choose AI for your agents: the AI source your company chose is not available on this install." });
/**
 * Company-key mode (OpenAI or OpenRouter): the provider answered 404 to the call, which for a model call means it does not serve this model on this key's endpoint (for example `gpt-5-codex`,
 * served only on OpenAI's Responses API, answers 404 on Chat Completions). Free (an error answer has no output). Anthropic's own `not_found_error` type, so the agent reads it as a missing
 * model ("check the model setting") and never as a provider outage; fixed words, nothing of the provider's answer.
 */
export const AGENT_MODEL_NOT_ON_KEY: RouteRefusal = Object.freeze({ ok: false as const, status: 404, code: "not_found_error", message: "This model isn't available on your key. Choose another model for your agents." });
/**
 * A model OpenAI has retired, as the live catalog holds its dated retirement (a provider's list, or an operator's row from the vendor's page; gateway-client retired-models.ts words it): the call is refused, or
 * OpenAI's 404 is answered, with the one switch to make (the replacement the maker named, when one is held), never a bare "not available". Free. The model name is one the catalog holds (never the caller's words);
 * `code` is `no_ai_key` before the call (so the next saved source may take it) and Anthropic's `not_found_error` after OpenAI's 404.
 */
export const retiredModelRefusal = (row: RetiredModelRow, nowMs: number, status: 403 | 404 = 403): RouteRefusal => ({ ok: false as const, status, code: status === 404 ? "not_found_error" : "no_ai_key", message: retiredModelWords(row, nowMs) });
/** DEC 254t (A2): a request with something an OpenAI or OpenRouter key cannot be given faithfully (images, documents, thinking, server or strict tools). Before any hold. */
export const AGENT_CHAT_FEATURE: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This request uses something your company's own OpenAI or OpenRouter key does not offer for agents (only text and tools)." });
/** DEC 254t (A3): the company's endpoint address failed the SSRF guard (at admission, or its DNS at call time). Free; fixed words, never the address. */
export const ENDPOINT_REFUSED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "endpoint_refused", message: ENDPOINT_ADDRESS_REFUSED });
/** A3-REVIEW-1 M1: too many endpoint name resolutions at once for this company or this gateway. Not sent ($0); fixed words. */
export const ENDPOINT_BUSY: RouteRefusal = Object.freeze({ ok: false as const, status: 429, code: "busy", message: "Too many calls to your own endpoint are starting right now. Try again in a moment.", headers: { "retry-after": "2" } });
/** DEC 254t (A3): a model the company did not register for its endpoint. Before any hold. */
export const ENDPOINT_MODEL: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not one your company registered for its own endpoint." });
/** DEC 238: the company chose its own Bedrock but has no connection saved. Nothing held or sent; no fallback. */
export const BYO_BEDROCK_NOT_CONNECTED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Connect your Bedrock: this company chose its own Bedrock for its agents, and no AWS role is connected." });
/** DEC 238: a model the company did not pick when it connected its Bedrock. Before any hold. */
export const BYO_BEDROCK_MODEL: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not one your company picked for its Bedrock connection." });
/** DEC 238: AWS refused Rovara's use of the company's role (trust changed, role deleted, or no permission). Free. */
export const BYO_BEDROCK_REFUSED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Check your Bedrock connection: AWS refused Rovara's use of your company's role. Test the connection again in settings." });
/** DEC 238: the model is picked but not enabled yet in the company's AWS account (its one-time access or Marketplace step). Free. */
export const BYO_BEDROCK_MODEL_NOT_ENABLED: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "model_not_enabled", message: "This model is not enabled yet in your company's AWS account. An AWS admin opens it once in the Bedrock console, then try again." });
/**
 * Bedrock throttled a call in the company's OWN account (HTTP 429): a model whose tokens-per-minute quota there is 0 answers every call this way. The Region
 * comes from the company's own saved connection (a validated Region name), never from the request or the answer. Free; Anthropic's `rate_limit_error` type.
 */
export const byoBedrockQuota = (region: string): RouteRefusal => Object.freeze({ ok: false as const, status: 429, code: "rate_limit_error", message: `Your AWS account has no Bedrock room for this model in ${region}: its quota is used up or set to 0. Choose another model, or ask AWS to raise the quota (Service Quotas).` });
/** DEC 240: the company chose Rovara's AI, and this gateway does not offer it. Nothing held or sent; no fallback to its key. */
export const ROVARA_AI_OFF: RouteRefusal = Object.freeze({ ok: false as const, status: 403, code: "no_ai_key", message: "Choose AI for your agents: Rovara's AI is not available on this install." });
/**
 * Rovara's AI never runs a model on a guessed price, on every route that can reach it (agents, answers, learning), with or without a signed run price and whatever the live catalog last
 * recorded: an operator-review row, or an estimate (no exact row, the cautious flat rate), is refused before any hold or send. The one estimate kept is the one a signed run price already
 * covers: a sanity-held row whose token price is known (the dearer of two real prices), checked against the signed ceiling (run-price.ts). Answers and learning are refused earlier
 * (`rovaraWhy`, a run price is required there); this is what stops an agent call with no run price (an older token) on a model whose price row is gone.
 */
export function rovaraUnpricedReason(route: Pick<GatewayRoute, "chargeSource">, claims: Pick<TaskClaims, "runPrice">, providerPrice: ResolvedPrice, price: ResolvedPrice): "price_operator_review" | "price_estimated" | undefined {
  if (route.chargeSource?.source.kind !== "rovara_ai") return undefined;
  if (providerPrice.operatorReview === true || price.operatorReview === true) return "price_operator_review";
  const signedKnown = claims.runPrice !== undefined && price.knownTokenPrice === true && providerPrice.knownTokenPrice === true;
  return (providerPrice.estimated || price.estimated) && !signedKnown ? "price_estimated" : undefined;
}
/** Whether an own-key source serves this model: a seed, or (with the live catalog) a model the catalog offers; an operator's hide wins over both. */
const keyModelServed = (deps: Pick<GatewayDependencies, "catalog">, source: "openai" | "anthropic", seeds: readonly string[], model: string): boolean => deps.catalog?.keyModelServed(source, seeds, model) ?? seeds.includes(model);
/**
 * The refusal for the first of the call's models whose check failed on this catalog source, or undefined (none failed, or no live catalog: prod's answer is unchanged). The suggestion is the first of
 * `candidates` (the source's own list, in its order) that this source can serve now (`usable`) and whose check passed.
 */
function checkFailedRefusal(deps: Pick<GatewayDependencies, "catalog">, source: CatalogSource | undefined, models: readonly string[], candidates: Iterable<string>, usable: (model: string) => boolean): RouteRefusal | undefined {
  const catalog = deps.catalog;
  if (source === undefined || catalog?.checkFailed === undefined) return undefined;
  for (const model of models) {
    const failed = catalog.checkFailed(source, model);
    if (failed === undefined) continue;
    const suggestion = [...candidates].find((name) => name !== failed.name && usable(name) && catalog.checkPassed?.(source, name) === true);
    return agentModelCheckFailed(failed.name, failed.reason, suggestion);
  }
  return undefined;
}
/** The live catalog an own chat key's models are checked in: OpenAI's for an OpenAI key; none for OpenRouter (its own live list). */
const CHAT_CATALOG: Readonly<Record<OpenAiAgentProvider, CatalogSource | undefined>> = Object.freeze({ openai: "openai", openrouter: undefined });
/** Whether Rovara's AI can take a call on this allow-listed model now: not disabled, priced and not hidden (a suggested replacement must be one). */
const rovaraUsable = (deps: Pick<GatewayDependencies, "catalog">, disabled: ReadonlySet<string> | undefined, model: string): boolean =>
  disabled?.has(model) !== true && deps.catalog?.rovaraUnpriced?.(model) !== true && deps.catalog?.rovaraHidden?.(model) !== true;
/**
 * Rovara's AI's catalog refusals, whatever the saved order and before any hold or send; the company's saved choice is never changed. A model with no exact price is never run (a price is never
 * guessed); one an operator hid takes no new call; one whose check failed is refused with the model and the reason named, and a model that passed suggested (never the generic refusal, never a
 * silent switch). Undefined: none applies.
 */
function rovaraCatalogRefusal(deps: Pick<GatewayDependencies, "catalog">, models: ReadonlyMap<string, string>, disabled: ReadonlySet<string> | undefined, claimed: readonly string[]): RouteRefusal | undefined {
  if (claimed.some((m) => models.has(m) && deps.catalog?.rovaraUnpriced?.(m) === true)) return ROVARA_AI_MODEL_UNPRICED;
  if (claimed.some((m) => deps.catalog?.rovaraHidden?.(m) === true)) return AGENT_MODEL_NOT_SERVED;
  return checkFailedRefusal(deps, "rovara", claimed, models.keys(), (m) => rovaraUsable(deps, disabled, m));
}
/** The agent route: Anthropic Messages, the R3a behaviour exactly; on the company's own key when `agentKeys` is set (DEC 236). */
export function agentRoute(deps: GatewayDependencies): GatewayRoute {
  return deps.agentKeys !== undefined ? companyKeyAgentRoute(deps, deps.agentKeys) : installKeyAgentRoute(deps);
}
function installKeyAgentRoute(deps: GatewayDependencies): GatewayRoute {
  return {
    provider: "anthropic", product: false, meter: deps.meter, prefix: PREFIX,
    // The install's own key (and, through companyKeyAgentRoute, a company's own Anthropic key) is sent the Messages request with its strict tools inside the API's limits (anthropicKeyCall).
    guard: (bytes, headers, claims) => { const checked = guardRequest(bytes, headers, claims.mdl, deps.modelLimits); return checked.ok ? anthropicKeyCall(checked) : checked; },
    // The signed payer owns the budget; `claims.per` remains the requester for audit/key lookup.
    scope: (claims) => ({ iss: claims.iss, cid: claims.cid, pid: claims.pid, tid: claims.tid, ...(claims.pay.kind === "member" ? { per: claims.pay.developerId } : {}) }),
    caps: (scope, _claims, signal) => deps.caps.capsFor(scope, signal),
    key: (claims, signal) => deps.keys.keyFor(claims, "anthropic", signal),
    // SOURCE-PIN: the install's own Anthropic key is the one source here; a company whose "Use AI from" choice leaves it out is refused, never sent on it.
    admit: async (claims) => sourceAllowed(allowedSourcesOf(claims), "anthropic_key") ? undefined : sourceNotAllowed(claims.mdl),
    transport: deps.transport,
    usage: () => new UsageCollector(),
    // ANTHROPIC-FREE-ERRORS-1208: an error answer head (any 4xx or 5xx: a 400 the API refused, a 404, 413, 422, a 429, a 5xx, a 529) means the provider had not started the answer: no output, no usage, nothing used, and the Anthropic API bills
    // no error response. It uses the not-sent accounting rule for BOTH input and output, like every other source's error answers (`rovaraProviderFailure`, own Bedrock, own OpenAI and OpenRouter keys, an endpoint): the hold is released, 0 is
    // committed, no billable line is written, and a second send of the same request cannot be counted twice (RETRY-PARITY-1204). A refused key (401, 403) is free too; the company-key route marks it and says to connect a working one.
    // A stream that broke AFTER the answer began is settled in `settleOnce`, never here.
    providerFailure: () => ({ charged: false, refusal: { ok: false, status: 502, code: "provider_error", message: "provider unavailable" } }),
  };
}
/**
 * The agent route in company-key mode (DEC 236): the same guard, scope, caps (the combined company cap), meter, transport and usage
 * as the install-key route, but the key is ONLY the company's own connected key. Admission reads whether one is connected before
 * any hold; the key itself is read just before sending, and a key that went missing meanwhile is "not sent" ($0). The install key
 * (`deps.keys`) is never called, so there is no fallback to Rovara's account.
 */
function companyKeyAgentRoute(deps: GatewayDependencies, keys: LearningKeySource): GatewayRoute {
  const base = installKeyAgentRoute(deps);
  let admitted = false;
  let chargeSource: ChargeSource | undefined;
  let boundKey: (() => Promise<string | undefined>) | undefined;
  type Connection = { chargeSource?: ChargeSource; boundKey?: () => Promise<string | undefined> };
  const connect = async (claims: TaskClaims, provider: Parameters<LearningKeySource["connected"]>[2], signal: AbortSignal): Promise<Connection | undefined> => {
    if ((deps.chargeReceipts !== undefined || claims.runPrice !== undefined) && keys.resolveForCharge !== undefined) {
      const saved = await keys.resolveForCharge(claims.iss, claims.cid, provider, signal);
      if (saved === undefined) return undefined;
      return { chargeSource: { source: saved.source, billing: "external_provider" }, boundKey: () => saved.key() };
    }
    return await keys.connected(claims.iss, claims.cid, provider, signal) ? {} : undefined;
  };
  const bind = (connection: Connection): void => { chargeSource = connection.chargeSource; boundKey = connection.boundKey; };
  let notSent: RouteRefusal | undefined;
  // DEC 240: set by admit when the company chose Rovara's AI; then the company's key is never read.
  let rovara: { ai: RovaraAi; marker: string; disabled?: ReadonlySet<string> | undefined } | undefined;
  // DEC 238: set by admit when the company chose its own Bedrock; then neither its key nor Rovara's account is used.
  let byo: { deps: ByoBedrock; row: Parameters<ByoBedrock["sessions"]["credentials"]>[0]; connection: Parameters<ByoBedrock["sessions"]["credentials"]>[1]; marker: string; transport: ProviderTransport; credentials?: AwsCredentials } | undefined;
  // DEC 254t (A2): set by admit when the company chose its own OpenAI or OpenRouter key; then only that provider's account is read.
  let chat: { provider: OpenAiAgentProvider; ai: CompanyChatAi } | undefined;
  // The model of the own-key call being sent (the checked request's), for the words of a retired model's 404.
  let chatModel: string | undefined;
  /** The Bedrock id of the model a company-Bedrock call was sent to (reachable-models: a refusal marks it). */
  let byoModel: string | undefined;
  let claimsOf: TaskClaims | undefined;
  // DEC 254t (A3): set by admit when the company chose its own endpoint (its sealed connection, opened for this company only).
  let endpoint: { ai: CompanyEndpointAi; connection: CatalogEndpointConnection; target: EndpointTarget; transport: ProviderTransport; model?: CatalogEndpointModel; refused?: "address" | "busy" } | undefined;
  type Candidate = { admit(): void } | { refusal: RouteRefusal; hard: boolean };
  const soft = (refusal: RouteRefusal): Candidate => ({ refusal, hard: false });
  const hard = (refusal: RouteRefusal): Candidate => ({ refusal, hard: true });
  // DEC 254zzz84(4): only while the company saved a fallback is the token's model checked here (`checkModel`); every model the token allows must be served.
  const serves = (checkModel: boolean, claims: TaskClaims, has: (model: string) => boolean): boolean => !checkModel || claims.mdl.every(has);
  /**
   * Whether one saved source can take this call, and how to admit it. Nothing is set on the route until `admit` runs, so a source passed over leaves
   * no state behind. `hard`: a read failed (or answered something unreadable): the call is refused, never tried on the next source.
   */
  async function candidate(choice: NonNullable<GatewayDependencies["agentAi"]>, source: AgentAiSource, claims: TaskClaims, signal: AbortSignal, checkModel: boolean): Promise<Candidate> {
    if (!agentSourceSwitchedOn(source, choice.switchedOn ?? NOTHING_SWITCHED_ON)) return soft(AGENT_SOURCE_SWITCHED_OFF);
    // A source this route does not serve is never sent on another one's key (no fallback to the company's Anthropic key).
    if (!(AGENT_AI_SOURCES as readonly string[]).includes(source)) return hard(AGENT_UNAVAILABLE);
    if (source === "openrouter_key" && checkModel && claims.mdl.some(model => !model.includes("/"))) return soft(AGENT_MODEL_NOT_SERVED);
    // Reviewer grants never authorize a source reporting its own cost, with or without
    // ordinary run-price authority. Preserve the reviewer refusal before key/price reads.
    if (source === "openrouter_key" && claims.reviewer !== undefined) return hard(REVIEWER_CEILING_REFUSED);
    if (source === "openrouter_key" && claims.runPrice === undefined) return hard({ ok: false, status: 409, code: "run_price_authorization_required", message: "Authorize the current AI source and price before this run.", reason: "signed_price_missing" });
    if (source === "bedrock_byo") {
      if (choice.byo === undefined) return soft(AGENT_SOURCE_NOT_OFFERED);
      // Only the verified company's own connection (the token's iss and cid), never another company's.
      let found;
      try { found = await choice.byo.connection(claims.iss, claims.cid, signal); } catch { return hard(AGENT_UNAVAILABLE); }
      if (found === undefined) return soft(BYO_BEDROCK_NOT_CONNECTED);
      const models = found.connection.models;
      // Any model the company picked on its own Bedrock: Claude through InvokeModel, any other maker's through Converse.
      if (!serves(checkModel, claims, (m) => Object.hasOwn(models, m) && byoServable(models[m]!, found.connection.allowGlobal))) return soft(AGENT_MODEL_NOT_SERVED);
      const byoDeps = choice.byo, connected = found;
      return { admit() {
        const state = { deps: byoDeps, row: connected.row, connection: connected.connection, marker: `byo-bedrock-${randomUUID()}` } as NonNullable<typeof byo>;
        // The transport signs with the session `key` assumed (after the hold); without one, nothing is sent.
        state.transport = byoDeps.transport(connected.connection.region, async () => { if (state.credentials === undefined) throw new Error("no session"); return state.credentials; });
        byo = state;
        chargeSource = { source: { kind: "company_key", id: connected.row.sourceId, name: "Company Bedrock", provider: "bedrock", connectionRevision: connected.row.versionId }, billing: "external_provider" };
      } };
    }
    if (source === "custom_endpoint") {
      const ai = choice.endpoint;
      if (ai === undefined) return soft(AGENT_CHAT_NOT_OFFERED);
      // Only the verified company's own endpoint account; read now because the guard needs its models (the key stays in this call's memory).
      let text: string | undefined, connected: Connection | undefined;
      try {
        connected = await connect(claims, "endpoint", signal);
        if (connected === undefined) return soft(AGENT_KEY_MISSING);
        text = await (connected.boundKey?.() ?? keys.keyFor(claims.iss, claims.cid, "endpoint", signal));
      } catch { return hard(AGENT_UNAVAILABLE); }
      if (text === undefined) return soft(AGENT_KEY_MISSING);
      const connection = parseEndpointConnect(text, { project: false });
      if (connection === undefined) return hard(AGENT_UNAVAILABLE);
      const target = endpointTarget(connection.baseUrl);
      if (target === undefined) return soft(ENDPOINT_REFUSED);
      if (!serves(checkModel, claims, (m) => connection.models.some((entry) => entry.name === m))) return soft(AGENT_MODEL_NOT_SERVED);
      const saved = connected;
      return { admit() {
        bind(saved);
        const state = { ai, connection, target } as NonNullable<typeof endpoint>;
        state.transport = ai.transport(target, (reason) => { state.refused = reason; }, claims.cid);
        endpoint = state;
      } };
    }
    if (source === "openai_key" || source === "openrouter_key") {
      const provider: OpenAiAgentProvider = source === "openai_key" ? "openai" : "openrouter";
      if (provider === "openrouter" && (deps.chargeReceipts === undefined || deps.meter.settleV2 === undefined)) return hard(AGENT_UNAVAILABLE);
      if (provider === "openrouter" && claims.mdl.some(m => openRouterAdmittedPolicy(deps.openRouter, m) === undefined)) return soft(AGENT_MODEL_NOT_SERVED);
      const ai = choice[provider];
      if (ai === undefined) return soft(AGENT_CHAT_NOT_OFFERED);
      // Only the verified company's own account of THAT provider (an Anthropic key is never a stand-in).
      let connected: Connection | undefined;
      try { connected = await connect(claims, provider, signal); if (connected === undefined) return soft(AGENT_KEY_MISSING); }
      catch { return hard(AGENT_UNAVAILABLE); }
      // A model OpenAI has switched off (not before its date): refused with the replacement, so the next saved source may take the call and the person is told what to switch to.
      const nowMs = clockOf(deps);
      // A saved model whose check failed: refused with the model and the reason named, and a model that passed suggested.
      const openAiSeeds = openAiKeySeeds(nowMs, deps.catalog);
      const chatRefused = retiredCallRefusal(deps.catalog, provider, checkModel, claims.mdl, nowMs) ?? checkFailedRefusal(deps, CHAT_CATALOG[provider], claims.mdl, openAiSeeds, (m) => keyModelServed(deps, "openai", openAiSeeds, m));
      if (chatRefused !== undefined) return soft(chatRefused);
      if (!serves(checkModel, claims, (m) => provider === "openai" ? keyModelServed(deps, "openai", openAiSeeds, m) : openRouterAdmittedPolicy(deps.openRouter, m) !== undefined)) return soft(AGENT_MODEL_NOT_SERVED);
      const saved = connected;
      return { admit() {
        bind(saved); chat = { provider, ai };
        // OpenRouter's catalog admits a model a company used in the last 30 days: note the day (best effort, never changes the call).
        if (provider === "openrouter" && deps.modelUse !== undefined) for (const model of claims.mdl) void deps.modelUse.note("openrouter", model).catch(() => false);
      } };
    }
    if (source === "rovara") {
      const ai = choice.rovara;
      if (ai === undefined) return soft(ROVARA_AI_OFF);
      // DEC 254zzz263 supersedes round C R2-M2: non-exempt companies use this source billed as customer, under the same caps.
      const rovaraRefused = rovaraCatalogRefusal(deps, ai.models, choice.rovaraDisabled, claims.mdl);
      if (rovaraRefused !== undefined) return soft(rovaraRefused);
      if (!serves(checkModel, claims, (m) => ai.models.has(m) && choice.rovaraDisabled?.has(m) !== true)) return soft(AGENT_MODEL_NOT_SERVED);
      // A per-call marker stands in for a key: the transport signs with the task role, and no key exists to leak.
      return { admit() {
        rovara = { ai, marker: `rovara-ai-${randomUUID()}`, disabled: choice.rovaraDisabled };
        // Rovara has no company credential: pin the offered model configuration itself.
        chargeSource = rovaraChargeSource(ai, claims.cid);
      } };
    }
    // anthropic_key: the company's own Anthropic key (DEC 236).
    let connected: Connection | undefined;
    try { connected = await connect(claims, "anthropic", signal); if (connected === undefined) return soft(AGENT_KEY_MISSING); }
    catch { return hard(AGENT_UNAVAILABLE); }
    const anthropicFailed = checkFailedRefusal(deps, "anthropic", claims.mdl, ANTHROPIC_KEY_AGENT_MODELS, (m) => keyModelServed(deps, "anthropic", ANTHROPIC_KEY_AGENT_MODELS, m));
    if (anthropicFailed !== undefined) return soft(anthropicFailed);
    if (!serves(checkModel, claims, (m) => keyModelServed(deps, "anthropic", ANTHROPIC_KEY_AGENT_MODELS, m))) return soft(AGENT_MODEL_NOT_SERVED);
    const saved = connected;
    return { admit() { bind(saved); } };
  }
  /**
   * SOURCE-PIN / DEC 254zzz84(4): tries the sources in order and admits the first that can take this call (its `admit` has run), or answers the refusal to send. A pinned call that no allowed source can serve says so in plain words
   * (a source that is simply not connected or switched off keeps its own words); a read that fails refuses at once (never guessed onto the next source).
   */
  async function admitFirst(choice: NonNullable<GatewayDependencies["agentAi"]>, order: readonly AgentAiSource[], claims: TaskClaims, signal: AbortSignal, pinned: boolean): Promise<{ source: AgentAiSource; index: number } | RouteRefusal> {
    const fallingBack = order.length > 1 || pinned;
    const refusals: RouteRefusal[] = [];
    for (const [index, source] of order.entries()) {
      const outcome = await candidate(choice, source, claims, signal, fallingBack);
      if ("admit" in outcome) { outcome.admit(); return { source, index }; }
      if (outcome.hard || !fallingBack) return outcome.refusal;
      refusals.push(outcome.refusal);
    }
    if (pinned && refusals.every((refusal) => refusal === AGENT_MODEL_NOT_SERVED)) return sourceNotAllowed(claims.mdl);
    return refusals[0] ?? (pinned ? sourceNotAllowed(claims.mdl) : AGENT_UNAVAILABLE);
  }
  return {
    ...base,
    reviewerGrants: true as const,
    get chargeSource() { return chargeSource; },
    // The source word this call was admitted on (log only); nothing before admit has chosen one.
    get payer() { return !admitted ? undefined : rovara !== undefined ? "rovara" : byo !== undefined ? "bedrock_byo" : chat !== undefined ? `${chat.provider}_key` : endpoint !== undefined ? "custom_endpoint" : "anthropic_key"; },
    // An endpoint call is priced as the catalog model each registered model stands for.
    get provider() { return endpoint !== undefined ? endpoint.model?.catalog.provider ?? "endpoint" : chat !== undefined ? chat.provider : rovara === undefined && byo === undefined ? base.provider : "bedrock"; },
    get transport() { return endpoint !== undefined ? endpoint.transport : chat !== undefined ? chat.ai.transport : byo !== undefined ? byo.transport : rovara === undefined ? base.transport : rovara.ai.transport; },
    // Bedrock's refusal: its first bytes, only to tell "model not enabled yet" apart (never echoed or logged).
    // An OpenAI key's or an endpoint's 429: its first bytes too, only to tell a spent quota from a throttle (openAiQuotaSpent); nothing else of a chat or endpoint answer is read (PROVIDER-RETRY-1208).
    // The company's own Anthropic key's 400 too: only to tell a refused strict-tool grammar apart, so the call can be sent again without `strict` (retryRefused).
    get failureBody() { return rovara !== undefined || byo !== undefined ? true : (status: number) => (status === 429 && (chat !== undefined || endpoint !== undefined)) || (status === 400 && chat === undefined && endpoint === undefined); },
    // Claude on Bedrock (Rovara's own account or the company's) and the company's own Anthropic key: a 400 that says the strict tools' grammar is too large or too complex is sent ONCE more with `strict` off every tool. Not an OpenAI-shaped
    // source (chat, endpoint: another body), and not a Converse body (no `tools` list to strip).
    retryRefused(status, body, sent) {
      if (chat !== undefined || endpoint !== undefined || !strictRefused(status, body)) return undefined;
      const bytes = withoutStrict(sent.bytes);
      return bytes === undefined ? undefined : { ...sent, bytes };
    },
    // Bedrock on Rovara's own account: a call that fails after it was sent settles at what was used (failed-call.ts).
    get settlesFailedCalls() { return rovara !== undefined ? true as const : undefined; },
    async admit(claims, signal) {
      claimsOf = claims;
      const choice = deps.agentAi;
      // SOURCE-PIN: the sources the company's "Use AI from" choice allows (undefined: the legacy behaviour, as before). Only these are ever considered.
      const allowed = allowedSourcesOf(claims);
      let via: AgentSourceVia = "none";
      if (choice !== undefined) {
        let resolved: ResolvedAgentSource;
        // DEC 254zzz263: saved choice/order wins; no choice defaults to company-billed Rovara AI.
        try { resolved = await resolveAgentSource({ sources: choice.sources, ...(choice.rovara === undefined ? {} : { exempt: choice.rovara.exempt }), keys }, claims.iss, claims.cid, signal); } catch { return AGENT_UNAVAILABLE; }
        via = resolved.via;
        if (resolved.source !== undefined) {
          // DEC 254zzz84(4): the company's saved order, first choice first. Without a saved fallback this is the first choice alone, exactly as before.
          // With one, a source is passed over only when it is plainly not usable for THIS call (switched off, not offered here, not connected, or it
          // does not serve the token's model); a read that fails refuses the call at once (never guessed onto the next source). Decided before any
          // hold or send: one call goes out on one source, and a provider's answer never moves it to another.
          // SOURCE-PIN: a pinned call tries only the allowed sources (source-pin.ts), each checked for the token's model, and is never answered by any other source.
          const tried = await admitFirst(choice, pinnedOrder(resolved, allowed), claims, signal, allowed !== undefined);
          if ("code" in tried) return tried;
          admitted = true;
          // The source this call is admitted on, once, for the audit: ids and words only.
          deps.log({ event: "agent_source", company: claims.cid, source: tried.source === "anthropic_key" ? "company_key" : tried.source, via: tried.index === 0 ? via : "fallback", ...pinnedLog(allowed) });
          return undefined;
        }
      }
      // The company's own Anthropic key alone (no source order read): a pinned call may use it only when its choice allows it.
      if (!sourceAllowed(allowed, "anthropic_key")) return sourceNotAllowed(claims.mdl);
      try {
        const connected = await connect(claims, "anthropic", signal);
        if (connected === undefined) return AGENT_KEY_MISSING;
        bind(connected);
      } catch { return AGENT_UNAVAILABLE; }
      admitted = true;
      deps.log({ event: "agent_source", company: claims.cid, source: "company_key", via, ...pinnedLog(allowed) });
      return undefined;
    },
    guard(bytes, headers, claims) {
      // The request as the guard checked it, before any source's own shape: each source below sends it its own way (a company's own Anthropic key: anthropicKeyCall, last).
      const checked = guardRequest(bytes, headers, claims.mdl, deps.modelLimits);
      if (endpoint !== undefined && checked.ok) {
        // Only a model the company registered, sent under the name the endpoint serves it by, priced and limited as its catalog model.
        const model = endpoint.connection.models.find((m) => m.name === checked.model);
        if (model === undefined) return ENDPOINT_MODEL;
        let limit: unknown;
        try { limit = endpoint.ai.maxOutputTokens?.(model.catalog.provider, model.catalog.modelId); } catch { limit = undefined; }
        const maxTokens = Math.min(checked.maxTokens, typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : OPENAI_AGENT_DEFAULT_MAX_OUTPUT_TOKENS);
        let translated: Record<string, unknown> | undefined;
        try { translated = toChatCompletions(JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>, model.name, maxTokens, "endpoint"); } catch { translated = undefined; }
        if (translated === undefined) return AGENT_CHAT_FEATURE;
        let forwarded: Buffer;
        try { forwarded = Buffer.from(JSON.stringify(translated)); } catch { return AGENT_CHAT_FEATURE; }
        endpoint.model = model;
        // Chat Completions drops the Anthropic cache markers; this outgoing request cannot request cache writes.
        return { ...checked, usesPromptCache: false, model: model.catalog.modelId, maxTokens, bytes: forwarded, headers: { "content-type": "application/json" }, path: endpoint.target.path };
      }
      if (chat !== undefined && checked.ok) {
        if (!OPENAI_AGENT_MODEL.test(checked.model)) return AGENT_CHAT_FEATURE;
        chatModel = checked.model;
        // Held to the model's own output limit (the price snapshot's row for this provider), else the default.
        let limit: unknown;
        try { limit = chat.ai.maxOutputTokens?.(checked.model); } catch { limit = undefined; }
        // OpenRouter: read the model's row of the live list ONCE. No row (or one the gateway does not admit) refuses here, before anything is translated.
        const policy = chat.provider === "openrouter" ? openRouterAdmittedPolicy(deps.openRouter, checked.model) : undefined;
        if (chat.provider === "openrouter" && policy === undefined) return AGENT_CHAT_FEATURE;
        // Ruling (b): a larger request is CLAMPED to the row's ceiling (the dearest output the hold, the wire cap and the proof cover), never refused.
        // The clamped value is what the hold, appliedMaxOutputTokens and the forwarded body all use.
        const maxTokens = Math.min(checked.maxTokens, typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : OPENAI_AGENT_DEFAULT_MAX_OUTPUT_TOKENS, policy?.max_completion_tokens ?? Number.POSITIVE_INFINITY);
        let translated: { body: Record<string, unknown>; path: string } | undefined;
        try { translated = agentUpstreamRequest(JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>, checked.model, maxTokens, chat.provider, policy); } catch { translated = undefined; }
        if (translated === undefined) return AGENT_CHAT_FEATURE;
        let forwarded: Buffer;
        try { forwarded = Buffer.from(JSON.stringify(translated.body)); } catch { return AGENT_CHAT_FEATURE; }
        // Keep admission tied to the translated body, which carries no prompt-cache write controls. Chat Completions or Responses: a per-model choice (agentUpstreamRequest).
        return { ...checked, usesPromptCache: false, maxTokens, bytes: forwarded, headers: { "content-type": "application/json" }, path: translated.path };
      }
      if (byo !== undefined && checked.ok) {
        // Only a model the company picked, sent as the id or profile it picked for it: Claude through InvokeModel, any other maker's model through Converse (a `global.` profile only on a connection that allows it).
        const id = Object.hasOwn(byo.connection.models, checked.model) ? byo.connection.models[checked.model] : undefined;
        if (id === undefined || !byoServable(id, byo.connection.allowGlobal)) return BYO_BEDROCK_MODEL;
        byoModel = id;
        return byoCall(checked, id, byo.connection.allowGlobal);
      }
      if (!checked.ok) return checked;
      return rovara === undefined ? anthropicKeyCall(checked) : rovaraGuard(checked, rovara.ai, rovara.disabled);
    },
    // DEC 238: the company's own Bedrock is priced at the dearer of its Bedrock row and the Anthropic row of the model it stands for
    // (like Vertex's), so the cap never counts less than either list price.
    alsoPricedAs(model) {
      if (byo === undefined) return [];
      // Only a Claude id has an Anthropic row to be priced against; any other maker's model is priced on its Bedrock row alone.
      return claudePricedAs(byo.connection.models, model);
    },
    line(claims, model) {
      if (rovara === undefined) return undefined;
      return { source: "rovara_ai", charge: rovara.ai.exempt.has(claims.cid) ? "exempt" : "customer", model };
    },
    async key(claims, signal) {
      if (!admitted) return "";
      if (rovara !== undefined) return rovara.marker;
      if (endpoint !== undefined) return endpoint.connection.key;
      if (byo !== undefined) {
        // The customer's role as THIS company (after the hold): a refusal is "not sent" ($0), in its own words.
        let got;
        try { got = await byo.deps.sessions.credentials(byo.row, byo.connection, signal); } catch { notSent = AGENT_UNAVAILABLE; return ""; }
        if (!got.ok) {
          notSent = got.reason === "refused" ? BYO_BEDROCK_REFUSED : AGENT_UNAVAILABLE;
          if (got.reason === "refused") await byo.deps.refused?.(claims.iss, claims.cid, byo.row).catch(() => undefined);
          return "";
        }
        byo.credentials = got.credentials;
        return byo.marker;
      }
      let key: string | undefined;
      try { key = await (boundKey?.() ?? keys.keyFor(claims.iss, claims.cid, chat?.provider ?? "anthropic", signal)); } catch { notSent = AGENT_UNAVAILABLE; return ""; }
      if (key === undefined) { notSent = AGENT_KEY_MISSING; return ""; }
      return key;
    },
    // The company's own address is never written into an answer (the agent reads what comes back): its base URL and host are scanned for like a key.
    answerEcho: () => (endpoint === undefined ? [] : addressEchoNeedles(endpoint.connection.baseUrl, endpoint.target.hostname)),
    // The endpoint's DNS answered an address the guard refuses: nothing was sent, in fixed words.
    notSent: () => endpoint?.refused === "address" ? ENDPOINT_REFUSED : endpoint?.refused === "busy" ? ENDPOINT_BUSY : notSent,
    providerFailure: (status, body) => {
      if (endpoint !== undefined) {
        // An error answer (a redirect included: never followed) carries no output: never charged. A refused key is the company's to fix.
        if (status === 401 || status === 403) {
          if (claimsOf !== undefined) { const who = claimsOf; void (async () => { try { await keys.refused?.(who.iss, who.cid, "endpoint"); } catch { /* a warning never changes a call */ } })(); }
          return { charged: false, refusal: AGENT_KEY_REFUSED };
        }
        return { charged: false, refusal: PROVIDER_ERROR, quotaSpent: openAiQuotaSpent(status, body) };
      }
      if (chat !== undefined) {
        // An error answer carries no output (OpenAI and OpenRouter bill only what they generate): never charged. A refused key is the
        // company's to fix (marked on its settings page), in fixed words; nothing from the answer is echoed.
        // A model OpenAI has switched off (our table, past its date): whichever refusal OpenAI answers it with (its status for a shut-down model is not documented), it is the model that is gone, not the key:
        // the retired words with the replacement, and the key is not marked refused.
        const gone = RETIRED_ANSWER_STATUSES.has(status) ? retiredAnswerRefusal(deps.catalog, chat.provider, chatModel, clockOf(deps)) : undefined;
        if (gone !== undefined) return { charged: false, refusal: gone };
        if (status === 401 || status === 403) {
          if (claimsOf !== undefined) { const who = claimsOf; void (async () => { try { await keys.refused?.(who.iss, who.cid, chat.provider); } catch { /* a warning never changes a call */ } })(); }
          // A 403 can be this model only (the key's project does not allow it): the company's reachable list marks it, never the whole key.
          notifyModelDenied(deps.agentAi?.modelDenied, status, claimsOf, chat.provider, chatModel, chatDeniedWhy(chat.provider, body));
          return { charged: false, refusal: AGENT_KEY_REFUSED };
        }
        return { ...chatProviderFailure(deps.catalog, status, chat.provider, chatModel, clockOf(deps)), quotaSpent: openAiQuotaSpent(status, body) };
      }
      if (byo !== undefined) {
        // A Bedrock error answer carries no output: nothing used, never charged (AWS bills the customer only for what it generated).
        // A refusal of the role means the session is no longer good: the next call assumes it again.
        if (status === 403 && body !== undefined && BEDROCK_MODEL_ACCESS_WORDS.test(Buffer.from(body).toString("utf8"))) {
          notifyModelDenied(deps.agentAi?.modelDenied, status, byo.row, "bedrock", byoModel, "not_switched_on");
          return { charged: false, refusal: BYO_BEDROCK_MODEL_NOT_ENABLED };
        }
        if (status === 401 || status === 403) { byo.deps.sessions.forget(byo.row); void byo.deps.refused?.(byo.row.iss, byo.row.cid, byo.row).catch(() => undefined); return { charged: false, refusal: BYO_BEDROCK_REFUSED }; }
        if (status === 429 && BEDROCK_BYO_REGION.test(byo.connection.region)) return { charged: false, refusal: byoBedrockQuota(byo.connection.region), reason: "bedrock_429" };
        // A 400 is Bedrock's ValidationException on the request itself: logged as a fixed class (never its text or the request), and answered with the fixed "refused this request" sentence (still 502 provider_error).
        const validation = bedrockValidationReason(status, body);
        return validation === undefined ? { charged: false, refusal: PROVIDER_ERROR } : { charged: false, refusal: PROVIDER_REFUSED, reason: validation };
      }
      if (rovara !== undefined) return rovaraProviderFailure(status, body);
      // The provider refused the company's key: an explicit rejection before any generation, free; the company must connect a working key.
      return status === 401 || status === 403 ? { charged: false, refusal: AGENT_KEY_REFUSED } : base.providerFailure(status, body);
    },
  };
}
/** An OpenAI or OpenRouter error answer other than a refused key: free; a 404 is a model the key's endpoint does not serve (AGENT_MODEL_NOT_ON_KEY), anything else the fixed provider error. */
const chatProviderFailure = (catalog: GatewayDependencies["catalog"], status: number, provider: OpenAiAgentProvider, model: string | undefined, nowMs: number): { charged: false; refusal: RouteRefusal } => ({
  charged: false,
  // A 404 for a model OpenAI has retired says so and names the replacement (retiredModelRefusal); any other 404 is the fixed model-not-on-key words.
  refusal: status === 404 ? retiredAnswerRefusal(catalog, provider, model, nowMs) ?? AGENT_MODEL_NOT_ON_KEY : PROVIDER_ERROR,
});
/** The clock of a route: the install's, else the wall clock. */
const clockOf = (deps: Pick<GatewayDependencies, "now">): number => deps.now?.() ?? Date.now();
/** Own-key admission with a saved fallback: the refusal for a call naming a model OpenAI has already switched off (undefined: none does, or not an OpenAI key, or the model is not checked here). */
function retiredCallRefusal(catalog: GatewayDependencies["catalog"], provider: OpenAiAgentProvider, checkModel: boolean, models: readonly string[], nowMs: number): RouteRefusal | undefined {
  if (provider !== "openai" || !checkModel) return undefined;
  for (const model of models) { const row = retiredRowOf(catalog, model, nowMs); if (row !== undefined) return retiredModelRefusal(row, nowMs); }
  return undefined;
}
/** The dated retirement the live catalog holds for an OpenAI model that is past its day (undefined: none, or no live catalog). */
function retiredRowOf(catalog: GatewayDependencies["catalog"], model: string, nowMs: number): RetiredModelRow | undefined {
  const found = catalog?.retiredAt?.("openai", model, nowMs);
  return found === undefined ? undefined : { model, on: found.on, ...(found.replacement === undefined ? {} : { replacement: found.replacement }) };
}
/** The refusal statuses OpenAI may answer a switched-off model with (undocumented): 400, 403, 404 and 410. */
const RETIRED_ANSWER_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 410]);
/** OpenAI's 404 for a model it has switched off, in the retired model's words (undefined: not an OpenAI call, no model, or not shut down). */
function retiredAnswerRefusal(catalog: GatewayDependencies["catalog"], provider: OpenAiAgentProvider, model: string | undefined, nowMs: number): RouteRefusal | undefined {
  const row = provider === "openai" && model !== undefined ? retiredRowOf(catalog, model, nowMs) : undefined;
  return row === undefined ? undefined : retiredModelRefusal(row, nowMs, 404);
}
/** A not_found refusal's method and pathname for the log: at most 120 printable ASCII characters, the query only as a yes/no. */
function notFoundWhere(request: GatewayRequest): Pick<RefusedLog, "method" | "path" | "query"> {
  const at = request.url.indexOf("?");
  const path = (at < 0 ? request.url : request.url.slice(0, at)).replace(/[^\x21-\x7e]/gu, "?").slice(0, 120);
  return { method: String(request.method).replace(/[^A-Z]/gu, "").slice(0, 10), path, query: at >= 0 };
}
/** The agent route with the one query the Anthropic SDK beta client adds. */
const AGENT_BETA_URL = "/v1/messages?beta=true";
/** The purpose a step reserves (learning, answers), or undefined for any task step. */
const tokenPurpose = (step: string): "learning" | "answers" | undefined => step === LEARNING_STEP ? "learning" : step === ANSWERS_STEP ? "answers" : undefined;
function routeFor(deps: GatewayDependencies, request: GatewayRequest): GatewayRoute | ProductControl | undefined {
  if (request.method !== "POST") return undefined;
  // The Anthropic SDK's beta client (Pi's anthropic-messages runtime on hosted workers) posts to /v1/messages?beta=true. Accept exactly that
  // one query besides the bare path; any other query stays not_found.
  if (request.url === "/v1/messages" || request.url === AGENT_BETA_URL) return agentRoute(deps);
  if (request.url.startsWith(LEARNING_PATH_PREFIX)) {
    if (request.url.length > 2048) return undefined;
    const at = request.url.indexOf("?");
    try { return deps.learning?.route(at < 0 ? request.url : request.url.slice(0, at), at < 0 ? "" : request.url.slice(at + 1)); } catch { return undefined; }
  }
  if (request.url.startsWith(ANSWERS_PATH_PREFIX)) {
    if (request.url.length > 2048) return undefined;
    const at = request.url.indexOf("?");
    try { return deps.answers?.route(at < 0 ? request.url : request.url.slice(0, at), at < 0 ? "" : request.url.slice(at + 1)); } catch { return undefined; }
  }
  if (deps.product === undefined || !request.url.startsWith(PRODUCT_ROUTE_PREFIX) || request.url.length > 2048) return undefined;
  const at = request.url.indexOf("?");
  try { return deps.product.route(at < 0 ? request.url : request.url.slice(0, at), at < 0 ? "" : request.url.slice(at + 1), request.headers); } catch { return undefined; }
}
/** What a review session is bound to: the company, project, task, workspace, run, grant, model, source and accounting mode, so a session can only fund calls of the review (and source) that opened it. Empty without a grant. */
function reviewBindOf(claims: TaskClaims, scope: MeterScope, route: GatewayRoute, customerReview: boolean): string {
  const grant = claims.reviewer;
  return grant === undefined ? "" : JSON.stringify([scope.cid, scope.pid, scope.tid, claims.ws, claims.op, grant.kind, grant.slot, claims.mdl[0], route.payer, route.provider, route.chargeSource, customerReview ? "per_call" : "session_ceiling"]);
}
/**
 * TE2: the receipt a review session's hold shows in its run's record (`ReserveInput.runReceipt`): a whole-ceiling review holds no charge receipt, so without it the run's charges could not be read at all. Only where the source
 * can be named; it changes nothing about how the hold is held or settled.
 */
function sessionRunReceiptOf(claims: TaskClaims, source: ChargeSource | undefined, model: ChargeReceiptV1["model"], ceilingMicros: number, at: number, price: ResolvedPrice): { runReceipt?: ChargeReceiptV1 } {
  return source === undefined ? {} : { runReceipt: initialCharge(claims, model, source, ceilingMicros, at, price) };
}
/** The price class of an OpenRouter call that has no worst case to hold ("free", or "unknown" for a router or an unreadable price), else undefined. */
function unpricedClassOf(policy: OpenRouterPolicy | undefined): "free" | "unknown" | undefined { return policy === undefined || policy.class === "priced" ? undefined : policy.class; }
type ReviewSession = NonNullable<Awaited<ReturnType<ReviewerGrantStore["read"]>>>;
/** A review session that is open, this review's own, inside its time and with room left in its ceiling: an own-Bedrock review call may start on it. */
const reviewUsable = (session: ReviewSession, bind: string, nowSeconds: number): boolean => session.status === "open" && session.bind === bind && session.endsAt > nowSeconds && session.roomMicros >= 1;
/** The session of this review has already used up its ceiling (an own-Bedrock review is checked after its calls, so only a used-up ceiling stops the next one). */
const reviewSpent = (session: ReviewSession | undefined, bind: string): boolean => session !== undefined && session.status === "open" && session.bind === bind && session.roomMicros < 1;
/** The meter may replace a missing-usage hold with a history estimate: not for a run-priced call, own Bedrock, or a project's own gateway (its reported cost is a floor the estimate must never go under). */
const provisionalAllowed = (claims: TaskClaims, customerBedrock: boolean, route: GatewayRoute): boolean => claims.runPrice === undefined && !customerBedrock && route.reportedFloor !== true;
/** GATEWAY-PRICING-1: whether a settle reads the provider's reported cost: every receipted call, and a project's own gateway even without receipts. */
const readsReportedCost = (charge: unknown, route: GatewayRoute): boolean => charge !== undefined || route.reportedFloor === true;
/** A call with no usage in its answer keeps its hold: a run-priced call, and a project's own gateway (whose reported cost is only a floor under it). */
const keepsHoldWithoutUsage = (claims: TaskClaims | undefined, route: GatewayRoute, usage: TokenUsage | undefined): boolean => (claims?.runPrice !== undefined || route.reportedFloor === true) && (!validUsage(usage) || !hasUsage(usage));
/** The settle input that says a project's own gateway's reported cost is only a floor. */
const reportedFloorOf = (route: GatewayRoute): { reportedFloor?: true } => route.reportedFloor === true ? { reportedFloor: true } : {};
/**
 * A project's own gateway's reported cost, bounded by the call itself (gateway-cost.ts gatewayCostBound): above the bound it counts as exactly the bound and the clamp is logged. Other routes, and no cost, pass through.
 */
function boundedGatewayCost(route: GatewayRoute, reported: number | undefined, usage: TokenUsage | undefined, reservationMicros: number, ceiling: number | undefined, log: (event: GatewayLogEvent) => void): number | undefined {
  if (route.reportedFloor !== true || reported === undefined) return reported;
  const tokens = validUsage(usage) ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : 0;
  const bound = gatewayCostBound(reservationMicros, tokens, unknownModelRate(undefined, ceiling));
  if (reported <= bound) return reported;
  log({ event: "gateway_cost_clamped", reportedMicros: reported, boundMicros: bound });
  return bound;
}
/**
 * A call cut after the gateway had reported its cost (client left, deadline, task end) counts the larger of that cost and the estimate of what was used so far. Above the hold the estimate path is given up
 * (undefined): the settle then keeps max(hold, reported). Other routes pass through.
 */
export function failedWithGatewayCost(route: GatewayRoute, failed: number | undefined, reported: number | undefined, reservationMicros: number): number | undefined {
  if (route.reportedFloor !== true || failed === undefined || reported === undefined) return failed;
  const known = Math.max(failed, reported);
  return known > reservationMicros ? undefined : known;
}
/** A project's own gateway has no price row to correct an estimate against (estimatedReceipt): nothing is recorded as a pending estimate for it. */
const pendingEstimate = (route: GatewayRoute, record: EstimatedSettlement | undefined): EstimatedSettlement | undefined => route.reportedFloor === true ? undefined : record;
/** The OpenRouter hold of one call: its estimate and the price it settles at, or the status to refuse with (no admitted row, or a request the row cannot hold). A free or unknown-price model has no worst case: it is held at ONE micro (an override, not a max with the token estimate) and settled at what OpenRouter reports. */
function openRouterHoldOf(policy: OpenRouterPolicy | undefined, unpricedAdmitted: boolean | undefined, price: ResolvedPrice, estimate: number, inputCeiling: number, maxTokens: number): { estimate: number; settlementPrice?: ResolvedPrice } | { refuse: 400 | 409 } {
  if (!openRouterAdmitted(policy, unpricedAdmitted)) return { refuse: 409 };
  try {
    // DEC 254zzz330: admission stays at the dearer rate; actual completion includes reasoning. The money core takes max(this token floor, reported debit).
    if (policy.class !== "priced") return { estimate: openRouterHold(policy, inputCeiling, maxTokens) };
    return { estimate: Math.max(estimate, openRouterHold(policy, inputCeiling, maxTokens)), settlementPrice: { ...price, outputMicrosPerMTok: Number(openRouterDecimal(policy.pricing.completion) / 1_000_000n) } };
  } catch { return { refuse: 400 }; }
}
/** The charge source of this call (who pays the provider): the route's own for company Bedrock, else what the install's receipts say, else the route's. */
function paidSourceOf(deps: GatewayDependencies, route: GatewayRoute, customerBedrock: boolean, claims: TaskClaims, model: string): ChargeSource | undefined {
  return customerBedrock || deps.chargeReceipts === undefined ? route.chargeSource : deps.chargeReceipts.source(claims, model, route.chargeSource);
}
/**
 * WHO PAYS THE PROVIDER, once (OPENROUTER-LIVE PR3 2.1): a call on the customer's OWN credential (every company key, own Bedrock, custom endpoint; reviews and media included) is checked AFTER it runs (spend-first); only a call
 * billed by Rovara (Rovara's AI, the install key) is reserved first. Two locks: the source's billing says the customer's account pays, and its kind is a company key, so a Rovara AI source can never be spend-first. A call whose
 * source cannot be resolved (no `chargeReceipts` and no run price) stays reserve-first: nobody to tell, no settled amount to trust. A review is the same: per call and spend-first on the customer's own credential, the grant's whole
 * ceiling held up front only when Rovara pays.
 */
function fitOf(route: GatewayRoute, paid: ChargeSource | undefined): Fit {
  const ownKey = route.ownKey === true || (paid?.billing === "external_provider" && paid.source.kind === "company_key");
  return ownKey ? "spend-first" : "reserve";
}
/**
 * A customer-paid call whose bill passed its own hold (own Bedrock, OpenRouter at a listed price), logged with the figures. `latched` (event `customer_source_over_reservation`): the bill passed the call's
 * ceiling too, and the meter latches the source stop from the same receipt and ceiling. Otherwise (`customer_source_over_estimate`) the fair estimate was low and nothing stops.
 */
function logCustomerOverReservation(log: (event: GatewayLogEvent) => void, route: GatewayRoute, receipt: ChargeReceiptV1, company: string, observed: number, held: number, ceiling: number | undefined): void {
  if (receipt.billing !== "external_provider" || (route.payer !== "bedrock_byo" && route.provider !== "openrouter") || observed <= held) return;
  const latched = customerSourceOverage(receipt, ceiling);
  log({ event: latched ? "customer_source_over_reservation" : "customer_source_over_estimate", source: route.payer === "bedrock_byo" ? "bedrock_byo" : "openrouter", company, costMicros: observed, heldMicros: held, overageMicros: observed - held,
    iss: receipt.issuer, pid: receipt.project, routeClass: routeClassOf(route), stopId: `${receipt.callId}:${receipt.revision}`, ...(ceiling === undefined ? {} : { ceilingMicros: ceiling }), latched });
}
/**
 * B5-HOLDS: the most an own-Bedrock call held at the size-based estimate (`sizedHold`) can cost, or undefined when its hold already is that most (byte-counted holds, OpenRouter's own policy hold) or no most
 * can be proven (input not bounded, inline media). The same pricing as the hold (`estimateCall`: the dearest rate of every tier the input can reach, cache rates unless the input is plain, the tool
 * allowance, the whole output cap) with the text counted at ONE token per UTF-8 byte instead of `REQUEST_SIZE_PER_TOKEN` bytes: no tokenizer emits more tokens than the bytes it reads (byte-level BPE, and
 * byte fallback, emit at least one byte per token), and a message's JSON framing is longer than its framing tokens. That is family-independent, so no per-model table or margin is needed.
 */
function ceilingOf(route: GatewayRoute, sized: boolean, guarded: { bytes: Buffer; maxTokens: number; hasTools: boolean; inputBounded: boolean; usesPromptCache?: boolean; images?: { dataBytes: number; tokens: number } | undefined; media?: { dataBytes: number } | undefined }, price: ResolvedPrice, estimate: number): number | undefined {
  if (route.payer !== "bedrock_byo" || !sized || !guarded.inputBounded || guarded.media !== undefined) return undefined;
  let ceiling: number;
  try { ceiling = estimateCall(holdInputTokens(guarded, false), guarded.maxTokens, price, guarded.hasTools ? TOOL_INPUT_ALLOWANCE_TOKENS : 0, guarded.usesPromptCache !== true); } catch { return undefined; }
  return ceiling > estimate && ceiling < Number.MAX_SAFE_INTEGER ? ceiling : undefined;
}
/** B5-HOLDS: what a customer-paid call's `settled` line adds so hold accuracy can be measured from the log alone (amounts and counts only). */
const ceilingInput = (ceiling: number | undefined): { ceilingMicros?: number } => ceiling === undefined ? {} : { ceilingMicros: ceiling };
function holdAccuracyFields(route: GatewayRoute, held: number, ceiling: number | undefined, input: { bytes: number } | undefined, usage: TokenUsage | undefined): Pick<Extract<GatewayLogEvent, { event: "settled" }>, "payer" | "heldMicros" | "ceilingMicros" | "textBytes" | "inputTokens"> {
  const payer = route.payer === "bedrock_byo" ? "bedrock_byo" as const : route.provider === "openrouter" ? "openrouter" as const : undefined;
  if (payer === undefined) return {};
  return { payer, heldMicros: held, ...(ceiling === undefined ? {} : { ceilingMicros: ceiling }), ...(input === undefined ? {} : { textBytes: input.bytes }), ...(usage === undefined ? {} : { inputTokens: usage.input + usage.cacheRead + usage.cacheWrite }) };
}
/** The meter's class of a route (GATEWAY-LIMIT-1215): product, the side-call purposes, else agent. */
const routeClassOf = (route: GatewayRoute): "product" | "agent" | "answers" | "learning" => route.product ? "product" : route.purpose ?? "agent";
/** GATEWAY-LIMIT-1215: the line a refusal by a source stop writes: the call's issuer, company and project, and the stop that refused (its row, id, time and figures). Ids and amounts only. */
function logSourceStopRefused(log: (event: GatewayLogEvent) => void, route: GatewayRoute, scope: MeterScope, reserved: ReserveResult): void {
  if (!isSourceStopRefusal(reserved) || reserved.ok || reserved.reason === "busy") return;
  const stop = reserved.stop;
  const source = route.payer === "bedrock_byo" ? "bedrock_byo" : route.provider === "openrouter" ? "openrouter" : stop?.source;
  if (source === undefined) return;
  log({ event: "source_stop_refused", iss: scope.iss, cid: scope.cid, pid: scope.pid, source, routeClass: routeClassOf(route), stopClass: stop?.routeClass ?? "legacy", ...(stop?.pid === undefined ? {} : { stopPid: stop.pid }),
    ...(stop?.stopId === undefined ? {} : { stopId: stop.stopId }), ...(stop?.stoppedAt === undefined ? {} : { stoppedAt: stop.stoppedAt }), ...(stop?.costMicros === undefined ? {} : { costMicros: stop.costMicros }), ...(stop?.heldMicros === undefined ? {} : { heldMicros: stop.heldMicros }),
    ...(stop?.costMicros === undefined || stop.heldMicros === undefined ? {} : { overageMicros: stop.costMicros - stop.heldMicros }) });
}
/** LIMIT-001: an agent task's call holds its worst case against the task's limit even on the customer's own key; the product routes (the app-test limit) do not. */
/** An own-key agent call (not a product route, not a review) holds its input at the size-based count (`estimateInputTokens`). */
const sizedHold = (route: GatewayRoute, fit: Fit, claims: TaskClaims): boolean => !route.product && fit === "spend-first" && claims.reviewer === undefined;
/** The input tokens a call's hold counts: its text (the body less inline images and media) per `estimateInputTokens`, plus the images' own fixed count (inline media is added by `estimateCall`). */
const holdInputTokens = (guarded: { bytes: Buffer; images?: { dataBytes: number; tokens: number } | undefined; media?: { dataBytes: number } | undefined }, sized: boolean): number =>
  estimateInputTokens(guarded.bytes.length - (guarded.images?.dataBytes ?? 0) - (guarded.media?.dataBytes ?? 0), sized) + (guarded.images?.tokens ?? 0);
/** The step names of the two company-key purposes in the month's split (their tokens' own step is a long route name): answers and the learning calls. */
const PURPOSE_STEP = { answers: "answer", learning: "learning" } as const;
/** The task's step, for the company's month by AI source and by step (`ReserveInput.step`): the agent route's calls by their task step, the answers and learning calls by their purpose; the product routes name none. */
const stepOf = (route: GatewayRoute, step: string): { step?: string } => route.product ? {} : { step: route.purpose === undefined ? step : PURPOSE_STEP[route.purpose] };
const taskHold = (route: GatewayRoute): { holdTask?: true } => route.product ? {} : { holdTask: true };
/**
 * AI-ALLOWANCE 1214: the caps a call is held to with the company's one-time Rovara AI allowance: `rovaraAllowance` is dropped from whatever the caps source answered, then set again only for a call billed to the company by Rovara
 * (`line.charge` "customer"; an operator-exempt company's calls are not drawn down) of a company with an allowance record. When the record does not read or the read failed: caps that `validCaps` refuses (fail closed).
 */
export async function allowanceCaps(reader: RovaraAllowanceReader | undefined, caps: Caps, line: BillLine | undefined, cid: string, signal: AbortSignal, wait: <T>(operation: Promise<T>) => Promise<T> = (operation) => operation): Promise<Caps> {
  // Anything that is not caps is left for `validCaps` to refuse.
  if (caps === null || typeof caps !== "object") return caps;
  const { rovaraAllowance: _dropped, ...rest } = caps;
  void _dropped;
  if (publicCompany(cid) && line !== undefined && (reader === undefined || line.charge !== "customer")) return ALLOWANCE_UNREADABLE;
  if (reader === undefined || line?.charge !== "customer") return rest;
  let amount: number | null | undefined;
  try { amount = await wait(reader.allowanceFor(cid, signal)); } catch { return ALLOWANCE_UNREADABLE; }
  if (amount === null || (publicCompany(cid) && amount !== PUBLIC_ALLOWANCE)) return ALLOWANCE_UNREADABLE;
  return amount === undefined ? rest : { ...rest, rovaraAllowance: amount };
}
async function fundedCaps(deps: GatewayDependencies, caps: Caps, cid: string, payer: string | undefined, bill: BillLine | undefined,
  signal: AbortSignal, wait: <T>(operation: Promise<T>) => Promise<T>): Promise<Caps> {
  if (!await fundingAllows(deps.publicFunding, cid, payer, bill, signal, wait)) return ALLOWANCE_UNREADABLE;
  return allowanceCaps(deps.rovaraAllowance, caps, bill, cid, signal, wait);
}

/** What `allowanceCaps` answers when the allowance does not read: caps `validCaps` refuses, so the call is answered 503 before anything is held. */
const ALLOWANCE_UNREADABLE = Object.freeze({}) as unknown as Caps;
/** What a refused hold answers: the status, words and fields (the refusal log's cap and reason, and whether the company's overrun busy line is counted). */
interface ReserveAnswer { status: number; code: string; message: string; headers?: Readonly<Record<string, string>>; limit?: string; after?: AfterSpend; figures?: TaskFigures | undefined; cap?: MeterItem; reason?: RefusedLogReason; overrunBusy?: true }
async function answerReserveRefusal(reserved: Extract<ReserveResult, { ok: false }>, ctx: { route: GatewayRoute; fit: Fit; estimate: number; scope: MeterScope; caps: Caps; upkeep: boolean; signal: AbortSignal; wait: <T>(operation: Promise<T>) => Promise<T> }): Promise<ReserveAnswer> {
  if (reserved.reason === "busy") {
    return reserved.overrunInFlight === true ? { status: 429, code: "busy", message: OVERRUN_BUSY_MESSAGE, headers: { "retry-after": String(OVERRUN_BUSY_RETRY_SECONDS), [OVERRUN_BUSY_HEADER]: "1" }, overrunBusy: true } : { status: 503, code: "unavailable", message: "model access unavailable", reason: "meter_busy" };
  }
  if (reserved.held) return { status: 429, code: "budget_held", message: "budget is held by another call", headers: { "retry-after": "2" } };
  // The routes word a permanent refusal from the amount the call had to FIT (its hold, or one micro for a spend-first call: never "this call costs too much" for a limit that was passed by spend).
  const after = afterSpend(ctx.fit, reserved.limit), fitAmount = fitMicrosFor(reserved.item, ctx.fit, ctx.estimate, taskHold(ctx.route).holdTask === true);
  const own = ctx.route.capRefusal !== undefined ? await ctx.wait(ctx.route.capRefusal({ reason: reserved.reason, item: reserved.item }, ctx.scope, ctx.caps, fitAmount, ctx.signal)) : ctx.upkeep && reserved.item === "upkeep" ? upkeepRefusal(ctx.caps, fitAmount) : undefined;
  const figures = taskFigures(reserved);
  if (own === undefined) return { status: 422, code: "budget_exceeded", message: ctx.route.prefix[reserved.item], limit: reserved.item, cap: reserved.item, ...(after === undefined ? {} : { after }), figures };
  return { status: own.status, code: own.code, message: own.message, ...(own.headers === undefined ? {} : { headers: own.headers }), ...(own.limit === undefined ? {} : { limit: own.limit }), cap: reserved.item, ...(own.limit === undefined || after === undefined ? {} : { after }), ...(own.limit === undefined ? {} : { figures }) };
}
/** Core also used directly by the in-process harness. One deadline covers request, dependencies, transport, streaming and backpressure. */
export async function handleGateway(deps: GatewayDependencies, request: GatewayRequest, sink: GatewaySink): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort(); request.signal?.addEventListener("abort", abort, { once: true });
  const now = deps.now ?? Date.now;
  const duration = Math.min(deps.timeoutMs ?? CALL_HARD_CEILING_MS, CALL_HARD_CEILING_MS);
  const startedAt = now();
  let deadline = startedAt + duration;
  let endedTimer: ReturnType<typeof setTimeout> | undefined;
  let timer = setTimeout(abort, duration);
  const shortenDeadline = (end: number) => {
    deadline = Math.min(deadline, end);
    clearTimeout(timer); timer = setTimeout(abort, Math.max(0, deadline - now()));
  };
  let rejectAbort!: (reason: Error) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // Observe the rejection even if abort happens while awaiting a non-cancellable meter transaction.
  void aborted.catch(() => undefined);
  const onAbort = () => rejectAbort(new Error("provider unavailable"));
  controller.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal?.aborted) abort();
  const wait = async <T>(operation: Promise<T>): Promise<T> => {
    if (now() >= deadline || controller.signal.aborted) { void operation.catch(() => undefined); abort(); throw new Error("provider unavailable"); }
    return Promise.race([operation, aborted]);
  };
  const log = (event: GatewayLogEvent) => { try { deps.log?.(event); } catch { /* Observability never changes settlement. */ } };
  let head = false;
  let reservation: Reservation | undefined;
  let route: GatewayRoute | undefined;
  let callClaims: TaskClaims | undefined;
  let cost = 0;
  let estimated = true;
  let appliedMaxOutputTokens = 0;
  let reservedMicros = 0;
  /** B5-HOLDS: the call's ceiling when it is above its hold (`ceilingOf`), else undefined. */
  let reservedCeiling: number | undefined;
  let charge: ChargeReceiptV1 | undefined;
  let customerReview = false;
  // How this call must fit its limits (meter.ts `Fit`): decided once from who pays the provider, before the hold, and followed by every later step (the settle, the hold sweep, a correction).
  let fit: Fit = "reserve";
  // DEC 254zzz41: a review's first call holds the grant's whole ceiling (`held`) and opens the session that keeps it (`heldKept`); every call of a review debits that session
  // and holds nothing of its own (`sessionCall`: what it debited and gives back when it finishes).
  let held: Reservation | undefined; let heldKept = false; let pendingOpen: Promise<unknown> | undefined;
  let sessionCall: { debited: number; claims: TaskClaims } | undefined;
  let provider: ProviderResponse | undefined;
  let settlementPrice: ResolvedPrice | undefined;
  let settlementUsage: TokenUsage | undefined;
  let settlementReported: number | undefined;
  let settlementModel: string | undefined;
  let settlementKind: PriceKind = "chat";
  let cacheWritesForbidden = false;
  // The price class of an OpenRouter call (openrouter-policy.ts): "free" and "unknown" have no worst case to hold and settle at what OpenRouter reports (settleChargeAmount's first branch).
  let unpriced: "free" | "unknown" | undefined;
  // The call never left the process, or the provider refused it before generating: a receipt may say "was not sent" only for this (never from an amount of 0: a free call that ran also costs 0).
  let notSentState = false;
  // The call was handed to the provider transport (it may have reached the provider): a 5xx after it is released only when `notSentState` says so (RELEASED_FAULT_HEADER).
  let sent = false;
  // When the call was handed to the provider: the time bound on reasoning a broken stream never showed (failed-call.ts, BC-1218). NaN until sent: no bound, the hold stands.
  let sentAt = Number.NaN;
  // BC2-1219 (owner 2026-12-19, F2): when the gateway read the provider's FIRST stream event (the first bytes of the answer it streams): the time bound starts here,
  // not at the send (queueing and prompt prefill are not generation). NaN until then: the bound falls back to the send (reasoningElapsedMs).
  let firstEventAt = Number.NaN;
  // GT-1220 (REVIEW-BC2-2279 B1): the other stream times the `settled` line reports (stream-timing.ts), all on the gateway's own clock: the provider's response head, the first output a caller can see, and when the stream ended. NaN until they happen.
  const times = new StreamTimes();
  const unexpectedRouterWrite = (value: TokenUsage | undefined): boolean => cacheWritesForbidden && (value?.cacheWrite ?? 0) > 0;
  // How the call ended, for an events route's settle: the refusal word last answered, or a complete answer.
  let refusedCode: string | undefined; let completed = false;
  let early: TokenUsage | undefined;
  let usage: UsageReader | undefined;
  // How a call that failed after it was sent ended (failed-call.ts): who stopped it, how far it got, and what the hold counted as input.
  let failure: { cause: FailedCallCause; phase: FailedCallPhase } | undefined;
  let providerFault = false; let stoppedByUs = false; let received = 0; let streamed = false;
  let failureInput: { bytes: number; fixedTokens: number; media: MediaEstimate | undefined; plainInput: boolean; reasoningUnseen: boolean } | undefined;
  let answerBroke = false;
  // The settle, run once: early for a route that sends its cost in the head, else in the finally. Its result says what was written.
  let settled: { ok: boolean; micros: number; estimated: boolean } | undefined; let settling = false;
  // How far the answer got: the larger of what the usage reader saw in the stream passed on and what the transport saw as it read it (reasoning and held text included).
  // UNDEFINED when neither counts progress (the OpenAI, Gemini and product-Bedrock readers do not): the caller then uses the bytes received, never "nothing came" (an under-count).
  const streamProgress = (): StreamProgress | undefined => {
    let a: StreamProgress | undefined; let b: StreamProgress | undefined;
    try { a = usage?.progress?.(); } catch { a = undefined; }
    try { b = provider?.progress?.(); } catch { b = undefined; }
    if (a === undefined && b === undefined) return undefined;
    return { events: Math.max(a?.events ?? 0, b?.events ?? 0), outputBytes: Math.max(a?.outputBytes ?? 0, b?.outputBytes ?? 0) };
  };
  const settleOnce = async (): Promise<{ ok: boolean; micros: number; estimated: boolean } | undefined> => {
    if (settling || (reservation === undefined && sessionCall === undefined) || route === undefined) return settled;
    settling = true;
    try {
      // Negotiated receipts may use authoritative provider money independently of token coverage.
      if (readsReportedCost(charge, route) && settlementReported === undefined) {
        try { const reported = provider?.reportedCostMicros?.(); if (typeof reported === "number" && Number.isSafeInteger(reported) && reported > 0) settlementReported = reported; } catch { /* Missing evidence remains provisional. */ }
      }
      if (settlementUsage === undefined && !completed) settlementUsage = usageReportedBeforeFailure({ failure, usage, route, provider, reportedCost: settlementReported });
      settlementReported = boundedGatewayCost(route, settlementReported, settlementUsage, reservedMicros, deps.cautiousCeiling, log);
      // Tokens cannot release OpenRouter request/cache fees, but remain evidence of an above-hold debit.
      let retainMissingUsage = keepsHoldWithoutUsage(callClaims, route, settlementUsage);
      if (route.provider === "openrouter") {
        let complete = false;
        try { complete = provider?.reportedCostComplete?.() !== false; } catch { /* An unreadable provenance keeps the hold. */ }
        if (settlementReported === undefined || !complete || unexpectedRouterWrite(settlementUsage)) retainMissingUsage = true;
      }
      // A failed OpenRouter call that RECEIVED its complete, final reported cost (the usage chunk arrived after the answer ended, then the stream broke, or WE cut the call after it) settles at that cost
      // when it is within the hold; above the hold it keeps the known-debit rule (estimated, above the hold, alarm and source stop) as before, logged `failed: true`.
      // Only when the PROVIDER's stream broke or WE cut it, and no token usage was read (a fault of the gateway's own keeps the hold),
      // and not for a cache write the route forbids (it keeps the debit rule above). A call with no / incomplete reported cost is an estimate of use below (a provider-broken stream keeps the hold).
      let failedWithReportedCost = false;
      if (route.provider === "openrouter" && (failure?.cause === "provider" || failure?.cause === "aborted") && !completed && (settlementUsage === undefined || !hasUsage(settlementUsage)) && charge?.billing === "external_provider" && settlementReported !== undefined && !unexpectedRouterWrite(settlementUsage)) {
        try { failedWithReportedCost = provider?.reportedCostComplete?.() === true && provider.reportedCostFinal?.() === true; } catch { failedWithReportedCost = false; }
      }
      let estimateRecord: EstimatedSettlement | undefined;
      // A call that failed after it was sent and reported no usage: what was used, not the hold (a free call is the not-sent receipt below). Rovara's own Bedrock: any failure
      // after the send; every other route (the company's own key): a call WE cut, or a stream the provider broke after output began (BC-1218) or, on a Claude route, before it (BC2-1219) (cutCallMicros), the one place the task-end cut, a client disconnect and the deadline settle.
      let failedMicros: number | undefined;
      if (unpriced === undefined && failure !== undefined && cost > 0 && !completed && settlementUsage === undefined && !failedWithReportedCost && settlementPrice !== undefined && failureInput !== undefined) {
        const measured = usage?.actualInputTokens?.(); const progress = streamProgress();
        failedMicros = cutCallMicros({ ownBedrock: route.settlesFailedCalls === true, provider: route.provider, reportedMicros: settlementReported, reportedFloor: route.reportedFloor, ...failure, inputBytes: failureInput.bytes, fixedInputTokens: failureInput.fixedTokens, media: failureInput.media, ...(measured === undefined ? {} : { inputTokens: measured }), outputBytes: failure.phase === "after_output" ? Math.max(progress?.outputBytes ?? 0, progress === undefined || !streamed ? received : 0) : 0, ...(progress === undefined ? { outputBytesPerToken: FAILED_CALL_RECEIVED_BYTES_PER_TOKEN } : {}), reasoningUnseen: failureInput.reasoningUnseen, elapsedMs: reasoningElapsedMs(now(), sentAt, firstEventAt), wholeAnswer: !streamed && provider !== undefined, price: settlementPrice, plainInput: failureInput.plainInput, reservationMicros: reservedMicros });
      }
      failedMicros = failedWithGatewayCost(route, failedMicros, settlementReported, reservedMicros);
      if (failedMicros !== undefined) {
        cost = failedMicros; estimated = failedMicros > 0;
        if (failedMicros > 0 && settlementPrice !== undefined && settlementModel !== undefined) estimateRecord = { provider: route.provider, model: settlementModel, kind: settlementKind, settledAt: now(), priceVersion: settlementPrice.priceVersion ?? 0 };
      } else if (cost > 0 && settlementPrice !== undefined && settlementModel !== undefined) {
        const amount = settleAmount({ ...(settlementUsage === undefined ? {} : { usage: settlementUsage }), ...(settlementReported === undefined ? {} : { reportedCostMicros: settlementReported }), ...reportedFloorOf(route), price: settlementPrice, reservationMicros: reservedMicros, retainMissingUsage, failedWithReportedCost });
        cost = amount.actualMicros; estimated = amount.estimated;
        // Customer Bedrock reviews record the true bill like every customer call; other review sources retain their ceiling clamp.
        if (callClaims?.reviewer !== undefined && fit !== "spend-first" && cost > reservedMicros) cost = reservedMicros;
        if (estimated) estimateRecord = { provider: route.provider, model: settlementModel, kind: settlementKind, settledAt: now(), priceVersion: settlementPrice.priceVersion ?? 0, ...(amount.usage === undefined ? {} : { usage: amount.usage }) };
      }
      if (charge !== undefined && reservation !== undefined && route.meter.settleV2 !== undefined && settlementPrice !== undefined) {
        const receipt = finishCharge(charge, { ...(settlementUsage === undefined ? {} : { usage: settlementUsage }), ...(settlementReported === undefined ? {} : { reportedCostMicros: settlementReported }), ...reportedFloorOf(route), price: settlementPrice, retainMissingUsage, failedWithReportedCost, customerPriceAuthorized: callClaims?.runPrice !== undefined, notSent: unpriced === undefined ? cost === 0 : notSentState, now: now(), ...(unpriced === undefined ? {} : { unpriced }), ...(failedMicros === undefined ? {} : { failedMicros }) });
        // Record the customer's true bill, even above the hold. The meter atomically latches overrun.
        const observed = chargeValue(receipt.amountMicros)!;
        // A model with no known price has no worst case: its bill is always "over" the one-micro hold, so it is neither logged as an over-reservation nor a reason to stop the company's key (server.ts, source-stop.ts).
        if (unpriced !== "unknown" && callClaims !== undefined) logCustomerOverReservation(log, route, receipt, callClaims.cid, observed, reservedMicros, reservedCeiling);
        const actualInputTokens = usage?.actualInputTokens?.();
        await route.meter.settleV2({ reservationId: reservation.id, receipt, ...(actualInputTokens === undefined ? {} : { actualInputTokens }), ...(cacheWritesForbidden ? { noWriteRoute: true } : {}) });
        cost = chargeValue(receipt.amountMicros)!; estimated = receipt.status !== "final";
        if (route.provider === "openrouter" && unpriced !== "unknown" && cost > reservedMicros) log({ event: "openrouter_over_reservation", costMicros: cost, holdMicros: reservedMicros, sourceId: receipt.source.id, ...(failedWithReportedCost ? { failed: true as const } : {}) });
        if (customerReview && sessionCall !== undefined && await deps.reviewerGrants?.charge(sessionCall.claims.iss, sessionCall.claims.cid, sessionCall.claims.jti, cost) === false) log({ event: "settle_failed" });
      } else if (sessionCall !== undefined) await deps.reviewerGrants?.giveBack(sessionCall.claims.iss, sessionCall.claims.cid, sessionCall.claims.jti, Math.max(0, sessionCall.debited - cost)); else await route.meter.settle(reservation!, cost, pendingEstimate(route, estimateRecord)); log({ event: "settled", costMicros: cost, estimated, appliedMaxOutputTokens, ...(route.product ? { route: "product" as const } : route.purpose === undefined ? {} : { route: route.purpose }), ...holdAccuracyFields(route, reservedMicros, reservedCeiling, failureInput, settlementUsage), ...times.fields({ sentAt, firstEventAt, failure, provider: route.provider, model: settlementModel, hold: failureInput }) });
      settled = { ok: true, micros: cost, estimated };
      if (route.overReservation !== undefined && callClaims !== undefined && cost > reservedMicros) {
        log({ event: "product_over_reservation" });
        try { await route.overReservation(callClaims); } catch { log({ event: "settle_failed" }); }
      }
    }
    catch { log({ event: "settle_failed" }); settled ??= { ok: false, micros: cost, estimated }; } // Adapter keeps the hold if its atomic settle fails.
    return settled;
  };
  let events: (GatewaySink & { finish(outcome: { completed: boolean; code?: string }): Promise<void> }) | undefined;
  // The cap row a cap refusal is about, set just before it is answered (the reason code alone says "budget_exceeded" for every row).
  let refusedCap: MeterItem | undefined;
  let refusedReason: RefusedLogReason | undefined;
  // PRICING-REVIEW-1202 PR2: the refusal is a price rise (the rate is above the run's signed ceiling): its body also says `error.reason: "price_rose"` (additive).
  let priceRoseBody = false;
  // The provider's HTTP status, set only when the provider itself answered with an error (never its body).
  let refusedUpstream: number | undefined;
  const refusedLine = (type: string, status: number): RefusedLog => {
    const payer = route?.payer;
    return { event: "refused", code: logCode(type), status, ...(refusedUpstream === undefined ? {} : { upstreamStatus: refusedUpstream }), ...(refusedCap === undefined ? {} : { cap: refusedCap }), ...(route === undefined ? {} : { route: route.purpose ?? (route.product ? "product" as const : "agent" as const) }), ...(payer !== undefined && PAYER.test(payer) ? { payer } : {}), ...(refusedReason === undefined ? {} : { reason: refusedReason }) };
  };
  let notFoundAt: Pick<RefusedLog, "method" | "path" | "query"> | undefined;
  const respond = async (status: number, type: string, message: string, extra: Readonly<Record<string, string>> = {}, limit?: string, after?: AfterSpend, figures?: TaskFigures) => {
    refusedCode = type;
    if (head) { sink.destroy(); return; }
    head = true; sink.head(status, { ...JSON_HEADERS, ...releasedMark(status, sent, notSentState), ...extra });
    await wait(sink.write(Buffer.from(JSON.stringify(withPriceRose(withLimit(route?.refusalBody?.(type, message) ?? { error: { type, message } }, limit, after, figures), priceRoseBody))))); sink.end(); log(notFoundAt === undefined ? refusedLine(type, status) : { ...refusedLine(type, status), ...notFoundAt });
  };
  try {
    if (request.method === "GET" && request.url === "/healthz") { head = true; sink.head(200, JSON_HEADERS); await wait(sink.write(Buffer.from(JSON.stringify({ ok: true, taskLimit: true, sourcePin: true, ...(deps.runPriceReady?.() === undefined ? {} : { runPrice: { version: 1, admissionVersion: 1, snapshotVersion: deps.runPriceReady() } }) })))); sink.end(); return; }
    const routed = routeFor(deps, request);
    // Which path was not found (pathname only, bounded, printable; never the query, which could carry anything), so operators can tell probes from a client on a wrong path.
    if (routed === undefined) { notFoundAt = notFoundWhere(request); await respond(404, "not_found", "not found"); return; }
    let control: ProductControl | undefined;
    if ("control" in routed) control = routed;
    else {
      route = routed;
      if (route.events !== undefined) { events = route.events.sink(sink); sink = events; }
    }
    const rawKey = request.headers["x-api-key"];
    const auth = request.headers.authorization;
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
    // Ambiguous credentials are refused before either verifier is called.
    const token = rawKey ?? bearer;
    const claims = (rawKey !== undefined && auth !== undefined && rawKey !== bearer) || (auth !== undefined && bearer === undefined) ? undefined : await wait(deps.verifyToken(token));
    if (claims === undefined) { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; }
    // A learning token only on the learning route, an answers token only on the answers route, and only such a token there (DEC 226, DEC 254z-amend2).
    if (tokenPurpose(claims.stp) !== route?.purpose) { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; }
    // DEC 254zzz41: a reviewer grant spends only on the agent route in company-key mode, and only where a durable single-use store is wired.
    if (claims.reviewer !== undefined && (control !== undefined || route?.reviewerGrants !== true || deps.reviewerGrants === undefined)) { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; }
    callClaims = claims;
    const stopsWithTask = route?.stopsWithTask !== false;
    const taskEnded = async () => stopsWithTask && await wait(deps.ended.isEnded(claims.iss, claims.cid, claims.tid, controller.signal));
    if (control?.afterTaskEnd !== true && await taskEnded()) { await respond(403, "task_ended", "task ended"); return; }
    if (control !== undefined) {
      const parts: Uint8Array[] = []; let size = 0;
      const body = request.body[Symbol.asyncIterator]();
      for (;;) { const part = await wait(body.next()); if (part.done) break; size += part.value.byteLength; if (size > CONTROL_BODY_BYTES) { const e = tooLarge(); await respond(e.status, e.code, e.message); return; } parts.push(part.value); }
      let value: unknown;
      try { if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers["content-type"] ?? "")) throw new Error(); value = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { await respond(400, "invalid_request", "request not allowed"); return; }
      // Not raced against the deadline: a hold's transaction outcome must be known before answering (adapters bound their own).
      const answer = await control.handle(claims, value, controller.signal);
      head = true; sink.head(answer.status, JSON_HEADERS);
      await wait(sink.write(Buffer.from(JSON.stringify(answer.body)))); sink.end();
      return;
    }
    if (route === undefined) { await respond(404, "not_found", "not found"); return; }
    if (route.admit !== undefined) { const refused = await wait(route.admit(claims, controller.signal)); if (refused !== undefined) { refusedReason = refused.reason; await respond(refused.status, refused.code, refused.message, refused.headers); return; } }
    const admittedLog = route.admittedLog?.(claims); if (admittedLog !== undefined) log(admittedLog);
    // Every resolved Rovara purpose, including exempt companies, before holds, reviewer
    // debits or sends. A pause never falls back or retries.
    if (route.chargeSource?.source.kind === "rovara_ai") {
      let enabled = false;
      try { enabled = deps.rovaraAiSetting === undefined || await wait(deps.rovaraAiSetting.enabled()); } catch { /* fail closed */ }
      if (!enabled) { await respond(ROVARA_AI_PAUSED.status, ROVARA_AI_PAUSED.code, ROVARA_AI_PAUSED.message); return; }
    }
    const declared = request.headers["content-length"];
    if (declared !== undefined && /^\d+$/u.test(declared) && Number(declared) > MAX_BODY_BYTES) { const e = tooLarge(); await respond(e.status, e.code, e.message); return; }
    const parts: Uint8Array[] = []; let size = 0;
    const body = request.body[Symbol.asyncIterator]();
    for (;;) { const part = await wait(body.next()); if (part.done) break; size += part.value.byteLength; if (size > MAX_BODY_BYTES) { const e = tooLarge(); await respond(e.status, e.code, e.message); return; } parts.push(part.value); }
    const guarded = route.guard(Buffer.concat(parts), request.headers, claims);
    if (!guarded.ok) { await respond(guarded.status, guarded.code, guarded.message); return; }
    shortenDeadline(startedAt + callDurationMs(guarded.maxTokens));
    const inputBytes = guarded.bytes.length - (guarded.images?.dataBytes ?? 0) + (guarded.images?.tokens ?? 0);
    const inputCeiling = inputBytes + (guarded.hasTools ? TOOL_INPUT_ALLOWANCE_TOKENS : 0);
    const scope = route.scope(claims);
    let resolved = await wait(callPrice(deps, route.provider, guarded, controller.signal));
    const resolvedAlone = resolved;
    for (const also of route.alsoPricedAs?.(guarded.model) ?? []) resolved = dearerPrice(resolved, await wait(resolvePrice(deps.prices ?? UnknownPriceSource, also.provider, also.model, deps.cautiousCeiling, controller.signal, guarded.priceKind ?? "chat")));
    // D7: a price in doubt (held for review, or no row at all) is charged at the family's highest known rate and never refuses the call; the checks below only LOG what was in doubt (`doubts`).
    const doubtProvider = route.provider;
    const inDoubt = (p: ResolvedPrice) => wait(conservativePrice(deps.prices, doubtProvider, guarded.model, guarded.priceKind ?? "chat", p, deps.cautiousCeiling, { endpoint: guarded.priced !== undefined }));
    const providerDoubt = await inDoubt(resolvedAlone); const resolvedDoubt = resolvedAlone === resolved ? providerDoubt : await inDoubt(resolved);
    const providerPrice = providerDoubt.price;
    const price = guarded.mediaRates === undefined ? resolvedDoubt.price : { ...resolvedDoubt.price, media: guarded.mediaRates };
    const doubts = new Set<RunPriceRefusedReason>(); const reviewDoubt = resolvedAlone.operatorReview === true || resolved.operatorReview === true;
    if (reviewDoubt) doubts.add("price_operator_review");
    // DEC 254zzz312: hosted Rovara purpose calls require exact signed pricing and durable per-call receipts, including exempt calls.
    const rovaraPurpose = route.purpose !== undefined && route.payer === "rovara";
    const PRICE_CHANGED = "AI source or price changed; pause this run for fresh authorization.";
    // The run-price refusal: the client sees the same 409 and words as ever; the log line also names the check that refused.
    const priceRefused = async (reason: RunPriceRefusedReason, message: string = PRICE_CHANGED) => { refusedReason = reason; priceRoseBody = reason === "rate_above_ceiling"; await respond(409, "run_price_authorization_required", message); };
    // D7: a run-price check that fails on a price is only noted (`doubts`, logged below); the first reason that still refuses (the account, the ledger or the size of the request: price-doubt.ts) answers.
    const refusing = (reasons: ReadonlyArray<RunPriceRefusedReason | undefined>): RunPriceRefusedReason | undefined => { for (const reason of reasons) if (reason !== undefined && isPriceDoubt(reason)) doubts.add(reason); return refusalIn(reasons); };
    const rovaraWhy = !rovaraPurpose ? undefined : refusing([claims.runPrice === undefined ? "rovara_signed_price_missing" : undefined, price.estimated ? "price_estimated" : undefined, usageEstimated(price, { input: inputCeiling, output: guarded.maxTokens, cacheRead: 0, cacheWrite: 0 }) ? "price_usage_estimated" : undefined, deps.chargeReceipts === undefined ? "receipts_unavailable" : undefined, route.meter.settleV2 === undefined ? "settlement_unavailable" : undefined]);
    if (rovaraWhy !== undefined) { await priceRefused(rovaraWhy); return; }
    const customerBedrock = route.payer === "bedrock_byo";
    // Product Bedrock retains its existing media admission; agent compatibility requires a bounded, known-price request.
    const legacyBedrock = customerBedrock && !route.product && claims.runPrice === undefined;
    const legacyWhy = !legacyBedrock ? undefined : refusing([!guarded.inputBounded ? "input_unbounded" : undefined, guarded.media !== undefined ? "media_unsupported" : undefined, providerPrice.estimated || price.estimated ? "price_estimated" : undefined, usageEstimated(price, { input: inputCeiling, output: guarded.maxTokens, cacheRead: 0, cacheWrite: 0 }) ? "price_usage_estimated" : undefined, reviewDoubt ? "price_operator_review" : undefined, route.meter.settleV2 === undefined ? "settlement_unavailable" : undefined]);
    if (legacyWhy !== undefined) {
      if (claims.reviewer !== undefined) { await respond(REVIEWER_CEILING_REFUSED.status, REVIEWER_CEILING_REFUSED.code, REVIEWER_CEILING_REFUSED.message, REVIEWER_CEILING_REFUSED.headers, REVIEWER_CEILING_REFUSED.limit); return; }
      await priceRefused(legacyWhy); return;
    }
    // Unsafe reviews (a request whose size cannot be bounded) get their own refusal even with a signed price. A price in doubt on a customer-billed review is only noted: the review is checked after its calls, at the conservative price (D7).
    if (customerBedrock && claims.reviewer !== undefined) {
      if (price.estimated) doubts.add("price_estimated");
      if (usageEstimated(price, { input: inputBytes, output: guarded.maxTokens, cacheRead: 0, cacheWrite: 0 })) doubts.add("price_usage_estimated");
      if (!guarded.inputBounded || guarded.media !== undefined) { await respond(REVIEWER_CEILING_REFUSED.status, REVIEWER_CEILING_REFUSED.code, REVIEWER_CEILING_REFUSED.message, REVIEWER_CEILING_REFUSED.headers, REVIEWER_CEILING_REFUSED.limit); return; }
    }
    if (guarded.images !== undefined && !guarded.inputBounded) { await priceRefused("image_unbounded", UNBOUNDED_IMAGE_REFUSED_MESSAGE); return; }
    // OpenRouter: the model's row of the live list, read once for this call. A free or unknown-price model has no worst case to hold and no price to compare (its price is an estimate by nature):
    // it settles at what OpenRouter reports (the explicit branch in settleOnce).
    const orPolicy = route.provider === "openrouter" ? openRouterPolicyOf(deps.openRouter, guarded.model) : undefined;
    unpriced = unpricedClassOf(orPolicy);
    const unpricedOpenRouter = unpriced !== undefined;
    const basis = claims.runPrice === undefined ? undefined : deps.prices?.quoteBasis?.(route.provider, guarded.model);
    const basisWhy: Array<RunPriceRefusedReason | undefined> = claims.runPrice === undefined ? [] : [!guarded.inputBounded ? "input_unbounded" : undefined, guarded.media !== undefined ? "media_unsupported" : undefined, price.estimated && !price.knownTokenPrice && !unpricedOpenRouter ? "price_estimated" : undefined, basis === undefined ? "price_basis_missing" : basis.hash !== claims.runPrice.snapshotHash ? "snapshot_mismatch" : basis.version !== claims.runPrice.snapshotVersion ? "snapshot_version_mismatch" : undefined];
    const allowWhy = refusing([...basisWhy, ...runPriceDenials(claims, route.provider, guarded.model, route.chargeSource, price, now(), deps.openRouter, unpricedOpenRouter)]);
    if (allowWhy !== undefined) { await priceRefused(allowWhy); return; }
    // The Rovara-AI "model unpriced" refusal is price doubt too (D7): the call is charged at the conservative price.
    const unpricedWhy = rovaraUnpricedReason(route, claims, providerPrice, price);
    if (unpricedWhy !== undefined) doubts.add(unpricedWhy);
    // A cached call's write rates (the base and every reachable band) that are derived or missing are not evidence of a price: noted, and counted at the completed (derived) rates, never refused (D7: this was the 12-10 refusal of a large cached call).
    if (claims.runPrice !== undefined && guarded.usesPromptCache) {
      const probes = [1, ...(price.longContext ?? []).filter((tier) => tier.aboveTokens < inputCeiling).map((tier) => tier.aboveTokens + 1)];
      if (probes.some((tokens) => usageEstimated(price, { input: 0, output: 0, cacheRead: 0, cacheWrite: tokens }))) doubts.add("cache_write_price_unknown");
    }
    // The call is no longer cut short at the signed price's expiry: the price is only a ceiling the run counts by, and the call settles at the gateway's own price whatever the signed one says.
    if (reviewDoubt) log({ event: "price_operator_review" });
    settlementPrice = price; settlementModel = guarded.model; settlementKind = guarded.priceKind ?? "chat";
    // Capture the admitted policy: expiry during the call cannot remove enforcement.
    cacheWritesForbidden = orPolicy?.class === "priced" && orPolicy.cacheWriteBasis === "never_requested_enforced";
    let caps = await wait(route.caps(scope, claims, controller.signal));
    if ((caps as RouteRefusal).ok === false) { const refused = caps as RouteRefusal; await respond(refused.status, refused.code, refused.message, refused.headers, refused.limit); return; }
    // AI-ALLOWANCE 1214: the one-time Rovara AI allowance is a cap ONLY on a call Rovara bills to the company. Whatever a caps source said, the field is set here and nowhere else; an allowance that cannot be read
    // answers caps `validCaps` refuses (503, nothing held or sent).
    const billing = route.line?.(claims, guarded.model);
    caps = await fundedCaps(deps, caps as Caps, scope.cid, route.payer, billing, controller.signal, wait);
    if (!validCaps(caps)) { await respond(503, "unavailable", "model access unavailable"); return; }
    // The task's own limit, signed into its token, can only lower the task row's cap (pricing review PR 12).
    caps = withTaskLimit(caps, claims);
    // Nightly upkeep AI (L4-E): the project's upkeep cap joins the call's rows before the hold, so the call is checked BEFORE it is sent.
    const upkeep = isUpkeepCall(route, claims);
    if (upkeep) {
      const withCap = await wait(withUpkeepCap(caps, deps.upkeep, claims, controller.signal));
      if ("ok" in withCap) { await respond(withCap.status, withCap.code, withCap.message, withCap.headers, withCap.limit); return; }
      caps = withCap;
    }
    const paidSource = paidSourceOf(deps, route, customerBedrock, claims, guarded.model);
    fit = fitOf(route, paidSource);
    // An agent call on the customer's own key (the one the task row holds whole) counts its text input at the size-based rate the worker's own bound uses, not one token per byte; Rovara-paid and product calls keep the bytes count.
    const sized = sizedHold(route, fit, claims);
    let estimate: number;
    try { estimate = estimateCall(holdInputTokens(guarded, sized), guarded.maxTokens, price, guarded.hasTools ? TOOL_INPUT_ALLOWANCE_TOKENS : 0, guarded.inputBounded && !guarded.usesPromptCache, guarded.media); } catch { await respond(400, "invalid_request", "request not allowed"); return; }
    reservedCeiling = ceilingOf(route, sized, guarded, price, estimate);
    if (route.provider === "openrouter") {
      const held = openRouterHoldOf(orPolicy, deps.openRouter?.unpricedAdmitted, price, estimate, inputCeiling, guarded.maxTokens);
      if ("refuse" in held) { await respond(held.refuse, "invalid_request", "request not allowed"); return; }
      estimate = held.estimate;
      if (held.settlementPrice !== undefined) settlementPrice = held.settlementPrice;
    }
    if (estimate === Number.MAX_SAFE_INTEGER && !price.operatorReview) log({ event: "price_operator_review" });
    // Do not race a transaction: its outcome must be known before forwarding or settling. Adapters bound their own transactions.
    const overrunCapable = price.estimated || !guarded.inputBounded || (guarded.usesPromptCache === true && claims.runPrice === undefined);
    const admissionExpiresSeconds = Math.floor(now() / 1000) + TASK_TOKEN_SECONDS;
    if (overrunCapable) shortenDeadline(Math.floor(Math.min(deadline, admissionExpiresSeconds * 1000) / 1000) * 1000);
    appliedMaxOutputTokens = guarded.maxTokens;
    const line = route.line?.(claims, guarded.model);
    // DEC 254zzz41: a review call is held at its priced worst case, which must fit the grant's ceiling and be exact (no estimated price, no unbounded input):
    // the hold below is then taken inside the task's limit AND the company's cap, so the ceiling cannot be spent beyond either.
    const grant = claims.reviewer;
    // ONE flow (owner 2026-11-29): a review on ANY customer-owned credential (own Bedrock, own Anthropic/OpenAI key, own endpoint) is per call and spend-first like every other own-key call; only a Rovara-billed review holds
    // the grant's whole ceiling for its session (reserve-first).
    customerReview = grant !== undefined && fit === "spend-first";
    // Bedrock reviews retain session authorization/debits, but meter each call with its own receipt and source slot.
    // REVIEW-1 M1: nothing may settle a review above its hold: no unbounded input, and no source whose provider reports its own cost (OpenRouter), which is a source Code never lists for reviews (reviewerProviderOf) but could be
    // saved within the grant's 120 s. A price in doubt (an estimate, a derived or uncertain tier the request can reach) no longer refuses a review (D7): the call is held and settled at the conservative price, and a whole-ceiling
    // review's settle is clamped to its hold below (`cost > reservedMicros`), so it still cannot settle above it.
    // A customer-billed (own Bedrock) review is spend-first like every call on the customer's own key (owner 2026-11-29): its worst case need not fit the grant's ceiling, only an UNUSED ceiling lets it
    // start (below), and what it really costs is debited after. The other reviews keep the whole-ceiling hold, so their calls must still fit it.
    if (grant !== undefined && !customerReview && (price.estimated || usageEstimated(price, { input: inputBytes, output: guarded.maxTokens, cacheRead: 0, cacheWrite: 0 }))) doubts.add("price_estimated");
    if (grant !== undefined && (route.provider === "openrouter" || (!customerReview && (!guarded.inputBounded || estimate > Math.floor(grant.ceilingUsd * 1_000_000))))) { await respond(REVIEWER_CEILING_REFUSED.status, REVIEWER_CEILING_REFUSED.code, REVIEWER_CEILING_REFUSED.message, REVIEWER_CEILING_REFUSED.headers, REVIEWER_CEILING_REFUSED.limit); return; }
    // D7: what was in doubt about this call's price, once, now that no check can refuse it for that (a hold that does not fit the limits still can, below).
    const doubtCharge = resolvedDoubt.charge ?? providerDoubt.charge;
    if (doubts.size > 0 || doubtCharge !== undefined) log({ event: "price_doubt_charged", reasons: doubts.size > 0 ? [...doubts].join(",") : "price_estimated", charge: doubtCharge ?? "completed_rates" });
    // The grant's own lifetime and binding, and the model the request names, are pure: checked BEFORE anything is read or held (the claim itself comes later).
    // A ceiling hold can only fund calls on the source and accounting mode that opened it. Old/incompatible sessions
    // take a fresh hold below, then fail the store's atomic binding check; the unused hold is settled once in finally.
    const bind = reviewBindOf(claims, scope, route, customerReview);
    let named: unknown;
    if (grant !== undefined) {
      try { named = (JSON.parse(Buffer.concat(parts).toString("utf8")) as { model?: unknown }).model; } catch { named = undefined; }
      if (typeof named !== "string" || !(await consumeReviewerGrant(claims, { cid: scope.cid, pid: scope.pid, tid: scope.tid, ws: claims.ws, op: claims.op, kind: grant.kind, slot: grant.slot, model: named }, Math.floor(now() / 1000), async () => true))) { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; }
    }
    // A review's first call holds the grant's WHOLE ceiling (inside the task's limit and the company's cap) for its session; a later call of the same review
    // (the session exists) holds nothing new and debits the session below. Anything the store cannot answer is the fixed refusal, before any hold.
    let session: Awaited<ReturnType<ReviewerGrantStore["read"]>>;
    if (grant !== undefined) { try { session = await wait(deps.reviewerGrants!.read(claims.iss, scope.cid, claims.jti, controller.signal)); } catch { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; } }
    const ceilingMicros = grant === undefined ? 0 : Math.floor(grant.ceilingUsd * 1_000_000);
    // A customer-billed review is checked after its calls, like every call on the customer's own key: it starts unless the session has ALREADY used up its ceiling (the words are the reviewer's).
    if (customerReview && reviewSpent(session, bind)) { await respond(REVIEWER_CEILING_REFUSED.status, REVIEWER_CEILING_REFUSED.code, REVIEWER_CEILING_REFUSED.message, REVIEWER_CEILING_REFUSED.headers, REVIEWER_CEILING_REFUSED.limit); return; }
    // WHO PAYS THE PROVIDER, once (OPENROUTER-LIVE PR3 2.1): a call on the customer's OWN credential (every company key, own Bedrock, custom endpoint; reviews and media included) is checked AFTER
    // it runs (spend-first); only a call billed by Rovara (Rovara's AI, the install key) is reserved first. Two locks: the source's billing says the customer's account pays, and its kind is a company
    // key, so a Rovara AI source can never be spend-first. A call whose source cannot be resolved (no `chargeReceipts` and no run price) stays reserve-first: nobody to tell, no settled amount to trust.
    // A review that holds the grant's WHOLE ceiling for its session (not own Bedrock) keeps that ceiling as its hold: reserve-first.
    if ((deps.chargeReceipts !== undefined || customerBedrock) && (grant === undefined || customerReview) && guarded.media === undefined && route.meter.settleV2 !== undefined) {
      if (paidSource !== undefined) charge = initialCharge(route.product ? { ...claims, pay: { kind: "project", project: claims.pid } } : claims, { provider: route.provider, modelId: guarded.model }, paidSource, estimate, now(), price);
    }
    if (rovaraPurpose && charge === undefined) { await respond(503, "unavailable", "model access unavailable"); return; }
    const reserved = grant !== undefined && !customerReview && session?.bind === bind ? { ok: true as const, reservation: undefined } : await route.meter.reserve({ scope, caps, estimateMicros: grant === undefined || customerReview ? estimate : ceilingMicros, appliedMaxOutputTokens,
      // B5-HOLDS: the call's provable worst case, above its fair-estimate hold: its source stop latches only on a bill above it.
      ...ceilingInput(reservedCeiling),
      ...(fit === "spend-first" ? { fit } : {}),
      // LIMIT-001: an agent task's call holds its worst case against the task's limit even on the customer's own key (the app-test limit of the product routes stays checked after).
      ...taskHold(route),
      // GATEWAY-LIMIT-1215: answers and learning calls are their own class, so a stop one of them latches never stops the project's agent tasks.
      routeClass: routeClassOf(route),
      ...stepOf(route, claims.stp),
      // GATEWAY-RUN-CHARGES-ROUTE: every hold of a task call is findable by its run, so the run's charges are read whole or not at all.
      run: { operationId: claims.op },
      ...(route.payer === "bedrock_byo" ? { customerSource: "bedrock_byo" as const } : route.provider === "openrouter" ? { customerSource: "openrouter" as const } : {}), ...(charge === undefined ? {} : { charge: { receipt: charge, kind: guarded.priceKind ?? "chat", requestFingerprint: createHash("sha256").update(guarded.bytes).digest("hex") }, ...(!provisionalAllowed(claims, customerBedrock, route) ? {} : { provisional: { requestBytes: inputBytes, toolInputAllowanceTokens: guarded.hasTools ? TOOL_INPUT_ALLOWANCE_TOKENS : 0, maxOutputTokens: guarded.maxTokens, price } }) }), ...(line === undefined ? {} : { line }),
      ...(grant === undefined || customerReview ? {} : { sweepAfter: now() + (REVIEW_SESSION_SECONDS * 1000) + REVIEW_SESSION_CLOSE_GRACE_MS, review: { jti: claims.jti.toLowerCase() }, ...sessionRunReceiptOf(claims, paidSource, { provider: route.provider, modelId: guarded.model }, ceilingMicros, now(), price) }),
      ...(!overrunCapable ? {} : { overrun: { deadlineSeconds: Math.floor(deadline / 1000), tokenExpiresSeconds: admissionExpiresSeconds } }),
    });
    if (!reserved.ok) {
      const answer = await answerReserveRefusal(reserved, { route, fit, estimate, scope, caps, upkeep, signal: controller.signal, wait });
      if (answer.overrunBusy === true) {
        try { deps.metrics.overrunBusy(claims.iss, claims.cid); } catch { /* A metrics outage never changes admission or settlement. */ }
        // BUSY-1209: which of the three overrun-capable reasons the refused call had (a fixed word), so a busy answer can be traced to its cause. The admission rule itself is unchanged. A call that is not overrun-capable
        // (refused because every one of the company's own source's CUSTOMER_SOURCE_SLOTS slots is held by a call in flight) has no cause.
        log({ event: "overrun_busy", company: claims.cid, ...(!overrunCapable ? {} : { cause: price.estimated ? "price_estimated" : !guarded.inputBounded ? "input_unbounded" : "prompt_cache" }) });
      }
      logSourceStopRefused(log, route, scope, reserved);
      if (answer.reason !== undefined) refusedReason = answer.reason;
      refusedCap = answer.cap;
      await respond(answer.status, answer.code, answer.message, answer.headers, answer.limit, answer.after, answer.figures);
      return;
    }
    if (grant === undefined || customerReview) reservation = reserved.reservation;
    if (grant !== undefined && (!customerReview || session === undefined)) held = reserved.reservation;
    reservedMicros = estimate;
    streamed = guarded.streaming;
    failureInput = { bytes: guarded.bytes.length - (guarded.images?.dataBytes ?? 0) - (guarded.media?.dataBytes ?? 0), fixedTokens: guarded.images?.tokens ?? 0, media: guarded.media, plainInput: guarded.inputBounded && !guarded.usesPromptCache, reasoningUnseen: mayReasonUnseen(route.provider, guarded.model, guarded.bytes) };
    // One non-overlapping, deadline-bounded poll also stops streams stalled between chunks.
    const pollEnded = async (): Promise<void> => {
      try { if (await taskEnded()) abort(); } catch { abort(); }
      if (!controller.signal.aborted) endedTimer = setTimeout(() => { void pollEnded(); }, ENDED_TASK_POLL_MS);
    };
    endedTimer = setTimeout(() => { void pollEnded(); }, ENDED_TASK_POLL_MS);
    // No call has left the process yet, including while the key port is read.
    cost = 0; estimated = false;
    if (grant !== undefined && deps.reviewerGrants !== undefined) {
      // Only after the hold is taken (a transient "busy" or a cap refusal burns nothing) and before any key is read or byte sent. The expected
      // company, project and task are the SCOPE the hold was taken in; the model is the one the request itself names (read from its body, not the grant).
      const store = deps.reviewerGrants;
      // Opens this call's session on the hold it took. Never raced against the deadline or an abort and never throws: the finally waits for it, so the hold is
      // never released while a write that may have landed is unresolved.
      const openSession = async (jti: string, at: number): Promise<"opened" | "exists" | "failed"> => {
        const hold = held!;
        try {
          // Own Bedrock: nothing is debited before the call (its real cost is charged to the session after it ran).
          const first = customerReview ? 0 : estimate;
          if (!(await store.open({ iss: claims.iss, cid: scope.cid, jti, bind, holdId: hold.id, ceilingMicros, firstDebitMicros: first, endsAt: at + REVIEW_SESSION_SECONDS }))) return "exists";
          heldKept = true; sessionCall = { debited: first, claims };
          // Whatever the review leaves unused goes back when its session ends (a short grace after); the session-aware hold sweep is only the backstop for a gateway task that died.
          if (!customerReview) { const timer = setTimeout(() => { void closeReviewSession(store, route!.meter, scope, jti, hold.id).catch(() => { log({ event: "settle_failed" }); }); }, (REVIEW_SESSION_SECONDS * 1000) + REVIEW_SESSION_CLOSE_GRACE_MS);
          timer.unref(); }
          return "opened";
        } catch {
          // The write's outcome is unknown. Certainly not written: the finally gives the hold back whole. Written by THIS hold: the session is closed at what was debited (never left
          // on a released hold). Written by another call's hold: not ours to close, we continue as a later call of that review. Unreadable: the hold stays for the sweep.
          let seen: Awaited<ReturnType<ReviewerGrantStore["read"]>>; let readable = true;
          try { seen = await store.read(claims.iss, scope.cid, jti); } catch { readable = false; }
          if (!readable) { heldKept = true; return "failed"; }
          if (seen === undefined) return "failed";
          if (seen.holdId !== hold.id) return "exists";
          heldKept = true;
          try { if (customerReview) await store.close(claims.iss, scope.cid, jti, hold.id); else await closeReviewSession(store, route!.meter, scope, jti, hold.id); } catch { log({ event: "settle_failed" }); }
          return "failed";
        }
      };
      const usable = typeof named === "string" && await wait(consumeReviewerGrant(claims, { cid: scope.cid, pid: scope.pid, tid: scope.tid, ws: claims.ws, op: claims.op, kind: grant.kind, slot: grant.slot, model: named }, Math.floor(now() / 1000), async (jti) => {
        const at = Math.floor(now() / 1000);
        // The first use claims the grant by opening the session (the one atomic write), with this call's worst case already debited.
        if (held !== undefined) {
          pendingOpen = openSession(jti, at);
          const outcome = await pendingOpen;
          if (outcome === "opened") return true;
          if (outcome === "failed") return false;
        }
        // A later call of the same review (or the loser of a race between two first calls): one more debit, never past the ceiling or the session's end.
        // Own Bedrock: nothing is debited before the call (its real cost is charged to the session after it ran); the session must only be open, this review's and with room left.
        if (customerReview) {
          const open = await store.read(claims.iss, scope.cid, jti, controller.signal).catch(() => undefined);
          if (open === undefined || !reviewUsable(open, bind, at)) return false;
          sessionCall = { debited: 0, claims };
          return true;
        }
        if (!(await store.debit(claims.iss, scope.cid, jti, bind, estimate, at, controller.signal))) return false;
        sessionCall = { debited: estimate, claims };
        return true;
      }));
      // A refused grant (another task, kind or model, expired, a call past the ceiling or the session, or a store that did not answer) sends nothing; a hold taken for it is given back ($0) in the finally.
      if (!usable) { await respond(401, AUTH_ERROR.error.type, AUTH_ERROR.error.message); return; }
    }
    if (controller.signal.aborted) throw new NotSentError();
    const key = await wait(route.key(claims, controller.signal));
    if (typeof key !== "string" || key.length < 6 || key.length > 8192 || /[\r\n]/u.test(key)) throw new NotSentError();
    if (controller.signal.aborted) throw new NotSentError();
    cost = estimate; estimated = true; sent = true; sentAt = now();
    // One send to the provider (the call, or its single retry): a send that fails is classified for the settle below, then thrown as it was.
    const send = async (call: RouteCall): Promise<ProviderResponse> => {
      try { return await wait(route!.transport({ body: call.bytes, headers: call.headers, key, signal: controller.signal, ...(call.path === undefined ? {} : { path: call.path }) })); }
      catch (error) { if (error instanceof NotSentError) { cost = 0; estimated = false; notSentState = true; } else if (!controller.signal.aborted) { providerFault = true; answerBroke = error instanceof AnswerBrokeError; } throw error; }
    };
    provider = await send(guarded);
    // A failed answer's first bytes only, for the class (quota, rate limit, overloaded, a refused grammar); never echoed, never logged.
    const failureBytesOf = async (answer: ProviderResponse): Promise<Uint8Array | undefined> => {
      if (!readsFailureBody(route!, answer.status)) return undefined;
      const read: Uint8Array[] = []; let got = 0; const it = answer.body[Symbol.asyncIterator]();
      try { while (got < FAILURE_BODY_BYTES) { const next = await wait(it.next()); if (next.done) break; read.push(next.value); got += next.value.byteLength; } } catch { /* Classified from the status alone. */ }
      return Buffer.concat(read).subarray(0, FAILURE_BODY_BYTES);
    };
    let failedFirst: { status: number; bytes: Uint8Array | undefined } | undefined;
    if ((provider.status < 200 || provider.status >= 300) && route.retryRefused !== undefined) {
      // PROVIDER-GRAMMAR-1208: a refusal the call can recover from (a request whose strict tools the provider refused for their grammar) is sent ONCE more, changed as the route says. The first answer was an error head with
      // no output: it is free, and nothing of it is kept but its status for the log. The second send is the same call to the money core: the hold already taken, settled at what the retry used. It is never asked a second time.
      failedFirst = { status: provider.status, bytes: await failureBytesOf(provider) };
      const again = route.retryRefused(failedFirst.status, failedFirst.bytes, guarded);
      if (again !== undefined) {
        // The refused answer is done with: its connection is closed before the retry replaces it (the finally only cancels the last answer).
        try { provider.cancel?.(); } catch { /* Fixed log fields only; no provider text. */ }
        provider = await send(again);
        log({ event: "strict_tools_retried", route: "agent", ...(route.payer !== undefined && PAYER.test(route.payer) ? { payer: route.payer } : {}), upstreamStatus: failedFirst.status, retriedStatus: provider.status });
        failedFirst = undefined;
      }
    }
    times.answered(now(), guarded.streaming, route.provider);
    if (provider.status < 200 || provider.status >= 300) {
      // The answer of the send that failed last: the one already read above (no retry was asked or made), else this one's.
      const failureBytes = failedFirst !== undefined ? failedFirst.bytes : await failureBytesOf(provider);
      const failure = route.providerFailure(provider.status, failureBytes);
      refusedReason = failure.reason;
      if (Number.isInteger(provider.status) && provider.status >= 100 && provider.status <= 599) refusedUpstream = provider.status;
      if (!failure.charged) { cost = 0; estimated = false; notSentState = true; }
      if (route.product && (provider.status === 401 || provider.status === 403)) log({ event: "product_key_refused" });
      await respond(failure.refusal.status, failure.refusal.code, failure.refusal.message, { ...failure.refusal.headers, ...providerErrorMark(provider.status, failure.charged, failure.quotaSpent === true) }); return; }
    const scanner = AnswerScanner.forAnswer(key, token, route, guarded.streaming);
    usage = route.usage();
    const output: Uint8Array[] = []; let total = 0;
    const stream = provider.body[Symbol.asyncIterator]();
    if (guarded.streaming) { head = true; sink.head(200, { ...JSON_HEADERS, "content-type": guarded.streamContentType ?? "text/event-stream; charset=utf-8" }); }
    for (;;) {
      let next: IteratorResult<Uint8Array>;
      try { next = await wait(stream.next()); } catch (error) { if (!controller.signal.aborted) providerFault = true; throw error; }
      if (next.done) break;
      firstEventAt = firstEventTime(firstEventAt, next.value.byteLength, now);
      times.read(next.value, now);
      if (await taskEnded()) { stoppedByUs = true; throw new Error("provider unavailable"); }
      received += next.value.byteLength;
      total += next.value.byteLength; if (total > MAX_RESPONSE_BYTES) throw new Error("provider unavailable");
      const safe = scanner.push(next.value); if (safe.hit) throw new Error("provider unavailable");
      if (guarded.streaming) { usage.push(next.value); if (safe.bytes.length) await wait(sink.write(safe.bytes)); }
      else output.push(safe.bytes);
    }
    times.ended(now());
    const last = scanner.finish();
    if (guarded.streaming) { if (last.length) await wait(sink.write(last)); }
    else {
      output.push(last); const bytes = Buffer.concat(output);
      let value: unknown; try { value = JSON.parse(bytes.toString()); } catch { throw new Error("provider unavailable"); }
      usage.whole(value);
      if (route.provider === "openrouter") {
        settlementUsage = usage.finish();
        if (unexpectedRouterWrite(settlementUsage)) throw new Error("provider unavailable");
      }
      let successHeaders: Readonly<Record<string, string>> = JSON_HEADERS;
      if (route.costHeader !== undefined) {
        // The cost header (answers route): settle BEFORE the head, so the figure sent is the one the meter was written with. Never a guess:
        // the usage was read, the price is exact, and the settle went through; otherwise no header.
        early = usage.finish();
        if (early === undefined) throw new Error("provider unavailable");
        settlementUsage = early;
        settlementReported = reportedCostOf(provider) ?? settlementReported;
        const settledNow = await settleOnce();
        if (settledNow?.ok === true && !settledNow.estimated && settledNow.micros > 0 && validUsage(early) && hasUsage(early)) successHeaders = { ...JSON_HEADERS, [route.costHeader]: usdOf(settledNow.micros) };
      }
      head = true; sink.head(200, successHeaders); await wait(sink.write(bytes));
    }
    const counts = early ?? settlementUsage ?? usage.finish();
    if (unexpectedRouterWrite(counts)) {
      settlementUsage = counts;
      throw new Error("provider unavailable");
    }
    // Incomplete/malformed SSE is a failed stream, never a silent partial success.
    if (counts === undefined) { providerFault = true; throw new Error("provider unavailable"); }
    // A provider-reported cost (OpenRouter) counts only for a call that completed with readable usage; settleAmount applies its rules.
    settlementUsage = counts;
    settlementReported = reportedCostOf(provider) ?? settlementReported;
    // PRODUCT-AI S3 round 3 (M2): a product call that is not a stage event settles BEFORE its answer ends, as a cost-header route does, so a caller that reads `/v1/product/eval/spent` the moment the answer ends sees this call's spend
    // (the worker's dollar guard asks right then). The answer was read whole and is complete; the settle is the one the `finally` below would run.
    if (route.product && events === undefined) { completed = true; await settleOnce(); }
    sink.end(); completed = true;
  } catch (error) {
    // Who stopped the call and how far it got: the log's reason, and (a Bedrock route) what the call is settled at instead of the hold.
    if (error instanceof NotSentError) notSentState = true;
    const cause: FailedCallCause | "not_sent" = error instanceof NotSentError ? "not_sent" : controller.signal.aborted || stoppedByUs ? "aborted" : providerFault ? "provider" : "gateway";
    const phase = failedCallPhase({ streaming: streamed, answered: provider !== undefined || answerBroke, received, progress: streamProgress() });
    if (cause !== "not_sent") failure = { cause, phase };
    times.failed(now());
    log({ event: "provider_error", reason: providerErrorReason(cause, phase) });
    const notSent = !head && error instanceof NotSentError ? route?.notSent?.() : undefined;
    try { if (head) sink.destroy(); else if (notSent !== undefined) await respond(notSent.status, notSent.code, notSent.message, notSent.headers); else await respond(502, "provider_error", "provider unavailable", cost > 0 ? { [CHARGED_FAULT_HEADER]: "1" } : {}); } catch { sink.destroy(); }
  } finally {
    controller.abort(); clearTimeout(timer); clearTimeout(endedTimer); request.signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", onAbort);
    try { provider?.cancel?.(); } catch { /* Fixed log fields only; no provider text. */ }
    // The claim is never left running past this point: a session it opened is then known (heldKept) before the hold is judged.
    if (pendingOpen !== undefined) await pendingOpen.catch(() => undefined);
    // A hold taken for a review's first call that never opened its session (a refused or failed claim) is given back whole ($0).
    if (held !== undefined && held !== reservation && !heldKept && route !== undefined) { try { await route.meter.settle(held, 0); } catch { log({ event: "settle_failed" }); } }
    await settleOnce();
    // Exactly one settle event, after the call settled.
    if (events !== undefined) { try { await events.finish({ completed, ...(refusedCode === undefined ? {} : { code: refusedCode }) }); } catch { /* The sink ends or destroys itself. */ } }
  }
}
/**
 * A call that failed after the provider had ALREADY reported its final usage settles at that REPORTED usage, once, never an estimate or the hold, on every source alike (RETRY-PARITY-1204). Two cases:
 *  - a reader that can say so (`reported`: the Anthropic-shaped answer every agent source is read through): the provider's own failure or a call WE cut (cause "aborted"), on any source including Rovara AI, once its final usage event
 *    (`message_delta`) was read; a trailing `error` event or a broken connection after it does not matter. Before that event nothing exact is known, so the hold or the estimate of use stands.
 *  - any other reader: a call WE cut on the company's own key that had read the provider's complete usage (the stream's last usage event, or a whole answer read in full before the client left) (DEC 254zzz521). Rovara's own Bedrock is unchanged there.
 * OpenRouter only with its complete reported cost (tokens alone cannot release its fees: that call is an estimate of use). Unreadable usage is no usage. Undefined: this rule does not settle the call.
 */
function usageReportedBeforeFailure(input: { failure: { cause: FailedCallCause; phase: FailedCallPhase } | undefined; usage: UsageReader | undefined; route: GatewayRoute; provider: ProviderResponse | undefined; reportedCost: number | undefined }): TokenUsage | undefined {
  const { failure, usage, route } = input;
  if (usage === undefined || (failure?.cause !== "aborted" && failure?.cause !== "provider")) return undefined;
  if (usage.reported === undefined && (failure.cause !== "aborted" || route.settlesFailedCalls === true)) return undefined;
  if (route.provider === "openrouter") {
    let known: boolean;
    try { known = input.reportedCost !== undefined && input.provider?.reportedCostComplete?.() !== false; } catch { known = false; }
    if (!known) return undefined;
  }
  try {
    const found = usage.reported !== undefined ? usage.reported() : usage.finish();
    return found !== undefined && validUsage(found) && hasUsage(found) ? found : undefined;
  } catch { return undefined; }
}
/** What the provider reported it cost (OpenRouter), or undefined when it reported nothing or the reader fails. Never throws. */
function reportedCostOf(provider: { reportedCostMicros?: () => number | undefined }): number | undefined {
  try { return provider.reportedCostMicros?.(); } catch { return undefined; }
}
/** Whole micro-dollars as a plain decimal USD string (six places), by integer arithmetic: no float noise. */
const usdOf = (micros: number): string => `${Math.floor(micros / 1_000_000)}.${String(micros % 1_000_000).padStart(6, "0")}`;
/** node:http adapter, including backpressure and disconnect cancellation. It never opens a listener itself. */
export function createGatewayHandler(deps: GatewayDependencies): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const controller = new AbortController(); const abort = () => controller.abort();
    req.once("aborted", abort); res.once("close", abort);
    const headers: Record<string, string | undefined> = Object.create(null) as Record<string, string | undefined>;
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(",") : value;
    try {
      await handleGateway(deps, { method: req.method ?? "", url: req.url ?? "", headers, body: req as AsyncIterable<Uint8Array>, signal: controller.signal }, {
        head: (status, outgoing) => { res.writeHead(status, outgoing); },
        write: async (bytes) => {
          if (res.destroyed || controller.signal.aborted) throw new Error("response unavailable");
          if (res.write(bytes)) return;
          await new Promise<void>((resolve, reject) => {
            const clean = () => { res.off("drain", drained); res.off("close", closed); res.off("error", closed); controller.signal.removeEventListener("abort", closed); };
            const drained = () => { clean(); resolve(); }; const closed = () => { clean(); reject(new Error("response unavailable")); };
            res.once("drain", drained); res.once("close", closed); res.once("error", closed); controller.signal.addEventListener("abort", closed, { once: true });
          });
        },
        end: () => { res.end(); }, destroy: () => { res.destroy(); },
      });
    } finally { req.off("aborted", abort); res.off("close", abort); }
  };
}
