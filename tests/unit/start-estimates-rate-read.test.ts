import { expect, it, vi } from "vitest";
import { previewRateQuoteReader } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import { localSigner } from "../support/developer-fakes.js";
const companyId = "org_corehost00000000000a", issuer = "https://api.example/v1/auth", now = Date.parse("2026-11-18T12:00:00.000Z");
const quote = () => ({ state: "available", value: { version: 1, currency: "USD", unit: "micros_per_million_tokens", model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, source: { kind: "company_key", id: "key-1", name: "Company AI", provider: "anthropic", connectionRevision: "1" }, ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-11-18T11:00:00.000Z" }, asOf: "2026-11-18T12:00:00.000Z", expiresAt: "2026-11-18T12:05:00.000Z", region: "global", base: { input: 1, output: 2, cacheRead: 1, cacheWrite5m: 2, cacheWrite1h: 3 }, longContext: [], derived: [] } });
it("reads only the approved company/model rate route using a 60-second service token with E's audience", async () => {
 const fetcher = vi.fn(async () => new Response(JSON.stringify(quote())));
 const reader = previewRateQuoteReader({ gatewayUrl: "https://gateway.example", issuer, signer: taskKeySigner(localSigner()), now: () => now, fetch: fetcher });
 const result = await reader(companyId, "claude-sonnet-4-6");
 expect(result).toMatchObject({ source: { connectionRevision: "1" } });
 const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
 expect(url).toBe("https://gateway.example/v1/service/companies/org_corehost00000000000a/rate-quote?model=claude-sonnet-4-6");
 expect(init.method).toBe("GET");expect(init.body).toBeUndefined();expect(init.redirect).toBe("error");
 const token = (init.headers as Record<string,string>).authorization!.slice(7), parts = token.split(".");
 const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString()) as Record<string,unknown>;
 const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString()) as Record<string,unknown>;
 expect(header.typ).toBe("rovara-service+jwt");
 expect(claims).toMatchObject({ iss: issuer, cid: companyId, aud: "rovara-model-gateway-rate-quote", iat: now / 1000, exp: now / 1000 + 60 });
});
it("rejects invalid company/model before signing and fails unavailable on stale, malformed and oversized rate reads", async () => {
 const signer = taskKeySigner(localSigner()), sign = vi.spyOn(signer, "sign");
 const fetcher = vi.fn(async () => new Response(JSON.stringify(quote())));
 const reader = previewRateQuoteReader({ gatewayUrl: "https://gateway.example", issuer, signer, now: () => now, fetch: fetcher, timeoutMs: 20 });
 expect(await reader("other", "claude-sonnet-4-6")).toEqual({ state: "read_failed" });expect(await reader(companyId, "bad?model")).toEqual({ state: "read_failed" });expect(sign).not.toHaveBeenCalled();
 for (const body of [{ ...quote(), value: { ...quote().value, currency: "EUR" } }, { ...quote(), value: { ...quote().value, expiresAt: "2026-11-18T11:59:00.000Z" } }, { ...quote(), value: { ...quote().value, base: { ...quote().value.base, input: -1 } } }, "x".repeat(70_000)]) {
  fetcher.mockImplementationOnce(async () => new Response(JSON.stringify(body)));
  expect(await reader(companyId, "claude-sonnet-4-6")).toEqual({ state: "read_failed" });
 }
});
it("tells a model the gateway has no price for (200 unavailable, missing_price) from a read that failed (429, 5xx, 401, a timeout, a body that does not read)", async () => {
 const signer = taskKeySigner(localSigner());
 const answer = (response: () => Promise<Response>, timeoutMs?: number) => previewRateQuoteReader({ gatewayUrl: "https://gateway.example", issuer, signer, now: () => now, fetch: vi.fn(response), ...(timeoutMs === undefined ? {} : { timeoutMs }) })(companyId, "claude-sonnet-4-6");
 expect(await answer(async () => new Response(JSON.stringify({ state: "unavailable", reason: "missing_price" })))).toEqual({ state: "not_priced" });
 // MONEY-READ: a read that got NO answer (429, 5xx, a dropped connection, a timeout) is a failed read marked `transient` (the run-start gate may ask again); an answer that cannot be used is a failed read, not transient.
 for (const failure of [() => new Response(JSON.stringify({ error: { type: "busy" } }), { status: 429 }), () => new Response("down", { status: 503 })]) {
  expect(await answer(async () => failure())).toEqual({ state: "read_failed", transient: true });
 }
 for (const failure of [() => new Response("{}", { status: 401 }), () => new Response(JSON.stringify({ state: "unavailable", reason: "other" })), () => new Response("not json")]) {
  expect(await answer(async () => failure())).toEqual({ state: "read_failed" });
 }
 expect(await answer(async () => { throw new Error("network"); })).toEqual({ state: "read_failed", transient: true });
 expect(await answer(() => new Promise<Response>(() => undefined), 20)).toEqual({ state: "read_failed", transient: true });
});
