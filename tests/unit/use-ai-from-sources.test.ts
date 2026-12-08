// "Use AI from" is ONE setting, the company's model policy (owner decision, 2026-12-07), and the website writes it through Code. Its shape has to be exact: known sources, each once, in the order to try them. These tests hold the
// check of a list being saved, the order a list keeps through Preview, Save and the read, and the mapping the website's adapters and the one-time move share.
import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL_RULES, USE_AI_FROM_INVALID, USE_AI_FROM_MAX, USE_AI_FROM_SOURCES, firstChoiceOfSources, parseUseAiFromSources, sourcesOfFirstChoice, sourcesSaveable, type ModelRules } from "@agentx/contracts";
import { AGENT_AI_SOURCES } from "../../packages/model-gateway/src/agent-ai.js";
import { modelSelectionPolicyKey } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { ORG, owner, world } from "../support/model-setup-world.js";

const rules = (sources: unknown): ModelRules => ({ ...DEFAULT_MODEL_RULES, sources: sources as ModelRules["sources"] });

describe("the choice a person may save", () => {
  it("names the same sources the gateway knows, so a saved list can never name one the gateway has no source for", () => {
    expect([...USE_AI_FROM_SOURCES]).toEqual([...AGENT_AI_SOURCES]);
    expect(USE_AI_FROM_MAX).toBe(6);
  });

  it("accepts everything connected, or one to six known sources each once, and keeps the order given", () => {
    expect(parseUseAiFromSources("all")).toBe("all");
    expect(parseUseAiFromSources(["anthropic_key"])).toEqual(["anthropic_key"]);
    expect(parseUseAiFromSources(["rovara", "anthropic_key"])).toEqual(["rovara", "anthropic_key"]);
    expect(parseUseAiFromSources(["anthropic_key", "rovara"])).toEqual(["anthropic_key", "rovara"]);
    expect(parseUseAiFromSources([...USE_AI_FROM_SOURCES])).toEqual([...USE_AI_FROM_SOURCES]);
  });

  it.each([
    ["an empty list", []], ["an unknown source", ["anthropic"]], ["a repeat", ["rovara", "rovara"]], ["a name with other letters", ["Rovara"]], ["too many", [...USE_AI_FROM_SOURCES, "rovara"]],
    ["a word that is not 'all'", "everything"], ["nothing", undefined], ["null", null], ["a number in the list", ["rovara", 1]], ["an object", { 0: "rovara" }],
  ])("refuses %s", (_name, value) => {
    expect(parseUseAiFromSources(value)).toBeUndefined();
  });

  it("lets an unchanged list through even when it would not be accepted now (a record saved before the check can still be saved for another reason), and checks every changed one", () => {
    expect(sourcesSaveable(["old_name"], ["old_name"])).toBe(true);
    expect(sourcesSaveable(["old_name"], "all")).toBe(false);
    expect(sourcesSaveable("all", ["old_name"])).toBe(true);
    expect(sourcesSaveable(["rovara", "rovara"], ["rovara"])).toBe(false);
  });
});

describe("the website's first choice and fallback, and the list", () => {
  it("is the same order both ways: the first source is the first choice and the rest are the fallback, in order", () => {
    expect(firstChoiceOfSources(["anthropic_key", "rovara", "bedrock_byo"])).toEqual({ source: "anthropic_key", fallback: ["rovara", "bedrock_byo"] });
    expect(firstChoiceOfSources(["rovara"])).toEqual({ source: "rovara", fallback: [] });
    expect(sourcesOfFirstChoice({ source: "anthropic_key", fallback: ["rovara", "bedrock_byo"] })).toEqual(["anthropic_key", "rovara", "bedrock_byo"]);
    expect(sourcesOfFirstChoice({ source: "rovara" })).toEqual(["rovara"]);
    for (const list of [["rovara"], ["openai_key", "rovara"], [...USE_AI_FROM_SOURCES]] as const) expect(sourcesOfFirstChoice(firstChoiceOfSources(list) as { source: unknown; fallback: unknown })).toEqual([...list]);
  });

  it("says everything connected as its own answer (never the same as a list it cannot read) and refuses what is not a list: the first choice again in the fallback, an unknown source, too many, a fallback that is not a list", () => {
    expect(firstChoiceOfSources("all")).toBe("all");
    expect(firstChoiceOfSources([])).toBeUndefined();
    expect(firstChoiceOfSources(["anthropic"])).toBeUndefined();
    expect(sourcesOfFirstChoice({ source: "rovara", fallback: ["rovara"] })).toBeUndefined();
    expect(sourcesOfFirstChoice({ source: "mystery" })).toBeUndefined();
    expect(sourcesOfFirstChoice({ source: "rovara", fallback: ["anthropic_key", "bedrock_byo", "openai_key", "openrouter_key", "custom_endpoint", "rovara"] })).toBeUndefined();
    expect(sourcesOfFirstChoice({ source: "rovara", fallback: "anthropic_key" })).toBeUndefined();
  });
});

describe("Preview and Save of the choice (the calls the website makes as the signed-in person)", () => {
  it("a list is saved in the order given and read back in that order; a new order is a change of its own", async () => {
    const w = world();
    await w.saveOk({ rules: rules(["anthropic_key", "rovara"]) });
    expect((await w.selection.record())).toMatchObject({ ok: true, current: { rules: { sources: ["anthropic_key", "rovara"] } } });
    const reordered = rules(["rovara", "anthropic_key"]);
    const preview = await w.selection.preview({ expectedRevision: await w.revision(), rules: reordered, pins: {} }, owner);
    expect(preview).toMatchObject({ ok: true, preview: { changes: [{ what: "Sources Rovara may use" }] } });
    await w.saveOk({ rules: reordered });
    expect((await w.selection.record())).toMatchObject({ ok: true, current: { rules: { sources: ["rovara", "anthropic_key"] } } });
  });

  it("the website's read-change-write works: the rules it read come back with only the sources changed, against the revision it read", async () => {
    const w = world();
    await w.saveOk({ rules: rules(["anthropic_key"]) });
    const read = await w.selection.record();
    if (!read.ok) throw new Error("unreadable");
    const saved = await w.selection.save(owner, { expectedRevision: read.current.revision, rules: { ...read.current.rules, sources: ["anthropic_key", "rovara"] }, pins: {} }, { fresh: true });
    expect(saved).toMatchObject({ ok: true });
    const stale = await w.selection.save(owner, { expectedRevision: read.current.revision, rules: { ...read.current.rules, sources: "all" }, pins: {} }, { fresh: true });
    expect(stale).toMatchObject({ ok: false, code: "stale" });
    expect(await w.selection.record()).toMatchObject({ ok: true, current: { rules: { sources: ["anthropic_key", "rovara"] } } });
  });

  it.each([["an empty list", []], ["an unknown source", ["anthropic"]], ["a repeat", ["rovara", "rovara"]]])("a Save of %s is refused in fixed words and nothing is written", async (_name, sources) => {
    const w = world();
    await w.saveOk({ rules: rules(["anthropic_key"]) });
    const before = await w.revision();
    const refused = await w.save({ rules: rules(sources) });
    expect(refused).toEqual({ ok: false, code: "invalid", words: USE_AI_FROM_INVALID });
    expect(await w.revision()).toBe(before);
    expect(await w.selection.record()).toMatchObject({ ok: true, current: { rules: { sources: ["anthropic_key"] } } });
  });

  it("Preview refuses the same lists, so what Preview shows is what Save does", async () => {
    const w = world();
    const refused = await w.selection.preview({ expectedRevision: await w.revision(), rules: rules(["anthropic"]), pins: {} }, owner);
    expect(refused).toEqual({ ok: false, code: "invalid", words: USE_AI_FROM_INVALID });
  });

  it("a record that already holds a list this check would not accept can still be saved for another reason, as long as the list is left as it is", async () => {
    const w = world();
    // The old row, written before the check: a name the gateway has no source for.
    await w.saveOk({ rules: rules(["rovara"]) });
    const key = modelSelectionPolicyKey(ORG);
    const row = await w.store.get(key);
    await w.store.put({ item: { ...row!, rules: { ...(row!["rules"] as object), sources: ["anthropic"] } } });
    const read = await w.selection.record();
    if (!read.ok) throw new Error("unreadable");
    expect(read.current.rules.sources).toEqual(["anthropic"]);
    expect(await w.selection.save(owner, { expectedRevision: read.current.revision, rules: { ...read.current.rules, minimumTier: "standard" }, pins: {} }, { fresh: true })).toMatchObject({ ok: true });
    expect(await w.selection.record()).toMatchObject({ ok: true, current: { rules: { sources: ["anthropic"], minimumTier: "standard" } } });
    // Changing the list is checked: another unknown name is refused, a list the choice can hold is saved.
    expect(await w.save({ rules: rules(["anthropic", "rovara"]) })).toEqual({ ok: false, code: "invalid", words: USE_AI_FROM_INVALID });
    await w.saveOk({ rules: rules(["rovara"]) });
  });
});
