// Retired OpenAI models (2026-12-06; OpenAI shuts gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro down on 2026-12-11) and the GPT-6 price rows.
// The table lives once, in the shared client package (packages/gateway-client): the gateway and Code (the broker) both import it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentModelShutDown, retiredAgentModel, retiredModelWords, RETIRED_AGENT_MODELS } from "../../packages/gateway-client/src/retired-models.js";
import { OPENAI_KEY_AGENT_MODELS, OPENAI_KEY_RETIRING_MODELS } from "../../packages/model-gateway/src/offered-models.js";
import { PRICE_OVERRIDES, validOverrides } from "../../packages/model-gateway/src/price-overrides.js";
import { lookupPrice, priceBook } from "../../packages/model-gateway/src/price-sanity.js";

const DAY = Date.parse("2026-12-11T00:00:00Z");

describe("the retired-model table", () => {
  it("is one table: the gateway and the broker import the shared client package's copy, and no package keeps its own", () => {
    for (const file of ["packages/model-gateway/src/server.ts", "packages/model-gateway/src/offered-models.ts", "packages/broker/src/aws/company-engine-model-routes.ts", "packages/broker/src/core-host/company-engine-model.ts"]) {
      expect(readFileSync(file, "utf8"), file).toContain('from "@preplabsai/rovara-gateway-client/retired-models"');
    }
    for (const twin of ["packages/model-gateway/src/retired-models.ts", "packages/contracts/src/retired-models.ts"]) expect(() => readFileSync(twin), twin).toThrow();
    expect(retiredAgentModel("gpt-5")?.replacement).toBe("gpt-6.2-sol");
    expect(retiredModelWords("toString", DAY)).toBeUndefined();
  });
  it("is OpenAI's own list: six models, all 2026-12-11, each with the replacement the deprecations page names", () => {
    expect(Object.fromEntries(Object.entries(RETIRED_AGENT_MODELS).map(([name, row]) => [name, [row.shutdownOn, row.replacement]]))).toEqual({
      "gpt-5": ["2026-12-11", "gpt-6.2-sol"], "gpt-5-mini": ["2026-12-11", "gpt-6.1-terra"], "gpt-5-nano": ["2026-12-11", "gpt-6-luna"],
      "gpt-5-pro": ["2026-12-11", "gpt-6.2-sol"], "o3": ["2026-12-11", "gpt-6.2-sol"], "o3-pro": ["2026-12-11", "gpt-6.2-sol"],
    });
  });
  it("is shut down from its date at UTC midnight, not before; a model not on the list never is", () => {
    expect(agentModelShutDown("gpt-5", DAY - 1)).toBe(false);
    expect(agentModelShutDown("gpt-5", DAY)).toBe(true);
    for (const name of ["gpt-6.2-sol", "gpt-5-codex", "constructor", "__proto__", ""]) expect(agentModelShutDown(name, DAY * 2), name).toBe(false);
    expect(retiredModelWords("gpt-6.2-sol", DAY)).toBeUndefined();
  });
  it("the retiring models still offered are on the table, and every replacement is a model the gateway offers", () => {
    for (const name of OPENAI_KEY_RETIRING_MODELS) expect(retiredAgentModel(name), name).toBeDefined();
    for (const [name, row] of Object.entries(RETIRED_AGENT_MODELS)) if (OPENAI_KEY_RETIRING_MODELS.includes(name)) expect(OPENAI_KEY_AGENT_MODELS, name).toContain(row.replacement);
    expect(OPENAI_KEY_AGENT_MODELS.some((name) => retiredAgentModel(name) !== undefined)).toBe(false);
  });
});

describe("the GPT-6 price rows (OpenAI's pricing page, https://developers.openai.com/api/docs/pricing, 2026-12-06)", () => {
  const NOW = Date.parse("2026-12-06T12:00:00Z");
  const book = (now: number, extra: Parameters<typeof priceBook>[0] = undefined) => {
    const overrides = validOverrides(PRICE_OVERRIDES, now).map((e) => ({ ...e, origin: { source: "override" as const, fetchedAt: e.verifiedAt } }));
    return priceBook(extra, overrides);
  };
  it("gpt-6.2-sol $2 / $10, gpt-6.1-terra $1 / $5, gpt-6-luna $0.10 / $0.50 per million tokens, known (not estimated)", () => {
    const rows = book(NOW);
    for (const [model, input, output] of [["gpt-6.2-sol", 2_000_000, 10_000_000], ["gpt-6.1-terra", 1_000_000, 5_000_000], ["gpt-6-luna", 100_000, 500_000]] as const) {
      const price = lookupPrice(rows, "openai", model, "chat");
      expect(price, model).toMatchObject({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, estimated: false });
    }
  });
  it("each row expires within 90 days (a gap is renewed, never left to age), and after that the model is priced cautiously, not at the row", () => {
    const rows = validOverrides(PRICE_OVERRIDES, NOW);
    expect(rows.map((r) => r.model)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
    for (const row of rows) expect(row.expiresAt - row.verifiedAt).toBeLessThanOrEqual(90 * 86_400_000);
    expect(validOverrides(PRICE_OVERRIDES, Date.parse("2027-03-05T00:00:00Z"))).toEqual([]);
  });
});
