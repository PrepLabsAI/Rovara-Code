// The models Rovara AI offers come from the live Bedrock catalog on every environment, with the policy deciding what is held. Here: a seed the list no longer shows is not offered, a model this account cannot call
// (no access, no quota) is not offered and its row says which, a seed with no price keeps following price-doubt.ts, and the access reads never fail the job.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { accessMissing, availabilityOf, checkAccess, foundationIdOf, quotaMissing, quotaRowsOf, type AccessPorts } from "../../packages/model-gateway/src/model-catalog-access.js";
import { catalogCheck, mergeDiscovery, modelOffered, modelState, validCatalogModel, type CatalogModel, type CatalogSnapshot, type CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { CATALOG_LOG, runCatalogJob, type CatalogJobConfig, type CatalogJobPorts } from "../../packages/model-gateway/src/model-catalog-job.js";
import { catalogDailyLine } from "../../packages/model-gateway/src/model-catalog-daily.js";
import { bedrockControl, bedrockQuotaList, jsonFetcher, type JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { describeCatalog } from "../../packages/model-gateway/src/model-catalog-operator.js";
import { probeDue } from "../../packages/model-gateway/src/model-catalog-probe.js";
import { CatalogLive } from "../../packages/model-gateway/src/model-catalog-view.js";
import { agentModelCheckFailed, rovaraUnpricedReason } from "../../packages/model-gateway/src/server.js";
import { conservativePrice, isPriceDoubt } from "../../packages/model-gateway/src/price-doubt.js";
beforeAll(denyNetwork);

const T = 1_800_000_000_000;
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
const passed = (id: string) => ({ version: id, at: T, passed: true, by: "auto" as const, inputTokens: 80, outputTokens: 30, costMicros: 1, reasoning: "none" as const });
const seed = (name: string, id = name, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id, version: id, origin: "seed", discoveredAt: T, seenAt: T, displayName: name, price, probe: passed(id), ...over });
const snap = (models: CatalogModel[]): CatalogSnapshot => ({ version: 1, source: "rovara", savedAt: T, models });

describe("a seed Bedrock's list no longer shows is not offered", () => {
  it("on Rovara's own Bedrock a gone seed is missing; on the key providers it stays offered (a saved choice keeps working)", () => {
    const gone = seed("zai.glm-5", "zai.glm-5", { goneAt: T });
    expect(modelState(gone, undefined, T, "rovara")).toBe("missing");
    expect(modelOffered(gone, undefined, T, "rovara")).toBe(false);
    expect(modelState(gone, undefined, T, "anthropic")).toBe("offered");
    expect(modelState(gone, undefined)).toBe("offered");
    expect(modelState(seed("zai.glm-5"), undefined, T, "rovara")).toBe("offered");
  });

  it("the live view holds a missing seed back: it joins the disabled set and is not in the offered list", async () => {
    const view = new CatalogLive({ catalog: { rovara: { load: async () => snap([seed("zai.glm-5", "zai.glm-5", { goneAt: T }), seed("us.amazon.ergo-1.0")]) }, openai: { load: async () => undefined }, anthropic: { load: async () => undefined }, openrouter: { load: async () => undefined } }, overlay: { overlay: async () => ({ version: 0, entries: {} }) } }, () => T);
    const disabled = view.disabled(new Set());
    await view.reload();
    expect([...disabled]).toEqual(["zai.glm-5"]);
    expect(view.status("rovara", "us.amazon.ergo-1.0")).toEqual({ state: "ok" });
  });

  it("a seed that is another name for a listed Bedrock id (a dated Claude name) is listed, not gone", () => {
    const listed = [{ name: "claude-haiku-4-5", id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", version: "us.anthropic.claude-haiku-4-5-20251001-v1:0" }];
    const seeds = new Map([["claude-haiku-4-5", "us.anthropic.claude-haiku-4-5-20251001-v1:0"], ["claude-haiku-4-5-20251001", "us.anthropic.claude-haiku-4-5-20251001-v1:0"], ["zai.glm-5", "zai.glm-5"]]);
    const first = mergeDiscovery(undefined, "rovara", listed, seeds, T);
    expect(first.models.find((m) => m.name === "claude-haiku-4-5-20251001")?.goneAt).toBeUndefined();
    expect(first.models.find((m) => m.name === "zai.glm-5")?.goneAt).toBe(T);
    // Held as gone by an earlier run, listed now: it comes back.
    const earlier: CatalogSnapshot = { ...first, models: first.models.map((m) => (m.name === "claude-haiku-4-5-20251001" ? { ...m, goneAt: T - 1, goneRuns: 3 } : m)) };
    const again = mergeDiscovery(earlier, "rovara", listed, seeds, T + 1);
    const dated = again.models.find((m) => m.name === "claude-haiku-4-5-20251001")!;
    expect(dated.goneAt).toBeUndefined();
    expect(dated.goneRuns).toBeUndefined();
  });
});

describe("a model this account cannot call is not offered, and its row says why", () => {
  const ergo = seed("us.amazon.ergo-1.0", "us.amazon.ergo-1.0", { displayName: "Amazon Ergo 1.0" });
  it("access is read from Bedrock's own words, and only a word that says so counts", () => {
    expect(accessMissing({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" })).toBe(false);
    expect(accessMissing({ agreement: "AVAILABLE", authorization: "NOT_AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" })).toBe(true);
    expect(accessMissing({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "NOT_AVAILABLE", region: "AVAILABLE" })).toBe(true);
    expect(accessMissing({ agreement: "PENDING", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" })).toBe(false);
    expect(accessMissing({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "NOT_AVAILABLE" })).toBe(true);
    expect(accessMissing({ agreement: "ERROR", authorization: null, entitlement: null, region: null })).toBe(false);
    expect(availabilityOf({ agreementAvailability: { status: "AVAILABLE", errorMessage: "provider text" }, authorizationStatus: "AUTHORIZED", entitlementAvailability: "AVAILABLE", regionAvailability: "lower case" })).toEqual({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: null });
    expect(foundationIdOf("us.anthropic.claude-opus-5-5")).toBe("anthropic.claude-opus-5-5");
    expect(foundationIdOf("qwen.qwen3-coder-480b-a35b-v1:0")).toBe("qwen.qwen3-coder-480b-a35b-v1:0");
  });

  it("a quota of zero for the model's own name is no quota; a quota with a value, no quota row, or another model's row is not", () => {
    const rows = quotaRowsOf([
      { QuotaName: "On-demand model inference tokens per minute for Amazon Ergo 1.0", Value: 0 },
      { QuotaName: "On-demand model inference requests per minute for Amazon Ergo 1.0", Value: 0 },
      { QuotaName: "Tokens per minute for Kimi K3.1", Value: 0 },
      { QuotaName: "Tokens per minute for Kimi K3", Value: 500000 },
      { QuotaName: "Model units for Amazon Ergo 1.0", Value: 0 },
      { Value: 5 },
    ]);
    expect(rows).toHaveLength(5);
    expect(quotaMissing({ displayName: "Amazon Ergo 1.0" }, rows)).toBe(true);
    expect(quotaMissing({ displayName: "Kimi K3" }, rows)).toBe(false);
    expect(quotaMissing({ displayName: "Kimi K3.1" }, rows)).toBe(true);
    expect(quotaMissing({ displayName: "Nova Pro" }, rows)).toBe(false);
    expect(quotaMissing({}, rows)).toBe(false);
    expect(quotaMissing({ displayName: "Amazon Ergo 1.0" }, [{ name: "Tokens per minute for Amazon Ergo 1.0", value: 100 }, { name: "Requests per minute for Amazon Ergo 1.0", value: 0 }])).toBe(false);
  });

  const okPorts = (over: Partial<AccessPorts> = {}): AccessPorts => ({ availability: async () => ({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" }), quotas: async () => [], ...over });

  it("checkAccess marks no access and no quota, clears them when they lift, and keeps a verdict whose read failed", async () => {
    const noAccess = await checkAccess([ergo], okPorts({ availability: async () => ({ agreement: "AVAILABLE", authorization: "NOT_AUTHORIZED", entitlement: null, region: null }) }), T);
    expect(noAccess.models[0]!.access).toEqual({ state: "no_access", at: T });
    expect(noAccess.missing).toBe(1);
    const noQuota = await checkAccess([ergo], okPorts({ quotas: async () => [{ name: "Tokens per minute for Amazon Ergo 1.0", value: 0 }] }), T);
    expect(noQuota.models[0]!.access).toEqual({ state: "no_quota", at: T });
    // The same verdict keeps its first day; a fine read takes it off.
    const later = await checkAccess(noQuota.models, okPorts({ quotas: async () => [{ name: "Tokens per minute for Amazon Ergo 1.0", value: 0 }] }), T + 5);
    expect(later.models[0]!.access).toEqual({ state: "no_quota", at: T });
    expect((await checkAccess(noQuota.models, okPorts(), T + 5)).models[0]!.access).toBeUndefined();
    // Reads that fail leave the earlier verdict standing, say so, and never throw.
    const failing = await checkAccess(noQuota.models, okPorts({ quotas: async () => { throw new Error("denied"); }, availability: async () => { throw new Error("denied"); } }), T + 5);
    expect(failing.models[0]!.access).toEqual({ state: "no_quota", at: T });
    expect(failing.unread).toBe(true);
    const fresh = await checkAccess([ergo], okPorts({ quotas: async () => { throw new Error("denied"); }, availability: async () => { throw new Error("denied"); } }), T);
    expect(fresh.models[0]!.access).toBeUndefined();
  });

  it("an unpriced discovered model and a gone model are not read (no call for a model that cannot be offered)", async () => {
    const reads: string[] = [];
    const ports = okPorts({ availability: async (id) => { reads.push(id); return { agreement: null, authorization: null, entitlement: null, region: null }; } });
    await checkAccess([{ ...ergo, origin: "discovered", price: undefined, name: "a.b", id: "a.b" }, { ...ergo, name: "c.d", id: "c.d", goneAt: T }, ergo], ports, T);
    expect(reads).toEqual(["amazon.ergo-1.0"]);
  });

  it("a model with a verdict is not offered, not probed, says no_quota or no_access on its row and in the refusal, and the daily line and operator list carry it", () => {
    const blocked = { ...ergo, access: { state: "no_quota" as const, at: T } };
    expect(validCatalogModel(blocked)).toBe(true);
    expect(validCatalogModel({ ...ergo, access: { state: "no_money", at: T } })).toBe(false);
    expect(modelState(blocked, undefined, T, "rovara")).toBe("unavailable");
    expect(modelOffered(blocked, undefined, T, "rovara")).toBe(false);
    expect(catalogCheck(blocked)).toEqual({ check: "failed", reason: "no_quota" });
    expect(probeDue({ ...blocked, probe: undefined }, undefined, T)).toBe(false);
    expect(probeDue({ ...ergo, probe: undefined }, undefined, T)).toBe(true);
    const refusal = agentModelCheckFailed("us.amazon.ergo-1.0", "no_quota", undefined);
    expect(refusal.message).toContain("no_quota");
    expect(refusal.message).toContain("no Bedrock quota");
    expect(agentModelCheckFailed("x", "no_access", undefined).message).toContain("no access");
    const line = catalogDailyLine(undefined, [blocked, seed("zai.glm-5")], T, { source: "rovara" });
    expect(line).toMatchObject({ unavailable: 1, unavailableNames: "us.amazon.ergo-1.0:no_quota", baseline: "ok" });
    expect(catalogDailyLine(undefined, [seed("zai.glm-5")], T, { source: "rovara" })).not.toHaveProperty("unavailable");
    const rows = describeCatalog([snap([blocked])], { version: 0, entries: {} }, T);
    expect(rows[0]).toMatchObject({ name: "us.amazon.ergo-1.0", state: "unavailable", access: "no_quota" });
  });

  it("the live view holds a model with a verdict back and says why on its row", async () => {
    const view = new CatalogLive({ catalog: { rovara: { load: async () => snap([{ ...ergo, access: { state: "no_quota", at: T } }, seed("zai.glm-5")]) }, openai: { load: async () => undefined }, anthropic: { load: async () => undefined }, openrouter: { load: async () => undefined } }, overlay: { overlay: async () => ({ version: 0, entries: {} }) } }, () => T);
    const disabled = view.disabled(new Set());
    await view.reload();
    expect([...disabled]).toEqual(["us.amazon.ergo-1.0"]);
    expect(view.status("rovara", "us.amazon.ergo-1.0")).toEqual({ state: "failed_check", reason: "no_quota" });
    expect(view.checkFailed("rovara", "us.amazon.ergo-1.0")).toEqual({ name: "us.amazon.ergo-1.0", reason: "no_quota" });
  });
});

describe("the catalog job reads access before it probes", () => {
  const CREDS = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" });
  const row = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: { source: "litellm", fetchedAt: T } };
  const models = { modelSummaries: [
    { modelId: "amazon.ergo-1.0", modelName: "Amazon Ergo 1.0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["INFERENCE_PROFILE"], modelLifecycle: { status: "ACTIVE" } },
    { modelId: "qwen.qwen3-new-v1:0", modelName: "Qwen3 New", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } },
  ] };
  const profiles = { inferenceProfileSummaries: [{ inferenceProfileId: "us.amazon.ergo-1.0", status: "ACTIVE", type: "SYSTEM_DEFINED" }] };
  const converseOk = { output: { message: { content: [{ toolUse: { name: "probe_ok", toolUseId: "t", input: {} } }] } }, stopReason: "tool_use", usage: { inputTokens: 80, outputTokens: 40 } };
  function rig(access: AccessPorts | undefined) {
    const sent: string[] = []; const saved: CatalogSnapshot[] = []; const logs: Array<Record<string, unknown>> = []; let stored: CatalogSnapshot | undefined;
    const http: JsonFetch = async (r) => { sent.push(`${r.method} ${r.url}`); return r.url.includes("/foundation-models") ? { status: 200, json: models } : r.url.includes("/inference-profiles") ? { status: 200, json: profiles } : { status: 200, json: converseOk }; };
    const ports: CatalogJobPorts = {
      stores: { rovara: { load: async () => stored, save: async (s, v) => { if ((stored?.version ?? 0) !== v) return false; stored = s; saved.push(s); return true; } }, openai: { load: async () => undefined, save: async () => true }, anthropic: { load: async () => undefined, save: async () => true }, openrouter: { load: async () => undefined, save: async () => true } },
      requests: { pending: async () => [], done: async () => undefined }, spend: { reserve: async () => true, settle: async () => undefined },
      prices: { priceFor: (p) => (p === "bedrock" ? row : undefined) }, http, credentials: CREDS, keys: {}, now: () => T, log: (l) => { logs.push(l); }, ...(access === undefined ? {} : { access }),
    };
    const config: CatalogJobConfig = { sources: ["rovara"] as CatalogSource[], region: "us-east-1", rovaraSeeds: new Map() };
    return { ports, config, sent, saved, logs };
  }
  it("a model with no quota is not offered, not probed and named in the daily line; the one with quota is probed and offered", async () => {
    const r = rig({ availability: async () => ({ agreement: "AVAILABLE", authorization: "AUTHORIZED", entitlement: "AVAILABLE", region: "AVAILABLE" }), quotas: async () => [{ name: "Tokens per minute for Amazon Ergo 1.0", value: 0 }] });
    await runCatalogJob(r.config, r.ports);
    const saved = r.saved[0]!.models;
    expect(saved.find((m) => m.name === "us.amazon.ergo-1.0")).toMatchObject({ access: { state: "no_quota" } });
    expect(modelOffered(saved.find((m) => m.name === "us.amazon.ergo-1.0")!, undefined, T, "rovara")).toBe(false);
    expect(modelOffered(saved.find((m) => m.name === "qwen.qwen3-new-v1:0")!, undefined, T, "rovara")).toBe(true);
    expect(r.sent.filter((s) => s.startsWith("POST"))).toHaveLength(1);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.daily)).toMatchObject({ unavailable: 1, unavailableNames: "us.amazon.ergo-1.0:no_quota" });
    expect(r.logs.find((l) => l.event === CATALOG_LOG.run)).toMatchObject({ offered: 1 });
  });
  it("reads that fail never fail the job: the catalog saves as before and one fixed line says the access could not be read", async () => {
    const r = rig({ availability: async () => { throw new Error("denied by boundary"); }, quotas: async () => { throw new Error("denied by boundary"); } });
    expect(await runCatalogJob(r.config, r.ports)).toBe(1);
    expect(r.saved[0]!.models.every((m) => m.access === undefined)).toBe(true);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.accessUnread)).toMatchObject({ source: "rovara", reason: "read_failed" });
    expect(JSON.stringify(r.logs)).not.toContain("boundary");
  });
  it("without access ports (an install that does not read them) nothing changes", async () => {
    const r = rig(undefined);
    expect(await runCatalogJob(r.config, r.ports)).toBe(1);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.accessUnread)).toBeUndefined();
  });
});

describe("the access reads are read-only calls to fixed hosts", () => {
  const CREDS = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" });
  it("availability is a signed GET on the Bedrock control host with the id encoded; quotas are a signed ListServiceQuotas for bedrock, paged", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const http: JsonFetch = async (r) => {
      calls.push({ url: r.url, method: r.method, headers: { ...r.headers }, ...(r.body === undefined ? {} : { body: r.body.toString() }) });
      if (r.url.includes("servicequotas")) return { status: 200, json: calls.length === 2 ? { Quotas: [{ QuotaName: "a", Value: 1 }], NextToken: "next" } : { Quotas: [{ QuotaName: "b", Value: 0 }] } };
      return { status: 200, json: { authorizationStatus: "AUTHORIZED" } };
    };
    const control = bedrockControl({ region: "us-east-1", credentials: CREDS, http, now: () => T });
    expect(await control.availability("qwen.qwen3-coder-480b-a35b-v1:0")).toEqual({ authorizationStatus: "AUTHORIZED" });
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://bedrock.us-east-1.amazonaws.com/foundation-model-availability/qwen.qwen3-coder-480b-a35b-v1%3A0" });
    const rows = await bedrockQuotaList({ region: "us-east-1", credentials: CREDS, http, now: () => T })();
    expect(rows).toEqual([{ QuotaName: "a", Value: 1 }, { QuotaName: "b", Value: 0 }]);
    expect(calls[1]).toMatchObject({ method: "POST", url: "https://servicequotas.us-east-1.amazonaws.com/" });
    expect(calls[1]!.headers["x-amz-target"]).toBe("ServiceQuotasV20190624.ListServiceQuotas");
    expect(JSON.parse(calls[1]!.body!)).toEqual({ ServiceCode: "bedrock", MaxResults: 100 });
    expect(JSON.parse(calls[2]!.body!)).toEqual({ ServiceCode: "bedrock", MaxResults: 100, NextToken: "next" });
    expect(calls[1]!.headers["authorization"]).toMatch(/Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/servicequotas\/aws4_request/u);
  });
  it("the catalog's fetcher allows the Service Quotas host and still refuses any other", async () => {
    const fake = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    await expect(jsonFetcher(fake)({ url: "https://servicequotas.us-east-1.amazonaws.com/", method: "POST", headers: {}, body: Buffer.from("{}") })).resolves.toMatchObject({ status: 200 });
    await expect(jsonFetcher(fake)({ url: "https://servicequotas.evil.example/", method: "POST", headers: {} })).rejects.toThrow();
    await expect(jsonFetcher(fake)({ url: "https://sts.us-east-1.amazonaws.com/", method: "GET", headers: {} })).rejects.toThrow();
  });
});

describe("a model with no known price still follows price-doubt.ts", () => {
  it("an unpriced Rovara AI seed is offered (waiting for its price), is not refused as unpriced, and the call is charged conservatively", async () => {
    const unpriced = seed("zai.glm-5", "zai.glm-5", { price: undefined, probe: undefined });
    expect(modelState(unpriced, undefined, T, "rovara")).toBe("offered");
    // A discovered model with no price is still not offered (a model nobody named is never run on a guess).
    expect(modelState({ ...unpriced, origin: "discovered" }, undefined, T, "rovara")).toBe("discovered");
    const view = new CatalogLive({ catalog: { rovara: { load: async () => snap([unpriced]) }, openai: { load: async () => undefined }, anthropic: { load: async () => undefined }, openrouter: { load: async () => undefined } }, overlay: { overlay: async () => ({ version: 0, entries: {} }) } }, () => T);
    const disabled = view.disabled(new Set());
    await view.reload();
    expect(view.rovaraUnpriced("zai.glm-5")).toBe(false);
    expect([...disabled]).toEqual([]);
    expect(view.status("rovara", "zai.glm-5")).toEqual({ state: "waiting_for_check" });
    // The call itself: no exact price is price doubt, charged at the conservative price and never refused.
    const route = { chargeSource: { source: { kind: "rovara_ai" } } } as never;
    const estimated = { inputMicrosPerMTok: 9, outputMicrosPerMTok: 9, estimated: true } as never;
    const why = rovaraUnpricedReason(route, {}, estimated, estimated);
    expect(why).toBe("price_estimated");
    expect(isPriceDoubt(why!)).toBe(true);
    const charged = await conservativePrice({ conservativeFor: async () => ({ price: { inputMicrosPerMTok: 5_000_000, outputMicrosPerMTok: 25_000_000, estimated: false }, basis: "provider_highest" }) } as never, "bedrock", "zai.glm-5", "chat", { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, estimated: true }, undefined, { endpoint: false });
    expect(charged.charge).toBe("provider_highest");
    expect(charged.price.inputMicrosPerMTok).toBeGreaterThanOrEqual(5_000_000);
  });
});
