import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { caps as agentCaps, MemorySink, mint, now, scope as agentScope, sse } from "./model-gateway-fixture.js";
import { change, cid, iss, maintainer, pid, productCall, productGateway, productScope, storeKit, PRODUCT_COMPANY_OWNER } from "./model-gateway-product-fixture.js";
import { openRouterRows } from "./model-gateway-openrouter-rows.js";
import { PRODUCT_KEY_REFUSED, PRODUCT_NOT_SET_UP, PRODUCT_PROVIDER_QUOTA, PRODUCT_PROVIDER_REFUSED, type ProductKeySource } from "../../packages/model-gateway/src/product-route.js";
import { createProductCaps } from "../../packages/model-gateway/src/product-route.js";
import type { CapsSource } from "../../packages/model-gateway/src/caps.js";
import { PRODUCT_MODEL_UNPRICED, PRODUCT_OPENROUTER_TEXT_ONLY } from "../../packages/model-gateway/src/guard.js";
import { EVAL_SPENT_PATH, ProductEvalStages } from "../../packages/model-gateway/src/product-eval.js";
import { handleGateway, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { storedEvalApprovals, storedEvalBudget } from "../../packages/model-gateway/src/eval-approvals.js";
import { guardOpenAiResponses, PRODUCT_RESPONSES_REFUSED } from "../../packages/model-gateway/src/product-openai.js";
import { guardOpenAi, OPENAI_IMAGE_HOLD_TOKENS } from "../../packages/model-gateway/src/learning-openai.js";
import { LEARNING_OWNER, type ProductProvider } from "../../packages/model-gateway/src/product-keys.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { passthroughAnswer } from "../../packages/model-gateway/src/chat-passthrough.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
beforeAll(denyNetwork);

// PRODUCT-AI S2: the product route's provider table (openai Chat with images, openai Responses, openrouter, anthropic). Every entry runs on
// the PROJECT's own key through the shared money core, spend-first, on a meter that is its own cap.
const KEY = `sk-${randomUUID().replaceAll("-", "")}`;
const OPENAI_CHAT = "/v1/product/openai/v1/chat/completions";
const OPENAI_RESPONSES = "/v1/product/openai/v1/responses";
const OPENROUTER_CHAT = "/v1/product/openrouter/api/v1/chat/completions";
const ANTHROPIC = "/v1/product/anthropic/v1/messages";
const caps = { taskMicros: 2_000_000, projectMonthMicros: 50_000_000 };
// A 1x1 PNG, built from bytes (no key-shaped or file literal).
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex").toString("base64");
const dataUrl = `data:image/png;base64,${PNG}`;

type Wired = Partial<Record<ProductProvider, { owner?: string; provider?: ProductProvider }>>;
/** A key source that answers the wire providers from `wired` (the store cannot hold them in a project document until S4) and everything else from the real store. */
function keySource(base: ProductKeySource, wired: Wired, warnings: Array<{ provider: ProductProvider; status: number }> = []) {
  const opened: string[] = [];
  const source: ProductKeySource & { opened: string[]; warnings: typeof warnings } = {
    opened, warnings,
    capsFor: (i, c, p) => base.capsFor(i, c, p),
    async resolve(i, c, p, provider) {
      const w = wired[provider];
      return w === undefined ? base.resolve(i, c, p, provider) : { sourceId: `src_${provider}`, owner: w.owner ?? p, provider: w.provider ?? provider, caps, versionId: "11111111-1111-4111-8111-111111111111" };
    },
    async useKey(i, c, resolution) { if (wired[resolution.provider] === undefined) return base.useKey(i, c, resolution); opened.push(resolution.owner); return KEY; },
    async recordWarning(_i, _c, resolution, status) { warnings.push({ provider: resolution.provider, status }); },
  };
  return source;
}
const chatAnswer = (usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5 }): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage })); })();
const chatStream = (usage: Record<string, unknown>, extra: Record<string, unknown> = {}): AsyncIterable<Uint8Array> => (async function* () {
  yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
  yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage, ...extra })}\n\n`);
  yield Buffer.from("data: [DONE]\n\n");
})();
const responsesAnswer = (usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 5 }): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "r", object: "response", status: "completed", usage })); })();
const responsesStream = (usage: Record<string, unknown>, terminal = "response.completed"): AsyncIterable<Uint8Array> => (async function* () {
  yield Buffer.from(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { status: "in_progress" } })}\n\n`);
  yield Buffer.from(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`);
  yield Buffer.from(`event: ${terminal}\ndata: ${JSON.stringify({ type: terminal, response: { status: "completed", usage } })}\n\n`);
})();
const anthropicAnswer = (input = 10, output = 5): AsyncIterable<Uint8Array> => (async function* () {
  yield sse("message_start", { message: { usage: { input_tokens: input, output_tokens: 0 } } });
  yield sse("message_delta", { usage: { output_tokens: output } });
  yield sse("message_stop");
})();
const sentJson = (r: ProviderRequest): Record<string, unknown> => JSON.parse(Buffer.from(r.body).toString()) as Record<string, unknown>;
const rowsOf = (meter: InMemoryMeter, who = productScope) => meter.read(who);
/** No spend, hold or overrun on any row of the scope: the meter has not been touched. */
const untouched = (rows: Awaited<ReturnType<InMemoryMeter["read"]>>): boolean => rows.every((r) => r.spentMicros === 0 && r.reservedMicros === 0 && r.committed === 0 && !r.overrun);

interface World { calls: ProviderRequest[]; transport: ProviderTransport }
function world(answer: (request: ProviderRequest) => { status: number; body: AsyncIterable<Uint8Array> }): World {
  const calls: ProviderRequest[] = [];
  return { calls, transport: async (request) => { calls.push(request); return answer(request); } };
}
async function gateway(wired: Wired, w: World, options: { modelLimits?: { maxOutputTokens: (provider: string, model: string) => unknown }; openRouter?: Awaited<ReturnType<typeof openRouterRows>>; warnings?: Array<{ provider: ProductProvider; status: number }>; companyCaps?: CapsSource; ceilingMicros?: number } = {}) {
  const kit = storeKit();
  const keys = keySource(kit.store, wired, options.warnings);
  const g = await productGateway({
    kit, keys, connect: false, modelLimits: options.modelLimits ?? { maxOutputTokens: () => 8192 },
    chatTransports: { openai: w.transport, openrouter: w.transport, anthropic: w.transport },
    ...(options.openRouter === undefined ? {} : { openRouter: options.openRouter, overrides: { openRouter: options.openRouter, chargeReceipts: { source: (_c: unknown, _m: unknown, resolved: unknown) => resolved as never } } }),
    ...(options.companyCaps === undefined ? {} : { companyCaps: options.companyCaps }),
    ...(options.ceilingMicros === undefined ? {} : { ceilingMicros: options.ceilingMicros }),
  });
  return { ...g, keys };
}
const chat = { model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 100 };

describe("openai Chat Completions entry", () => {
  it("admits on the project's own key, forwards the checked body to the fixed path, settles usage x price to the product meter, and touches nothing of the coding company row", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openai: {} }, w);
    const reserve = vi.spyOn(g.productMeter, "reserve");
    const sink = await productCall(g.deps, OPENAI_CHAT, chat);
    expect(sink.status, sink.text()).toBe(200);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]).toMatchObject({ key: KEY, path: "/v1/chat/completions" });
    expect(Object.keys(w.calls[0]!.headers)).toEqual(["content-type"]);
    expect(JSON.parse(Buffer.from(w.calls[0]!.body).toString())).toMatchObject({ model: "gpt-5-mini", max_completion_tokens: 100 });
    // Spend-first on the project's own account (the meter is told so), settled to the project: 10 x $1/M + 5 x $2/M = 20 micros.
    expect(reserve.mock.calls[0]![0]).toMatchObject({ fit: "spend-first", routeClass: "product" });
    expect((await rowsOf(g.productMeter)).map((r) => [r.item, r.spentMicros])).toEqual([["task", 20], ["project", 20], ["company", 20]]);
    // The coding meter (agent company row) never saw it: no row at all.
    expect(untouched(await g.meter.read(agentScope))).toBe(true);
    expect(g.keys.opened).toEqual([pid]);
  });
  it("streams with include_usage forced and settles from the final usage chunk", async () => {
    const w = world(() => ({ status: 200, body: chatStream({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } }) }));
    const g = await gateway({ openai: {} }, w);
    const sink = await productCall(g.deps, OPENAI_CHAT, { ...chat, stream: true });
    expect(sink.status).toBe(200); expect(sink.text()).toContain("[DONE]");
    expect(sentJson(w.calls[0]!).stream_options).toEqual({ include_usage: true });
    // 6 input + 4 cache-read (at the input rate: no cache price) + 5 x 2 = 20.
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(20);
  });
  it("accepts a bounded inline image, holds its bound (not its bytes), and refuses a remote URL, a second kind of part, an unreadable image and too many images before any hold", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openai: {} }, w);
    const reserve = vi.spyOn(g.productMeter, "reserve");
    const withImage = (url: string, extra: Record<string, unknown> = {}) => ({ ...chat, messages: [{ role: "user", content: [{ type: "text", text: "what" }, { type: "image_url", image_url: { url, ...extra } }] }] });
    expect((await productCall(g.deps, OPENAI_CHAT, withImage(dataUrl, { detail: "low" }))).status).toBe(200);
    expect((sentJson(w.calls[0]!).messages as Array<{ content: Array<{ image_url?: { url: string } }> }>)[0]!.content[1]!.image_url!.url).toBe(dataUrl);
    reserve.mockClear();
    const refused = [
      withImage("https://example.com/cat.png"), withImage("data:image/png;base64,AAAAAAAA"), withImage("data:image/svg+xml;base64,PHN2Zy8+"), withImage(dataUrl, { detail: "ultra" }),
      { ...chat, messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }] },
      { ...chat, messages: [{ role: "user", content: [{ type: "file", file: { file_id: "f" } }] }] },
      { ...chat, messages: [{ role: "assistant", content: [{ type: "image_url", image_url: { url: dataUrl } }] }] },
      { ...chat, messages: [{ role: "user", content: Array.from({ length: 101 }, () => ({ type: "image_url", image_url: { url: dataUrl } })) }] },
    ];
    for (const body of refused) { const sink = await productCall(g.deps, OPENAI_CHAT, body); expect(sink.status, JSON.stringify(body).slice(0, 80)).toBe(400); }
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(1);
  });
  it("holds each image at OpenAI's dearest per-image cost (not the Claude formula): when usage cannot be read the call settles at least that", async () => {
    const withImages = (n: number, detail: string) => ({ ...chat, messages: [{ role: "user", content: Array.from({ length: n }, () => ({ type: "image_url", image_url: { url: dataUrl, detail } })) }] });
    for (const detail of ["low", "high", "auto"]) {
      const g1 = guardOpenAi(Buffer.from(JSON.stringify(withImages(2, detail))), { "content-type": "application/json" }, { maxOutputTokens: () => 8192 }, { provider: "openai", product: {} });
      if (!g1.ok) throw new Error("refused"); expect(g1.images?.tokens).toBe(2 * OPENAI_IMAGE_HOLD_TOKENS);
    }
    // No usage in the answer: the call falls back to its hold, which includes the images (one image alone is 32,768 tokens x $1/M = 32,768 micros).
    const w = world(() => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] })); })() }));
    const g = await gateway({ openai: {} }, w);
    expect((await productCall(g.deps, OPENAI_CHAT, withImages(1, "low"))).status).toBe(200);
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBeGreaterThanOrEqual(OPENAI_IMAGE_HOLD_TOKENS);
    // The same on the Responses entry.
    const g2 = guardOpenAiResponses(Buffer.from(JSON.stringify({ model: "gpt-5-mini", input: [{ role: "user", content: [{ type: "input_image", image_url: dataUrl }] }] })), { "content-type": "application/json" }, { maxOutputTokens: () => 8192 });
    if (!g2.ok) throw new Error("refused"); expect(g2.images?.tokens).toBe(OPENAI_IMAGE_HOLD_TOKENS);
  });
  it("refuses fields the guard does not know (hosted tools, a priority tier, several answers, a custom endpoint override) and a model with no price row, before any hold or send", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openai: {} }, w, { modelLimits: { maxOutputTokens: (_p, model) => model === "gpt-5-mini" ? 8192 : undefined } });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    for (const body of [{ ...chat, web_search_options: {} }, { ...chat, service_tier: "priority" }, { ...chat, n: 2 }, { ...chat, tools: [{ type: "web_search" }] }, { ...chat, max_completion_tokens: 9000 }, { ...chat, audio: { voice: "x" } }]) {
      expect((await productCall(g.deps, OPENAI_CHAT, body)).status).toBe(400);
    }
    const unpriced = await productCall(g.deps, OPENAI_CHAT, { ...chat, model: "gpt-9-unknown" });
    expect(unpriced.status).toBe(400); expect(unpriced.text()).toContain(PRODUCT_MODEL_UNPRICED);
    expect((await productCall(g.deps, OPENAI_CHAT + "?x=1", chat)).status).toBe(404);
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(0);
  });
  it("answers the provider's failures in fixed words: a refused key (and records the warning), a bad request, used-up quota, a free server error (a 5xx), a kept hold (a 408)", async () => {
    const warnings: Array<{ provider: ProductProvider; status: number }> = [];
    let status = 401; let body = "{}";
    const w = world(() => ({ status, body: (async function* () { yield Buffer.from(body); })() }));
    const g = await gateway({ openai: {} }, w, { warnings });
    const run = async () => { const sink = await productCall(g.deps, OPENAI_CHAT, chat); return { status: sink.status, text: sink.text() }; };
    status = 401; const refused = await run();
    expect(refused.status).toBe(502); expect(refused.text).toContain(PRODUCT_KEY_REFUSED);
    await vi.waitFor(() => expect(warnings).toContainEqual({ provider: "openai", status: 401 }));
    status = 400; expect((await run()).text).toContain(PRODUCT_PROVIDER_REFUSED);
    status = 429; body = JSON.stringify({ error: { code: "insufficient_quota" } });
    const quota = await run(); expect(quota.status).toBe(429); expect(quota.text).toContain(PRODUCT_PROVIDER_QUOTA);
    // Free ones left nothing held or spent; a 5xx is free too (RETRY-PARITY-1204); a 408 keeps the hold.
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(0);
    for (status of [500, 502, 503, 504]) { const failed = await run(); expect(failed.status === 502 || failed.status === 503).toBe(true); expect((await rowsOf(g.productMeter))[0]!.spentMicros, String(status)).toBe(0); }
    status = 408; const failed = await run(); expect(failed.status).toBe(502);
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBeGreaterThan(0);
  });
});

describe("openai Responses entry", () => {
  const body = { model: "gpt-5-mini", input: "hi", max_output_tokens: 100 };
  it("forwards to /v1/responses with store forced off, and settles a whole answer's usage", async () => {
    const w = world(() => ({ status: 200, body: responsesAnswer({ input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }) }));
    const g = await gateway({ openai: {} }, w);
    const sink = await productCall(g.deps, OPENAI_RESPONSES, { ...body, instructions: "be brief", reasoning: { effort: "low" }, text: { format: { type: "text" } } });
    expect(sink.status, sink.text()).toBe(200);
    expect(w.calls[0]).toMatchObject({ key: KEY, path: "/v1/responses" });
    expect(JSON.parse(Buffer.from(w.calls[0]!.body).toString())).toMatchObject({ store: false, max_output_tokens: 100, model: "gpt-5-mini" });
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(20);
  });
  it("settles the streamed response.completed usage and an incomplete one, and never the failed one (it stays at its hold)", async () => {
    for (const [terminal, spent] of [["response.completed", 20], ["response.incomplete", 20]] as const) {
      const w = world(() => ({ status: 200, body: responsesStream({ input_tokens: 10, output_tokens: 5 }, terminal) }));
      const g = await gateway({ openai: {} }, w);
      const sink = await productCall(g.deps, OPENAI_RESPONSES, { ...body, stream: true });
      expect(sink.status).toBe(200);
      expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(spent);
    }
    const w = world(() => ({ status: 200, body: responsesStream({ input_tokens: 10, output_tokens: 5 }, "response.failed") }));
    const g = await gateway({ openai: {} }, w);
    await productCall(g.deps, OPENAI_RESPONSES, { ...body, stream: true });
    // No readable usage: the call settles at its estimate (held worst case), more than the 20 a real count would be.
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBeGreaterThan(20);
  });
  it("accepts text, bounded images and custom function tools, and tool-call history", async () => {
    const w = world(() => ({ status: 200, body: responsesAnswer() }));
    const g = await gateway({ openai: {} }, w);
    const ok = {
      ...body, tools: [{ type: "function", name: "f", description: "d", parameters: { type: "object", properties: {} }, strict: false }], tool_choice: { type: "function", name: "f" }, parallel_tool_calls: false,
      input: [{ role: "developer", content: "x" }, { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: dataUrl, detail: "auto" }] },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "done" }, { role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
    };
    expect((await productCall(g.deps, OPENAI_RESPONSES, ok)).status).toBe(200);
  });
  it("refuses stored and background responses, hosted tools, audio and files, remote images and unknown fields as a whole, before any hold", async () => {
    const w = world(() => ({ status: 200, body: responsesAnswer() }));
    const g = await gateway({ openai: {} }, w);
    const reserve = vi.spyOn(g.productMeter, "reserve");
    const refused: unknown[] = [
      { ...body, store: true }, { ...body, background: true }, { ...body, previous_response_id: "resp_1" }, { ...body, conversation: "conv_1" }, { ...body, prompt: { id: "p" } }, { ...body, include: ["reasoning.encrypted_content"] },
      { ...body, service_tier: "priority" }, { ...body, truncation: "auto" }, { ...body, stream_options: { include_obfuscation: false } }, { ...body, metadata: { a: "b" } },
      ...["web_search", "web_search_preview", "file_search", "code_interpreter", "computer_use_preview", "image_generation", "mcp", "local_shell"].map((type) => ({ ...body, tools: [{ type }] })),
      { ...body, tools: [{ type: "function", name: "f", parameters: {}, vector_store_ids: ["v"] }] },
      { ...body, tool_choice: { type: "web_search" } }, { ...body, tool_choice: { type: "allowed_tools", tools: [] } },
      { ...body, input: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }] }] },
      { ...body, input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] },
      { ...body, input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/x.png" }] }] },
      { ...body, input: [{ role: "user", content: [{ type: "input_image", file_id: "file_1" }] }] },
      { ...body, input: [{ role: "assistant", content: [{ type: "input_image", image_url: dataUrl }] }] },
      { ...body, input: [{ type: "reasoning", id: "rs_1", summary: [] }] }, { ...body, input: [{ type: "item_reference", id: "msg_1" }] }, { ...body, input: [] }, { ...body, input: 5 },
      { ...body, max_output_tokens: 9000 }, { ...body, max_output_tokens: 0 },
    ];
    for (const each of refused) { const sink = await productCall(g.deps, OPENAI_RESPONSES, each); expect(sink.status, JSON.stringify(each).slice(0, 90)).toBe(400); }
    const hosted = await productCall(g.deps, OPENAI_RESPONSES, { ...body, tools: [{ type: "web_search" }] });
    expect(hosted.text()).toContain(PRODUCT_RESPONSES_REFUSED);
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(0);
  });
  it("refuses a model with no price row and a missing max_output_tokens is held at the row's own limit", async () => {
    const w = world(() => ({ status: 200, body: responsesAnswer() }));
    const g = await gateway({ openai: {} }, w, { modelLimits: { maxOutputTokens: (_p, model) => model === "gpt-5-mini" ? 4096 : undefined } });
    expect((await productCall(g.deps, OPENAI_RESPONSES, { model: "gpt-9", input: "hi" })).text()).toContain(PRODUCT_MODEL_UNPRICED);
    expect((await productCall(g.deps, OPENAI_RESPONSES, { model: "gpt-5-mini", input: "hi" })).status).toBe(200);
    expect(sentJson(w.calls[0]!).max_output_tokens).toBe(4096);
  });
});

describe("openrouter entry", () => {
  const ROUTER = { id: "vendor/model", prompt: "0.000001", completion: "0.000002" };
  const body = { model: "vendor/model", messages: [{ role: "user", content: "hi" }], max_tokens: 100 };
  it("sends the policy-checked request, settles at the cost OpenRouter reports (never below the token floor), and counts against the product meter only", async () => {
    const rows = await openRouterRows([ROUTER], { now });
    // The real transport's answer: the provider's bytes through the cost tap (a fake that returns bare bytes carries no reported cost).
    const w = world(() => passthroughAnswer("openrouter", { streaming: false }, 200, chatAnswer({ prompt_tokens: 20, completion_tokens: 5, cost: 0.0004 }), () => undefined));
    const g = await gateway({ openrouter: {} }, w, { openRouter: rows });
    const sink = await productCall(g.deps, OPENROUTER_CHAT, body);
    expect(sink.status, sink.text() + JSON.stringify(g.logs)).toBe(200);
    expect(w.calls[0]).toMatchObject({ key: KEY, path: "/api/v1/chat/completions" });
    const sent = sentJson(w.calls[0]!) as { provider: { max_price?: unknown } };
    expect(sent).toMatchObject({ usage: { include: true }, max_tokens: 100, provider: { allow_fallbacks: false, require_parameters: true, data_collection: "deny" } });
    expect(sent.provider.max_price).toBeDefined();
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(400);
    expect(untouched(await g.meter.read(agentScope))).toBe(true);
  });
  it("reads the cost of a streamed answer on the way, byte for byte", async () => {
    const rows = await openRouterRows([ROUTER], { now });
    const w = world(() => passthroughAnswer("openrouter", { streaming: true }, 200, chatStream({ prompt_tokens: 20, completion_tokens: 5, cost: 0.0004 }), () => undefined));
    const g = await gateway({ openrouter: {} }, w, { openRouter: rows });
    const sink = await productCall(g.deps, OPENROUTER_CHAT, { ...body, stream: true });
    expect(sink.status).toBe(200); expect(sink.text()).toContain("[DONE]");
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(400);
  });
  it("refuses a free model, a router, an unlisted model, a field the policy does not carry and an image, before any hold", async () => {
    const rows = await openRouterRows([ROUTER, { id: "vendor/model:free", prompt: "0", completion: "0" }, { id: "openrouter/auto", prompt: "-1", completion: "-1" }], { now });
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openrouter: {} }, w, { openRouter: rows });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    for (const each of [{ ...body, model: "vendor/model:free" }, { ...body, model: "openrouter/auto" }, { ...body, model: "other/unlisted" }, { ...body, response_format: { type: "json_object" } }, { ...body, seed: 1 },
      { ...body, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] }] }, { ...body, max_tokens: 100_000 }, { ...body, provider: { order: ["x"] } }, { ...body, plugins: [{ id: "web" }] }, { ...body, models: ["a/b"] }, { ...body, transforms: [] }]) {
      expect((await productCall(g.deps, OPENROUTER_CHAT, each)).status, JSON.stringify(each).slice(0, 80)).toBe(400);
    }
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(0);
  });
  it("PRODUCT-AI S3: a text-part array or an image on the OpenRouter wire is refused in ONE fixed word (not the generic refusal), before any hold; a plain string still goes", async () => {
    const rows = await openRouterRows([ROUTER], { now });
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openrouter: {} }, w, { openRouter: rows });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    for (const content of [[{ type: "text", text: "hi" }], [{ type: "image_url", image_url: { url: dataUrl } }], [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: dataUrl } }], []]) {
      const sink = await productCall(g.deps, OPENROUTER_CHAT, { ...body, messages: [{ role: "user", content }] });
      expect(sink.status, JSON.stringify(content).slice(0, 60)).toBe(400);
      expect(sink.text()).toContain(PRODUCT_OPENROUTER_TEXT_ONLY);
    }
    // The generic word stays for every other refusal on the wire (a free model, an unknown field).
    expect((await productCall(g.deps, OPENROUTER_CHAT, { ...body, seed: 1 })).text()).not.toContain(PRODUCT_OPENROUTER_TEXT_ONLY);
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(0);
    expect((await productCall(g.deps, OPENROUTER_CHAT, body)).status).toBe(200);
    // The OpenAI wire still takes text parts and images (the word is OpenRouter's alone).
    const openai = await gateway({ openai: {} }, world(() => ({ status: 200, body: chatAnswer() })));
    expect((await productCall(openai.deps, OPENAI_CHAT, { ...chat, messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: dataUrl } }] }] })).status).toBe(200);
  });
  it("is not mounted without the live list (no list, no OpenRouter calls) and answers insufficient credits as used-up quota, free", async () => {
    const w = world(() => ({ status: 402, body: (async function* () { yield Buffer.from("{}"); })() }));
    const none = await gateway({ openrouter: {} }, w);
    expect((await productCall(none.deps, OPENROUTER_CHAT, body)).status).toBe(404);
    const rows = await openRouterRows([ROUTER], { now });
    const g = await gateway({ openrouter: {} }, w, { openRouter: rows });
    const sink = await productCall(g.deps, OPENROUTER_CHAT, body);
    expect(sink.status).toBe(429); expect(sink.text()).toContain(PRODUCT_PROVIDER_QUOTA);
  });
});

describe("anthropic entry", () => {
  const body = { model: "claude-sonnet-4-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] };
  it("answers a model the TOKEN does not list (the app names its own), sends it with the project's key, and settles Anthropic usage", async () => {
    const w = world(() => ({ status: 200, body: anthropicAnswer(10, 5) }));
    const g = await gateway({ anthropic: {} }, w);
    const sink = await productCall(g.deps, ANTHROPIC, body);
    expect(sink.status, sink.text()).toBe(200);
    expect(w.calls[0]).toMatchObject({ key: KEY, headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" } });
    expect((await rowsOf(g.productMeter))[0]!.spentMicros).toBe(20);
    expect(untouched(await g.meter.read(agentScope))).toBe(true);
  });
  it("allows the SDK beta query only, refuses server tools, unknown betas and a model with no price row, before any hold", async () => {
    const w = world(() => ({ status: 200, body: anthropicAnswer() }));
    const g = await gateway({ anthropic: {} }, w, { modelLimits: { maxOutputTokens: (_p, model) => model === "claude-sonnet-4-5" ? 8192 : undefined } });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    expect((await productCall(g.deps, ANTHROPIC + "?beta=true", body)).status).toBe(200);
    reserve.mockClear();
    expect((await productCall(g.deps, ANTHROPIC + "?x=1", body)).status).toBe(404);
    for (const each of [{ ...body, tools: [{ type: "web_search_20250305", name: "web_search" }] }, { ...body, service_tier: "auto" }, { ...body, max_tokens: 9000 }]) expect((await productCall(g.deps, ANTHROPIC, each)).status).toBe(400);
    expect((await productCall(g.deps, ANTHROPIC, body, mint(), { "anthropic-beta": "files-api-2025-04-14" })).status).toBe(400);
    const unpriced = await productCall(g.deps, ANTHROPIC, { ...body, model: "claude-unknown" });
    expect(unpriced.status).toBe(400); expect(unpriced.text()).toContain(PRODUCT_MODEL_UNPRICED);
    expect(reserve).not.toHaveBeenCalled(); expect(w.calls).toHaveLength(1);
  });
  it("bounds an inline image by its header and refuses a remote one", async () => {
    const w = world(() => ({ status: 200, body: anthropicAnswer() }));
    const g = await gateway({ anthropic: {} }, w);
    const img = (source: Record<string, unknown>) => ({ ...body, messages: [{ role: "user", content: [{ type: "image", source }] }] });
    expect((await productCall(g.deps, ANTHROPIC, img({ type: "base64", media_type: "image/png", data: PNG }))).status).toBe(200);
    const remote = await productCall(g.deps, ANTHROPIC, img({ type: "url", url: "https://example.com/x.png" }));
    expect(remote.status).toBe(400);
  });
  it("answers 401 as a refused key and a 529 as overloaded (charged), in fixed words", async () => {
    let status = 401;
    const w = world(() => ({ status, body: (async function* () { yield Buffer.from("{}"); })() }));
    const g = await gateway({ anthropic: {} }, w);
    expect((await productCall(g.deps, ANTHROPIC, body)).text()).toContain(PRODUCT_KEY_REFUSED);
    status = 529; const sink = await productCall(g.deps, ANTHROPIC, body);
    expect(sink.status).toBe(503);
  });
});

describe("one source only: never a coding key, never another project's, never the install's", () => {
  it("answers not-set-up and never opens a key for a source whose owner is not the token's project (a company coding document), for every wire", async () => {
    for (const [provider, path, body] of [["openai", OPENAI_CHAT, chat], ["openai", OPENAI_RESPONSES, { model: "gpt-5-mini", input: "x" }], ["anthropic", ANTHROPIC, { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "x" }] }]] as const) {
      for (const owner of [LEARNING_OWNER, PRODUCT_COMPANY_OWNER, "other-project"]) {
        const w = world(() => ({ status: 200, body: chatAnswer() }));
        const g = await gateway({ [provider]: { owner } }, w);
        const sink = await productCall(g.deps, path, body);
        expect(sink.status, `${provider} ${owner}`).toBe(404); expect(sink.text()).toContain(PRODUCT_NOT_SET_UP);
        expect(g.keys.opened).toEqual([]); expect(w.calls).toHaveLength(0);
      }
    }
    // A resolution that names another provider's source is the same answer.
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await gateway({ openai: { provider: "anthropic" } }, w);
    expect((await productCall(g.deps, OPENAI_CHAT, chat)).status).toBe(404); expect(g.keys.opened).toEqual([]);
  });
  it("with the real store: a company OpenAI coding key and no project key is not-set-up, and the product route never reads the learning document", async () => {
    const kit = storeKit();
    await kit.store.connect({ ...change(LEARNING_OWNER, 0), sourceId: "src_openai", provider: "openai", key: KEY });
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await productGateway({ kit, connect: false, chatTransports: { openai: w.transport, anthropic: w.transport } });
    kit.table.reads.length = 0;
    const sink = await productCall(g.deps, OPENAI_CHAT, chat);
    expect(sink.status).toBe(404); expect(sink.text()).toContain(PRODUCT_NOT_SET_UP);
    expect(w.calls).toHaveLength(0);
    expect(kit.table.reads.length).toBeGreaterThan(0);
    expect(kit.table.reads.filter((r) => r.key.includes(`#${LEARNING_OWNER}`) || r.key.includes(`#key#${LEARNING_OWNER}`))).toEqual([]);
    expect((await productCall(g.deps, ANTHROPIC, { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] })).status).toBe(404);
    expect(kit.table.reads.filter((r) => r.key.includes(LEARNING_OWNER))).toEqual([]);
    void maintainer; void cid; void iss;
  });
  it("does not mount a wire whose transport is not given (no install-source fallback exists on the product route)", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const kit = storeKit();
    const g = await productGateway({ kit, keys: keySource(kit.store, { openai: {}, anthropic: {} }), connect: false });
    for (const path of [OPENAI_CHAT, OPENAI_RESPONSES, OPENROUTER_CHAT, ANTHROPIC]) expect((await productCall(g.deps, path, chat)).status).toBe(404);
    expect(w.calls).toHaveLength(0);
  });
});

describe("the product meter is its own cap", () => {
  it("counts product spend on its own company row and never reads or writes the coding company row (in memory)", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer({ prompt_tokens: 100, completion_tokens: 50 }) }));
    const g = await gateway({ openai: {} }, w);
    await productCall(g.deps, OPENAI_CHAT, chat);
    expect((await rowsOf(g.productMeter)).find((r) => r.item === "company")).toMatchObject({ spentMicros: 200, reservedMicros: 0 });
    // The agent meter has no row for this company at all, and a coding call still has its whole company month.
    expect(untouched(await g.meter.read(agentScope))).toBe(true);
    expect((await g.meter.reserve({ scope: agentScope, caps: { ...agentCaps, companyMonth: 10 }, estimateMicros: 10 })).ok).toBe(true);
  });
  it("is stopped by its own company row (the smaller of the company month and the product ceiling), not by the coding row", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer({ prompt_tokens: 100, completion_tokens: 50 }) }));
    const g = await gateway({ openai: {} }, w, { ceilingMicros: 150, companyCaps: { capsFor: async () => ({ task: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 150 }) } });
    // Checked after it runs (the project's own key): the first call is admitted, spends 200, and passes the 150 by one call; the next is refused.
    expect((await productCall(g.deps, OPENAI_CHAT, chat)).status).toBe(200);
    const stopped = await productCall(g.deps, OPENAI_CHAT, chat);
    expect(stopped.status).toBe(422);
    expect(w.calls).toHaveLength(1);
    expect(untouched(await g.meter.read(agentScope))).toBe(true);
  });
  it("refuses to run on a meter that takes the coding company row, or on one that shares nothing: 503, nothing held, nothing sent", async () => {
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const agent = new InMemoryMeter(() => now);
    for (const meter of [new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agent }), new InMemoryMeter(() => now)]) {
      const g = await gateway({ openai: {} }, w);
      const wrong = await productGateway({ kit: storeKit(), connect: false, keys: g.keys, productMeter: meter, overrides: { meter: agent }, chatTransports: { openai: w.transport } });
      const sink = await productCall(wrong.deps, OPENAI_CHAT, chat);
      expect(sink.status).toBe(503);
      expect(w.calls).toHaveLength(0);
      expect(untouched(await agent.read(agentScope))).toBe(true);
    }
  });
});

describe("the product company month has no default (AI-STORES V3-2, owner 2026-11-30)", () => {
  const keysOf = (companyMonthMicros?: number) => ({ capsFor: async () => ({ caps: { taskMicros: 2_000_000, projectMonthMicros: 50_000_000 }, ...(companyMonthMicros === undefined ? {} : { companyMonthMicros }) }) }) as unknown as Parameters<typeof createProductCaps>[0];
  const companyOf = (companyMonth: number) => ({ capsFor: async () => ({ task: 1, projectMonth: 1, companyMonth }) });
  const companyMonthOf = async (keys: ReturnType<typeof keysOf>, month: number) => (await createProductCaps(keys, companyOf(month)).capsFor(productScope)).companyMonth;
  it("an unset ceiling leaves the company row without a cap, whatever the coding month; a set ceiling wins; a smaller coding month still bounds a set ceiling", async () => {
    expect(await companyMonthOf(keysOf(), 1_000_000_000)).toBeUndefined();
    expect(await companyMonthOf(keysOf(), 30_000_000)).toBeUndefined();
    expect(await companyMonthOf(keysOf(200_000_000), 1_000_000_000)).toBe(200_000_000);
    expect(await companyMonthOf(keysOf(200_000_000), 80_000_000)).toBe(80_000_000);
    // A company with no monthly cap at all is still no product call.
    expect(await createProductCaps(keysOf(), { capsFor: async () => ({ task: 1, projectMonth: 1 }) }).capsFor(productScope)).toEqual({});
  });
});

describe("as deployed (the install's charge receipts on)", () => {
  const receipts = { chargeReceipts: { source: (_c: unknown, _m: unknown, resolved: unknown) => resolved as never } };
  it("settles each plain-token wire exactly, and the receipt names the project's own source and the provider, never a company coding source", async () => {
    for (const [provider, path, body, answer, provided] of [
      ["openai", OPENAI_CHAT, chat, () => chatAnswer(), "openai"], ["openai", OPENAI_RESPONSES, { model: "gpt-5-mini", input: "hi", max_output_tokens: 100 }, () => responsesAnswer(), "openai"],
      ["anthropic", ANTHROPIC, { model: "claude-sonnet-4-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }, () => anthropicAnswer(), "anthropic"],
    ] as const) {
      const w = world(() => ({ status: 200, body: answer() }));
      const kit = storeKit();
      const g = await productGateway({ kit, keys: keySource(kit.store, { [provider]: {} }), connect: false, chatTransports: { openai: w.transport, anthropic: w.transport }, overrides: receipts });
      const settle = vi.spyOn(g.productMeter, "settleV2");
      const sink = await productCall(g.deps, path, body);
      expect(sink.status, sink.text()).toBe(200);
      expect((await rowsOf(g.productMeter)).map((r) => r.spentMicros)).toEqual([20, 20, 20]);
      expect(untouched(await g.meter.read(agentScope))).toBe(true);
      const receipt = settle.mock.calls.at(-1)![0].receipt;
      expect(receipt).toMatchObject({ billing: "external_provider", source: { kind: "company_key", id: `src_${provided}`, provider: provided }, model: { provider: provided }, status: "final" });
    }
  });
});

describe("PRODUCT-AI S3: the eval stage's connected test counts a mounted plain-token wire (their eval rows exist now)", () => {
  async function stagesWith(wired: Wired, transports: { openai?: ProviderTransport; openrouter?: ProviderTransport; anthropic?: ProviderTransport }) {
    const kit = storeKit();
    const stages = new ProductEvalStages({ approvals: storedEvalApprovals(kit.store, () => now), budget: storedEvalBudget(kit.store), now: () => now });
    await productGateway({ kit, keys: keySource(kit.store, wired), connect: false, evalStages: stages, chatTransports: transports });
    return stages;
  }
  const live = () => new AbortController().signal;
  const t = world(() => ({ status: 200, body: chatAnswer() })).transport;
  it("a project with only its own OpenAI, OpenRouter or Anthropic source is connected when that wire is mounted, and not when it is not", async () => {
    // OpenRouter is mounted only with its live list; the stage test covers the two wires that need no list.
    for (const provider of ["openai", "anthropic"] as const) {
      expect(await (await stagesWith({ [provider]: {} }, { [provider]: t })).connected({ iss, cid, pid }, live()), provider).toBe(true);
      expect(await (await stagesWith({ [provider]: {} }, {})).connected({ iss, cid, pid }, live()), `${provider} not mounted`).toBe(false);
    }
    // A source of another provider than the mounted wire does not count.
    expect(await (await stagesWith({ anthropic: {} }, { openai: t })).connected({ iss, cid, pid }, live())).toBe(false);
  });
  it("a project with no source at all is not connected, and an aborted read throws", async () => {
    const stages = await stagesWith({}, { openai: t, anthropic: t });
    expect(await stages.connected({ iss, cid, pid }, live())).toBe(false);
    const stop = new AbortController(); stop.abort();
    await expect(stages.connected({ iss, cid, pid }, stop.signal)).rejects.toThrow();
  });
});

describe("PRODUCT-AI S3 round 2: /v1/product/eval/spent tells the worker what this task has settled on the product meter", () => {
  async function spentOf(deps: GatewayDependencies, token = mint(), path = EVAL_SPENT_PATH, method = "POST") {
    const sink = new MemorySink();
    await handleGateway(deps, { method, url: path, headers: { "content-type": "application/json", "x-api-key": token }, body: (async function* () { yield Buffer.from("{}"); })() }, sink);
    return { status: sink.status, json: (() => { try { return JSON.parse(sink.text()) as Record<string, unknown>; } catch { return {}; } })() };
  }
  async function bound() {
    const kit = storeKit();
    const stages = new ProductEvalStages({ approvals: storedEvalApprovals(kit.store, () => now), budget: storedEvalBudget(kit.store), now: () => now });
    const w = world(() => ({ status: 200, body: chatAnswer() }));
    const g = await productGateway({ kit, keys: keySource(kit.store, { openai: {} }), connect: false, evalStages: stages, chatTransports: { openai: w.transport } });
    return g;
  }
  it("reads zero before any call, then the task's settled product spend (the same figure the meter holds), for this task only", async () => {
    const g = await bound();
    expect(await spentOf(g.deps)).toEqual({ status: 200, json: { costMicros: 0 } });
    expect((await productCall(g.deps, OPENAI_CHAT, chat)).status).toBe(200);
    expect(await spentOf(g.deps)).toEqual({ status: 200, json: { costMicros: 20 } });
    expect((await rowsOf(g.productMeter)).find((r) => r.item === "task")!.spentMicros).toBe(20);
    // another task of the same project sees none of it
    expect((await spentOf(g.deps, mint({ tid: "another-task" }))).json).toEqual({ costMicros: 0 });
  });
  it("needs a task token, is a POST control only, and does not exist without eval stages", async () => {
    const g = await bound();
    expect((await spentOf(g.deps, "not-a-token")).status).toBe(401);
    expect((await spentOf(g.deps, mint(), `${EVAL_SPENT_PATH}?x=1`)).status).toBe(404);
    const plain = await productGateway({});
    expect((await spentOf(plain.deps)).status).toBe(404);
  });
  it("round 3 (M2): the call's meter write lands BEFORE its answer ends (a reader of /spent the moment the answer ends sees it), and open holds count as spent", async () => {
    const g = await bound();
    const order: string[] = [];
    const settle = g.productMeter.settle.bind(g.productMeter);
    g.productMeter.settle = (async (...args: Parameters<typeof settle>) => { order.push("settle"); return settle(...args); });
    const sink = new MemorySink();
    const end = sink.end.bind(sink);
    sink.end = () => { order.push("end"); end(); };
    await handleGateway(g.deps, { method: "POST", url: OPENAI_CHAT, headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield Buffer.from(JSON.stringify(chat)); })() }, sink);
    expect(sink.status).toBe(200);
    expect(order.indexOf("settle")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("settle")).toBeLessThan(order.indexOf("end"));
    expect((await spentOf(g.deps)).json).toEqual({ costMicros: 20 });
    // a call still in flight (its hold open) counts: the figure never drops below what could be spent
    const held = await g.productMeter.reserve({ scope: productScope, caps: { task: 1e9, projectMonth: 1e9, companyMonth: 1e9 }, estimateMicros: 300 });
    expect(held.ok).toBe(true);
    expect((await spentOf(g.deps)).json).toEqual({ costMicros: 320 });
  });
});
