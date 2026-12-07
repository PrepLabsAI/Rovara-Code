/** The gateway's rate quote for a model, as the spending check before each call reads it (the quote envelope, not the signed run price): a small, fixed price, so the next-call bound is known in a test world that has a gateway. */
export function rateQuoteBody(model: string, now = Date.now()): { state: "available"; value: unknown } {
  const quoted = now - 60_000;
  const rates = { input: 300_000, output: 1_500_000, cacheRead: 30_000, cacheWrite5m: 375_000, cacheWrite1h: 600_000 };
  return { state: "available", value: {
    version: 1, currency: "USD", unit: "micros_per_million_tokens", ref: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: new Date(quoted).toISOString() },
    source: { kind: "rovara_ai", id: "src", name: "src", provider: "bedrock", connectionRevision: "r1" }, model: { provider: "bedrock", modelId: model }, region: "us-west-2",
    asOf: new Date(quoted).toISOString(), expiresAt: new Date(quoted + 360_000).toISOString(), base: rates, longContext: [], derived: [],
  } };
}
