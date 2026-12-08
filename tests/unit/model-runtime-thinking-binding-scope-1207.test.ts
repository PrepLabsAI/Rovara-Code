// BEDROCK-BUILD-400-1207 review: which models the rule applies to, and the wire the gateway receives for the cases the first tests do not reach (a tool loaded mid-run, redacted thinking, a model that is not Claude 5.5).
import { describe, expect, it } from "vitest";
import type { InvocationModelRoute } from "@agentx/contracts";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { ROUTE_PROVIDER } from "../../packages/model-runtime/src/catalog.js";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { bindsThinking, withoutStaleThinking } from "../../packages/model-runtime/src/thinking-binding.js";
import { anthropicSse, fakeFetch } from "../support/e2e-provider-fakes.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const BASH = { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } };
const LATE = { name: "late_tool", description: "Loaded by tool_search.", parameters: { type: "object", properties: {} } };
const system = (content: string, extra: Record<string, unknown> = {}) => ({ role: "system", content, timestamp: 1, ...extra });
const user = (text: string) => ({ role: "user", content: text, timestamp: 2 });
const transcript = (...messages: unknown[]): TranscriptContext => ({ messages }) as unknown as TranscriptContext;

async function wire(alias: string, context: (reply: (blocks: unknown[]) => unknown) => TranscriptContext, reasoning?: "high"): Promise<Record<string, unknown>> {
  const route: InvocationModelRoute = { alias, api: "anthropic-messages", catalog: alias };
  const reply = (blocks: unknown[]) => ({ role: "assistant", content: blocks, api: "anthropic-messages", provider: ROUTE_PROVIDER, model: alias, usage, stopReason: "stop", timestamp: 3 });
  const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: alias, text: "ok", stop: "end" }));
  const runtime = await createConfiguredModelRuntime({ provider: ROUTE_PROVIDER, modelId: alias }, { proxy: { baseUrl: "https://gateway.invalid", apiKey: "test-key-not-real", route }, fetch: transport });
  const message = await runtime.completeSimple(runtime.getModel(ROUTE_PROVIDER, alias)!, context(reply), reasoning === undefined ? undefined : { reasoning });
  expect(message.stopReason, message.errorMessage).toBe("stop");
  return requests[0]!.body;
}
const sent = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; content: unknown }>).filter((m) => m.role === "assistant").map((m) => (m.content as Array<{ type: string }>).map((b) => b.type));
const toolLoadedMidRun = (reply: (b: unknown[]) => unknown) => transcript(
  system("You build.", { toolsAdded: [BASH] }), user("go"),
  reply([{ type: "thinking", thinking: "t", thinkingSignature: "sigA" }, { type: "toolCall", id: "toolu_1", name: "bash", arguments: {} }]),
  { role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content: [{ type: "text", text: "loaded" }], isError: false, timestamp: 4 },
  system("", { toolsAdded: [LATE] }),
);

describe("which models check thinking blocks", () => {
  it("Sonnet, Opus and Haiku 5.5 and later, Fable and Mythos 5.1 and later: by catalog name or Bedrock id", () => {
    for (const name of ["claude-sonnet-5-5", "claude-sonnet-5.5", "us.anthropic.claude-sonnet-5-5-v1:0", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2", "claude-sonnet-5-6"]) expect(bindsThinking(name), name).toBe(true);
    for (const name of ["claude-sonnet-5", "claude-opus-5", "claude-opus-5-20261001", "claude-fable-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-5", "claude-sonnet-4-6", "kimi-k3", "deepseek-v3-2", "gpt-5-5"]) expect(bindsThinking(name), name).toBe(false);
  });
});

describe("wire cases outside the first tests", () => {
  it("Sonnet 5.5, tool loaded after a tool call: the call's own thinking goes (its tools list changed), tool_use stays, thinking is adaptive", async () => {
    const body = await wire("claude-sonnet-5-5", toolLoadedMidRun, "high");
    expect((body.thinking as { type: string }).type).toBe("adaptive");
    expect(sent(body)).toEqual([["tool_use"]]);
  });
  it("Haiku 4.5 (manual thinking, no prefix check): tool loaded mid-run keeps thinking before tool_use", async () => {
    const body = await wire("claude-haiku-4-5", toolLoadedMidRun, "high");
    expect((body.thinking as { type: string }).type).toBe("enabled");
    expect(sent(body)).toEqual([["thinking", "tool_use"]]);
  });
  it("redacted thinking: kept under the same binding (as redacted_thinking), left out under another", async () => {
    const same = await wire("claude-sonnet-5-5", (reply) => transcript(system("You build.", { toolsAdded: [BASH] }), user("a"), reply([{ type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true }, { type: "text", text: "x" }]), user("b")), "high");
    expect(sent(same)).toEqual([["redacted_thinking", "text"]]);
    const other = await wire("claude-sonnet-5-5", (reply) => transcript(system("You plan."), user("a"), reply([{ type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true }, { type: "text", text: "x" }]), system("", { sections: { role: "You build." } }), user("b")), "high");
    expect(sent(other)).toEqual([["text"]]);
  });
  it("a non-Claude model that carries unsigned reasoning is not touched", async () => {
    const body = await wire("kimi-k3", (reply) => transcript(
      system("You plan."), user("a"), reply([{ type: "thinking", thinking: "reasoning", thinkingSignature: "" }, { type: "text", text: "x" }]),
      system("", { sections: { role: "You build." } }), user("b")));
    expect(sent(body)).toEqual([["thinking", "text"]]);
  });
  it("empty signature and no markers", () => {
    const noMarkers = transcript(user("a"), { role: "assistant", content: [{ type: "thinking", thinking: "r", thinkingSignature: "" }], timestamp: 3 });
    expect(withoutStaleThinking(noMarkers)).toBe(noMarkers);
  });
});
