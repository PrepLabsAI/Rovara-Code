// OpenAI's Responses API as a dialect of the agent route's own-key `openai` source (agent-openai-responses.ts). gpt-5-codex is served on
// /v1/responses only (404 on Chat Completions). Fixtures below have the shape of OpenAI's documented streaming events; none is a recording
// of a real call, and no key here is real.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type https from "node:https";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentUpstreamRequest, createChatTransport, OPENAI_AGENT_UPSTREAM, OPENAI_RESPONSES_PATH, toChatCompletions,
} from "../../packages/model-gateway/src/agent-openai.js";
import {
  carriedReasoningBlock, fromResponse, MAX_UPSTREAM_STREAM_BYTES, OPENAI_RESPONSES_ONLY_MODELS, responsesUsageOf, ResponsesStreamToSse, toResponses, usesResponsesApi,
} from "../../packages/model-gateway/src/agent-openai-responses.js";
import type { AgentAiSource } from "../../packages/model-gateway/src/agent-ai.js";
import type { CompanyKeyProvider, LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { answerOfferedModels, OPENAI_KEY_AGENT_MODELS, openAiKeySeeds } from "../../packages/model-gateway/src/offered-models.js";
import { NotSentError, type ProviderResponse } from "../../packages/model-gateway/src/provider.js";
import { AGENT_CHAT_FEATURE, AGENT_KEY_REFUSED, AGENT_MODEL_NOT_ON_KEY, retiredModelRefusal } from "../../packages/model-gateway/src/server.js";
import { UsageCollector } from "../../packages/model-gateway/src/usage.js";
import { call, claims, mint, scope, setup } from "./model-gateway-fixture.js";

type Json = Record<string, unknown>;
const cidA = claims.cid;
const CODEX = "gpt-5-codex";
const keyOf = (cid: string) => ["sk", "openai", "company", cid, "z".repeat(16)].join("-");

// ---- fixtures: the documented shape of the streamed Responses events
const sse = (type: string, data: Json = {}) => Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const usageOf = (extra: Json = {}) => ({ input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 150, ...extra });
const completed = (output: Json[] = [], usage: unknown = usageOf()) => sse("response.completed", { response: { id: "resp_1", status: "completed", output, usage } });
function* textStream(): Generator<Buffer> {
  yield sse("response.created", { response: { id: "resp_1", status: "in_progress" } });
  yield sse("response.in_progress", { response: { id: "resp_1", status: "in_progress" } });
  yield sse("response.output_item.added", { output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } });
  yield sse("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "thinking" });
  yield sse("response.output_item.done", { output_index: 0, item: { id: "rs_1", type: "reasoning" } });
  yield sse("response.output_item.added", { output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", content: [] } });
  yield sse("response.content_part.added", { item_id: "msg_1", output_index: 1, content_index: 0, part: { type: "output_text", text: "" } });
  yield sse("response.output_text.delta", { item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hel" });
  yield sse("response.output_text.delta", { item_id: "msg_1", output_index: 1, content_index: 0, delta: "lo." });
  yield sse("response.output_text.done", { item_id: "msg_1", output_index: 1, content_index: 0, text: "Hello." });
  yield sse("response.content_part.done", { item_id: "msg_1", output_index: 1, content_index: 0 });
  yield sse("response.output_item.done", { output_index: 1, item: { id: "msg_1", type: "message" } });
  yield completed();
}
/** Text, then one function call split across argument deltas, then a second whole call. */
function* toolStream(): Generator<Buffer> {
  yield sse("response.created", { response: { id: "resp_1", status: "in_progress" } });
  yield sse("response.output_item.added", { output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } });
  yield sse("response.output_text.delta", { item_id: "msg_1", output_index: 0, content_index: 0, delta: "Calling." });
  yield sse("response.output_item.added", { output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping", arguments: "" } });
  yield sse("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 1, delta: "{\"a\":" });
  yield sse("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 1, delta: "1}" });
  yield sse("response.function_call_arguments.done", { item_id: "fc_1", output_index: 1, arguments: "{\"a\":1}" });
  yield sse("response.output_item.done", { output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping", arguments: "{\"a\":1}" } });
  yield sse("response.output_item.added", { output_index: 2, item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "pong", arguments: "" } });
  yield sse("response.function_call_arguments.delta", { item_id: "fc_2", output_index: 2, delta: "{}" });
  yield sse("response.function_call_arguments.done", { item_id: "fc_2", output_index: 2, arguments: "{}" });
  yield completed();
}
interface Event { type: string; index?: number; content_block?: Json; delta?: Json; usage?: Json }
const events = (out: Buffer): Event[] => out.toString("utf8").split("\n\n").filter(Boolean).map((block) => JSON.parse(block.split("\n").find((l) => l.startsWith("data: "))!.slice(6)) as Event);
function convert(parts: Iterable<Buffer>) {
  const c = new ResponsesStreamToSse(CODEX, "msg_test");
  const out: Buffer[] = [];
  for (const part of parts) out.push(c.push(part));
  out.push(c.finish());
  return Buffer.concat(out);
}

describe("Anthropic Messages to a Responses request", () => {
  const body: Json = {
    model: CODEX, max_tokens: 500, stream: true, temperature: 0.2, stop_sequences: [],
    system: [{ type: "text", text: "You are a coder.", cache_control: { type: "ephemeral" } }],
    metadata: { user_id: "u1" },
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
    messages: [
      { role: "user", content: "Read a.ts" },
      { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "export {}" }] }, { type: "text", text: "Now explain." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "no such file", is_error: true }] },
    ],
  };

  it("system, messages, tools, tool results and max tokens become instructions, input items, tools and max_output_tokens (store off, tools not strict)", () => {
    expect(toResponses(body, CODEX, 400)).toEqual({
      model: CODEX, stream: true, store: false, include: ["reasoning.encrypted_content"], max_output_tokens: 400, temperature: 0.2, instructions: "You are a coder.",
      input: [
        { role: "user", content: "Read a.ts" },
        { role: "assistant", content: "Reading." },
        { type: "function_call", call_id: "toolu_1", name: "read", arguments: "{\"path\":\"a.ts\"}" },
        { type: "function_call_output", call_id: "toolu_1", output: "export {}" },
        { role: "user", content: "Now explain." },
        { type: "function_call", call_id: "toolu_2", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "toolu_2", output: "Error: no such file" },
      ],
      tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, strict: false }],
      tool_choice: "auto", parallel_tool_calls: false,
    });
  });

  it("a plain text request: no instructions, tools or choice, and not streaming unless asked", () => {
    expect(toResponses({ model: CODEX, messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "text", text: "there" }] }] }, CODEX, 64))
      .toEqual({ model: CODEX, stream: false, store: false, include: ["reasoning.encrypted_content"], max_output_tokens: 64, input: [{ role: "user", content: "hi\n\nthere" }] });
  });

  it.each([
    ["any", { type: "any" }, "required"], ["tool", { type: "tool", name: "read" }, { type: "function", name: "read" }], ["none", { type: "none" }, "none"], ["a string", "auto", "auto"],
  ])("tool_choice %s", (_name, choice, expected) => {
    expect(toResponses({ ...body, tool_choice: choice }, CODEX, 64)!.tool_choice).toEqual(expected);
  });

  const refused: Array<[string, Json]> = [
    ["an image", { ...body, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }] }],
    ["a document", { ...body, messages: [{ role: "user", content: [{ type: "document", source: { type: "text", data: "x" } }] }] }],
    ["a thinking block", { ...body, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "thinking", thinking: "hm", signature: "s" }] }] }],
    ["thinking switched on", { ...body, thinking: { type: "enabled", budget_tokens: 1024 } }],
    ["a server tool", { ...body, tools: [{ type: "web_search_20250305", name: "web_search" }] }],
    ["a strict tool", { ...body, tools: [{ name: "read", input_schema: { type: "object" }, strict: true }] }],
    ["an unknown tool key", { ...body, tools: [{ name: "read", input_schema: { type: "object" }, defer_loading: true }] }],
    ["structured output", { ...body, output_config: { format: { type: "json_schema" } } }],
    ["top_k", { ...body, top_k: 5 }],
    ["a stop sequence", { ...body, stop_sequences: ["END"] }],
    ["tool history without tools", { ...body, tools: undefined, tool_choice: undefined }],
    ["a forced tool without tools", { model: CODEX, messages: [{ role: "user", content: "x" }], tool_choice: { type: "any" } }],
    ["an unknown tool choice", { ...body, tool_choice: { type: "auto_but_different" } }],
    ["a tool result with an image", { ...body, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: {} }] }] }] }],
    ["a tool_use in a user turn", { ...body, messages: [{ role: "user", content: [{ type: "tool_use", id: "t", name: "read", input: {} }] }] }],
    ["an empty user turn", { ...body, messages: [{ role: "user", content: [] }] }],
    ["an extra message field", { ...body, messages: [{ role: "user", content: "x", name: "eve" }] }],
    ["a non-numeric temperature", { ...body, temperature: "hot" }],
  ];
  it.each(refused)("refuses %s as a whole", (_name, input) => {
    expect(toResponses(JSON.parse(JSON.stringify(input)) as Json, CODEX, 64)).toBeUndefined();
  });
  it("refuses a model name the source does not accept and a limit OpenAI would refuse (under 16 output tokens)", () => {
    expect(toResponses(body, "../evil", 64)).toBeUndefined();
    expect(toResponses(body, CODEX, 15)).toBeUndefined();
    expect(toResponses(body, CODEX, 0)).toBeUndefined();
    expect(toResponses(body, CODEX, 16)).toBeDefined();
  });
  it("forwards nothing the translated body is not built from (no client field rides along)", () => {
    const out = toResponses({ ...body, metadata: { user_id: "u1" }, tools: [{ name: "read", input_schema: { type: "object" }, eager_input_streaming: true, cache_control: { type: "ephemeral" } }] }, CODEX, 64)!;
    expect(Object.keys(out).sort()).toEqual(["include", "input", "instructions", "max_output_tokens", "model", "parallel_tool_calls", "store", "stream", "temperature", "tool_choice", "tools"]);
    expect(out.tools).toEqual([{ type: "function", name: "read", parameters: { type: "object" }, strict: false }]);
  });
});

describe("Responses stream to Anthropic SSE", () => {
  it("text deltas become one text block; reasoning and bookkeeping events are dropped; usage with cached tokens, read by the meter's reader", () => {
    const out = convert(textStream());
    const list = events(out);
    expect(list.map((e) => e.type)).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    expect(list.filter((e) => e.type === "content_block_delta").map((e) => e.delta)).toEqual([{ type: "text_delta", text: "Hel" }, { type: "text_delta", text: "lo." }]);
    expect(list[5]).toMatchObject({ delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 } });
    const reader = new UsageCollector(); reader.push(out);
    expect(reader.finish()).toEqual({ input: 100, output: 30, cacheRead: 20, cacheWrite: 0 });
  });

  it("a function call split across argument deltas is one tool_use block; a second call is its own; the stop reason is tool_use", () => {
    const list = events(convert(toolStream()));
    expect(list.map((e) => e.type)).toEqual([
      "message_start", "content_block_start", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
    ]);
    expect(list[4]!.content_block).toEqual({ type: "tool_use", id: "call_1", name: "ping", input: {} });
    expect([list[5]!.delta, list[6]!.delta]).toEqual([{ type: "input_json_delta", partial_json: "{\"a\":" }, { type: "input_json_delta", partial_json: "1}" }]);
    expect(list[8]!.content_block).toMatchObject({ type: "tool_use", id: "call_2", name: "pong" });
    expect(list[11]).toMatchObject({ delta: { stop_reason: "tool_use" }, usage: { input_tokens: 100, output_tokens: 30 } });
  });

  it("arguments that arrive only on the done event are sent once; never twice", () => {
    const parts = [
      sse("response.output_item.added", { output_index: 0, item: { type: "function_call", call_id: "c", name: "n", arguments: "" } }),
      sse("response.function_call_arguments.done", { output_index: 0, arguments: "{\"x\":1}" }),
      completed(),
    ];
    const deltas = events(convert(parts)).filter((e) => e.type === "content_block_delta");
    expect(deltas.map((e) => e.delta)).toEqual([{ type: "input_json_delta", partial_json: "{\"x\":1}" }]);
  });

  it("is the same when the bytes arrive in arbitrary pieces (a split inside a line, CRLF line ends)", () => {
    const whole = Buffer.concat([...toolStream()]).toString("utf8").replaceAll("\n", "\r\n");
    const bytes = Buffer.from(whole);
    const pieces: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.subarray(i, i + 7));
    expect(events(convert(pieces))).toEqual(events(convert(toolStream())));
  });

  it("stop reasons: incomplete for max_output_tokens and content_filter, in Anthropic's words", () => {
    for (const [reason, stop] of [["max_output_tokens", "max_tokens"], ["content_filter", "refusal"]] as const) {
      const out = events(convert([sse("response.output_text.delta", { delta: "x" }), sse("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason }, usage: usageOf() } })]));
      expect(out.at(-2)).toMatchObject({ type: "message_delta", delta: { stop_reason: stop } });
    }
  });
  it("a refusal is the model's text and is passed on, not dropped", () => {
    const out = events(convert([sse("response.refusal.delta", { delta: "I can't." }), completed()]));
    expect(out[2]).toMatchObject({ type: "content_block_delta", delta: { type: "text_delta", text: "I can't." } });
  });
  it("an unknown event that carries no content is skipped, a keepalive too", () => {
    const out = events(convert([sse("keepalive"), sse("response.some_future_progress", { n: 1 }), sse("response.output_text.delta", { delta: "ok" }), completed()]));
    expect(out.map((e) => e.type)).toContain("message_stop");
  });

  const broken: Array<[string, Buffer[]]> = [
    ["a failed response", [sse("response.created", {}), sse("response.failed", { response: { status: "failed", error: { code: "server_error", message: "x" } } })]],
    ["an error event", [sse("error", { code: "x", message: "y" })]],
    ["a cancelled response", [sse("response.cancelled", { response: { status: "cancelled" } })]],
    ["a completed response that carries an error", [sse("response.completed", { response: { status: "completed", error: { message: "x" }, usage: usageOf() } })]],
    ["an incomplete response for an unknown reason", [sse("response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "mystery" }, usage: usageOf() } })]],
    ["a completed response with no usage", [sse("response.output_text.delta", { delta: "x" }), sse("response.completed", { response: { status: "completed" } })]],
    ["a stream that ends with no terminal event", [sse("response.output_text.delta", { delta: "x" })]],
    ["an unknown content delta", [sse("response.mystery_text.delta", { delta: "x" }), completed()]],
    ["an event that is not JSON", [Buffer.from("data: {nope\n\n")]],
    ["data that is not an object", [Buffer.from("data: [1]\n\n")]],
    ["a non-text delta", [sse("response.output_text.delta", { delta: 5 }), completed()]],
    ["arguments for a call that was never added", [sse("response.function_call_arguments.delta", { output_index: 3, delta: "{}" }), completed()]],
    ["a call with no name", [sse("response.output_item.added", { output_index: 0, item: { type: "function_call", call_id: "c", name: "", arguments: "" } }), completed()]],
    ["a call with no call id", [sse("response.output_item.added", { output_index: 0, item: { type: "function_call", name: "n", arguments: "" } }), completed()]],
    ["the same call added twice", [0, 0].map(() => sse("response.output_item.added", { output_index: 0, item: { type: "function_call", call_id: "c", name: "n", arguments: "" } }))],
    ["an item kind that was not asked for", [sse("response.output_item.added", { output_index: 0, item: { type: "web_search_call" } }), completed()]],
    ["arguments for a call that is no longer the open block", [
      sse("response.output_item.added", { output_index: 0, item: { type: "function_call", call_id: "a", name: "n", arguments: "" } }),
      sse("response.output_item.added", { output_index: 1, item: { type: "function_call", call_id: "b", name: "n", arguments: "" } }),
      sse("response.function_call_arguments.delta", { output_index: 0, delta: "{}" }),
    ]],
    ["usage with more cached than input tokens", [completed([], usageOf({ input_tokens_details: { cached_tokens: 121 } }))]],
    ["usage with a negative count", [completed([], usageOf({ output_tokens: -1 }))]],
    ["usage with a fractional count", [completed([], usageOf({ input_tokens: 1.5 }))]],
    ["usage with a huge count", [completed([], usageOf({ output_tokens: 2_000_000_000 }))]],
    ["an event after the end", [completed(), sse("response.output_text.delta", { delta: "late" })]],
    ["stray text", [Buffer.from("garbage\n\n")]],
  ];
  it.each(broken)("throws on %s (a broken stream, never a partial success)", (_name, parts) => {
    expect(() => convert(parts)).toThrow("unreadable answer");
  });
  it("bad UTF-8 throws (as on the chat path)", () => {
    expect(() => convert([Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0xff, 0x0a, 0x0a])])).toThrow();
  });
  it("upstream bytes that make no output are bounded too (comments past the cap break the stream)", () => {
    const c = new ResponsesStreamToSse(CODEX, "m");
    const line = Buffer.from(`: ${"x".repeat(1_000_000)}\n`);
    expect(() => { for (let i = 0; i <= MAX_UPSTREAM_STREAM_BYTES / line.length + 1; i++) c.push(line); }).toThrow("unreadable answer");
  });

  it("a whole answer becomes an Anthropic message", () => {
    const answer = { id: "resp_1", status: "completed", output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Sure." }] },
      { type: "function_call", id: "fc_1", call_id: "call_9", name: "read", arguments: "{\"path\":\"b\"}" },
    ], usage: usageOf({ input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5 }) };
    expect(fromResponse(answer, CODEX, "msg_1")).toEqual({
      id: "msg_1", type: "message", role: "assistant", model: CODEX, content: [{ type: "text", text: "Sure." }, { type: "tool_use", id: "call_9", name: "read", input: { path: "b" } }],
      stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    expect(fromResponse({ ...answer, output: [], status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, CODEX, "m")).toMatchObject({ stop_reason: "max_tokens", content: [] });
    for (const bad of [null, { ...answer, error: { message: "x" } }, { ...answer, output: "x" }, { ...answer, usage: undefined }, { ...answer, status: "failed" }, { ...answer, output: [{ type: "web_search_call" }] },
      { ...answer, output: [{ type: "function_call", call_id: "c", name: "n", arguments: "[1]" }] }, { ...answer, output: [{ type: "function_call", call_id: "c", name: "n", arguments: "{nope" }] }]) {
      expect(() => fromResponse(bad, CODEX, "m")).toThrow("unreadable answer");
    }
  });
});

describe("usage, as the chat path reads it", () => {
  it("input minus cached, output (reasoning inside it), cached as cache reads, nothing written", () => {
    expect(responsesUsageOf(usageOf())).toEqual({ input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 });
    expect(responsesUsageOf({ input_tokens: 7, output_tokens: 3 })).toEqual({ input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect(responsesUsageOf({ input_tokens: 7, output_tokens: 3, input_tokens_details: null })).toMatchObject({ input_tokens: 7 });
  });
  it("matches what the chat path reads from the same counts", async () => {
    const { anthropicUsageOf } = await import("../../packages/model-gateway/src/agent-openai.js");
    expect(responsesUsageOf(usageOf())).toEqual(anthropicUsageOf({ prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } }, "openai"));
  });
  it("unreadable usage throws", () => {
    for (const bad of [undefined, null, "x", {}, { input_tokens: 1 }, { input_tokens: "1", output_tokens: 1 }, { input_tokens: 1, output_tokens: 1, input_tokens_details: "x" }]) {
      expect(() => responsesUsageOf(bad)).toThrow("unreadable answer");
    }
  });
});

describe("which models use which API", () => {
  it("an explicit set of Responses-only models, and nothing else", () => {
    expect([...OPENAI_RESPONSES_ONLY_MODELS].sort()).toEqual(["gpt-5-codex", "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "o3-pro"]);
    for (const model of OPENAI_RESPONSES_ONLY_MODELS) expect(usesResponsesApi(model), model).toBe(true);
    for (const model of ["gpt-5", "gpt-5-mini", "gpt-5.4-mini", "gpt-4.1", "o3", "o4-mini", "gpt-5-codex-x", "GPT-5-CODEX", "GPT-6.1-TERRA", "gpt-60", "gpt-6x", "gpt-6.2-sol-x y"]) expect(usesResponsesApi(model), model).toBe(false);
  });
  const anthropic: Json = { model: CODEX, max_tokens: 100, messages: [{ role: "user", content: "x" }] };
  it("a Responses-only model on the openai provider goes to /v1/responses; every other model stays on Chat Completions", () => {
    const codex = agentUpstreamRequest(anthropic, CODEX, 100, "openai")!;
    expect(codex.path).toBe("/v1/responses");
    expect(codex.body).toMatchObject({ model: CODEX, input: [{ role: "user", content: "x" }], store: false });
    expect(codex.body.messages).toBeUndefined();
    const chat = agentUpstreamRequest(anthropic, "gpt-5", 100, "openai")!;
    expect(chat.path).toBe("/v1/chat/completions");
    expect(chat.body).toEqual(toChatCompletions(anthropic, "gpt-5", 100, "openai"));
  });
  it("OpenRouter stays on chat, even for a Responses-only model name", () => {
    const routed = agentUpstreamRequest(anthropic, "openai/gpt-5-codex", 100, "openrouter")!;
    expect(routed.path).toBe("/api/v1/chat/completions");
    expect(routed.body.messages).toBeDefined();
    const same = agentUpstreamRequest(anthropic, CODEX, 100, "openrouter")!;
    expect(same.path).toBe("/api/v1/chat/completions");
  });
  it("a request with no faithful Responses form is refused, not sent on chat instead", () => {
    expect(agentUpstreamRequest({ ...anthropic, top_k: 3 }, CODEX, 100, "openai")).toBeUndefined();
    expect(agentUpstreamRequest(anthropic, CODEX, 8, "openai")).toBeUndefined();
  });
  it("an own OpenAI key is offered the two GPT-6 models first (gpt-6.2-sol the default), every one reachable on the Chat or the Responses path; gpt-5-codex is not offered", async () => {
    expect(OPENAI_KEY_AGENT_MODELS).not.toContain(CODEX);
    const out = await answerOfferedModels({
      verify: async () => ({ iss: claims.iss, aud: "rovara-model-gateway-offered-models", jti: "00000000-0000-4000-8000-000000000000", iat: 0, nbf: 0, exp: 60, cid: cidA }),
      sources: { sourceFor: async (): Promise<AgentAiSource> => "openai_key" }, disabled: new Set(), switchedOn: new Set(["openai"]), chat: { openai: true },
    }, { method: "GET", url: `/v1/service/companies/${cidA}/offered-models`, headers: { authorization: "Bearer t" } });
    expect(out).toMatchObject({ status: 200, body: { models: openAiKeySeeds().map((model) => ({ model })) } });
    expect(OPENAI_KEY_AGENT_MODELS.map((model) => usesResponsesApi(model))).toEqual([true, true, true, true]);
  });
});

// ---- the transport

function fakeHttps(status: number, parts: Buffer[]) {
  const seen: Array<{ options: Json; body: Buffer }> = [];
  const request = ((options: Json, onResponse: (response: PassThrough & { statusCode: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body: Buffer): void; destroy(): void };
    req.destroy = () => { req.emit("close"); };
    req.end = (body: Buffer) => {
      seen.push({ options, body: Buffer.from(body) });
      const socket = new EventEmitter(); req.emit("socket", socket); socket.emit("secureConnect");
      const response = Object.assign(new PassThrough(), { statusCode: status });
      onResponse(response);
      for (const part of parts) response.write(part);
      response.end();
    };
    return req;
  }) as unknown as typeof https.request;
  return { request, seen };
}
const drain = async (response: ProviderResponse) => { const out: Buffer[] = []; for await (const part of response.body) out.push(Buffer.from(part)); return Buffer.concat(out); };
const signal = () => new AbortController().signal;
const responsesBody = (extra: Json = {}) => Buffer.from(JSON.stringify({ model: CODEX, stream: true, store: false, input: [{ role: "user", content: "x" }], ...extra }));

describe("the transport: a fixed host and path", () => {
  it("OpenAI Responses: api.openai.com, port 443, /v1/responses, TLS, no agent, the key only as a bearer token; the answer translated, no reported cost", async () => {
    expect(OPENAI_RESPONSES_PATH).toBe("/v1/responses");
    const https = fakeHttps(200, [...toolStream()]);
    const key = keyOf(cidA);
    const body = responsesBody();
    const response = await createChatTransport("openai", { translate: true }, https.request)({ body, headers: { "content-type": "application/json", "x-extra": "dropped" }, key, signal: signal(), path: OPENAI_RESPONSES_PATH });
    expect(https.seen).toHaveLength(1);
    expect(https.seen[0]!.options).toMatchObject({ hostname: "api.openai.com", port: 443, path: "/v1/responses", method: "POST", agent: false, rejectUnauthorized: true });
    expect(https.seen[0]!.options.headers).toEqual({ "content-type": "application/json", authorization: `Bearer ${key}`, "content-length": String(body.byteLength) });
    expect(https.seen[0]!.body).toEqual(body);
    const out = await drain(response);
    expect(events(out).at(-1)!.type).toBe("message_stop");
    expect(response.reportedCostMicros?.()).toBeUndefined();
    expect(response.reportedCostComplete?.()).toBe(false);
  });
  it("a whole (not streamed) Responses answer is translated to an Anthropic message", async () => {
    const answer = { id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Hi." }] }], usage: usageOf() };
    const https = fakeHttps(200, [Buffer.from(JSON.stringify(answer))]);
    const response = await createChatTransport("openai", { translate: true }, https.request)({ body: responsesBody({ stream: false }), headers: {}, key: "x".repeat(20), signal: signal(), path: OPENAI_RESPONSES_PATH });
    expect(JSON.parse((await drain(response)).toString("utf8"))).toMatchObject({ type: "message", content: [{ type: "text", text: "Hi." }], stop_reason: "end_turn" });
  });
  it("nothing in a request changes the host or path: another path, no path, a chat body on the Responses path, a Responses body on chat, a body that stores, OpenRouter's Responses path, and the pass-through modes without `responses`", async () => {
    const https = fakeHttps(200, []);
    const input = { headers: {}, key: "x".repeat(20), signal: signal() };
    const t = createChatTransport("openai", { translate: true }, https.request);
    const chatBody = Buffer.from(JSON.stringify({ model: CODEX, messages: [] }));
    for (const rejected of [
      { body: responsesBody(), path: "/v1/responses/../chat" }, { body: responsesBody(), path: "/v1/other" }, { body: responsesBody(), path: "https://evil.example/v1/responses" },
      { body: responsesBody() }, { body: chatBody, path: OPENAI_RESPONSES_PATH }, { body: responsesBody({ store: true }), path: OPENAI_RESPONSES_PATH },
      { body: responsesBody({ messages: [] }), path: OPENAI_RESPONSES_PATH }, { body: Buffer.from("not json"), path: OPENAI_RESPONSES_PATH },
    ]) await expect(t({ ...input, ...rejected })).rejects.toBeInstanceOf(NotSentError);
    await expect(createChatTransport("openrouter", { translate: true }, https.request)({ ...input, body: responsesBody(), path: OPENAI_RESPONSES_PATH })).rejects.toBeInstanceOf(NotSentError);
    await expect(createChatTransport("openai", { translate: false }, https.request)({ ...input, body: responsesBody(), path: OPENAI_RESPONSES_PATH })).rejects.toBeInstanceOf(NotSentError);
    expect(https.seen).toEqual([]);
    // Chat is still sent to its own fixed path, with its own host.
    await t({ ...input, body: chatBody, path: OPENAI_AGENT_UPSTREAM.openai.path });
    expect(https.seen[0]!.options).toMatchObject({ hostname: "api.openai.com", path: "/v1/chat/completions" });
  });
  it("an error answer passes through untranslated for the route to classify; after the handshake an error is a sent call", async () => {
    const response = await createChatTransport("openai", { translate: true }, fakeHttps(404, [Buffer.from("{\"error\":{\"message\":\"gone\"}}")]).request)({ body: responsesBody(), headers: {}, key: "x".repeat(20), signal: signal(), path: OPENAI_RESPONSES_PATH });
    expect(response.status).toBe(404);
    expect((await drain(response)).toString("utf8")).toContain("gone");
  });
});

// ---- the agent route

class CompanyKeys implements LearningKeySource {
  reads: string[] = []; refusedOf: string[] = [];
  async connected(_iss: string, _cid: string, provider: CompanyKeyProvider): Promise<boolean> { return provider === "openai"; }
  async keyFor(_iss: string, cid: string, provider: CompanyKeyProvider): Promise<string | undefined> { this.reads.push(`${cid}:${provider}`); return keyOf(cid); }
  async refused(_iss: string, cid: string, provider: CompanyKeyProvider): Promise<void> { this.refusedOf.push(`${cid}:${provider}`); }
}
/** The real transport (so the real path, body check and translation run) over a fake HTTPS that answers per path. */
function route(answer: { chat?: [number, Buffer[]]; responses?: [number, Buffer[]] }) {
  const keys = new CompanyKeys();
  const seen: Array<{ options: Json; body: Buffer; key: string }> = [];
  const request = ((options: Json, onResponse: (response: PassThrough & { statusCode: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { end(body: Buffer): void; destroy(): void };
    req.destroy = () => { req.emit("close"); };
    req.end = (body: Buffer) => {
      seen.push({ options, body: Buffer.from(body), key: String((options.headers as Json).authorization) });
      const [status, parts] = (options.path === OPENAI_RESPONSES_PATH ? answer.responses : answer.chat) ?? [404, [Buffer.from("{}")]];
      const socket = new EventEmitter(); req.emit("socket", socket); socket.emit("secureConnect");
      const response = Object.assign(new PassThrough(), { statusCode: status });
      onResponse(response);
      for (const part of parts) response.write(part);
      response.end();
    };
    return req;
  }) as unknown as typeof https.request;
  const base = setup({
    agentKeys: keys,
    agentAi: {
      sources: { sourceFor: async (): Promise<AgentAiSource> => "openai_key" },
      switchedOn: new Set(["openai"]),
      openai: { transport: createChatTransport("openai", { translate: true }, request) },
    },
    transport: async () => { throw new Error("the Anthropic transport is never used for this source"); },
    prices: { priceFor: () => ({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }) },
  });
  return { ...base, keys, seen };
}
const anthropicBody = (model: string) => ({ model, max_tokens: 200, stream: true, tools: [{ name: "ping", input_schema: { type: "object", properties: {} } }], messages: [{ role: "user", content: "hello" }] });
const token = () => mint({ cid: cidA, mdl: [CODEX, "gpt-5"] });
const errorOf = (sink: { text(): string }) => (JSON.parse(sink.text()) as { error: { type: string; message: string } }).error;
const committedOf = async (meter: { read(s: typeof scope): Promise<ReadonlyArray<{ item: string; committed: number; reservedMicros: number }>> }) => (await meter.read(scope)).filter((row) => row.item === "company").reduce((sum, row) => sum + row.committed + row.reservedMicros, 0);
const chatChunk = (value: Json | string) => Buffer.from(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
const chatAnswer = (): Buffer[] => [
  chatChunk({ id: "c", choices: [{ index: 0, delta: { content: "Hello." }, finish_reason: null }] }),
  chatChunk({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
  chatChunk({ id: "c", choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } } }),
  chatChunk("[DONE]"),
];

describe("the agent route on gpt-5-codex over the company's own OpenAI key", () => {
  it("the call goes to /v1/responses on the company's key; the answer comes back as Anthropic SSE; the held call is settled from usage", async () => {
    const r = route({ responses: [200, [...toolStream()]] });
    const sink = await call(r.deps, anthropicBody(CODEX), token());
    expect(sink.status).toBe(200);
    expect(sink.headers["content-type"]).toContain("text/event-stream");
    expect(events(Buffer.from(sink.text())).at(-1)!.type).toBe("message_stop");
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.options).toMatchObject({ hostname: "api.openai.com", path: "/v1/responses" });
    expect(r.seen[0]!.key).toBe(`Bearer ${keyOf(cidA)}`);
    expect(r.keys.reads).toEqual([`${cidA}:openai`]);
    const upstream = JSON.parse(r.seen[0]!.body.toString("utf8")) as Json;
    expect(upstream).toMatchObject({ model: CODEX, stream: true, store: false, max_output_tokens: 200, tools: [{ type: "function", name: "ping", strict: false }], input: [{ role: "user", content: "hello" }] });
    expect(upstream.messages).toBeUndefined();
    expect(await committedOf(r.meter)).toBeGreaterThan(0);
  });

  it("the money is the chat path's money: the same counts settle at the same amount", async () => {
    const responses = route({ responses: [200, [...textStream()]] });
    const chat = route({ chat: [200, chatAnswer()] });
    expect((await call(responses.deps, anthropicBody(CODEX), token())).status).toBe(200);
    expect((await call(chat.deps, anthropicBody("gpt-5"), token())).status).toBe(200);
    const [a, b] = [await committedOf(responses.meter), await committedOf(chat.meter)];
    expect(a).toBeGreaterThan(0);
    expect(a).toBe(b);
  });

  it("a model that is not Responses-only still goes to Chat Completions", async () => {
    const r = route({ chat: [200, chatAnswer()] });
    expect((await call(r.deps, anthropicBody("gpt-5"), token())).status).toBe(200);
    expect(r.seen.map((s) => s.options.path)).toEqual(["/v1/chat/completions"]);
  });

  it("the held output is bounded by the model's limit, as on chat (a larger request is clamped, in max_output_tokens)", async () => {
    const r = route({ responses: [200, [...textStream()]] });
    await call(r.deps, { ...anthropicBody(CODEX), max_tokens: 60_000 }, token());
    expect((JSON.parse(r.seen[0]!.body.toString("utf8")) as Json).max_output_tokens).toBe(16_384);
  });

  it("OpenAI's 404 (model not available on the key) is the fixed not-on-your-key refusal; 400, 429 and 500 the fixed provider error: all free, nothing of the answer echoed", async () => {
    for (const status of [404, 400, 429, 500]) {
      const r = route({ responses: [status, [Buffer.from("upstream words about the model")]] });
      const sink = await call(r.deps, anthropicBody(CODEX), token());
      expect(errorOf(sink)).toEqual(status === 404 ? { type: AGENT_MODEL_NOT_ON_KEY.code, message: AGENT_MODEL_NOT_ON_KEY.message } : { type: "provider_error", message: "provider unavailable" });
      expect(sink.text()).not.toContain("upstream words");
      expect(await committedOf(r.meter)).toBe(0);
    }
  });
  it("a refused key is the company's to fix: free, fixed words, the company's settings page told", async () => {
    const r = route({ responses: [401, [Buffer.from("{\"error\":{}}")]] });
    const sink = await call(r.deps, anthropicBody(CODEX), token());
    expect(errorOf(sink)).toEqual({ type: AGENT_KEY_REFUSED.code, message: AGENT_KEY_REFUSED.message });
    expect(r.keys.refusedOf).toEqual([`${cidA}:openai`]);
    expect(await committedOf(r.meter)).toBe(0);
  });
  it("a request with something it cannot translate: refused before any hold, key read or send", async () => {
    const r = route({ responses: [200, [...textStream()]] });
    const sink = await call(r.deps, { ...anthropicBody(CODEX), messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }] }] }, token());
    expect(sink.status).toBe(400);
    expect(errorOf(sink)).toEqual({ type: AGENT_CHAT_FEATURE.code, message: AGENT_CHAT_FEATURE.message });
    expect(r.seen).toEqual([]); expect(r.keys.reads).toEqual([]);
    expect(await committedOf(r.meter)).toBe(0);
  });
  it("a stream that breaks, or fails, is charged at its hold and the agent's stream destroyed (never a partial success)", async () => {
    for (const parts of [[sse("response.output_text.delta", { delta: "x" })], [sse("response.output_text.delta", { delta: "x" }), sse("response.failed", { response: { status: "failed", error: { message: "x" } } })]]) {
      const r = route({ responses: [200, parts] });
      const sink = await call(r.deps, anthropicBody(CODEX), token());
      expect(sink.destroyed).toBe(true);
      expect(await committedOf(r.meter)).toBeGreaterThan(0);
    }
  });
  it("an answer carrying the company's key is stopped by the gateway's scanner", async () => {
    const r = route({ responses: [200, [sse("response.output_text.delta", { delta: `here is ${keyOf(cidA)}` }), completed()]] });
    const sink = await call(r.deps, anthropicBody(CODEX), token());
    expect(sink.text()).not.toContain(keyOf(cidA));
  });
});

// ---- GPT-6 on the company's own OpenAI key (2026-12-06; gpt-5 and gpt-5-mini shut down 2026-12-11)
// Route, from OpenAI's "Using GPT-6.2" guide (developers.openai.com/api/docs/guides/latest-model): "GPT-6.2 Astra and GPT-6.2 Sol support Chat Completions, but tool calling requires Responses." The model pages say the same
// of gpt-6.1-terra, and gpt-6-luna takes tools on Chat Completions only with effort `none`. So every GPT-6 model goes to /v1/responses; Chat Completions is the named exception for the older models. The guide also says to omit
// `temperature` and `top_p`. Fixtures have the documented shape; none is a recording, and no key here is real.
const SOL = "gpt-6.2-sol"; const ASTRA = "gpt-6.2-astra"; const TERRA = "gpt-6.1-terra"; const LUNA = "gpt-6-luna";
const GPT6 = [SOL, ASTRA, TERRA, LUNA];
const gpt6Token = () => mint({ cid: cidA, mdl: [SOL, ASTRA, TERRA, LUNA, "gpt-5", "gpt-5-mini", "gpt-5-codex"] });
const toolUses = (sink: { text(): string }) => events(Buffer.from(sink.text())).filter((e) => (e as { content_block?: { type?: string } }).content_block?.type === "tool_use");

describe("GPT-6 on the company's own OpenAI key", () => {
  const body: Json = { model: SOL, max_tokens: 1000, tools: [{ name: "ping", input_schema: { type: "object", properties: {} } }], messages: [{ role: "user", content: "x" }] };
  it("every GPT-6 model goes to /v1/responses (by pattern, so a later GPT-6 model does too); Chat Completions stays for the older models; OpenRouter never uses Responses", () => {
    for (const model of [...GPT6, "gpt-6", "gpt-6.3-sol", "gpt-6-cyber"]) {
      expect(usesResponsesApi(model), model).toBe(true);
      expect(agentUpstreamRequest({ ...body, model }, model, 1000, "openai")!.path, model).toBe("/v1/responses");
    }
    for (const model of ["gpt-5", "gpt-5-mini", "gpt-5.4", "gpt-4.1", "o4-mini"]) expect(agentUpstreamRequest({ ...body, model }, model, 1000, "openai")!.path, model).toBe("/v1/chat/completions");
    expect(agentUpstreamRequest({ ...body, model: SOL }, SOL, 1000, "openrouter")!.path).toBe("/api/v1/chat/completions");
  });
  it("sampling: temperature and top_p are checked, then not forwarded to any GPT-6 model, on either route; older models still get them", () => {
    const sampled = { ...body, temperature: 0.2, top_p: 0.9 };
    for (const model of GPT6) {
      for (const text of [JSON.stringify(toResponses({ ...sampled, model }, model, 1000)), JSON.stringify(toChatCompletions({ ...sampled, model }, model, 1000, "openai"))]) {
        expect(text, model).not.toContain("temperature");
        expect(text, model).not.toContain("top_p");
      }
      // A value that is not a number is still refused whole, as before.
      expect(toResponses({ ...body, model, temperature: "hot" }, model, 1000), model).toBeUndefined();
      expect(toChatCompletions({ ...body, model, top_p: Number.NaN }, model, 1000, "openai"), model).toBeUndefined();
    }
    expect(toResponses({ ...sampled, model: "o3-pro" }, "o3-pro", 1000)).toMatchObject({ temperature: 0.2, top_p: 0.9 });
    expect(toChatCompletions({ ...sampled, model: "gpt-5" }, "gpt-5", 1000, "openai")).toMatchObject({ temperature: 0.2, top_p: 0.9 });
    // Only a company's own OpenAI key is affected: a model OpenRouter or a company's own endpoint happens to name gpt-6... keeps its sampling controls, as before.
    expect(toChatCompletions({ ...sampled, model: "gpt-6-custom" }, "gpt-6-custom", 1000, "endpoint")).toMatchObject({ temperature: 0.2, top_p: 0.9 });
    expect(toChatCompletions({ ...sampled, model: "gpt-6.2-sol" }, "gpt-6.2-sol", 1000, "openrouter")).toMatchObject({ temperature: 0.2, top_p: 0.9 });
  });
  it("reasoning: no request ever asks for effort `none` (gpt-6.2-sol rejects it) or sets any reasoning field; the model reasons at its own default, inside the held output ceiling", () => {
    for (const model of GPT6) {
      const upstream = agentUpstreamRequest({ ...body, model, thinking: { type: "disabled" } }, model, 1000, "openai")!;
      // The one reasoning word sent is the ask for the encrypted reasoning items (carried to the next tool turn); no effort, summary or other reasoning setting.
      const { include, ...rest } = upstream.body;
      expect(include, model).toEqual(["reasoning.encrypted_content"]);
      const text = JSON.stringify(rest);
      expect(text, model).not.toContain("reasoning");
      expect(text, model).not.toContain("\"none\"");
      expect(upstream.body, model).toMatchObject({ max_output_tokens: 1000, store: false });
    }
  });
  it("thinking asked for (enabled or adaptive) is refused whole, free, before any hold: there is no faithful form for it on these routes", async () => {
    for (const model of GPT6) for (const thinking of [{ type: "enabled", budget_tokens: 2048 }, { type: "adaptive" }]) {
      expect(agentUpstreamRequest({ ...body, model, thinking }, model, 1000, "openai"), `${model} ${JSON.stringify(thinking)}`).toBeUndefined();
    }
    const r = route({ responses: [200, [...textStream()]] });
    const sink = await call(r.deps, { ...anthropicBody(SOL), thinking: { type: "enabled", budget_tokens: 2048 } }, gpt6Token());
    expect(errorOf(sink)).toEqual({ type: AGENT_CHAT_FEATURE.code, message: AGENT_CHAT_FEATURE.message });
    expect(r.seen).toHaveLength(0);
  });
  it("each GPT-6 model end to end on the Responses API: the function call comes back as an Anthropic tool_use, the call settles from usage, no reasoning or sampling field is sent", async () => {
    for (const model of GPT6) {
      const r = route({ responses: [200, [...toolStream()]] });
      const sink = await call(r.deps, { ...anthropicBody(model), temperature: 0.7 }, gpt6Token());
      expect(sink.status, model).toBe(200);
      expect(r.seen.map((s) => s.options.path), model).toEqual(["/v1/responses"]);
      const upstream = JSON.parse(r.seen[0]!.body.toString("utf8")) as Json;
      expect(upstream, model).toMatchObject({ model, stream: true, store: false, max_output_tokens: 200, tools: [{ type: "function", name: "ping", strict: false }] });
      expect(Object.keys(upstream).filter((k) => k.startsWith("reasoning") || k === "temperature"), model).toEqual([]);
      expect(toolUses(sink).length, model).toBeGreaterThan(0);
      expect(sink.text(), model).toContain("\"stop_reason\":\"tool_use\"");
      expect(await committedOf(r.meter), model).toBeGreaterThan(0);
    }
  });
  it("a whole (not streamed) Responses answer for gpt-6.2-sol with a function call is an Anthropic message with the tool_use and the usage", async () => {
    const whole = { id: "resp_9", status: "completed", model: SOL, output: [
      { id: "rs_1", type: "reasoning", summary: [] },
      { id: "fc_1", type: "function_call", call_id: "call_9", name: "ping", arguments: "{\"a\":2}" },
    ], usage: usageOf() };
    const r = route({ responses: [200, [Buffer.from(JSON.stringify(whole))]] });
    const sink = await call(r.deps, { ...anthropicBody(SOL), stream: false }, gpt6Token());
    expect(sink.status).toBe(200);
    expect(JSON.parse(sink.text())).toMatchObject({ type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call_9", name: "ping", input: { a: 2 } }], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20 } });
  });
  it("an older model on the same key still goes to Chat Completions (gpt-5 until it shuts down)", async () => {
    const r = route({ chat: [200, chatAnswer()] });
    withShutdowns(r.deps); r.deps.now = () => Date.parse("2026-12-05T12:00:00Z");
    expect((await call(r.deps, anthropicBody("gpt-5"), gpt6Token())).status).toBe(200);
    expect(r.seen.map((s) => s.options.path)).toEqual(["/v1/chat/completions"]);
  });
});

// Retirement is data (the live catalog's dated rows), never a typed table: a stand-in for the catalog view holding OpenAI's 2026-12-11 shutdowns as the operator's `retire` entries would.
const OPENAI_SHUTDOWNS: Readonly<Record<string, { on: string; replacement: string }>> = { "gpt-5": { on: "2026-12-11", replacement: "gpt-6.2-sol" }, "gpt-5-mini": { on: "2026-12-11", replacement: "gpt-6.1-terra" } };
const withShutdowns = <D extends { catalog?: unknown }>(deps: D): D => {
  deps.catalog = {
    keyModelServed: (_source: string, seeds: readonly string[], model: string) => seeds.includes(model) || Object.hasOwn(OPENAI_SHUTDOWNS, model),
    retiredAt: (_source: string, model: string, nowMs: number) => { const row = Object.hasOwn(OPENAI_SHUTDOWNS, model) ? OPENAI_SHUTDOWNS[model] : undefined; return row !== undefined && nowMs >= Date.parse(`${row.on}T00:00:00Z`) ? row : undefined; },
  };
  return deps;
};
describe("a retired OpenAI model gets a clear refusal with the replacement OpenAI names, never a silent failure", () => {
  const DEC_5 = Date.parse("2026-12-05T12:00:00Z"); const DEC_11 = Date.parse("2026-12-11T00:00:00Z");
  it("the words name the maker's shutdown date and the replacement the data carries (before the date: will be; after: was)", () => {
    expect(retiredModelRefusal({ model: "gpt-5", on: "2026-12-11", replacement: "gpt-6.2-sol" }, DEC_5)).toEqual({ ok: false, status: 403, code: "no_ai_key", message: "gpt-5 will be shut down by its maker on 11 December 2026. Switch to gpt-6.2-sol in Company settings, AI and spending." });
    expect(retiredModelRefusal({ model: "gpt-5-mini", on: "2026-12-11", replacement: "gpt-6.1-terra" }, DEC_11, 404)).toEqual({ ok: false, status: 404, code: "not_found_error", message: "gpt-5-mini was shut down by its maker on 11 December 2026. Switch to gpt-6.1-terra in Company settings, AI and spending." });
  });
  it("OpenAI's 404 for a model it has switched off is the free retired refusal with the replacement, not the generic one; the answer's own words are never echoed", async () => {
    // The fixture's clock is in January 2027, after the shutdown.
    for (const [model, replacement] of [["gpt-5", "gpt-6.2-sol"], ["gpt-5-mini", "gpt-6.1-terra"]] as const) {
      const r = route({ chat: [404, [Buffer.from("PROVIDER-CANARY model does not exist")]] }); withShutdowns(r.deps);
      const sink = await call(r.deps, anthropicBody(model), gpt6Token());
      expect(sink.status).toBe(404);
      expect(errorOf(sink)).toEqual({ type: "not_found_error", message: `${model} was shut down by its maker on 11 December 2026. Switch to ${replacement} in Company settings, AI and spending.` });
      expect(sink.text()).not.toContain("PROVIDER-CANARY");
      expect(await committedOf(r.meter)).toBe(0);
    }
    const generic = route({ chat: [404, [Buffer.from("{}")]] });
    expect(errorOf(await call(generic.deps, anthropicBody("gpt-5-codex"), gpt6Token()))).toEqual({ type: AGENT_MODEL_NOT_ON_KEY.code, message: AGENT_MODEL_NOT_ON_KEY.message });
  });
  it("whatever refusal status OpenAI uses for a shut-down model (400, 403, 410 as well as 404), the answer is the retired words, free, and a 403 never marks the key refused", async () => {
    for (const status of [400, 403, 410]) {
      const r = route({ chat: [status, [Buffer.from("PROVIDER-CANARY")]] }); withShutdowns(r.deps);
      const sink = await call(r.deps, anthropicBody("gpt-5"), gpt6Token());
      expect(sink.status, String(status)).toBe(404);
      expect(errorOf(sink).message, String(status)).toContain("Switch to gpt-6.2-sol");
      expect(sink.text()).not.toContain("PROVIDER-CANARY");
      expect(await committedOf(r.meter)).toBe(0);
    }
    // A model that is not retired keeps the old mapping: 403 is the key's.
    const live = route({ responses: [403, [Buffer.from("{}")]] });
    const liveSink = await call(live.deps, anthropicBody("gpt-5-codex"), gpt6Token()); expect(errorOf(liveSink).type).toBe(AGENT_KEY_REFUSED.code);
  });
  it("a genuine bad key still marks the key refused: 401 or 403 before the shutdown date, and 401 after it; only a 403 after the date is read as the model being gone", async () => {
    const run = async (status: number, nowMs?: number) => {
      const r = route({ chat: [status, [Buffer.from("{}")]] }); withShutdowns(r.deps);
      if (nowMs !== undefined) r.deps.now = () => nowMs;
      const sink = await call(r.deps, anthropicBody("gpt-5"), gpt6Token());
      await new Promise((resolve) => setImmediate(resolve));
      return { error: errorOf(sink), refused: r.keys.refusedOf, committed: await committedOf(r.meter) };
    };
    for (const status of [401, 403]) {
      const before = await run(status, DEC_5);
      expect(before.error, String(status)).toEqual({ type: AGENT_KEY_REFUSED.code, message: AGENT_KEY_REFUSED.message });
      expect(before.refused, String(status)).toEqual([`${cidA}:openai`]);
      expect(before.committed).toBe(0);
    }
    const after401 = await run(401);
    expect(after401.error.type).toBe(AGENT_KEY_REFUSED.code);
    expect(after401.refused).toEqual([`${cidA}:openai`]);
    const after403 = await run(403);
    expect(after403.error.message).toContain("Switch to gpt-6.2-sol");
    expect(after403.refused).toEqual([]);
  });
  it("with a saved fallback, a shut-down model is refused at admission with the replacement before any hold or send", async () => {
    const r = route({ chat: [200, chatAnswer()] }); withShutdowns(r.deps);
    r.deps.agentAi!.sources = { sourceFor: async (): Promise<AgentAiSource> => "openai_key", orderFor: async () => ({ source: "openai_key", fallback: ["anthropic_key"] }) };
    const sink = await call(r.deps, anthropicBody("gpt-5"), gpt6Token());
    expect(sink.status).toBe(403);
    expect(errorOf(sink).message).toContain("Switch to gpt-6.2-sol");
    expect(r.seen).toHaveLength(0);
    expect(await committedOf(r.meter)).toBe(0);
  });
});

describe("reasoning carried across tool turns (store: false, encrypted content)", () => {
  // OpenAI, function-calling guide: "any reasoning items returned in model responses with tool calls must also be passed back with tool call outputs".
  const ITEM: Json = { id: "rs_7", type: "reasoning", summary: [], encrypted_content: "gAAAAB-opaque+/=", status: "completed" };
  const tool = { name: "ping", input_schema: { type: "object" } };
  const turn = (assistant: unknown[]): Json => ({ model: SOL, max_tokens: 500, tools: [tool], messages: [
    { role: "user", content: "go" },
    { role: "assistant", content: assistant },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "pong" }] },
  ] });
  function* reasoningStream(item: Json = ITEM): Generator<Buffer> {
    yield sse("response.created", { response: { id: "resp_1", status: "in_progress" } });
    // The added event's encrypted content may be incomplete: only the done event's item is carried.
    yield sse("response.output_item.added", { output_index: 0, item: { id: "rs_7", type: "reasoning", summary: [], encrypted_content: "gAAA" } });
    yield sse("response.output_item.done", { output_index: 0, item });
    yield sse("response.output_item.added", { output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping", arguments: "" } });
    yield sse("response.function_call_arguments.done", { item_id: "fc_1", output_index: 1, arguments: "{\"a\":1}" });
    yield sse("response.output_item.done", { output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "ping", arguments: "{\"a\":1}" } });
    yield completed();
  }

  it("every Responses request asks for the encrypted reasoning and stores nothing", () => {
    expect(toResponses(turn([{ type: "tool_use", id: "call_1", name: "ping", input: { a: 1 } }]), SOL, 500)).toMatchObject({ store: false, include: ["reasoning.encrypted_content"] });
  });
  it("a streamed reasoning item becomes one redacted_thinking block before the call, carrying the done event's item exactly", () => {
    const list = events(convert(reasoningStream()));
    expect(list.map((e) => e.type)).toEqual(["message_start", "content_block_start", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    expect(list[1]).toMatchObject({ index: 0, content_block: { type: "redacted_thinking" } });
    expect(JSON.parse(list[1]!.content_block!.data as string)).toEqual(ITEM);
    expect(list[3]).toMatchObject({ index: 1, content_block: { type: "tool_use", id: "call_1", name: "ping" } });
    expect(list[6]).toMatchObject({ delta: { stop_reason: "tool_use" } });
  });
  it("a reasoning item with no encrypted content (or not of OpenAI's shape) is dropped, as before: it could not be sent back with nothing stored", () => {
    for (const item of [{ id: "rs_7", type: "reasoning", summary: [] }, { ...ITEM, encrypted_content: "" }, { ...ITEM, encrypted_content: null }, { ...ITEM, extra: 1 }, { ...ITEM, id: 7 }]) {
      const list = events(convert(reasoningStream(item)));
      expect(list.some((e) => e.content_block?.type === "redacted_thinking"), JSON.stringify(item)).toBe(false);
      expect(carriedReasoningBlock(item)).toBeUndefined();
    }
  });
  it("a whole answer carries its reasoning item the same way, in order", () => {
    const answer = { id: "resp_1", status: "completed", output: [ITEM, { type: "function_call", id: "fc_1", call_id: "call_1", name: "ping", arguments: "{}" }], usage: usageOf() };
    const message = fromResponse(answer, SOL, "m") as { content: Json[] };
    expect(message.content.map((b) => b.type)).toEqual(["redacted_thinking", "tool_use"]);
    expect(JSON.parse(message.content[0]!.data as string)).toEqual(ITEM);
  });
  it("the carried block in the next turn's history goes back as the same reasoning item, untouched, before the turn's text and call", () => {
    const carried = carriedReasoningBlock(ITEM)!;
    const out = toResponses(turn([carried, { type: "text", text: "Calling." }, { type: "tool_use", id: "call_1", name: "ping", input: { a: 1 } }]), SOL, 500)!;
    expect(out.input).toEqual([
      { role: "user", content: "go" },
      ITEM,
      { role: "assistant", content: "Calling." },
      { type: "function_call", call_id: "call_1", name: "ping", arguments: "{\"a\":1}" },
      { type: "function_call_output", call_id: "call_1", output: "pong" },
    ]);
    expect(out.store).toBe(false);
  });
  it("round trip: the stream's block, replayed, is byte-for-byte the item OpenAI sent", () => {
    const block = events(convert(reasoningStream()))[1]!.content_block!;
    const out = toResponses(turn([block, { type: "tool_use", id: "call_1", name: "ping", input: { a: 1 } }]), SOL, 500)!;
    expect(JSON.stringify((out.input as Json[])[1])).toBe(JSON.stringify(ITEM));
  });
  it("a redacted_thinking block this gateway did not make is refused whole (free), never sent on: not JSON, not a reasoning item, no encrypted content, extra fields, or in a user turn", () => {
    const bad: Json[] = [
      { type: "redacted_thinking", data: "not json" },
      { type: "redacted_thinking", data: "" },
      { type: "redacted_thinking", data: JSON.stringify({ ...ITEM, type: "message" }) },
      { type: "redacted_thinking", data: JSON.stringify({ ...ITEM, encrypted_content: undefined }) },
      { type: "redacted_thinking", data: JSON.stringify({ ...ITEM, role: "system" }) },
      { type: "redacted_thinking", data: JSON.stringify(ITEM), signature: "x" },
      { type: "thinking", thinking: "readable", signature: "s" },
    ];
    for (const b of bad) expect(toResponses(turn([b, { type: "tool_use", id: "call_1", name: "ping", input: { a: 1 } }]), SOL, 500), JSON.stringify(b)).toBeUndefined();
    const userTurn = { model: SOL, max_tokens: 500, messages: [{ role: "user", content: [carriedReasoningBlock(ITEM)] }] };
    expect(toResponses(userTurn, SOL, 500)).toBeUndefined();
  });
  it("end to end on the route: the carried block reaches OpenAI unchanged in the next call's input", async () => {
    const r = route({ responses: [200, [...toolStream()]] });
    const next = { ...anthropicBody(SOL), tools: [tool], messages: (turn([carriedReasoningBlock(ITEM), { type: "tool_use", id: "call_1", name: "ping", input: { a: 1 } }]) as { messages: unknown[] }).messages };
    const sink = await call(r.deps, next, gpt6Token());
    expect(sink.status).toBe(200);
    const upstream = JSON.parse(r.seen[0]!.body.toString("utf8")) as Json;
    expect(upstream).toMatchObject({ store: false, include: ["reasoning.encrypted_content"] });
    expect((upstream.input as Json[])[1]).toEqual(ITEM);
  });
});

describe("Responses usage: cache writes", () => {
  it("cache writes (billed above the input rate from GPT-5.6 on) are cache writes, not input; reads and writes together may not exceed the input", () => {
    // The prompt-caching guide's own example: 12000 input, 4000 cached, 7000 written, 1000 ordinary.
    expect(responsesUsageOf({ input_tokens: 12_000, input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000, cache_write_tokens_details: { ttl_30m_tokens: 7_000, ttl_12h_tokens: 0 } }, output_tokens: 5 }))
      .toEqual({ input_tokens: 1_000, output_tokens: 5, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 7_000 });
    for (const d of [{ cached_tokens: 6, cache_write_tokens: 5 }, { cache_write_tokens: -1 }, { cache_write_tokens: 1.5 }, { cache_write_tokens: "3" }]) {
      expect(() => responsesUsageOf({ input_tokens: 10, input_tokens_details: d, output_tokens: 1 }), JSON.stringify(d)).toThrow("unreadable answer");
    }
  });
});
