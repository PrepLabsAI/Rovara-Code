// Retirement is data (2026-12-06): a model's last day comes from its provider's list or from one operator entry made from the vendor's page, never a typed table; this file holds the words and the day arithmetic the
// gateway and Code (the broker) share (packages/gateway-client/src/retired-models.ts), and the GPT-6 price rows.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { daysUntilRetirement, modelShutDown, retiredModelWords, retiredRowOf, retirementDayMs, retirementDayWords } from "../../packages/gateway-client/src/retired-models.js";
import { OPENAI_KEY_AGENT_MODELS } from "../../packages/model-gateway/src/offered-models.js";
import { PRICE_OVERRIDES, validOverrides } from "../../packages/model-gateway/src/price-overrides.js";
import { lookupPrice, priceBook } from "../../packages/model-gateway/src/price-sanity.js";

const DAY = Date.parse("2026-12-11T00:00:00Z");

describe("retirement as data", () => {
  it("no package keeps a typed table of retired models; the gateway and the broker use the shared client package's words", () => {
    const shared = readFileSync("packages/gateway-client/src/retired-models.ts", "utf8");
    expect(shared).not.toMatch(/RETIRED_AGENT_MODELS|shutdownOn/u);
    for (const file of ["packages/model-gateway/src/server.ts", "packages/broker/src/core-host/company-engine-model.ts"]) expect(readFileSync(file, "utf8"), file).toContain('from "@preplabsai/rovara-gateway-client/retired-models"');
    for (const twin of ["packages/model-gateway/src/retired-models.ts", "packages/contracts/src/retired-models.ts"]) expect(() => readFileSync(twin), twin).toThrow();
    for (const file of ["packages/model-gateway/src/offered-models.ts"]) expect(readFileSync(file, "utf8"), file).not.toMatch(/OPENAI_KEY_RETIRING_MODELS|AGENT_MODELS_DISABLED_DEFAULT/u);
    expect(OPENAI_KEY_AGENT_MODELS).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"]);
  });
  it("a day is a real UTC day: it parses, words and counts down; anything else is nothing", () => {
    expect(retirementDayMs("2026-12-11")).toBe(DAY);
    for (const bad of ["2026-02-30", "2026-13-01", "26-12-11", "2026-12-11T00:00:00Z", "", "toString"]) expect(retirementDayMs(bad), bad).toBeUndefined();
    expect(retirementDayWords("2026-12-11")).toBe("11 December 2026");
    expect(daysUntilRetirement("2026-12-11", DAY - 1)).toBe(1);
    expect(daysUntilRetirement("2026-12-11", DAY - 30 * 86_400_000)).toBe(30);
    expect(daysUntilRetirement("2026-12-11", DAY + 5)).toBe(0);
    expect(daysUntilRetirement("nope", DAY)).toBeUndefined();
  });
  it("a model is shut down from its day at UTC midnight, not before", () => {
    expect(modelShutDown({ on: "2026-12-11" }, DAY - 1)).toBe(false);
    expect(modelShutDown({ on: "2026-12-11" }, DAY)).toBe(true);
    expect(modelShutDown({ on: "garbage" }, DAY * 2)).toBe(false);
  });
  it("the words name the day and the replacement the row carries (before the day: will be; after: was); with none named they say so plainly", () => {
    expect(retiredModelWords({ model: "gpt-5", on: "2026-12-11", replacement: "gpt-6.2-sol" }, DAY - 86_400_000)).toBe("gpt-5 will be shut down by its maker on 11 December 2026. Switch to gpt-6.2-sol in Company settings, AI and spending.");
    expect(retiredModelWords({ model: "gpt-5-mini", on: "2026-12-11", replacement: "gpt-6.1-terra" }, DAY)).toBe("gpt-5-mini was shut down by its maker on 11 December 2026. Switch to gpt-6.1-terra in Company settings, AI and spending.");
    expect(retiredModelWords({ model: "m", on: "2026-12-11" }, DAY)).toContain("Switch to another model");
  });
  it("a row is found by exact name only, never by a prototype key", () => {
    const rows = [{ model: "gpt-5", on: "2026-12-11" }];
    expect(retiredRowOf(rows, "gpt-5")).toEqual(rows[0]);
    for (const name of ["toString", "__proto__", "constructor", ""]) expect(retiredRowOf(rows, name), name).toBeUndefined();
    expect(retiredRowOf(undefined, "gpt-5")).toBeUndefined();
  });
});

describe("the GPT-6 price rows (OpenAI's pricing page, https://developers.openai.com/api/docs/pricing, 2026-12-06)", () => {
  const NOW = Date.parse("2026-12-07T12:00:00Z");
  const book = (now: number, extra: Parameters<typeof priceBook>[0] = undefined) => {
    const overrides = validOverrides(PRICE_OVERRIDES, now).map((e) => ({ ...e, origin: { source: "override" as const, fetchedAt: e.verifiedAt } }));
    return priceBook(extra, overrides);
  };
  it("gpt-6.2-sol $2 / $10, gpt-6.2-astra $8 / $40, gpt-6.1-terra $1 / $5, gpt-6-luna $0.10 / $0.50 per million tokens, known (not estimated)", () => {
    const rows = book(NOW);
    for (const [model, input, output] of [["gpt-6.2-sol", 2_000_000, 10_000_000], ["gpt-6.1-terra", 1_000_000, 5_000_000], ["gpt-6-luna", 100_000, 500_000], ["gpt-6.2-astra", 8_000_000, 40_000_000]] as const) {
      const price = lookupPrice(rows, "openai", model, "chat");
      expect(price, model).toMatchObject({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, estimated: false });
    }
  });
  it("each row expires within 90 days (a gap is renewed, never left to age), and after that the model is priced cautiously, not at the row", () => {
    const rows = validOverrides(PRICE_OVERRIDES, NOW);
    expect(rows.filter((r) => r.provider === "openai").map((r) => r.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"]);
    // The three Bedrock `us.` rows are price floors (price-index.ts), each with the same 90-day limit.
    expect(rows.filter((r) => r.provider === "bedrock").map((r) => r.model)).toEqual(["us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "us.openai.gpt-6-luna"]);
    for (const row of rows) expect(row.expiresAt - row.verifiedAt).toBeLessThanOrEqual(90 * 86_400_000);
    expect(validOverrides(PRICE_OVERRIDES, Date.parse("2027-03-05T00:00:00Z"))).toEqual([]);
  });
});
