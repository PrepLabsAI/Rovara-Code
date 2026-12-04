// LIMIT-001, the check before EVERY model call: the control plane states the task's limit and spend beside the task's model key (the model-access answer), and the worker's model runtime caps each call's output to the room the
// limit leaves (and makes no call when the room holds fewer than 1,024 output tokens), with the limit's own stop, before anything is sent. A limit smaller than one call makes no call at all. Here the chain is real from the broker's model-access route (with the gateway's rate quote) through the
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
import { OUTPUT_FLOOR_TOKENS, UNKNOWN_RATES_CALL_MICROS, requestTokensOf } from "../../packages/model-runtime/src/call-limit.js";
import { sanitizeModelCallEvent } from "../../packages/worker/src/model-call-monitor.js";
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
/** $3 in, $6 for a 1-hour cache write (the dearest input rate), $15 out per million: the first call's input is 21,024 tokens x $6 = 126,144 micro-dollars, and each output token is 15. */
const quote: RateQuoteV1 = RateQuoteV1Schema.parse({
  version: 1, currency: "USD", unit: "micros_per_million_tokens", ref: { authority: "gateway", version: "10", hash: "a".repeat(64), fetchedAt: at },
  source: { kind: "rovara_ai", id: "s", name: "s", provider: "bedrock", connectionRevision: "r" }, model: { provider: "bedrock", modelId: MODEL }, region: "us-west-2",
  asOf: at, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), base: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite5m: 3_750_000, cacheWrite1h: 6_000_000 }, longContext: [], derived: [],
});
const FIRST_INPUT_MICROS = 126_144, OUT = 15;
const plain: Context = { messages: [{ role: "user", content: "Say hi", timestamp: 1 }] };
const reply = (input: number, output: number, stop = "end_turn") => () => new Response([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: input, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: output } },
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
  const gateway = vi.fn((...[, init]: [unknown, { body?: string }?]) => { void init; return Promise.resolve(answer()); });
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: gateway as unknown as typeof fetch, onUsage: () => undefined,
    proxy: { ...lazyModelProxy({ baseUrl: "https://gateway.example", source }), route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL } },
  });
  const model = runtime.getModel("rovara-route", MODEL)!;
  const call = () => runtime.completeSimple(model, plain);
  /** The `max_tokens` the nth call sent to the gateway. */
  const sentMax = (n = 0) => (JSON.parse(gateway.mock.calls[n]![1]!.body!) as { max_tokens: number }).max_tokens;
  return { call, gateway, controlPlane, modelMax: model.maxTokens, sentMax };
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
  it("with plenty of room the call is sent exactly as before: the model's own maximum, nothing tightened", async () => {
    const { call, gateway, modelMax, sentMax } = await chain({ capMicros: 1_000_000_000, spentMicros: 0, project: true });
    expect((await call()).stopReason).toBe("stop");
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(sentMax()).toBe(modelMax);
  });
  it("near the limit the call's output is capped to the room left: max_tokens = floor((limit - spent - input cost) / output rate), so the call cannot pass the limit (exact arithmetic)", async () => {
    const probe = await chain({ capMicros: 1, spentMicros: 0, project: true });
    const tokens = Math.floor(probe.modelMax / 2), spent = 1_234;
    // A limit with room for `tokens` output tokens and 7 micro-dollars to spare (which holds no whole token).
    const cap = spent + FIRST_INPUT_MICROS + tokens * OUT + 7;
    const { call, sentMax } = await chain({ capMicros: cap, spentMicros: spent, project: true });
    expect((await call()).stopReason).toBe("stop");
    expect(sentMax()).toBe(tokens);
    expect(spent + FIRST_INPUT_MICROS + sentMax() * OUT).toBeLessThanOrEqual(cap);
    expect(spent + FIRST_INPUT_MICROS + (sentMax() + 1) * OUT).toBeGreaterThan(cap);
  });
  it("below the floor of 1,024 output tokens no call is made; at the floor it is, capped to it", async () => {
    const at = (tokens: number) => FIRST_INPUT_MICROS + tokens * OUT;
    const below = await chain({ capMicros: at(OUTPUT_FLOOR_TOKENS) - 1, spentMicros: 0, project: true });
    const refused = await below.call();
    expect(below.gateway).not.toHaveBeenCalled();
    expect(budgetExhaustedFromMarker(refused.errorMessage)!.stop).toMatchObject({ limit: "project_task", limitMicros: at(OUTPUT_FLOOR_TOKENS) - 1 });
    const floor = await chain({ capMicros: at(OUTPUT_FLOOR_TOKENS), spentMicros: 0, project: true });
    expect((await floor.call()).stopReason).toBe("stop");
    expect(floor.sentMax()).toBe(OUTPUT_FLOOR_TOKENS);
  });
  it("an answer cut short by the cap the limit set is recorded on the call as task evidence; one cut by the model's own maximum is not", async () => {
    const probe = await chain({ capMicros: 1, spentMicros: 0, project: true });
    const tokens = Math.floor(probe.modelMax / 2), cap = FIRST_INPUT_MICROS + tokens * OUT;
    const cut = await chain({ capMicros: cap, spentMicros: 0, project: true }, reply(10, 5, "max_tokens"));
    const message = await cut.call();
    expect(message.stopReason).toBe("length");
    expect((message as { outputCappedByLimit?: unknown }).outputCappedByLimit).toEqual({ maxTokens: tokens, wantedMaxTokens: probe.modelMax });
    expect(sanitizeModelCallEvent({ type: "message_end", message }, 2)).toEqual({ modelCall: { outcome: "output-capped", attempt: 2, maxTokens: tokens, wantedMaxTokens: probe.modelMax } });
    const own = await chain({ capMicros: 1_000_000_000, spentMicros: 0, project: true }, reply(10, 5, "max_tokens"));
    const ownMessage = await own.call();
    expect(ownMessage.stopReason).toBe("length");
    expect((ownMessage as { outputCappedByLimit?: unknown }).outputCappedByLimit).toBeUndefined();
    expect(sanitizeModelCallEvent({ type: "message_end", message: ownMessage })).toBeUndefined();
  });
  it("what calls cost since the answer counts: a first call that fits is made, and the second, whose bound would pass the limit, is not", async () => {
    // The first call (max_tokens capped to 8,257) costs 30,000 in x $3 + 6,000 out x $15 = $0.18; the second's input alone (37,024 tokens x $6 = $0.222) passes what is left.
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

describe("the guard's own count and output cap", () => {
  const rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  /** The first call's input at these rates: 21,024 tokens x $3.75 (the dearest input rate) = 78,840 micro-dollars. */
  const FIRST_INPUT = 78_840;
  const usage = { input: 30_000, output: 6_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.18 } };
  const guardOver = (cap: number, spent = 0, project = false) => new CallLimitGuard(async () => ({ capMicros: cap, spentMicros: spent, project }));
  it("a fresh answer replaces what was counted since the old one (its spend already holds those calls)", async () => {
    let limit = { capMicros: 600_000, spentMicros: 0, project: true };
    const guard = new CallLimitGuard(async () => limit);
    await guard.check({ rates });
    guard.observe(usage);
    // On the old answer the first call's $0.18 is counted on top of what the answer said: 180,000 + the next input (37,024 x $3.75 = 138,840) leaves room for a full 8,192-token answer.
    await expect(guard.check({ rates })).resolves.toMatchObject({ maxTokens: 8_192, limited: false });
    // A new answer says the task has spent $0.18 (the same call, now booked): counting it again would leave 440,000 - 138,840 of room and cap the next answer.
    limit = { capMicros: 600_000, spentMicros: 180_000, project: true };
    await expect(guard.check({ rates })).resolves.toMatchObject({ maxTokens: 8_192, limited: false });
    limit = { capMicros: 600_000, spentMicros: 470_000, project: true };
    await expect(guard.check({ rates })).rejects.toThrow();
  });
  it("caps the output to the room the limit leaves after the input, in whole tokens (exact arithmetic)", async () => {
    // Cap 200,000 with the model allowed 64,000 output tokens: (200,000 - 78,840) / 15 = 8,077.33, so 8,077; 78,840 + 8,077 x 15 = 199,995 is within the cap, one token more is not.
    const capped = await guardOver(200_000).check({ rates, modelMaxTokens: 64_000 });
    expect(capped).toEqual({ maxTokens: 8_077, wantedMaxTokens: 64_000, limited: true });
    expect(FIRST_INPUT + capped!.maxTokens * 15).toBeLessThanOrEqual(200_000);
    expect(FIRST_INPUT + (capped!.maxTokens + 1) * 15).toBeGreaterThan(200_000);
    // The room already spent counts: the same cap with 100,000 spent leaves (100,000 - 78,840) / 15 = 1,410 tokens.
    expect(await guardOver(200_000, 100_000).check({ rates, modelMaxTokens: 64_000 })).toMatchObject({ maxTokens: 1_410, limited: true });
    // A request that asks for fewer than the room holds is left at what it asks.
    expect(await guardOver(200_000).check({ rates, modelMaxTokens: 64_000, maxTokens: 100 })).toEqual({ maxTokens: 100, wantedMaxTokens: 100, limited: false });
    // With plenty of room nothing is tightened.
    expect(await guardOver(100_000_000).check({ rates, modelMaxTokens: 64_000 })).toEqual({ maxTokens: 64_000, wantedMaxTokens: 64_000, limited: false });
  });
  it("makes no call when the room holds fewer output tokens than the floor, and does at the floor", async () => {
    const at = (tokens: number) => FIRST_INPUT + tokens * 15;
    await expect(guardOver(at(OUTPUT_FLOOR_TOKENS) - 1).check({ rates, modelMaxTokens: 64_000 })).rejects.toThrow();
    expect(await guardOver(at(OUTPUT_FLOOR_TOKENS)).check({ rates, modelMaxTokens: 64_000 })).toMatchObject({ maxTokens: OUTPUT_FLOOR_TOKENS, limited: true });
    // A request that asks for fewer than the floor is held to what it asks, not to the floor.
    expect(await guardOver(at(100)).check({ rates, modelMaxTokens: 64_000, maxTokens: 100 })).toMatchObject({ maxTokens: 100, limited: false });
    await expect(guardOver(at(100) - 15).check({ rates, modelMaxTokens: 64_000, maxTokens: 100 })).rejects.toThrow();
    // Input alone over the room is no call.
    await expect(guardOver(FIRST_INPUT - 1).check({ rates, modelMaxTokens: 64_000 })).rejects.toThrow();
  });
  it("a limit that cannot be read never stops a call (the backstop holds)", async () => {
    await expect(new CallLimitGuard(async () => { throw new Error("down"); }).check({ rates })).resolves.toBeUndefined();
    await expect(new CallLimitGuard(async () => undefined).check({ rates })).resolves.toBeUndefined();
  });
  it("rates that are not known fail safe: the call is bounded at $1, never at nothing (a limit below that makes no call)", async () => {
    for (const unknown of [{ ...rates, output: Number.NaN }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...rates, input: -1 }]) {
      await expect(guardOver(10_000).check({ rates: unknown }), JSON.stringify(unknown)).rejects.toThrow();
      await expect(guardOver(UNKNOWN_RATES_CALL_MICROS - 1).check({ rates: unknown })).rejects.toThrow();
      await expect(guardOver(UNKNOWN_RATES_CALL_MICROS).check({ rates: unknown })).resolves.toMatchObject({ limited: false });
    }
  });
  it("a long-context band's dearer rates set the cap (the base rates alone would leave too much room)", async () => {
    // Base: input 78,840, so (300,000 - 78,840) / 15 = 14,744 tokens: the model's 8,192 stand. Band: input 21,024 x $7.50 = 157,680, output $22.50: (300,000 - 157,680) / 22.5 = 6,325 tokens.
    const banded = { ...rates, tiers: [{ input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5, inputTokensAbove: 200_000 }] };
    expect(await guardOver(300_000).check({ rates, modelMaxTokens: 8_192 })).toMatchObject({ maxTokens: 8_192, limited: false });
    expect(await guardOver(300_000).check({ rates: banded, modelMaxTokens: 8_192 })).toMatchObject({ maxTokens: 6_325, limited: true });
  });
  it("the request's own size counts: a first call with a large context is sized at that context, not at the default 20,000 tokens", async () => {
    expect(requestTokensOf({ messages: [{ role: "user", content: "x".repeat(299_990) }] })).toBeGreaterThan(100_000);
    await expect(guardOver(300_000).check({ rates, context: plain })).resolves.toMatchObject({ limited: false });
    // About 100,000 tokens x $3.75 = 375,000 of input alone.
    await expect(guardOver(300_000).check({ rates, context: { messages: [{ role: "user", content: "x".repeat(300_000), timestamp: 1 }] } })).rejects.toThrow();
    // An image is counted at a fixed size, not at its base64 length.
    expect(requestTokensOf({ messages: [{ role: "user", content: [{ type: "image", data: "A".repeat(3_000_000), mimeType: "image/png" }] }] })).toBeLessThan(2_000);
  });
  it("a fresh answer whose booking lags never forgets this runtime's own calls (the task has spent at least the first answer plus them)", async () => {
    let limit = { capMicros: 380_000, spentMicros: 0, project: true };
    const guard = new CallLimitGuard(async () => limit);
    await guard.check({ rates });
    guard.observe(usage);
    // The renewed key's answer says $0 spent: the $0.18 call was not booked yet. Counting from $0 would leave (380,000 - 60,000 - 138,840) of room; the floor keeps $0.18 and the 60,000 more, so 1,160 is left: no call.
    limit = { capMicros: 380_000, spentMicros: 0, project: true };
    guard.observe({ ...usage, cost: { total: 0.06 } });
    await expect(guard.check({ rates })).rejects.toThrow();
  });
  it("a call's cost is counted rounded UP to the micro-dollar, never down", async () => {
    const guard = guardOver(10_000_000);
    await guard.check({ rates });
    guard.observe({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0000001 } });
    expect((guard as unknown as { own: number }).own).toBe(1);
  });
});
