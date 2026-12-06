import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { CATALOG_LOG, runCatalogJob, type CatalogJobConfig, type CatalogJobPorts } from "../../packages/model-gateway/src/model-catalog-job.js";
import { modelState, type CatalogSnapshot, type CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import type { JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { PROBE_DAILY_CAP_MICROS_DEFAULT, PROBE_MAX_COST_MICROS, PROBE_MAX_OUTPUT_TOKENS } from "../../packages/model-gateway/src/model-catalog-probe.js";
import type { CatalogRequest } from "../../packages/model-gateway/src/model-catalog-store.js";
beforeAll(denyNetwork);

const T = 1_800_000_000_000;
const row = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: { source: "litellm", fetchedAt: T } };
const CREDS = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" });
const bedrockModels = { modelSummaries: [
  { modelId: "amazon.ergo-1.0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["INFERENCE_PROFILE"], modelLifecycle: { status: "ACTIVE" } },
  { modelId: "qwen.qwen3-new-v1:0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } },
] };
const bedrockProfiles = { inferenceProfileSummaries: [{ inferenceProfileId: "us.amazon.ergo-1.0", status: "ACTIVE", type: "SYSTEM_DEFINED" }] };
const converseOk = { output: { message: { content: [{ reasoningContent: { redactedContent: "AAAA" } }, { toolUse: { name: "probe_ok", toolUseId: "t", input: {} } }] } }, stopReason: "tool_use", usage: { inputTokens: 80, outputTokens: 40 } };

function rig(over: { http?: JsonFetch; prices?: (p: string, m: string) => unknown; previous?: CatalogSnapshot; requests?: CatalogRequest[]; capLeft?: number } = {}) {
  const sent: Array<{ url: string; method: string; body?: string }> = [];
  const saved: CatalogSnapshot[] = []; const logs: Array<Record<string, unknown>> = []; const done: CatalogRequest[] = [];
  let stored = over.previous; let capLeft = over.capLeft ?? 1_000_000;
  const http: JsonFetch = over.http ?? (async (r) => {
    sent.push({ url: r.url, method: r.method, ...(r.body === undefined ? {} : { body: r.body.toString() }) });
    if (r.url.includes("/foundation-models")) return { status: 200, json: bedrockModels };
    if (r.url.includes("/inference-profiles")) return { status: 200, json: bedrockProfiles };
    return { status: 200, json: converseOk };
  });
  const ports: CatalogJobPorts = {
    stores: { rovara: { load: async () => stored, save: async (s, v) => { if ((stored?.version ?? 0) !== v) return false; stored = s; saved.push(s); return true; } }, openai: { load: async () => undefined, save: async () => true }, anthropic: { load: async () => undefined, save: async () => true } },
    requests: { pending: async () => over.requests ?? [], done: async (r) => { done.push(r); } },
    spend: { reserve: async (m) => { if (m > capLeft) return false; capLeft -= m; return true; }, settle: async (d) => { capLeft -= d; } },
    prices: { priceFor: over.prices ?? ((p) => (p === "bedrock" ? row : undefined)) },
    http, credentials: CREDS, keys: {}, now: () => T, log: (l) => { logs.push(l); },
  };
  const config: CatalogJobConfig = { sources: ["rovara"] as CatalogSource[], region: "us-east-1", rovaraSeeds: new Map([["claude-opus-5-5", "us.anthropic.claude-opus-5-5"]]) };
  return { ports, config, sent, saved, logs, done, stored: () => stored };
}

describe("the catalog job end to end, with fakes", () => {
  it("discovers, prices from the snapshot, probes each new priced model once, and offers it", async () => {
    const r = rig();
    expect(await runCatalogJob(r.config, r.ports)).toBe(1);
    const models = r.saved[0]!.models;
    expect(models.map((m) => [m.name, m.origin, modelState(m, undefined)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([["claude-opus-5-5", "seed", "offered"], ["qwen.qwen3-new-v1:0", "discovered", "offered"], ["us.amazon.ergo-1.0", "discovered", "offered"]]);
    expect(models.find((m) => m.name === "us.amazon.ergo-1.0")?.probe).toMatchObject({ passed: true, reasoning: "redacted", by: "auto" });
    // Only GETs for discovery and one POST per probe: nothing spent on discovery, nothing probed twice, no seed probed.
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(2);
    expect(r.sent.filter((s) => s.method === "GET").every((s) => /foundation-models|inference-profiles/u.test(s.url))).toBe(true);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.run)).toMatchObject({ source: "rovara", discovered: 2, probed: 2, passed: 2 });
    // The next run changes nothing about probes.
    r.sent.length = 0;
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
  });
  it("OpenAI: a discovered GPT-6 model (not a seed: seeds are not probed) is probed on /v1/responses and offered; an older model on /v1/chat/completions (the agent route's own choice, so a Responses-only model is no longer failed on Chat Completions)", async () => {
    const posted: string[] = [];
    const http: JsonFetch = async (r) => {
      if (r.method === "GET") return { status: 200, json: { data: [{ id: "gpt-6.2-astra" }, { id: "gpt-5.4" }] } };
      posted.push(new URL(r.url).pathname);
      return r.url.endsWith("/v1/responses")
        ? { status: 200, json: { status: "completed", output: [{ type: "reasoning" }, { type: "function_call", name: "probe_ok", arguments: "{}" }], usage: { input_tokens: 80, output_tokens: 40 } } }
        : { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_ok" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 80, completion_tokens: 40 } } };
    };
    const r = rig({ http, prices: () => row });
    r.ports.keys = { openai: async () => "fixture-credential" };
    r.config.sources = ["openai"] as CatalogSource[];
    expect(await runCatalogJob(r.config, r.ports)).toBe(1);
    expect(posted.sort()).toEqual(["/v1/chat/completions", "/v1/responses"]);
  });
  it("an unpriced model is discovered but not probed and not offered (no spend, no guess)", async () => {
    const r = rig({ prices: () => undefined });
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
    expect(r.saved[0]!.models.filter((m) => m.origin === "discovered").map((m) => modelState(m, undefined))).toEqual(["discovered", "discovered"]);
  });
  it("a failed list changes nothing: the last good catalog is kept and a fixed-word log line is written", async () => {
    const first = rig(); await runCatalogJob(first.config, first.ports);
    const r = rig({ previous: first.stored()!, http: async () => ({ status: 500, json: {} }) });
    await runCatalogJob(r.config, r.ports);
    expect(r.logs.some((l) => l.event === CATALOG_LOG.discoveryFailed)).toBe(true);
    expect(r.stored()!.models.map((m) => m.name)).toEqual(first.stored()!.models.map((m) => m.name));
    expect(JSON.stringify(r.logs)).not.toMatch(/ergo|qwen/u);
  });
  it("an empty list is not believed over a catalog that has models", async () => {
    const first = rig(); await runCatalogJob(first.config, first.ports);
    const r = rig({ previous: first.stored()!, http: async (q) => ({ status: 200, json: q.url.includes("foundation") ? { modelSummaries: [] } : { inferenceProfileSummaries: [] } }) });
    await runCatalogJob(r.config, r.ports);
    expect(r.logs.some((l) => l.event === CATALOG_LOG.discoveryFailed)).toBe(true);
    expect(r.stored()!.models.filter((m) => m.origin === "discovered" && m.goneAt !== undefined)).toEqual([]);
  });
  it("an operator's probe request forces a re-probe and is stamped done; a provider with no key and no Bedrock does not stop the rest", async () => {
    const first = rig(); await runCatalogJob(first.config, first.ports);
    const request: CatalogRequest = { id: "r1", at: T, kind: "probe", source: "rovara", name: "us.amazon.ergo-1.0", reason: "again", actor: "arn:aws:sts::111111111111:assumed-role/Op/me" } as never;
    const r = rig({ previous: first.stored()!, requests: [request, { ...request, id: "r2", source: "openai" } as never] });
    r.config.sources = ["openai", "rovara"] as never;
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(1);
    expect(r.stored()!.models.find((m) => m.name === "us.amazon.ergo-1.0")?.probe).toMatchObject({ by: "operator" });
    expect(r.done.map((d) => (d as unknown as { id: string }).id)).toEqual(["r1"]);
  });
  it("the day's cap leaves models for tomorrow, unprobed and not offered", async () => {
    const r = rig({ capLeft: 1 });
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
    expect(r.saved[0]!.models.filter((m) => m.origin === "discovered").every((m) => m.probe === undefined)).toBe(true);
  });
  it("a lost save race is logged and nothing is stamped done", async () => {
    const r = rig();
    const ports = { ...r.ports, stores: { ...r.ports.stores, rovara: { load: async () => undefined, save: async () => false } } } as CatalogJobPorts;
    expect(await runCatalogJob(r.config, { ...ports, requests: { pending: async () => [{ id: "x", at: T, kind: "discover", source: "rovara" } as never], done: async (d) => { r.done.push(d); } } })).toBe(0);
    expect(r.logs.some((l) => l.event === CATALOG_LOG.saveFailed)).toBe(true);
    expect(r.done).toEqual([]);
  });
});

// The probe is Rovara's own spend, once per model version, and never a loop: however often the job runs, a model that was probed (passed OR failed) is not sent again, a model nobody could reach costs
// nothing, and the day's cap bounds the rest.
describe("the probe cannot run in a loop", () => {
  const posts = (r: ReturnType<typeof rig>) => r.sent.filter((s) => s.method === "POST").length;
  it("five more runs after a passed probe, or after a failed one, send nothing: each model was sent once in all", async () => {
    const noTool = { output: { message: { content: [{ text: "no tool" }] } }, stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 10 } };
    for (const answer of [converseOk, noTool]) {
      const http: JsonFetch = async (q) => (q.url.includes("/foundation-models") ? { status: 200, json: bedrockModels } : q.url.includes("/inference-profiles") ? { status: 200, json: bedrockProfiles } : { status: 200, json: answer });
      const first = rig({ http: async (q) => { first.sent.push({ url: q.url, method: q.method }); return http(q); } });
      await runCatalogJob(first.config, first.ports);
      expect(posts(first)).toBe(2);
      let previous = first.stored()!;
      for (let run = 0; run < 5; run++) {
        const again = rig({ previous, http: async (q) => { again.sent.push({ url: q.url, method: q.method }); return http(q); } });
        await runCatalogJob(again.config, again.ports);
        expect(posts(again)).toBe(0);
        previous = again.stored()!;
      }
    }
  });
  it("the probe is capped in tokens and cost, and is paid from Rovara's own spend row, never a company's", async () => {
    const r = rig();
    await runCatalogJob(r.config, r.ports);
    for (const post of r.sent.filter((s) => s.method === "POST")) expect(JSON.parse(post.body!)).toMatchObject({ inferenceConfig: { maxTokens: 512 } });
    expect(PROBE_MAX_OUTPUT_TOKENS).toBe(512);
    expect(PROBE_MAX_COST_MICROS).toBeLessThanOrEqual(250_000);
    expect(PROBE_DAILY_CAP_MICROS_DEFAULT).toBeLessThanOrEqual(2_000_000);
  });
});

describe("the probe never spends on a model without an exact price (Opus review)", () => {
  it("an estimated or operator-review row is not a price: nothing probed, nothing offered", async () => {
    for (const unexact of [{ ...row, estimated: true }, { ...row, operatorReview: true }]) {
      const r = rig({ prices: () => unexact });
      await runCatalogJob(r.config, r.ports);
      expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
      expect(r.saved[0]!.models.filter((m) => m.origin === "discovered").every((m) => m.price === undefined && modelState(m, undefined) === "discovered")).toBe(true);
    }
  });
  it("an operator's probe request for an unpriced model sends nothing", async () => {
    const request = { id: "r1", at: T, kind: "probe", source: "rovara", name: "us.amazon.ergo-1.0", reason: "again", actor: "arn:aws:sts::111111111111:assumed-role/Op/me" } as unknown as CatalogRequest;
    const r = rig({ prices: () => undefined, requests: [request] });
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
  });
});
