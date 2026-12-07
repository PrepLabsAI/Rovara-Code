// Opus review probes for PR #1948 (C-DISCOVER). Each test pins the CURRENT behaviour of head 55d76adf1; the ones named "DEFECT" show a finding (they pass while the defect is there).
// Fakes only: no key, no network, no AWS.
import { describe, expect, it } from "vitest";
import { parseReachableModel, proposalInput, REACHABLE_PROBE_AGAIN_AFTER_MS, type ReachableModel, type ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { markDenied, readReachable, refreshReachable, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { runCompanyProbes } from "../../packages/model-gateway/src/reachable-models-probe.js";
import { MemoryReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import { answerReachableModels, type ReachableRouteOptions } from "../../packages/model-gateway/src/reachable-models-route.js";
import { openRouterEndpointFacts } from "../../packages/model-gateway/src/reachable-models-parse.js";
import type { JsonAnswer } from "../../packages/model-gateway/src/model-catalog-ports.js";

const ISS = "https://install.example/v1/auth";
const E = `org_${"e".repeat(20)}`;
const F = `org_${"f".repeat(20)}`;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const price = (input: number, output = input * 5) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const });
const m = (id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "openrouter", name: id, id, identity: id, maker: id.split("/")[0]!, availability: { state: "ready" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: price(1_000_000), ...over });
const good: JsonAnswer = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify({ ok: true, count: 3, label: "beta" }) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
const throttled: JsonAnswer = { status: 429, json: {} };
const request = () => ({ kind: "openai" as const, path: "/v1/chat/completions", body: Buffer.from("{}") });

function world(models: () => ReachableModel[], answer: (id: string) => JsonAnswer) {
  let at = T0;
  const sent: string[] = [];
  const store = new MemoryReachableStore();
  const adapter: SourceAdapter = { source: "openrouter", read: async () => ({ models: models(), state: "ok" }), probe: { request, send: async (model) => { sent.push(model.id); return answer(model.id); } } };
  const options = { store, now: () => at, adapters: async () => [adapter] };
  return { store, sent, options, advance: (ms: number) => { at += ms; } };
}
const claims = (cid: string) => ({ iss: ISS, aud: "rovara-model-gateway-reachable-models", jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 2, cid });
const call = (options: ReachableRouteOptions, method: string, cid: string) => answerReachableModels(options, { method, url: `/v1/service/companies/${cid}/reachable-models`, headers: { authorization: "Bearer t" } });

describe("money: paid probes on the company's own account", () => {
  it("DEFECT: every 'Check again' press re-probes models that passed minutes ago (12 paid calls a press; the 30 s limit is per process and nothing caps a day)", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => m(`maker${i}/model`));
    const w = world(() => twenty, () => good);
    const route: ReachableRouteOptions = { ...w.options, verify: async () => claims(E) };
    expect((await call(route, "POST", E)).status).toBe(200);
    const first = w.sent.length;
    w.advance(31_000);
    expect((await call(route, "POST", E)).status).toBe(200);
    const second = w.sent.length - first;
    expect(first).toBe(12);
    // The second press 31 s later spends again on the same, already-passed models.
    expect(second).toBe(12);
    // A GET in between does not probe (the snapshot is fresh).
    w.advance(1_000);
    expect((await call(route, "GET", E)).status).toBe(200);
    expect(w.sent.length).toBe(24);
  });
  it("DEFECT: a 200 answer that does not read counts as 'retry', so it is neither counted against the 12-check cap nor recorded (asked again every refresh)", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => m(`maker${i}/model`));
    const sent: string[] = [];
    const out = await runCompanyProbes(twenty, { request, send: async (model) => { sent.push(model.id); return { status: 200, json: { id: "x" } }; }, now: () => T0, max: 12 });
    expect(out.ran).toBe(0);
    expect(sent.length).toBe(20);
  });
  it("DEFECT: an OpenRouter endpoint price above the wire's ceiling (1e12) is written, the stored snapshot then never parses, and every GET re-runs the refresh and its paid checks", async () => {
    const facts = openRouterEndpointFacts({ data: { endpoints: [{ pricing: { prompt: "2", completion: "2" }, supported_parameters: ["tools"] }] } });
    expect(facts?.prices?.inputMicrosPerMTok).toBe(2_000_000_000_000);
    const dear = m("odd/model", { prices: { ...facts!.prices! } });
    expect(parseReachableModel(dear)).toBeUndefined();
    const w = world(() => [dear, m("fine/model")], () => good);
    const route: ReachableRouteOptions = { ...w.options, verify: async () => claims(F) };
    await call(route, "GET", F);
    expect(await w.store.read(ISS, F)).toBeUndefined();
    await call(route, "GET", F);
    await call(route, "GET", F);
    // fine/model is probed on every GET: each refresh's checks are lost with the unreadable write.
    expect(w.sent.filter((id) => id === "fine/model").length).toBe(3);
  });
});

describe("403 semantics: a moderation refusal (recheck) never hides a model", () => {
  it("DEFECT: after markDenied(recheck), a throttled re-check leaves the model with no tool facts, so the proposal drops it as tool_unchecked", async () => {
    let answer: JsonAnswer = good;
    const w = world(() => [m("anthropic/claude-x")], () => answer);
    await refreshReachable(w.options, ISS, E);
    let snap = (await w.store.read(ISS, E))!;
    expect(proposalInput(snap, T0).candidates.map((c) => c.id)).toEqual(["anthropic/claude-x"]);
    w.advance(60_000);
    expect(await markDenied(w.options, ISS, E, "openrouter", "anthropic/claude-x", "recheck")).toBe(true);
    // Still proposable right after the notice.
    snap = (await w.store.read(ISS, E))!;
    expect(proposalInput(snap, T0 + 60_000).candidates).toHaveLength(1);
    // The next read refreshes (the notice made the snapshot stale); the re-check is throttled.
    answer = throttled;
    const read = await readReachable(w.options, ISS, E);
    expect(read.refreshed).toBe(true);
    const after = proposalInput(read.snapshot, T0 + 60_000);
    expect(after.candidates).toHaveLength(0);
    expect(after.dropped).toEqual([{ source: "openrouter", name: "anthropic/claude-x", why: "tool_unchecked" }]);
    // And it stays so for a day (the snapshot is fresh again).
    expect((await readReachable(w.options, ISS, E)).refreshed).toBe(false);
  });
  it("DEFECT (same cause): a passed model's facts are dropped the moment its week ends, before the re-check; a throttled re-check hides it", async () => {
    let answer: JsonAnswer = good;
    const w = world(() => [m("anthropic/claude-x")], () => answer);
    await refreshReachable(w.options, ISS, F);
    w.advance(REACHABLE_PROBE_AGAIN_AFTER_MS + 60_000);
    answer = throttled;
    const read = await readReachable(w.options, ISS, F);
    expect(read.snapshot.models[0]).toMatchObject({ toolUse: "unchecked", structuredOutput: "unchecked" });
  });
});

describe("abort: a timed-out snapshot", () => {
  it("is stored with the start time, so a source that failed for lack of time is not read again for a day (no shorter retry)", async () => {
    const store = new MemoryReachableStore();
    let at = T0;
    const slow: SourceAdapter = { source: "anthropic", read: (_n, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) };
    const options = { store, now: () => at, adapters: async () => [slow], timeoutMs: 20 };
    const snap: ReachableSnapshot = await refreshReachable(options, ISS, E);
    expect(snap.sources[0]).toMatchObject({ state: "failed", reason: "list_unavailable", models: 0 });
    at += 60 * 60_000;
    expect((await readReachable(options, ISS, E)).refreshed).toBe(false);
  });
});
