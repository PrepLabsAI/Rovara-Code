// Opus review of PR #1948 (C-DISCOVER). The probes the review wrote showed each finding while the defect was there ("DEFECT" tests that passed on head 55d76adf1); each now pins the FIXED behaviour.
// Fakes only: no key, no network, no AWS.
import { describe, expect, it } from "vitest";
import { parseReachableModel, proposalInput, REACHABLE_PROBE_AGAIN_AFTER_MS, REACHABLE_RETRY_AFTER_MS, type ReachableModel, type ReachableSnapshot } from "../../packages/gateway-client/src/reachable-models.js";
import { markDenied, readReachable, refreshReachable, type SourceAdapter } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { checkDue, PROBE_RETRY_AFTER_MS, runCompanyProbes } from "../../packages/model-gateway/src/reachable-models-probe.js";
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
const claims = (cid: string) => ({ iss: ISS, aud: "rovara-model-gateway-reachable-models" as const, jti: "11111111-1111-4111-8111-111111111111", iat: 1, nbf: 1, exp: 2, cid });
const call = (options: ReachableRouteOptions, method: string, cid: string) => answerReachableModels(options, { method, url: `/v1/service/companies/${cid}/reachable-models`, headers: { authorization: "Bearer t" } });

describe("money: paid probes on the company's own account", () => {
  it("a 'Check again' press asks again only what is unavailable, unchecked or a new version: models that passed minutes ago are not paid for twice", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => m(`maker${i}/model`));
    const w = world(() => twenty, () => good);
    const route: ReachableRouteOptions = { ...w.options, verify: async () => claims(E) };
    expect((await call(route, "POST", E)).status).toBe(200);
    const first = [...w.sent];
    expect(first).toHaveLength(12);
    w.advance(31_000);
    expect((await call(route, "POST", E)).status).toBe(200);
    const second = w.sent.slice(first.length);
    // Only the eight models never checked are asked; none of the twelve that passed is sent again.
    expect(second).toHaveLength(8);
    expect(second.filter((id) => first.includes(id))).toEqual([]);
    // A third press has nothing due: nothing is sent. A GET in between does not probe either (the snapshot is fresh).
    w.advance(31_000);
    expect((await call(route, "POST", E)).status).toBe(200);
    expect((await call(route, "GET", E)).status).toBe(200);
    expect(w.sent).toHaveLength(20);
  });
  it("a 200 answer that does not read still counts against the 12-check cap, costs the worst case, and is recorded as unchecked with a short wait", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => m(`maker${i}/model`));
    const sent: string[] = [];
    const out = await runCompanyProbes(twenty, { request, send: async (model) => { sent.push(model.id); return { status: 200, json: { id: "x" } }; }, now: () => T0, max: 12 });
    expect(out.ran).toBe(12);
    expect(sent).toHaveLength(12);
    expect(out.spentMicros).toBeGreaterThan(0);
    const recorded = out.models.filter((x) => x.checkedAt !== undefined);
    expect(recorded.map((x) => x.id).sort()).toEqual([...sent].sort());
    expect(recorded.every((x) => x.toolUse === "unchecked" && x.structuredOutput === "unchecked")).toBe(true);
    // Asked again after the short wait, not at once and not after a week.
    const again = (at: number) => recorded.filter((x) => checkDue(x, x.id, at)).length;
    expect(again(T0 + 60_000)).toBe(0);
    expect(again(T0 + PROBE_RETRY_AFTER_MS + 1)).toBe(12);
  });
  it("a send that throws counts toward the cap too, and is recorded with the short wait", async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => m(`maker${i}/model`));
    const sent: string[] = [];
    const out = await runCompanyProbes(twenty, { request, send: async (model) => { sent.push(model.id); throw new Error("socket"); }, now: () => T0, max: 12 });
    expect(out.ran).toBe(12);
    expect(sent).toHaveLength(12);
    expect(out.models.filter((x) => x.checkedAt !== undefined)).toHaveLength(12);
  });
  it("an OpenRouter endpoint price above the wire's ceiling is no price, and a row that would not read back is dropped before the write: the snapshot stores and a GET does not re-run the checks", async () => {
    const facts = openRouterEndpointFacts({ data: { endpoints: [{ pricing: { prompt: "2", completion: "2" }, supported_parameters: ["tools"] }] } });
    expect(facts?.prices).toBeUndefined();
    expect(facts?.tools).toBe(true);
    // A row that still arrives with such a price (another source's, a future adapter) is dropped, never allowed to make the whole snapshot unreadable.
    const dear = m("odd/model", { prices: { ...price(1_000_000), inputMicrosPerMTok: 2_000_000_000_000 } });
    expect(parseReachableModel(dear)).toBeUndefined();
    const w = world(() => [dear, m("fine/model")], () => good);
    const route: ReachableRouteOptions = { ...w.options, verify: async () => claims(F) };
    await call(route, "GET", F);
    const stored = await w.store.read(ISS, F);
    expect(stored?.models.map((x) => x.id)).toEqual(["fine/model"]);
    await call(route, "GET", F);
    await call(route, "GET", F);
    expect(w.sent.filter((id) => id === "fine/model")).toHaveLength(1);
  });
});

describe("403 semantics: a moderation refusal (recheck) never hides a model", () => {
  it("after markDenied(recheck), a throttled re-check leaves the model's facts standing, so the proposal still has it", async () => {
    let answer: JsonAnswer = good;
    const w = world(() => [m("anthropic/claude-x")], () => answer);
    await refreshReachable(w.options, ISS, E);
    let snap = (await w.store.read(ISS, E))!;
    expect(proposalInput(snap, T0).candidates.map((c) => c.id)).toEqual(["anthropic/claude-x"]);
    w.advance(60_000);
    expect(await markDenied(w.options, ISS, E, "openrouter", "anthropic/claude-x", "recheck")).toBe(true);
    // Still proposable right after the notice, and due for a check at once (its time is already expired, not deleted).
    snap = (await w.store.read(ISS, E))!;
    expect(proposalInput(snap, T0 + 60_000).candidates).toHaveLength(1);
    expect(snap.models[0]!.checkedAt).toBeDefined();
    expect(checkDue(snap.models[0]!, "anthropic/claude-x", T0 + 60_000)).toBe(true);
    // The next read refreshes (the notice made the snapshot stale); the re-check is throttled; the old facts stand.
    answer = throttled;
    const read = await readReachable(w.options, ISS, E);
    expect(read.refreshed).toBe(true);
    expect(w.sent).toHaveLength(2);
    const after = proposalInput(read.snapshot, T0 + 60_000);
    expect(after.candidates.map((c) => c.id)).toEqual(["anthropic/claude-x"]);
    expect(after.dropped).toEqual([]);
  });
  it("a passed model's facts are kept the moment its week ends; a throttled re-check does not hide it, and it is asked again after the short wait", async () => {
    let answer: JsonAnswer = good;
    const w = world(() => [m("anthropic/claude-x")], () => answer);
    await refreshReachable(w.options, ISS, F);
    w.advance(REACHABLE_PROBE_AGAIN_AFTER_MS + 60_000);
    answer = throttled;
    const read = await readReachable(w.options, ISS, F);
    expect(read.snapshot.models[0]).toMatchObject({ toolUse: "passed", structuredOutput: "tool" });
    expect(w.sent).toHaveLength(2);
    // The throttle counted; the model is not asked again before the short wait.
    w.advance(REACHABLE_RETRY_AFTER_MS / 2);
    await refreshReachable(w.options, ISS, F);
    expect(w.sent).toHaveLength(2);
  });
});

describe("abort: a timed-out snapshot", () => {
  it("is stored for an hour only, so a source that failed for lack of time is read again within the hour, not a day", async () => {
    const store = new MemoryReachableStore();
    let at = T0;
    const slow: SourceAdapter = { source: "anthropic", read: (_n, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })) };
    const options = { store, now: () => at, adapters: async () => [slow], timeoutMs: 20 };
    const snap: ReachableSnapshot = await refreshReachable(options, ISS, E);
    expect(snap.sources[0]).toMatchObject({ state: "failed", reason: "list_unavailable", models: 0 });
    expect(snap.staleAfterMs).toBe(REACHABLE_RETRY_AFTER_MS);
    at += REACHABLE_RETRY_AFTER_MS / 2;
    expect((await readReachable(options, ISS, E)).refreshed).toBe(false);
    at += REACHABLE_RETRY_AFTER_MS / 2 + 1;
    expect((await readReachable(options, ISS, E)).refreshed).toBe(true);
  });
});
