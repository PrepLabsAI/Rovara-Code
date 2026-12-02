// INFRA-BETA-1202 (B): the worker asks for model access again MODEL_ACCESS_MARGIN_MS before the key OR the run price expires. The gateway aborts a call still running when the run price expires,
// so a call started inside that last minute must carry a fresh price (it had no margin before: a call 3 s before the end was cut mid-flight).
import { describe, expect, it } from "vitest";
import { MODEL_ACCESS_MARGIN_MS, modelAccessSource } from "../../packages/worker/src/model-access.js";
import { runPriceFor } from "../support/hosted-run-price.js";

const T0 = 1_800_000_000_000;

function source(options: { priceMs: number; keyMs: number }) {
  let now = T0, calls = 0;
  const read = modelAccessSource({ controlPlaneUrl: "https://broker.example", capability: "fixture", now: () => now,
    fetch: async () => {
      calls += 1;
      return Response.json({ baseUrl: "https://gateway.example", apiKey: `key-${String(calls)}`, expiresAt: now + options.keyMs, runPrice: { ...runPriceFor("claude-sonnet-5-5", now), expiresAt: now + options.priceMs } });
    } });
  return { read, calls: () => calls, at: (offsetMs: number) => { now = T0 + offsetMs; } };
}

describe("model access is renewed before the run price expires", () => {
  it("uses the 60 s margin on the price: kept until 60 s before it expires, renewed from then on", async () => {
    const access = source({ priceMs: 300_000, keyMs: 3_600_000 });
    expect((await access.read()).apiKey).toBe("key-1");
    access.at(300_000 - MODEL_ACCESS_MARGIN_MS - 1);
    expect((await access.read()).apiKey).toBe("key-1");
    expect(access.calls()).toBe(1);
    // Three seconds before the price ends used to reuse the old price; the margin makes it a new one.
    access.at(300_000 - 3_000);
    expect((await access.read()).apiKey).toBe("key-2");
    expect(access.calls()).toBe(2);
  });

  it("renews exactly at the margin boundary", async () => {
    const access = source({ priceMs: 300_000, keyMs: 3_600_000 });
    await access.read();
    access.at(300_000 - MODEL_ACCESS_MARGIN_MS);
    await access.read();
    expect(access.calls()).toBe(2);
  });

  it("still renews before the key lapses when the key is the nearer expiry", async () => {
    const access = source({ priceMs: 3_600_000, keyMs: 120_000 });
    await access.read();
    access.at(120_000 - MODEL_ACCESS_MARGIN_MS - 1);
    await access.read();
    expect(access.calls()).toBe(1);
    access.at(120_000 - MODEL_ACCESS_MARGIN_MS);
    await access.read();
    expect(access.calls()).toBe(2);
  });

  it("shares one renewal between concurrent callers inside the margin", async () => {
    const access = source({ priceMs: 300_000, keyMs: 3_600_000 });
    await access.read();
    access.at(290_000);
    await Promise.all([access.read(), access.read(), access.read()]);
    expect(access.calls()).toBe(2);
  });
});
