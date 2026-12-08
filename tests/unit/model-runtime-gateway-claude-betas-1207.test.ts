// CLAUDE-BETA-1207: every Claude 5.5 / Fable agent call through the model gateway was refused with 400 invalid_request before it reached Bedrock.
// Pi 1.5.2 marks those catalog rows `supportsMidConvoEffort`, and for them it sends the betas `mid-conversation-output-config-2026-07-01` and `thinking-binding-controls-2026-08-01`,
// role:"system" output_config messages and `thinking.block_binding`. The gateway guard (model-gateway guard.ts ALLOWED_BETAS) refuses any other beta, and Bedrock does not take them.
// This test builds the REAL Pi request (headers and body, captured at fetch) for every catalog Claude model that sets the flag, on every route that reaches the gateway, and runs it through the REAL guardRequest.
import { describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { InvocationModelRoute } from "@agentx/contracts";
import { catalogModel, catalogModelIds } from "../../packages/model-runtime/src/catalog.js";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { gatewayAnthropicCompat, requestCompat } from "../../packages/model-runtime/src/transport.js";
import { ALLOWED_BETAS, guardRequest } from "../../packages/model-gateway/src/guard.js";

const NAMED = ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5", "claude-fable-5-1", "claude-fable-5-2"];
const BETAS_PI_ADDS = ["mid-conversation-output-config-2026-07-01", "thinking-binding-controls-2026-08-01"];

const managedEffort = (compat: unknown): boolean => (compat as { supportsMidConvoEffort?: unknown } | undefined)?.supportsMidConvoEffort === true;
/** Every Anthropic-format catalog row that makes Pi manage effort per turn: the five named models, plus whatever else the installed Pi lists (claude-opus-5, the OpenRouter copies). */
const ANTHROPIC_ROWS = catalogModelIds("anthropic").filter((id) => managedEffort(catalogModel({ provider: "anthropic", modelId: id })?.compat));
const OPENROUTER_ROWS = catalogModelIds("openrouter").filter((id) => /claude/u.test(id) && managedEffort(catalogModel({ provider: "openrouter", modelId: id })?.compat));

const sse = (model: string) => new Response([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });

const TOOL = { name: "read_file", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const fresh: Context = { systemPrompt: "You are a coding agent.", messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const toolTurn = (alias: string): Context => ({
  systemPrompt: "You are a coding agent.",
  tools: [TOOL],
  messages: [
    { role: "user", content: "Read README.md", timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "toolu_1", name: "read_file", arguments: { path: "README.md" } }], api: "anthropic-messages", provider: "rovara-route", model: alias, usage, stopReason: "toolUse", timestamp: 2, providerThinkingLevel: "high" } as never,
    { role: "toolResult", toolCallId: "toolu_1", toolName: "read_file", content: [{ type: "text", text: "# Hello" }], isError: false, timestamp: 3 },
  ],
});
type Level = "minimal" | "low" | "medium" | "high" | undefined;
const LEVELS: Level[] = [undefined, "minimal", "low", "medium", "high"];

interface Sent { headers: Record<string, string>; body: Record<string, unknown> }
/** The request Pi sends for a route when a step asks for `level`: the headers and body at the transport, as the gateway would receive them. */
async function sent(route: InvocationModelRoute, context: Context, level: Level): Promise<Sent> {
  const calls: Sent[] = [];
  const transport = vi.fn(async (_input: unknown, init?: RequestInit) => {
    calls.push({ headers: Object.fromEntries([...new Headers(init?.headers).entries()]), body: JSON.parse(init?.body as string) as Record<string, unknown> });
    return sse(route.alias);
  }) as unknown as typeof fetch;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: route.alias }, { fetch: transport, onUsage: () => undefined, proxy: { baseUrl: "https://gateway.example", apiKey: "task-key", route } });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", route.alias)!, context, level === undefined ? {} : { reasoning: level });
  expect(message.stopReason, message.errorMessage).toBe("stop");
  return calls[0]!;
}
/** The gateway's own guard on that request, with the route's alias as the token's one model. */
const guarded = (request: Sent, alias: string) => guardRequest(Buffer.from(JSON.stringify(request.body)), request.headers, [alias], { maxOutputTokens: () => 1_000_000 });
const betasOf = (request: Sent): string[] => (request.headers["anthropic-beta"] ?? "").split(",").map((flag) => flag.trim()).filter((flag) => flag !== "");

describe("the catalog rows this fix is about", () => {
  it("includes the five Claude 5.5 and Fable models Pi marks as managing effort per turn", () => {
    for (const name of NAMED) expect(ANTHROPIC_ROWS, name).toContain(name);
  });
});

describe("a Claude model that Pi marks supportsMidConvoEffort, sent to the model gateway", () => {
  const routes: Array<[string, InvocationModelRoute]> = [
    ...ANTHROPIC_ROWS.map((id): [string, InvocationModelRoute] => [`${id} (engine name, Rovara's AI or a company's Bedrock or Anthropic key)`, { alias: id, api: "anthropic-messages", catalog: id }]),
    ...OPENROUTER_ROWS.map((id): [string, InvocationModelRoute] => [`${id} (OpenRouter name, with the connection's identity)`, { alias: id, api: "anthropic-messages", catalog: id, identity: { provider: "openrouter", sourceId: "source-1", connectionRevision: "rev-1", modelId: id } }]),
  ];

  for (const [label, route] of routes) {
    it(`${label}: the real request passes the real guard, at every effort level, with and without tools`, async () => {
      for (const level of LEVELS) {
        for (const context of [fresh, toolTurn(route.alias)]) {
          const request = await sent(route, context, level);
          const result = guarded(request, route.alias);
          expect(result.ok, `${route.alias} at ${level ?? "default"}: betas ${JSON.stringify(betasOf(request))} fields ${Object.keys(request.body).join(",")}`).toBe(true);
          // Every flag it sends is one the guard allows, and neither of Pi's managed-effort flags is among them.
          for (const flag of betasOf(request)) expect(ALLOWED_BETAS.has(flag), flag).toBe(true);
          for (const flag of BETAS_PI_ADDS) expect(betasOf(request)).not.toContain(flag);
        }
      }
    });
  }
});

describe("the effort a step asks for still reaches the request, in its ordinary form", () => {
  for (const name of NAMED) {
    it(`${name}: adaptive thinking with output_config.effort at the step's level, and no managed-effort fields`, async () => {
      const route: InvocationModelRoute = { alias: name, api: "anthropic-messages", catalog: name };
      for (const [level, effort] of [["low", "low"], ["medium", "medium"], ["high", "high"]] as const) {
        const { body } = await sent(route, toolTurn(name), level);
        expect(body.thinking, `${name} ${level}`).toMatchObject({ type: "adaptive" });
        expect(body.thinking, `${name} ${level}`).not.toHaveProperty("block_binding");
        expect(body.output_config, `${name} ${level}`).toEqual({ effort });
        // No role:"system" effort marker rides in the messages, and nothing else the guard does not know.
        for (const message of body.messages as Array<{ role: string; output_config?: unknown }>) {
          expect(message.role).not.toBe("system");
          expect(message).not.toHaveProperty("output_config");
        }
      }
    });
  }
});

describe("temperature (the action classifier asks for 0)", () => {
  for (const name of ANTHROPIC_ROWS) {
    it(`${name}: a temperature asked for is not sent, as when Pi managed its effort`, async () => {
      const route: InvocationModelRoute = { alias: name, api: "anthropic-messages", catalog: name };
      const calls: Sent[] = [];
      const transport = vi.fn(async (_input: unknown, init?: RequestInit) => { calls.push({ headers: {}, body: JSON.parse(init?.body as string) as Record<string, unknown> }); return sse(name); }) as unknown as typeof fetch;
      const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: name }, { fetch: transport, onUsage: () => undefined, proxy: { baseUrl: "https://gateway.example", apiKey: "task-key", route } });
      const message = await runtime.completeSimple(runtime.getModel("rovara-route", name)!, fresh, { temperature: 0 });
      expect(message.stopReason, message.errorMessage).toBe("stop");
      expect(calls[0]!.body).not.toHaveProperty("temperature");
    });
  }
});

describe("the compat rules", () => {
  it("a gateway Anthropic route has managed effort off, whatever the catalog row says, and keeps the shared rules of requestCompat", () => {
    for (const row of [undefined, { supportsMidConvoEffort: true, allowedFallbackModels: [{ provider: "anthropic", model: "x", cost: {} }] }, { supportsMidConvoEffort: false }]) {
      expect(gatewayAnthropicCompat(row)).toMatchObject({ supportsMidConvoEffort: false, supportsMidConvoSystemMessages: false, supportsMessageThreads: false });
      expect(gatewayAnthropicCompat(row)).not.toHaveProperty("allowedFallbackModels");
    }
  });

  it("a direct Anthropic key (not behind the gateway guard) keeps the catalog's managed effort, unchanged", () => {
    const row = catalogModel({ provider: "anthropic", modelId: "claude-sonnet-5-5" })?.compat;
    expect(requestCompat("anthropic", row)).toMatchObject({ supportsMidConvoEffort: true, supportsMidConvoSystemMessages: false, supportsMessageThreads: false });
  });
});
