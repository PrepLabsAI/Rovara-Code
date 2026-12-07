// Friendly model names in the gateway: discovery keeps the provider's own name (Bedrock `modelName`, a profile's `inferenceProfileName`, Anthropic `display_name`), else the prettified id; the catalog record stores it; the offered
// list sends it as `displayName` beside the unchanged id, only where the catalog is on, and Code's contract takes it.
import { describe, expect, it } from "vitest";
import { OfferedAgentModelsSchema } from "../../packages/contracts/src/agent-model-choice.js";
import { discoverAnthropic, discoverBedrock, discoverOpenAi } from "../../packages/model-gateway/src/model-catalog-discovery.js";
import { mergeDiscovery, validCatalogModel, validCatalogSnapshot, type CatalogSnapshot } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import { offeredDisplayName } from "../../packages/model-gateway/src/offered-models.js";

const fm = (modelId: string, over: Record<string, unknown> = {}) => ({ modelId, outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" }, ...over });
const profile = (id: string, over: Record<string, unknown> = {}) => ({ inferenceProfileId: id, status: "ACTIVE", type: "SYSTEM_DEFINED", ...over });

describe("discovery names every model", () => {
  const models = { modelSummaries: [
    fm("qwen.qwen3-coder-480b-a35b-v1:0", { modelName: "Qwen3 Coder 480B A35B Instruct", providerName: "Qwen" }),
    fm("zai.glm-4.7"),
    fm("amazon.ergo-1.0", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
    fm("anthropic.claude-haiku-4-5-20251001-v1:0", { inferenceTypesSupported: ["INFERENCE_PROFILE"], modelName: "Claude Haiku 4.5" }),
    fm("moonshot.kimi-k2-thinking", { modelName: "x".repeat(300) }),
  ] };
  const profiles = { inferenceProfileSummaries: [
    profile("us.amazon.ergo-1.0", { inferenceProfileName: "US Amazon Ergo 1.0" }), profile("us.anthropic.claude-haiku-4-5-20251001-v1:0", { inferenceProfileName: "US Anthropic Claude Haiku 4.5" }),
  ] };
  const byName = Object.fromEntries(discoverBedrock(models, profiles, "us-east-1").map((m) => [m.id, m.displayName]));

  it("takes the provider's own model name when it has one", () => {
    expect(byName["qwen.qwen3-coder-480b-a35b-v1:0"]).toBe("Qwen3 Coder 480B A35B Instruct");
    expect(byName["us.anthropic.claude-haiku-4-5-20251001-v1:0"]).toBe("Claude Haiku 4.5");
  });
  it("takes an inference profile's name, without its geography word, when the model has no name", () => {
    expect(byName["us.amazon.ergo-1.0"]).toBe("Amazon Ergo 1.0");
  });
  it("falls back to the prettified id when the provider gives no name, or an unusable one", () => {
    expect(byName["zai.glm-4.7"]).toBe("GLM 4.7");
    expect(byName["moonshot.kimi-k2-thinking"]).toBe("Kimi K2 Thinking");
  });
  it("names OpenAI models from the id and Anthropic models from their display_name", () => {
    expect(discoverOpenAi({ data: [{ id: "gpt-5-mini", created: 1 }] })[0]!.displayName).toBe("GPT 5 Mini");
    const found = discoverAnthropic({ data: [{ id: "claude-new-9", display_name: "Claude New 9" }, { id: "claude-opus-5-5" }] });
    expect(found.map((m) => m.displayName)).toEqual(["Claude New 9", "Claude Opus 5.5"]);
  });
});

describe("the catalog record keeps the name", () => {
  const found = [{ name: "zai.glm-4.7", id: "zai.glm-4.7", version: "zai.glm-4.7", displayName: "GLM 4.7" }];
  it("stores it when the model is discovered, keeps it when a later list gives none, and takes a corrected one", () => {
    const first = mergeDiscovery(undefined, "rovara", found, new Map(), 1);
    expect(first.models[0]!.displayName).toBe("GLM 4.7");
    expect(validCatalogSnapshot(first)).toBe(true);
    const kept = mergeDiscovery(first, "rovara", [{ name: "zai.glm-4.7", id: "zai.glm-4.7", version: "zai.glm-4.7" }], new Map(), 2);
    expect(kept.models[0]!.displayName).toBe("GLM 4.7");
    const fixed = mergeDiscovery(kept, "rovara", [{ ...found[0]!, displayName: "Z.AI GLM 4.7" }], new Map(), 3);
    expect(fixed.models[0]!.displayName).toBe("Z.AI GLM 4.7");
  });
  it("reads a record stored before names existed (none), and refuses a name that is not one line of 1 to 100 characters", () => {
    const record = mergeDiscovery(undefined, "rovara", [{ name: "a.b", id: "a.b", version: "a.b" }], new Map(), 1).models[0]!;
    expect(record.displayName).toBeUndefined();
    expect(validCatalogModel(record)).toBe(true);
    for (const bad of ["", "x".repeat(101), "two\nlines"]) expect(validCatalogModel({ ...record, displayName: bad })).toBe(false);
  });
});

describe("the offered name of a model", () => {
  const snapshot = (source: "rovara" | "anthropic", displayName: string, name: string): CatalogSnapshot => ({ version: 1, source, savedAt: 1, models: [{ name, id: name, version: name, displayName, origin: "discovered", discoveredAt: 1, seenAt: 1 }] });
  const live = (...snapshots: CatalogSnapshot[]) => new CatalogLive({
    catalog: { rovara: { load: async () => snapshots.find((s) => s.source === "rovara") }, openai: { load: async () => undefined }, anthropic: { load: async () => snapshots.find((s) => s.source === "anthropic") }, openrouter: { load: async () => undefined } },
    overlay: { overlay: async () => ({ version: 0, entries: {} }) },
  });
  it("is the catalog's stored name, OpenRouter's own name for its models, else the prettified id", async () => {
    const view = live(snapshot("rovara", "Qwen3 Coder", "qwen.qwen3-coder-480b-a35b-v1:0"), snapshot("anthropic", "Claude Haiku Four Point Five", "claude-haiku-4-5"));
    await view.reload();
    expect(offeredDisplayName(view, undefined, "qwen.qwen3-coder-480b-a35b-v1:0", "rovara")).toBe("Qwen3 Coder");
    expect(offeredDisplayName(view, undefined, "zai.glm-4.7", "rovara")).toBe("GLM 4.7");
    expect(offeredDisplayName(view, undefined, "claude-haiku-4-5", "anthropic_key")).toBe("Claude Haiku Four Point Five");
    expect(offeredDisplayName(view, undefined, "claude-haiku-4-5", undefined)).toBe("Claude Haiku Four Point Five");
    expect(offeredDisplayName(view, { entry: () => ({ name: "Google: Gemini 2.5 Pro" }) as never }, "google/gemini-2.5-pro", "openrouter_key")).toBe("Google: Gemini 2.5 Pro");
    expect(offeredDisplayName(view, { entry: () => undefined }, "google/gemini-2.5-pro", "openrouter_key")).toBe("Gemini 2.5 Pro");
  });
  it("names nothing while no catalog has been read (a gateway without the catalog answers exactly as before)", () => {
    expect(offeredDisplayName(live(), undefined, "zai.glm-4.7", "rovara")).toBeUndefined();
  });
  it("is a member of Code's offered list contract, beside the unchanged id", () => {
    const body = { version: 1, models: [{ model: "zai.glm-4.7", displayName: "GLM 4.7" }, { model: "claude-haiku-4-5" }] };
    expect(OfferedAgentModelsSchema.safeParse(body).success).toBe(true);
    expect(OfferedAgentModelsSchema.safeParse({ version: 1, models: [{ model: "zai.glm-4.7", displayName: "" }] }).success).toBe(false);
  });
});
