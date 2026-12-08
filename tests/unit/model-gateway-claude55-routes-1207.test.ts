// CLAUDE55-ROUTES-1207: the strict-tool limits (20 tools, 24 optional parameters, 16 union-typed parameters over all strict tools of a request) hold on the Messages API as they do on Bedrock
// (Anthropic docs, "Structured outputs", "Schema complexity limits": they apply to every request with `strict: true`). #1967 kept Rovara's AI and a company's own Bedrock inside them; the
// company's own Anthropic key was sent the tools as they came, and the API's 400 reached Pi as this gateway's 502 provider_error, which Pi's own retry without strict (it reads a 400) never sees.
// This holds the Anthropic-key routes (the install's key, and a company's own through its saved choice), and that a request needing no change goes out byte for byte.
import { describe, expect, it } from "vitest";
import type { ProviderRequest } from "../../packages/model-gateway/src/provider.js";
import { anthropicKeyCall } from "../../packages/model-gateway/src/rovara-ai-call.js";
import type { RouteCall } from "../../packages/model-gateway/src/server.js";
import { safeTool, strictSafeTool, strictWireTool, unionTools } from "../support/bedrock-union-tools.js";
import { answer, call, requestBody, setup } from "./model-gateway-fixture.js";

const betaTools = () => [strictWireTool("submit_plan", 22), strictWireTool("submit_review", 22), ...unionTools(2)];
const wanted = () => [strictSafeTool("submit_plan", 22, false), strictSafeTool("submit_review", 22, false), safeTool(0), safeTool(1)];
const bodyOf = (request: ProviderRequest) => JSON.parse(Buffer.from(request.body).toString("utf8")) as { tools?: unknown; messages: unknown; max_tokens: unknown; model: string };

describe("the install's own Anthropic key (the agent route with no company keys)", () => {
  it("the beta request (strict answer tools with 44 unions) is sent within the strict limits: no union, one tool no longer strict, messages unchanged", async () => {
    const sent: ProviderRequest[] = [];
    const g = setup({ transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; } });
    expect((await call(g.deps, { ...requestBody, tools: betaTools() })).status).toBe(200);
    expect(bodyOf(sent[0]!).tools).toEqual(wanted());
    expect(bodyOf(sent[0]!).messages).toEqual(requestBody.messages);
    expect(bodyOf(sent[0]!).max_tokens).toBe(requestBody.max_tokens);
  });

  it("tools that already fit are sent byte for byte as the guard forwarded them (a prompt cache is not disturbed)", async () => {
    const sent: ProviderRequest[] = [];
    const g = setup({ transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; } });
    const fits = [strictSafeTool("submit_plan", 3), safeTool(0)];
    expect((await call(g.deps, { ...requestBody, tools: fits })).status).toBe(200);
    expect(bodyOf(sent[0]!).tools).toEqual(fits);
    expect(Buffer.from(sent[0]!.body).toString("utf8")).toBe(JSON.stringify({ ...requestBody, tools: fits }));
  });

  // The Messages API takes nullable types and Pi's strict form within the limits as they are: a request under the limits is never reshaped (a vendor tool's required-and-nullable
  // field stays required, so the model can still send null where the server wants it), only one past them.
  for (const [label, tools] of [
    ["vendor tools with nullable fields and no strict tool", unionTools(2)],
    ["a strict answer tool as Pi sends it, within the limits, beside nullable vendor tools", [strictWireTool("submit_plan", 5), ...unionTools(2)]],
  ] as const) {
    it(`${label} are sent byte for byte`, async () => {
      const sent: ProviderRequest[] = [];
      const g = setup({ transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; } });
      expect((await call(g.deps, { ...requestBody, tools })).status).toBe(200);
      expect(Buffer.from(sent[0]!.body).toString("utf8")).toBe(JSON.stringify({ ...requestBody, tools }));
    });
  }

  it("a request with no tools is sent as it came", async () => {
    const sent: ProviderRequest[] = [];
    const g = setup({ transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; } });
    expect((await call(g.deps, requestBody)).status).toBe(200);
    expect(Buffer.from(sent[0]!.body).toString("utf8")).toBe(JSON.stringify(requestBody));
  });
});

describe("anthropicKeyCall", () => {
  const checked = (body: unknown): RouteCall => ({ ok: true, hasTools: true, inputBounded: true, usesPromptCache: false, model: "m", maxTokens: 10, streaming: true, bytes: Buffer.from(JSON.stringify(body)), headers: {} });
  it("rewrites only the tools, keeps every other field and its order, and returns the same call when nothing changes", () => {
    const body = { model: "m", system: "s", messages: [{ role: "user", content: "x" }], tools: betaTools(), max_tokens: 10, stream: true };
    const out = anthropicKeyCall(checked(body));
    const parsed = JSON.parse(out.bytes.toString("utf8")) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(Object.keys(body));
    expect(parsed.tools).toEqual(wanted());
    const plain = checked({ ...body, tools: [safeTool(0)] });
    expect(anthropicKeyCall(plain)).toBe(plain);
  });
  it("leaves an unreadable body to the route's own checks", () => {
    const odd = { ...checked({}), bytes: Buffer.from("not json") };
    expect(anthropicKeyCall(odd)).toBe(odd);
  });
});
