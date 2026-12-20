// PQ-1220: the broker's priced-quote reader judged a quote against the clock read BEFORE it asked, but the gateway stamps `asOf` while it answers, so every quote looked dated in the future and was refused as
// "expired" (4,956 `money_read.failed pricing_quote expired` lines in 7 days on beta; the gateway's own price data was fresh and it never said "stale"). The fault never showed in a test because every fixture
// carried an `asOf` well in the past of a frozen clock. Here the clock MOVES: the fake gateway stamps its quote at the clock's current time, as a real one does.
// A quote is judged at the time its answer arrives: stamped in the future of that time, or expiring at or before it, it is no quote (never a figure the broker guesses).
import { describe, expect, it } from "vitest";
import { gatewayRateQuoteReader } from "../../packages/broker/src/core-host/gateway-quote-http.js";
import { previewRateQuoteReader } from "../../packages/broker/src/core-host/start-estimates-rate-read.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { COMPANY_A } from "../support/session-machines-world.js";

const A = COMPANY_A;
const w = signingWorld();
const v = claimVector();
const START = Date.parse("2026-12-20T12:00:00.000Z");
const body = (asOf: number, expiresAt: number) => ({ state: "available", value: {
  version: 1, currency: "USD", unit: "micros_per_million_tokens", model: { provider: "amazon-bedrock", modelId: "anthropic.claude-sonnet-4-6" },
  source: { kind: "rovara_ai", id: "rovara-ai", name: "Rovara AI", provider: "amazon-bedrock", connectionRevision: "1" },
  ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: new Date(START - 3_600_000).toISOString() },
  asOf: new Date(asOf).toISOString(), expiresAt: new Date(expiresAt).toISOString(), region: "us-east-1",
  base: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite5m: 3_750_000, cacheWrite1h: 6_000_000 }, longContext: [], derived: [],
} });

/** A clock that moves, and a gateway that stamps the quote at the moment it handles the ask (`toGateway` ms after the ask left; the answer arrives `back` ms later). */
function world(shape: { toGateway: number; back: number; lifetime?: number; skew?: number }) {
  let t = START;
  const logs: Array<Record<string, unknown>> = [];
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    t += shape.toGateway;
    const stamped = t + (shape.skew ?? 0);
    const answer = Response.json(body(stamped, stamped + (shape.lifetime ?? 300_000)));
    t += shape.back;
    return answer;
  }) as unknown as typeof fetch;
  const common = { gatewayUrl: "https://gateway.example.test", fetch: fetchImpl, timeoutMs: 500, retryPauseMs: 1, log: (entry: Record<string, unknown>) => { logs.push(entry); }, now: () => t };
  return {
    logs, calls: () => calls, advance: (ms: number) => { t += ms; },
    pricing: gatewayRateQuoteReader({ ...common, signing: () => ({ signer: w.signer, issuer: v.iss }) }),
    preview: previewRateQuoteReader({ ...common, issuer: v.iss, signer: w.signer }),
  };
}

describe("a quote the gateway stamped while it answered (PQ-1220)", () => {
  it("is given by the priced-quote reader, whatever the time the ask took", async () => {
    for (const [toGateway, back] of [[1, 1], [5, 20], [40, 40], [800, 1]] as const) {
      const g = world({ toGateway, back });
      const quote = await g.pricing(A, "claude-sonnet-4-6");
      expect(quote, `ask took ${toGateway}+${back} ms`).toBeDefined();
      expect(quote?.base.input).toBe(3_000_000);
      expect(g.logs.filter((l) => l["event"] === "money_read.failed")).toEqual([]);
    }
  });
  it("is given by the preview reader as well (the two readers must agree on the clock)", async () => {
    const g = world({ toGateway: 5, back: 20 });
    const read = await g.preview(A, "claude-sonnet-4-6");
    expect("rates" in read).toBe(true);
  });
  it("is kept for the next read, which asks nothing, and ends with the quote's own expiry", async () => {
    const g = world({ toGateway: 5, back: 5, lifetime: 30_000 });
    expect(await g.pricing(A, "claude-sonnet-4-6")).toBeDefined();
    g.advance(10_000);
    expect(await g.pricing(A, "claude-sonnet-4-6")).toBeDefined();
    expect(g.calls()).toBe(1);
    g.advance(25_000);
    expect(await g.pricing(A, "claude-sonnet-4-6")).toBeDefined();
    expect(g.calls()).toBe(2);
  });
});

describe("a quote that is not valid when it arrives is still no quote (PQ-1220)", () => {
  it("refuses a quote stamped later than the arrival time (a gateway clock ahead of the broker's)", async () => {
    for (const skew of [100, 600_000]) {
      const g = world({ toGateway: 5, back: 5, skew });
      expect(await g.pricing(A, "claude-sonnet-4-6"), `${skew} ms ahead`).toBeUndefined();
      expect(g.logs.find((l) => l["event"] === "money_read.failed")).toMatchObject({ read: "pricing_quote", reason: "expired", kind: "unusable" });
      expect("rates" in await world({ toGateway: 5, back: 5, skew }).preview(A, "claude-sonnet-4-6")).toBe(false);
    }
  });
  it("refuses a quote that ended before the answer arrived (the old clock would have given it)", async () => {
    const g = world({ toGateway: 5, back: 50, lifetime: 20 });
    expect(await g.pricing(A, "claude-sonnet-4-6")).toBeUndefined();
    expect(g.logs.find((l) => l["event"] === "money_read.failed")).toMatchObject({ read: "pricing_quote", reason: "expired" });
    expect("rates" in await world({ toGateway: 5, back: 50, lifetime: 20 }).preview(A, "claude-sonnet-4-6")).toBe(false);
  });
  it("gives a quote that is still alive when it arrives, however short its life", async () => {
    const g = world({ toGateway: 5, back: 5, lifetime: 20 });
    expect(await g.pricing(A, "claude-sonnet-4-6")).toBeDefined();
  });
  it("treats the quote's own expiry instant as ended, and its own stamp instant as already valid", async () => {
    const atExpiry = world({ toGateway: 5, back: 5, lifetime: 5 });
    expect(await atExpiry.pricing(A, "claude-sonnet-4-6")).toBeUndefined();
    expect(atExpiry.logs.find((l) => l["event"] === "money_read.failed")).toMatchObject({ read: "pricing_quote", reason: "expired" });
    const atStamp = world({ toGateway: 0, back: 0 });
    expect(await atStamp.pricing(A, "claude-sonnet-4-6")).toBeDefined();
  });
});
