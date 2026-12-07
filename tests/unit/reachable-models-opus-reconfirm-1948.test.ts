// Opus re-confirm probes on PR #1948 (C-DISCOVER), head 7a6abea47: the MF1, MF2 and day-reset fixes hold, and an endpoint price that overflows to Infinity is absurd too (fixed in this round). Fakes only: no key, no network, no AWS.
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { proposalInput, type ReachableModel } from "../../packages/gateway-client/src/reachable-models.js";
import { carryChecks, refreshReachable, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { DynamoReachableStore, MemoryReachableStore, REACHABLE_DAILY_CHECKS } from "../../packages/model-gateway/src/reachable-models-store.js";
import { openRouterEndpointFacts } from "../../packages/model-gateway/src/reachable-models-parse.js";
beforeAll(denyNetwork);

const TABLE = "gw-records";
const ISS = "https://install.example/v1/auth";
const E = `org_${"e".repeat(20)}`;
const F = `org_${"f".repeat(20)}`;
const T0 = Date.parse("2026-12-07T12:00:00Z");
const price = (input: number, output = input * 5) => ({ inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list" as const });
const m = (id: string, over: Partial<ReachableModel> = {}): ReachableModel => ({ source: "anthropic", name: id, id, identity: id, maker: id.split("/")[0]!, availability: { state: "unchecked" }, toolUse: "unchecked", structuredOutput: "unchecked", prices: price(3_000_000), ...over });
const dynamo = (wire: WireDynamo): Dynamo => new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
const passedOld = (over: Partial<ReachableModel> = {}) => m("anthropic/claude-x", { availability: { state: "ready" }, toolUse: "passed", structuredOutput: "tool", checkedAt: T0 - 60_000, checkedVersion: "anthropic/claude-x", ...over });
const v = (x: ReachableModel) => x.id;

describe("carryChecks: ready is carried only where it should be", () => {
  it("a price rise keeps ready but the row carries the FRESH (higher) price", () => {
    const [row] = carryChecks([m("anthropic/claude-x", { prices: price(9_000_000) })], [passedOld()], T0, v);
    expect(row).toMatchObject({ availability: { state: "ready" }, prices: { inputMicrosPerMTok: 9_000_000 } });
  });
  it("an unpriced fresh row (absurd endpoint) may carry ready but is never a proposal candidate", () => {
    const fresh = m("anthropic/claude-x"); delete fresh.prices;
    const rows = carryChecks([fresh], [passedOld()], T0, v);
    expect(rows[0]!.prices).toBeUndefined();
    expect(proposalInput({ models: rows }, T0).candidates).toHaveLength(0);
  });
  it("a row from a removed source, or the same id on another source, is not carried", () => {
    expect(carryChecks([], [passedOld()], T0, v)).toEqual([]);
    const [other] = carryChecks([m("anthropic/claude-x", { source: "openrouter" })], [passedOld()], T0, v);
    expect(other!.availability.state).toBe("unchecked");
  });
  it("a fresh unavailable row, a new version, a failed tool check or a key_cannot_use notice (no checkedAt) do not carry ready", () => {
    expect(carryChecks([m("anthropic/claude-x", { availability: { state: "unavailable", reason: "key_cannot_use", message: "x" } })], [passedOld()], T0, v)[0]!.availability.state).toBe("unavailable");
    expect(carryChecks([m("anthropic/claude-x")], [passedOld({ checkedVersion: "old" })], T0, v)[0]!.availability.state).toBe("unchecked");
    expect(carryChecks([m("anthropic/claude-x")], [passedOld({ toolUse: "failed" })], T0, v)[0]!.availability.state).toBe("unchecked");
    const noted = passedOld(); delete noted.checkedAt; delete noted.checkedVersion;
    expect(carryChecks([m("anthropic/claude-x")], [noted], T0, v)[0]!.availability.state).toBe("unchecked");
  });
  it("another company's snapshot is never the basis of a refresh", async () => {
    const store = new MemoryReachableStore();
    const sent: string[] = [];
    const adapter: SourceAdapter = { source: "anthropic", read: async () => ({ models: [m("anthropic/claude-x")], state: "needs_attention", reason: "key_cannot_list" }), probe: { request: () => ({ kind: "openai" as const, path: "/v1/chat/completions", body: Buffer.from("{}") }), send: async (x) => { sent.push(x.id); return { status: 429, json: {} }; } } };
    await store.write(ISS, E, { v: 1, companyId: E, takenAt: T0 - 1000, sources: [], models: [passedOld()] } as never);
    const snap = await refreshReachable({ store, now: () => T0, adapters: async () => [adapter] }, ISS, F);
    expect(snap.models[0]!.availability.state).toBe("unchecked");
  });
});

describe("MF2 class: an absurd endpoint price in any spelling leaves the model unpriced", () => {
  const facts = (prompt: unknown) => openRouterEndpointFacts({ data: { endpoints: [{ pricing: { prompt, completion: "0.00001" }, supported_parameters: ["tools"] }] } });
  it("over 1e12 (decimal)", () => { expect(facts("2")).toMatchObject({ absurd: true }); });
  it("an exponent that overflows to Infinity", () => { expect(facts("1e400")?.prices).toBeUndefined(); expect(facts("1e400")).toMatchObject({ absurd: true }); });
});

describe("day budget: forward-only and atomic", () => {
  it("memory store: a clock behind the stored day cannot reset or add", async () => {
    const s = new MemoryReachableStore();
    for (let i = 0; i < REACHABLE_DAILY_CHECKS; i++) expect(await s.reserveCheck(ISS, E, 1, T0)).toBeDefined();
    expect(await s.reserveCheck(ISS, E, 1, T0)).toBeUndefined();
    expect(await s.reserveCheck(ISS, E, 1, T0 - 86_400_000)).toBeUndefined();
    expect(s.spent(ISS, E)?.checks).toBe(REACHABLE_DAILY_CHECKS);
  });
  it("memory store: 100 concurrent reserves give exactly 36", async () => {
    const s = new MemoryReachableStore();
    const got = await Promise.all(Array.from({ length: 100 }, () => s.reserveCheck(ISS, E, 1, T0)));
    expect(got.filter((g) => g !== undefined)).toHaveLength(REACHABLE_DAILY_CHECKS);
  });
  it("dynamo store: concurrent reserves on two tasks give exactly 36, a behind clock gets none, and the next day starts fresh", async () => {
    const wire = new WireDynamo([TABLE]);
    const a = new DynamoReachableStore(dynamo(wire), TABLE); const b = new DynamoReachableStore(dynamo(wire), TABLE);
    const got = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? a : b).reserveCheck(ISS, E, 1, T0)));
    expect(got.filter((g) => g !== undefined)).toHaveLength(REACHABLE_DAILY_CHECKS);
    expect(await a.reserveCheck(ISS, E, 1, T0 - 86_400_000)).toBeUndefined();
    expect(await b.reserveCheck(ISS, E, 1, T0 + 86_400_000)).toMatchObject({ day: "2026-12-08" });
    expect(await a.reserveCheck(ISS, E, 1, T0)).toBeUndefined();
  });
  it("dynamo store: markFailed before any check does not block the day from starting", async () => {
    const s = new DynamoReachableStore(dynamo(new WireDynamo([TABLE])), TABLE);
    await s.markFailed(ISS, E, T0);
    expect(await s.reserveCheck(ISS, E, 1, T0)).toBeDefined();
  });
});
