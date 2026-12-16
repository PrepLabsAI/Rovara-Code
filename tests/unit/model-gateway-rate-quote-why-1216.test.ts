// RATE-QUOTE-WHY (W9 1215c, UAT-22 1215d): the key mint answered 503 "does not know this model's price" for an own-Bedrock company while the gateway was serving it, and nothing said why. The gateway's rate quote turned EVERY
// failure, including a store or connection read that threw, into the same 200 "missing_price". Now a read that throws answers 503 (Code's money-read client asks once more, then says it could not reach its pricing service),
// and every quote that is not given logs one fixed reason code.
import { beforeAll, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { claims, now } from "./model-gateway-fixture.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE, type RateQuoteOptions } from "../../packages/model-gateway/src/rate-quote.js";
import { runPriceRead } from "../../packages/broker/src/core-host/run-price-http.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
beforeAll(denyNetwork);
const model = claims.mdl[0]!;
const id = "us.anthropic.claude-sonnet-4-5-v1:0";
const prices = new SnapshotPriceSource({ load: async () => ({ version: 9, sources: { litellm: { fetchedAt: now - 100, count: 1, entries: [{ provider: "bedrock", model: id, kind: "chat", inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }] } } }), save: async () => false }, { now: () => now, overrides: [] });
beforeAll(async () => { await prices.reload(); });
const keys = { connected: async () => false, keyFor: async () => undefined };
const ROW = { iss: claims.iss, cid: claims.cid, owner: "owner", sourceId: "src_byo", versionId: "11111111-1111-4111-8111-111111111111" };

function quoteWith(over: Partial<RateQuoteOptions>) {
  const logs: Array<Record<string, unknown>> = [];
  const options = { prices, now: () => now, region: "us-west-2", switchedOn: new Set<string>(), offeredProviders: new Set(["bedrock"]), sources: { sourceFor: async () => "bedrock_byo" as const }, keys,
    verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }), log: (event: Record<string, unknown>) => { logs.push(event); }, ...over } as RateQuoteOptions;
  const ask = async () => await answerRateQuote(options, { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
  return { ask, logs };
}

it("an own-Bedrock connection that cannot be READ is a failed read (503), never the gateway's 'no price for this model', and says why", async () => {
  const w = quoteWith({ byo: { connection: async () => { throw new Error("the secret could not be read"); } } });
  expect(await w.ask()).toEqual({ status: 503, body: { error: { type: "unavailable" } } });
  expect(w.logs).toEqual([expect.objectContaining({ event: "rate_quote_unavailable", company: claims.cid, model, reason: "read_failed", source: "bedrock_byo", runPrice: true })]);
});

it("a company source order that cannot be read is a failed read too", async () => {
  const w = quoteWith({ sources: { sourceFor: async () => { throw new Error("the settings could not be read"); } } });
  expect((await w.ask()).status).toBe(503);
  expect(w.logs[0]).toMatchObject({ reason: "read_failed" });
});

it("a connection that does not serve the model is still 'no price' (200 missing_price), now with its reason", async () => {
  const w = quoteWith({ byo: { connection: async () => ({ row: ROW, connection: { region: "us-west-2", models: {} } as never }) } });
  expect(await w.ask()).toEqual({ status: 200, body: { state: "unavailable", reason: "missing_price" } });
  expect(w.logs).toEqual([expect.objectContaining({ reason: "no_source", source: "bedrock_byo" })]);
});

it("a quote that is given logs nothing", async () => {
  const w = quoteWith({ sources: { sourceFor: async () => "rovara" as const }, rovara: { sourceId: "arn:aws:iam::123456789012:role/gateway@us-west-2", models: new Map([[model, id]]), exempt: new Set([claims.cid]) } });
  const answer = await w.ask();
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ state: "available", runPrice: { catalogModel: id } });
  expect(w.logs).toEqual([]);
});

it("Code reads the gateway's 503 as 'could not reach the pricing service' after ONE more ask, never as 'no price'", async () => {
  let asks = 0;
  const v = claimVector();
  const read = runPriceRead({ gatewayUrl: "https://gateway.example", issuer: v.iss, signer: signingWorld().signer, now: () => v.iat * 1000, retryPauseMs: 1, log: () => undefined,
    fetch: (async () => { asks += 1; return new Response(JSON.stringify({ error: { type: "unavailable" } }), { status: 503 }); }) });
  const answer = await read(claims.cid, model);
  expect(answer).toMatchObject({ priceMiss: "read_failed", status: 503 });
  expect(asks).toBe(2);
});
