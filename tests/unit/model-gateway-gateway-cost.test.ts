import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { GATEWAY_COST_MAX_MICROS, GATEWAY_STREAM_COST_REQUEST_HEADER, gatewayCostBound, gatewayCostFromHeaders, gatewayCostMicros } from "../../packages/model-gateway/src/gateway-cost.js";
import { passthroughAnswer } from "../../packages/model-gateway/src/chat-passthrough.js";
import { createEndpointTransport, getEndpointJson, EndpointResolveLimiter } from "../../packages/model-gateway/src/endpoint-source.js";
import { endpointTarget } from "../../packages/model-gateway/src/endpoint-guard.js";
import { settleChargeAmount } from "../../packages/model-gateway/src/reported-cost.js";
import { typedResolvedPrice } from "../../packages/model-gateway/src/price.js";

// GATEWAY-PRICING-1 slice 1: the cost a project's own gateway reports for a call (LiteLLM: header x-litellm-response-cost, usage.cost on a stream).

describe("gatewayCostMicros: plain decimal dollars, strictly, rounded up to a micro", () => {
  it.each([
    ["0.000123", 123], ["0.0000001", 1], ["1.2e-05", 12], ["1", 1_000_000], [" 0.5 ", 500_000], [0.000123, 123], [0.0042, 4_200], [12.5, 12_500_000],
  ])("%j is %i micros", (value, micros) => { expect(gatewayCostMicros(value)).toBe(micros); });
  it.each([
    [""], ["abc"], ["0x10"], ["-1"], [-0.5], [0], ["0"], ["0.0"], [Number.NaN], [Number.POSITIVE_INFINITY], ["Infinity"], ["NaN"], ["1,5"], ["$1"], ["1e999"], [undefined], [null], [{}], [[]], [true], ["1".repeat(40)], ["0.1 0.2"],
  ])("%j is no cost", (value) => { expect(gatewayCostMicros(value)).toBeUndefined(); });
  it("the parser only guards overflow: a figure above $1,000,000 reads as exactly that; the real bound is derived from the call (gatewayCostBound)", () => {
    expect(gatewayCostMicros("5000")).toBe(5_000_000_000);
    expect(gatewayCostMicros(1e9)).toBe(GATEWAY_COST_MAX_MICROS);
    expect(gatewayCostMicros("1e12")).toBe(GATEWAY_COST_MAX_MICROS);
  });
  it("the bound of a call's reported cost is 4 x the larger of its hold and its tokens at the cautious rate, never zero", () => {
    expect(gatewayCostBound(1_000, 0, 100_000_000)).toBe(4_000);
    expect(gatewayCostBound(1_000, 1_000_000, 100_000_000)).toBe(400_000_000);
    expect(gatewayCostBound(0, 0, 100_000_000)).toBe(4);
    expect(gatewayCostBound(Number.MAX_SAFE_INTEGER, 5, 1)).toBeLessThanOrEqual(GATEWAY_COST_MAX_MICROS);
  });
  it("reads the header of an answer (first value of a repeated header), never another header", () => {
    expect(gatewayCostFromHeaders({ "x-litellm-response-cost": "0.00031" })).toBe(310);
    expect(gatewayCostFromHeaders({ "x-litellm-response-cost": ["0.0002", "9"] })).toBe(200);
    expect(gatewayCostFromHeaders({ "x-litellm-response-cost": "0.0001, 0.9" })).toBe(100);
    expect(gatewayCostFromHeaders({ "x-litellm-response-cost": "garbage" })).toBeUndefined();
    expect(gatewayCostFromHeaders({ "x-other-cost": "5" })).toBeUndefined();
    expect(gatewayCostFromHeaders(undefined)).toBeUndefined();
  });
});

const bytes = (parts: string[]): AsyncIterable<Uint8Array> => (async function* () { for (const p of parts) yield Buffer.from(p); })();
const drain = async (r: { body: AsyncIterable<Uint8Array> }): Promise<string> => { let t = ""; for await (const c of r.body) t += Buffer.from(c).toString(); return t; };

describe("the passthrough tap of a project's own gateway reads usage.cost on the way, never changing a byte", () => {
  it("a whole answer: usage.cost is the reported cost, the bytes pass unchanged", async () => {
    const raw = JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0012 } });
    const r = passthroughAnswer("openai", { streaming: false }, 200, bytes([raw]), () => undefined, {});
    expect(await drain(r)).toBe(raw);
    expect(r.reportedCostMicros?.()).toBe(1_200);
  });
  it("a stream: the last usage chunk's cost, split across chunks, is read", async () => {
    const a = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`;
    const b = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: "0.00007" } })}\n\n`;
    const r = passthroughAnswer("openai", { streaming: true }, 200, bytes([a, b.slice(0, 40), b.slice(40), "data: [DONE]\n\n"]), () => undefined, {});
    expect(await drain(r)).toBe(a + b + "data: [DONE]\n\n");
    expect(r.reportedCostMicros?.()).toBe(70);
  });
  it("the larger of the header's and usage.cost's figure is the reported cost; each alone counts", async () => {
    const withUsage = JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } });
    const both = passthroughAnswer("openai", { streaming: false }, 200, bytes([withUsage]), () => undefined, { headerCostMicros: 5_000 }); await drain(both);
    expect(both.reportedCostMicros?.()).toBe(5_000);
    const smallerHeader = passthroughAnswer("openai", { streaming: false }, 200, bytes([withUsage]), () => undefined, { headerCostMicros: 10 }); await drain(smallerHeader);
    expect(smallerHeader.reportedCostMicros?.()).toBe(1_000);
    const headerOnly = passthroughAnswer("openai", { streaming: false }, 200, bytes(["{}"]), () => undefined, { headerCostMicros: 7 }); await drain(headerOnly);
    expect(headerOnly.reportedCostMicros?.()).toBe(7);
  });
  it("no cost anywhere, an unreadable answer, or a cost that is not a plain decimal: nothing reported, bytes untouched", async () => {
    for (const raw of [JSON.stringify({ usage: { prompt_tokens: 1 } }), "not json at all", JSON.stringify({ usage: { cost: "free" } }), JSON.stringify({ usage: { cost: -1 } }), JSON.stringify({ usage: { cost: 0 } })]) {
      const r = passthroughAnswer("openai", { streaming: false }, 200, bytes([raw]), () => undefined, {});
      expect(await drain(r)).toBe(raw);
      expect(r.reportedCostMicros?.()).toBeUndefined();
    }
  });
  it("without `gateway` an OpenAI answer is still passed through with no cost tap (the company key paths are unchanged)", () => {
    const r = passthroughAnswer("openai", { streaming: false }, 200, bytes(["{}"]), () => undefined);
    expect(r.reportedCostMicros).toBeUndefined();
  });
});

describe("the real transport of a project's own gateway", () => {
  const target = endpointTarget("https://llm.example.com/v1")!;
  const reply = (headers: Record<string, string>, text: string) => {
    const sent: Array<{ headers: Record<string, string> }> = [];
    const request = ((options: { headers: Record<string, string> }, onResponse: (r: unknown) => void) => {
      sent.push(options);
      const call = new EventEmitter() as EventEmitter & { end(b: unknown): void; destroy(): void };
      call.end = () => { const response = Object.assign(bytes([text]), { statusCode: 200, headers, destroy: () => undefined }); queueMicrotask(() => onResponse(response)); };
      call.destroy = () => undefined;
      return call;
    }) as never;
    return { sent, request };
  };
  const input = () => ({ body: Buffer.from(JSON.stringify({ model: "m", messages: [] })), headers: {}, key: "sk-testkey-123456", signal: new AbortController().signal, path: target.path });
  it("asks the gateway to put a streamed call's cost in its last usage chunk, and reads the cost header of the answer", async () => {
    const { sent, request } = reply({ "x-litellm-response-cost": "0.00042" }, JSON.stringify({ usage: { prompt_tokens: 1 } }));
    const t = createEndpointTransport(target, { translate: false, resolve: async () => [{ address: "93.184.216.34", family: 4 }], request });
    const r = await t(input()); await drain(r);
    expect(sent[0]!.headers[GATEWAY_STREAM_COST_REQUEST_HEADER]).toBe("true");
    expect(r.reportedCostMicros?.()).toBe(420);
  });
  it("the Coding AI endpoint's transport (translated) is sent no cost header", async () => {
    const { sent, request } = reply({}, JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const t = createEndpointTransport(target, { resolve: async () => [{ address: "93.184.216.34", family: 4 }], request });
    await t(input()).catch(() => undefined);
    expect(sent[0]!.headers[GATEWAY_STREAM_COST_REQUEST_HEADER]).toBeUndefined();
  });
});

describe("the money core counts the reported cost as a FLOOR for a project's own gateway", () => {
  const known = typedResolvedPrice({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 });
  const unknown = { inputMicrosPerMTok: 100_000_000, outputMicrosPerMTok: 100_000_000, estimated: true as const };
  const usage = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  it("a reported cost above tokens x rate is charged; below it, tokens x rate is (known price)", () => {
    expect(settleChargeAmount({ price: known, usage, reservationMicros: 5, reportedCostMicros: 9_000, reportedFloor: true }).actualMicros).toBe(9_000);
    expect(settleChargeAmount({ price: known, usage, reservationMicros: 5, reportedCostMicros: 100, reportedFloor: true }).actualMicros).toBe(3_000);
  });
  it("an UNKNOWN price: a small reported cost never lowers the cautious tokens x rate (the OpenRouter rule would have let it win)", () => {
    const floor = settleChargeAmount({ price: unknown, usage, reservationMicros: 5, reportedCostMicros: 100, reportedFloor: true });
    expect(floor).toMatchObject({ actualMicros: 200_000, estimated: true, status: "estimated" });
    // Without the flag (OpenRouter's own rule) the small cost wins: unchanged for OpenRouter.
    expect(settleChargeAmount({ price: unknown, usage, reservationMicros: 5, reportedCostMicros: 100 }).actualMicros).toBe(100);
    // A reported cost above the cautious figure is charged.
    expect(settleChargeAmount({ price: unknown, usage, reservationMicros: 5, reportedCostMicros: 900_000, reportedFloor: true }).actualMicros).toBe(900_000);
  });
  it("no usage in the answer keeps the larger of the hold and the reported cost, flagged estimated (never below the hold)", () => {
    expect(settleChargeAmount({ price: known, reservationMicros: 5_000, reportedCostMicros: 100, retainMissingUsage: true, reportedFloor: true })).toMatchObject({ actualMicros: 5_000, status: "awaiting_usage" });
    expect(settleChargeAmount({ price: known, reservationMicros: 5_000, reportedCostMicros: 9_000, retainMissingUsage: true, reportedFloor: true })).toMatchObject({ actualMicros: 9_000, estimated: true });
  });
});

describe("one read (GET) of a fixed path through the address guard", () => {
  const target = endpointTarget("https://llm.example.com/v1")!;
  const never = new AbortController().signal;
  const getter = (status: number, text: string, headers: Record<string, string> = {}, onRequest?: (o: Record<string, unknown>) => void) => ((options: Record<string, unknown>, onResponse: (r: unknown) => void) => {
    onRequest?.(options);
    const call = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
    call.end = () => { const response = Object.assign(new EventEmitter(), { statusCode: status, headers, destroy: () => undefined }); queueMicrotask(() => { onResponse(response); response.emit("data", Buffer.from(text)); response.emit("end"); }); };
    call.destroy = () => undefined;
    return call;
  }) as never;
  const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
  it("returns the parsed JSON, sends GET with the key and no encoding, pinned to the checked address", async () => {
    let seen: Record<string, unknown> | undefined;
    const out = await getEndpointJson(target, "/v1/model/info", "sk-testkey-123456", never, { resolve, request: getter(200, JSON.stringify({ data: [] }), {}, (o) => { seen = o; }) });
    expect(out).toEqual({ data: [] });
    expect(seen).toMatchObject({ method: "GET", path: "/v1/model/info", hostname: "llm.example.com", port: 443, headers: { authorization: "Bearer sk-testkey-123456", "accept-encoding": "identity" } });
  });
  it.each([
    ["a refused address (private)", async () => [{ address: "10.0.0.5", family: 4 }], getter(200, "{}")],
    ["a non-2xx status", resolve, getter(404, "{}")],
    ["a redirect", resolve, getter(302, "{}", { location: "https://evil.example/" })],
    ["an encoded answer", resolve, getter(200, "{}", { "content-encoding": "gzip" })],
    ["text that is not JSON", resolve, getter(200, "<html>")],
    ["an answer over the byte cap", resolve, getter(200, JSON.stringify({ pad: "x".repeat(2_000_000) }))],
  ])("%s is no answer (undefined), never an error", async (_name, res, request) => {
    expect(await getEndpointJson(target, "/v1/model/info", "sk-testkey-123456", never, { resolve: res, request })).toBeUndefined();
  });
  it("a path that is not a fixed plain path, an aborted signal and a busy limiter read nothing and send nothing", async () => {
    let sends = 0;
    const request = getter(200, "{}", {}, () => { sends++; });
    for (const path of ["v1/models", "/v1/../etc", "/v1/models?x=1", "//evil", "/v1/mod els", ""]) expect(await getEndpointJson(target, path, "sk-testkey-123456", never, { resolve, request }), path).toBeUndefined();
    const aborted = new AbortController(); aborted.abort();
    expect(await getEndpointJson(target, "/v1/models", "sk-testkey-123456", aborted.signal, { resolve, request })).toBeUndefined();
    const limiter = new EndpointResolveLimiter(1, 1); limiter.take("c");
    expect(await getEndpointJson(target, "/v1/models", "sk-testkey-123456", never, { resolve, request, limiter, company: "c" })).toBeUndefined();
    expect(sends).toBe(0);
  });
  it("a gateway that never answers is given up on after the time cap", async () => {
    const silent = (() => { const call = new EventEmitter() as EventEmitter & { end(): void; destroy(): void }; call.end = () => undefined; call.destroy = () => undefined; return call; }) as never;
    expect(await getEndpointJson(target, "/v1/models", "sk-testkey-123456", never, { resolve, request: silent, timeoutMs: 20 })).toBeUndefined();
  });
});
