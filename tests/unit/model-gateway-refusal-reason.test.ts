// The gateway's refusal log line names WHICH run-price check refused a `run_price_authorization_required` call (a fixed word per check), so a refusal can be
// proven from logs. LOG ONLY: the client's status, code and words are pinned unchanged here. Fixed words only: no token, price, prompt or id in the line.
// D7 (2026-12-10): price doubt never refuses a call. Only the checks that are no price doubt (the account, the source, the connection, an unbounded request) still refuse here; every price check
// (an expired or moved price basis, a rate above the signed ceiling, a derived cache-write rate, a missing signed price) is LOGGED as `price_doubt_charged` and the call is sent and charged.
import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, claims, mint, now, scope, setup } from "./model-gateway-fixture.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import { parseTaskClaims, type RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import { noRows } from "./model-gateway-openrouter-rows.js";
import { runPriceDenial, type RunPriceDenial } from "../../packages/model-gateway/src/run-price.js";
import type { RefusedLog } from "../../packages/model-gateway/src/server.js";
import { isPriceDoubt, STILL_REFUSED_REASONS } from "../../packages/model-gateway/src/price-doubt.js";
import { runPriceDenials } from "../../packages/model-gateway/src/run-price.js";

beforeAll(denyNetwork);
const pi = JSON.parse(readFileSync(new URL("../fixtures/model-gateway/pi-ai-1.5.2-anthropic-messages.json", import.meta.url), "utf8")) as { model: string; system: Array<Record<string, unknown>>; messages: Array<{ role: string; content: Array<Record<string, unknown>> }>; tools: Array<Record<string, unknown>>; stream: boolean; max_tokens: number };
const catalog = "us.anthropic.claude-sonnet-4-5-v1:0";
const CHANGED = "AI source or price changed; pause this run for fresh authorization.";
const IMAGE = "This image can't be priced (only inline png, jpeg, gif or webp up to the size limit can be sent). Send it inline or leave it out.";
const refusals = (logs: readonly unknown[]) => logs.filter((line): line is RefusedLog => (line as { event?: unknown }).event === "refused");
const doubtLines = (logs: readonly unknown[]) => logs.filter((line): line is { event: "price_doubt_charged"; reasons: string; charge: string } => (line as { event?: unknown }).event === "price_doubt_charged");
const body = (type: string, message: string) => JSON.stringify({ error: { type, message } });

/** The operator-account agent route with a signed run price (the quote the gateway itself issues). `rates` omit cache writes when `noWrite`. */
async function world(noWrite = false) {
  const rates = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 250_000, ...(noWrite ? {} : { cacheWrite5mMicrosPerMTok: 4_000_000, cacheWrite1hMicrosPerMTok: 6_000_000 }) };
  const prices = new SnapshotPriceSource({ load: async () => ({ version: 9, sources: { litellm: { fetchedAt: now - 100, count: 1, entries: [{ provider: "bedrock", model: catalog, kind: "chat", ...rates }] } } }), save: async () => false }, { now: () => now, overrides: [] });
  await prices.reload();
  const rovara = { sourceId: "operator-account@region", models: new Map([[pi.model, catalog]]), exempt: new Set<string>() };
  const sources = { sourceFor: async () => "rovara" as const };
  const keys = { connected: async () => false, keyFor: async () => undefined };
  const quoted = await answerRateQuote({ prices, now: () => now, region: "us-west-2", switchedOn: new Set(), offeredProviders: new Set(["bedrock"]), sources, keys, rovara,
    verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) }, { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${pi.model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
  const grant = (quoted.body as { runPrice: RunPrice }).runPrice;
  expect(grant).toBeDefined();
  const f = setup({ prices, agentKeys: keys, chargeReceipts: { source: (_claims, _model, resolved) => resolved } });
  f.deps.agentAi = { sources, rovara: { ...rovara, transport: f.deps.transport } };
  const plain = { model: pi.model, messages: [{ role: "user", content: "PROMPT-CANARY" }], max_tokens: 10, stream: true };
  const run = async (changes: Partial<RunPrice> | undefined, request: unknown = plain, now2?: () => number) => {
    if (now2 !== undefined) f.deps.now = now2;
    const sink = await call(f.deps, request, mint({ mdl: [pi.model], ...(changes === undefined ? {} : { runPrice: { ...grant, ...changes } }) }));
    return { sink, lines: refusals(f.logs), sent: f.calls.length };
  };
  return { ...f, grant, run, plain };
}
const cached = () => { const b = structuredClone(pi); for (const block of [...b.system, ...b.messages[0]!.content, ...b.tools]) delete block.cache_control; b.system[0]!.cache_control = { type: "ephemeral" }; return b; };
const expected = (reason: string, message = CHANGED) => ({ event: "refused", code: "run_price_authorization_required", status: 409, route: "agent", payer: "rovara", reason, _message: message });
async function refusedWith(changes: Partial<RunPrice> | undefined, reason: string, opts: { request?: (w: Awaited<ReturnType<typeof world>>) => unknown; noWrite?: boolean; message?: string; now?: () => number } = {}) {
  const w = await world(opts.noWrite);
  const out = await w.run(changes, opts.request?.(w) ?? w.plain, opts.now);
  const { _message, ...line } = expected(reason, opts.message);
  expect(out.lines).toEqual([line]);
  // The client's answer is exactly what it was before the reason existed: same status, same code, same words, no reason.
  expect(out.sink.status).toBe(409);
  // Only a price rise adds a key (`error.reason: "price_rose"`); every other refusal is byte for byte what it was.
  expect(out.sink.text()).toBe(reason === "rate_above_ceiling" ? JSON.stringify({ error: { type: "run_price_authorization_required", message: _message, reason: "price_rose" } }) : body("run_price_authorization_required", _message));
  expect(out.sent).toBe(0);
  expect(JSON.stringify(w.logs)).not.toMatch(/PROMPT-CANARY|fixture-|eyJ|AAAA/u);
}

/** D7: the price check that used to refuse now only logs: the call is sent (200), nothing is refused, and the doubt line names the reason. */
async function chargedWith(changes: Partial<RunPrice> | undefined, reason: string, opts: { request?: (w: Awaited<ReturnType<typeof world>>) => unknown; noWrite?: boolean; now?: () => number } = {}) {
  const w = await world(opts.noWrite);
  const out = await w.run(changes, opts.request?.(w) ?? w.plain, opts.now);
  expect(out.sink.status).toBe(200);
  expect(out.lines).toEqual([]);
  expect(out.sent).toBe(1);
  const doubts = doubtLines(w.logs);
  expect(doubts).toHaveLength(1);
  expect(doubts[0]!.reasons.split(",")).toContain(reason);
  expect(JSON.stringify(w.logs)).not.toMatch(/PROMPT-CANARY|fixture-|eyJ|AAAA/u);
  return { ...w, out, doubt: doubts[0]! };
}

it("a signed authorization for another model, provider, source or revision is refused with its own reason", async () => {
  await refusedWith({ catalogModel: "other-model" }, "model_mismatch");
  await refusedWith({ provider: "anthropic" }, "provider_mismatch");
  await refusedWith({ sourceId: "another-account@region" }, "source_mismatch");
  await refusedWith({ connectionRevision: "rotated" }, "connection_changed");
});
it("an expired authorization is logged as token_expired and the call goes on (D7)", async () => {
  const w = await world();
  await chargedWith({ expiresAt: now + 1_000 }, "token_expired", { now: () => now + 2_000 });
  expect(w.grant.expiresAt).toBeGreaterThan(now);
});
it("a price basis that moved is logged with which part (hash, version, missing) and the call goes on (D7)", async () => {
  await chargedWith({ snapshotHash: "0".repeat(64) }, "snapshot_mismatch");
  await chargedWith({ snapshotVersion: 8 }, "snapshot_version_mismatch");
  const w = await world();
  w.deps.prices = { priceFor: w.deps.prices!.priceFor.bind(w.deps.prices) };
  const out = await w.run({});
  expect(out.lines).toEqual([]);
  expect(out.sink.status).toBe(200);
  expect(doubtLines(w.logs).map((line) => line.reasons)).toEqual([expect.stringContaining("price_basis_missing")]);
});
it("a rate above the signed ceiling is logged as rate_above_ceiling and the call is charged at the gateway's own, higher price (D7)", async () => {
  const w = await world();
  const above = await chargedWith({ inputUsdPerMillion: w.grant.inputUsdPerMillion / 2 }, "rate_above_ceiling");
  // The gateway's own price, above the signed one: 2 input + 5 output + 3 cache-read + 4 cache-write tokens (the dearer 1-hour write rate, as the usage does not split them) at $1 / $2 / $0.25 / $6 per million = 36.75 micros, rounded up.
  const rows = await above.meter.read(scope);
  expect(rows.every((row) => row.spentMicros === 37 && row.overrun === false)).toBe(true);
  expect(above.out.sink.text()).not.toContain("price_rose");
});
it("a request the price cannot bound says input_unbounded, an unpriceable image image_unbounded", async () => {
  await refusedWith({}, "input_unbounded", { request: (w) => ({ ...w.plain, messages: [{ role: "user", content: [{ type: 1 }] }] }) });
  await refusedWith({}, "image_unbounded", { message: IMAGE, request: (w) => ({ ...w.plain, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.invalid/private" } }] }] }) });
});
it("a cached call with no known cache-write price is logged as cache_write_price_unknown and charged at the derived write rate (D7)", async () => {
  const charged = await chargedWith({}, "cache_write_price_unknown", { noWrite: true, request: () => cached() });
  expect(charged.doubt.charge).toBe("completed_rates");
  // Not refused, and the 4 cache-write tokens are counted at the derived 2x-input write rate, never at $0: 2 + 5*2 + 3*0.25 + 4*2 = 20.75 micros, rounded up.
  const rows = await charged.meter.read(scope);
  expect(rows.every((row) => row.spentMicros === 21)).toBe(true);
});
it("an admitted call logs no reason, and a mutant reason or a missing reason is caught by the exact-line pins above", async () => {
  const w = await world();
  const ok = await call(w.deps, w.plain, mint({ mdl: [pi.model], runPrice: w.grant }));
  expect(ok.status).toBe(200);
  expect(refusals(w.logs)).toEqual([]);
});

it("every direct check of the signed authorization names itself (unit)", () => {
  const base: RunPrice = { companyId: claims.cid, model: pi.model, catalogModel: catalog, provider: "bedrock", sourceId: "s", connectionRevision: "r", expiresAt: now + 60_000, snapshotHash: "h", snapshotVersion: 9, inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 6 };
  const source = { source: { kind: "rovara_ai" as const, id: "s", name: "Operator AI", provider: "bedrock", connectionRevision: "r" }, billing: "customer" as const };
  const price = { estimated: false, priceVersion: 9, inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 250_000, cacheWrite5mMicrosPerMTok: 4_000_000, cacheWrite1hMicrosPerMTok: 6_000_000 };
  const check = (grant: Partial<RunPrice>, over: { price?: object; source?: typeof source | undefined; provider?: string; model?: string; at?: number; rows?: object } = {}): RunPriceDenial | undefined =>
    runPriceDenial({ ...parseTaskClaims({ ...claims, mdl: [pi.model] })!, runPrice: { ...base, ...grant } }, over.provider ?? "bedrock", over.model ?? catalog, "source" in over ? over.source : source, { ...price, ...over.price }, over.at ?? now, over.rows as never);
  expect(check({})).toBeUndefined();
  expect(check({ companyId: `org_${"b".repeat(20)}` })).toBe("company_mismatch");
  expect(check({ model: "x" })).toBe("model_mismatch");
  expect(check({ catalogModel: "x" })).toBe("model_mismatch");
  expect(check({ expiresAt: now })).toBe("token_expired");
  expect(check({ provider: "anthropic" })).toBe("provider_mismatch");
  expect(check({}, { provider: "anthropic" })).toBe("provider_mismatch");
  expect(check({}, { source: undefined })).toBe("provider_mismatch");
  expect(check({ sourceId: "t" })).toBe("source_mismatch");
  expect(check({ connectionRevision: "q" })).toBe("connection_changed");
  expect(check({}, { price: { operatorReview: true } })).toBe("price_operator_review");
  expect(check({}, { price: { estimated: true } })).toBe("price_estimated");
  expect(check({ snapshotVersion: 8 })).toBe("price_version_changed");
  expect(check({ outputUsdPerMillion: 1 })).toBe("rate_above_ceiling");
  expect(check({ cacheWriteUsdPerMillion: 5 })).toBe("rate_above_ceiling");
  // OpenRouter: the model's own row of the live list must be the one signed.
  expect(check({ provider: "openrouter", snapshotHash: "stale" }, { provider: "openrouter", source: { ...source, source: { ...source.source, provider: "openrouter" } }, rows: noRows(now) })).toBe("tariff_snapshot_changed");
  // A token with no run price is never denied here.
  expect(runPriceDenial(parseTaskClaims({ ...claims, mdl: [pi.model] })!, "bedrock", catalog, source, price as never, now)).toBeUndefined();
});

it("D7: only the account, ledger, request-size and signed-price-required checks still refuse (an allow-list of doubt); every price check is price doubt (logged, charged, never refused)", () => {
  const all = ["company_mismatch", "model_mismatch", "token_expired", "provider_mismatch", "source_mismatch", "connection_changed", "tariff_snapshot_changed", "price_operator_review", "price_estimated", "price_version_changed", "rate_above_ceiling",
    "signed_price_missing", "rovara_signed_price_missing", "price_usage_estimated", "receipts_unavailable", "settlement_unavailable", "input_unbounded", "media_unsupported", "image_unbounded", "price_basis_missing", "snapshot_mismatch", "snapshot_version_mismatch", "cache_write_price_unknown"];
  expect(all.filter((reason) => !isPriceDoubt(reason)).sort()).toEqual([...STILL_REFUSED_REASONS].sort());
  expect(all.filter(isPriceDoubt).sort()).toEqual(["cache_write_price_unknown", "price_basis_missing", "price_estimated", "price_operator_review", "price_usage_estimated", "price_version_changed", "rate_above_ceiling", "rovara_signed_price_missing", "snapshot_mismatch", "snapshot_version_mismatch", "tariff_snapshot_changed", "token_expired"]);
});
it("every failing direct check is listed, so a price check that fails first never hides an account check that still refuses (D7)", () => {
  const base: RunPrice = { companyId: claims.cid, model: pi.model, catalogModel: catalog, provider: "bedrock", sourceId: "s", connectionRevision: "r", expiresAt: now - 1, snapshotHash: "h", snapshotVersion: 8, inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.25, cacheWriteUsdPerMillion: 6 };
  const source = { source: { kind: "rovara_ai" as const, id: "other", name: "Operator AI", provider: "bedrock", connectionRevision: "r" }, billing: "customer" as const };
  const price = { estimated: true, priceVersion: 9, inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 250_000, cacheWrite5mMicrosPerMTok: 4_000_000, cacheWrite1hMicrosPerMTok: 6_000_000 };
  const denied = runPriceDenials({ ...parseTaskClaims({ ...claims, mdl: [pi.model] })!, runPrice: base }, "bedrock", catalog, source, price, now);
  // Expired and an estimated price (both price doubt) come BEFORE the source check that refuses: the list keeps all three, in the first-failure order of runPriceDenial.
  expect(denied).toEqual(["token_expired", "source_mismatch", "price_estimated", "price_version_changed"]);
  expect(denied.find((reason) => !isPriceDoubt(reason))).toBe("source_mismatch");
});

it("an OpenRouter source called without a signed run price says signed_price_missing, with the same answer as ever", async () => {
  const source = { kind: "company_key" as const, id: "src_router", name: "Fixture", provider: "openrouter", connectionRevision: "r1" };
  const keys = { connected: async () => true, keyFor: async () => "fixture", resolveForCharge: async () => ({ source, key: async () => "fixture" }), identityFor: async () => ({ sourceId: source.id, versionId: source.connectionRevision }) };
  const f = setup({ agentKeys: keys });
  f.deps.agentAi = { sources: { sourceFor: async () => "openrouter_key" as const }, switchedOn: new Set(["openrouter"]), openrouter: { transport: f.deps.transport } };
  const sink = await call(f.deps, { model: "vendor/model", messages: [{ role: "user", content: "PROMPT-CANARY" }], max_tokens: 10, stream: true }, mint({ mdl: ["vendor/model"] }));
  expect(sink.status).toBe(409);
  expect(sink.text()).toBe(body("run_price_authorization_required", "Authorize the current AI source and price before this run."));
  expect(refusals(f.logs)).toEqual([{ event: "refused", code: "run_price_authorization_required", status: 409, route: "agent", reason: "signed_price_missing" }]);
  expect(f.calls).toEqual([]);
});

it("the gateway's price-rise word is the contracts' word, and the body helper adds it to an error object only", async () => {
  const { PRICE_ROSE_REASON, withPriceRose } = await import("../../packages/model-gateway/src/price-rose-body.js");
  const { RUN_PRICE_ROSE_REASON } = await import("@agentx/contracts");
  expect(PRICE_ROSE_REASON).toBe(RUN_PRICE_ROSE_REASON);
  expect(withPriceRose({ error: { type: "t", message: "m" } }, true)).toEqual({ error: { type: "t", message: "m", reason: "price_rose" } });
  expect(withPriceRose({ error: { type: "t", message: "m" } }, false)).toEqual({ error: { type: "t", message: "m" } });
  expect(withPriceRose({ message: "m" }, true)).toEqual({ message: "m" });
});
