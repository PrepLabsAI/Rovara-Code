import { describe, expect, it } from "vitest";
import { discoverAnthropic, discoverBedrock, discoverOpenAi, bedrockClaudeName, withoutDatedTwins, ROVARA_AI_ALLOWED_PROVIDERS } from "../../packages/model-gateway/src/model-catalog-discovery.js";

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
  it("names exactly the providers the CDK grants", () => { expect([...ROVARA_AI_ALLOWED_PROVIDERS].sort()).toEqual(["amazon", "anthropic", "deepseek", "minimax", "mistral", "moonshot", "moonshotai", "openai", "qwen", "zai"]); });
});

describe("OpenAI and Anthropic discovery", () => {
  it("keeps the chat families and drops audio, image, search, embedding, codex, snapshots and the rest", () => {
    const data = ["gpt-5", "gpt-5-mini", "gpt-5-2025-08-07", "o3", "o4-mini", "gpt-4o-audio-preview", "gpt-image-1", "gpt-4o-mini-search-preview", "text-embedding-3-large", "whisper-1", "dall-e-3", "gpt-5-codex", "omni-moderation-latest", "gpt-realtime", "tts-1", "davinci-002", "gpt-4-0613"].map((id, i) => ({ id, created: 1000 + i }));
    expect(discoverOpenAi({ data }).map((m) => m.id)).toEqual(["gpt-5", "gpt-5-mini", "o3", "o4-mini"]);
    expect(discoverOpenAi({ data })[0]).toMatchObject({ version: "gpt-5@1000" });
    expect(discoverOpenAi("garbage")).toEqual([]);
  });
  it("keeps claude-* from Anthropic's list and drops a dated twin of an offered name", () => {
    const found = discoverAnthropic({ data: [{ id: "claude-new-9", created_at: "2026-12-01T00:00:00Z" }, { id: "claude-haiku-4-5-20251001" }, { id: "other" }] });
    expect(found.map((m) => m.id)).toEqual(["claude-haiku-4-5-20251001", "claude-new-9"]);
    expect(withoutDatedTwins(found, new Map([["claude-haiku-4-5", "claude-haiku-4-5"]])).map((m) => m.id)).toEqual(["claude-new-9"]);
  });
});
