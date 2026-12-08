// CLAUDE55-ROUTES-1207: the two Claude 5.5 request failures fixed on 2026-12-07 (strict tools past the API's limits; a thinking block bound to another prompt or tool list) were fixed for some routes only. This holds
// what the runtime sends on the routes the gateway fix does not touch: the company's own Anthropic key called DIRECT (a self-managed install: no gateway), and the models that are not Claude on the gateway route.
//   - Direct, strict tools: Pi sends them strict, the API answers 400 invalid_request_error with its limit words, and Pi sends the request once more without strict. Nothing in between turns the 400 into a 502.
//   - Direct, thinking: the direct runtime keeps Pi's managed effort, so Pi asks the API itself to drop a mismatched block (`thinking.block_binding`); the runtime does not need to (thinking-binding.ts is for the gateway).
//   - A model that is not Claude on the gateway route is never sent a strict tool (Pi's catalog row for it does not say `supportsStrictTools`), so the limits cannot be reached there.
import { describe, expect, it } from "vitest";
import type { InvocationModelRoute } from "@agentx/contracts";
import type { Context, TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ROUTE_PROVIDER, catalogModelIds } from "../../packages/model-runtime/src/catalog.js";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { anthropicSse, fakeFetch, jsonError } from "../support/e2e-provider-fakes.js";

const CLAUDE_55 = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-fable-5-2"];
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:111122223333:secret:agentx/test/anthropic-AbCdEf";
const direct = { environment: { AGENTX_ANTHROPIC_SECRET_ARN: SECRET_ARN }, readSecret: async () => "sk-ant-test-key-not-real-0123456789", onUsage: () => undefined };

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** A strict-sampling answer tool: every optional field is made required and nullable by Pi (the way submit_plan reached 42 unions). */
const ANSWER_TOOL = {
  name: "submit_plan", description: "Deliver the plan.", constrainedSampling: { type: "json_schema", strict: "prefer" },
  parameters: Type.Object({ title: Type.String(), notes: Type.Optional(Type.String()), risks: Type.Optional(Type.Array(Type.String())) }),
};
const strictContext: Context = { systemPrompt: "You plan.", tools: [ANSWER_TOOL as never], messages: [{ role: "user", content: "plan it", timestamp: 1 }] };
const LIMIT_WORDS = "Schemas contains too many parameters with union types (44 parameters with type arrays or anyOf). The limit is 16.";

describe("the company's own Anthropic key, called direct (no gateway): strict tools", () => {
  for (const name of CLAUDE_55) {
    it(`${name}: strict tools go out strict, and the API's 400 for the limit is answered by one more request without strict`, async () => {
      const { fetch: transport, requests } = fakeFetch((request) => {
        const tools = (request.body.tools ?? []) as Array<{ strict?: boolean }>;
        return tools.some((tool) => tool.strict === true)
          ? jsonError(400, { type: "error", error: { type: "invalid_request_error", message: LIMIT_WORDS } })
          : anthropicSse({ model: name, text: "ok", stop: "end" });
      });
      const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: name }, { ...direct, fetch: transport });
      const message = await runtime.completeSimple(runtime.getModel("anthropic", name)!, strictContext, undefined);
      expect(message.stopReason, message.errorMessage).toBe("stop");
      expect(requests.length).toBe(2);
      expect((requests[0]!.body.tools as Array<{ strict?: boolean }>)[0]!.strict).toBe(true);
      expect((requests[1]!.body.tools as Array<{ strict?: boolean }>)[0]).not.toHaveProperty("strict");
    });
  }
});

const system = (content: string, extra: Record<string, unknown> = {}) => ({ role: "system", content, timestamp: 1, ...extra });
const BASH = { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } };
/** A reply made under the planner's prompt, then the transcript reopened under the builder's: the case that Bedrock and the API refuse as "bound to a different conversation". */
function reopened(name: string, provider: string): TranscriptContext {
  const reply = { role: "assistant", content: [{ type: "thinking", thinking: "plan", thinkingSignature: "sig-plan" }, { type: "text", text: "planned" }], api: "anthropic-messages", provider, model: name, usage, stopReason: "stop", timestamp: 3 };
  return { messages: [system("You plan.", { toolsAdded: [BASH] }), { role: "user", content: "go", timestamp: 2 }, reply, system("You build.", { toolsAdded: [BASH] }), { role: "user", content: "build", timestamp: 4 }] } as unknown as TranscriptContext;
}
const assistantBlocks = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; content: Array<{ type: string }> }>).filter((m) => m.role === "assistant").flatMap((m) => m.content.map((b) => b.type));

describe("the company's own Anthropic key, called direct: a thinking block under another prompt", () => {
  for (const name of CLAUDE_55) {
    it(`${name}: the request asks the API to drop a mismatched block (block_binding), and the runtime leaves the transcript as it is`, async () => {
      const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: name, text: "ok", stop: "end" }));
      const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: name }, { ...direct, fetch: transport });
      const message = await runtime.completeSimple(runtime.getModel("anthropic", name)!, reopened(name, "anthropic"), { reasoning: "high" });
      expect(message.stopReason, message.errorMessage).toBe("stop");
      const { body, headers } = requests[0]!;
      expect(body.thinking).toMatchObject({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
      expect(headers["anthropic-beta"]).toContain("thinking-binding-controls-2026-08-01");
      expect(assistantBlocks(body)).toContain("thinking");
    });

    it(`${name}: the same transcript through the gateway has the block dropped here, and no block_binding (the gateway takes no such beta)`, async () => {
      const route: InvocationModelRoute = { alias: name, api: "anthropic-messages", catalog: name };
      const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: name, text: "ok", stop: "end" }));
      const runtime = await createConfiguredModelRuntime({ provider: ROUTE_PROVIDER, modelId: name }, { proxy: { baseUrl: "https://gateway.invalid", apiKey: "test-key-not-real", route }, fetch: transport, onUsage: () => undefined });
      const message = await runtime.completeSimple(runtime.getModel(ROUTE_PROVIDER, name)!, reopened(name, ROUTE_PROVIDER), { reasoning: "high" });
      expect(message.stopReason, message.errorMessage).toBe("stop");
      const { body, headers } = requests[0]!;
      expect(body.thinking).not.toHaveProperty("block_binding");
      expect(headers["anthropic-beta"] ?? "").not.toContain("thinking-binding-controls");
      expect(assistantBlocks(body)).not.toContain("thinking");
    });
  }
});

describe("a model that is not Claude, on the gateway route: no strict tool is ever sent", () => {
  const rows = [
    ...catalogModelIds("amazon-bedrock").filter((id) => /kimi|deepseek|minimax|ergo|glm|qwen/u.test(id)).slice(0, 3).map((id) => [id, undefined] as const),
    ...catalogModelIds("openai").slice(0, 1).map((id) => [id, undefined] as const),
    ...catalogModelIds("openrouter").filter((id) => /^anthropic\/claude-sonnet-5\.5$/u.test(id)).map((id) => [id, { provider: "openrouter", sourceId: "source-1", connectionRevision: "r1", modelId: id }] as const),
  ];
  it("has rows to run on", () => { expect(rows.length).toBeGreaterThan(2); });
  for (const [name, identity] of rows) {
    it(`${name}${identity === undefined ? "" : " (OpenRouter's Claude 5.5, with the connection's identity)"}: the tool goes out without strict`, async () => {
      const route = { alias: name, api: "anthropic-messages", catalog: name, ...(identity === undefined ? {} : { identity }) } as InvocationModelRoute;
      const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: name, text: "ok", stop: "end" }));
      const runtime = await createConfiguredModelRuntime({ provider: ROUTE_PROVIDER, modelId: name }, { proxy: { baseUrl: "https://gateway.invalid", apiKey: "test-key-not-real", route }, fetch: transport, onUsage: () => undefined });
      const message = await runtime.completeSimple(runtime.getModel(ROUTE_PROVIDER, name)!, strictContext, undefined);
      expect(message.stopReason, message.errorMessage).toBe("stop");
      expect((requests[0]!.body.tools as Array<Record<string, unknown>>)[0]).not.toHaveProperty("strict");
    });
  }
  it("while Claude 5.5 by its engine name is sent the same tool strict (the premise of the gateway's limits)", async () => {
    const name = "claude-sonnet-5-5";
    const route: InvocationModelRoute = { alias: name, api: "anthropic-messages", catalog: name };
    const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: name, text: "ok", stop: "end" }));
    const runtime = await createConfiguredModelRuntime({ provider: ROUTE_PROVIDER, modelId: name }, { proxy: { baseUrl: "https://gateway.invalid", apiKey: "test-key-not-real", route }, fetch: transport, onUsage: () => undefined });
    await runtime.completeSimple(runtime.getModel(ROUTE_PROVIDER, name)!, strictContext, undefined);
    expect((requests[0]!.body.tools as Array<{ strict?: boolean }>)[0]!.strict).toBe(true);
  });
});
