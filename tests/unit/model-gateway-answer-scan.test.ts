import { randomBytes } from "node:crypto";
import { rowsFromTariff } from "./model-gateway-openrouter-rows.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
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

const KEY = `sk-${randomBytes(18).toString("hex")}`;
const BASE = "https://llm.example.com/v1";
const HOST = "llm.example.com";
const NEEDLES = addressEchoNeedles(BASE, HOST);
const enc = new TextEncoder();
const b64 = (text: string, pad: number) => Buffer.concat([Buffer.alloc(pad, 0x41), Buffer.from(text)]).toString("base64");
/** Pushes the parts through a scanner and returns what left and whether it was cut (a throw at the end is a cut). Like the server, nothing of a chunk that hit is written. */
function run(scanner: { push(b: Uint8Array): { bytes: Buffer; hit: boolean }; finish(): Buffer }, parts: string[]): { out: string; cut: boolean } {
  let out = "";
  try {
    for (const part of parts) { const r = scanner.push(enc.encode(part)); if (r.hit) return { out, cut: true }; out += r.bytes.toString("utf8"); }
    out += scanner.finish().toString("utf8");
  } catch { return { out, cut: true }; }
  return { out, cut: false };
}
const sse = (...texts: string[]) => texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
const answer = (route: { answerEcho(): readonly string[] }, streaming: boolean) => AnswerScanner.forAnswer(KEY, ["task", "token", "0123456789"].join("-"), route, streaming);
const route = { answerEcho: () => NEEDLES };

describe("the raw scan: any case, any base64 alignment", () => {
  it.each(["HTTPS://Llm.Example.com/v1", "Llm.Example.COM", "lLm.eXaMpLe.CoM", "https://LLM.example.com"])("%s is cut", (written) => {
    const result = run(new SecretScanner([KEY], NEEDLES), [`see ${written} now`]);
    expect(result.cut).toBe(true); expect(result.out.toLowerCase()).not.toContain("example");
  });
  it.each([0, 1, 2])("the address in base64 after %i bytes of other text is cut (every alignment, base URL and host)", (pad) => {
    for (const secret of [BASE, HOST]) {
      const written = b64(secret, pad);
      const result = run(new SecretScanner([KEY], NEEDLES), [`x${written}y`]);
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
    expect(run(new SecretScanner([KEY], NEEDLES), ["docs at https://docs.other-site.org/v1 and example.com"]).cut).toBe(false);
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
    const plain = run(AnswerScanner.forAnswer(KEY, undefined, {}, true), ["a", "bc"]);
    expect(plain).toEqual({ out: "abc", cut: false });
    expect(run(AnswerScanner.forAnswer(KEY, undefined, {}, true), [`x ${KEY} y`]).cut).toBe(true);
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

describe("the hold answer says which rows' answers this gateway scans (an older gateway does not say so)", () => {
  it("a stage hold answers answerScan: [\"endpoint\"] beside the scope", async () => {
    const { InMemoryMeter } = await import("../../packages/model-gateway/src/meter.js");
    const { FixedCapsSource } = await import("../../packages/model-gateway/src/caps.js");
    const { EVAL_HOLD_PATH, ANSWER_SCAN_ROWS, InMemoryEvalStageStore, ProductEvalStages } = await import("../../packages/model-gateway/src/product-eval.js");
    const { handleGateway } = await import("../../packages/model-gateway/src/server.js");
    const { MemorySink } = await import("./model-gateway-fixture.js");
    const { change, cid, geminiKey, maintainer, pid, productGateway, storeKit } = await import("./model-gateway-product-fixture.js");
    const kit = storeKit();
    await kit.store.connect({ ...change(pid, 0, maintainer), sourceId: "src_gem", provider: "gemini", key: geminiKey() });
    const agent = new InMemoryMeter(() => now); const product = new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agent, combinedCompanyRow: false });
    const approval = { selection: "s", inputsDigest: "d".repeat(64), maxCalls: 400, maxCostMicros: 4_000_000, approver: { personId: "p1", provider: "github" } };
    const stages = new ProductEvalStages({ approvals: { current: async () => approval, roleOf: async () => "maintainer" }, now: () => now, store: new InMemoryEvalStageStore() });
    const g = await productGateway({ kit, connect: false, evalStages: stages, productMeter: product, overrides: { meter: agent }, companyCaps: new FixedCapsSource({ task: 1e9, projectMonth: 1e9, companyMonth: 1e9 }) });
    const grant = { company: cid, project: pid, selection: "s", role: "maintainer", inputsDigest: "d".repeat(64), provider: "customer", connected: true, maxCalls: 400, maxCostMicros: 4_000_000 };
    const sink = new MemorySink();
    await handleGateway(g.deps, { method: "POST", url: EVAL_HOLD_PATH, headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield Buffer.from(JSON.stringify({ grant, calls: 10, costMicros: 4_000_000 })); })() }, sink);
    expect(sink.status, sink.text()).toBe(200);
    expect(JSON.parse(sink.text())).toMatchObject({ calls: 10, costMicros: 4_000_000, answerScan: ["endpoint"] });
    expect([...ANSWER_SCAN_ROWS]).toEqual(["endpoint"]);
  });
});

// ---- AI-STORES V3-4 round 4 (Opus review should-fix 1, 2, 3) ----------------------------------------------------------------------------------------------------------------------
const TOKEN = ["task", "token", "0123456789"].join("-");
const delta = (t: string, sep: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}${sep}`;
const filler = " ".repeat(150);

describe("round 4 (1): the stream is read as SSE in every framing the spec allows, and anything that is not SSE is cut", () => {
  it.each([["\\r\\r", "\r\r"], ["\\r\\n\\r\\n", "\r\n\r\n"], ["\\n\\n", "\n\n"], ["\\n\\r\\n", "\n\r\n"], ["\\r\\n\\n", "\r\n\n"]])("an address split across delta events separated by %s is cut, and no part of it was written", (_name, sep) => {
    const result = run(answer(route, true), [delta("it is at llm.exam", sep), delta("ple.com", sep), delta(filler, sep)]);
    expect(result.cut).toBe(true);
    expect(result.out).not.toContain("exam"); expect(result.out).not.toContain("llm");
  });
  it("one event's JSON written over two data: lines (SSE joins them with a newline) is read as one payload", () => {
    const json = JSON.stringify({ choices: [{ delta: { content: "at llm.exam" } }] });
    const split = `data: ${json.slice(0, 20)}\ndata: ${json.slice(20)}\n\n`;
    const result = run(answer(route, true), [split, delta("ple.com", "\n\n"), delta(filler, "\n\n")]);
    expect(result.cut).toBe(true); expect(result.out).not.toContain("exam");
  });
  it("a \\u escape in a streamed value that is not a text key (a model name, an id, a key) is decoded and compared", () => {
    for (const key of ["model", "id", "system_fingerprint"]) {
      const frame = `data: {"${key}":"\\u006cl\\u006d.example.com","choices":[]}\n\n`;
      expect(run(answer(route, true), [frame, delta("x", "\n\n")]).cut, key).toBe(true);
    }
    const nested = `data: {"usage":{"note":["a",{"b":"https://LLM.EXAMPLE.COM/v1"}]}}\n\n`;
    expect(run(answer(route, true), [nested]).cut).toBe(true);
  });
  it("a stream request answered with a plain JSON body (no SSE framing) is cut before anything is written, even without the address in it", () => {
    for (const body of [JSON.stringify({ x: "llm.example.com" }), JSON.stringify({ choices: [{ message: { content: "hello" } }] }), JSON.stringify({ a: 1 }, null, 2)]) {
      const result = run(answer(route, true), [body]);
      expect(result.cut, body).toBe(true); expect(result.out, body).toBe("");
    }
  });
  it("a data: payload that is not JSON, and an unknown field, cut the stream; a comment line and a keepalive event do not", () => {
    expect(run(answer(route, true), ["data: hello there\n\n"]).cut).toBe(true);
    expect(run(answer(route, true), ["bogus: 1\ndata: {}\n\n"]).cut).toBe(true);
    const fine = [": keepalive\n\n", "event: ping\ndata: {}\n\n", delta("hi", "\n\n"), "data: [DONE]\n\n"];
    expect(run(answer(route, true), fine)).toEqual({ out: fine.join(""), cut: false });
  });
  it("an id or event line carrying the address is cut", () => {
    expect(run(answer(route, true), ["id: llm.example.com\ndata: {}\n\n"]).cut).toBe(true);
    expect(run(answer(route, true), ["event: HTTPS://llm.example.com/v1\ndata: {}\n\n"]).cut).toBe(true);
  });
  it("a separator split across two chunks still frames the events (\\r then \\n)", () => {
    const frames = [delta("hello", "\r\n"), "\r\n", delta("world", "\n\n")];
    expect(run(answer(route, true), [frames[0]!, "\r", "\n", frames[2]!])).toEqual({ out: frames[0]! + "\r\n" + frames[2]!, cut: false });
  });
  it("a long stream with no separator costs about one pass, not one pass per chunk", () => {
    // Counted, not timed: the work the event-end search does (characters it is handed to look through), which a slow or busy CI machine cannot change.
    // A search that starts again from the front for every chunk looks through about half of 512 x 4 MiB; one that resumes where it stopped, about 4 MiB.
    const scanner = answer(route, true);
    const chunk = enc.encode("x".repeat(8_192));
    const chunks = 512;
    const original = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec")?.value as (this: RegExp, input: string) => RegExpExecArray | null;
    const exec = (re: RegExp, input: string): RegExpExecArray | null => original.call(re, input);
    let looked = 0;
    const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input: string) {
      if (this.global && this.source.includes("\\r\\n")) looked += Math.max(0, input.length - this.lastIndex);
      return exec(this, input);
    });
    try {
      for (let i = 0; i < chunks; i++) if (scanner.push(chunk).hit) break;
    } finally { spy.mockRestore(); }
    expect(looked).toBeGreaterThan(0);
    expect(looked).toBeLessThanOrEqual(2 * chunks * chunk.length);
  });
});

describe("round 4 (2): the key and the task token are compared in the text too", () => {
  it("the key split across two stream events is cut, and so is the task token", () => {
    for (const secret of [KEY, TOKEN]) {
      const half = Math.floor(secret.length / 2);
      const result = run(answer(route, true), [delta(`here ${secret.slice(0, half)}`, "\n\n"), delta(secret.slice(half), "\n\n"), delta(filler, "\n\n")]);
      expect(result.cut, secret).toBe(true); expect(result.out).not.toContain(secret.slice(0, 8));
    }
  });
  it("the key written as \\u escapes in a whole answer, or in a streamed non-text value, is cut", () => {
    const escaped = [...KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    expect(run(answer(route, false), [`{"choices":[{"message":{"content":"${escaped}"}}]}`]).cut).toBe(true);
    expect(run(answer(route, true), [`data: {"id":"${escaped}"}\n\n`]).cut).toBe(true);
  });
  it("a route with no address (the ordinary routes) is unchanged: bytes pass whole and only a contiguous key is cut", () => {
    const plain = { answerEcho: () => [] as string[] };
    expect(run(answer(plain, true), ["not sse at all, {\"x\":1}"])).toEqual({ out: "not sse at all, {\"x\":1}", cut: false });
    expect(run(answer(plain, false), [`{"note":"${KEY}"}`]).cut).toBe(true);
  });
});

describe("round 4 (3): the host in its other normal forms", () => {
  it("a base URL whose host has a trailing dot yields the host without it, so an answer with the plain name is cut", () => {
    const needles = addressEchoNeedles("https://llm.example.com./v1", "llm.example.com.");
    expect(needles).toContain("llm.example.com"); expect(needles).toContain("https://llm.example.com");
    const dotted = { answerEcho: () => needles };
    for (const echo of ["llm.example.com", "LLM.Example.COM.", "https://llm.example.com/v1", "llm.example.com:443"]) expect(run(answer(dotted, false), [JSON.stringify({ note: echo })]).cut, echo).toBe(true);
    expect(run(answer(dotted, true), [delta("at llm.exam", "\n\n"), delta("ple.com.", "\n\n"), delta(filler, "\n\n")]).cut).toBe(true);
  });
  it("an internationalised host is matched in its Unicode and its punycode form", () => {
    const needles = addressEchoNeedles("https://bücher.example/v1", "xn--bcher-kva.example");
    expect(needles).toEqual(expect.arrayContaining(["bücher.example", "xn--bcher-kva.example"]));
    const idn = { answerEcho: () => needles };
    for (const echo of ["Bücher.Example", "xn--bcher-kva.example"]) expect(run(answer(idn, false), [JSON.stringify({ note: echo })]).cut, echo).toBe(true);
  });
  it("the saved base URL with its trailing slash and the bare origin are both needles; a clean answer is not cut", () => {
    const needles = addressEchoNeedles("https://llm.example.com/v1/", "llm.example.com");
    expect(needles).toEqual(expect.arrayContaining(["https://llm.example.com/v1/", "https://llm.example.com/v1", "https://llm.example.com", "llm.example.com"]));
    expect(run(answer({ answerEcho: () => needles }, false), [JSON.stringify({ note: "nothing here" })]).cut).toBe(false);
  });
});
