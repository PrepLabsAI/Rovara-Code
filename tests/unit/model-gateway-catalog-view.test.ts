import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE, RATE_QUOTE_PURPOSE_HEADER, type RateQuoteOptions } from "../../packages/model-gateway/src/rate-quote.js";
import { RECORDING_MODEL } from "../../packages/model-gateway/src/recording-answers.js";
import { claims } from "./model-gateway-fixture.js";
import { offeredDisplayName, offeredFacts, offeredModelsFor, ANTHROPIC_KEY_AGENT_MODELS, OPENAI_KEY_AGENT_MODELS, OFFERED_MODELS_MAX } from "../../packages/model-gateway/src/offered-models.js";
import type { CatalogModel, CatalogSnapshot, CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import type { CatalogOverlay } from "../../packages/model-gateway/src/model-catalog-store.js";

const T = 1_800_000_000_000;
// The clock is after OpenAI's 2026-12-11 shutdown of gpt-5, so the seeds are the two current models (there is no typed list of retiring models: a retiring model is data on the catalog).
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(T); });
afterAll(() => { vi.useRealTimers(); });
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
const verified = (name: string, id = name, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id, version: id, origin: "discovered", discoveredAt: T, seenAt: T, price, probe: { version: id, at: T, passed: true, by: "auto", inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" }, ...over });
const snap = (source: CatalogSource, models: CatalogModel[], version = 1): CatalogSnapshot => ({ version, source, savedAt: T, models });
const live = (snaps: Partial<Record<CatalogSource, CatalogSnapshot>>, overlay: CatalogOverlay = { version: 0, entries: {} }) => {
  const state = { snaps, overlay, fail: false };
  const view = new CatalogLive({
    catalog: Object.fromEntries((["rovara", "openai", "anthropic"] as const).map((s) => [s, { load: async () => { if (state.fail) throw new Error("down"); return state.snaps[s]; } }])) as never,
    overlay: { overlay: async () => { if (state.fail) throw new Error("down"); return state.overlay; } },
  });
  return { view, state };
};
const SEED = new Map([["claude-opus-5-5", "us.anthropic.claude-opus-5-5"], ["us.amazon.ergo-1.0", "us.amazon.ergo-1.0"]]);
const hide = (source: string, name: string, hidden: boolean, version = 1): CatalogOverlay => ({ version, entries: { [`${source}/${name}`]: { hidden, reason: "r", actor: "arn:aws:sts::111111111111:assumed-role/Op/me", at: T } } });

describe("recording quotes with a workspace provider restriction", () => {
  const model = RECORDING_MODEL;
  async function quote(catalog: CatalogLive, srcs: ("openai_key" | "anthropic_key")[], answers = true, connected = true) {
    const prices = new SnapshotPriceSource({ load: async () => ({ version: 9, sources: { litellm: { fetchedAt: T - 100, count: 1,
      entries: [{ provider: "openai", model, kind: "chat", inputMicrosPerMTok: 8_000_000, outputMicrosPerMTok: 40_000_000 }] } } }), save: async () => false }, { now: () => T, overrides: [] });
    await prices.reload();
    const options: RateQuoteOptions = {
      prices, catalog, now: () => T, region: "us-west-2", switchedOn: new Set(["openai", "anthropic"]), offeredProviders: new Set(["openai", "anthropic"]),
      verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE, srcs }),
      sources: { sourceFor: async () => "openai_key" },
      keys: { connected: async () => connected, identityFor: async () => ({ sourceId: "company", versionId: "r1" }) },
    };
    return (await answerRateQuote(options, { method: "GET", url: "/v1/service/companies/" + claims.cid + "/rate-quote?model=" + model + "&runPrice=1",
      headers: { authorization: "Bearer fixture", ...(answers ? { [RATE_QUOTE_PURPOSE_HEADER]: "answers" } : {}) } })).body;
  }

  it("quotes the fixed recording model before discovery without advertising an agent or changing the pin", async () => {
    const { view } = live({});
    const expected = { state: "available", runPrice: { provider: "openai", catalogModel: model, sourceId: "company" } };
    expect(await quote(view, ["openai_key"])).toMatchObject(expected);
    expect(await quote(view, ["anthropic_key", "openai_key"])).toMatchObject(expected);
    expect(await quote(view, ["anthropic_key"])).toMatchObject({ state: "unavailable" });
    expect(await quote(view, ["openai_key"], false)).toMatchObject({ state: "unavailable" });
    expect(await quote(view, ["openai_key"], true, false)).toMatchObject({ state: "unavailable" });
  });

  it("does not override an operator hide or a discovered model awaiting verification", async () => {
    for (const { view } of [live({}, hide("openai", model, true)), live({ openai: snap("openai", [verified(model, model, { probe: undefined })]) })]) {
      await view.reload();
      expect(await quote(view, ["openai_key"])).toMatchObject({ state: "unavailable" });
    }
    const { view } = live({ openai: snap("openai", [verified(model)]) });
    await view.reload();
    expect(await quote(view, ["openai_key"])).toMatchObject({ state: "available" });
  });
});

describe("a gateway that never read a catalog serves exactly what it always served", () => {
  it("seeds in, nothing else; Ergo stays offered; a company's saved choice keeps working", () => {
    const { view } = live({});
    const models = view.rovaraModels(SEED);
    expect([...models.keys()]).toEqual([...SEED.keys()]);
    expect(offeredModelsFor("rovara", { models }, view.disabled(new Set()), { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0"] });
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: [...OPENAI_KEY_AGENT_MODELS] });
    expect(offeredModelsFor("anthropic_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: [...ANTHROPIC_KEY_AGENT_MODELS] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(true);
  });
  it("without a view at all the answer equals the pre-catalog answer", () => {
    expect(offeredModelsFor("anthropic_key", undefined, new Set())).toEqual({ ok: true, models: [...ANTHROPIC_KEY_AGENT_MODELS] });
  });
});

describe("offered catalog models join the lists; the others do not", () => {
  it("adds a verified, priced, listed model and leaves out a discovered-only, failed or gone one", async () => {
    const { view } = live({ rovara: snap("rovara", [verified("qwen.new-v1:0"), verified("zai.nope", "zai.nope", { probe: undefined }), verified("minimax.bad", "minimax.bad", { goneAt: T }), verified("mistral.cheap", "mistral.cheap", { price: undefined })]) });
    const models = view.rovaraModels(SEED);
    await view.reload();
    expect([...models.keys()]).toEqual([...SEED.keys(), "qwen.new-v1:0"]);
    expect(models.get("qwen.new-v1:0")).toBe("qwen.new-v1:0");
  });
  it("the same Bedrock id under another name is not offered twice", async () => {
    const { view } = live({ rovara: snap("rovara", [verified("duplicate", "us.amazon.ergo-1.0")]) });
    const models = view.rovaraModels(SEED); await view.reload();
    expect(models.size).toBe(2);
  });
  it("own-key lists gain the offered models and serve them; unlisted ones are refused", async () => {
    const { view } = live({ openai: snap("openai", [verified("gpt-9")]), anthropic: snap("anthropic", [verified("claude-new-9"), verified("claude-x", "claude-x", { probe: undefined })]) });
    await view.reload();
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna", "gpt-9"] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-9")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, "claude-new-9")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, "claude-x")).toBe(false);
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-unknown")).toBe(false);
  });
});

describe("the operator's hide and unhide", () => {
  it("hide removes a seed (Ergo too) and a catalog model from the lists and from admission; unhide brings them back", async () => {
    const { view, state } = live({ rovara: snap("rovara", [verified("qwen.new-v1:0")]), openai: snap("openai", [verified("gpt-9")]) });
    const disabled = view.disabled(new Set()); const models = view.rovaraModels(SEED);
    await view.reload();
    const list = () => offeredModelsFor("rovara", { models }, disabled, { catalog: view });
    expect(list()).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0", "qwen.new-v1:0"] });
    state.overlay = { version: 2, entries: { ...hide("rovara", "us.amazon.ergo-1.0", true).entries, ...hide("rovara", "qwen.new-v1:0", true).entries, ...hide("openai", "gpt-6.2-sol", true).entries, ...hide("openai", "gpt-9", true).entries } };
    await view.reload();
    expect(list()).toEqual({ ok: true, models: ["claude-opus-5-5"] });
    expect(view.rovaraHidden("us.amazon.ergo-1.0")).toBe(true);
    expect(disabled.has("us.amazon.ergo-1.0")).toBe(true);
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(false);
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-9")).toBe(false);
    state.overlay = { version: 3, entries: {} };
    await view.reload();
    expect(list()).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0", "qwen.new-v1:0"] });
  });
  it("an unhide overrides the deploy's own disabled list; a hide of a deploy-disabled model leaves it disabled", async () => {
    const { view, state } = live({});
    const disabled = view.disabled(new Set(["claude-opus-5-5"]));
    expect(disabled.has("claude-opus-5-5")).toBe(true);
    state.overlay = hide("rovara", "claude-opus-5-5", false, 1);
    await view.reload();
    expect(disabled.has("claude-opus-5-5")).toBe(false);
  });
  it("hides an OpenRouter model from both lookups without touching the rest", async () => {
    const { view, state } = live({});
    const entry = (id: string) => ({ id });
    const rows = { entry: (id: string) => entry(id), entries: () => [entry("a/one"), entry("b/two")], other: () => "kept" } as never as { entry(id: string): unknown; entries(): Array<{ id: string }>; other(): string };
    const wrapped = view.openRouterRows(rows as never) as typeof rows;
    state.overlay = hide("openrouter", "a/one", true);
    await view.reload();
    expect(wrapped.entry("a/one")).toBeUndefined();
    expect(wrapped.entry("b/two")).toEqual({ id: "b/two" });
    expect(wrapped.entries().map((e) => e.id)).toEqual(["b/two"]);
    expect(wrapped.other()).toBe("kept");
  });
});

describe("a Rovara AI seed with no exact price is still offered and charged conservatively (price-doubt.ts); the own-key sources hold it back", () => {
  const probed = (id: string, passed = true) => ({ version: id, at: T, passed, by: "auto" as const, inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" as const });
  const seedRecord = (name: string, id: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id, version: id, origin: "seed", discoveredAt: T, seenAt: T, price, probe: probed(id), ...over });
  it("Rovara AI: the offered list keeps the unpriced seed, it is not disabled and not refused as unpriced (the call is charged at the conservative price); a discovered model with no price is still not offered", async () => {
    const { view } = live({ rovara: snap("rovara", [seedRecord("claude-opus-5-5", "us.anthropic.claude-opus-5-5"), seedRecord("us.amazon.ergo-1.0", "us.amazon.ergo-1.0", { price: undefined }), verified("qwen.new", "qwen.new", { price: undefined })]) });
    const disabled = view.disabled(new Set()); const models = view.rovaraModels(SEED);
    await view.reload();
    expect(offeredModelsFor("rovara", { models }, disabled, { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0"] });
    expect(disabled.has("us.amazon.ergo-1.0")).toBe(false);
    expect(view.rovaraUnpriced("us.amazon.ergo-1.0")).toBe(false);
    expect(view.rovaraUnpriced("claude-opus-5-5")).toBe(false);
    expect(view.rovaraUnpriced("qwen.new")).toBe(true);
    expect([...models.keys()]).not.toContain("qwen.new");
  });
  it("own-key sources: an unpriced seed is not listed and not served; a priced one is; no record at all leaves the constants as they were", async () => {
    const { view } = live({ openai: snap("openai", [seedRecord("gpt-6.2-sol", "gpt-6.2-sol", { price: undefined }), seedRecord("gpt-6.1-terra", "gpt-6.1-terra")]) });
    await view.reload();
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(false);
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.1-terra")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, ANTHROPIC_KEY_AGENT_MODELS[0]!)).toBe(true);
  });
  it("a discovery that failed (an older or unreadable catalog) leaves the offered list exactly as it was", async () => {
    const { view, state } = live({ rovara: snap("rovara", [seedRecord("claude-opus-5-5", "us.anthropic.claude-opus-5-5"), verified("qwen.new-v1:0")], 3) });
    const models = view.rovaraModels(SEED); const disabled = view.disabled(new Set());
    await view.reload();
    const before = [...models.keys()];
    state.fail = true;
    await view.reload();
    state.fail = false; state.snaps = { rovara: snap("rovara", [], 2) };
    await view.reload();
    expect([...models.keys()]).toEqual(before);
    expect(offeredModelsFor("rovara", { models }, disabled, { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0", "qwen.new-v1:0"] });
  });
});

describe("a failing or older read never makes things worse", () => {
  it("keeps the last good catalog and overlay when the table cannot be read, and ignores an older version", async () => {
    const { view, state } = live({ openai: snap("openai", [verified("gpt-9")], 5) }, hide("openai", "gpt-6.2-sol", true, 3));
    await view.reload();
    state.fail = true;
    await view.reload();
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-9")).toBe(true);
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(false);
    state.fail = false; state.snaps = { openai: snap("openai", [], 4) }; state.overlay = { version: 2, entries: {} };
    await view.reload();
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-9")).toBe(true);
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(false);
  });
  it("refreshes on its timer and stops", async () => {
    const { view } = live({});
    let tick: (() => void) | undefined; let cleared = false; let unref = false;
    const handle = view.start({ setTimer: (fn) => { tick = fn; return { unref: () => { unref = true; } }; }, clearTimer: () => { cleared = true; } });
    expect(unref).toBe(true); expect(tick).toBeDefined();
    tick?.(); handle.stop();
    expect(cleared).toBe(true);
  });
});

describe("the size limit is configurable and no longer fixed", () => {
  it("names up to live.max per source; the default stays the offered-models maximum", () => {
    const big = new Map(Array.from({ length: 70 }, (_, i) => [`m${String(i)}`, `qwen.m${String(i)}`] as const));
    const def = offeredModelsFor("rovara", { models: big }, new Set()) as { models: string[] };
    expect(def.models).toHaveLength(OFFERED_MODELS_MAX);
    expect((offeredModelsFor("rovara", { models: big }, new Set(), { max: 70 }) as { models: string[] }).models).toHaveLength(70);
    expect((offeredModelsFor("rovara", { models: big }, new Set(), { max: 5 }) as { models: string[] }).models).toHaveLength(5);
  });
});

// A seed is what companies already saved as their step models (beta, 2026-12-06: a plan check, code review and security review saved as a seed): it stays offered and usable while it waits for its
// check, and only a probe that FAILED for its current version holds it back (Haiku 5.5 was offered as a seed and could not be called: its failed probe now takes it off the list).
describe("a never-probed seed stays usable; only a failed probe holds a seed back", () => {
  const seed = (name: string, id: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id, version: id, origin: "seed", discoveredAt: T, seenAt: T, price, ...over });
  const probe = (id: string, passed: boolean) => ({ version: id, at: T, passed, by: "auto" as const, inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" as const, ...(passed ? {} : { reason: "no_tool_call" as const }) });
  it("Rovara AI: a never-probed seed is offered and not disabled; a failed one is held back and disabled; a passed one is offered; a seed Bedrock's list no longer shows is missing, held back and disabled", async () => {
    const { view } = live({ rovara: snap("rovara", [
      seed("claude-opus-5-5", "us.anthropic.claude-opus-5-5", { probe: probe("us.anthropic.claude-opus-5-5", true), goneAt: T }),
      seed("us.amazon.ergo-1.0", "us.amazon.ergo-1.0", { probe: probe("us.amazon.ergo-1.0", false) }),
      seed("zai.glm-5", "zai.glm-5"),
    ]) });
    const seeds = new Map([...SEED, ["zai.glm-5", "zai.glm-5"]]);
    const disabled = view.disabled(new Set()); const models = view.rovaraModels(seeds);
    await view.reload();
    expect(offeredModelsFor("rovara", { models }, disabled, { catalog: view })).toEqual({ ok: true, models: ["zai.glm-5"] });
    expect([...disabled]).toEqual(["claude-opus-5-5", "us.amazon.ergo-1.0"]);
    expect(view.rovaraUnpriced("zai.glm-5")).toBe(false);
  });
  it("the check reads waiting, failed with its reason, or passed; a name the catalog does not know says nothing", async () => {
    const { view } = live({ rovara: snap("rovara", [seed("zai.glm-5", "zai.glm-5"), seed("us.amazon.ergo-1.0", "us.amazon.ergo-1.0", { probe: probe("us.amazon.ergo-1.0", false) }), seed("claude-opus-5-5", "us.anthropic.claude-opus-5-5", { probe: probe("us.anthropic.claude-opus-5-5", true) })]) });
    await view.reload();
    expect(view.status("rovara", "zai.glm-5")).toEqual({ state: "waiting_for_check" });
    expect(view.checkFailed("rovara", "zai.glm-5")).toBeUndefined();
    expect(view.status("rovara", "us.amazon.ergo-1.0")).toEqual({ state: "failed_check", reason: "no_tool_call" });
    expect(view.checkFailed("rovara", "us.amazon.ergo-1.0")).toEqual({ name: "us.amazon.ergo-1.0", reason: "no_tool_call" });
    expect(view.status("rovara", "claude-opus-5-5")).toEqual({ state: "ok" });
    expect(view.checkPassed("rovara", "claude-opus-5-5")).toBe(true);
    expect(view.checkPassed("rovara", "zai.glm-5")).toBe(false);
    expect(view.status("rovara", "nope")).toBeUndefined();
    // A discovered model waiting for its check is not offered, so it carries no status.
    const discovered = live({ rovara: snap("rovara", [verified("qwen.new-v1:0", "qwen.new-v1:0", { probe: undefined })]) }).view;
    await discovered.reload();
    expect(discovered.status("rovara", "qwen.new-v1:0")).toBeUndefined();
    expect(view.checkFailed("openai", "zai.glm-5")).toBeUndefined();
  });
  it("an operator's unhide does not offer a seed whose probe failed", async () => {
    const { view } = live({ rovara: snap("rovara", [seed("claude-haiku-5-5", "us.anthropic.claude-haiku-5-5", { probe: probe("us.anthropic.claude-haiku-5-5", false) })]) }, hide("rovara", "claude-haiku-5-5", false));
    const disabled = view.disabled(new Set()); await view.reload();
    expect(disabled.has("claude-haiku-5-5")).toBe(true);
  });
  it("own-key sources: a never-probed seed is listed and served; a failed one is neither", async () => {
    const { view } = live({ openai: snap("openai", [seed("gpt-6.2-sol", "gpt-6.2-sol"), seed("gpt-6.1-terra", "gpt-6.1-terra", { probe: probe("gpt-6.1-terra", true) })]), anthropic: snap("anthropic", [seed(ANTHROPIC_KEY_AGENT_MODELS[0]!, ANTHROPIC_KEY_AGENT_MODELS[0]!, { probe: probe(ANTHROPIC_KEY_AGENT_MODELS[0]!, false) })]) });
    await view.reload();
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-6.2-sol")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, ANTHROPIC_KEY_AGENT_MODELS[0]!)).toBe(false);
  });
  it("the offered list's display name is only the name: a waiting model says so in its status, not in its name (and a gateway with no catalog says nothing)", async () => {
    const { view } = live({ rovara: snap("rovara", [seed("zai.glm-5", "zai.glm-5", { displayName: "GLM 5" }), seed("claude-opus-5-5", "us.anthropic.claude-opus-5-5", { probe: probe("us.anthropic.claude-opus-5-5", true) }), seed("zai.long", "zai.long", { displayName: "L".repeat(100) })]) });
    await view.reload();
    expect(offeredDisplayName(view, undefined, "zai.glm-5", "rovara")).toBe("GLM 5");
    expect(offeredDisplayName(view, undefined, "zai.long", "rovara")).toBe("L".repeat(100));
    expect(offeredFacts(view, "zai.glm-5", "rovara")?.status).toEqual({ state: "waiting_for_check" });
    expect(offeredFacts(view, "claude-opus-5-5", "rovara")?.status).toEqual({ state: "ok" });
    expect(offeredDisplayName(live({}).view, undefined, "zai.glm-5", "rovara")).toBeUndefined();
    expect(offeredFacts(live({}).view, "zai.glm-5", "rovara")).toBeUndefined();
  });
});

describe("a retiring (legacy) model is offered but never a new default", () => {
  it("is listed after every other catalog model, whatever order the catalog holds them in, and still served", async () => {
    const { view } = live({ rovara: snap("rovara", [verified("mistral.old-v1:0", "mistral.old-v1:0", { retiring: true }), verified("qwen.new-v1:0"), verified("zai.glm-9")]), openai: snap("openai", [verified("gpt-0", "gpt-0", { retiring: true }), verified("gpt-9")]) });
    const models = view.rovaraModels(SEED); await view.reload();
    expect([...models.keys()]).toEqual([...SEED.keys(), "qwen.new-v1:0", "zai.glm-9", "mistral.old-v1:0"]);
    expect(models.get("mistral.old-v1:0")).toBe("mistral.old-v1:0");
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna", "gpt-9", "gpt-0"] });
    expect(view.keyModelServed("openai", OPENAI_KEY_AGENT_MODELS, "gpt-0")).toBe(true);
  });
  it("a retiring SEED moves after every model that is not retiring, on Rovara AI and an own-key source; with no catalog read the order is the seeds' own", async () => {
    const legacy = (name: string, id: string): CatalogModel => ({ name, id, version: id, origin: "seed", discoveredAt: T, seenAt: T, price, retiring: true });
    const { view } = live({ rovara: snap("rovara", [legacy("claude-opus-5-5", "us.anthropic.claude-opus-5-5"), verified("qwen.new-v1:0")]), openai: snap("openai", [legacy("gpt-6.2-sol", "gpt-6.2-sol")]) });
    const models = view.rovaraModels(SEED); await view.reload();
    expect([...models.keys()]).toEqual(["us.amazon.ergo-1.0", "qwen.new-v1:0", "claude-opus-5-5"]);
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna", "gpt-6.2-sol"] });
    expect([...live({}).view.rovaraModels(SEED).keys()]).toEqual([...SEED.keys()]);
  });
  it("a retiring model alone still never comes before a seed (the first name of a list is what a default falls back to)", async () => {
    const { view } = live({ rovara: snap("rovara", [verified("mistral.old-v1:0", "mistral.old-v1:0", { retiring: true })]) });
    const models = view.rovaraModels(SEED); await view.reload();
    expect([...models.keys()][0]).toBe("claude-opus-5-5");
  });
});
