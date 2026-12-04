// LIMIT-001, the check before EVERY model call: the control plane states the task's limit and spend beside the task's model key (the model-access answer), and the worker's model runtime refuses a call that could carry the task
// past the limit, with the limit's own stop, before anything is sent. A limit smaller than one call makes no call at all. Here the chain is real from the broker's model-access route (with the gateway's rate quote) through the
// worker's key source to the runtime's call, with only the gateway's HTTP answer faked.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { RateQuoteV1Schema, type MeterEntry, type OrgId, type RateQuoteV1 } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createHostedLedger, hostedTaskLimitFigures, type HostedAdmissionSettings, type ProjectTaskCap } from "../../packages/broker/src/core-host/hosted-modules.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { COMPANY_A_ID, COMPANY_B_ID } from "../../packages/testing/src/isolation/two-company.js";
import { CallLimitGuard, budgetExhaustedFromMarker, createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { UNKNOWN_RATES_CALL_MICROS, requestTokensOf } from "../../packages/model-runtime/src/call-limit.js";
import { lazyModelProxy, modelAccessSource } from "../../packages/worker/src/model-access.js";
import { parseModelAccess } from "../../packages/worker/src/cx-c/model-access-response.js";

vi.mock("../../packages/broker/src/core/model-gateway/token.js", async (importOriginal) => ({ ...await importOriginal<object>(), mintTaskToken: vi.fn() }));
vi.mock("../../packages/broker/src/core/model-gateway/records.js", async (importOriginal) => ({ ...await importOriginal<object>(), readTaskTokenRecords: vi.fn(async () => ({ task: { taskId: "t-1", companyId: "org_aaaaaaaaaaaaaaaaaaaa", project: "web" } })) }));
vi.mock("../../packages/broker/src/core/model-gateway/cx-a/request-scope.js", () => ({ taskTokenScope: vi.fn(() => ({ operationId: "op-1", workspaceId: "ws-1", fence: 1 })) }));
const { handleModelAccess } = await import("../../packages/broker/src/core/model-gateway/route.js");
const { mintTaskToken } = await import("../../packages/broker/src/core/model-gateway/token.js");

const A = COMPANY_A_ID as OrgId;
const MODEL = "claude-sonnet-4-6";
const at = new Date(Date.now() - 60_000).toISOString();
/** $3 in, $6 for a 1-hour cache write (the dearest input rate), $15 out per million: the bound of the first call is 21,024 x $6 + 8,192 x $15 = $0.249, rounded up to 25 cents. */
const quote: RateQuoteV1 = RateQuoteV1Schema.parse({
  version: 1, currency: "USD", unit: "micros_per_million_tokens", ref: { authority: "gateway", version: "10", hash: "a".repeat(64), fetchedAt: at },
  source: { kind: "rovara_ai", id: "s", name: "s", provider: "bedrock", connectionRevision: "r" }, model: { provider: "bedrock", modelId: MODEL }, region: "us-west-2",
  asOf: at, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), base: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite5m: 3_750_000, cacheWrite1h: 6_000_000 }, longContext: [], derived: [],
});
const FIRST_CALL_MICROS = 250_000;
const plain: Context = { messages: [{ role: "user", content: "Say hi", timestamp: 1 }] };
const reply = (input: number, output: number) => () => new Response([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: input, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });

/** The whole chain: the broker's route answers the worker's key request (with the task's limit figures), the worker's key source reads it, and the runtime calls a gateway that counts what reaches it. */
async function chain(figures: { capMicros: number; spentMicros: number; project: boolean } | undefined, answer = reply(10, 5)) {
  vi.mocked(mintTaskToken).mockResolvedValue({ token: "task-key", expiresAt: Date.now() + 900_000, companyId: A, models: [MODEL] });
  const controlPlane = vi.fn(async () => {
    const response = await handleModelAccess({ now: () => new Date(), log: () => undefined, ...(figures === undefined ? {} : { taskLimitFigures: async () => figures }) } as never, {} as never,
      { signer: {} as never, issuer: "i", describer: {} as never, gatewayUrl: "https://gateway.example", rateQuote: async () => quote }, { method: "GET", path: "/v1/internal/model-access", headers: {} });
    return Response.json(JSON.parse(response.body));
  });
  const source = modelAccessSource({ controlPlaneUrl: "https://control.example", capability: "cap", fetch: controlPlane });
  const gateway = vi.fn(async () => answer());
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: gateway as unknown as typeof fetch, onUsage: () => undefined,
    proxy: { ...lazyModelProxy({ baseUrl: "https://gateway.example", source }), route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL } },
  });
  const call = () => runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, plain);
  return { call, gateway, controlPlane };
}

describe("the model-access answer states the task's limit", () => {
  it("carries the cap, the booked spend and whether the cap is the project's own, only when the broker can read them", async () => {
    vi.mocked(mintTaskToken).mockResolvedValue({ token: "k", expiresAt: Date.now() + 900_000, companyId: A, models: [MODEL] });
    const ask = async (flow: object) => JSON.parse((await handleModelAccess({ now: () => new Date(), log: () => undefined, ...flow } as never, {} as never, { signer: {} as never, issuer: "i", describer: {} as never, gatewayUrl: "https://gateway.example" }, { method: "GET", path: "/v1/internal/model-access", headers: {} })).body) as Record<string, unknown>;
    expect((await ask({ taskLimitFigures: async () => ({ capMicros: 10_000, spentMicros: 7_798, project: true }) }))["taskLimit"]).toEqual({ capMicros: 10_000, spentMicros: 7_798, project: true });
    expect((await ask({ taskLimitFigures: async () => { throw new Error("unreadable"); } }))["taskLimit"]).toBeUndefined();
    expect((await ask({}))["taskLimit"]).toBeUndefined();
  });
  it("is read by the worker only as whole micro-dollars and a boolean; anything else is no limit", () => {
    const body = (taskLimit: unknown) => ({ baseUrl: "https://gateway.example", apiKey: "k", expiresAt: Date.now() + 1000, taskLimit });
    expect(parseModelAccess(body({ capMicros: 10_000, spentMicros: 0, project: false })).taskLimit).toEqual({ capMicros: 10_000, spentMicros: 0, project: false });
    for (const bad of [undefined, null, 5, {}, { capMicros: -1, spentMicros: 0, project: true }, { capMicros: 1.5, spentMicros: 0, project: true }, { capMicros: 1, spentMicros: "0", project: true }, { capMicros: 1, spentMicros: 0, project: "yes" }]) {
      expect(parseModelAccess(body(bad)).taskLimit, JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("hostedTaskLimitFigures, the broker's read of them", () => {
  const settings: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 0 };
  const exactMeter = { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; } };
  async function figures(projectLimit: number | undefined, booked: number, company: OrgId = A) {
    const store = new MemoryDocumentStore();
    const ledger = createHostedLedger({ store, metering: exactMeter, now: () => new Date("2026-12-03T10:00:00.000Z") });
    const taskId = randomUUID();
    await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, project: "web" } });
    if (booked > 0) await ledger.recordUsage({ companyId: A, entryId: randomUUID(), at: "2026-12-03T10:00:00.000Z", taskId, usage: { provider: "anthropic", modelId: "m", tokens: { input: booked, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    const projectTaskCap: ProjectTaskCap = async () => projectLimit;
    return hostedTaskLimitFigures({ store, ledger, companyId: company, settings, projectTaskCap })({ companyId: A, taskId, project: "web" });
  }
  it("is the project's own limit when it is lower, else the install's cap, with what is booked", async () => {
    expect(await figures(10_000, 7_798)).toEqual({ capMicros: 10_000, spentMicros: 7_798, project: true });
    expect(await figures(undefined, 0)).toEqual({ capMicros: 5_000_000, spentMicros: 0, project: false });
    expect(await figures(9_000_000, 120_000)).toEqual({ capMicros: 5_000_000, spentMicros: 120_000, project: false });
  });
  it("throws for another company's task, so no limit is stated", async () => {
    await expect(figures(10_000, 0, COMPANY_B_ID as OrgId)).rejects.toThrow();
  });
});

describe("every model call is checked against the task's limit BEFORE it is made", () => {
  it("a limit below one call makes no call: the stop is the project's per-task limit, with the real figures, and nothing reaches the gateway", async () => {
    const { call, gateway } = await chain({ capMicros: 10_000, spentMicros: 0, project: true });
    const message = await call();
    expect(gateway).not.toHaveBeenCalled();
    expect(message.stopReason).toBe("error");
    const stop = budgetExhaustedFromMarker(message.errorMessage)!.stop;
    expect(stop).toMatchObject({ limit: "project_task", spentMicros: 0, limitMicros: 10_000 });
    expect(budgetExhaustedFromMarker(message.errorMessage)!.message).toContain("about $0.00 spent of $0.01");
  });
  it("the task's own cap (not the project's) is its own stop", async () => {
    const { call, gateway } = await chain({ capMicros: 10_000, spentMicros: 7_798, project: false });
    const message = await call();
    expect(gateway).not.toHaveBeenCalled();
    expect(budgetExhaustedFromMarker(message.errorMessage)!.stop).toMatchObject({ limit: "task", spentMicros: 7_798, limitMicros: 10_000 });
  });
  it("a call that fits the limit is made, and the first call's bound is exactly spent + 25 cents against the cap (the boundary)", async () => {
    const fits = await chain({ capMicros: FIRST_CALL_MICROS, spentMicros: 0, project: true });
    expect((await fits.call()).stopReason).toBe("stop");
    expect(fits.gateway).toHaveBeenCalledTimes(1);
    const over = await chain({ capMicros: FIRST_CALL_MICROS, spentMicros: 1, project: true });
    expect((await over.call()).stopReason).toBe("error");
    expect(over.gateway).not.toHaveBeenCalled();
  });
  it("what calls cost since the answer counts: a first call that fits is made, and the second, whose bound would pass the limit, is not", async () => {
    // The first call costs 30,000 in x $3 + 6,000 out x $15 = $0.18; the second is bounded on that context (37,024 tokens) at 35 cents, which passes the limit.
    const { call, gateway } = await chain({ capMicros: 250_000, spentMicros: 0, project: true }, reply(30_000, 6_000));
    expect((await call()).stopReason).toBe("stop");
    const second = await call();
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(budgetExhaustedFromMarker(second.errorMessage)!.stop).toMatchObject({ limit: "project_task", limitMicros: 250_000 });
    expect(budgetExhaustedFromMarker(second.errorMessage)!.stop.spentMicros).toBeGreaterThan(170_000);
  });
  it("an answer with no limit leaves the call to the gateway and the post-booking stop (the backstop)", async () => {
    const { call, gateway } = await chain(undefined);
    expect((await call()).stopReason).toBe("stop");
    expect(gateway).toHaveBeenCalledTimes(1);
  });
});

describe("the guard's own count", () => {
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const usage = { input: 30_000, output: 6_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.18 } };
  it("a fresh answer replaces what was counted since the old one (its spend already holds those calls)", async () => {
    let limit = { capMicros: 600_000, spentMicros: 0, project: true };
    const guard = new CallLimitGuard(async () => limit);
    await guard.check({ rates });
    guard.observe(usage);
    // On the old answer the first call's $0.18 is counted on top of what the answer said: 180,000 + 270,000 (the next call's bound) fits 600,000.
    await expect(guard.check({ rates })).resolves.toBeUndefined();
    // A new answer says the task has spent $0.18 (the same call, now booked): counting it again would put the next call at 630,000 and stop it wrongly.
    limit = { capMicros: 600_000, spentMicros: 180_000, project: true };
    await expect(guard.check({ rates })).resolves.toBeUndefined();
    limit = { capMicros: 600_000, spentMicros: 340_000, project: true };
    await expect(guard.check({ rates })).rejects.toThrow();
  });
  it("a request that asks for fewer output tokens than the cap is bounded at what it asks", async () => {
    // At $3.75 a million the 21,024-token context alone is 8 cents; the cap's 8,192 output tokens add 12 cents more.
    const guard = (cap: number) => new CallLimitGuard(async () => ({ capMicros: cap, spentMicros: 0, project: false }));
    await expect(guard(150_000).check({ rates })).rejects.toThrow();
    await expect(guard(150_000).check({ rates, maxTokens: 100 })).resolves.toBeUndefined();
    await expect(guard(70_000).check({ rates, maxTokens: 100 })).rejects.toThrow();
  });
  it("a limit that cannot be read never stops a call (the backstop holds)", async () => {
    await expect(new CallLimitGuard(async () => { throw new Error("down"); }).check({ rates })).resolves.toBeUndefined();
    await expect(new CallLimitGuard(async () => undefined).check({ rates })).resolves.toBeUndefined();
  });
  it("rates that are not known fail safe: the call is bounded at $1, never at nothing (a limit below that makes no call)", async () => {
    const guard = (cap: number) => new CallLimitGuard(async () => ({ capMicros: cap, spentMicros: 0, project: true }));
    for (const unknown of [{ ...rates, output: Number.NaN }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...rates, input: -1 }]) {
      await expect(guard(10_000).check({ rates: unknown }), JSON.stringify(unknown)).rejects.toThrow();
      await expect(guard(UNKNOWN_RATES_CALL_MICROS - 1).check({ rates: unknown })).rejects.toThrow();
      await expect(guard(UNKNOWN_RATES_CALL_MICROS).check({ rates: unknown })).resolves.toBeUndefined();
    }
  });
  it("a long-context band's dearer rates bound the call (the base rates alone would be low)", async () => {
    // Base: 21,024 x $3.75 + 8,192 x $15 = 20 cents. The band above 200,000 tokens: 21,024 x $7.50 + 8,192 x $22.50 = 35 cents.
    const banded = { ...rates, tiers: [{ input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5, inputTokensAbove: 200_000 }] };
    const guard = () => new CallLimitGuard(async () => ({ capMicros: 300_000, spentMicros: 0, project: false }));
    await expect(guard().check({ rates })).resolves.toBeUndefined();
    await expect(guard().check({ rates: banded })).rejects.toThrow();
  });
  it("the request's own size counts: a first call with a large context is bounded at that context, not at the default 20,000 tokens", async () => {
    const guard = () => new CallLimitGuard(async () => ({ capMicros: 300_000, spentMicros: 0, project: false }));
    expect(requestTokensOf({ messages: [{ role: "user", content: "x".repeat(299_990) }] })).toBeGreaterThan(100_000);
    await expect(guard().check({ rates, context: plain })).resolves.toBeUndefined();
    // About 100,000 tokens x $3.75 = 37.5 cents of input alone.
    await expect(guard().check({ rates, context: { messages: [{ role: "user", content: "x".repeat(300_000), timestamp: 1 }] } })).rejects.toThrow();
    // An image is counted at a fixed size, not at its base64 length.
    expect(requestTokensOf({ messages: [{ role: "user", content: [{ type: "image", data: "A".repeat(3_000_000), mimeType: "image/png" }] }] })).toBeLessThan(2_000);
  });
  it("a fresh answer whose booking lags never forgets this runtime's own calls (the task has spent at least the first answer plus them)", async () => {
    let limit = { capMicros: 500_000, spentMicros: 0, project: true };
    const guard = new CallLimitGuard(async () => limit);
    await guard.check({ rates });
    guard.observe(usage);
    // The renewed key's answer says $0 spent: the $0.18 call was not booked yet. Counting from $0 would let 180,000 + 270,000 + ... through; the floor keeps $0.18.
    limit = { capMicros: 500_000, spentMicros: 0, project: true };
    guard.observe({ ...usage, cost: { total: 0.06 } });
    await expect(guard.check({ rates })).rejects.toThrow();
  });
  it("a call's cost is counted rounded UP to the micro-dollar, never down", async () => {
    const guard = new CallLimitGuard(async () => ({ capMicros: 10_000_000, spentMicros: 0, project: false }));
    await guard.check({ rates });
    guard.observe({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0000001 } });
    await expect(new CallLimitGuard(async () => ({ capMicros: 250_000, spentMicros: 0, project: false })).check({ rates: { ...rates, cacheWrite: 6 } })).resolves.toBeUndefined();
    expect((guard as unknown as { own: number }).own).toBe(1);
  });
});
