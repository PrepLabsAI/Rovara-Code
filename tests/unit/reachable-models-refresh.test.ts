// C-DISCOVER: making, keeping and serving one company's snapshot. Each test is a promise: a day old is refreshed, a source that did not answer keeps its last list, a refused key reaches nothing, checks already made are not repeated,
// a denied call marks the model and makes the snapshot stale, one company's token never reads another's, and nothing but counts is logged. Fakes only.
import { describe, expect, it } from "vitest";
import { REACHABLE_REFRESH_AFTER_MS, type ReachableModel } from "../../packages/gateway-client/src/reachable-models.js";
import { boundedModels, carryChecks, markDenied, readReachable, refreshReachable, SourceFailure, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { MemoryReachableStore, DynamoReachableStore, REACHABLE_SORT_KEY } from "../../packages/model-gateway/src/reachable-models-store.js";
import { answerReachableModels, REACHABLE_MODELS_AUDIENCE, REACHABLE_MODELS_PATH, REACHABLE_MODELS_TOKEN_KIND, type ReachableRouteOptions } from "../../packages/model-gateway/src/reachable-models-route.js";
import { CatalogCallError } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { recordsPartition } from "../../packages/model-gateway/src/company-records.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const ISS = "https://install.example/v1/auth";
const A = `org_${"a".repeat(20)}`, B = `org_${"b".repeat(20)}`;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const m = (source: ReachableModel["source"], id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source, name: id, id, identity: id, availability: { state: "ready" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 5_000_000, basis: "list" }, ...over });
const GOOD = { ok: true, count: 3, label: "beta" };
const answer = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify(GOOD) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };

function world(adapters: (cid: string) => SourceAdapter[]) {
  let at = T0;
  const store = new MemoryReachableStore();
  const logs: Array<Record<string, unknown>> = [];
  const options = { store, now: () => at, log: (e: Record<string, string | number | boolean>) => logs.push(e), adapters: async (_iss: string, cid: string) => adapters(cid) };
  return { store, logs, options, advance: (ms: number) => { at += ms; } };
}
const openai = (read: SourceAdapter["read"], sent: string[] = []): SourceAdapter => ({
  source: "openai", read,
  probe: { request: () => ({ kind: "openai", path: "/v1/chat/completions", body: Buffer.from("{}") }), send: async (model) => { sent.push(model.id); return answer; } },
});

describe("one refresh", () => {
  it("reads each connected source, checks what is due and stores the snapshot with its time and per-source state", async () => {
    const sent: string[] = [];
    const w = world(() => [openai(async () => ({ models: [m("openai", "gpt-5.1"), m("openai", "gpt-5.1-mini")], state: "ok" }), sent)]);
    const snap = await refreshReachable(w.options, ISS, A);
    expect(snap).toMatchObject({ v: 1, companyId: A, takenAt: T0, sources: [{ source: "openai", state: "ok", models: 2, checkedAt: T0 }] });
    expect(snap.models.map((x) => [x.id, x.toolUse, x.structuredOutput, x.checkedAt])).toEqual([["gpt-5.1", "passed", "tool", T0], ["gpt-5.1-mini", "passed", "tool", T0]]);
    expect(await w.store.read(ISS, A)).toEqual(snap);
    expect(sent).toHaveLength(2);
  });
  it("logs counts only: never a model name, an id, a source's words or the company's list", async () => {
    const w = world(() => [openai(async () => ({ models: [m("openai", "gpt-secret-name")], state: "ok" }))]);
    await refreshReachable(w.options, ISS, A);
    expect(w.logs).toHaveLength(1);
    expect(Object.keys(w.logs[0]!).sort()).toEqual(["budgetOut", "checkSpendMicros", "checks", "droppedRows", "event", "failedSources", "models", "ready", "sources", "timedOut"]);
    expect(JSON.stringify(w.logs)).not.toContain("gpt-secret-name");
  });
  it("a second refresh does not repeat checks made within the week for the same version, and does after it", async () => {
    const sent: string[] = [];
    const w = world(() => [openai(async () => ({ models: [m("openai", "gpt-5.1")], state: "ok" }), sent)]);
    await refreshReachable(w.options, ISS, A);
    w.advance(REACHABLE_REFRESH_AFTER_MS); await refreshReachable(w.options, ISS, A);
    expect(sent).toHaveLength(1);
    w.advance(7 * 86_400_000); await refreshReachable(w.options, ISS, A);
    expect(sent).toHaveLength(2);
  });
  it("a source that did not answer keeps its last models and says so; a source the provider refused reaches nothing", async () => {
    let mode: "ok" | "down" | "refused" = "ok";
    const w = world(() => [openai(async () => { if (mode === "down") throw new Error("socket"); if (mode === "refused") throw new CatalogCallError("access_denied", "http 401"); return { models: [m("openai", "gpt-5.1")], state: "ok" }; })]);
    await refreshReachable(w.options, ISS, A);
    mode = "down"; w.advance(1000);
    const down = await refreshReachable(w.options, ISS, A);
    expect(down.models.map((x) => x.id)).toEqual(["gpt-5.1"]);
    expect(down.sources[0]).toMatchObject({ state: "failed", reason: "list_unavailable" });
    expect(down.sources[0]!.message).toMatch(/Check again/u);
    mode = "refused"; w.advance(1000);
    const refused = await refreshReachable(w.options, ISS, A);
    expect(refused.models).toEqual([]);
    expect(refused.sources[0]).toMatchObject({ state: "failed", reason: "key_refused" });
  });
  it("a Bedrock role the provider refused is a role refusal, and an adapter's own failure word is kept", async () => {
    const w = world(() => [{ source: "bedrock", read: async () => { throw new CatalogCallError("access_denied", "http 403"); } }, { source: "anthropic", read: async () => { throw new SourceFailure("key_refused", true); } }]);
    const snap = await refreshReachable(w.options, ISS, A);
    expect(Object.fromEntries(snap.sources.map((s) => [s.source, s.reason]))).toEqual({ bedrock: "role_refused", anthropic: "key_refused" });
  });
  it("a company that disconnected everything stores an empty snapshot (not the old list)", async () => {
    let on = true;
    const w = world(() => (on ? [openai(async () => ({ models: [m("openai", "gpt-5.1")], state: "ok" }))] : []));
    await refreshReachable(w.options, ISS, A);
    on = false; w.advance(1000);
    expect((await refreshReachable(w.options, ISS, A)).models).toEqual([]);
  });
  it("two refreshes of one company at once share one run; two companies never share one", async () => {
    let reads = 0;
    const w = world(() => [openai(async () => { reads++; await new Promise((r) => setTimeout(r, 5)); return { models: [m("openai", "gpt-5.1")], state: "ok" }; })]);
    await Promise.all([refreshReachable(w.options, ISS, A), refreshReachable(w.options, ISS, A)]);
    expect(reads).toBe(1);
    await Promise.all([refreshReachable(w.options, ISS, A), refreshReachable(w.options, ISS, B)]);
    expect(reads).toBe(3);
    expect((await w.store.read(ISS, B))!.companyId).toBe(B);
  });
  it("the checks a run makes are bounded: at most the limit across all sources, the dearest and the cheapest first", async () => {
    const sent: string[] = [];
    const many = Array.from({ length: 20 }, (_, i) => m("openai", `gpt-${String(i)}`, { prices: { inputMicrosPerMTok: 1_000_000 + i * 1000, outputMicrosPerMTok: 5_000_000, basis: "list" } }));
    const w = world(() => [openai(async () => ({ models: many, state: "ok" }), sent)]);
    const snap = await refreshReachable({ ...w.options, maxChecks: 3 }, ISS, A);
    expect(sent).toEqual(["gpt-19", "gpt-0", "gpt-18"]);
    expect(snap.models.filter((x) => x.toolUse === "passed")).toHaveLength(3);
  });
});

describe("keeping what was checked", () => {
  it("carries a check made for the same version whatever its age (checkDue says when it is asked again), a refusal for a day only, and a press asks again what is unavailable or unchecked; a source's own 'unavailable' is never overridden", () => {
    const before = [m("openai", "kept", { toolUse: "passed", structuredOutput: "tool", checkedAt: T0, checkedVersion: "kept" }), m("openai", "denied", { availability: { state: "unavailable", reason: "key_cannot_use" }, checkedAt: T0, checkedVersion: "denied" }),
      m("bedrock", "b", { toolUse: "passed", structuredOutput: "tool", checkedAt: T0, checkedVersion: "b" })];
    const fresh = [m("openai", "kept"), m("openai", "denied"), m("openai", "new"), m("bedrock", "b", { availability: { state: "unavailable", reason: "not_switched_on" } })];
    const out = carryChecks(fresh, before, T0 + 1000, (x) => x.id);
    expect(out[0]).toMatchObject({ toolUse: "passed", checkedAt: T0 });
    // A refusal stands for a day (so refused models do not use the checks at every refresh); after it, or on a press, the model is asked again.
    expect(out[1]!.availability).toMatchObject({ state: "unavailable", reason: "key_cannot_use" });
    expect(out[2]).toMatchObject({ toolUse: "unchecked" });
    expect(out[3]!.availability).toMatchObject({ reason: "not_switched_on" });
    expect(carryChecks(fresh, before, T0 + 86_400_000, (x) => x.id)[1]!.availability).toEqual({ state: "ready" });
    expect(carryChecks(fresh, before, T0 + 1000, (x) => x.id, true)[1]!.availability).toEqual({ state: "ready" });
    // A pass is carried at any age: only a new answer replaces it (a check that cannot be made must not hide the model).
    expect(carryChecks(fresh, before, T0 + 30 * 86_400_000, (x) => x.id)[0]).toMatchObject({ toolUse: "passed", checkedAt: T0 });
    // A row whose check taught nothing (a 400, no answer) is carried, and asked again on a press.
    const waiting = [m("openai", "kept", { toolUse: "unchecked", structuredOutput: "unchecked", checkedAt: T0, checkedVersion: "kept" })];
    expect(carryChecks([m("openai", "kept")], waiting, T0 + 1000, (x) => x.id)[0]).toMatchObject({ checkedAt: T0 });
    expect(carryChecks([m("openai", "kept")], waiting, T0 + 1000, (x) => x.id, true)[0]!.checkedAt).toBeUndefined();
  });
  it("a source's strict word survives a carried check unless the check said the shape was not filled", () => {
    const before = [m("openrouter", "s", { toolUse: "passed", structuredOutput: "tool", checkedAt: T0, checkedVersion: "s" }), m("openrouter", "n", { toolUse: "passed", structuredOutput: "none", checkedAt: T0, checkedVersion: "n" })];
    const out = carryChecks([m("openrouter", "s", { structuredOutput: "strict" }), m("openrouter", "n", { structuredOutput: "strict" })], before, T0, (x) => x.id);
    expect(out.map((x) => x.structuredOutput)).toEqual(["strict", "none"]);
  });
  it("the stored list is bounded and ordered: usable first, dearest first", () => {
    const rows = [m("openai", "b"), m("openai", "dear", { prices: { inputMicrosPerMTok: 9_000_000, outputMicrosPerMTok: 9_000_000, basis: "list" } }), m("openai", "gone", { availability: { state: "unavailable", reason: "retired" } }), m("openai", "a")];
    expect(boundedModels(rows).map((x) => x.id)).toEqual(["dear", "a", "b", "gone"]);
    expect(boundedModels(Array.from({ length: 300 }, (_, i) => m("openai", `m${String(i)}`)))).toHaveLength(200);
  });
});

describe("reading and marking", () => {
  it("a read under a day returns what is stored; a read over a day refreshes it first; a source that fails keeps its last list", async () => {
    let reads = 0; let fail = false;
    const w = world(() => [openai(async () => { reads++; if (fail) throw new Error("x"); return { models: [m("openai", "gpt-5.1")], state: "ok" }; })]);
    expect((await readReachable(w.options, ISS, A)).refreshed).toBe(true);
    expect(reads).toBe(1);
    w.advance(REACHABLE_REFRESH_AFTER_MS - 1); expect((await readReachable(w.options, ISS, A)).refreshed).toBe(false);
    expect(reads).toBe(1);
    w.advance(2); expect((await readReachable(w.options, ISS, A)).refreshed).toBe(true);
    expect(reads).toBe(2);
    w.advance(REACHABLE_REFRESH_AFTER_MS); fail = true;
    const after = await readReachable(w.options, ISS, A);
    // The source did not answer: its last models stand, with the source marked failed.
    expect(after.snapshot.models.map((x) => x.id)).toEqual(["gpt-5.1"]);
    expect(after.snapshot.sources[0]).toMatchObject({ state: "failed", reason: "list_unavailable" });
  });
  it("a denied call marks that model unavailable at once, with a fixed reason and words, and makes the snapshot stale so the next read refreshes", async () => {
    const w = world(() => [openai(async () => ({ models: [m("openai", "gpt-5.1"), m("openai", "other")], state: "ok" }))]);
    await refreshReachable(w.options, ISS, A);
    expect(await markDenied(w.options, ISS, A, "openai", "gpt-5.1", "key_cannot_use")).toBe(true);
    const stored = (await w.store.read(ISS, A))!;
    expect(stored.models.find((x) => x.id === "gpt-5.1")!.availability).toMatchObject({ state: "unavailable", reason: "key_cannot_use" });
    expect(stored.models.find((x) => x.id === "other")!.availability.state).toBe("ready");
    expect(stored.takenAt).toBeLessThanOrEqual(T0 - REACHABLE_REFRESH_AFTER_MS + 0);
    // Nothing to mark: no snapshot, an unknown model, or already unavailable.
    expect(await markDenied(w.options, ISS, B, "openai", "gpt-5.1", "key_cannot_use")).toBe(false);
    expect(await markDenied(w.options, ISS, A, "openai", "nope", "key_cannot_use")).toBe(false);
    expect(await markDenied(w.options, ISS, A, "openai", "gpt-5.1", "key_cannot_use")).toBe(false);
  });
});

describe("the store", () => {
  const dynamo = () => {
    const wire = new WireDynamo(["records"]);
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
    return { wire, db, store: new DynamoReachableStore(db, "records") };
  };
  it("keeps one item per company under the company's own partition, reads it back exactly, and never another company's", async () => {
    const { wire, store } = dynamo();
    const snap = { v: 1 as const, companyId: A, takenAt: T0, sources: [], models: [m("openai", "gpt-5.1")] };
    await store.write(ISS, A, snap);
    expect(await store.read(ISS, A)).toEqual(snap);
    expect(await store.read(ISS, B)).toBeUndefined();
    expect(wire.calls.filter((c) => c.operation === "PutItem").every((c) => c.keys[0]!.pk === recordsPartition(ISS, A) && c.keys[0]!.sk === REACHABLE_SORT_KEY)).toBe(true);
    await expect(store.write(ISS, B, snap)).rejects.toThrow();
  });
  it("an item that does not read exactly (damaged text, another company's snapshot) is no snapshot, never a partial one", async () => {
    const { db, store } = dynamo();
    const foreign = JSON.stringify({ v: 1, companyId: B, takenAt: T0, sources: [], models: [] });
    await db.put("records", { pk: recordsPartition(ISS, A), sk: REACHABLE_SORT_KEY, v: 1, snapshot: foreign });
    expect(await store.read(ISS, A)).toBeUndefined();
    await db.put("records", { pk: recordsPartition(ISS, A), sk: REACHABLE_SORT_KEY, v: 1, snapshot: "{not json" });
    expect(await store.read(ISS, A)).toBeUndefined();
    await db.put("records", { pk: recordsPartition(ISS, A), sk: REACHABLE_SORT_KEY, v: 2, snapshot: foreign });
    expect(await store.read(ISS, A)).toBeUndefined();
  });
});

describe("the signed route", () => {
  const claims = (cid: string) => ({ iss: ISS, aud: REACHABLE_MODELS_AUDIENCE as typeof REACHABLE_MODELS_AUDIENCE, jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 2, cid });
  const route = (cid = A) => {
    let reads = 0;
    const w = world(() => [openai(async () => { reads++; return { models: [m("openai", "gpt-5.1")], state: "ok" }; })]);
    const options: ReachableRouteOptions = { ...w.options, verify: async (t) => (t === "good" ? claims(cid) : undefined) };
    return { w, options, reads: () => reads };
  };
  const call = (options: ReachableRouteOptions, method: string, cid: string, headers: Record<string, string> = { authorization: "Bearer good" }) => answerReachableModels(options, { method, url: `/v1/service/companies/${cid}/reachable-models`, headers });
  it("answers the company in the signed token, and only that company: another's path is an unsigned call", async () => {
    const r = route();
    expect((await call(r.options, "GET", A)).status).toBe(200);
    expect((await call(r.options, "GET", B)).status).toBe(401);
    expect((await call(r.options, "GET", A, {})).status).toBe(401);
    expect((await call(r.options, "GET", A, { authorization: "Bearer bad" })).status).toBe(401);
    expect((await call(r.options, "GET", A, { authorization: "Bearer good", "x-api-key": "k" })).status).toBe(401);
    expect((await call(r.options, "DELETE", A)).status).toBe(404);
    expect((await answerReachableModels(r.options, { method: "GET", url: "/v1/service/companies/org_x/reachable-models", headers: {} })).status).toBe(404);
    expect(REACHABLE_MODELS_PATH.test(`/v1/service/companies/${A}/reachable-models?x=1`)).toBe(true);
  });
  it("another service's token never opens it (its own audience)", () => {
    expect(REACHABLE_MODELS_TOKEN_KIND.parse(claims(A))).toBeDefined();
    expect(REACHABLE_MODELS_TOKEN_KIND.parse({ ...claims(A), aud: "rovara-model-gateway-offered-models" })).toBeUndefined();
    expect(REACHABLE_MODELS_TOKEN_KIND.parse({ ...claims(A), extra: 1 })).toBeUndefined();
  });
  it("a read refreshes when nothing is stored, says none for a company with nothing, and a press on demand is limited to one a short while", async () => {
    const r = route();
    const first = await call(r.options, "GET", A);
    expect(first.body).toMatchObject({ state: "available", refreshed: true, stale: false, snapshot: { companyId: A } });
    expect(r.reads()).toBe(1);
    const again = await call(r.options, "GET", A);
    expect(again.body).toMatchObject({ refreshed: false });
    expect(r.reads()).toBe(1);
    const press = await call(r.options, "POST", A);
    expect(press.body).toMatchObject({ state: "available", refreshed: true });
    expect(r.reads()).toBe(2);
    expect((await call(r.options, "POST", A)).body).toMatchObject({ refreshed: false });
    expect(r.reads()).toBe(2);
    r.w.advance(31_000);
    await call(r.options, "POST", A);
    expect(r.reads()).toBe(3);
    const none = world(() => []);
    const quiet: ReachableRouteOptions = { ...none.options, adapters: async () => [], verify: async () => claims(B), store: new (class extends MemoryReachableStore { override async write(): Promise<boolean> { throw new Error("down"); } })() };
    expect((await call(quiet, "GET", B, { authorization: "Bearer good" })).status).toBe(503);
  });
  it("what it answers holds no key, role ARN or address", async () => {
    const r = route();
    const text = JSON.stringify((await call(r.options, "GET", A)).body);
    expect(text).not.toMatch(/arn:aws|sk-|https?:\/\/|authorization|bearer/iu);
  });
});
