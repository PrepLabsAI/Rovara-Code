// The first production run of the live catalog: a model never called in this account, a list that comes back empty or short, and a quota row of a model whose name is the front of another's.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { accessMissing, checkAccess, quotaMissing } from "../../packages/model-gateway/src/model-catalog-access.js";
import { mergeDiscovery, modelState, type CatalogModel, type CatalogSnapshot, type CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { CATALOG_LOG, runCatalogJob, type CatalogJobConfig, type CatalogJobPorts } from "../../packages/model-gateway/src/model-catalog-job.js";
import { probeDue } from "../../packages/model-gateway/src/model-catalog-probe.js";
import type { JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { RELEASE_MODEL_REGISTER } from "../../packages/contracts/src/release-model-register.js";
beforeAll(denyNetwork);

const T = 1_800_000_000_000;
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
const sonnet: CatalogModel = { name: "claude-sonnet-5-5", id: "us.anthropic.claude-sonnet-5-5", version: "us.anthropic.claude-sonnet-5-5", origin: "seed", discoveredAt: T, seenAt: T, displayName: "Claude Sonnet 5.5" };

describe("a model never called in this account is still probed and offered", () => {
  it("the agreement word never decides: a Marketplace model subscribes on its first call, so NOT_AVAILABLE and PENDING are no verdict", async () => {
    for (const agreement of ["NOT_AVAILABLE", "PENDING", "ERROR"]) {
      expect(accessMissing({ agreement, authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" }), agreement).toBe(false);
    }
    const run = await checkAccess([sonnet], { availability: async () => ({ agreement: "NOT_AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" }), quotas: async () => [] }, T);
    const m = run.models[0]!;
    expect(m.access).toBeUndefined();
    expect(modelState(m, undefined, T, "rovara")).toBe("offered");
    expect(probeDue({ ...m, price, probe: undefined }, undefined, T)).toBe(true);
  });
  it("an operator's probe request is answered even for a model with an access verdict", () => {
    const blocked = { ...sonnet, price, access: { state: "no_quota" as const, at: T } };
    expect(probeDue(blocked, undefined, T)).toBe(false);
    expect(probeDue(blocked, new Set([blocked.name]), T)).toBe(true);
  });
});

describe("the catalog never takes a step's default away", () => {
  it("an empty first discovery leaves every policy default offered (the other seeds wait for a list that shows them)", () => {
    const seeds = new Map(RELEASE_MODEL_REGISTER.models.map((m) => [m.id, m.bedrockId]));
    const snap = mergeDiscovery(undefined, "rovara", [], seeds, T);
    for (const step of Object.values(RELEASE_MODEL_REGISTER.defaults)) expect(modelState(snap.models.find((m) => m.name === step)!, undefined, T, "rovara"), step).toBe("offered");
    expect(modelState(snap.models.find((m) => m.name === "zai.glm-5")!, undefined, T, "rovara")).toBe("missing");
  });

  const CREDS = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" });
  const row = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: { source: "litellm", fetchedAt: T } };
  function rig(listed: unknown[], previous?: CatalogSnapshot) {
    const saved: CatalogSnapshot[] = []; const logs: Array<Record<string, unknown>> = []; let stored = previous;
    const http: JsonFetch = async (r) => (r.url.includes("/foundation-models") ? { status: 200, json: { modelSummaries: listed } } : r.url.includes("/inference-profiles") ? { status: 200, json: { inferenceProfileSummaries: [] } } : { status: 200, json: { content: [{ type: "tool_use", name: "probe_ok", input: { ok: true } }], stop_reason: "tool_use", usage: { input_tokens: 80, output_tokens: 30 } } });
    const ports: CatalogJobPorts = {
      stores: { rovara: { load: async () => stored, save: async (s, v) => { if ((stored?.version ?? 0) !== v) return false; stored = s; saved.push(s); return true; } }, openai: { load: async () => undefined, save: async () => true }, anthropic: { load: async () => undefined, save: async () => true }, openrouter: { load: async () => undefined, save: async () => true } },
      requests: { pending: async () => [], done: async () => undefined }, spend: { reserve: async () => true, settle: async () => undefined },
      prices: { priceFor: (p) => (p === "bedrock" ? row : undefined) }, http, credentials: CREDS, keys: {}, now: () => T, log: (l) => { logs.push(l); },
    };
    const config: CatalogJobConfig = { sources: ["rovara"] as CatalogSource[], region: "us-east-1", rovaraSeeds: new Map([["zai.glm-5", "zai.glm-5"], ["claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5"]]) };
    return { ports, config, saved, logs };
  }
  it("a first run that comes back empty still saves the defaults as offered", async () => {
    const r = rig([]);
    await runCatalogJob(r.config, r.ports);
    const saved = r.saved[0]!;
    expect(modelState(saved.models.find((m) => m.name === "claude-sonnet-5-5")!, undefined, T, "rovara")).toBe("offered");
  });
  it("a run that would offer nothing where the last one offered models keeps the previous catalog and says so", async () => {
    const offered: CatalogModel = { name: "zai.glm-5", id: "zai.glm-5", version: "zai.glm-5", origin: "discovered", discoveredAt: T, seenAt: T, price, probe: { version: "zai.glm-5", at: T, passed: true, by: "auto", inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" } };
    const previous: CatalogSnapshot = { version: 4, source: "rovara", savedAt: T - 1, models: [offered] };
    // The list comes back with one model nothing prices or probes, and the discovered model is gone: nothing would be offered.
    const r = rig([{ modelId: "qwen.new-v1:0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } }], previous);
    r.config.rovaraSeeds = new Map();
    expect(await runCatalogJob(r.config, r.ports)).toBe(0);
    expect(r.saved).toHaveLength(0);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.nothingOffered)).toMatchObject({ source: "rovara", reason: "kept_previous" });
  });
});

describe("a quota row belongs to the model whose whole name it ends in", () => {
  it("Kimi K2 is not the model of a Kimi K2 Thinking row, and the model's own row still counts", () => {
    const rows = [{ name: "On-demand model inference tokens per minute for Kimi K2 Thinking", value: 0 }];
    expect(quotaMissing({ displayName: "Kimi K2" }, rows)).toBe(false);
    expect(quotaMissing({ displayName: "Kimi K2 Thinking" }, rows)).toBe(true);
    expect(quotaMissing({ displayName: "Kimi K2" }, [...rows, { name: "On-demand model inference tokens per minute for Kimi K2", value: 0 }])).toBe(true);
    expect(quotaMissing({ displayName: "Kimi K2" }, [{ name: "Tokens per minute for Kimi K2 V1 extra", value: 0 }])).toBe(false);
  });
});
