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
const invokeOk = { content: [{ type: "tool_use", name: "probe_ok", input: { ok: true } }], stop_reason: "tool_use", usage: { input_tokens: 80, output_tokens: 30 } };
const converseOk = { output: { message: { content: [{ reasoningContent: { redactedContent: "AAAA" } }, { toolUse: { name: "probe_ok", toolUseId: "t", input: {} } }] } }, stopReason: "tool_use", usage: { inputTokens: 80, outputTokens: 40 } };

function rig(over: { http?: JsonFetch; prices?: (p: string, m: string) => unknown; previous?: CatalogSnapshot; requests?: CatalogRequest[]; capLeft?: number } = {}) {
  const sent: Array<{ url: string; method: string; body?: string }> = [];
  const saved: CatalogSnapshot[] = []; const logs: Array<Record<string, unknown>> = []; const done: CatalogRequest[] = [];
  let stored = over.previous; let capLeft = over.capLeft ?? 1_000_000;
  const http: JsonFetch = over.http ?? (async (r) => {
    sent.push({ url: r.url, method: r.method, ...(r.body === undefined ? {} : { body: r.body.toString() }) });
    if (r.url.includes("/foundation-models")) return { status: 200, json: bedrockModels };
    if (r.url.includes("/inference-profiles")) return { status: 200, json: bedrockProfiles };
    return { status: 200, json: r.url.includes("/invoke") ? invokeOk : converseOk };
  });
  const ports: CatalogJobPorts = {
    stores: { rovara: { load: async () => stored, save: async (s, v) => { if ((stored?.version ?? 0) !== v) return false; stored = s; saved.push(s); return true; } }, openai: { load: async () => undefined, save: async () => true }, anthropic: { load: async () => undefined, save: async () => true }, openrouter: { load: async () => undefined, save: async () => true } },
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
    // Only GETs for discovery and one POST per probe: nothing spent on discovery, nothing probed twice; the seed is probed like the two new models.
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(3);
    expect(r.sent.filter((s) => s.method === "GET").every((s) => /foundation-models|inference-profiles/u.test(s.url))).toBe(true);
    // The seed (claude-opus-5-5) is probed like any model, but Bedrock's list in this fixture does not show it: it is missing, so it is not offered; the two listed models are.
    expect(r.logs.find((l) => l.event === CATALOG_LOG.run)).toMatchObject({ source: "rovara", discovered: 2, probed: 3, passed: 3, offered: 2 });
    // The next run changes nothing about probes.
    r.sent.length = 0;
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST")).toHaveLength(0);
  });
  it("OpenAI: a discovered GPT-6 model is probed on /v1/responses and offered (seeds are probed too, once each); an older model on /v1/chat/completions (the agent route's own choice, so a Responses-only model is no longer failed on Chat Completions)", async () => {
    const posted: string[] = [];
    const byModel = new Map<string, string[]>();
    const http: JsonFetch = async (r) => {
      if (r.method === "GET") return { status: 200, json: { data: [{ id: "gpt-6.2-astra" }, { id: "gpt-5.4" }] } };
      posted.push(new URL(r.url).pathname);
      const model = String((JSON.parse(r.body!.toString()) as { model?: unknown }).model);
      byModel.set(model, [...(byModel.get(model) ?? []), new URL(r.url).pathname]);
      return r.url.endsWith("/v1/responses")
        ? { status: 200, json: { status: "completed", output: [{ type: "reasoning" }, { type: "function_call", name: "probe_ok", arguments: "{}" }], usage: { input_tokens: 80, output_tokens: 40 } } }
        : { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_ok" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 80, completion_tokens: 40 } } };
    };
    const r = rig({ http, prices: () => row });
    r.ports.keys = { openai: async () => "fixture-credential" };
    r.config.sources = ["openai"] as CatalogSource[];
    expect(await runCatalogJob(r.config, r.ports)).toBe(1);
    expect(byModel.get("gpt-6.2-astra")).toEqual(["/v1/responses"]);
    expect(byModel.get("gpt-5.4")).toEqual(["/v1/chat/completions"]);
    // Every model of the catalog is probed exactly once (the seeds included: a seed is offered while it waits and held back only when its probe fails).
    expect(posted).toHaveLength(byModel.size);
    expect([...byModel.values()].every((paths) => paths.length === 1)).toBe(true);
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
    expect(r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed)).toMatchObject({ source: "rovara", reason: "provider_error", detail: "http 500" });
    expect(r.stored()!.models.map((m) => m.name)).toEqual(first.stored()!.models.map((m) => m.name));
    expect(JSON.stringify(r.logs.filter((l) => l.event === CATALOG_LOG.discoveryFailed))).not.toMatch(/ergo|qwen/u);
  });
  // The failure line says why, in fixed words and a detail of fixed shape (beta, 2026-12-06: the line named only the source, and the cause was a permissions boundary that refused the list).
  it("a failed discovery names a reason word and a short detail, and never the provider's text or a key", async () => {
    const reasons = async (http: JsonFetch) => {
      const r = rig({ http }); await runCatalogJob(r.config, r.ports);
      return r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed);
    };
    const refused = { status: 403, json: { message: "User: arn:aws:sts::111111111111:assumed-role/Task/secret-session-name is not authorized to perform: bedrock:ListFoundationModels" } };
    expect(await reasons(async () => refused)).toEqual({ event: CATALOG_LOG.discoveryFailed, source: "rovara", reason: "access_denied", detail: "http 403" });
    expect(await reasons(async () => ({ status: 429, json: {} }))).toMatchObject({ reason: "throttled", detail: "http 429" });
    expect(await reasons(async () => ({ status: 404, json: {} }))).toMatchObject({ reason: "refused", detail: "http 404" });
    expect(await reasons(async () => { throw Object.assign(new Error("fetch failed with a secret url"), { cause: { code: "ECONNREFUSED" } }); })).toMatchObject({ reason: "network", detail: "ECONNREFUSED" });
    expect(await reasons(async () => { throw Object.assign(new Error("took too long"), { name: "TimeoutError" }); })).toMatchObject({ reason: "timeout", detail: "TimeoutError" });
    expect(await reasons(async () => { throw new Error("arn:aws:sts::111111111111:assumed-role/x/y AKIDEXAMPLE"); })).toMatchObject({ reason: "unknown", detail: "Error" });
    expect(await reasons(async (q) => (q.url.includes("/inference-profiles") ? { status: 200, json: { nope: true } } : { status: 200, json: bedrockModels }))).toMatchObject({ reason: "bad_answer", detail: "shape" });
    for (const line of [await reasons(async () => refused), await reasons(async () => { throw Object.assign(new Error("AKIDEXAMPLE test-secret-not-real"), { cause: { code: "ETIMEDOUT" } }); })]) expect(JSON.stringify(line)).not.toMatch(/arn:|secret|AKID|ListFoundationModels/u);
  });
  it("a provider with no discovery key is cleanly skipped and reported as skipped (never a failure), and nothing is listed, probed or saved for it", async () => {
    for (const source of ["openai", "anthropic"] as const) {
      const r = rig(); r.config.sources = [source] as never;
      await runCatalogJob(r.config, r.ports);
      expect(r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed)).toBeUndefined();
      expect(r.logs.find((l) => l.event === CATALOG_LOG.skipped)).toMatchObject({ source, reason: "no_key" });
      expect(r.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ source, status: "skipped", reason: "no_key" });
      expect(r.sent).toEqual([]);
      expect(r.saved).toEqual([]);
    }
  });
  it("an empty list is not believed over a catalog that has models", async () => {
    const first = rig(); await runCatalogJob(first.config, first.ports);
    const r = rig({ previous: first.stored()!, http: async (q) => ({ status: 200, json: q.url.includes("foundation") ? { modelSummaries: [] } : { inferenceProfileSummaries: [] } }) });
    await runCatalogJob(r.config, r.ports);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed)).toMatchObject({ reason: "empty_list" });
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
      expect(posts(first)).toBe(3);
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
    for (const post of r.sent.filter((s) => s.method === "POST" && s.url.includes("/converse"))) expect(JSON.parse(post.body!)).toMatchObject({ inferenceConfig: { maxTokens: 512 } });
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

// Seeds are probed (beta, 2026-12-06: Haiku 5.5 was offered as a seed and could not run): a seed stays offered while it waits for its check, a probe that fails takes it off, and the failure is read from the daily line.
describe("seeds are probed, and a failed probe is in the daily operator line", () => {
  const invokeFails = { content: [{ type: "text", text: "no tool" }], stop_reason: "end_turn", usage: { input_tokens: 80, output_tokens: 5 } };
  const failingSeedHttp = (sent: unknown[]): JsonFetch => async (q) => {
    sent.push(q.url);
    if (q.url.includes("/foundation-models")) return { status: 200, json: bedrockModels };
    if (q.url.includes("/inference-profiles")) return { status: 200, json: bedrockProfiles };
    return { status: 200, json: q.url.includes("/invoke") ? invokeFails : converseOk };
  };
  it("a seed whose probe fails is failed, not offered, and named with its reason in the daily line", async () => {
    const r = rig({ http: failingSeedHttp([]) });
    await runCatalogJob(r.config, r.ports);
    const seed = r.saved[0]!.models.find((m) => m.name === "claude-opus-5-5")!;
    expect(modelState(seed, undefined)).toBe("failed");
    expect(r.logs.find((l) => l.event === CATALOG_LOG.run)).toMatchObject({ failed: 1, offered: 2 });
    expect(r.logs.find((l) => l.event === CATALOG_LOG.daily)).toEqual({
      event: CATALOG_LOG.daily, status: "ran", source: "rovara", probing: "on", baseline: "ok", new: 3, failed: 1, gone: 0, waiting: 0, retiring: 0, retired: 0, retiringNames: "",
      newNames: "qwen.qwen3-new-v1:0,us.amazon.ergo-1.0,claude-opus-5-5", failedNames: "claude-opus-5-5:no_tool_call", goneNames: "",
    });
  });
  it("the next day's line still lists the failed model (it is not silent), and names what went gone", async () => {
    const first = rig({ http: failingSeedHttp([]) });
    await runCatalogJob(first.config, first.ports);
    const again = rig({ previous: first.stored()!, http: async (q) => (q.url.includes("/foundation-models") ? { status: 200, json: { modelSummaries: [bedrockModels.modelSummaries[0]] } } : q.url.includes("/inference-profiles") ? { status: 200, json: bedrockProfiles } : { status: 200, json: converseOk }) });
    await runCatalogJob(again.config, again.ports);
    expect(again.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ new: 0, failed: 1, failedNames: "claude-opus-5-5:no_tool_call", gone: 1, goneNames: "qwen.qwen3-new-v1:0" });
    // A third day with nothing new reports no gone again (it is told once) but still the failure.
    const third = rig({ previous: again.stored()!, http: async (q) => (q.url.includes("/foundation-models") ? { status: 200, json: { modelSummaries: [bedrockModels.modelSummaries[0]] } } : q.url.includes("/inference-profiles") ? { status: 200, json: bedrockProfiles } : { status: 200, json: converseOk }) });
    await runCatalogJob(third.config, third.ports);
    expect(third.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ new: 0, failed: 1, gone: 0 });
  });
  it("a failed discovery still writes the daily line from the catalog that stands", async () => {
    const first = rig({ http: failingSeedHttp([]) });
    await runCatalogJob(first.config, first.ports);
    const r = rig({ previous: first.stored()!, http: async () => ({ status: 403, json: {} }) });
    await runCatalogJob(r.config, r.ports);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed)).toMatchObject({ reason: "access_denied" });
    expect(r.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ failed: 1 });
  });
  it("a seed whose probe is throttled (429) stays waiting and offered, nothing recorded, and is tried again next run", async () => {
    const http: JsonFetch = async (q) => (q.url.includes("/foundation-models") ? { status: 200, json: bedrockModels } : q.url.includes("/inference-profiles") ? { status: 200, json: bedrockProfiles } : q.url.includes("/invoke") ? { status: 429, json: {} } : { status: 200, json: converseOk });
    const r = rig({ http });
    await runCatalogJob(r.config, r.ports);
    const seed = r.saved[0]!.models.find((m) => m.name === "claude-opus-5-5")!;
    expect(seed.probe).toBeUndefined();
    expect(modelState(seed, undefined)).toBe("offered");
    expect(r.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ failed: 0, waiting: 1 });
    const posts: string[] = [];
    const again = rig({ previous: r.stored()!, http: async (q) => { if (q.method === "POST") posts.push(q.url); return http(q); } });
    await runCatalogJob(again.config, again.ports);
    // One try per run for the waiting seed only (the two models that passed are not probed again).
    expect(posts).toHaveLength(1);
  });
  it("a seed the provider does not list is probed (offered only if it passes)", async () => {
    const r = rig();
    await runCatalogJob(r.config, r.ports);
    const seed = r.saved[0]!.models.find((m) => m.name === "claude-opus-5-5")!;
    expect(seed.goneAt).toBe(T);
    expect(seed.probe).toMatchObject({ passed: true });
    expect(modelState(seed, undefined)).toBe("offered");
  });
});
