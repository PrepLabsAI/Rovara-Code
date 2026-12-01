// PRODUCT-AI S3: the worker's product egress for the three plain-token rows (OpenAI with Chat and Responses, OpenRouter, Anthropic). The sandbox's SDK sends a DUMMY key; this egress removes every credential header, adds the task
// token as `x-api-key`, forwards only the row's own exact paths and queries to the gateway's product route, scans the answer for the token, makes ONE attempt and never follows a redirect. No network: an injected fetch.
import { describe, expect, it } from "vitest";
import { MODEL_EGRESS_OVERRUN_SENTENCE, PRODUCT_PLAIN_ROWS, type ModelEgressEvent, type ModelEgressFrame, type ModelEgressScope, type ProductPlainRow } from "@agentx/contracts";
import { createProductGatewayEgress } from "../../packages/worker/src/product-gateway-egress.js";

const GATEWAY = "https://gateway.example.test";
const TOKEN = "task-token-abcdefghijklmnop";
const DUMMY = "dummy-product-key-123456";
const scope = Object.freeze({}) as unknown as ModelEgressScope;
const enc = new TextEncoder();
const PATH: Record<ProductPlainRow, string> = { openai: "/v1/chat/completions", openrouter: "/v1/chat/completions", anthropic: "/v1/messages" };
const GATEWAY_PATH: Record<ProductPlainRow, string> = { openai: "/v1/product/openai/v1/chat/completions", openrouter: "/v1/product/openrouter/api/v1/chat/completions", anthropic: "/v1/product/anthropic/v1/messages" };
const frame = (row: ProductPlainRow, over: Partial<ModelEgressFrame> = {}): ModelEgressFrame => ({
  row, method: "POST", path: PATH[row], query: "",
  headers: [
    ["content-type", "application/json"], ["accept", "application/json"], ["authorization", `Bearer ${DUMMY}`], ["x-api-key", DUMMY], ["api-key", DUMMY], ["cookie", "c=1"], ["openai-organization", "org-x"],
    ["openai-beta", "assistants=v2"], ["anthropic-version", "2023-06-01"], ["anthropic-beta", "tools-2024"], ["x-rovara-eval-scope", "forged"], ["x-goog-api-key", DUMMY], ["x-stainless-os", "mac"], ["proxy-authorization", "x"],
  ],
  body: enc.encode("{\"model\":\"m\"}"), ...over,
});
interface Sent { url: string; method: string; headers: Record<string, string>; body: string; redirect: string | undefined }
function gateway(answer: (sent: Sent) => Response | Promise<Response> = () => new Response("{\"id\":\"x\"}", { status: 200, headers: { "content-type": "application/json", "set-cookie": "a=b" } })) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const s: Sent = { url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, method: init?.method ?? "GET", headers, body: init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "", redirect: init?.redirect };
    sent.push(s);
    return answer(s);
  }) as typeof fetch;
  return { sent, fetchImpl };
}
async function run(row: ProductPlainRow, g: ReturnType<typeof gateway>, f: ModelEgressFrame = frame(row), over: { family?: ProductPlainRow; token?: string } = {}): Promise<ModelEgressEvent[]> {
  const egress = createProductGatewayEgress({ gatewayUrl: GATEWAY, family: over.family ?? row, tokenSource: async () => over.token ?? TOKEN, fetch: g.fetchImpl });
  const out: ModelEgressEvent[] = [];
  for await (const e of egress.forward(scope, f)) out.push(e);
  return out;
}
const settle = (list: ModelEgressEvent[]) => list[list.length - 1] as Extract<ModelEgressEvent, { kind: "settle" }>;
const head = (list: ModelEgressEvent[]) => list.find((e): e is Extract<ModelEgressEvent, { kind: "head" }> => e.kind === "head")!;
const text = (list: ModelEgressEvent[]) => new TextDecoder().decode(Buffer.concat(list.filter((e): e is Extract<ModelEgressEvent, { kind: "chunk" }> => e.kind === "chunk").map(e => e.bytes)));
const errorAnswer = (status: number, type: string, message = "x", headers: Record<string, string> = {}) => () => new Response(JSON.stringify({ error: { type, message } }), { status, headers: { "content-type": "application/json", ...headers } });

describe.each(PRODUCT_PLAIN_ROWS)("the %s row: what leaves", (row) => {
  it("goes to the gateway's product path with the task token and only the family's allow-listed headers", async () => {
    const g = gateway();
    const out = await run(row, g);
    expect(g.sent).toHaveLength(1);
    const [s] = g.sent;
    expect(s!.url).toBe(`${GATEWAY}${GATEWAY_PATH[row]}`);
    expect(s!.method).toBe("POST"); expect(s!.redirect).toBe("error");
    const allowed = row === "anthropic" ? { "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2024" } : { "openai-beta": "assistants=v2" };
    expect(s!.headers).toEqual({ "content-type": "application/json", accept: "application/json", ...allowed, "x-api-key": TOKEN });
    expect(s!.body).toBe("{\"model\":\"m\"}");
    expect(settle(out)).toMatchObject({ status: 200, class: "ok", costMicros: 0 });
    // the provider's own cookie never reaches the sandbox
    expect(head(out).headers.map(([n]) => n.toLowerCase())).not.toContain("set-cookie");
  });
  it("removes every credential the sandbox's SDK sent: its dummy key is in no header the gateway sees, and no scope header leaves", async () => {
    const g = gateway();
    await run(row, g);
    const [s] = g.sent;
    expect(Object.values(s!.headers).filter(v => v.includes(DUMMY))).toEqual([]);
    for (const name of ["authorization", "api-key", "cookie", "openai-organization", "x-rovara-eval-scope", "x-goog-api-key", "proxy-authorization", "x-stainless-os"]) expect(s!.headers[name]).toBeUndefined();
    expect(s!.headers["x-api-key"]).toBe(TOKEN);
  });
  it("refuses a frame that names another row, before any request", async () => {
    for (const other of PRODUCT_PLAIN_ROWS.filter(r => r !== row)) {
      const g = gateway();
      const out = await run(row, g, frame(other, { path: PATH[row] }));
      expect(g.sent).toEqual([]);
      expect(settle(out)).toMatchObject({ class: "refused", refusal: "not_allowed", costMicros: 0 });
    }
  });
  it("refuses a path, a method or a query that is not the row's own, before any request", async () => {
    const bad = [
      frame(row, { path: "/v1/embeddings" }), frame(row, { path: `${PATH[row]}/` }), frame(row, { path: `/x${PATH[row]}` }), frame(row, { path: PATH[row].replace("/v1/", "/v1/../") }), frame(row, { path: `${PATH[row]}%2f..` }),
      frame(row, { method: "GET" }), frame(row, { method: "CONNECT" }), frame(row, { query: "key=abc" }), frame(row, { query: "api-key=abc" }), frame(row, { query: "beta=false" }), frame(row, { query: "a=1&beta=true" }),
    ];
    for (const f of bad) {
      const g = gateway();
      const out = await run(row, g, f);
      expect(g.sent, `${f.method} ${f.path}?${f.query}`).toEqual([]);
      expect(settle(out).refusal).toBeDefined();
    }
  });
  it("refuses a frame that does not parse, and a missing or short token, before any request", async () => {
    const g = gateway();
    expect(settle(await run(row, g, { ...frame(row), extra: 1 } as unknown as ModelEgressFrame)).refusal).toBe("bad_request");
    expect(settle(await run(row, g, frame(row), { token: "short" })).refusal).toBe("not_allowed");
    expect(g.sent).toEqual([]);
  });
  it("makes ONE attempt: a transport fault is one fixed answer, never retried or quoted", async () => {
    let calls = 0;
    const g = gateway(() => { calls++; throw new Error(`boom ${TOKEN}`); });
    const out = await run(row, g);
    expect(calls).toBe(1);
    expect(settle(out)).toMatchObject({ class: "provider_error", costMicros: 0 });
    expect(text(out)).not.toContain(TOKEN); expect(text(out)).not.toContain("boom");
    expect(head(out).status).toBe(502);
  });
  it("never follows a redirect (the transport is asked to fail on one) and a redirect answer is a fixed fault", async () => {
    const g = gateway(() => new Response("", { status: 302, headers: { location: "https://elsewhere.example/" } }));
    const out = await run(row, g);
    expect(g.sent[0]!.redirect).toBe("error");
    expect(text(out)).not.toContain("elsewhere");
    expect(settle(out).class).toBe("provider_error");
  });
});

describe("the answer's echo scan", () => {
  it.each(PRODUCT_PLAIN_ROWS)("%s: an answer that carries the task token is cut, never handed on (also across two chunks)", async (row) => {
    const split = (body: string) => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(body.slice(0, 12))); c.enqueue(enc.encode(body.slice(12))); c.close(); } }), { status: 200, headers: { "content-type": "application/json" } });
    const whole = await run(row, gateway(() => new Response(`{"echo":"${TOKEN}"}`, { status: 200 })));
    expect(text(whole)).not.toContain(TOKEN); expect(settle(whole).class).toBe("provider_error");
    const cut = await run(row, gateway(() => split(`{"echo":"${TOKEN}"}`)));
    expect(text(cut)).not.toContain(TOKEN); expect(settle(cut).class).toBe("provider_error");
    const clean = await run(row, gateway(() => split(`{"echo":"fine"}`)));
    expect(text(clean)).toBe(`{"echo":"fine"}`); expect(settle(clean).class).toBe("ok");
  });
});

describe("the gateway's refusals become the fixed Rovara answers in the row's own error shape", () => {
  const table: Array<[number, string, string, string]> = [
    [422, "budget_exceeded", "cap", "cap"], [429, "busy", "cap", "cap"], [429, "budget_held", "rate_limit", "rate_limit"], [502, "product_key_refused", "key_refused", "key_refused"],
    [429, "provider_limited", "rate_limit", "rate_limit"], [429, "provider_quota", "quota", "quota"], [429, "provider_overloaded", "overloaded", "overloaded"], [404, "not_set_up", "not_found", "refused"],
    [400, "invalid_request", "bad_request", "refused"], [400, "provider_refused", "bad_request", "refused"], [413, "request_too_large", "too_large", "refused"], [401, "authentication_error", "not_allowed", "refused"], [403, "task_ended", "not_allowed", "refused"],
  ];
  it.each(PRODUCT_PLAIN_ROWS.flatMap(row => table.map(([status, type, word, cls]) => [row, status, type, word, cls] as const)))("%s: %i %s is %s", async (row, status, type, word, cls) => {
    const out = await run(row, gateway(errorAnswer(status, type, "the provider said: secret words")));
    expect(settle(out)).toMatchObject({ class: cls, refusal: word, costMicros: 0 });
    expect(head(out).headers).toContainEqual(["x-rovara-refusal", word]);
    // the gateway's words are never echoed; the family's own fixed sentence is
    expect(text(out)).not.toContain("secret words");
    const body = JSON.parse(text(out)) as { type?: string; error?: { message?: string } };
    expect(typeof body.error?.message).toBe("string");
    if (row === "anthropic") expect(body.type).toBe("error"); else expect(body.type).toBeUndefined();
  });
  it("the over-by-one-call overrun and a retry-after are carried; a number-less or unknown type is a fixed unreachable answer", async () => {
    const over = await run("openai", gateway(errorAnswer(422, "budget_exceeded", "budget exceeded by one call")));
    expect(text(over)).toContain(MODEL_EGRESS_OVERRUN_SENTENCE); expect(settle(over).refusal).toBe("cap");
    // the settle carries the overrun, so a stage stops at once (round 2); an ordinary cap refusal does not
    expect(settle(over).overrun).toBe(true);
    expect(settle(await run("openai", gateway(errorAnswer(422, "budget_exceeded", "Product AI budget has been exceeded! x")))).overrun).toBeUndefined();
    const retry = await run("anthropic", gateway(errorAnswer(429, "busy", "x", { "retry-after": "7" })));
    expect(head(retry).headers).toContainEqual(["retry-after", "7"]);
    const odd = await run("openrouter", gateway(errorAnswer(500, "something_new")));
    expect(settle(odd)).toMatchObject({ class: "provider_error", costMicros: 0 }); expect(head(odd).status).toBe(500);
  });
});
