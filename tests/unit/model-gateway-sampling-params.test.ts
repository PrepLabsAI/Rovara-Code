// Which Claude models refuse `temperature`, `top_p` and `top_k` (Anthropic thinking guide, "Sampling parameters"; the Haiku 5.5, Sonnet 5.5 and Opus 5.5 migration guides) and what the gateway drops.
import { describe, expect, it } from "vitest";
import { dropRefusedSampling, refusesSampling, withoutRefusedSampling } from "../../packages/model-gateway/src/sampling-params.js";
import { anthropicKeyCall, invokeCall } from "../../packages/model-gateway/src/rovara-ai-call.js";
import type { RouteCall } from "../../packages/model-gateway/src/server.js";

const REFUSE = [
  "claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-2", "claude-opus-6",
  "us.anthropic.claude-haiku-5-5", "eu.anthropic.claude-haiku-5-5-v1:0", "global.anthropic.claude-opus-4-8", "anthropic.claude-sonnet-5-5", "arn:aws:bedrock:us-east-1:111111111111:inference-profile/us.anthropic.claude-opus-5-5-v1:0",
];
const TAKE = [
  "claude-haiku-4-5", "claude-haiku-4-5-20251001", "global.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-sonnet-4-6", "claude-sonnet-4-5", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-opus-4-6", "claude-opus-4-5-20251101",
  "claude-opus-4-1", "claude-3-5-haiku-20241022", "claude-3-7-sonnet", "eu.amazon.nova-micro-v1:0", "gpt-5", "", "haiku-5-5",
];
const call = (model: string, body: Record<string, unknown>): RouteCall => ({ ok: true as const, model, maxTokens: 10, streaming: true, hasTools: false, inputBounded: true, usesPromptCache: false, bytes: Buffer.from(JSON.stringify({ model, ...body })), headers: { "content-type": "application/json" } });
const bodyOf = (c: RouteCall) => JSON.parse(c.bytes.toString("utf8")) as Record<string, unknown>;

describe("refusesSampling", () => {
  it.each(REFUSE)("%s refuses sampling controls", (id) => expect(refusesSampling(id)).toBe(true));
  it.each(TAKE)("%j takes them (older and unknown names are left alone)", (id) => expect(refusesSampling(id)).toBe(false));
});

describe("dropping sampling controls", () => {
  const sampled = { messages: [], max_tokens: 5, temperature: 0, top_p: 0.5, top_k: 3 };
  it("removes temperature, top_p and top_k for a refusing model and nothing else", () => {
    expect(withoutRefusedSampling(sampled, "claude-haiku-5-5")).toEqual({ messages: [], max_tokens: 5 });
    expect(sampled.temperature).toBe(0);
  });
  it("is the same body, not a copy, for an older model or a body with none", () => {
    expect(withoutRefusedSampling(sampled, "claude-haiku-4-5")).toBe(sampled);
    const none = { messages: [] };
    expect(withoutRefusedSampling(none, "claude-haiku-5-5")).toBe(none);
  });
  it("dropRefusedSampling returns the very call (same bytes) unless a field is dropped", () => {
    const old = call("claude-haiku-4-5", { temperature: 0 });
    expect(dropRefusedSampling(old, "claude-haiku-4-5")).toBe(old);
    const fresh = call("claude-haiku-5-5", { max_tokens: 5 });
    expect(dropRefusedSampling(fresh, "claude-haiku-5-5")).toBe(fresh);
    expect(bodyOf(dropRefusedSampling(call("claude-haiku-5-5", { temperature: 0 }), "claude-haiku-5-5"))).not.toHaveProperty("temperature");
  });
  it("a body that is not JSON is left to the upstream", () => {
    const broken = { ...call("claude-haiku-5-5", {}), bytes: Buffer.from("{") };
    expect(dropRefusedSampling(broken, "claude-haiku-5-5")).toBe(broken);
  });
});

describe("the calls that leave the gateway", () => {
  it("invokeCall decides on the Bedrock id it sends to, not the token's model name (the answers substitute)", () => {
    const built = call("claude-haiku-4-5", { temperature: 0, messages: [] });
    expect(bodyOf(invokeCall(built, "us.anthropic.claude-haiku-5-5"))).not.toHaveProperty("temperature");
    expect(bodyOf(invokeCall(built, "us.anthropic.claude-haiku-4-5-20251001-v1:0"))).toMatchObject({ temperature: 0 });
    expect(bodyOf(invokeCall(call("claude-haiku-5-5", { temperature: 0 }), "us.anthropic.claude-haiku-4-5-20251001-v1:0"))).toMatchObject({ temperature: 0 });
  });
  it("anthropicKeyCall decides on the model it sends", () => {
    expect(bodyOf(anthropicKeyCall(call("claude-sonnet-5-5", { temperature: 0, top_k: 2 })))).not.toHaveProperty("temperature");
    expect(bodyOf(anthropicKeyCall(call("claude-sonnet-5-5", { temperature: 0, top_k: 2 })))).not.toHaveProperty("top_k");
    const old = call("claude-sonnet-4-5", { temperature: 0 });
    expect(anthropicKeyCall(old)).toBe(old);
  });
});

// Name-parsing edge cases: dated ids, Bedrock version suffixes, ARNs, a preview name with no version number, and a two-digit minor.
describe("refusesSampling name edge cases", () => {
  it.each([
    "claude-mythos-preview", "anthropic.claude-mythos-preview", "us.anthropic.claude-mythos-preview-v1:0",
    "claude-opus-4-7-20260416", "us.anthropic.claude-opus-4-7-20260416-v1:0", "claude-sonnet-5-5-20261201", "global.anthropic.claude-haiku-5-5-20261201-v1:0", "claude-opus-4-10", "claude-sonnet-6", "claude-fable-5-3", "claude-fable-6",
    "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-5-5-v1:0", "anthropic/claude-opus-4-8",
  ])("%s refuses", (id) => expect(refusesSampling(id)).toBe(true));
  it.each([
    "claude-opus-4-20250514", "us.anthropic.claude-opus-4-20250514-v1:0", "claude-sonnet-4-20250514", "claude-sonnet-4-5-20250929", "claude-haiku-4-5@20251001", "claude-opus-4-6-20260101",
    "us.anthropic.claude-opus-4-1-20250805-v1:0", "claude-opus-4-0", "claude-3-opus-20240229", "claude-instant-1",
  ])("%s takes them", (id) => expect(refusesSampling(id)).toBe(false));
});
