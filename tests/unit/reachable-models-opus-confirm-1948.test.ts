// Opus confirm round on PR #1948 (C-DISCOVER), head 466e5896d. The reviewer's probes, now asserting the FIXED behaviour (they were written to pass while the defect stood); "HOLDS" tests pin a fix the round confirmed.
// Fakes only: no key, no network, no AWS.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { proposalInput, REACHABLE_REFRESH_AFTER_MS, type ReachableModel } from "../../packages/gateway-client/src/reachable-models.js";
import { carryChecks, markDenied, readReachable, refreshReachable, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { checkDue, runCompanyProbes, type ProbeGate } from "../../packages/model-gateway/src/reachable-models-probe.js";
import { DynamoReachableStore, MemoryReachableStore, REACHABLE_BUDGET_SORT_KEY, REACHABLE_DAILY_CHECKS } from "../../packages/model-gateway/src/reachable-models-store.js";
import { openRouterAdapter } from "../../packages/model-gateway/src/reachable-models-sources.js";
import { openRouterEndpointFacts } from "../../packages/model-gateway/src/reachable-models-parse.js";
import { answerReachableModels, type ReachableRouteOptions } from "../../packages/model-gateway/src/reachable-models-route.js";
import type { JsonAnswer } from "../../packages/model-gateway/src/model-catalog-ports.js";
beforeAll(denyNetwork);

const TABLE = "gw-records";
const ISS = "https://install.example/v1/auth";
const E = `org_${"e".repeat(20)}`;
const F = `org_${"f".repeat(20)}`;
const G = `org_${"g".repeat(20)}`;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const price = (input: number, output = input * 5) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const });
const m = (id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "anthropic", name: id, id, identity: id, maker: id.split("/")[0]!, availability: { state: "unchecked" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: price(3_000_000), ...over });
const good: JsonAnswer = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify({ ok: true, count: 3, label: "beta" }) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
const throttled: JsonAnswer = { status: 429, json: {} };
const request = () => ({ kind: "openai" as const, path: "/v1/chat/completions", body: Buffer.from("{}") });
const dynamo = (wire: WireDynamo): Dynamo => new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });

/** A source whose list does not say access (a key that cannot list models, `key_cannot_list`; a Bedrock role made before the lists, `role_needs_update`): rows come in `unchecked` and only the check makes them `ready`. */
function accessUnknownWorld(answer: () => JsonAnswer) {
  let at = T0;
  const sent: string[] = [];
  const store = new MemoryReachableStore();
  const adapter: SourceAdapter = { source: "anthropic", read: async () => ({ models: [m("anthropic/claude-x")], state: "needs_attention", reason: "key_cannot_list" }), probe: { request, send: async (model) => { sent.push(model.id); return answer(); } } };
  return { store, sent, options: { store, now: () => at, adapters: async () => [adapter] }, advance: (ms: number) => { at += ms; }, now: () => at };
}

describe("M2 class: a reachable model hidden by the next refresh (access is carried)", () => {
  it("a model a check made ready on a source that does not list access stays ready through the next daily refresh, and is not checked again before its week is up", async () => {
    const w = accessUnknownWorld(() => good);
    const first = await refreshReachable(w.options, ISS, E);
    expect(first.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(proposalInput(first, w.now()).candidates).toHaveLength(1);
    w.advance(REACHABLE_REFRESH_AFTER_MS + 1);
    const read = await readReachable(w.options, ISS, E);
    expect(read.refreshed).toBe(true);
    expect(read.snapshot.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(proposalInput(read.snapshot, w.now()).candidates).toHaveLength(1);
    expect(proposalInput(read.snapshot, w.now()).dropped).toEqual([]);
    // The check of a day ago stands: nothing is sent again until the week is up.
    expect(checkDue(read.snapshot.models[0]!, "anthropic/claude-x", w.now())).toBe(false);
    expect(w.sent).toHaveLength(1);
  });
  it("after a moderation 403 (markDenied recheck), a throttled re-check on such a source leaves the model ready, not hidden", async () => {
    let answer = good;
    const w = accessUnknownWorld(() => answer);
    await refreshReachable(w.options, ISS, F);
    w.advance(60_000);
    expect(await markDenied(w.options, ISS, F, "anthropic", "anthropic/claude-x", "recheck")).toBe(true);
    answer = throttled;
    const read = await readReachable(w.options, ISS, F);
    expect(read.refreshed).toBe(true);
    expect(w.sent).toHaveLength(2);
    expect(read.snapshot.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(proposalInput(read.snapshot, w.now()).candidates).toHaveLength(1);
  });
  it("after a moderation 403 (markDenied recheck), a re-check the day's budget does not allow leaves the model ready, not hidden", async () => {
    const w = accessUnknownWorld(() => good);
    await refreshReachable(w.options, ISS, G);
    w.advance(60_000);
    expect(await markDenied(w.options, ISS, G, "anthropic", "anthropic/claude-x", "recheck")).toBe(true);
    for (let i = 0; i < REACHABLE_DAILY_CHECKS; i++) await w.store.reserveCheck(ISS, G, 1, w.now());
    const read = await readReachable(w.options, ISS, G);
    expect(read.refreshed).toBe(true);
    expect(w.sent).toHaveLength(1);
    expect(read.snapshot.models[0]).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
    expect(proposalInput(read.snapshot, w.now()).candidates).toHaveLength(1);
  });
  it("a check that did not pass, an older version, or a source that now lists the model as unavailable does not carry ready", () => {
    const version = (x: ReachableModel): string => x.id;
    const ready = m("a/x", { availability: { state: "ready" }, toolUse: "passed", checkedAt: T0, checkedVersion: "a/x" });
    const unchecked = [m("a/x")];
    expect(carryChecks(unchecked, [{ ...ready, toolUse: "failed" }], T0, version)[0]!.availability.state).toBe("unchecked");
    expect(carryChecks(unchecked, [{ ...ready, checkedVersion: "old" }], T0, version)[0]!.availability.state).toBe("unchecked");
    const listed: ReachableModel = m("a/x", { availability: { state: "unavailable", reason: "not_switched_on", message: "x" } });
    expect(carryChecks([listed], [ready], T0, version)[0]!.availability.state).toBe("unavailable");
    expect(carryChecks(unchecked, [ready], T0, version)[0]!.availability.state).toBe("ready");
  });
});

describe("price ceiling: an OpenRouter endpoint above 1e12 micro-dollars per million tokens", () => {
  const row = (id: string, prompt: string) => ({ id, name: id, context_length: 300_000, pricing: { prompt, completion: "0.000015" }, architecture: { output_modalities: ["text"] }, supported_parameters: ["tools"] });
  const endpoints = (second: { prompt: string; completion: string }) => ({ data: { endpoints: [{ pricing: { prompt: "0.000003", completion: "0.000015" }, supported_parameters: ["tools"] }, { pricing: second, supported_parameters: ["tools"] }] } });
  it("the facts report the absurd endpoint", () => {
    expect(openRouterEndpointFacts(endpoints({ prompt: "2", completion: "2" }))).toMatchObject({ absurd: true, endpoints: 2 });
    expect(openRouterEndpointFacts(endpoints({ prompt: "2", completion: "2" }))!.prices).toBeUndefined();
    expect(openRouterEndpointFacts(endpoints({ prompt: "0.000004", completion: "0.00002" }))!.absurd).toBeUndefined();
  });
  it("the adapter leaves the model unpriced (not at the cheaper list price): it is never checked and never proposed", async () => {
    const sent: string[] = [];
    const adapter = openRouterAdapter({
      user: async () => ({ data: [row("vend/odd", "0.000003"), row("vend/fine", "0.000003")] }),
      endpoints: async (id) => (id === "vend/odd" ? endpoints({ prompt: "2", completion: "2" }) : endpoints({ prompt: "0.000003", completion: "0.000015" })),
      chat: async (body) => { sent.push((JSON.parse(body.toString("utf8")) as { model: string }).model); return good; },
    });
    const read = await adapter.read(T0, new AbortController().signal);
    const odd = read.models.find((x) => x.id === "vend/odd")!;
    expect(odd.prices).toBeUndefined();
    expect(read.models.find((x) => x.id === "vend/fine")!.prices).toMatchObject({ inputMicrosPerMTok: 3_000_000, basis: "endpoint_dearest" });
    expect(checkDue({ ...odd, availability: { state: "ready" } }, "vend/odd", T0)).toBe(false);
    const snapshot = { v: 1 as const, takenAt: T0, models: [{ ...odd, availability: { state: "ready" as const }, toolUse: "passed" as const }], sources: [] };
    expect(proposalInput(snapshot as never, T0).candidates).toHaveLength(0);
    // A refresh sends no paid check for it.
    const store = new MemoryReachableStore();
    const refreshed = await refreshReachable({ store, now: () => T0, adapters: async () => [adapter] }, ISS, `org_${"h".repeat(20)}`);
    expect(refreshed.models.find((x) => x.id === "vend/odd")!.prices).toBeUndefined();
    expect(sent).not.toContain("vend/odd");
    expect(sent).toContain("vend/fine");
  });
});

describe("the day budget, adversarially", () => {
  it("HOLDS: two tasks' runs at once on one table send at most 36 paid checks in all", async () => {
    const wire = new WireDynamo([TABLE]);
    const sends: string[] = [];
    const gateOf = (store: DynamoReachableStore): ProbeGate => ({ reserve: (micros) => store.reserveCheck(ISS, E, micros, T0), settle: (r, d) => store.settleCheck(r, d) });
    const models = Array.from({ length: 40 }, (_, i) => m(`maker${i}/model`, { source: "openrouter", availability: { state: "ready" } }));
    const run = (store: DynamoReachableStore) => runCompanyProbes(models, { request, send: async (x) => { sends.push(x.id); return good; }, now: () => T0, max: 100, gate: gateOf(store) });
    const [a, b] = await Promise.all([run(new DynamoReachableStore(dynamo(wire), TABLE)), run(new DynamoReachableStore(dynamo(wire), TABLE))]);
    expect(sends.length).toBe(REACHABLE_DAILY_CHECKS);
    expect(a.ran + b.ran).toBe(REACHABLE_DAILY_CHECKS);
    expect(a.budgetOut || b.budgetOut).toBe(true);
  });
  it("HOLDS: a budget that cannot be read sends nothing (no paid check without a hold)", async () => {
    const sends: string[] = [];
    const out = await runCompanyProbes([m("a/x", { availability: { state: "ready" } })], { request, send: async (x) => { sends.push(x.id); return good; }, now: () => T0, gate: { reserve: async () => { throw new Error("table down"); }, settle: async () => undefined } });
    expect(sends).toEqual([]);
    expect(out.gateDown).toBe(true);
  });
  it("HOLDS: a 'Check again' press after the day is used up sends nothing", async () => {
    const store = new MemoryReachableStore();
    for (let i = 0; i < REACHABLE_DAILY_CHECKS; i++) await store.reserveCheck(ISS, G, 1, T0);
    const sent: string[] = [];
    const adapter: SourceAdapter = { source: "openrouter", read: async () => ({ models: [m("a/x", { source: "openrouter", availability: { state: "ready" } })], state: "ok" }), probe: { request, send: async (x) => { sent.push(x.id); return good; } } };
    const route: ReachableRouteOptions = { store, now: () => T0, adapters: async () => [adapter], verify: async () => ({ iss: ISS, aud: "rovara-model-gateway-reachable-models" as const, jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 2, cid: G }) };
    const answer = await answerReachableModels(route, { method: "POST", url: `/v1/service/companies/${G}/reachable-models`, headers: { authorization: "Bearer t" } });
    expect(answer.status).toBe(200);
    expect(sent).toEqual([]);
  });
  it("a task whose clock is still on yesterday cannot reset today's count: the day only moves forward", async () => {
    const wire = new WireDynamo([TABLE]);
    const store = new DynamoReachableStore(dynamo(wire), TABLE);
    const today = Date.parse("2026-12-08T00:00:02Z");
    for (let i = 0; i < REACHABLE_DAILY_CHECKS; i++) expect(await store.reserveCheck(ISS, E, 10, today)).toBeDefined();
    expect(await store.reserveCheck(ISS, E, 10, today)).toBeUndefined();
    // A second task 3 s behind (still on yesterday): it gets nothing, and today's count stands.
    expect(await store.reserveCheck(ISS, E, 10, today - 3_000)).toBeUndefined();
    expect(await store.reserveCheck(ISS, E, 10, today)).toBeUndefined();
    expect(wire.items(TABLE).find((item) => item.sk === REACHABLE_BUDGET_SORT_KEY)).toMatchObject({ day: "2026-12-08", checks: REACHABLE_DAILY_CHECKS });
    // The next day still starts afresh.
    expect(await store.reserveCheck(ISS, E, 10, today + 86_400_000)).toBeDefined();
    expect(wire.items(TABLE).find((item) => item.sk === REACHABLE_BUDGET_SORT_KEY)).toMatchObject({ day: "2026-12-09", checks: 1 });
  });
  it("the in-memory store keeps the same rule", async () => {
    const store = new MemoryReachableStore();
    const today = Date.parse("2026-12-08T00:00:02Z");
    for (let i = 0; i < REACHABLE_DAILY_CHECKS; i++) expect(await store.reserveCheck(ISS, E, 10, today)).toBeDefined();
    expect(await store.reserveCheck(ISS, E, 10, today - 3_000)).toBeUndefined();
    expect(store.spent(ISS, E)).toMatchObject({ day: "2026-12-08", checks: REACHABLE_DAILY_CHECKS });
  });
});
