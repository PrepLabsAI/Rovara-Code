// BEDROCK-BUILD-400-1207. Beta 2026-12-08: a task's Plan step passed and its Build step failed on Claude Sonnet 5.5 (a company's own Bedrock) with Bedrock's
// ValidationException "messages.5.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation ... The `system` prompt and the `tools` list both
// differ from when this block was created." Build opens the transcript Plan wrote, under its own prompt and tools, and the planner's signed thinking went back with it. The runtime now sends a thinking
// block only where the prompt and tools the request carries are the ones it was made under (thinking-binding.ts). This builds the transcripts Pi hands the runtime (a system message for every
// prompt or tool change), checks the rule itself, and checks the request the gateway really receives for a routed Claude 5.5 model.
import { describe, expect, it } from "vitest";
import type { InvocationModelRoute } from "@agentx/contracts";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { ROUTE_PROVIDER } from "../../packages/model-runtime/src/catalog.js";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { withoutStaleThinking } from "../../packages/model-runtime/src/thinking-binding.js";
import { anthropicSse, fakeFetch } from "../support/e2e-provider-fakes.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const ALIAS = "claude-sonnet-5-5";
const route: InvocationModelRoute = { alias: ALIAS, api: "anthropic-messages", catalog: ALIAS };

const PLAN_TOOL = { name: "submit_plan", description: "Hand in the plan.", parameters: { type: "object", properties: { plan: { type: "string" } } } };
const BASH_TOOL = { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } };

const system = (content: string, extra: Record<string, unknown> = {}) => ({ role: "system", content, timestamp: 1, ...extra });
const user = (text: string) => ({ role: "user", content: text, timestamp: 2 });
const reply = (blocks: unknown[]) => ({ role: "assistant", content: blocks, api: "anthropic-messages", provider: ROUTE_PROVIDER, model: ALIAS, usage, stopReason: "stop", timestamp: 3 });
const thinking = (signature: string) => ({ type: "thinking", thinking: `reasoning ${signature}`, thinkingSignature: signature });
const transcript = (...messages: unknown[]): TranscriptContext => ({ messages }) as unknown as TranscriptContext;
const blocksOf = (context: TranscriptContext): string[][] => (context.messages as unknown as Array<{ role: string; content?: Array<{ type: string }> }>).filter((m) => m.role === "assistant").map((m) => m.content!.map((b) => b.type));

/** Plan's transcript: its prompt and tool, two replies with signed thinking (one with a tool call), then Build's prompt and tools, then Build's task. */
const planThenBuild = () => transcript(
  system("You plan.", { toolsAdded: [PLAN_TOOL] }),
  user("Plan it."),
  reply([thinking("sigA"), { type: "toolCall", id: "toolu_1", name: "submit_plan", arguments: { plan: "p" } }]),
  { role: "toolResult", toolCallId: "toolu_1", toolName: "submit_plan", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 4 },
  reply([thinking("sigB"), { type: "text", text: "Plan handed in." }]),
  system("", { sections: { role: "You build." }, toolsAdded: [BASH_TOOL], toolsRemoved: [{ name: "submit_plan" }] }),
  user("Build it."),
);

describe("withoutStaleThinking: a thinking block goes back only under the prompt and tools it was made under", () => {
  it("the planner's thinking is left out once Build has its own prompt and tools; text and tool calls stay", () => {
    const sent = withoutStaleThinking(planThenBuild());
    expect(blocksOf(sent)).toEqual([["toolCall"], ["text"]]);
  });

  it("does not change the stored transcript (the saved reasoning stays; only the request is without it)", () => {
    const stored = planThenBuild();
    const before = JSON.stringify(stored);
    withoutStaleThinking(stored);
    expect(JSON.stringify(stored)).toBe(before);
  });

  it("keeps the thinking made under the CURRENT prompt and tools: Build's own earlier reply in its tool loop", () => {
    const sent = withoutStaleThinking(transcript(
      ...planThenBuild().messages,
      reply([thinking("sigC"), { type: "toolCall", id: "toolu_2", name: "bash", arguments: { command: "ls" } }]),
      { role: "toolResult", toolCallId: "toolu_2", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 5 },
    ));
    expect(blocksOf(sent)).toEqual([["toolCall"], ["text"], ["thinking", "toolCall"]]);
  });

  it("a transcript whose prompt and tools never changed is returned as it came, with every thinking block", () => {
    const same = transcript(system("You build.", { toolsAdded: [BASH_TOOL] }), user("a"), reply([thinking("s1"), { type: "text", text: "x" }]), user("b"), reply([thinking("s2"), { type: "text", text: "y" }]));
    expect(withoutStaleThinking(same)).toBe(same);
  });

  it("a system message that repeats the current prompt and tools changes nothing", () => {
    const same = transcript(system("You build.", { toolsAdded: [BASH_TOOL] }), user("a"), reply([thinking("s1"), { type: "text", text: "x" }]), system("", { toolsAdded: [BASH_TOOL] }), user("b"));
    expect(withoutStaleThinking(same)).toBe(same);
  });

  it("a tool declared in the middle of a run (tool_search) separates the thinking before it from the thinking after it", () => {
    const sent = withoutStaleThinking(transcript(
      system("You build.", { toolsAdded: [BASH_TOOL] }), user("go"),
      reply([thinking("s1"), { type: "toolCall", id: "toolu_1", name: "bash", arguments: {} }]),
      { role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content: [], isError: false, timestamp: 4 },
      system("", { toolsAdded: [PLAN_TOOL] }),
      reply([thinking("s2"), { type: "toolCall", id: "toolu_2", name: "submit_plan", arguments: {} }]),
    ));
    expect(blocksOf(sent)).toEqual([["toolCall"], ["thinking", "toolCall"]]);
  });

  it("redacted thinking is bound the same way and is left out too", () => {
    const sent = withoutStaleThinking(transcript(
      system("You plan."), user("a"), reply([{ type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true }, { type: "text", text: "x" }]),
      system("", { sections: { role: "You build." } }), user("b"),
    ));
    expect(blocksOf(sent)).toEqual([["text"]]);
  });

  it("a shape it does not know goes through as it came, never as an error", () => {
    expect(() => withoutStaleThinking({ messages: [null, 7, { role: "system" }, { role: "assistant", content: "text" }, { role: "assistant" }] } as never)).not.toThrow();
    expect(() => withoutStaleThinking({} as never)).not.toThrow();
  });
});

/** The request the gateway receives when a routed Claude 5.5 model is given this transcript. */
async function requestFor(context: TranscriptContext): Promise<Record<string, unknown>> {
  const { fetch: transport, requests } = fakeFetch(() => anthropicSse({ model: ALIAS, text: "ok", stop: "end" }));
  const runtime = await createConfiguredModelRuntime({ provider: ROUTE_PROVIDER, modelId: ALIAS }, { proxy: { baseUrl: "https://gateway.invalid", apiKey: "test-key-not-real", route }, fetch: transport });
  const message = await runtime.completeSimple(runtime.getModel(ROUTE_PROVIDER, ALIAS)!, context);
  expect(message.stopReason, message.errorMessage).toBe("stop");
  expect(requests).toHaveLength(1);
  return requests[0]!.body;
}
const sentBlocks = (body: Record<string, unknown>): string[][] => (body.messages as Array<{ role: string; content: unknown }>).filter((m) => m.role === "assistant").map((m) => (m.content as Array<{ type: string }>).map((b) => b.type));

describe("a routed Claude 5.5 model: the request the gateway receives", () => {
  it("Build's first call carries none of the planner's signed thinking, and still carries its text and tool calls", async () => {
    const body = await requestFor(planThenBuild());
    expect(sentBlocks(body)).toEqual([["tool_use"], ["text"]]);
    expect(JSON.stringify(body)).not.toMatch(/sigA|sigB|reasoning sig/u);
    // The prompt and tools it was sent are Build's.
    expect(JSON.stringify(body.system)).toContain("You build.");
    expect((body.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(["bash"]);
  });

  it("a later call of the same run, under the same prompt and tools, still carries its own thinking", async () => {
    const body = await requestFor(transcript(
      ...planThenBuild().messages,
      reply([thinking("sigC"), { type: "toolCall", id: "toolu_2", name: "bash", arguments: { command: "ls" } }]),
      { role: "toolResult", toolCallId: "toolu_2", toolName: "bash", content: [{ type: "text", text: "a" }], isError: false, timestamp: 5 },
    ));
    expect(sentBlocks(body)).toEqual([["tool_use"], ["text"], ["thinking", "tool_use"]]);
    expect(JSON.stringify(body)).toContain("sigC");
  });

  it("a conversation that never changed its prompt keeps all its thinking (nothing is dropped without a reason, so the prompt cache holds)", async () => {
    const body = await requestFor(transcript(system("You build.", { toolsAdded: [BASH_TOOL] }), user("a"), reply([thinking("s1"), { type: "text", text: "x" }]), user("b")));
    expect(sentBlocks(body)).toEqual([["thinking", "text"]]);
  });
});
