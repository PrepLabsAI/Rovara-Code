// "Test this model": a company that connected its OWN key can try one model on it with one tiny tool-call request (the same request the catalog's probe sends), only after being shown what the call costs at the
// most and confirming it. The server side of the button (the screen comes later). Rovara's catalog probes never use a company key; this is the one place a company's key is opened for a test, and only on this
// company's own say-so:
//
//   POST /v1/service/companies/<company>/test-model   body { provider: "openai"|"anthropic"|"openrouter", model, confirm?: true, costMicros?: <the previewed cost> }
//
//   no confirm       answers `preview` with the most the call can cost (the model's exact listed price on the probe's token bounds). Nothing is sent, nothing is spent, no key is opened.
//   confirm: true    needs `costMicros` equal to the preview recomputed now (a price that moved since the preview is refused with the new cost, never charged), then audits the request FIRST (a row that cannot be
//                    written means no call), sends the one request with the company's key, audits the result with what it cost, and answers `done` with whether the tool call worked and its cost.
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
  now?: () => number;
}

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u;
const refused = { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } } as const;
const bad = (code: string, status = 400) => ({ status, body: { state: "refused", reason: code } });
const usd = (micros: number): number => micros / 1_000_000;

export async function answerTestModel(options: TestModelOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>>; body: Buffer | undefined }): Promise<{ status: number; body: unknown }> {
  const target = TEST_MODEL_PATH.exec(request.url);
  if (target === null) return { status: 404, body: { error: { type: "not_found" } } };
  if (request.method !== "POST") return { status: 405, body: { error: { type: "not_found" } } };
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return refused;
  let claims: Claims | undefined;
  try { claims = await options.verify(auth.slice(7)); } catch { return refused; }
  if (claims === undefined || claims.cid !== target[1]) return refused;
  if (request.body === undefined) return bad("too_large", 413);
  let input: Record<string, unknown> | undefined;
  try { input = record(JSON.parse(request.body.toString("utf8"))); } catch { input = undefined; }
  const keys = input === undefined ? [] : Object.keys(input);
  if (input === undefined || keys.some((k) => k !== "provider" && k !== "model" && k !== "confirm" && k !== "costMicros")) return bad("bad_request");
  const provider = PROVIDERS.find((p) => p === input.provider);
  const model = typeof input.model === "string" && MODEL.test(input.model) ? input.model : undefined;
  if (provider === undefined || model === undefined) return bad("bad_request");
  if (input.confirm !== undefined && typeof input.confirm !== "boolean") return bad("bad_request");
  if (input.costMicros !== undefined && !whole(input.costMicros)) return bad("bad_request");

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

  if (input.confirm !== true) {
    return { status: 200, body: { state: "preview", provider, model, maxCostMicros: cost, maxCostUsd: usd(cost), needsConfirm: true,
      note: "One small request on your own key. You pay your provider at most this much; nothing is sent until you confirm." } };
  }
  // A confirm names the cost it was shown; a price that moved since (or a confirm that skipped the preview) is refused, never charged.
  if (input.costMicros !== cost) return { status: 409, body: { state: "price_changed", maxCostMicros: cost, maxCostUsd: usd(cost) } };

  const row = { companyId: claims.cid, provider, model, costMicros: cost } as const;
  try { await options.audit({ step: "requested", ...row }); } catch { return bad("unavailable", 503); }
  let outcome: string; let spent = 0;
  try {
    const key = async (): Promise<string> => { const k = await options.keys.keyFor(claims.iss, claims.cid, provider); if (k === undefined) throw new Error("no key"); return k; };
    const ports = { http: options.http, key };
    const answer = provider === "anthropic" ? await anthropicMessages(ports)(built.body)
      : provider === "openrouter" ? await openRouterChat(ports)(built.body)
        : await openAiChat(ports)(built.body, built.path);
    if (answer.status === 401 || answer.status === 403) { try { await options.keys.refused?.(claims.iss, claims.cid, provider); } catch { /* a warning never changes a call */ } outcome = "key_refused"; }
    else {
      const read = classifyProbe(built.kind, answer);
      outcome = read.passed ? "passed" : read.retry === true ? "provider_busy" : read.reason ?? "failed";
      spent = read.retry === true && answer.status !== 200 ? 0 : probeCostMicros(read, { inputMicrosPerMTok: inMicros, outputMicrosPerMTok: outMicros });
    }
  } catch { outcome = "no_answer"; spent = 0; }
  try { await options.audit({ step: "result", ...row, costMicros: spent, outcome }); } catch { /* the request row stands; a lost result row never changes the answer */ }
  return { status: 200, body: { state: "done", provider, model, passed: outcome === "passed", result: outcome, costMicros: spent, costUsd: usd(spent) } };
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
