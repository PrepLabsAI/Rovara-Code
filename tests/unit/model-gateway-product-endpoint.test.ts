import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { denyNetwork } from "./model-gateway-no-network.js";
import { MemorySink, mint, now } from "./model-gateway-fixture.js";
import { admin, change, cid, iss, pid, productCall, productGateway, productScope, storeKit } from "./model-gateway-product-fixture.js";
import type { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { PRODUCT_ENDPOINT_PATH, PRODUCT_ENDPOINT_MODEL } from "../../packages/model-gateway/src/product-endpoint.js";
import { EVAL_SPENT_PATH, ProductEvalStages } from "../../packages/model-gateway/src/product-eval.js";
import { storedEvalApprovals, storedEvalBudget } from "../../packages/model-gateway/src/eval-approvals.js";
import { handleGateway } from "../../packages/model-gateway/src/server.js";
import { PRODUCT_NOT_SET_UP, PRODUCT_KEY_REFUSED, type ProductRouteOptions } from "../../packages/model-gateway/src/product-route.js";
import { PRODUCT_MODEL_UNPRICED } from "../../packages/model-gateway/src/guard.js";
import { ENDPOINT_ADDRESS_REFUSED } from "../../packages/model-gateway/src/endpoint-guard.js";
import { createEndpointTransport, createProductEndpointTransport, encodedAnswer, EndpointResolveLimiter, processResolveLimiter, productResolveLimiter } from "../../packages/model-gateway/src/endpoint-source.js";
import { NotSentError, type ProviderRequest } from "../../packages/model-gateway/src/provider.js";
beforeAll(denyNetwork);

// AI-STORES V3-3: a project's own OpenAI-compatible address (LiteLLM and others) on the product route: Chat Completions only, the registered models only,
// the admin's typed price or the catalog model's, the address checked again on every call, spend-first on the project, and nothing of the address or key out.
const KEY = `sk-${randomBytes(18).toString("hex")}`;
const HOST = "llm.example.com";
const text = (models: unknown[], baseUrl = `https://${HOST}/v1`) => JSON.stringify({ scheme: "openai_compatible", baseUrl, key: KEY, models });
const CATALOG = { name: "team-gpt", catalog: { provider: "openai", modelId: "gpt-4.1" } };
const TYPED = { name: "team/claude-x", price: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } };
const answer = (usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5 }): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage })); })();
const stream = (usage: Record<string, unknown>): AsyncIterable<Uint8Array> => (async function* () {
  yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
  yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage })}\n\n`);
  yield Buffer.from("data: [DONE]\n\n");
})();
const body = (model: string, extra: Record<string, unknown> = {}) => ({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 100, ...extra });
const spent = async (meter: InMemoryMeter) => (await meter.read(productScope)).map((r) => [r.item, r.spentMicros]);
const untouched = async (meter: InMemoryMeter) => (await meter.read(productScope)).every((r) => r.spentMicros === 0 && r.reservedMicros === 0 && r.committed === 0 && !r.overrun);

interface Seen { calls: ProviderRequest[]; targets: Array<{ hostname: string; path: string }>; keys: string[][]; transport: NonNullable<ProductRouteOptions["endpoint"]>["transport"] }
function wire(reply: (r: ProviderRequest) => { status: number; body: AsyncIterable<Uint8Array> } = () => ({ status: 200, body: answer() }), refuse?: "address" | "busy"): Seen {
  const seen: Seen = { calls: [], targets: [], keys: [], transport: (target, onRefused, company, project) => { seen.keys.push([company, project]); seen.targets.push({ hostname: target.hostname, path: target.path }); return async (request) => { if (refuse !== undefined) { onRefused(refuse); throw new NotSentError(); } seen.calls.push(request); return reply(request); }; } };
  return seen;
}
async function gateway(seen: Seen, options: { models?: unknown[]; baseUrl?: string; connect?: boolean; modelLimits?: (provider: string, model: string) => unknown } = {}) {
  const kit = storeKit();
  if (options.connect !== false) await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text(options.models ?? [CATALOG, TYPED], options.baseUrl) });
  const g = await productGateway({ kit, connect: false, modelLimits: { maxOutputTokens: options.modelLimits ?? (() => 8192) }, endpoint: { transport: seen.transport } });
  return g;
}

describe("the endpoint wire: Chat Completions to the project's own address", () => {
  it("a typed price: forwards the checked body (max_tokens, the name the address serves) to the address's path with its own key, and settles usage x the typed price to the project", async () => {
    const seen = wire(); const g = await gateway(seen);
    const reserve = vi.spyOn(g.productMeter, "reserve");
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status, sink.text()).toBe(200);
    expect(seen.targets).toEqual([{ hostname: HOST, path: "/v1/chat/completions" }]);
    // The route names the company AND the project, so the app limiter is per project.
    expect(seen.keys).toEqual([[cid, pid]]);
    expect(seen.calls).toHaveLength(1);
    expect(seen.calls[0]).toMatchObject({ key: KEY, path: "/v1/chat/completions" });
    expect(Object.keys(seen.calls[0]!.headers)).toEqual(["content-type"]);
    const sent = JSON.parse(Buffer.from(seen.calls[0]!.body).toString()) as Record<string, unknown>;
    expect(sent).toMatchObject({ model: "team/claude-x", max_tokens: 100 });
    expect(sent.max_completion_tokens).toBeUndefined();
    // 10 x $3/M + 5 x $15/M = 30 + 75 = 105 micros, on the project's rows only, spend-first.
    expect(reserve.mock.calls[0]![0]).toMatchObject({ fit: "spend-first", routeClass: "product" });
    expect(await spent(g.productMeter)).toEqual([["task", 105], ["project", 105], ["company", 105]]);
    // The answer is the address's own bytes: OpenAI-shaped, not translated.
    expect(JSON.parse(sink.text())).toMatchObject({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 10 } });
  });
  it("a catalog model is priced and limited as the catalog model it stands for (the price snapshot's row)", async () => {
    const seen = wire(); const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt"));
    expect(sink.status, sink.text()).toBe(200);
    // The test price source answers $1/M in and $2/M out for every model: 10 + 10 = 20 micros.
    expect(await spent(g.productMeter)).toEqual([["task", 20], ["project", 20], ["company", 20]]);
    expect(JSON.parse(Buffer.from(seen.calls[0]!.body).toString())).toMatchObject({ model: "team-gpt" });
  });
  it("streams with include_usage forced and settles from the final usage chunk at the typed price", async () => {
    const seen = wire(() => ({ status: 200, body: stream({ prompt_tokens: 10, completion_tokens: 5 }) })); const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x", { stream: true }));
    expect(sink.status).toBe(200); expect(sink.text()).toContain("[DONE]");
    expect((JSON.parse(Buffer.from(seen.calls[0]!.body).toString()) as { stream_options?: unknown }).stream_options).toEqual({ include_usage: true });
    expect((await spent(g.productMeter))[0]).toEqual(["task", 105]);
  });
  it("no price, no call: a catalog model whose catalog row has no limit is refused before any hold or send", async () => {
    const seen = wire(); const g = await gateway(seen, { modelLimits: (_p, model) => model === "gpt-4.1" ? undefined : 8192 });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt"));
    expect(sink.status).toBe(400); expect(sink.text()).toContain(PRODUCT_MODEL_UNPRICED);
    expect(reserve).not.toHaveBeenCalled(); expect(seen.calls).toHaveLength(0);
    // The typed-price model next to it still works.
    expect((await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"))).status).toBe(200);
  });
  it("only the registered models: any other name (including a catalog name) is refused before any hold or send, in fixed words", async () => {
    const seen = wire(); const g = await gateway(seen);
    const reserve = vi.spyOn(g.productMeter, "reserve");
    for (const model of ["gpt-4.1", "TEAM-GPT", "team-gpt ", "other/model"]) {
      const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body(model));
      expect(sink.status, model).toBe(400);
      if (model !== "team-gpt ") expect(sink.text()).toContain(PRODUCT_ENDPOINT_MODEL.message);
      expect(sink.text()).not.toContain(HOST);
    }
    expect(reserve).not.toHaveBeenCalled(); expect(seen.calls).toHaveLength(0); expect(await untouched(g.productMeter)).toBe(true);
  });
  it("only this path answers: not Responses, not embeddings, not a model list, not a query; and a project with nothing connected is not set up", async () => {
    const seen = wire(); const g = await gateway(seen);
    for (const path of ["/v1/product/endpoint/v1/responses", "/v1/product/endpoint/v1/embeddings", "/v1/product/endpoint/v1/models", `${PRODUCT_ENDPOINT_PATH}?x=1`, "/v1/product/endpoint/v1/chat/completions/", "/v1/product/endpoint/chat/completions"]) expect((await productCall(g.deps, path, body("team-gpt"))).status, path).toBe(404);
    expect(seen.calls).toHaveLength(0);
    const empty = await gateway(wire(), { connect: false });
    const sink = await productCall(empty.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt"));
    expect(sink.status).toBe(404); expect(sink.text()).toContain(PRODUCT_NOT_SET_UP);
  });
  it("is not mounted without an endpoint transport (404), and an eval stage scope header is not served on it", async () => {
    const kit = storeKit();
    await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text([TYPED]) });
    const off = await productGateway({ kit, connect: false });
    expect((await productCall(off.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"))).status).toBe(404);
    const seen = wire(); const on = await gateway(seen);
    expect((await productCall(on.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"), undefined, { "x-rovara-eval-scope": "scope" })).status).toBe(404);
  });
  it("another project's, the company's and a maintainer-era key never serve: the project's OWN source only", async () => {
    const seen = wire(); const g = await gateway(seen);
    const other = await gateway(wire(), { connect: false });
    expect((await productCall(other.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt"))).status).toBe(404);
    expect((await g.kit.store.resolve(iss, cid, "api", "endpoint"))).toBeUndefined();
  });
});

describe("the address is checked again on every call, in fixed words", () => {
  it("the name's DNS answered a private address: nothing is sent, nothing is spent, the words never repeat the address", async () => {
    const seen = wire(undefined, "address"); const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status).toBe(403); expect(sink.text()).toContain(ENDPOINT_ADDRESS_REFUSED);
    expect(sink.text()).not.toContain(HOST); expect(sink.text()).not.toContain(KEY);
    expect(seen.calls).toHaveLength(0);
    expect((await spent(g.productMeter)).every(([, n]) => n === 0)).toBe(true);
  });
  it("too many resolutions at once: 429 busy, not sent, $0", async () => {
    const seen = wire(undefined, "busy"); const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status).toBe(429); expect(sink.text()).not.toContain(HOST);
    expect((await spent(g.productMeter)).every(([, n]) => n === 0)).toBe(true);
  });
  it("the real transport: a host that resolves to a private, metadata or loopback address is refused and never connected to", async () => {
    for (const address of ["10.0.0.5", "169.254.169.254", "127.0.0.1", "fd00:ec2::254", "::ffff:10.0.0.1"]) {
      const connect = vi.fn(); let refused: string | undefined;
      const kit = storeKit();
      await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text([TYPED]) });
      const g = await productGateway({ kit, connect: false, endpoint: { transport: (target, onRefused, company) => createEndpointTransport(target, { onRefused: (r) => { refused = r; onRefused(r); }, company, translate: false, resolve: async () => [{ address, family: address.includes(":") ? 6 : 4 }], request: connect as never }) } });
      const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
      expect(sink.status, address).toBe(403); expect(refused).toBe("address"); expect(connect).not.toHaveBeenCalled();
      expect(sink.text()).not.toContain(address);
    }
  });
  it("the real transport passes the address's answer through untouched (no Anthropic translation) and pins the checked address", async () => {
    const requests: Array<{ hostname?: string; port?: number; path?: string; lookup?: unknown }> = [];
    const fakeRequest = ((options: { hostname: string; port: number; path: string; lookup: unknown }, onResponse: (r: unknown) => void) => {
      requests.push(options);
      const call = new EventEmitter() as EventEmitter & { end(b: unknown): void; destroy(): void };
      call.end = () => { const response = Object.assign(answer({ prompt_tokens: 7, completion_tokens: 3 }), { statusCode: 200, destroy: () => undefined }); queueMicrotask(() => onResponse(response)); };
      call.destroy = () => undefined;
      return call;
    }) as never;
    const kit = storeKit();
    await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text([TYPED]) });
    const g = await productGateway({ kit, connect: false, endpoint: { transport: (target, onRefused, company) => createEndpointTransport(target, { onRefused, company, translate: false, resolve: async () => [{ address: "93.184.216.34", family: 4 }], request: fakeRequest }) } });
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status, sink.text()).toBe(200);
    expect(requests).toMatchObject([{ hostname: HOST, port: 443, path: "/v1/chat/completions" }]);
    expect(JSON.parse(sink.text())).toMatchObject({ choices: [{ message: { content: "hi" } }] });
    // 7 x $3/M + 3 x $15/M = 21 + 45 = 66.
    expect((await spent(g.productMeter))[0]).toEqual(["task", 66]);
  });
});

describe("failures never leak and never charge a refused key", () => {
  it("a refused key (401) is the settings word, free, and marked for the settings page; the address's own words are not echoed", async () => {
    const seen = wire(() => ({ status: 401, body: (async function* () { yield Buffer.from(JSON.stringify({ error: { message: `bad key ${KEY} at ${HOST}` } })); })() }));
    const g = await gateway(seen); const warn = vi.spyOn(g.kit.store, "recordWarning");
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status).toBe(502); expect(sink.text()).toContain(PRODUCT_KEY_REFUSED);
    expect(sink.text()).not.toContain(KEY); expect(sink.text()).not.toContain(HOST);
    expect(warn).toHaveBeenCalledTimes(1);
    expect((await spent(g.productMeter)).every(([, n]) => n === 0)).toBe(true);
  });
  it("an answer with no usage keeps the hold at the typed price (never below what could have been spent)", async () => {
    const seen = wire(() => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] })); })() }));
    const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    expect(sink.status).toBe(200);
    // The hold stays committed: the 100-token ceiling at the typed output price ($15/M = 1,500 micros) plus the prompt, never less.
    expect((await (g.productMeter).read(productScope)).map((r) => r.committed >= 1_500)).toEqual([true, true, true]);
  });
  it("a company/admin-less tampering: the typed price cannot be changed by the request (extra price fields are refused)", async () => {
    const seen = wire(); const g = await gateway(seen);
    for (const extra of [{ price: { inputMicrosPerMTok: 1 } }, { metadata: { price: 1 } }, { cost: 0 }]) {
      expect((await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x", extra))).status, JSON.stringify(extra)).toBe(400);
    }
    expect(seen.calls).toHaveLength(0);
  });
});

describe("name resolutions are limited per project for app calls, apart from the Coding AI endpoint", () => {
  const target = { hostname: HOST, path: "/v1/chat/completions", literal: false };
  const request = (): ProviderRequest => ({ body: Buffer.from(JSON.stringify({ model: "m", messages: [] })), headers: {}, key: KEY, signal: new AbortController().signal, path: target.path });
  /** A resolver that never answers until released: the call holds its resolve slot meanwhile. */
  const slow = () => { let release: () => void = () => undefined; const gate = new Promise<void>((resolve) => { release = resolve; }); return { release: () => release(), resolve: async () => { await gate; return []; } }; };
  it("the app limiter is its own object; one project filling its slots makes only that project busy, not another project, another company or the coding endpoint", async () => {
    expect(productResolveLimiter).not.toBe(processResolveLimiter);
    const limiter = new EndpointResolveLimiter(2, 16); const busy: string[] = [];
    const held = slow();
    const make = (company: string, project: string) => createProductEndpointTransport(target, { company, project, limiter, resolve: held.resolve, onRefused: (r) => busy.push(`${company}/${project}:${r}`) });
    const first = [make(cid, "web")(request()), make(cid, "web")(request())];
    await new Promise((r) => setImmediate(r));
    await expect(make(cid, "web")(request())).rejects.toBeInstanceOf(NotSentError);
    expect(busy).toEqual([`${cid}/web:busy`]);
    // Another project of the same company, and another company's project of the same name, still resolve (they wait on the slow DNS, not refused).
    const others = [make(cid, "api")(request()), make("org_" + "b".repeat(20), "web")(request())];
    await new Promise((r) => setImmediate(r));
    expect(busy).toEqual([`${cid}/web:busy`]);
    // The coding endpoint's limiter is untouched by all of it.
    const release = processResolveLimiter.take(cid); expect(release).toBeDefined(); release?.();
    held.release();
    await Promise.allSettled([...first, ...others]);
  });
  it("the app calls' process cap is its own: filling it leaves the coding endpoint's slots free", () => {
    const taken = Array.from({ length: 32 }, (_, i) => productResolveLimiter.take(JSON.stringify([cid, `p${i}`])));
    expect(taken.every((t) => t !== undefined)).toBe(true);
    expect(productResolveLimiter.take(JSON.stringify([cid, "extra"]))).toBeUndefined();
    const coding = processResolveLimiter.take(cid); expect(coding).toBeDefined();
    coding?.(); for (const t of taken) t?.();
  });
});

describe("AI-STORES V3-4: an eval stage on the project's own address", () => {
  async function staged(endpoint: boolean) {
    const kit = storeKit();
    await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text([CATALOG, TYPED]) });
    const stages = new ProductEvalStages({ approvals: storedEvalApprovals(kit.store, () => now), budget: storedEvalBudget(kit.store), now: () => now });
    const seen = wire();
    const g = await productGateway({ kit, connect: false, evalStages: stages, ...(endpoint ? { endpoint: { transport: seen.transport } } : {}) });
    return { g, stages, seen };
  }
  const live = () => new AbortController().signal;
  it("a project whose only source is its own address is connected for a stage once the route mounts the address, and not before", async () => {
    expect(await (await staged(true)).stages.connected({ iss, cid, pid }, live())).toBe(true);
    expect(await (await staged(false)).stages.connected({ iss, cid, pid }, live())).toBe(false);
  });
  it("a call at the typed price shows in /v1/product/eval/spent (the stage stops at approved dollars from that figure), and a stage's scope header on the address path is a 404", async () => {
    const { g } = await staged(true);
    const spentOf = async () => {
      const sink = new MemorySink();
      await handleGateway(g.deps, { method: "POST", url: EVAL_SPENT_PATH, headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield Buffer.from("{}"); })() }, sink);
      return { status: sink.status, json: JSON.parse(sink.text()) as unknown };
    };
    expect(await spentOf()).toEqual({ status: 200, json: { costMicros: 0 } });
    expect((await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"))).status).toBe(200);
    // 10 x $3/M + 5 x $15/M = 105 micros, the same figure the meter's task row holds.
    expect(await spentOf()).toEqual({ status: 200, json: { costMicros: 105 } });
    const scoped = new MemorySink();
    await handleGateway(g.deps, { method: "POST", url: PRODUCT_ENDPOINT_PATH, headers: { "content-type": "application/json", "x-api-key": mint(), "x-rovara-eval-scope": "0f8fad5b-d9cb-469f-a165-70867728950e" }, body: (async function* () { yield Buffer.from(JSON.stringify(body("team/claude-x"))); })() }, scoped);
    expect(scoped.status).toBe(404);
    expect(await spentOf()).toEqual({ status: 200, json: { costMicros: 105 } });
  });
});

describe("AI-STORES V3-4 round 2: an answer never carries the project's own address", () => {
  const BASE = `https://${HOST}/v1`;
  const chunks = (...parts: string[]): AsyncIterable<Uint8Array> => (async function* () { for (const part of parts) yield Buffer.from(part); })();
  const call = async (reply: () => AsyncIterable<Uint8Array>, extra: Record<string, unknown> = {}) => {
    const seen = wire(() => ({ status: 200, body: reply() })); const g = await gateway(seen);
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x", extra));
    return { sink, g };
  };
  const json = (extra: Record<string, unknown>) => JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 }, ...extra });
  it.each([
    ["the host", `served by ${HOST} today`],
    ["the base URL", `see ${BASE}`],
    ["the origin", `https://${HOST}`],
    ["the host in capitals", `SERVED BY ${HOST.toUpperCase()}`],
    ["the base URL with escaped slashes (JSON written by another serializer)", `https:\\/\\/${HOST}\\/v1`],
    ["the base URL percent-encoded", encodeURIComponent(BASE)],
  ])("%s in a 200 answer is cut: nothing of the address leaves and the call is not a clean answer", async (_name, echo) => {
    const { sink } = await call(() => chunks(json({ model_info: echo })));
    expect(sink.text()).not.toContain(HOST); expect(sink.text().toLowerCase()).not.toContain(HOST);
    expect(sink.text()).not.toContain("example.com"); expect(sink.text()).not.toContain(encodeURIComponent(HOST));
    expect(sink.status === 200 && (JSON.parse(sink.text() || "{}") as { model_info?: unknown }).model_info !== undefined).toBe(false);
  });
  it("an address split across stream chunks (anywhere inside it) is still cut; the bytes before it are not held back forever", async () => {
    const whole = `data: ${JSON.stringify({ choices: [{ delta: { content: `try ${BASE} now` } }] })}\n\n`;
    const at = whole.indexOf(HOST) + 5;
    const { sink } = await call(() => chunks(whole.slice(0, at), whole.slice(at, at + 3), whole.slice(at + 3), "data: [DONE]\n\n"), { stream: true });
    expect(sink.text()).not.toContain(HOST); expect(sink.text()).not.toContain("example.com"); expect(sink.text()).not.toContain("llm.exa");
  });
  it("round 3: a mixed-case address, and the address in base64 at each alignment, in a 200 answer is cut", async () => {
    for (const echo of ["via Https://LLM.Example.com/v1", "via lLm.eXaMpLe.CoM", ...[0, 1, 2].map((pad) => Buffer.concat([Buffer.alloc(pad, 0x41), Buffer.from(HOST)]).toString("base64"))]) {
      const { sink } = await call(() => chunks(json({ note: echo })));
      expect(sink.text().toLowerCase(), echo).not.toContain("example"); expect(sink.text(), echo).not.toContain(echo);
    }
  });
  it("round 3: an address split across SSE delta events (each frame a separate piece of text) is cut, and no part of it was written", async () => {
    const delta = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;
    const { sink } = await call(() => chunks(delta("it is at llm.exam"), delta("ple.com"), delta(" ".repeat(150)), "data: [DONE]\n\n"), { stream: true });
    expect(sink.text()).not.toContain("llm.exam"); expect(sink.text()).not.toContain("ple.com");
  });
  it("round 3: a clean stream of delta events arrives whole and in order", async () => {
    const delta = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;
    const frames = [delta("hello "), delta("there"), `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n"];
    const { sink } = await call(() => chunks(...frames), { stream: true });
    expect(sink.status).toBe(200); expect(sink.text()).toBe(frames.join(""));
  });
  it("a clean answer still passes whole, and the key is still cut as before", async () => {
    const clean = await call(() => chunks(json({ note: "fine" })));
    expect(clean.sink.status).toBe(200); expect(JSON.parse(clean.sink.text())).toMatchObject({ note: "fine" });
    const keyed = await call(() => chunks(json({ note: KEY })));
    expect(keyed.sink.text()).not.toContain(KEY);
  });
  it("another project's own address in the answer is not this call's business: only this connection's address is scanned (no false cut for other hosts)", async () => {
    const { sink } = await call(() => chunks(json({ note: "docs at https://docs.other-site.org/v1" })));
    expect(sink.status).toBe(200); expect(sink.text()).toContain("other-site.org");
  });
});

describe("AI-STORES V3-4 round 4: an encoded answer cannot be scanned, so it is refused (the real transport)", () => {
  const sendWith = async (headers: Record<string, string | string[]> | undefined) => {
    const requests: Array<{ headers?: Record<string, string> }> = []; let destroyed = 0;
    const fakeRequest = ((options: { headers: Record<string, string> }, onResponse: (r: unknown) => void) => {
      requests.push(options);
      const call = new EventEmitter() as EventEmitter & { end(b: unknown): void; destroy(): void };
      call.end = () => { const response = Object.assign(answer({ prompt_tokens: 7, completion_tokens: 3 }), { statusCode: 200, ...(headers === undefined ? {} : { headers }), destroy: () => { destroyed++; } }); queueMicrotask(() => onResponse(response)); };
      call.destroy = () => undefined;
      return call;
    }) as never;
    const kit = storeKit();
    await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text([TYPED]) });
    const g = await productGateway({ kit, connect: false, endpoint: { transport: (target, onRefused, company) => createEndpointTransport(target, { onRefused, company, translate: false, resolve: async () => [{ address: "93.184.216.34", family: 4 }], request: fakeRequest }) } });
    const sink = await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("team/claude-x"));
    return { sink, requests, destroyed, g };
  };
  it("the request asks for no encoding", async () => {
    const { requests } = await sendWith(undefined);
    expect(requests[0]!.headers!["accept-encoding"]).toBe("identity");
  });
  it.each([["gzip"], ["deflate"], ["br"], ["zstd"], ["GZIP"], ["identity, gzip"], ["x-unknown"]])("a 200 answer in content-encoding %s is a failed call: nothing of it is passed on and the connection is closed", async (encoding) => {
    const { sink, destroyed } = await sendWith({ "content-encoding": encoding });
    expect(sink.status).not.toBe(200); expect(sink.text()).not.toContain("hi"); expect(destroyed).toBeGreaterThan(0);
  });
  it.each([[undefined], [{}], [{ "content-encoding": "identity" }], [{ "content-encoding": "" }], [{ "content-encoding": " Identity " }]])("an answer with no encoding (%j) is served as before", async (headers) => {
    const { sink } = await sendWith(headers);
    expect(sink.status, sink.text()).toBe(200);
  });
  it("encodedAnswer reads a header value, a list of them and an absent one", () => {
    expect(encodedAnswer(undefined)).toBe(false); expect(encodedAnswer("identity")).toBe(false); expect(encodedAnswer(["identity", ""])).toBe(false);
    expect(encodedAnswer("gzip")).toBe(true); expect(encodedAnswer(["identity", "br"])).toBe(true); expect(encodedAnswer("identity,deflate")).toBe(true);
  });
});
