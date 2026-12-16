// The HTTP reader of the models the gateway offers one company's agents (Cloud's `GET /v1/service/companies/<companyId>/offered-models`, docs/model-gateway-offered-models.md; the contract is
// `OfferedAgentModels`). The broker authenticates with a SERVICE token it signs with the install's task key (the key the agent route's task tokens use):
//
//   header  exactly { alg: "RS256", typ: "rovara-service+jwt", kid: <the task key's id> }
//   claims  exactly iss (the install's issuer), aud "rovara-model-gateway-offered-models", jti (a UUID), iat, nbf = iat - 30, exp = iat + 60, cid (the company)
//
// The company in the path is the company in the token, and it is always a checked company id (a path can never name another). A token is made fresh for every call, sent as a bearer token on a GET with
// no body, no query and no other credential. Anything but a 200 whose body is the contract, in time and within the size limit, is a failed read: nothing is offered (the caller fails closed), and the
// failure says fixed words only (never the gateway's answer, a URL, a token or a cause).
import { randomUUID } from "node:crypto";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { OFFERED_AGENT_MODELS_BODY_MAX_BYTES, OFFERED_FACTS_HEADER, OFFERED_FACTS_HEADER_VALUE, OFFERED_GROUPS_HEADER, OFFERED_GROUPS_HEADER_VALUE, OfferedAgentModelsSchema, OrgIdSchema, rememberOfferedRatings, TASK_KEY_PURPOSE, type OfferedAgentModels, TASK_TOKEN_ALGORITHM, TASK_TOKEN_SIGNING_INPUT_MAX_BYTES } from "@agentx/contracts";
import type { TokenSigner } from "../developer/tokens.js";
import { readGatewayModelAccess, readGatewayUrl } from "./gateway-model-access.js";
import type { OfferedModelsReader } from "./gateway-model-selection.js";
import type { SourcePinReader } from "../core/model-gateway/token.js";
import { GatewayAnswerUnusableError, gatewayRequest, readMoney, unusableStatus } from "./gateway-read-retry.js";

export const OFFERED_MODELS_AUDIENCE = "rovara-model-gateway-offered-models";
export const SERVICE_TOKEN_TYP = "rovara-service+jwt";
export const SERVICE_TOKEN_LIFETIME_SECONDS = 60;
export const SERVICE_TOKEN_NOT_BEFORE_SKEW_SECONDS = 30;
/** The most of an answer that is read. The schema's worst case (512 models, longest ids): OFFERED_AGENT_MODELS_BODY_MAX_BYTES. */
export const OFFERED_MODELS_BODY_MAX_BYTES = OFFERED_AGENT_MODELS_BODY_MAX_BYTES;
/** The longest a read may take. */
export const OFFERED_MODELS_HTTP_TIMEOUT_MS = 4_000;
/** Cloud rejects a longer issuer in a service token. */
export const SERVICE_TOKEN_ISSUER_MAX_CHARS = 2_048;
/** What the admin read says where the gateway is not set up (no gateway origin, or no company for the caller). */
export const CORE_OFFERED_MODELS_NOT_SET_UP = "the core engine's model gateway is not set up in this deployment";
/** The only thing a failed read says. */
export const OFFERED_MODELS_READ_FAILED = "the gateway's offered models could not be read";

const failed = (): Error => new Error(OFFERED_MODELS_READ_FAILED);
const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The install's task-token signer and issuer, with (SOURCE-PIN) the reader of the sources a company's "Use AI from" choice allows. Everything that signs for the gateway is built from one of these, so a pin made by the root
 * reaches every token and service call it signs without each of them naming it. Absent `sourcePin`: nothing is pinned (the legacy behaviour).
 */
export interface TaskKeyTokens { signer: TokenSigner; issuer: string; sourcePin?: SourcePinReader | undefined }
/** The two service calls that pick a source for a company (the offered list and the rate quote the run price comes from): the only ones whose tokens may carry `srcs`. */
const SOURCE_PICKING_AUDIENCES: readonly string[] = [OFFERED_MODELS_AUDIENCE, "rovara-model-gateway-rate-quote"];

export interface OfferedModelsHttpInputs {
  /** SOURCE-PIN: the allowed sources of the company, signed into the service calls that pick a source (see `TaskKeyTokens`). */
  sourcePin?: SourcePinReader | undefined;
  /** The gateway's https origin (ROVARA_CORE_MODEL_GATEWAY_URL, already checked). */
  gatewayUrl: string;
  /** The install's sign-in issuer (DEVELOPER_TOKEN_ISSUER), whose JWKS publishes the task key. */
  issuer: string;
  /** The task key's signer (`taskKeySigner`: its public key carries purpose `task`). */
  signer: TokenSigner;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** The pause before the one quick retry of a gateway read that failed in a transient way (`gateway-read-retry.ts`); tests shorten it. */
  retryPauseMs?: number;
  /** MONEY-READ: where a read's fixed-words lines go (`money_read.failed`, `money_read.recovered`); default the broker's structured log. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/**
 * PLAN-APPROVAL-CLAIM: a token of a kind of its own that rides the same signing (the task key, the same header shape and clock window): its header `typ`, its life, and the claims it carries beyond the company's. Absent: an ordinary service token.
 * The extra claims never replace the base ones (iss, aud, jti, iat, nbf, exp, cid).
 */
export interface ServiceTokenOwn { typ: string; lifetimeSeconds: number; claims: Readonly<Record<string, string | number>> }

/** A service token for one company and one gateway audience, signed with the task key. Throws (fixed words) for anything that is not exactly what the gateway accepts. Also signs the eval authority ask (DEC 253k). */
export async function signServiceToken(input: Pick<OfferedModelsHttpInputs, "issuer" | "signer" | "now" | "sourcePin">, companyId: string, audience: string = OFFERED_MODELS_AUDIENCE, own?: ServiceTokenOwn): Promise<string> {
  if (typeof input.issuer !== "string" || input.issuer.length > SERVICE_TOKEN_ISSUER_MAX_CHARS || Buffer.byteLength(input.issuer) > TASK_TOKEN_SIGNING_INPUT_MAX_BYTES) throw failed();
  // The purpose is stamped by `taskKeySigner` (the signer is the task key's, wrapped); Cloud's pinned key ids are what decide which key is the task key.
  const key = await input.signer.publicJwk();
  if (key.rovara_purpose !== TASK_KEY_PURPOSE || key.kty !== "RSA" || key.alg !== TASK_TOKEN_ALGORITHM || key.use !== "sig" || typeof key.kid !== "string" || !/^[A-Za-z0-9_-]{16}$/u.test(key.kid)) throw failed();
  const iat = Math.floor((input.now?.() ?? Date.now()) / 1000);
  const header = { alg: TASK_TOKEN_ALGORITHM, typ: own?.typ ?? SERVICE_TOKEN_TYP, kid: key.kid };
  // SOURCE-PIN: the company's allowed sources ride on the calls that pick a source, so the gateway lists, quotes and prices only what it will admit. A pin that cannot be read fails the call (never read as "no pin").
  const pin = SOURCE_PICKING_AUDIENCES.includes(audience) ? await input.sourcePin?.(companyId) : undefined;
  const claims = { ...(own?.claims ?? {}), iss: input.issuer, aud: audience, jti: randomUUID(), iat, nbf: iat - SERVICE_TOKEN_NOT_BEFORE_SKEW_SECONDS, exp: iat + (own?.lifetimeSeconds ?? SERVICE_TOKEN_LIFETIME_SECONDS), cid: companyId, ...(pin === undefined ? {} : { srcs: [...pin] }) };
  const signingInput = Buffer.from(`${base64url(header)}.${base64url(claims)}`);
  if (signingInput.byteLength > TASK_TOKEN_SIGNING_INPUT_MAX_BYTES) throw failed();
  const signature = await input.signer.sign(signingInput);
  return `${signingInput.toString()}.${signature.toString("base64url")}`;
}

/** Reads a body of at most `limit` bytes, or throws. */
export async function boundedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw failed();
  if (response.body === null) return "";
  const reader = response.body.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => undefined); throw failed(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function offeredModelsReader(input: OfferedModelsHttpInputs): OfferedModelsReader {
  return {
    async offered(companyId) {
      // The company is checked before anything is signed or sent: the path and the token can only ever name a well-formed company id.
      const checked = OrgIdSchema.safeParse(companyId);
      if (!checked.success) throw failed();
      const company: string = checked.data;
      // MONEY-READ: the shared client (one try held to its time as a whole, one quick retry of a read that FAILED, a logged reason); every way of not getting the list is the one fixed sentence.
      try {
        return await readMoney("offered_models", { timeoutMs: input.timeoutMs ?? OFFERED_MODELS_HTTP_TIMEOUT_MS, pauseMs: input.retryPauseMs, log: input.log, words: OFFERED_MODELS_READ_FAILED }, async ({ signal }) => {
          const answer = await gatewayRequest({ inputs: input, companyId: company, audience: OFFERED_MODELS_AUDIENCE, path: `/v1/service/companies/${company}/offered-models`, maxBytes: OFFERED_MODELS_BODY_MAX_BYTES, words: OFFERED_MODELS_READ_FAILED, headers: { [OFFERED_FACTS_HEADER]: OFFERED_FACTS_HEADER_VALUE, [OFFERED_GROUPS_HEADER]: OFFERED_GROUPS_HEADER_VALUE } }, signal);
          if (answer.status !== 200) throw unusableStatus(OFFERED_MODELS_READ_FAILED, answer);
          const parsed = OfferedAgentModelsSchema.safeParse(answer.body);
          if (!parsed.success) throw new GatewayAnswerUnusableError(OFFERED_MODELS_READ_FAILED, { reason: "bad_body", status: 200 });
          // This reader asked for the facts (OFFERED_FACTS_HEADER) and for the source groups (OFFERED_GROUPS_HEADER); a gateway older than them ignores the headers and sends none (the stop-gap rows, and the flat list alone, then answer).
          // The ratings the gateway sent are what the review gate and the classifier read (contracts rating-book.ts): Code keeps no model table of its own.
          rememberOfferedRatings(parsed.data.models);
          return parsed.data;
        });
      } catch { throw failed(); }
    },
  };
}

/**
 * The reader of a deployment: built wherever the model gateway is configured (ROVARA_CORE_MODEL_GATEWAY_URL with its agent model, checked) and the install has a task-token signer and issuer.
 * Only the broker reads the offered list and signs; the dispatcher reads the broker's short-lived validation on the company's existing policy row (ANSWER-3) and gets no signing rights.
 * One reader serves every company of the deployment (the company is each call's argument).
 */
export function offeredModelsReaderFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => TaskKeyTokens | undefined) | undefined, fetchImpl?: typeof fetch): OfferedModelsReader | undefined {
  const settings = readGatewayModelAccess(env);
  if (settings === undefined || "problem" in settings) return undefined;
  const tokens = taskTokens?.();
  if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "") return undefined;
  return offeredModelsReader({ gatewayUrl: settings.gatewayUrl, issuer: tokens.issuer, signer: tokens.signer, ...(tokens.sourcePin === undefined ? {} : { sourcePin: tokens.sourcePin }), ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
}

/**
 * DEC 254g: the admin read behind `GET /v1/admin/core/offered-models` (contracts CORE_OFFERED_MODELS_ADMIN_PATH), which `agentx config set coreEngine.agentModel` checks a model against
 * before any deploy. It needs only the gateway's origin (ROVARA_CORE_MODEL_GATEWAY_URL, checked) and the install's task-token signer and issuer, NOT the agent model or the choice switch:
 * the agent model is what is being chosen. Absent (no gateway origin, or one that is not an https origin): undefined, and the route answers "not set up". The company is the caller's
 * (the route resolves it from membership); every failure is the reader's fixed words.
 */
export function adminOfferedModelsFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: () => TaskKeyTokens | undefined, fetchImpl?: typeof fetch):
  ((companyId: string) => Promise<OfferedAgentModels>) | undefined {
  const gatewayUrl = readGatewayUrl(env);
  if (typeof gatewayUrl !== "string") return undefined;
  return async (companyId) => {
    let tokens: TaskKeyTokens | undefined;
    try { tokens = taskTokens(); } catch { throw failed(); }
    if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "") throw failed();
    const answer = await offeredModelsReader({ gatewayUrl, issuer: tokens.issuer, signer: tokens.signer, ...(tokens.sourcePin === undefined ? {} : { sourcePin: tokens.sourcePin }), ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) }).offered(companyId);
    const parsed = OfferedAgentModelsSchema.safeParse(answer);
    if (!parsed.success) throw failed();
    return parsed.data;
  };
}
