// "Test this model": a company that connected its OWN key can try one model on it with one tiny tool-call request (the same request the catalog's probe sends), only after being shown what the call costs at the
// most and confirming it. The server side of the button (the screen comes later). Rovara's catalog probes never use a company key; this is the one place a company's key is opened for a test, and only on this
// company's own say-so:
//
//   POST /v1/service/companies/<company>/test-model   body { provider: "openai"|"anthropic"|"openrouter", model, confirm?: true, costMicros?: <the previewed cost> }
//
//   no confirm       answers `preview` with the most the call can cost (the model's exact listed price on the probe's token bounds). Nothing is sent, nothing is spent, no key is opened.
//   confirm: true    needs `costMicros` equal to the preview recomputed now (a price that moved since the preview is refused with the new cost, never charged), then spends the signed call's one use (its `jti`:
//                    a confirm cannot be replayed within the token's seconds, on this task or another), audits the request FIRST (a row that cannot be written means no call), sends the one request with the company's key, audits the result with what it cost, and answers `done` with whether the tool call worked and its cost.
//
// The audit row holds the company, the provider, the model, the confirmed cost and the result word. Never a key, a prompt or any provider text. A model with no exact price is refused (no cost can be shown).
import type { IncomingMessage, ServerResponse } from "node:http";
import { COMPANY, record, whole } from "./model-gateway-token.js";
import { SERVICE_TOKEN_CLAIMS, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE } from "./offered-models.js";
import type { SignedTokenKind } from "./token.js";
import type { LearningKeySource } from "./learning-route.js";
import { serviceCallLimiter } from "./service-call.js";
import { anthropicMessages, openAiChat, openRouterChat, type JsonFetch } from "./model-catalog-ports.js";
import { classifyProbe, probeCostMicros, probeRequest, probeWorstCaseMicros } from "./model-catalog-probe.js";
import { openRouterAdmittedPolicy, type OpenRouterRows } from "./openrouter-policy.js";
import type { CatalogPrices } from "./gateway-model-catalog.js";

export const TEST_MODEL_AUDIENCE = "rovara-model-gateway-test-model";
export const TEST_MODEL_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/test-model(?:\?.*)?$/u;
/** The most one company test may cost; a model whose probe could cost more is refused with the cost shown. */
export const TEST_MODEL_MAX_COST_MICROS = 1_000_000;
const BODY_MAX = 1024;
const PROVIDERS = ["openai", "anthropic", "openrouter"] as const;
type Provider = (typeof PROVIDERS)[number];
interface Claims { iss: string; cid: string; aud: typeof TEST_MODEL_AUDIENCE; jti: string; iat: number; nbf: number; exp: number }

export const TEST_MODEL_TOKEN_KIND: SignedTokenKind<Claims> = {
  typ: SERVICE_TOKEN_TYPE, maxSeconds: SERVICE_TOKEN_SECONDS,
  parse(value) {
    const c = record(value);
    if (c === undefined || Object.keys(c).length !== SERVICE_TOKEN_CLAIMS.length || !SERVICE_TOKEN_CLAIMS.every((k) => Object.hasOwn(c, k)) || c.aud !== TEST_MODEL_AUDIENCE || typeof c.iss !== "string" || !c.iss || c.iss.length > 2048 || typeof c.cid !== "string" || !COMPANY.test(c.cid) || typeof c.jti !== "string" || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
    return c as unknown as Claims;
  },
};

/** One audit row: what was asked and what happened, in fixed words. */
export interface TestModelAudit {
  step: "requested" | "result";
  companyId: string; provider: Provider; model: string; costMicros: number;
  /** `result` rows: `passed`, a failure word, or `no_answer`. */
  outcome?: string;
}
export interface TestModelOptions {
  verify(token: unknown): Promise<Claims | undefined>;
  keys: Pick<LearningKeySource, "connected" | "keyFor"> & Partial<Pick<LearningKeySource, "refused">>;
  prices: CatalogPrices;
  openRouter?: OpenRouterRows;
  http: JsonFetch;
  /** Writes one audit row; throws when it could not be written (the call is then not made). */
  audit(row: TestModelAudit): Promise<void>;
  /** Spends a confirmed call's one use by its token id (an atomic, durable write): true the first time, false for a replay; throws when it could not be written (the call is then not made). */
  consume(jti: string): Promise<boolean>;
  now?: () => number;
}

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u;
const refused = { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } } as const;
const bad = (code: string, status = 400) => ({ status, body: { state: "refused", reason: code } });
const usd = (micros: number): number => micros / 1_000_000;

type Reply = { status: number; body: unknown };
interface Asked { provider: Provider; model: string; confirm: boolean; costMicros: number | undefined }
/** The request's body as the one thing it may be (a provider, a model, and optionally `confirm` and the previewed cost), or the fixed refusal. */
function askedOf(body: Buffer): Asked | Reply {
  let input: Record<string, unknown> | undefined;
  try { input = record(JSON.parse(body.toString("utf8"))); } catch { input = undefined; }
  if (input === undefined || Object.keys(input).some((k) => k !== "provider" && k !== "model" && k !== "confirm" && k !== "costMicros")) return bad("bad_request");
  const provider = PROVIDERS.find((p) => p === input.provider);
  const model = typeof input.model === "string" && MODEL.test(input.model) ? input.model : undefined;
  if (provider === undefined || model === undefined) return bad("bad_request");
  if (input.confirm !== undefined && typeof input.confirm !== "boolean") return bad("bad_request");
  if (input.costMicros !== undefined && !whole(input.costMicros)) return bad("bad_request");
  return { provider, model, confirm: input.confirm === true, costMicros: input.costMicros as number | undefined };
}
const isReply = (value: Asked | Reply | Quote): value is Reply => Object.hasOwn(value, "status");
interface Quote { cost: number; inMicros: number; outMicros: number; built: NonNullable<ReturnType<typeof probeRequest>> }

/** What the call would cost at most, from the model's exact listed price, and the request it would send; or the fixed refusal (no key connected, no exact price, not offered, not testable, too dear). */
async function quoteOf(options: TestModelOptions, claims: Claims, asked: Asked): Promise<Quote | Reply> {
  const { provider, model } = asked;
  // The company's own key must be connected for this provider (read as existence only: no key is opened for a preview).
  try { if (!await options.keys.connected(claims.iss, claims.cid, provider)) return bad("no_key", 409); } catch { return bad("unavailable", 503); }
  const found = record(await Promise.resolve(options.prices.priceFor(provider, model)).catch(() => undefined));
  const inMicros = found?.estimated === true || found?.operatorReview === true ? undefined : found?.inputMicrosPerMTok;
  const outMicros = found?.outputMicrosPerMTok;
  if (!whole(inMicros) || !whole(outMicros)) return bad("unpriced", 422);
  const policy = provider === "openrouter" ? openRouterAdmittedPolicy(options.openRouter, model) : undefined;
  if (provider === "openrouter" && policy === undefined) return bad("not_offered", 422);
  const built = probeRequest(provider, { name: model, id: model }, policy);
  if (built === undefined) return bad("not_testable", 422);
  const cost = probeWorstCaseMicros({ inputMicrosPerMTok: inMicros, outputMicrosPerMTok: outMicros });
  if (cost > TEST_MODEL_MAX_COST_MICROS) return { status: 422, body: { state: "refused", reason: "too_dear", maxCostMicros: cost, maxCostUsd: usd(cost) } };
  return { cost, inMicros, outMicros, built };
}

/** The one request on the company's own key, and what it cost: a refused key is marked refused (and costs nothing); a failure to answer costs nothing. */
async function callOnCompanyKey(options: TestModelOptions, claims: Claims, asked: Asked, quote: Quote): Promise<{ outcome: string; spent: number }> {
  const { provider } = asked;
  try {
    const key = async (): Promise<string> => { const k = await options.keys.keyFor(claims.iss, claims.cid, provider); if (k === undefined) throw new Error("no key"); return k; };
    const ports = { http: options.http, key };
    const answer = provider === "anthropic" ? await anthropicMessages(ports)(quote.built.body)
      : provider === "openrouter" ? await openRouterChat(ports)(quote.built.body)
        : await openAiChat(ports)(quote.built.body, quote.built.path);
    if (answer.status === 401 || answer.status === 403) { try { await options.keys.refused?.(claims.iss, claims.cid, provider); } catch { /* a warning never changes a call */ } return { outcome: "key_refused", spent: 0 }; }
    const read = classifyProbe(quote.built.kind, answer);
    const outcome = read.passed ? "passed" : read.retry === true ? "provider_busy" : read.reason ?? "failed";
    const prices = { inputMicrosPerMTok: quote.inMicros, outputMicrosPerMTok: quote.outMicros };
    return { outcome, spent: read.retry === true && answer.status !== 200 ? 0 : probeCostMicros(read, prices) };
  } catch { return { outcome: "no_answer", spent: 0 }; }
}

/** A confirmed test: the cost it names must be the cost now; the signed call's one use is spent; the request is audited BEFORE the call and the result after. */
async function confirmed(options: TestModelOptions, claims: Claims, asked: Asked, quote: Quote): Promise<Reply> {
  // A confirm names the cost it was shown; a price that moved since (or a confirm that skipped the preview) is refused, never charged.
  if (asked.costMicros !== quote.cost) return { status: 409, body: { state: "price_changed", maxCostMicros: quote.cost, maxCostUsd: usd(quote.cost) } };
  // One use per signed call: a captured confirm cannot be sent again (each send would spend the company's key again). Failing to record the use is a refusal, never a call.
  try { if (!await options.consume(claims.jti)) return bad("already_used", 409); } catch { return bad("unavailable", 503); }
  const row = { companyId: claims.cid, provider: asked.provider, model: asked.model, costMicros: quote.cost } as const;
  try { await options.audit({ step: "requested", ...row }); } catch { return bad("unavailable", 503); }
  const { outcome, spent } = await callOnCompanyKey(options, claims, asked, quote);
  try { await options.audit({ step: "result", ...row, costMicros: spent, outcome }); } catch { /* the request row stands; a lost result row never changes the answer */ }
  return { status: 200, body: { state: "done", provider: asked.provider, model: asked.model, passed: outcome === "passed", result: outcome, costMicros: spent, costUsd: usd(spent) } };
}

export async function answerTestModel(options: TestModelOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>>; body: Buffer | undefined }): Promise<Reply> {
  const target = TEST_MODEL_PATH.exec(request.url);
  if (target === null) return { status: 404, body: { error: { type: "not_found" } } };
  if (request.method !== "POST") return { status: 405, body: { error: { type: "not_found" } } };
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return refused;
  let claims: Claims | undefined;
  try { claims = await options.verify(auth.slice(7)); } catch { return refused; }
  if (claims === undefined || claims.cid !== target[1]) return refused;
  if (request.body === undefined) return bad("too_large", 413);
  const asked = askedOf(request.body);
  if (isReply(asked)) return asked;
  const quote = await quoteOf(options, claims, asked);
  if (isReply(quote)) return quote;
  if (!asked.confirm) {
    return { status: 200, body: { state: "preview", provider: asked.provider, model: asked.model, maxCostMicros: quote.cost, maxCostUsd: usd(quote.cost), needsConfirm: true,
      note: "One small request on your own key. You pay your provider at most this much; nothing is sent until you confirm." } };
  }
  return confirmed(options, claims, asked, quote);
}

export function createTestModelHandler(options: TestModelOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limiter = serviceCallLimiter(options.now ?? Date.now, 2, 30);
  return async (req, res) => {
    const release = limiter.take();
    try {
      let body: Buffer | undefined;
      const parts: Buffer[] = []; let size = 0;
      try {
        for await (const chunk of req) { size += (chunk as Uint8Array).length; if (size > BODY_MAX) { body = undefined; parts.length = 0; break; } parts.push(Buffer.from(chunk as Uint8Array)); }
        body = size > BODY_MAX ? undefined : Buffer.concat(parts);
      } catch { body = undefined; }
      const answer = release === undefined ? { status: 429, body: { error: { type: "busy" } } } : await answerTestModel(options, { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      if (res.destroyed || res.headersSent) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}
