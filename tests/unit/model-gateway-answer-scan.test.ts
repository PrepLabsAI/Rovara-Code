import { rowsFromTariff } from "./model-gateway-openrouter-rows.js";
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, claims, mint, now } from "./model-gateway-fixture.js";
import { translatedAnswer } from "../../packages/model-gateway/src/agent-openai.js";
import { serializeEndpointConnection } from "../../packages/model-gateway/src/endpoint-source.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { setup } from "./model-gateway-fixture.js";
import { AnswerScanner, addressEchoNeedles } from "../../packages/model-gateway/src/answer-scan.js";
import { SecretScanner } from "../../packages/model-gateway/src/provider.js";

beforeAll(denyNetwork);
// AI-STORES V3-4 round 3: what an answer may carry back about a customer's own address (the project's address on the product route, the company's own endpoint on the agent route).
type Route = "openai" | "openrouter" | "endpoint";
async function world(route: Route, stream: boolean, writePrice: "missing" | "known" = "missing", chunksOf?: (usage: Record<string, unknown>) => string[]) {
  const provider = route === "openrouter" ? "openrouter" : "openai";
  const model = route === "endpoint" ? "our-coder" : route === "openrouter" ? "openai/gpt-5-mini" : "gpt-5-mini";
  const catalogModel = route === "endpoint" ? "gpt-5-mini" : model;
  const source = { kind: "company_key" as const, id: `saved_${route}`, name: "Company AI", provider, connectionRevision: "r1" };
  const tariff = { model, route: "fixture", pricing: { prompt: "0.000001", completion: "0.000002", internal_reasoning: "0", request: "0", input_cache_read: "0.000003", input_cache_write: "0.000009" },
    max_completion_tokens: 2048, reasoning: { mode: "disabled" as const }, verifiedAt: now - 1, expiresAt: now + 60_000, evidence: "offline fixture, not a production tariff" };
  const rows = await rowsFromTariff(tariff, now);
  const prices = new SnapshotPriceSource({ load: async () => ({ version: 9, sources: { litellm: { fetchedAt: now - 100, count: 1, entries: [{ provider, model: catalogModel, kind: "chat",
    inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 3_000_000,
    ...(writePrice === "known" ? { cacheWrite5mMicrosPerMTok: 9_000_000, cacheWrite1hMicrosPerMTok: 9_000_000 } : {}) }] } } }), save: async () => false },
  { now: () => now, overrides: [], openRouter: rows });
  await prices.reload();
  const endpoint = { scheme: "openai_compatible" as const, baseUrl: "https://llm.example.com/v1", key: "fixture-endpoint-key-123456789", models: [{ name: model, catalog: { provider, modelId: catalogModel } }] };
  const key = route === "endpoint" ? serializeEndpointConnection(endpoint) : "fixture-key";
  const keys = { connected: async () => true, keyFor: async () => key, resolveForCharge: async () => ({ source, key: async () => key }),
    identityFor: async () => ({ sourceId: source.id, versionId: source.connectionRevision }),
    endpointMetadata: async () => ({ sourceId: source.id, versionId: source.connectionRevision, models: endpoint.models }) };
  const sources = { sourceFor: async () => route === "endpoint" ? "custom_endpoint" as const : route === "openrouter" ? "openrouter_key" as const : "openai_key" as const };
  const quoted = await answerRateQuote({ prices, keys, sources, now: () => now, region: "us-west-2", switchedOn: new Set([route]), offeredProviders: new Set([route]), openRouter: rows,
    verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) }, { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
  const grant = (quoted.body as { runPrice: RunPrice }).runPrice;
  expect(grant).toBeDefined();
  const sent: ProviderRequest[] = [];
  const usage = { prompt_tokens: 5, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 }, ...(route === "openrouter" ? { cost: 0.000021 } : {}) };
  const transport: ProviderTransport = async request => {
    sent.push(request);
    const chunks = chunksOf !== undefined ? chunksOf(usage) : stream ? [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`, "data: [DONE]\n\n",
    ] : [JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage })];
    return translatedAnswer(route, { model, streaming: stream }, 200, (async function* () { for (const chunk of chunks) yield Buffer.from(chunk); })(), () => undefined);
  };
  const f = setup({ prices, agentKeys: keys, openRouter: rows, chargeReceipts: { source: (_claims, _model, resolved) => resolved },
    agentAi: { sources, switchedOn: new Set([route]), ...(route === "endpoint" ? { endpoint: { transport: () => transport } } : { [route]: { transport } }) } });
  const body = { model, stream, max_tokens: 64, system: [{ type: "text", text: "system", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] }],
    tools: [{ name: "read", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } }] };
  return { ...f, prices, grant, body, model, catalogModel, provider, source, sent };
}

const BASE = "https://llm.example.com/v1";
const HOST = "llm.example.com";
const NEEDLES = addressEchoNeedles(BASE, HOST);
const enc = new TextEncoder();
const b64 = (text: string, pad: number) => Buffer.concat([Buffer.alloc(pad, 0x41), Buffer.from(text)]).toString("base64");
/** Pushes the parts through a scanner and returns what left and whether it was cut (a throw at the end is a cut). */
function run(scanner: { push(b: Uint8Array): { bytes: Buffer; hit: boolean }; finish(): Buffer }, parts: string[]): { out: string; cut: boolean } {
  let out = "";
  try {
    for (const part of parts) { const r = scanner.push(enc.encode(part)); out += r.bytes.toString("utf8"); if (r.hit) return { out, cut: true }; }
    out += scanner.finish().toString("utf8");
  } catch { return { out, cut: true }; }
  return { out, cut: false };
}
const sse = (...texts: string[]) => texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
const answer = (route: { answerEcho(): readonly string[] }, streaming: boolean) => AnswerScanner.forAnswer("sk-test-key-0123456789abcdef", "task-token-0123456789", route, streaming);
const route = { answerEcho: () => NEEDLES };

describe("the raw scan: any case, any base64 alignment", () => {
  it.each(["HTTPS://Llm.Example.com/v1", "Llm.Example.COM", "lLm.eXaMpLe.CoM", "https://LLM.example.com"])("%s is cut", (written) => {
    const result = run(new SecretScanner(["sk-test-key-0123456789abcdef"], NEEDLES), [`see ${written} now`]);
    expect(result.cut).toBe(true); expect(result.out.toLowerCase()).not.toContain("example");
  });
  it.each([0, 1, 2])("the address in base64 after %i bytes of other text is cut (every alignment, base URL and host)", (pad) => {
    for (const secret of [BASE, HOST]) {
      const written = b64(secret, pad);
      const result = run(new SecretScanner(["sk-test-key-0123456789abcdef"], NEEDLES), [`x${written}y`]);
      expect(result.cut, `${secret} at ${String(pad)}`).toBe(true);
    }
  });
  it("base64 of the host with letters in capitals, and of the upper-case form, is cut too", () => {
    expect(run(new SecretScanner([], NEEDLES), [b64(HOST.toUpperCase(), 1)]).cut).toBe(true);
  });
  it("a short host is covered by its slash-escaped base URL (the escaped form matters when the bare host is under six bytes)", () => {
    const needles = addressEchoNeedles("https://a.io/v1", "a.io");
    expect(run(new SecretScanner([], needles), ["see https:\\/\\/a.io\\/v1 ok"]).cut).toBe(true);
    expect(run(new SecretScanner([], needles), ["see https://a.io/v1 ok"]).cut).toBe(true);
    expect(run(new SecretScanner([], needles), ["see a.io ok"]).cut).toBe(false);
  });
  it("another host, a clean answer and an empty needle list are not cut", () => {
    expect(run(new SecretScanner(["sk-test-key-0123456789abcdef"], NEEDLES), ["docs at https://docs.other-site.org/v1 and example.com"]).cut).toBe(false);
    expect(run(new SecretScanner([], []), ["https://llm.example.com/v1"]).cut).toBe(false);
  });
  it("a needle split across two chunks, in any case, is cut", () => {
    const text = "prefix HTTPS://LLM.Example.com/v1 suffix";
    for (let at = 8; at < 30; at++) expect(run(new SecretScanner([], NEEDLES), [text.slice(0, at), text.slice(at)]).cut, String(at)).toBe(true);
  });
});

describe("a streamed answer: delta text is reassembled across events", () => {
  it("an address split across delta events is cut, and no part of it was written", () => {
    const frames = sse("Sure, it is at llm.exam", "ple.com", " and more text to follow after the address ........................");
    const result = run(answer(route, true), frames);
    expect(result.cut).toBe(true);
    expect(result.out).not.toContain("exam"); expect(result.out).not.toContain("llm");
  });
  it.each([["every character in its own event", [...`go to ${BASE} now`]], ["a mixed-case address across three events", ["go to HT", "TPS://Llm.Exam", "ple.com/v1 now"]], ["the host split on the dot", ["host llm.example", ".com done"]]])("%s: cut", (_n, pieces) => {
    const tail = " ".repeat(120);
    const result = run(answer(route, true), sse(...pieces, tail));
    expect(result.cut).toBe(true); expect(result.out).not.toContain("example");
  });
  it("a JSON \\u escape of a letter in the address is cut (the text is decoded before it is compared)", () => {
    const frame = `data: ${'{"choices":[{"delta":{"content":"at \\u006cl\\u006d.example.com ok"}}]}'}\n\n`;
    expect(run(answer(route, true), [frame, ...sse(" ".repeat(120))]).cut).toBe(true);
    const whole = '{"choices":[{"message":{"content":"at \\u006cl\\u006d.example.com ok"}}]}';
    expect(run(answer(route, false), [whole]).cut).toBe(true);
  });
  it("a hit that only completes at the very end of the stream is still cut", () => {
    expect(run(answer(route, true), sse("ends with llm.exam", "ple.com")).cut).toBe(true);
  });
  it("a clean stream passes whole and in order, role chunk and [DONE] included; the held events come out at the end", () => {
    const frames = [`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`, ...sse("hello ", "world ", "this is fine"), `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1 } })}\n\n`, "data: [DONE]\n\n"];
    const result = run(answer(route, true), frames);
    expect(result.cut).toBe(false); expect(result.out).toBe(frames.join(""));
  });
  it("events are released once enough text follows them, not all held to the end", () => {
    const scanner = answer(route, true);
    const early = scanner.push(enc.encode(sse("a".repeat(40)).join(""))).bytes.length;
    expect(early).toBe(0);
    let released = 0;
    for (let i = 0; i < 6; i++) released += scanner.push(enc.encode(sse("b".repeat(40)).join(""))).bytes.length;
    expect(released).toBeGreaterThan(0);
  });
  it("a route without needles is the plain scanner: the bytes pass whole, and the key is still cut", () => {
    const plain = run(AnswerScanner.forAnswer("sk-test-key-0123456789abcdef", undefined, {}, true), ["a", "bc"]);
    expect(plain).toEqual({ out: "abc", cut: false });
    expect(run(AnswerScanner.forAnswer("sk-test-key-0123456789abcdef", undefined, {}, true), ["x sk-test-key-0123456789abcdef y"]).cut).toBe(true);
  });
});

describe("a whole answer: every decoded string is compared", () => {
  it("the address in any string value or key of the JSON is cut", () => {
    for (const body of [{ a: { b: [`at ${HOST}`] } }, { [`k ${BASE}`]: 1 }, { choices: [{ message: { content: `VIA ${HOST.toUpperCase()}` } }] }]) {
      expect(run(answer(route, false), [JSON.stringify(body)]).cut, JSON.stringify(body)).toBe(true);
    }
    expect(run(answer(route, false), [JSON.stringify({ choices: [{ message: { content: "all good" } }] })]).cut).toBe(false);
  });
});

describe("the Coding AI endpoint route scans its answers for its own address", () => {
  const messages = (extra: string) => (usage: Record<string, unknown>) => [JSON.stringify({ choices: [{ message: { content: extra }, finish_reason: "stop" }], usage })];
  const streamed = (...texts: string[]) => (usage: Record<string, unknown>) => [...texts.map((t) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`, "data: [DONE]\n\n"];
  const send = async (stream: boolean, chunks: (usage: Record<string, unknown>) => string[]) => {
    const f = await world("endpoint", stream, "missing", chunks);
    const result = await call(f.deps, f.body, mint({ mdl: [f.model], runPrice: f.grant }));
    return result;
  };
  it.each([["the host", `try ${HOST} for it`], ["the base URL", `use ${BASE}`], ["mixed case", "use Https://LLM.example.COM/v1"]])("a plain answer that names %s is cut", async (_n, text) => {
    const result = await send(false, messages(text));
    expect(result.text().toLowerCase()).not.toContain("example.com");
    expect(result.text()).not.toContain("llm.example");
  });
  it("a plain answer that does not is passed", async () => {
    const result = await send(false, messages("a clean answer"));
    expect(result.status, result.text()).toBe(200); expect(result.text()).toContain("a clean answer");
  });
  it("a streamed answer with the address split across deltas is cut and no part of it is written", async () => {
    const result = await send(true, streamed("it lives at llm.exam", "ple.com", " ".repeat(150)));
    expect(result.text()).not.toContain("llm.exam"); expect(result.text()).not.toContain("ple.com");
  });
  it("a clean streamed answer arrives whole", async () => {
    const result = await send(true, streamed("hello ", "there"));
    expect(result.status, result.text()).toBe(200); expect(result.text()).toContain("hello "); expect(result.text()).toContain("there");
  });
});
