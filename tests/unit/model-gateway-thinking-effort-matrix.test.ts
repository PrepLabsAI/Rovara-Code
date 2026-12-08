// The effort-dependent `thinking: {type:"disabled"}` cases, written from the Anthropic Thinking guide's per-model table and Effort page (not from thinking-params.ts), run through the two calls that leave the gateway.
import { describe, expect, it } from "vitest";
import { anthropicKeyCall, invokeCall } from "../../packages/model-gateway/src/rovara-ai-call.js";
import type { RouteCall } from "../../packages/model-gateway/src/server.js";

const call = (model: string, body: Record<string, unknown>): RouteCall => ({ ok: true as const, model, maxTokens: 10, streaming: true, hasTools: false, inputBounded: true, usesPromptCache: false, bytes: Buffer.from(JSON.stringify({ model, ...body })), headers: { "content-type": "application/json" } });
const bodyOf = (c: RouteCall) => JSON.parse(c.bytes.toString("utf8")) as Record<string, unknown>;
const off = { type: "disabled" };
const efforts: (string | undefined)[] = [undefined, "low", "medium", "high", "xhigh", "max"];
const withEffort = (effort: string | undefined) => (effort === undefined ? {} : { output_config: { effort } });
const high = (effort: string | undefined) => effort !== "xhigh" && effort !== "max";

// [anthropic name, bedrock id, what is sent for `disabled` at an effort]
const table: [string, string, (effort: string | undefined) => unknown][] = [
  ["claude-opus-5", "us.anthropic.claude-opus-5-v1:0", (e) => (high(e) ? off : undefined)],
  ["claude-haiku-5-5", "us.anthropic.claude-haiku-5-5-v1:0", (e) => (high(e) ? off : undefined)],
  ["claude-sonnet-5-5", "eu.anthropic.claude-sonnet-5-5-v1:0", (e) => (high(e) ? { type: "between_tools" } : undefined)],
  ["claude-opus-5-5", "us.anthropic.claude-opus-5-5-v1:0", () => undefined],
  ["claude-fable-5-2", "global.anthropic.claude-fable-5-2-v1:0", () => undefined],
  ["claude-mythos-preview", "us.anthropic.claude-mythos-preview-v1:0", () => undefined],
  ["claude-sonnet-5", "us.anthropic.claude-sonnet-5-v1:0", () => off],
  ["claude-opus-4-8", "us.anthropic.claude-opus-4-8-v1:0", () => off],
  ["claude-haiku-4-5", "us.anthropic.claude-haiku-4-5-20251001-v1:0", () => off],
];

describe.each(table)("disabled thinking on %s at each effort", (name, bedrockId, expected) => {
  it.each(efforts)("effort %s: the Anthropic-key call and the Bedrock call send what the guide's table says", (effort) => {
    const built = call(name, { max_tokens: 100, thinking: off, ...withEffort(effort), messages: [] });
    const want = expected(effort);
    for (const sent of [bodyOf(anthropicKeyCall(built)), bodyOf(invokeCall(built, bedrockId))]) {
      expect(sent.thinking).toEqual(want);
      expect("thinking" in sent).toBe(want !== undefined);
      expect(sent.max_tokens).toBe(100);
      expect(sent.output_config).toEqual(effort === undefined ? undefined : { effort });
      expect(Object.keys(sent).filter((k) => ["max_tokens", "output_config", "messages"].includes(k))).toEqual(["max_tokens", ...(effort === undefined ? [] : ["output_config"]), "messages"]);
    }
  });
});

describe("a body the model accepts keeps its bytes at every effort", () => {
  it.each(efforts)("claude-opus-5 and claude-haiku-5-5 with adaptive thinking, effort %s", (effort) => {
    for (const name of ["claude-opus-5", "claude-haiku-5-5", "claude-sonnet-5-5"]) {
      const built = call(name, { thinking: { type: "adaptive", display: "summarized" }, ...withEffort(effort), messages: [] });
      expect(anthropicKeyCall(built).bytes.equals(built.bytes)).toBe(true);
    }
  });
});
