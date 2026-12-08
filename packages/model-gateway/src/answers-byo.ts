// The answers purpose on the company's OWN Bedrock ("bedrock_byo"): admission, the call shape, the session key and the refusals of one call, split out of learning-route.ts so the shared route stays small.
// It is the agent route's own-Bedrock path (server.ts `byo`), step for step: the verified company's connection only, a model the company picked, the role assumed as that company after the hold, the call
// sent as the connection's id (rovara-ai-call.ts byoCall), and an error answer free. The customer pays AWS; the money core meters the call at list price from the route's `payer` and `chargeSource`.
// This file holds no secret and opens no key: the session source gives a short-lived session for the company's own role.
import type { ByoBedrock } from "./agent-ai.js";
import type { AwsCredentials } from "./aws.js";
import { BEDROCK_BYO_REGION } from "./bedrock-byo.js";
import { BEDROCK_MODEL_ACCESS_WORDS } from "./bedrock-byo-sessions.js";
import { byoUsable, cheapestClaude } from "./byo-substitute.js";
import type { ChargeSource } from "./charge-producer.js";
import type { GuardFailure, ModelLimitsSource } from "./guard.js";
import type { ByoSourceOptions, RoutePauseReason } from "./learning-route.js";
import type { TaskClaims } from "./model-gateway-token.js";
import type { ProviderTransport } from "./provider.js";
import { byoCall, byoServable, PROVIDER_ERROR } from "./rovara-ai-call.js";
import type { RouteCall, RouteRefusal } from "./server.js";
import { randomUUID } from "node:crypto";

/** The own-Bedrock state of one admitted call (as the agent route holds it). */
export interface ByoState { deps: ByoBedrock; row: Parameters<ByoBedrock["sessions"]["credentials"]>[0]; connection: Parameters<ByoBedrock["sessions"]["credentials"]>[1]; marker: string; transport: ProviderTransport; credentials?: AwsCredentials; /** The token's model was not one the connection can send: the Claude model it answers with instead (byo-substitute.ts). */ swapped?: { from: string; to: string } }
type Pause = (reason: RoutePauseReason) => RouteRefusal;

/** An own-Bedrock call naming a model the connection did not pick (admission has already paused such a token; this holds the guard on its own). Before any hold. */
const MODEL_GUARD: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not one your company picked for its Bedrock connection." });

/**
 * Admits the call on the company's own Bedrock: only the verified company's own connection (the token's iss and cid), before any hold or send.
 * No connection is `no_provider`. When a model of the token is not one the connection picked and can send, the call is answered by the cheapest Claude model the connection allows (byo-substitute.ts); only a connection
 * with no sendable Claude model is `byo_model`. A read that fails throws (the route answers 503).
 */
export async function admitByo(source: ByoSourceOptions, claims: TaskClaims, signal: AbortSignal | undefined, paused: Pause): Promise<{ state: ByoState; charge: ChargeSource } | RouteRefusal> {
  const found = await source.byo.connection(claims.iss, claims.cid, signal);
  if (found === undefined) return paused("no_provider");
  const { region } = found.connection;
  const lacking = claims.mdl.find((m) => !byoUsable(found.connection, m));
  const to = lacking === undefined || source.prices === undefined ? undefined : await cheapestClaude(found.connection, source.prices, signal);
  if (lacking !== undefined && to === undefined) return paused("byo_model");
  const state = { deps: source.byo, row: found.row, connection: found.connection, marker: `byo-bedrock-${randomUUID()}`, ...(lacking === undefined || to === undefined ? {} : { swapped: { from: lacking, to } }) } as ByoState;
  // The transport signs with the session `key` assumed (after the hold); without one, nothing is sent.
  state.transport = source.byo.transport(region, async () => { if (state.credentials === undefined) throw new Error("no session"); return state.credentials; });
  return { state, charge: { source: { kind: "company_key", id: found.row.sourceId, name: "Company Bedrock", provider: "bedrock", connectionRevision: found.row.versionId }, billing: "external_provider" } };
}

/** The checked call as the company's Bedrock takes it: only a model the company picked (or the Claude model admission chose in its place, so the id, the price and the receipt are the substitute's), as the id it picked for it (Claude through InvokeModel, any other maker's through Converse). */
export function guardByo(state: ByoState, checked: RouteCall, limits?: ModelLimitsSource): RouteCall | GuardFailure {
  const own = byoUsable(state.connection, checked.model);
  const name = own ? checked.model : state.swapped?.to;
  const id = name === undefined ? undefined : state.connection.models[name];
  if (id === undefined || !byoServable(id, state.connection.allowGlobal)) return MODEL_GUARD;
  return byoCall(own ? checked : heldToSubstitute(checked, name!, limits), id, state.connection.allowGlobal);
}

/**
 * The request's `max_tokens` was bounded by the token model's own output limit (guard.ts); a substitute may allow fewer (an older Haiku: 4,096), and Bedrock refuses a larger value. So it is held to the substitute's
 * own row before the hold is priced: the hold, the deadline and the body all use the lower value. No row (or a row that cannot be read) leaves the call as it was.
 */
function heldToSubstitute(checked: RouteCall, name: string, limits: ModelLimitsSource | undefined): RouteCall {
  let limit: unknown;
  try { limit = limits?.maxOutputTokens("anthropic", name); } catch { limit = undefined; }
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || checked.maxTokens <= limit) return checked;
  const body = JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>;
  return { ...checked, maxTokens: limit, bytes: Buffer.from(JSON.stringify({ ...body, max_tokens: limit })) };
}

/** The customer's role as THIS company (after the hold): the marker that stands for the key, or why nothing is sent ($0), in the pause words that say what to fix. */
export async function keyByo(state: ByoState, claims: TaskClaims, signal: AbortSignal | undefined, paused: Pause, unavailable: RouteRefusal): Promise<{ key: string } | { notSent: RouteRefusal }> {
  let got;
  try { got = await state.deps.sessions.credentials(state.row, state.connection, signal); } catch { return { notSent: unavailable }; }
  if (!got.ok) {
    if (got.reason !== "refused") return { notSent: unavailable };
    await state.deps.refused?.(claims.iss, claims.cid, state.row).catch(() => undefined);
    return { notSent: paused("byo_refused") };
  }
  state.credentials = got.credentials;
  return { key: state.marker };
}

/**
 * A Bedrock error answer on the company's OWN account carries no output: nothing used, never charged (AWS bills the customer only for what it generated). Model access not enabled yet is `byo_model`; a refused role
 * is `byo_refused` (the session is no longer good: the next call assumes it again, and the settings page shows a warning); a throttle or any other error is a plain provider error.
 */
export function failureByo(state: ByoState, status: number, body: Uint8Array | undefined, paused: Pause): { charged: false; refusal: RouteRefusal; reason?: "bedrock_429" } {
  if (status === 403 && body !== undefined && BEDROCK_MODEL_ACCESS_WORDS.test(Buffer.from(body).toString("utf8"))) return { charged: false, refusal: paused("byo_model") };
  if (status === 401 || status === 403) {
    state.deps.sessions.forget(state.row);
    void state.deps.refused?.(state.row.iss, state.row.cid, state.row).catch(() => undefined);
    return { charged: false, refusal: paused("byo_refused") };
  }
  return status === 429 && BEDROCK_BYO_REGION.test(state.connection.region) ? { charged: false, refusal: PROVIDER_ERROR, reason: "bedrock_429" } : { charged: false, refusal: PROVIDER_ERROR };
}
