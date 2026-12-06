import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import { offeredModelsFor, ANTHROPIC_KEY_AGENT_MODELS, openAiKeySeeds, OFFERED_MODELS_MAX } from "../../packages/model-gateway/src/offered-models.js";
import type { CatalogModel, CatalogSnapshot, CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import type { CatalogOverlay } from "../../packages/model-gateway/src/model-catalog-store.js";

const T = 1_800_000_000_000;
// The clock is after OpenAI's 2026-12-11 shutdown of gpt-5, so the seeds are the two current models (openAiKeySeeds adds the retiring ones before that date; offered-models tests).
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

describe("a gateway that never read a catalog serves exactly what it always served", () => {
  it("seeds in, nothing else; Ergo stays offered; a company's saved choice keeps working", () => {
    const { view } = live({});
    const models = view.rovaraModels(SEED);
    expect([...models.keys()]).toEqual([...SEED.keys()]);
    expect(offeredModelsFor("rovara", { models }, view.disabled(new Set()), { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0"] });
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: [...openAiKeySeeds()] });
    expect(offeredModelsFor("anthropic_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: [...ANTHROPIC_KEY_AGENT_MODELS] });
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.2-sol")).toBe(true);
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
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-9"] });
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-9")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, "claude-new-9")).toBe(true);
    expect(view.keyModelServed("anthropic", ANTHROPIC_KEY_AGENT_MODELS, "claude-x")).toBe(false);
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-unknown")).toBe(false);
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
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.1-terra"] });
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.2-sol")).toBe(false);
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-9")).toBe(false);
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

describe("a seed with no exact price is held back, and no unhide brings it back (money is never guessed)", () => {
  const seedRecord = (name: string, id: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id, version: id, origin: "seed", discoveredAt: T, seenAt: T, price, ...over });
  it("Rovara AI: the offered list and admission drop the unpriced seed, the unhide does not undo it, and the refusal can tell why", async () => {
    const { view, state } = live({ rovara: snap("rovara", [seedRecord("claude-opus-5-5", "us.anthropic.claude-opus-5-5"), seedRecord("us.amazon.ergo-1.0", "us.amazon.ergo-1.0", { price: undefined })]) });
    const disabled = view.disabled(new Set()); const models = view.rovaraModels(SEED);
    await view.reload();
    expect(offeredModelsFor("rovara", { models }, disabled, { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5"] });
    expect(disabled.has("us.amazon.ergo-1.0")).toBe(true);
    expect(view.rovaraUnpriced("us.amazon.ergo-1.0")).toBe(true);
    expect(view.rovaraUnpriced("claude-opus-5-5")).toBe(false);
    state.overlay = hide("rovara", "us.amazon.ergo-1.0", false, 2);
    await view.reload();
    expect(disabled.has("us.amazon.ergo-1.0")).toBe(true);
    // Its price comes back at the next run: offered again.
    state.snaps = { rovara: snap("rovara", [seedRecord("claude-opus-5-5", "us.anthropic.claude-opus-5-5"), seedRecord("us.amazon.ergo-1.0", "us.amazon.ergo-1.0")], 2) };
    await view.reload();
    expect(disabled.has("us.amazon.ergo-1.0")).toBe(false);
    expect(offeredModelsFor("rovara", { models }, disabled, { catalog: view })).toEqual({ ok: true, models: ["claude-opus-5-5", "us.amazon.ergo-1.0"] });
  });
  it("own-key sources: an unpriced seed is not listed and not served; a priced one is; no record at all leaves the constants as they were", async () => {
    const { view } = live({ openai: snap("openai", [seedRecord("gpt-6.2-sol", "gpt-6.2-sol", { price: undefined }), seedRecord("gpt-6.1-terra", "gpt-6.1-terra")]) });
    await view.reload();
    expect(offeredModelsFor("openai_key", undefined, new Set(), { catalog: view })).toEqual({ ok: true, models: ["gpt-6.1-terra"] });
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.2-sol")).toBe(false);
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.1-terra")).toBe(true);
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
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-9")).toBe(true);
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.2-sol")).toBe(false);
    state.fail = false; state.snaps = { openai: snap("openai", [], 4) }; state.overlay = { version: 2, entries: {} };
    await view.reload();
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-9")).toBe(true);
    expect(view.keyModelServed("openai", openAiKeySeeds(), "gpt-6.2-sol")).toBe(false);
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
