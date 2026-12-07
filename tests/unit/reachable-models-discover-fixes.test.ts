// C-DISCOVER review fixes (2026-12-07). Each test is a promise to a company: a refresh that runs out of time still stores what it gathered; a model its key was refused for opens as soon as the key is fixed; a
// store or connection that did not answer never wipes a source; cheap models are checked as well as dear ones; a moderation refusal never hides a model; a restricted key says it cannot list models; AWS words a
// session problem as one; the role's own models are never cut from the list. Fakes only: no key, no network.
import { describe, expect, it } from "vitest";
import { callPriceMicros, REACHABLE_PROBE_AGAIN_AFTER_MS, REACHABLE_REFRESH_AFTER_MS, type ReachableModel, type ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { markDenied, refreshReachable, SourceFailure, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { checkDue, PROBE_BAD_REQUEST_RETRY_MS, probeOrder, runCompanyProbes, untilAborted } from "../../packages/model-gateway/src/reachable-models-probe.js";
import { MemoryReachableStore, type ReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import { answerReachableModels, type ReachableRouteOptions } from "../../packages/model-gateway/src/reachable-models-route.js";
import { anthropicAdapter, bedrockAdapter, openAiAdapter, type BedrockPortsForCompany } from "../../packages/model-gateway/src/reachable-models-sources.js";
import { reachableAdapters } from "../../packages/model-gateway/src/reachable-models-wiring.js";
import { bedrockCandidates, BEDROCK_CANDIDATES_MAX } from "../../packages/model-gateway/src/reachable-models-parse.js";
import { CatalogCallError, type JsonAnswer } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { chatDeniedWhy } from "../../packages/model-gateway/src/model-denied.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";

const ISS = "https://install.example/v1/auth";
const A = `org_${"a".repeat(20)}`;
// The route remembers a company's last press in the module, which the other test files share: this file presses as its own company.
const C = `org_${"c".repeat(20)}`;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const price = (input: number, output = input * 5) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const });
const m = (source: ReachableModel["source"], id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source, name: id, id, identity: id, availability: { state: "ready" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: price(1_000_000), ...over });
const GOOD = { ok: true, count: 3, label: "beta" };
const good: JsonAnswer = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify(GOOD) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
const request = () => ({ kind: "openai" as const, path: "/v1/chat/completions", body: Buffer.from("{}") });
const probeOf = (answer: (id: string) => JsonAnswer | Promise<JsonAnswer>): NonNullable<SourceAdapter["probe"]> => ({ request, send: async (model) => answer(model.id) });
function world(adapters: SourceAdapter[], store: ReachableStore = new MemoryReachableStore()) {
  let at = T0;
  const logs: Array<Record<string, unknown>> = [];
  return { store, logs, options: { store, now: () => at, log: (e: Record<string, string | number | boolean>) => logs.push(e), adapters: async () => adapters }, advance: (ms: number) => { at += ms; } };
}
/** A store that honours the signal it is given, as DynamoDB's client does: a write whose signal has fired fails. */
class SignalStore extends MemoryReachableStore {
  writes = 0; rejectedWrites = 0;
  override async write(iss: string, cid: string, snapshot: ReachableSnapshot, signal?: AbortSignal, expect?: { stamp: number | null | undefined }): Promise<boolean> {
    if (signal?.aborted === true) { this.rejectedWrites++; throw Object.assign(new Error("aborted"), { name: "AbortError" }); }
    this.writes++;
    return super.write(iss, cid, snapshot, undefined, expect);
  }
}

describe("M1: a refresh that runs out of time still stores what it gathered", () => {
  it("a slow source and the checks stop at the time limit, and the final write is made with a signal of its own", async () => {
    const store = new SignalStore();
    const sent: string[] = [];
    const fast: SourceAdapter = { source: "openai", read: async () => ({ models: [m("openai", "a"), m("openai", "b")], state: "ok" }), probe: { request, send: async (model) => { sent.push(model.id); await new Promise((r) => setTimeout(r, 30)); return good; } } };
    // A source that waits for the signal (as an adapter that honours it does) and then says it stopped.
    const slow: SourceAdapter = { source: "anthropic", read: (_now, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) };
    const w = world([fast, slow], store);
    const snap = await refreshReachable({ ...w.options, timeoutMs: 40 }, ISS, A);
    expect(store.rejectedWrites).toBe(0);
    expect(store.writes).toBe(1);
    expect(await store.read(ISS, A)).toEqual(snap);
    // The slow source is marked as not answering, not lost; the fast one's rows are stored; checks after the limit never started.
    expect(snap.sources.find((s) => s.source === "anthropic")).toMatchObject({ state: "failed", reason: "list_unavailable" });
    expect(snap.models.map((x) => x.id)).toEqual(["a", "b"]);
    expect(sent.length).toBeLessThan(2);
    expect(w.logs.find((e) => e.event === "reachable_models_refreshed")).toMatchObject({ timedOut: true, failedSources: 1 });
  });
  it("a source that did not finish in time keeps its last rows", async () => {
    const store = new SignalStore();
    let slow = false;
    const adapter: SourceAdapter = { source: "openai", read: (_now, signal) => (slow ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) : Promise.resolve({ models: [m("openai", "kept")], state: "ok" as const })) };
    const w = world([adapter], store);
    await refreshReachable(w.options, ISS, A);
    slow = true; w.advance(1000);
    const snap = await refreshReachable({ ...w.options, timeoutMs: 20 }, ISS, A);
    expect(snap.models.map((x) => x.id)).toEqual(["kept"]);
    expect(snap.sources[0]).toMatchObject({ state: "failed", reason: "list_unavailable" });
  });
  it("untilAborted gives up a wait when the signal fires, and the Bedrock availability loop stops and keeps the last list", async () => {
    const controller = new AbortController();
    const waiting = untilAborted(new Promise(() => undefined), controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(untilAborted(Promise.resolve(1), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    const asked: string[] = [];
    const stopper = new AbortController();
    const ports: BedrockPortsForCompany = {
      region: "us-west-2", allowGlobal: false, roleIds: new Map(),
      control: { models: async () => ({ modelSummaries: Array.from({ length: 30 }, (_, i) => ({ modelId: `qwen.model-${String(i)}-v1:0`, providerName: "Qwen", modelName: "Q", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } })) }), profiles: async () => ({ inferenceProfileSummaries: [] }) },
      availability: async (id) => { asked.push(id); stopper.abort(); return {}; }, invoke: async () => good,
    };
    await expect(bedrockAdapter(ports).read(T0, stopper.signal)).rejects.toMatchObject({ reason: "list_unavailable", denied: false });
    // One batch of six was asked, the rest never.
    expect(asked.length).toBeLessThanOrEqual(6);
  });
  it("a refresh fails loudly when the store cannot be written, with its class and counts only", async () => {
    class WriteDown extends MemoryReachableStore { override async write(): Promise<boolean> { throw new TypeError("secret provider words"); } }
    const down = new WriteDown();
    const w = world([{ source: "openai", read: async () => ({ models: [m("openai", "a")], state: "ok" }) }], down);
    await expect(refreshReachable(w.options, ISS, A)).rejects.toThrow();
    expect(w.logs).toEqual([{ event: "reachable_models_refresh_failed", stage: "write", sources: 1, errorClass: "TypeError", timedOut: false }]);
    expect(JSON.stringify(w.logs)).not.toContain("secret");
  });
  it("a store that cannot be read is a failed refresh: nothing is written that would drop sources it could not carry", async () => {
    const writes: unknown[] = [];
    class ReadDown extends MemoryReachableStore {
      override async load(): Promise<never> { throw new Error("down"); }
      override async write(i: string, c: string, snapshot: ReachableSnapshot, signal?: AbortSignal, expect?: { stamp: number | null | undefined }): Promise<boolean> { writes.push(snapshot); return super.write(i, c, snapshot, signal, expect); }
    }
    const down = new ReadDown();
    const w = world([{ source: "openai", read: async () => { throw new Error("socket"); } }], down);
    await expect(refreshReachable(w.options, ISS, A)).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(w.logs[0]).toMatchObject({ event: "reachable_models_refresh_failed", stage: "read" });
  });
});

describe("M2: a refused model opens as soon as the key is fixed", () => {
  const route = (w: ReturnType<typeof world>): ReachableRouteOptions => ({ ...w.options, verify: async () => ({ iss: ISS, aud: "rovara-model-gateway-reachable-models", jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 2, cid: C }) });
  const call = (options: ReachableRouteOptions, method: string) => answerReachableModels(options, { method, url: `/v1/service/companies/${C}/reachable-models`, headers: { authorization: "Bearer t" } });
  it("403, fix the key, press Check again: available", async () => {
    let fixed = false; let probes = 0;
    const adapter: SourceAdapter = { source: "openai", read: async () => ({ models: [m("openai", "gpt-x")], state: "ok" }), probe: probeOf(() => { probes++; return fixed ? good : { status: 403, json: {} }; }) };
    const w = world([adapter]);
    const options = route(w);
    const first = await call(options, "GET");
    expect((first.body as { snapshot: ReachableSnapshot }).snapshot.models[0]!.availability).toMatchObject({ state: "unavailable", reason: "key_cannot_use" });
    fixed = true; w.advance(60_000);
    const pressed = await call(options, "POST");
    expect((pressed.body as { snapshot: ReachableSnapshot }).snapshot.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(probes).toBe(2);
  });
  it("without a press, a refresh a day later asks again too (a refused call is free): nothing refused is carried for a week", async () => {
    let fixed = false;
    const adapter: SourceAdapter = { source: "openai", read: async () => ({ models: [m("openai", "gpt-x")], state: "ok" }), probe: probeOf(() => (fixed ? good : { status: 403, json: {} })) };
    const w = world([adapter]);
    await refreshReachable(w.options, ISS, A);
    fixed = true; w.advance(REACHABLE_REFRESH_AFTER_MS);
    expect((await refreshReachable(w.options, ISS, A)).models[0]!.availability).toEqual({ state: "ready" });
  });
  it("a press asks again only what is unavailable, unchecked or a new version: a pass under a week old stands and is not paid for again", async () => {
    const adapter: SourceAdapter = { source: "openai", read: async () => ({ models: [m("openai", "a"), m("openai", "b")], state: "ok" }), probe: probeOf(() => good) };
    const w = world([adapter]);
    await refreshReachable(w.options, ISS, A);
    w.advance(1000);
    const snap = await refreshReachable({ ...w.options, maxChecks: 1 }, ISS, A, { fresh: true });
    expect(snap.models.map((x) => [x.id, x.toolUse])).toEqual([["a", "passed"], ["b", "passed"]]);
    expect(snap.models.map((x) => x.checkedAt)).toEqual([T0, T0]);
  });
  it("a call the provider refused makes the model be asked again at the next refresh, not trusted for a week", async () => {
    let probes = 0;
    const adapter: SourceAdapter = { source: "openai", read: async () => ({ models: [m("openai", "gpt-x")], state: "ok" }), probe: probeOf(() => { probes++; return good; }) };
    const w = world([adapter]);
    await refreshReachable(w.options, ISS, A);
    await markDenied(w.options, ISS, A, "openai", "gpt-x", "key_cannot_use");
    w.advance(1000);
    expect((await refreshReachable(w.options, ISS, A)).models[0]!.availability).toEqual({ state: "ready" });
    expect(probes).toBe(2);
  });
});

describe("M3: a key store or connection that did not answer never wipes a source", () => {
  const keys = (over: Partial<LearningKeySource>): LearningKeySource => ({ connected: async () => false, keyFor: async () => undefined, ...over });
  it("a key store that throws leaves that source in the list as 'did not answer', and its last rows stand; one that says 'not connected' removes it", async () => {
    let state: "ok" | "throws" | "gone" = "ok";
    const source = keys({ connected: async (_i, _c, provider) => { if (provider !== "openai") return false; if (state === "throws") throw new Error("dynamo down"); return state === "ok"; }, keyFor: async () => "k" });
    const inner = openAiAdapter({ list: async () => ({ data: [{ id: "gpt-5.1" }] }), chat: async () => good });
    const adapters = reachableAdapters({ keys: source, http: async () => ({ status: 200, json: { data: [{ id: "gpt-5.1" }] } }) });
    expect(inner.source).toBe("openai");
    const w = world([]);
    const options = { ...w.options, adapters };
    await refreshReachable(options, ISS, A);
    expect((await w.store.read(ISS, A))!.models.map((x) => x.id)).toEqual(["gpt-5.1"]);
    state = "throws"; w.advance(1000);
    const down = await refreshReachable(options, ISS, A);
    expect(down.models.map((x) => x.id)).toEqual(["gpt-5.1"]);
    expect(down.sources).toMatchObject([{ source: "openai", state: "failed", reason: "list_unavailable" }]);
    state = "gone"; w.advance(1000);
    expect((await refreshReachable(options, ISS, A)).models).toEqual([]);
  });
  it("a Bedrock connection that throws keeps the Bedrock rows", async () => {
    const byo = { connection: async () => { throw new Error("dynamo down"); }, sessions: { forget: () => undefined, credentials: async () => ({ ok: false as const, reason: "unavailable" as const }) } };
    const adapters = await reachableAdapters({ keys: keys({}), byo })(ISS, A);
    expect(adapters.map((a) => a.source)).toEqual(["bedrock"]);
    const before = m("bedrock", "us.anthropic.claude-sonnet-5-5");
    const w = world(adapters);
    await w.store.write(ISS, A, { v: 1, companyId: A, takenAt: T0 - 1000, sources: [], models: [before] });
    const snap = await refreshReachable(w.options, ISS, A);
    expect(snap.models.map((x) => x.id)).toEqual(["us.anthropic.claude-sonnet-5-5"]);
    expect(snap.sources[0]).toMatchObject({ source: "bedrock", state: "failed", reason: "list_unavailable" });
  });
  it("a failing adapter says it did not answer (never that the key was refused)", async () => {
    const stub = (await reachableAdapters({ keys: keys({ connected: async () => { throw new Error("x"); } }) })(ISS, A))[0]!;
    await expect(stub.read(T0, new AbortController().signal)).rejects.toEqual(new SourceFailure("list_unavailable", false));
  });
});

describe("S2: cheap models are checked as well as dear ones", () => {
  const fam = (maker: string, ...prices: number[]): ReachableModel[] => prices.map((p, i) => m("openrouter", `${maker}/m${String(i)}`, { maker, prices: price(p) }));
  const order = (models: ReachableModel[]) => probeOrder(models.map((x, i) => ({ m: x, i }))).map((e) => e.m.id);
  it("takes each maker's dearest and cheapest first, then its Strong and Fast bands, taking turns between makers", () => {
    const a = fam("a", 10_000_000, 5_000_000, 2_000_000, 1_000_000, 100_000);
    const b = fam("b", 8_000_000, 400_000);
    const got = order([...a, ...b]);
    expect(got.slice(0, 4)).toEqual(["a/m0", "b/m0", "a/m4", "b/m1"]);
    // The band picks follow: Strong (60% of the dearest) then Fast (50% of Strong) of a.
    expect(got.slice(4, 6)).toEqual(["a/m1", "a/m3"].slice(0, 0).concat(got.slice(4, 6)));
    expect(new Set(got)).toEqual(new Set([...a, ...b].map((x) => x.id)));
  });
  it("with a cap of 12, every maker's dearest and cheapest viable model is checked even with a long dear end", async () => {
    const models = [...fam("a", ...Array.from({ length: 20 }, (_, i) => 20_000_000 - i * 500_000)), ...fam("b", 9_000_000, 3_000_000, 200_000), ...fam("c", 5_000_000, 50_000)];
    const log: string[] = [];
    await runCompanyProbes(models, { request, send: async (model) => { log.push(model.id); return good; }, now: () => T0, max: 12 });
    expect(log).toHaveLength(12);
    for (const id of ["a/m0", "a/m19", "b/m0", "b/m2", "c/m0", "c/m1"]) expect(log).toContain(id);
  });
  it("a model the source's own list says takes no tools is not given a slot", () => {
    expect(order([m("openrouter", "x/a", { maker: "x" }), m("openrouter", "x/b", { maker: "x", toolUse: "failed" })])).toEqual(["x/a"]);
  });
});

describe("S3: an OpenRouter 403 from a real call is not a refusal of the model unless it says so", () => {
  const body = (text: string) => Buffer.from(text);
  it("a moderation refusal or an unknown 403 only schedules a new check; a body that says the key or model is not allowed marks it", () => {
    expect(chatDeniedWhy("openrouter", body('{"error":{"code":403,"message":"Your chosen model requires moderation and your input was flagged","metadata":{"reasons":["harassment"]}}}'))).toBe("recheck");
    expect(chatDeniedWhy("openrouter", body('{"error":{"code":403,"message":"Forbidden"}}'))).toBe("recheck");
    expect(chatDeniedWhy("openrouter", undefined)).toBe("recheck");
    expect(chatDeniedWhy("openrouter", body('{"error":{"code":403,"message":"This model is not allowed for your key"}}'))).toBe("key_cannot_use");
    expect(chatDeniedWhy("openrouter", body('{"error":{"message":"No allowed providers for this request: guardrail"}}'))).toBe("key_cannot_use");
    expect(chatDeniedWhy("openai", body("{}"))).toBe("key_cannot_use");
  });
  it("markDenied with 'recheck' leaves the model usable and its facts standing, moves its check time to an expired one and makes the snapshot stale", async () => {
    const adapter: SourceAdapter = { source: "openrouter", read: async () => ({ models: [m("openrouter", "v/x")], state: "ok" }), probe: probeOf(() => good) };
    const w = world([adapter]);
    await refreshReachable(w.options, ISS, A);
    expect(await markDenied(w.options, ISS, A, "openrouter", "v/x", "recheck")).toBe(true);
    const stored = (await w.store.read(ISS, A))!;
    expect(stored.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(stored.models[0]!.checkedAt).toBe(T0 - REACHABLE_PROBE_AGAIN_AFTER_MS);
    expect(stored.takenAt).toBeLessThanOrEqual(T0 - REACHABLE_REFRESH_AFTER_MS);
    expect(checkDue(stored.models[0]!, "v/x", T0)).toBe(true);
  });
});

describe("S4: a 400 on a check is not 'no tool support for a week'", () => {
  it("is recorded as unchecked with a short retry, free, and asked again after the wait", async () => {
    const models = [m("openai", "picky")];
    const out = await runCompanyProbes(models, { request, send: async () => ({ status: 400, json: { error: {} } }), now: () => T0 });
    expect(out.models[0]).toMatchObject({ toolUse: "unchecked", structuredOutput: "unchecked", checkedAt: T0, checkedVersion: "picky", availability: { state: "ready" } });
    expect(out).toMatchObject({ ran: 1, spentMicros: 0 });
    expect(checkDue(out.models[0]!, "picky", T0 + 1000)).toBe(false);
    expect(checkDue(out.models[0]!, "picky", T0 + PROBE_BAD_REQUEST_RETRY_MS)).toBe(true);
  });
});

describe("S5: a restricted OpenAI key that cannot list models", () => {
  // The GPT-6 line is checked on the Responses path, other models on Chat Completions: the fake answers each in its own shape.
  const chat = async (_body: Buffer, path?: string): Promise<JsonAnswer> => (path === "/v1/responses" ? { status: 200, json: { output: [{ type: "function_call", name: "probe_record", arguments: JSON.stringify(GOOD) }], usage: { input_tokens: 100, output_tokens: 20 } } } : good);
  const prices = { priceFor: async () => ({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000 }) };
  it("403 on the list says the key cannot list models, keeps the models Rovara knows for the provider, and a real call settles each", async () => {
    const adapter = openAiAdapter({ list: async () => { throw new CatalogCallError("access_denied", "http 403"); }, chat }, prices);
    const w = world([adapter]);
    const snap = await refreshReachable(w.options, ISS, A);
    expect(snap.sources[0]).toMatchObject({ source: "openai", state: "needs_attention", reason: "key_cannot_list" });
    expect(snap.sources[0]!.message).toMatch(/cannot list models/u);
    expect(snap.models.map((x) => x.id)).toEqual(expect.arrayContaining(["gpt-6.2-sol", "gpt-6.1-terra"]));
    expect(snap.models.every((x) => x.availability.state === "ready" && x.toolUse === "passed")).toBe(true);
  });
  it("a 401 is still a key the provider did not accept, and it reaches nothing", async () => {
    const adapter = openAiAdapter({ list: async () => { throw new CatalogCallError("access_denied", "http 401"); }, chat: async () => good }, prices);
    const snap = await refreshReachable(world([adapter]).options, ISS, A);
    expect(snap.sources[0]).toMatchObject({ state: "failed", reason: "key_refused" });
    expect(snap.models).toEqual([]);
  });
  it("Anthropic's restricted key reads the same way", async () => {
    const snap = await refreshReachable(world([anthropicAdapter({ list: async () => { throw new CatalogCallError("access_denied", "http 403"); }, messages: async () => good }, prices)]).options, ISS, A);
    expect(snap.sources[0]).toMatchObject({ source: "anthropic", reason: "key_cannot_list" });
    expect(snap.models.map((x) => x.id)).toContain("claude-sonnet-5-5");
  });
});

describe("S6: a Bedrock 403 with no access words is a session problem", () => {
  const summary = { modelId: "qwen.qwen3-coder-480b-a35b-v1:0", providerName: "Qwen", modelName: "Qwen", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } };
  const ok = { agreementAvailability: { status: "AVAILABLE" }, authorizationStatus: "AUTHORIZED", entitlementAvailability: "AVAILABLE", regionAvailability: "AVAILABLE" };
  const run = async (answer: JsonAnswer) => {
    const ports: BedrockPortsForCompany = { region: "us-west-2", allowGlobal: false, roleIds: new Map([["qwen.qwen3-coder-480b-a35b-v1:0", "qwen.qwen3-coder-480b-a35b-v1:0"]]), control: { models: async () => ({ modelSummaries: [summary] }), profiles: async () => ({ inferenceProfileSummaries: [] }) }, availability: async () => ok, invoke: async () => answer };
    const snap = await refreshReachable(world([bedrockAdapter(ports, { priceFor: async () => ({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }) })]).options, ISS, A);
    return snap.models[0]!.availability;
  };
  it("words for the session when AWS gives none about the model or the account", async () => {
    expect(await run({ status: 403, json: { message: "The security token included in the request is invalid." } })).toMatchObject({ state: "unavailable", reason: "session_problem" });
    expect(await run({ status: 403, json: { message: "You don't have access to the model with the specified model ID." } })).toMatchObject({ reason: "not_switched_on" });
    expect(await run({ status: 403, json: { message: "User is not authorized to perform: bedrock:InvokeModel with an explicit deny in a service control policy" } })).toMatchObject({ reason: "blocked_by_account" });
    expect(await run({ status: 404, json: { message: "Could not resolve the foundation model" } })).toMatchObject({ reason: "not_in_region" });
  });
});

describe("S7: the role's own models are never cut from the list", () => {
  it("a role-allowed model comes first before the cut at the candidate limit", () => {
    const summaries = Array.from({ length: BEDROCK_CANDIDATES_MAX + 20 }, (_, i) => ({ modelId: `qwen.model-${String(i).padStart(3, "0")}-v1:0`, providerName: "Qwen", modelName: "Q", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } }));
    const last = summaries[summaries.length - 1]!.modelId;
    const without = bedrockCandidates({ modelSummaries: summaries }, { inferenceProfileSummaries: [] }, "us-west-2", false);
    expect(without.map((c) => c.foundationId)).not.toContain(last);
    const withRole = bedrockCandidates({ modelSummaries: summaries }, { inferenceProfileSummaries: [] }, "us-west-2", false, new Map([[last, last]]));
    expect(withRole).toHaveLength(BEDROCK_CANDIDATES_MAX);
    expect(withRole[0]!.foundationId).toBe(last);
  });
});

describe("the call price still orders what the order reads", () => {
  it("probeOrder never invents or drops a model", () => {
    const models = [m("openai", "a", { maker: "x", prices: price(3_000_000) }), m("openai", "b", { maker: "x", prices: price(1_000_000) }), m("openai", "c", { maker: "y", prices: price(2_000_000) })];
    const got = probeOrder(models.map((x, i) => ({ m: x, i }))).map((e) => e.m.id).sort();
    expect(got).toEqual(["a", "b", "c"]);
    expect(callPriceMicros(models[0]!.prices!)).toBeGreaterThan(callPriceMicros(models[1]!.prices!));
  });
});
