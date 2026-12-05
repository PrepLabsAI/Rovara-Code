// NOSTATUS-FAILSAFE-1204: a model call whose fetch to the gateway fails with NO HTTP status (a reset, a timeout, DNS) used to be sent once more on a company's own key. The first send may have reached the provider and been billed, so the
// second could bill twice. The rule, the same as the 5xx rule of RETRY-PARITY-1204 (a positive mark, anything unsure is one send): a no-status failure is sent again ONLY when the failure itself proves no byte of the request left the
// process, i.e. the connection was never made (DNS failed, refused, unreachable, or the connect timed out). Every other no-status failure is ONE send, on every source alike, and ends with plain words that Pi's own retry list does not match.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { CUT_BEFORE_ANSWER_WORDS, GATEWAY_5XX_RETRY, createConfiguredModelRuntime, failedBeforeResponse } from "../../packages/model-runtime/src/index.js";

const MODEL = "claude-sonnet-5";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const ok = () => new Response(sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]), { headers: { "Content-Type": "text/event-stream" } });

/** What Node's fetch throws: `TypeError: fetch failed`, with the system error as its cause. */
const failure = (code: string | undefined, syscall?: string) => (): Response => {
  const cause = code === undefined ? undefined : Object.assign(new Error(code), { code, ...(syscall === undefined ? {} : { syscall }) });
  throw new TypeError("fetch failed", cause === undefined ? undefined : { cause });
};
const aggregate = (...codes: string[]) => (): Response => {
  throw new TypeError("fetch failed", { cause: Object.assign(new AggregateError(codes.map((code) => Object.assign(new Error(code), { code, syscall: "connect" })), "all attempts failed"), { code: codes[0] }) });
};

type Stated = { rateQuote?: { source: { kind: string; id?: string; provider?: string } }; runPrice?: { sourceId: string; provider: string } };
const stated = (kind: string, provider: string): Stated => ({ rateQuote: { source: { kind, id: "source-1", provider } }, runPrice: { sourceId: "source-1", provider } });
const SOURCES: Array<[string, Stated]> = [
  ["Rovara AI", stated("rovara_ai", "bedrock")],
  ["a company's own Anthropic key", stated("company_key", "anthropic")],
  ["a company's own OpenAI key", stated("company_key", "openai")],
  ["a company's own OpenRouter key", stated("company_key", "openrouter")],
  ["a company's own Bedrock connection", stated("company_key", "bedrock")],
  ["a run with no quote", {}],
];

async function call(replies: Array<() => Response>, source: Stated, abort?: AbortSignal) {
  let sends = 0;
  const transport = vi.fn(async () => { const reply = replies[Math.min(sends, replies.length - 1)]!; sends += 1; return reply(); }) as unknown as typeof fetch;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: transport, onUsage: () => undefined,
    proxy: { baseUrl: "https://gateway.example", apiKey: async () => "one-task-token", route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL }, gatewayPricing: async () => source as never },
  });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context, abort === undefined ? undefined : { signal: abort });
  return { message, sends: () => sends };
}

beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });

describe.each(SOURCES)("%s: a failure with no status is one send unless the connection was never made", (_name, source) => {
  it.each([
    ["a connection reset", failure("ECONNRESET", "read")],
    ["a socket closed by the other side", failure("UND_ERR_SOCKET")],
    ["a response-headers timeout (the request was sent and nothing came back)", failure("UND_ERR_HEADERS_TIMEOUT")],
    ["a body timeout", failure("UND_ERR_BODY_TIMEOUT")],
    ["an OS timeout on a live connection", failure("ETIMEDOUT", "read")],
    ["a broken pipe", failure("EPIPE", "write")],
    ["a TLS failure", failure("ERR_SSL_WRONG_VERSION_NUMBER")],
    ["a fetch failure with no cause at all", failure(undefined)],
    ["a mixed set of attempts (one refused, one reset)", aggregate("ECONNREFUSED", "ECONNRESET")],
    ["a host unreachable error raised by a READ on a connection that was already made", failure("EHOSTUNREACH", "read")],
    ["a refused error raised by a write on a connection that was already made", failure("ECONNREFUSED", "write")],
    ["a refused error with no syscall to prove it came from connect()", failure("ECONNREFUSED")],
  ])("%s then an answer: ONE send, plain words, never the answer of a second call", async (_label, broken) => {
    const { message, sends } = await call([broken, ok], source);
    expect(sends()).toBe(1);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(CUT_BEFORE_ANSWER_WORDS);
    expect(failedBeforeResponse(message)).toEqual({ code: "model_call_failed_before_response" });
    // Pi retries a failed turn by matching the words: these must not match, or the runtime's one send becomes three.
    expect(isRetryableAssistantError(message)).toBe(false);
  });

  it.each([
    ["DNS failed (ENOTFOUND)", "ENOTFOUND", "getaddrinfo"],
    ["DNS timed out (EAI_AGAIN)", "EAI_AGAIN", "getaddrinfo"],
    ["the connection was refused", "ECONNREFUSED", "connect"],
    ["the network is unreachable", "ENETUNREACH", "connect"],
    ["the host is unreachable", "EHOSTUNREACH", "connect"],
    ["the connect timed out", "UND_ERR_CONNECT_TIMEOUT", undefined],
  ])("%s then an answer: the first send never left the process, so ONE retry gives the answer", async (_label, code, syscall) => {
    const { message, sends } = await call([failure(code, syscall), ok], source);
    expect(sends()).toBe(2);
    expect(message.stopReason).toBe("stop");
  });

  it("the connection never made twice: still only ONE retry (two sends in all), then plain words", async () => {
    const { message, sends } = await call([failure("ECONNREFUSED", "connect")], source);
    expect(sends()).toBe(2);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(CUT_BEFORE_ANSWER_WORDS);
    expect(isRetryableAssistantError(message)).toBe(false);
  });

  it("a refused connection found inside a set of attempts is a never-made connection only when EVERY attempt was one", async () => {
    expect((await call([aggregate("ECONNREFUSED", "ENETUNREACH"), ok], source)).sends()).toBe(2);
    expect((await call([aggregate("ECONNREFUSED", "ECONNRESET"), ok], source)).sends()).toBe(1);
  });

  it("a call the caller stopped is not sent again, even after a refused connection", async () => {
    const controller = new AbortController();
    const { message, sends } = await call([() => { controller.abort(); return failure("ECONNREFUSED", "connect")(); }, ok], source, controller.signal);
    expect(sends()).toBe(1);
    expect(message.stopReason).toBe("aborted");
  });
});

describe("every source gets the same sends for every failure (nothing is special-cased)", () => {
  it("the table of sends is one row for all sources", async () => {
    const rows = new Set<string>();
    for (const [, source] of SOURCES) {
      const row: number[] = [];
      for (const broken of [failure("ECONNRESET"), failure("UND_ERR_HEADERS_TIMEOUT"), failure(undefined), failure("ENOTFOUND", "getaddrinfo"), failure("UND_ERR_CONNECT_TIMEOUT")]) row.push((await call([broken, ok], source)).sends());
      rows.add(JSON.stringify(row));
    }
    expect([...rows]).toEqual([JSON.stringify([1, 1, 1, 2, 2])]);
  });
});
