import { describe, expect, it } from "vitest";
import { applyPrices, mergeDiscovery, modelOffered, modelState, validCatalogModel, type CatalogModel } from "../../packages/model-gateway/src/gateway-model-catalog.js";

const T = 1_800_000_000_000;
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T - 1000, pricedAt: T - 1000 };
const probe = (version: string, passed = true) => ({ version, at: T, passed, by: "auto" as const, inputTokens: 90, outputTokens: 20, costMicros: 1, reasoning: "none" as const });
const found = (name: string): CatalogModel => ({ name, id: name, version: name, origin: "discovered", discoveredAt: T, seenAt: T });

describe("a model moves discovered, priced, tool_verified, offered", () => {
  it("is offered only when priced AND tool-verified for its current version AND not hidden", () => {
    const m = found("us.amazon.ergo-1.0");
    expect(modelState(m, undefined)).toBe("discovered");
    expect(modelState({ ...m, price }, undefined)).toBe("priced");
    // A probe is not enough without a price, and a price is not enough without a probe.
    expect(modelState({ ...m, probe: probe(m.version) }, undefined)).toBe("discovered");
    expect(modelState({ ...m, price, probe: probe(m.version) }, undefined)).toBe("offered");
    expect(modelOffered({ ...m, price, probe: probe(m.version) }, true)).toBe(false);
    expect(modelState({ ...m, price, probe: probe(m.version) }, true)).toBe("hidden");
    expect(modelState({ ...m, price, probe: probe(m.version) }, false)).toBe("offered");
  });
  it("a failed probe is failed, never offered; a probe of an older version stands for nothing", () => {
    const m = { ...found("a.b"), price };
    expect(modelState({ ...m, probe: probe(m.version, false) }, undefined)).toBe("failed");
    expect(modelState({ ...m, version: "a.b@2", probe: probe("a.b@1") }, undefined)).toBe("priced");
  });
  it("a discovered model that left the provider's list is no longer offered; a seed that left stays offered, but only with an exact price AND a passed probe", () => {
    const m = { ...found("a.b"), price, probe: probe("a.b"), goneAt: T };
    expect(modelState(m, undefined)).toBe("tool_verified");
    expect(modelState({ ...m, origin: "seed" }, undefined)).toBe("offered");
    expect(modelState({ ...m, origin: "seed", price: undefined }, undefined)).toBe("discovered");
    expect(modelState({ ...m, origin: "seed" }, true)).toBe("hidden");
  });
  it("a seed has no waiver: unprobed it is only priced, with a failed probe it is failed, with an older version's probe it is priced again (Haiku 5.5 was offered and could not run)", () => {
    const seed = { ...found("claude-haiku-5-5"), origin: "seed" as const, price };
    expect(modelState(seed, undefined)).toBe("priced");
    expect(modelOffered(seed, undefined)).toBe(false);
    expect(modelState({ ...seed, probe: probe(seed.version, false) }, undefined)).toBe("failed");
    expect(modelState({ ...seed, version: "v2", probe: probe("v1") }, undefined)).toBe("priced");
    expect(modelState({ ...seed, probe: probe(seed.version) }, undefined)).toBe("offered");
  });
  it("a retiring (legacy) model is offered like any other once priced and probed; only a list that stops calling it legacy clears the word", () => {
    const first = mergeDiscovery(undefined, "rovara", [{ name: "mistral.old-v1:0", id: "mistral.old-v1:0", version: "v", retiring: true }], new Map(), T);
    expect(first.models[0]).toMatchObject({ retiring: true });
    const verified = { ...first.models[0]!, price, probe: probe("v") };
    expect(modelOffered(verified, undefined)).toBe(true);
    const again = mergeDiscovery({ ...first, models: [verified] }, "rovara", [{ name: "mistral.old-v1:0", id: "mistral.old-v1:0", version: "v", retiring: true }], new Map(), T + 1);
    expect(again.models[0]).toMatchObject({ retiring: true, price });
    const cleared = mergeDiscovery(again, "rovara", [{ name: "mistral.old-v1:0", id: "mistral.old-v1:0", version: "v" }], new Map(), T + 2);
    expect(cleared.models[0]!.retiring).toBeUndefined();
  });
  it("the stored record keeps `retiring` only as true", () => {
    expect(validCatalogModel({ ...found("a.b"), retiring: true })).toBe(true);
    expect(validCatalogModel(found("a.b"))).toBe(true);
    for (const bad of [false, "yes", 1]) expect(validCatalogModel({ ...found("a.b"), retiring: bad })).toBe(false);
  });
});

// The rule in one table: a model is offered only when ALL of (an exact price, a passed probe for its CURRENT version, no operator hide) hold, seed or not. The one difference: a seed that left the
// provider's list stays offered. Every other combination is not offered.
describe("offered only when ALL hold: exact price, passed probe for this version, no hide (table)", () => {
  type Row = { origin: "seed" | "discovered"; price: boolean; probe: "none" | "passed" | "failed" | "older"; hidden: boolean | undefined; gone: boolean };
  const rows: Row[] = [];
  for (const origin of ["discovered", "seed"] as const) for (const priced of [true, false]) for (const probeState of ["none", "passed", "failed", "older"] as const) for (const hidden of [undefined, false, true]) for (const gone of [false, true]) rows.push({ origin, price: priced, probe: probeState, hidden, gone });
  const expected = (r: Row): boolean => {
    if (r.hidden === true || !r.price) return false;
    return r.probe === "passed" && (r.origin === "seed" || !r.gone);
  };
  const model = (r: Row): CatalogModel => ({
    ...found("x.y"), origin: r.origin, version: "x.y@2",
    ...(r.price ? { price } : {}),
    ...(r.probe === "none" ? {} : { probe: probe(r.probe === "older" ? "x.y@1" : "x.y@2", r.probe !== "failed") }),
    ...(r.gone ? { goneAt: T } : {}),
  });
  it.each(rows.map((r) => [`${r.origin} price=${String(r.price)} probe=${r.probe} hidden=${String(r.hidden)} gone=${String(r.gone)}`, r] as const))("%s", (_name, r) => {
    expect(modelOffered(model(r), r.hidden)).toBe(expected(r));
  });
  it("covers every combination (no row silently skipped)", () => { expect(rows).toHaveLength(2 * 2 * 4 * 3 * 2); expect(rows.filter(expected).length).toBeGreaterThan(0); expect(rows.filter((r) => !expected(r)).length).toBeGreaterThan(0); });
  it("a price that is an estimate or under review never reaches the record, so the model is not offered", async () => {
    const prices = { priceFor: () => ({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, estimated: true, origin: { source: "litellm", fetchedAt: T } }) };
    const [m] = await applyPrices([{ ...found("x.y"), probe: probe("x.y") }], "rovara", prices, T);
    expect(m!.price).toBeUndefined();
    expect(modelOffered(m!, undefined)).toBe(false);
  });
});

describe("mergeDiscovery", () => {
  it("adds new models at discovered, keeps price and probe of known ones, marks vanished ones gone and never deletes", () => {
    const first = mergeDiscovery(undefined, "rovara", [{ name: "x.one", id: "x.one", version: "x.one" }], new Map(), T);
    expect(first.models.map((m) => [m.name, modelState(m, undefined)])).toEqual([["x.one", "discovered"]]);
    const kept = { ...first, models: first.models.map((m) => ({ ...m, price, probe: probe("x.one") })) };
    const second = mergeDiscovery(kept, "rovara", [{ name: "x.two", id: "x.two", version: "x.two" }], new Map(), T + 1);
    expect(second.version).toBe(2);
    expect(second.models.find((m) => m.name === "x.one")).toMatchObject({ goneAt: T + 1, price, probe: probe("x.one") });
    expect(second.models.find((m) => m.name === "x.two")).toMatchObject({ origin: "discovered" });
    const back = mergeDiscovery(second, "rovara", [{ name: "x.one", id: "x.one", version: "x.one" }], new Map(), T + 2);
    expect(back.models.find((m) => m.name === "x.one")?.goneAt).toBeUndefined();
  });
  it("records every seed (listed or not) as a seed, so nothing already offered changes", () => {
    const seeds = new Map([["claude-haiku-4-5", "us.anthropic.claude-haiku-4-5-20251001-v1:0"], ["old.model", "old.model"]]);
    const merged = mergeDiscovery(undefined, "rovara", [{ name: "claude-haiku-4-5", id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", version: "v" }], seeds, T);
    expect(merged.models.map((m) => [m.name, m.origin])).toEqual([["claude-haiku-4-5", "seed"], ["old.model", "seed"]]);
    // Recorded as seeds; offered once priced AND probed (a seed is probed like any model).
    expect(merged.models.every((m) => !modelOffered(m, undefined))).toBe(true);
    expect(merged.models.every((m) => !modelOffered({ ...m, price }, undefined))).toBe(true);
    expect(merged.models.every((m) => modelOffered({ ...m, price, probe: probe(m.version) }, undefined))).toBe(true);
  });
  it("a new version of a model is a new probe: the old probe no longer verifies it", () => {
    const first = mergeDiscovery(undefined, "openai", [{ name: "gpt-9", id: "gpt-9", version: "gpt-9@1" }], new Map(), T);
    const verified = { ...first, models: first.models.map((m) => ({ ...m, price, probe: probe("gpt-9@1") })) };
    const next = mergeDiscovery(verified, "openai", [{ name: "gpt-9", id: "gpt-9", version: "gpt-9@2" }], new Map(), T + 1);
    expect(modelState(next.models[0]!, undefined)).toBe("priced");
  });
});

describe("Gate A: priced only from an exact row, never a guess", () => {
  const m = found("us.amazon.ergo-1.0");
  const row = (over: Record<string, unknown>) => ({ inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: { source: "litellm", fetchedAt: T }, ...over });
  const priced = async (answer: unknown, current: CatalogModel = m) => (await applyPrices([current], "rovara", { priceFor: () => answer }, T))[0]!;
  it("takes an exact snapshot row, looked up by the Bedrock id for Rovara AI", async () => {
    const asked: string[][] = [];
    const out = (await applyPrices([m], "rovara", { priceFor: (p, id) => { asked.push([p, id]); return row({}); } }, T))[0]!;
    expect(asked).toEqual([["bedrock", "us.amazon.ergo-1.0"]]);
    expect(out.price).toMatchObject({ inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm", pricedAt: T });
  });
  it("looks OpenAI and Anthropic up by their own provider word and name", async () => {
    const asked: string[][] = [];
    await applyPrices([found("gpt-9")], "openai", { priceFor: (p, id) => { asked.push([p, id]); return undefined; } }, T);
    await applyPrices([found("claude-x-1")], "anthropic", { priceFor: (p, id) => { asked.push([p, id]); return undefined; } }, T);
    expect(asked).toEqual([["openai", "gpt-9"], ["anthropic", "claude-x-1"]]);
  });
  it.each([
    ["no row", undefined], ["an estimate", row({ estimated: true })], ["an operator-review row", row({ operatorReview: true })], ["a zero rate", row({ inputMicrosPerMTok: 0 })],
    ["a row with no origin", row({ origin: undefined })], ["an unknown source", row({ origin: { source: "guess", fetchedAt: T } })],
  ])("leaves the model unpriced for %s", async (_name, answer) => { expect((await priced(answer)).price).toBeUndefined(); });
  it("withdraws a price that vanished (the model drops out of offered at the next run)", async () => {
    const was = { ...m, price, probe: probe(m.version) };
    expect(modelOffered(was, undefined)).toBe(true);
    expect(modelOffered(await priced(undefined, was), undefined)).toBe(false);
  });
  it("keeps pricedAt while the price is unchanged and moves it when the price moves", async () => {
    const was = { ...m, price: { ...price, pricedAt: T - 5 } };
    expect((await priced(row({ origin: { source: "litellm", fetchedAt: T } }), was)).price?.pricedAt).toBe(T - 5);
    expect((await priced(row({ outputMicrosPerMTok: 9_000_000 }), was)).price?.pricedAt).toBe(T);
  });
});
