import { describe, expect, it } from "vitest";
import { discoverAnthropic, discoverBedrock, discoverOpenAi, discoverOpenRouter, bedrockClaudeName, lifecycleTime, openRouterTwins, sameModelKey, withoutDatedTwins, ROVARA_AI_ALLOWED_PROVIDERS } from "../../packages/model-gateway/src/model-catalog-discovery.js";
import { catalogFromModels } from "../../packages/model-gateway/src/openrouter-catalog.js";
import { apiModel } from "./model-gateway-openrouter-rows.js";

const fm = (modelId: string, over: Record<string, unknown> = {}) => ({ modelId, outputModalities: ["TEXT"], inputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" }, ...over });
const profile = (id: string, over: Record<string, unknown> = {}) => ({ inferenceProfileId: id, status: "ACTIVE", type: "SYSTEM_DEFINED", ...over });

describe("the maker and the lifecycle dates a list gives (model system, slice 1)", () => {
  const rows = { modelSummaries: [
    fm("qwen.qwen3-new-v1:0", { providerName: "Qwen" }),
    fm("mistral.legacy-v1:0", { providerName: "Mistral AI", modelLifecycle: { status: "LEGACY", legacyTime: "2026-12-01T00:00:00Z", endOfLifeTime: "2027-06-01T00:00:00.000Z" } }),
    fm("deepseek.v4-v1:0", { providerName: "  ", modelLifecycle: { status: "ACTIVE", legacyTime: "not a date", endOfLifeTime: -5 } }),
  ] };
  it("takes Bedrock's providerName and its legacy and end-of-life times, only those it gives and only usable ones", () => {
    const found = Object.fromEntries(discoverBedrock(rows, { inferenceProfileSummaries: [] }, "us-east-1").map((m) => [m.name, m]));
    expect(found["qwen.qwen3-new-v1:0"]).toMatchObject({ maker: "Qwen" });
    expect(found["qwen.qwen3-new-v1:0"]).not.toHaveProperty("legacyAt");
    expect(found["mistral.legacy-v1:0"]).toMatchObject({ maker: "Mistral AI", retiring: true, legacyAt: Date.UTC(2026, 11, 1), endOfLifeAt: Date.UTC(2027, 5, 1) });
    expect(found["deepseek.v4-v1:0"]).not.toHaveProperty("maker");
    expect(found["deepseek.v4-v1:0"]).not.toHaveProperty("endOfLifeAt");
    expect(found["deepseek.v4-v1:0"]).not.toHaveProperty("legacyAt");
  });
  it("the key providers' lists are their own makers' lists", () => {
    expect(discoverOpenAi({ data: [{ id: "gpt-5" }] })[0]).toMatchObject({ maker: "OpenAI" });
    expect(discoverAnthropic({ data: [{ id: "claude-opus-5-5" }] })[0]).toMatchObject({ maker: "Anthropic" });
  });
});

describe("Bedrock discovery", () => {
  const models = { modelSummaries: [
    fm("amazon.ergo-1.0", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("anthropic.claude-opus-9-0", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("anthropic.claude-haiku-4-5-20251001-v1:0", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("qwen.qwen3-new-v1:0"),
    fm("amazon.titan-embed-text-v2:0", { outputModalities: ["EMBEDDING"] }),
    fm("amazon.nova-canvas-v1:0", { outputModalities: ["IMAGE"] }),
    fm("meta.llama4-v1:0"),
    fm("mistral.nostream-v1:0", { responseStreamingSupported: false }),
    fm("mistral.legacy-v1:0", { modelLifecycle: { status: "LEGACY" } }),
    fm("mistral.retired-v1:0", { modelLifecycle: { status: "EOL" } }),
    fm("anthropic.claude-sonnet-4-0", { inferenceTypesSupported: ["INFERENCE_PROFILE"], modelLifecycle: { status: "LEGACY" } }),
    fm("zai.profile-missing", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("qwen.qwen3-ctx-v1:0:200k"),
    fm("deepseek.v4-v1:0", { inferenceTypesSupported: ["ON_DEMAND", "INFERENCE_PROFILE"] }),
  ] };
  const profiles = { inferenceProfileSummaries: [
    profile("us.amazon.ergo-1.0"), profile("us.anthropic.claude-opus-9-0"), profile("us.anthropic.claude-haiku-4-5-20251001-v1:0"),
    profile("us.anthropic.claude-sonnet-4-0"), profile("global.amazon.ergo-1.0"), profile("eu.amazon.ergo-1.0"), profile("us.zai.profile-missing", { status: "INACTIVE" }),
  ] };
  it("finds Ergo through its us. profile (it has no on-demand id) and Claude only through us. profiles, named as the agents name them", () => {
    const found = discoverBedrock(models, profiles, "us-east-1");
    expect(found.map((m) => [m.name, m.id])).toEqual([
      ["deepseek.v4-v1:0", "deepseek.v4-v1:0"],
      ["mistral.legacy-v1:0", "mistral.legacy-v1:0"],
      ["qwen.qwen3-new-v1:0", "qwen.qwen3-new-v1:0"],
      ["us.amazon.ergo-1.0", "us.amazon.ergo-1.0"],
      ["claude-haiku-4-5", "us.anthropic.claude-haiku-4-5-20251001-v1:0"],
      ["claude-opus-9-0", "us.anthropic.claude-opus-9-0"],
      ["claude-sonnet-4-0", "us.anthropic.claude-sonnet-4-0"],
    ]);
  });
  it("a LEGACY model is kept and marked retiring (still offered, never a new default); an ACTIVE one is not marked; an end-of-life one is dropped", () => {
    const found = discoverBedrock(models, profiles, "us-east-1");
    expect(found.filter((m) => m.retiring === true).map((m) => m.name)).toEqual(["mistral.legacy-v1:0", "claude-sonnet-4-0"]);
    expect(found.find((m) => m.name === "deepseek.v4-v1:0")).not.toHaveProperty("retiring");
    expect(found.map((m) => m.name)).not.toContain("mistral.retired-v1:0");
  });
  it("keeps out embedding, image, non-streaming, end-of-life, unlisted-provider, profile-less and context-variant models", () => {
    const names = discoverBedrock(models, profiles, "us-east-1").map((m) => m.name).join(" ");
    for (const out of ["titan", "canvas", "llama", "nostream", "retired", "profile-missing", "200k"]) expect(names).not.toContain(out);
  });
  it("is empty for a Region with no known geography, and tolerates any garbage answer", () => {
    expect(discoverBedrock(models, profiles, "xx-nowhere-1")).toEqual([]);
    expect(discoverBedrock(undefined, null, "us-east-1")).toEqual([]);
    expect(discoverBedrock({ modelSummaries: [1, "x", null, {}] }, { inferenceProfileSummaries: "no" }, "us-east-1")).toEqual([]);
  });
  it("derives a Claude agent name without its vendor word, version suffix and date", () => {
    expect(bedrockClaudeName("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("claude-haiku-4-5");
    expect(bedrockClaudeName("anthropic.claude-opus-5-5")).toBe("claude-opus-5-5");
  });
  it("names exactly the providers the CDK grants", () => { expect([...ROVARA_AI_ALLOWED_PROVIDERS].sort()).toEqual(["amazon", "anthropic", "deepseek", "minimax", "mistral", "moonshot", "moonshotai", "openai", "qwen", "xai", "zai"]); });
});

// Owner decision 2026-12-07: OpenAI's GPT models (profile only on Bedrock; gpt-oss is on demand), Z.ai (GLM 5.3 and 5.4 are profiles, GLM 4.7 and 5 on demand) and xAI (profile only) are reached through `us.` profiles too.
describe("Bedrock discovery of OpenAI, Z.ai and xAI through profiles", () => {
  const models = { modelSummaries: [
    fm("openai.gpt-6.2-sol", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }), fm("openai.gpt-6-luna", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("openai.gpt-oss-120b-1:0", { inferenceTypesSupported: ["ON_DEMAND"] }),
    fm("zai.glm-5.3", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }), fm("zai.glm-5", { inferenceTypesSupported: ["ON_DEMAND"] }),
    fm("xai.grok-4.7", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }), fm("xai.grok-9", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
  ] };
  const profiles = { inferenceProfileSummaries: [profile("us.openai.gpt-6.2-sol"), profile("us.openai.gpt-6-luna"), profile("global.openai.gpt-6.2-sol"), profile("us.zai.glm-5.3"), profile("us.xai.grok-4.7"), profile("global.xai.grok-9")] };
  it("offers each through its us. profile (a global. profile is not offered), and keeps the on-demand ids it already offered", () => {
    expect(discoverBedrock(models, profiles, "us-east-1").map((m) => m.id)).toEqual(["openai.gpt-oss-120b-1:0", "us.openai.gpt-6-luna", "us.openai.gpt-6.2-sol", "us.xai.grok-4.7", "us.zai.glm-5.3", "zai.glm-5"]);
  });
});

describe("OpenAI and Anthropic discovery", () => {
  it("keeps the chat families and drops audio, image, search, embedding, codex, snapshots and the rest", () => {
    const data = ["gpt-5", "gpt-5-mini", "gpt-5-2025-08-07", "o3", "o4-mini", "gpt-4o-audio-preview", "gpt-image-1", "gpt-4o-mini-search-preview", "text-embedding-3-large", "whisper-1", "dall-e-3", "gpt-5-codex", "omni-moderation-latest", "gpt-realtime", "tts-1", "davinci-002", "gpt-4-0613"].map((id, i) => ({ id, created: 1000 + i }));
    expect(discoverOpenAi({ data }).map((m) => m.id)).toEqual(["gpt-5", "gpt-5-mini", "o3", "o4-mini"]);
    expect(discoverOpenAi({ data })[0]).toMatchObject({ version: "gpt-5@1000" });
    expect(discoverOpenAi("garbage")).toEqual([]);
  });
  it("never lists a -pro model: those answer on the Responses API only, so a probe on Chat Completions would fail", () => {
    const data = ["gpt-6.2-sol", "gpt-5-pro", "gpt-5.5-pro", "gpt-5.4-pro", "gpt-5.2-pro", "gpt-6.2-sol-pro", "o3-pro", "gpt-6-luna", "gpt-6.2-astra", "gpt-5-pro-2025-10-06"].map((id) => ({ id }));
    expect(discoverOpenAi({ data }).map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6.2-astra", "gpt-6.2-sol"]);
  });
  it("drops only a whole `-pro` word: names that merely start with `pro` after a hyphen, or carry pro inside a word, are kept", () => {
    const data = ["gpt-6-prod", "gpt-6-proto", "gpt-6.2-professional", "gpt-6-pros", "gpt-6-improve", "gpt-6.2-pro-preview", "o4-pro"].map((id) => ({ id }));
    expect(discoverOpenAi({ data }).map((m) => m.id)).toEqual(["gpt-6-improve", "gpt-6-prod", "gpt-6-pros", "gpt-6-proto", "gpt-6.2-professional"]);
  });
  it("keeps claude-* from Anthropic's list and drops a dated twin of an offered name", () => {
    const found = discoverAnthropic({ data: [{ id: "claude-new-9", created_at: "2026-12-01T00:00:00Z" }, { id: "claude-haiku-4-5-20251001" }, { id: "other" }] });
    expect(found.map((m) => m.id)).toEqual(["claude-haiku-4-5-20251001", "claude-new-9"]);
    expect(withoutDatedTwins(found, new Map([["claude-haiku-4-5", "claude-haiku-4-5"]])).map((m) => m.id)).toEqual(["claude-new-9"]);
  });
});

// Lifecycle dates are data from each provider's own list (never typed): Bedrock's modelLifecycle times, OpenRouter's expiration date. The shapes below are recorded list rows; no live call is made.
describe("lifecycle dates from each provider's list", () => {
  const DEC_11 = Date.UTC(2026, 11, 11);
  it("reads a time as epoch seconds (Bedrock's REST answer), epoch ms or an ISO day; nothing else is a date", () => {
    expect(lifecycleTime(DEC_11 / 1000)).toBe(DEC_11);
    expect(lifecycleTime(DEC_11)).toBe(DEC_11);
    expect(lifecycleTime("2026-12-11")).toBe(DEC_11);
    expect(lifecycleTime("2026-12-11T00:00:00Z")).toBe(DEC_11);
    for (const bad of [null, undefined, "", "soon", "11/12/2026", -1, 0, Number.NaN, 5, "1999-01-01", "2200-01-01", {}, []]) expect(lifecycleTime(bad), JSON.stringify(bad)).toBeUndefined();
  });
  it("Bedrock: legacyTime and endOfLifeTime of a model reach the discovered model as legacyAt and endOfLifeAt; a model with none carries none", () => {
    const models = { modelSummaries: [
      fm("qwen.qwen3-old-v1:0", { modelLifecycle: { status: "LEGACY", legacyTime: DEC_11 / 1000 - 86_400 * 90, endOfLifeTime: DEC_11 / 1000 } }),
      fm("qwen.qwen3-iso-v1:0", { modelLifecycle: { status: "LEGACY", endOfLifeTime: "2027-02-01T00:00:00Z" } }),
      fm("qwen.qwen3-live-v1:0"),
    ] };
    const found = discoverBedrock(models, { inferenceProfileSummaries: [] }, "us-east-1");
    const by = (name: string) => found.find((m) => m.name === name)!;
    expect(by("qwen.qwen3-old-v1:0")).toMatchObject({ retiring: true, legacyAt: DEC_11 - 86_400_000 * 90, endOfLifeAt: DEC_11 });
    expect(by("qwen.qwen3-iso-v1:0")).toMatchObject({ retiring: true, endOfLifeAt: Date.UTC(2027, 1, 1) });
    expect(by("qwen.qwen3-live-v1:0")).not.toHaveProperty("endOfLifeAt");
    expect(by("qwen.qwen3-live-v1:0")).not.toHaveProperty("legacyAt");
  });
  it("OpenRouter: the public list's rows are parsed (id, canonical slug, display name, its own expiration date), only for the models Rovara chose, sorted", () => {
    const list = catalogFromModels([apiModel({ id: "vendor/b-model", expiration: "2026-12-31" }), apiModel({ id: "vendor/a-model" }), apiModel({ id: "vendor/unchosen" })], Date.UTC(2026, 11, 6), { minModels: 1 });
    expect(list.ok).toBe(true);
    const entries = list.ok ? list.entries : [];
    const found = discoverOpenRouter(entries, new Set(["vendor/b-model", "vendor/a-model", "vendor/not-in-the-list"]));
    expect(found.map((m) => [m.name, m.id])).toEqual([["vendor/a-model", "vendor/a-model"], ["vendor/b-model", "vendor/b-model"]]);
    expect(found[1]).toMatchObject({ endOfLifeAt: Date.UTC(2026, 11, 31) });
    expect(found[0]).not.toHaveProperty("endOfLifeAt");
    expect(discoverOpenRouter([], new Set(["vendor/a-model"]))).toEqual([]);
  });
  it("one model is one model across sources: geography, vendor words, variants, dates and dots do not make a second one", () => {
    for (const [a, b] of [["anthropic/claude-sonnet-5.5", "claude-sonnet-5-5"], ["qwen/qwen3-coder-480b-a35b", "qwen.qwen3-coder-480b-a35b-v1:0"], ["openai/gpt-6.2-sol", "gpt-6.2-sol"], ["us.anthropic.claude-opus-5-5", "claude-opus-5-5"], ["vendor/m:free", "vendor/m"]]) expect(sameModelKey(a!), `${a} ${b}`).toBe(sameModelKey(b!));
    expect(sameModelKey("gpt-6.2-sol")).not.toBe(sameModelKey("gpt-6.1-terra"));
    const list = catalogFromModels([apiModel({ id: "openai/gpt-6.2-sol" }), apiModel({ id: "vendor/only-here" })], 1_800_000_000_000, { minModels: 1 });
    expect([...openRouterTwins(list.ok ? list.entries : [], ["gpt-6.2-sol", "claude-opus-5-5"])]).toEqual(["openai/gpt-6.2-sol"]);
  });
});
