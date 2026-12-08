// Which Claude models refuse `thinking: {type:"enabled", budget_tokens}` and `thinking: {type:"disabled"}` (Anthropic thinking guide, the per-model table of what each `thinking` value does) and what the gateway sends instead.
import { describe, expect, it } from "vitest";
import { disabledThinkingRule, dropRefusedThinking, refusesBudgetThinking, withoutRefusedThinking } from "../../packages/model-gateway/src/thinking-params.js";
import { anthropicKeyCall, invokeCall } from "../../packages/model-gateway/src/rovara-ai-call.js";
import type { RouteCall } from "../../packages/model-gateway/src/server.js";

const call = (model: string, body: Record<string, unknown>): RouteCall => ({ ok: true as const, model, maxTokens: 10, streaming: true, hasTools: false, inputBounded: true, usesPromptCache: false, bytes: Buffer.from(JSON.stringify({ model, ...body })), headers: { "content-type": "application/json" } });
const bodyOf = (c: RouteCall) => JSON.parse(c.bytes.toString("utf8")) as Record<string, unknown>;
const enabled = { type: "enabled", budget_tokens: 2048 };
const off = { type: "disabled" };

describe("budget thinking (enabled + budget_tokens)", () => {
  it.each([
    "claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-2", "claude-mythos-5", "claude-opus-6",
    "us.anthropic.claude-haiku-5-5", "eu.anthropic.claude-haiku-5-5-v1:0", "global.anthropic.claude-opus-4-8", "claude-opus-4-7-20260416", "arn:aws:bedrock:us-east-1:111111111111:inference-profile/us.anthropic.claude-opus-5-5-v1:0",
  ])("%s refuses it", (id) => expect(refusesBudgetThinking(id)).toBe(true));
  it.each([
    "claude-mythos-preview", "anthropic.claude-mythos-preview", "claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "global.anthropic.claude-haiku-4-5-20251001-v1:0", "claude-opus-4-5-20251101", "claude-sonnet-4-5", "claude-opus-4-1",
    "claude-3-7-sonnet", "eu.amazon.nova-micro-v1:0", "gpt-5", "",
  ])("%j takes it (older, Mythos Preview and unknown names are left alone)", (id) => expect(refusesBudgetThinking(id)).toBe(false));

  it("becomes adaptive with the budget gone and every other field, its order and max_tokens as they were", () => {
    const body = { model: "x", max_tokens: 4096, thinking: enabled, output_config: { effort: "low" }, messages: [] };
    const sent = withoutRefusedThinking(body, "claude-haiku-5-5");
    expect(sent).toEqual({ model: "x", max_tokens: 4096, thinking: { type: "adaptive" }, output_config: { effort: "low" }, messages: [] });
    expect(Object.keys(sent)).toEqual(Object.keys(body));
    expect(JSON.stringify(sent)).not.toContain("budget_tokens");
    expect(body.thinking).toBe(enabled);
  });
  it("keeps display, which adaptive takes", () => {
    expect(withoutRefusedThinking({ thinking: { ...enabled, display: "summarized" } }, "claude-opus-4-8")).toEqual({ thinking: { type: "adaptive", display: "summarized" } });
  });
});

describe("disabled thinking", () => {
  it.each([
    ["claude-opus-5-5", "never"], ["claude-fable-5-2", "never"], ["claude-fable-5", "never"], ["claude-mythos-5-1", "never"], ["claude-mythos-preview", "never"], ["us.anthropic.claude-opus-5-5-v1:0", "never"],
    ["claude-sonnet-5-5", "between_tools"], ["eu.anthropic.claude-sonnet-5-5-v1:0", "between_tools"],
    ["claude-opus-5", "high_or_below"], ["claude-haiku-5-5", "high_or_below"], ["us.anthropic.claude-haiku-5-5", "high_or_below"],
    ["claude-sonnet-5", "accepted"], ["claude-opus-4-8", "accepted"], ["claude-opus-4-7", "accepted"], ["claude-opus-4-6", "accepted"], ["claude-sonnet-4-6", "accepted"], ["claude-haiku-4-5", "accepted"], ["eu.amazon.nova-micro-v1:0", "accepted"], ["", "accepted"],
  ] as const)("%s: %s", (id, rule) => expect(disabledThinkingRule(id)).toBe(rule));

  it.each(["claude-opus-5-5", "claude-fable-5-2", "claude-mythos-5-2", "claude-mythos-preview"])("%s: disabled is left out (thinking cannot be turned off), other fields kept in order", (id) => {
    const body = { max_tokens: 9, thinking: off, output_config: { effort: "low" }, messages: [] };
    const sent = withoutRefusedThinking(body, id);
    expect(sent).toEqual({ max_tokens: 9, output_config: { effort: "low" }, messages: [] });
    expect(Object.keys(sent)).toEqual(["max_tokens", "output_config", "messages"]);
  });
  it("Sonnet 5.5: disabled becomes between_tools (its lowest setting) at effort high or below, and is left out at xhigh or max", () => {
    for (const output_config of [undefined, { effort: "low" }, { effort: "medium" }, { effort: "high" }, {}]) expect(withoutRefusedThinking({ thinking: off, ...(output_config === undefined ? {} : { output_config }) }, "claude-sonnet-5-5").thinking).toEqual({ type: "between_tools" });
    for (const effort of ["xhigh", "max"]) expect(withoutRefusedThinking({ thinking: off, output_config: { effort } }, "claude-sonnet-5-5")).toEqual({ output_config: { effort } });
  });
  it.each(["claude-opus-5", "claude-haiku-5-5"])("%s: disabled is kept at effort high or below and left out at xhigh or max (a 400 there)", (id) => {
    for (const output_config of [undefined, { effort: "high" }, { effort: "low" }]) { const body = { thinking: off, ...(output_config === undefined ? {} : { output_config }) }; expect(withoutRefusedThinking(body, id)).toBe(body); }
    for (const effort of ["xhigh", "max"]) expect(withoutRefusedThinking({ thinking: off, output_config: { effort } }, id)).toEqual({ output_config: { effort } });
  });
});

describe("a body the model takes is the very body (byte for byte)", () => {
  const same: [string, Record<string, unknown>][] = [
    ["claude-haiku-4-5", { thinking: enabled }], ["claude-opus-4-6", { thinking: enabled }], ["claude-sonnet-4-6", { thinking: { ...enabled, display: "summarized" } }], ["claude-mythos-preview", { thinking: enabled }],
    ["claude-haiku-4-5", { thinking: off }], ["claude-sonnet-5", { thinking: off }], ["claude-opus-4-8", { thinking: off }], ["claude-opus-5", { thinking: off, output_config: { effort: "high" } }],
    ["claude-haiku-5-5", { thinking: { type: "adaptive" } }], ["claude-opus-5-5", { thinking: { type: "adaptive", display: "summarized" } }], ["claude-sonnet-5-5", { thinking: { type: "between_tools" } }],
    ["claude-opus-5-5", { messages: [] }], ["claude-opus-5-5", { thinking: null }], ["claude-opus-5-5", { thinking: "enabled" }],
  ];
  it.each(same)("%s %j", (id, body) => {
    expect(withoutRefusedThinking(body, id)).toBe(body);
    const built = call(id, body);
    expect(dropRefusedThinking(built, id)).toBe(built);
    expect(anthropicKeyCall(built).bytes.equals(built.bytes)).toBe(true);
  });
  it("a body that is not JSON is left to the upstream", () => {
    const broken = { ...call("claude-haiku-5-5", {}), bytes: Buffer.from("{") };
    expect(dropRefusedThinking(broken, "claude-haiku-5-5")).toBe(broken);
  });
});

describe("the calls that leave the gateway decide on the model they are sent to", () => {
  const built = call("claude-haiku-4-5", { max_tokens: 4096, temperature: 0, thinking: enabled, messages: [] });
  it("invokeCall: a body built for Haiku 4.5 with enabled thinking, sent to the Haiku 5.5 substitute (the answers path), is adaptive and has no temperature; sent to Haiku 4.5 it keeps both", () => {
    const sent = bodyOf(invokeCall(built, "us.anthropic.claude-haiku-5-5"));
    expect(sent).toMatchObject({ max_tokens: 4096, thinking: { type: "adaptive" } });
    expect(sent).not.toHaveProperty("temperature");
    expect(JSON.stringify(sent)).not.toContain("budget_tokens");
    expect(bodyOf(invokeCall(built, "us.anthropic.claude-haiku-4-5-20251001-v1:0"))).toMatchObject({ temperature: 0, thinking: enabled });
  });
  it("invokeCall: the reverse substitute (built for Haiku 5.5, sent to Haiku 4.5) is left as it was", () => {
    expect(bodyOf(invokeCall(call("claude-haiku-5-5", { thinking: enabled }), "us.anthropic.claude-haiku-4-5-20251001-v1:0"))).toMatchObject({ thinking: enabled });
  });
  it("invokeCall: disabled, built for Sonnet 4.5, sent to Opus 5.5 or Sonnet 5.5 or Haiku 5.5 at xhigh", () => {
    const b = call("claude-sonnet-4-5", { thinking: off, messages: [] });
    expect(bodyOf(invokeCall(b, "us.anthropic.claude-opus-5-5-v1:0"))).not.toHaveProperty("thinking");
    expect(bodyOf(invokeCall(b, "eu.anthropic.claude-sonnet-5-5-v1:0")).thinking).toEqual({ type: "between_tools" });
    expect(bodyOf(invokeCall(call("claude-sonnet-4-5", { thinking: off, output_config: { effort: "xhigh" } }), "eu.anthropic.claude-haiku-5-5-v1:0"))).not.toHaveProperty("thinking");
    expect(bodyOf(invokeCall(b, "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).thinking).toEqual(off);
  });
  it("anthropicKeyCall (the company's own Anthropic key and the install key) rewrites for the model it sends and leaves an older model alone", () => {
    const sent = bodyOf(anthropicKeyCall(call("claude-opus-5-5", { max_tokens: 8000, thinking: enabled, temperature: 1 })));
    expect(sent).toMatchObject({ max_tokens: 8000, thinking: { type: "adaptive" } });
    expect(sent).not.toHaveProperty("temperature");
    expect(bodyOf(anthropicKeyCall(call("claude-fable-5-2", { thinking: off }))).thinking).toBeUndefined();
    const old = call("claude-sonnet-4-6", { thinking: enabled });
    expect(anthropicKeyCall(old)).toBe(old);
  });
  it("max_tokens still bounds what is left: the rewrite never touches it, and no budget_tokens remains to exceed it", () => {
    for (const id of ["claude-haiku-5-5", "claude-opus-4-7", "claude-fable-5-2"]) {
      const sent = bodyOf(anthropicKeyCall(call(id, { max_tokens: 1500, thinking: { type: "enabled", budget_tokens: 1024 } })));
      expect(sent.max_tokens).toBe(1500);
      expect(sent.thinking).toEqual({ type: "adaptive" });
    }
  });
});
