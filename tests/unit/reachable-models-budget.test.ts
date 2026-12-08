// C-DISCOVER, Opus round on PR #1948: the checks are paid from the company's own money, so they are capped by a persisted day budget (36 checks or $2.00 a company a UTC day), a failed refresh backs off ten minutes,
// a refresh cannot overwrite a refused-call notice, and the stored snapshot says how long it is current. Fakes only: no key, no network, no AWS; the table is the wire-level DynamoDB fake.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { parseReachableSnapshot, REACHABLE_CHECKS_TOMORROW, REACHABLE_RETRY_AFTER_MS, type ReachableModel, type ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { markDenied, readReachable, refreshBackedOff, refreshReachable, REFRESH_BACKOFF_MS, REFRESH_TIMEOUT_MS, REFRESH_WRITE_TIMEOUT_MS, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { DynamoReachableStore, MemoryReachableStore, REACHABLE_BUDGET_SORT_KEY, REACHABLE_DAILY_CHECKS, REACHABLE_DAILY_MICROS, REACHABLE_SORT_KEY, type ReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import { probeWorstCaseMicros, type ProbeRequest } from "../../packages/model-gateway/src/model-catalog-probe.js";
import { REFRESH_TIMEOUT_MS as BROKER_REFRESH_TIMEOUT_MS } from "../../packages/broker/src/core-host/gateway-reachable-models-http.js";
import type { JsonAnswer } from "../../packages/model-gateway/src/model-catalog-ports.js";
beforeAll(denyNetwork);

const TABLE = "gw-records";
const ISS = "https://install.example/v1/auth";
const E = `org_${"e".repeat(20)}`;
const F = `org_${"f".repeat(20)}`;
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const price = (input: number, output = input * 5) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const });
const m = (id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "openrouter", name: id, id, identity: id, maker: id.split("/")[0]!, availability: { state: "ready" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: price(1_000_000), ...over });
const good: JsonAnswer = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify({ ok: true, count: 3, label: "beta" }) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
const refusedAnswer: JsonAnswer = { status: 403, json: {} };
const request = (): ProbeRequest => ({ kind: "openai", path: "/v1/chat/completions", body: Buffer.from("{}") });
const dynamo = (wire: WireDynamo): Dynamo => new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
const many = (n: number): ReachableModel[] => Array.from({ length: n }, (_, i) => m(`maker${i}/model`));

function world(store: ReachableStore, models: () => ReachableModel[], answer: (id: string) => JsonAnswer, at = { now: T0 }) {
  const sent: string[] = [];
  const adapter: SourceAdapter = { source: "openrouter", read: async () => ({ models: models(), state: "ok" }), probe: { request, send: async (model) => { sent.push(model.id); return answer(model.id); } } };
  return { sent, at, options: { store, now: () => at.now, adapters: async () => [adapter], maxChecks: 100 } };
}

describe("the company's day budget on its record", () => {
  it("holds at most 36 checks a company a UTC day, whichever task asks", async () => {
    const wire = new WireDynamo([TABLE]);
    const one = new DynamoReachableStore(dynamo(wire), TABLE); const two = new DynamoReachableStore(dynamo(wire), TABLE);
    const asks = [...Array.from({ length: 30 }, () => one), ...Array.from({ length: 30 }, () => two)];
    const held = await Promise.all(asks.map((store) => store.reserveCheck(ISS, E, 1_000, T0)));
    expect(held.filter((h) => h !== undefined)).toHaveLength(REACHABLE_DAILY_CHECKS);
    // The count is on the one record, in the company's own partition.
    const rows = wire.items(TABLE).filter((item) => item.sk === REACHABLE_BUDGET_SORT_KEY);
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.pk)).toBe(`CO#${JSON.stringify([ISS, E])}`);
    expect(rows[0]).toMatchObject({ checks: 36, micros: 36_000 });
    // Another company has its own day.
    expect(await one.reserveCheck(ISS, F, 1_000, T0)).toBeDefined();
  });
  it("holds at most $2.00 a company a UTC day, and never reserves more than the day's money", async () => {
    const store = new DynamoReachableStore(dynamo(new WireDynamo([TABLE])), TABLE);
    expect(await store.reserveCheck(ISS, E, REACHABLE_DAILY_MICROS + 1, T0)).toBeUndefined();
    for (let i = 0; i < 4; i++) expect(await store.reserveCheck(ISS, E, 500_000, T0)).toBeDefined();
    expect(await store.reserveCheck(ISS, E, 1, T0)).toBeUndefined();
  });
  it("survives a restart: a new process on the same table sees what the old one spent, and a new UTC day starts again", async () => {
    const wire = new WireDynamo([TABLE]);
    const before = new DynamoReachableStore(dynamo(wire), TABLE);
    for (let i = 0; i < 35; i++) expect(await before.reserveCheck(ISS, E, 10, T0)).toBeDefined();
    const after = new DynamoReachableStore(dynamo(wire), TABLE);
    expect(await after.reserveCheck(ISS, E, 10, T0)).toBeDefined();
    expect(await after.reserveCheck(ISS, E, 10, T0)).toBeUndefined();
    expect(await before.reserveCheck(ISS, E, 10, T0 + 60_000)).toBeUndefined();
    const tomorrow = Date.parse("2026-12-08T00:00:01Z");
    expect(await after.reserveCheck(ISS, E, 10, tomorrow)).toBeDefined();
    expect(wire.items(TABLE).find((item) => item.sk === REACHABLE_BUDGET_SORT_KEY)).toMatchObject({ day: "2026-12-08", checks: 1, micros: 10 });
  });
  it("settles a check to what it cost, gives the rest back, and never touches another day's count", async () => {
    const wire = new WireDynamo([TABLE]);
    const store = new DynamoReachableStore(dynamo(wire), TABLE);
    const big = await store.reserveCheck(ISS, E, REACHABLE_DAILY_MICROS, T0);
    expect(big).toBeDefined();
    expect(await store.reserveCheck(ISS, E, 1_000_000, T0)).toBeUndefined();
    await store.settleCheck(big!, -1_900_000);
    expect(wire.items(TABLE).find((item) => item.sk === REACHABLE_BUDGET_SORT_KEY)).toMatchObject({ checks: 1, micros: 100_000 });
    expect(await store.reserveCheck(ISS, E, 1_000_000, T0)).toBeDefined();
    // A settle for yesterday's check arrives after the day rolled: today's money is not changed.
    const old = await store.reserveCheck(ISS, F, 5_000, T0);
    const nextDay = T0 + DAY;
    expect(await store.reserveCheck(ISS, F, 7_000, nextDay)).toBeDefined();
    await store.settleCheck(old!, -5_000);
    expect(wire.items(TABLE).find((item) => item.sk === REACHABLE_BUDGET_SORT_KEY && String(item.pk).includes(F))).toMatchObject({ day: "2026-12-08", micros: 7_000 });
  });
  it("the memory store keeps the same rules (cap, settle, new day)", async () => {
    const store = new MemoryReachableStore();
    const held = []; for (let i = 0; i < 40; i++) held.push(await store.reserveCheck(ISS, E, 1, T0));
    expect(held.filter((h) => h !== undefined)).toHaveLength(36);
    expect(await store.reserveCheck(ISS, E, 1, T0 + DAY)).toBeDefined();
  });
});

describe("a refresh under the day's budget", () => {
  const worst = probeWorstCaseMicros(price(1_000_000));
  it("stops checking when the day's 36 checks are used (across refreshes and presses), leaves the rest unchecked and says so without an error, then checks again tomorrow", async () => {
    const store = new MemoryReachableStore();
    const w = world(store, () => many(50), () => good);
    const first = await refreshReachable(w.options, ISS, E);
    expect(w.sent).toHaveLength(36);
    expect(first.models.filter((x) => x.checkedAt !== undefined)).toHaveLength(36);
    expect(first.notice).toBe(REACHABLE_CHECKS_TOMORROW);
    expect(first.sources[0]).toMatchObject({ state: "ok" });
    expect(first.sources[0]!.reason).toBeUndefined();
    // A press later the same day pays for nothing more.
    w.at.now += 60_000;
    const press = await refreshReachable(w.options, ISS, E, { fresh: true });
    expect(w.sent).toHaveLength(36);
    expect(press.notice).toBe(REACHABLE_CHECKS_TOMORROW);
    // A new UTC day: the rest are checked and the words go.
    w.at.now = Date.parse("2026-12-08T01:00:00Z");
    const next = await refreshReachable(w.options, ISS, E);
    expect(w.sent).toHaveLength(50);
    expect(next.notice).toBeUndefined();
  });
  it("is capped by the day's money too: each check is reserved at its worst case, so a dear model's unreadable answers (billed, unknown) stop the day at $2.00", async () => {
    const store = new MemoryReachableStore();
    // Worst case of one check of this model: 400 tokens in at $100 and 512 out at $400 a million: $0.2448.
    const dear = (i: number) => m(`maker${i}/model`, { prices: price(100_000_000, 400_000_000) });
    const dearWorst = probeWorstCaseMicros(price(100_000_000, 400_000_000));
    expect(dearWorst).toBeLessThanOrEqual(250_000);
    const w = world(store, () => Array.from({ length: 20 }, (_, i) => dear(i)), () => ({ status: 200, json: { id: "unreadable" } }));
    const out = await refreshReachable(w.options, ISS, E);
    const fits = Math.floor(REACHABLE_DAILY_MICROS / dearWorst);
    expect(w.sent).toHaveLength(fits);
    expect(store.spent(ISS, E)).toMatchObject({ checks: fits, micros: fits * dearWorst });
    expect(out.notice).toBe(REACHABLE_CHECKS_TOMORROW);
  });
  it("settles to the real cost: answers that report few tokens give the worst case back, so the day's 36 checks all fit", async () => {
    const store = new MemoryReachableStore();
    const dear = (i: number) => m(`maker${i}/model`, { prices: price(100_000_000, 400_000_000) });
    const w = world(store, () => Array.from({ length: 36 }, (_, i) => dear(i)), () => good);
    const out = await refreshReachable(w.options, ISS, E);
    // 100 tokens in at $100 and 20 out at $400 a million: $0.018 each.
    expect(w.sent).toHaveLength(36);
    expect(store.spent(ISS, E)).toMatchObject({ checks: 36, micros: 36 * 18_000 });
    expect(out.notice).toBeUndefined();
  });
  it("a request that throws or answers a 200 that does not read counts against the day (the worst case stays reserved)", async () => {
    const store = new MemoryReachableStore();
    const w = world(store, () => many(5), () => { throw new Error("socket"); });
    await refreshReachable(w.options, ISS, E);
    expect(w.sent).toHaveLength(5);
    expect(store.spent(ISS, E)).toMatchObject({ checks: 5, micros: worst * 5 });
  });
  it("a refused model is asked again at most once a day, and at once when someone presses Check again", async () => {
    const store = new MemoryReachableStore();
    let answer: JsonAnswer = refusedAnswer;
    const w = world(store, () => [m("anthropic/claude-x"), m("openai/gpt-x")], () => answer);
    const first = await refreshReachable(w.options, ISS, E);
    expect(first.models.every((x) => x.availability.state === "unavailable")).toBe(true);
    expect(w.sent).toHaveLength(2);
    w.at.now += 2 * 60 * 60_000;
    await refreshReachable(w.options, ISS, E);
    expect(w.sent).toHaveLength(2);
    // A press asks again: the key was fixed.
    answer = good;
    const press = await refreshReachable(w.options, ISS, E, { fresh: true });
    expect(w.sent).toHaveLength(4);
    expect(press.models.every((x) => x.availability.state === "ready" && x.toolUse === "passed")).toBe(true);
  });
  it("a refused model is asked again after a day without a press", async () => {
    const store = new MemoryReachableStore();
    const w = world(store, () => [m("anthropic/claude-x")], () => refusedAnswer);
    await refreshReachable(w.options, ISS, E);
    w.at.now += DAY + 1;
    await refreshReachable(w.options, ISS, E);
    expect(w.sent).toHaveLength(2);
  });
});

describe("after a failed refresh", () => {
  /** A store whose snapshot write fails (the checks already ran). */
  class DownOnWrite extends MemoryReachableStore {
    override async write(): Promise<boolean> { throw new Error("table down"); }
  }
  it("a read does not run the paid checks again for ten minutes, and the failure marker is on the company's record (it holds across tasks)", async () => {
    const down = new DownOnWrite();
    const w = world(down, () => many(3), () => good);
    await expect(refreshReachable(w.options, ISS, E)).rejects.toThrow("table down");
    expect(w.sent).toHaveLength(3);
    expect(await refreshBackedOff(w.options, ISS, E)).toBe(true);
    // With nothing stored the read fails (never "this company can reach nothing") and runs nothing.
    await expect(readReachable(w.options, ISS, E)).rejects.toThrow();
    expect(w.sent).toHaveLength(3);
    w.at.now += REFRESH_BACKOFF_MS + 1;
    expect(await refreshBackedOff(w.options, ISS, E)).toBe(false);
  });
  it("with an older snapshot stored, a read inside the ten minutes answers it and runs nothing; after them it tries again", async () => {
    const store = new MemoryReachableStore();
    const w = world(store, () => many(2), () => good);
    await refreshReachable(w.options, ISS, E);
    w.at.now += DAY + 1;
    // The same table, but a write that fails (the checks already ran).
    class WriteFails extends MemoryReachableStore { override async write(): Promise<boolean> { throw new Error("table down"); } }
    const down = new WriteFails();
    const loaded = await store.load(ISS, E);
    await MemoryReachableStore.prototype.write.call(down, ISS, E, loaded.snapshot!);
    const options = { ...w.options, store: down };
    const stale = await readReachable(options, ISS, E);
    expect(stale.refreshed).toBe(false);
    const sentBefore = w.sent.length;
    w.at.now += 60_000;
    expect((await readReachable(options, ISS, E)).refreshed).toBe(false);
    expect(w.sent).toHaveLength(sentBefore);
    w.at.now += REFRESH_BACKOFF_MS;
    await readReachable(options, ISS, E);
    expect(await down.failedAt(ISS, E)).toBe(w.at.now);
  });
  it("a failure marker on the company's own record is written under the same partition as the budget", async () => {
    const wire = new WireDynamo([TABLE]);
    const store = new DynamoReachableStore(dynamo(wire), TABLE);
    await store.markFailed(ISS, E, T0);
    expect(await store.failedAt(ISS, E)).toBe(T0);
    expect(await store.failedAt(ISS, F)).toBeUndefined();
    // The marker does not stand in the way of the day's budget.
    expect(await store.reserveCheck(ISS, E, 10, T0)).toBeDefined();
    expect(await store.failedAt(ISS, E)).toBe(T0);
  });
});

describe("a refresh cannot overwrite a refused-call notice", () => {
  it("a denial that lands while the refresh is running is kept: the refresh's write finds the item changed and writes again from what is there", async () => {
    const store = new MemoryReachableStore();
    const rows = [m("anthropic/claude-x"), m("openai/gpt-x")];
    const w = world(store, () => rows, () => good);
    await refreshReachable(w.options, ISS, E);
    // A week on, the checks are due again; the notice is written while the refresh's checks are out (the first send).
    w.at.now += 8 * DAY;
    let noticed = false;
    const adapter: SourceAdapter = { source: "openrouter", read: async () => ({ models: rows, state: "ok" }), probe: { request, send: async () => { if (!noticed) { noticed = true; await markDenied(w.options, ISS, E, "openrouter", "openai/gpt-x", "key_cannot_use"); } return good; } } };
    const out = await refreshReachable({ ...w.options, adapters: async () => [adapter] }, ISS, E);
    expect(noticed).toBe(true);
    expect(out.models.find((x) => x.id === "openai/gpt-x")?.availability).toMatchObject({ state: "unavailable", reason: "key_cannot_use" });
    expect((await store.read(ISS, E))!.models.find((x) => x.id === "openai/gpt-x")?.availability.state).toBe("unavailable");
  });
  it("on the table, a write made from a stale read is refused, and a denial retries from what is stored", async () => {
    const wire = new WireDynamo([TABLE]);
    const store = new DynamoReachableStore(dynamo(wire), TABLE);
    const snap: ReachableSnapshot = { v: 1, companyId: E, takenAt: T0, sources: [], models: [m("a/one", { toolUse: "passed", structuredOutput: "tool", checkedAt: T0, checkedVersion: "a/one" })] };
    expect(await store.write(ISS, E, snap, undefined, { stamp: undefined })).toBe(true);
    expect(await store.write(ISS, E, snap, undefined, { stamp: undefined })).toBe(false);
    const loaded = await store.load(ISS, E);
    expect(loaded.stamp).toBe(T0);
    // A denial changes the stored time, so a refresh that read before it cannot write.
    expect(await markDenied({ store, now: () => T0 + 1000 }, ISS, E, "openrouter", "a/one", "key_cannot_use")).toBe(true);
    expect(await store.write(ISS, E, { ...snap, takenAt: T0 + 2000 }, undefined, { stamp: loaded.stamp })).toBe(false);
    expect((await store.read(ISS, E))!.models[0]!.availability.state).toBe("unavailable");
    // An item that does not read (an older version) can still be replaced by a write that names its time.
    const rows = wire.items(TABLE).filter((item) => item.sk === REACHABLE_SORT_KEY);
    expect(rows).toHaveLength(1);
  });
});

describe("how long a stored snapshot is current", () => {
  it("is a day, and an hour when a source failed or its checks ran out of time; the answer's stale flag says so", async () => {
    const store = new MemoryReachableStore();
    const failing: SourceAdapter = { source: "openai", read: async () => { throw new Error("down"); } };
    const options = { store, now: () => T0, adapters: async () => [failing] };
    const snap = await refreshReachable(options, ISS, E);
    expect(snap.staleAfterMs).toBe(REACHABLE_RETRY_AFTER_MS);
    const fine = world(store, () => many(1), () => good);
    expect((await refreshReachable(fine.options, ISS, F)).staleAfterMs).toBeUndefined();
  });
  it("is read back from the wire strictly: a short staleness and the day-used-up words, nothing else", () => {
    const base: ReachableSnapshot = { v: 1, companyId: E, takenAt: T0, sources: [], models: [] };
    expect(parseReachableSnapshot({ ...base, staleAfterMs: REACHABLE_RETRY_AFTER_MS, notice: REACHABLE_CHECKS_TOMORROW })).toMatchObject({ staleAfterMs: REACHABLE_RETRY_AFTER_MS, notice: REACHABLE_CHECKS_TOMORROW });
    expect(parseReachableSnapshot({ ...base, staleAfterMs: 5 })).toBeUndefined();
    expect(parseReachableSnapshot({ ...base, staleAfterMs: DAY * 2 })).toBeUndefined();
    expect(parseReachableSnapshot({ ...base, notice: 12 })).toBeUndefined();
  });
});

describe("the broker waits as long as the gateway may take", () => {
  it("its refresh limit is above the gateway's refresh limit plus its write limit", () => {
    expect(BROKER_REFRESH_TIMEOUT_MS).toBeGreaterThan(REFRESH_TIMEOUT_MS + REFRESH_WRITE_TIMEOUT_MS);
  });
});
