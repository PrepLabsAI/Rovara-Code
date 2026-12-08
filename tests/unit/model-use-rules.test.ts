// "Use AI from" decides everything once a setup is saved (owner decision, 2026-12-07): the one derivation (`effectiveModelRules`), and the three places that read it: the hosted resolver (which model a step may run on), the Preview and the Save
// (which words and which less-safe lines say it). A company with no saved setup keeps its old rules exactly.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, agentModelIdentity, deriveFromSources, effectiveModelRules, isOpenWeightModel, makersOfSources, modelOffBy, sourcesServing, type ModelRules, type ModelSetup } from "@agentx/contracts";
import { policyRow, readModelSelectionPolicy } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { MINI, OLD, ORG, OTHER, SOL, TERRA, m, owner, ref, world } from "../support/model-setup-world.js";

const rules = (extra: Partial<ModelRules> = {}): ModelRules => ({ ...DEFAULT_MODEL_RULES, ...extra });
const setupOf = (): ModelSetup => ({ pattern: "balanced", slots: { strong: SOL, fast: TERRA }, stepUp: true, by: "p", at: "2026-12-07T12:00:00.000Z" });
const id = (name: string) => agentModelIdentity(name);

describe("the one derivation: a saved setup runs under its sources choice; no setup keeps the old rules", () => {
  it("without a saved setup the rules are exactly as saved (Rovara's AI as a fallback, the makers list and the minimum tier all still stand)", () => {
    const old = rules({ sources: ["openai_key"], rovaraAi: "fallback", makersAllowed: ["anthropic"], minimumTier: "risky" });
    expect(effectiveModelRules(old, undefined)).toEqual({ rules: old, fromSources: false });
  });

  it("with a saved setup the sources decide: no stand-in, no minimum tier, the makers read off the sources (a saved makers list or tier no longer decides)", () => {
    const old = rules({ sources: ["openai_key"], rovaraAi: "fallback", makersAllowed: ["anthropic"], minimumTier: "risky" });
    expect(effectiveModelRules(old, setupOf())).toEqual({ rules: { sources: ["openai_key"], rovaraAi: "never", makersAllowed: ["openai"], minimumTier: "small" }, fromSources: true });
    expect(effectiveModelRules(rules({ makersAllowed: ["anthropic"], minimumTier: "risky" }), setupOf()).rules).toEqual({ sources: "all", rovaraAi: "never", makersAllowed: "all", minimumTier: "small" });
    expect(deriveFromSources(old)).toEqual(effectiveModelRules(old, setupOf()));
  });

  it("the AI companies a choice allows: an own key serves its own company only; any source that serves several (Rovara's AI, Bedrock, OpenRouter, an endpoint) or everything allows all", () => {
    expect(makersOfSources("all")).toBe("all");
    expect(makersOfSources(["openai_key"])).toEqual(["openai"]);
    expect(makersOfSources(["anthropic_key", "openai_key", "openai_key"])).toEqual(["anthropic", "openai"]);
    expect(makersOfSources(["openai_key", "rovara"])).toBe("all");
    for (const source of ["rovara", "bedrock_byo", "openrouter_key", "custom_endpoint"]) expect(makersOfSources([source])).toBe("all");
    expect(makersOfSources([])).toEqual([]);
  });

  it("which sources can serve a model is read from its identity, and 'Only <provider>' turns off every other source's models and every other company's", () => {
    expect(sourcesServing(id("gpt-6.2-sol"))).toEqual(["openai_key"]);
    expect(sourcesServing(id("claude-opus-5-5"))).toEqual(expect.arrayContaining(["anthropic_key", "rovara"]));
    expect(sourcesServing(id("us.amazon.ergo-1-0-v1:0"))).toEqual(["rovara", "bedrock_byo"]);
    expect(sourcesServing(id("moonshotai/kimi-k2.5"))).toEqual(["openrouter_key"]);
    const onlyOpenAi = deriveFromSources(rules({ sources: ["openai_key"] })).rules;
    expect(modelOffBy(onlyOpenAi, id("gpt-6.2-sol"))).toBeUndefined();
    expect(modelOffBy(onlyOpenAi, id("claude-opus-5-5"))).toBe("maker");
    // An OpenAI model on Bedrock is OpenAI's company but not the OpenAI key's source: steps run only on the chosen source.
    expect(modelOffBy(onlyOpenAi, id("openai.gpt-oss-20b-1:0"))).toBe("source");
    expect(modelOffBy(onlyOpenAi, id("moonshotai/kimi-k2.5"))).toBe("maker");
    const onlyRovara = deriveFromSources(rules({ sources: ["rovara"] })).rules;
    expect(modelOffBy(onlyRovara, id("claude-opus-5-5"))).toBeUndefined();
    expect(modelOffBy(onlyRovara, id("us.amazon.ergo-1-0-v1:0"))).toBeUndefined();
    expect(modelOffBy(onlyRovara, id("gpt-6.2-sol"))).toBe("source");
    const everything = deriveFromSources(rules({ sources: "all" })).rules;
    for (const name of ["gpt-6.2-sol", "claude-opus-5-5", "moonshotai/kimi-k2.5", "us.amazon.ergo-1-0-v1:0"]) expect(modelOffBy(everything, id(name)), name).toBeUndefined();
  });

  it("a model is open-weight when it is not a closed maker's own: read from its maker, with OpenAI's gpt-oss named as the one open family of a closed maker", () => {
    const open = ["openai.gpt-oss-20b-1:0", "us.openai.gpt-oss-120b-1:0", "moonshotai.kimi-k2.5", "zai.glm-5", "mistral.devstral-2-123b", "qwen.qwen3-coder-480b-a35b-v1:0", "meta.llama4-405b", "deepseek.v3-v1:0", "us.amazon.ergo-1-0-v1:0", "moonshotai/kimi-k2.5"];
    const closed = ["claude-opus-5-5", "us.anthropic.claude-sonnet-5-5-v1:0", "anthropic/claude-opus-5-5", "gpt-6.2-sol", "openai/gpt-6.1-terra", "gemini-4-carbon", "google/gemini-4-neon"];
    for (const name of open) expect(isOpenWeightModel(id(name)), name).toBe(true);
    for (const name of closed) expect(isOpenWeightModel(id(name)), name).toBe(false);
    // The list's own word for a maker settles one whose id says nothing (an own endpoint's model).
    expect(isOpenWeightModel({ provider: "acme", modelId: "house-1" }, "anthropic")).toBe(false);
    expect(isOpenWeightModel({ provider: "acme", modelId: "house-1" }, "meta")).toBe(true);
    expect(isOpenWeightModel({ provider: "acme", modelId: "house-1" })).toBe(true);
  });
});

describe("the hosted resolver reads the derivation: a saved setup's steps never run on a source the choice does not use", () => {
  /** A company row written as the broker would keep it (no Save: the Save refuses a setup that stands on a model its own choice turns off). */
  const rowWith = async (w: ReturnType<typeof world>, record: { rules: ModelRules; setup?: ModelSetup }) => {
    await w.store.put({ item: policyRow({ orgId: ORG, revision: 1, rules: record.rules, pins: {}, ...(record.setup === undefined ? {} : { setup: record.setup }), by: "p", at: "2026-12-07T12:00:00.000Z" }) });
  };

  it("with a saved setup under 'Only <another source>' a step stops with the setup's own words; nothing stands in for it, not even Rovara's AI or the install default", async () => {
    const w = world({ servable: [SOL, TERRA, OLD, MINI] });
    await rowWith(w, { rules: rules({ sources: ["openai_key"], rovaraAi: "fallback" }), setup: setupOf() });
    const refused = await w.choose("build");
    expect(refused).toMatchObject({ ok: false });
    expect(refused.ok ? "" : refused.words).toContain("cannot be used now");
  });

  it("the same row with 'Everything connected', or with the source the models come from, runs the setup", async () => {
    const w = world({ servable: [SOL, TERRA, OLD, MINI] });
    await rowWith(w, { rules: rules({ sources: "all" }), setup: setupOf() });
    expect((await w.modelOf("build"))?.model).toEqual(TERRA);
    const own = world({ servable: [SOL, TERRA, OLD, MINI] });
    await rowWith(own, { rules: rules({ sources: ["custom_endpoint"] }), setup: setupOf() });
    expect((await own.modelOf("build"))?.model).toEqual(TERRA);
  });

  it("with NO saved setup the old rules stay exactly as they were at run time: a sources list or a makers list on the record does not turn a pinned step off", async () => {
    const w = world({ servable: [SOL, TERRA, OLD, MINI] });
    await w.store.put({ item: policyRow({ orgId: ORG, revision: 1, rules: rules({ sources: ["openai_key"], rovaraAi: "fallback", makersAllowed: ["openai"], minimumTier: "risky" }), pins: { build: { model: ref(OLD), source: "x", by: "p", at: "2026-12-07T12:00:00.000Z" } }, by: "p", at: "2026-12-07T12:00:00.000Z" }) });
    expect((await w.modelOf("build"))?.model).toEqual(OLD);
    expect((await readModelSelectionPolicy(w.store, ORG)).setup).toBeUndefined();
  });

  it("a person's change for one task is held to the same derivation (a source the choice does not use is refused, in its own words)", async () => {
    const w = world({ servable: [SOL, TERRA, OLD, MINI] });
    await rowWith(w, { rules: rules({ sources: ["custom_endpoint"] }), setup: setupOf() });
    const change = { mode: "one_job" as const, job: "build" as const, model: ref(OTHER), by: "Priya", at: "2026-12-07T09:00:00.000Z" };
    // OTHER is another provider's model, served by the same kind of source here; the company's own model is on the source and passes.
    expect((await w.modelOf("build", { change: { ...change, model: ref(TERRA) } }))?.model).toEqual(TERRA);
    const off = world({ servable: [SOL, TERRA, OTHER] });
    await rowWith(off, { rules: rules({ sources: ["openai_key"] }), setup: setupOf() });
    expect(await off.choose("build", { change })).toMatchObject({ ok: false, code: "maker_not_allowed" });
  });
});

describe("Preview and Save say the same thing about the choice, from the same derivation", () => {
  const record = { revision: 0, pins: {} };
  it("Preview and Save return the same changes and the same less-safe lines for a draft that changes the sources", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER] });
    await w.saveOk({ rules: rules({ sources: ["custom_endpoint"] }), setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    const draft = { expectedRevision: await w.revision(), rules: rules({ sources: "all" }), pins: record.pins };
    const previewed = await w.selection.preview(draft, owner);
    const saved = await w.selection.save(owner, draft, { fresh: true });
    expect(previewed).toMatchObject({ ok: true });
    expect(saved).toMatchObject({ ok: true });
    if (!previewed.ok || !saved.ok) return;
    expect(saved.changes).toEqual(previewed.preview.changes);
    expect([...saved.lessSafe].sort()).toEqual([...previewed.lessSafe].sort());
    expect(previewed.lessSafe).toContain("Lets Rovara use every connected AI source");
  });

  it("a move from 'Only <this source>' to another source, or to everything, is less safe; narrowing is not", async () => {
    const w = world({ servable: [SOL, TERRA] });
    await w.saveOk({ rules: rules({ sources: ["custom_endpoint"] }), setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    const more = await w.selection.preview({ expectedRevision: await w.revision(), rules: rules({ sources: ["custom_endpoint", "rovara"] }), pins: {} }, owner);
    expect(more.ok && more.lessSafe).toContain("Lets Rovara use a new AI source (Rovara's AI)");
    const fewer = await w.selection.preview({ expectedRevision: await w.revision(), rules: rules({ sources: ["custom_endpoint"] }), pins: {} }, owner);
    expect(fewer.ok && fewer.lessSafe).toEqual([]);
  });

  it("a company's old makers list, dropped when its setup is saved, shows as less safe where it broadens (the first setup is judged against the rules it replaces)", async () => {
    const w = world({ servable: [SOL, TERRA] });
    await w.saveOk({ rules: rules({ makersAllowed: ["other"], sources: "all" }), pins: { build: { model: ref(TERRA) } } });
    const first = await w.selection.preview({ expectedRevision: await w.revision(), pins: {}, setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } }, owner);
    expect(first.ok && first.lessSafe).toContain("Allows the models of every AI company");
  });

  it("a Save refuses to leave a setup standing on a model its choice turns off (a Preview of the same draft answers, with the slot marked in the page's read)", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER] });
    await w.saveOk({ rules: rules({ sources: ["custom_endpoint"] }), setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } });
    const draft = { expectedRevision: await w.revision(), rules: rules({ sources: ["openai_key"] }), pins: {} };
    expect(await w.selection.preview(draft, owner)).toMatchObject({ ok: true });
    expect(await w.selection.save(owner, draft, { fresh: true })).toMatchObject({ ok: false, code: "maker_not_allowed" });
    // The choice and the two models change together: allowed.
    expect(await w.selection.save(owner, { ...draft, setup: { pattern: "balanced", slots: { strong: ref(OTHER), fast: ref(OTHER) } } }, { fresh: true })).toMatchObject({ ok: false });
  });
});

describe("a first setup that moves checks to another AI company is less safe even when there was no setup before", () => {
  it("a first setup on an AI company none of the company's steps runs on today is flagged for each slot; on the company it already uses, it is not", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER] });
    const draft = (strong: typeof SOL, fast: typeof SOL) => ({ expectedRevision: 0, pins: {}, setup: { pattern: "balanced", slots: { strong: ref(strong), fast: ref(fast) } } });
    const moved = await w.selection.preview(draft(OTHER, TERRA), owner);
    expect(moved.ok && moved.lessSafe).toEqual(["Uses a new AI provider for the Strong model of the setup"]);
    const both = await w.selection.preview(draft(OTHER, OTHER), owner);
    expect(both.ok && both.lessSafe).toEqual(["Uses a new AI provider for the Strong model of the setup", "Uses a new AI provider for the Fast model of the setup"]);
    const same = await w.selection.preview(draft(SOL, TERRA), owner);
    expect(same.ok && same.lessSafe).toEqual([]);
  });

  it("a company with a pin on another AI company already uses it: a first setup on that company is not a move; one on a third is", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER, m("thirdco", "third-1")] });
    await w.saveOk({ pins: { build: { model: ref(OTHER) } } });
    const draft = (strong: ReturnType<typeof m>) => ({ expectedRevision: 1, pins: {}, setup: { pattern: "balanced", slots: { strong: ref(strong), fast: ref(TERRA) } } });
    const known = await w.selection.preview(draft(OTHER), owner);
    expect(known.ok && known.lessSafe).toEqual([]);
    const third = await w.selection.preview(draft(m("thirdco", "third-1")), owner);
    expect(third.ok && third.lessSafe).toEqual(["Uses a new AI provider for the Strong model of the setup"]);
  });

  it("Save asks for approval for it, as for any move of data (a second person that cannot be had refuses it)", async () => {
    const w = world({ servable: [SOL, TERRA, OTHER], approvers: { async requirement() { return { methods: ["local-session"], minApprovers: 2, selfApprovalAllowed: false }; }, async verify() { return { approved: false, reason: "no" }; } } });
    expect(await w.save({ setup: { pattern: "balanced", slots: { strong: ref(OTHER), fast: ref(TERRA) } } })).toMatchObject({ ok: false, code: "second_person_required" });
    expect(await w.save({ setup: { pattern: "balanced", slots: { strong: ref(SOL), fast: ref(TERRA) } } })).toMatchObject({ ok: true });
  });
});
