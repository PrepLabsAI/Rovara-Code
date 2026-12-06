import { describe, expect, it } from "vitest";
import { type CatalogModel } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import { classifyProbe, probeCostMicros, probeDue, probeRequest, probeWorstCaseMicros, PROBE_MAX_OUTPUT_TOKENS, PROBE_MAX_PER_RUN, PROBE_TOOL, runProbes, tokensCostMicros, type ProbeSpend } from "../../packages/model-gateway/src/model-catalog-probe.js";

const T = 1_800_000_000_000;
const price = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: "litellm" as const, fetchedAt: T, pricedAt: T };
const model = (name: string, over: Partial<CatalogModel> = {}): CatalogModel => ({ name, id: name, version: name, origin: "discovered", discoveredAt: T, seenAt: T, price, ...over });
const ok = (json: unknown, status = 200) => ({ status, json });
const spend = (log: number[] = [], capLeft = Infinity): ProbeSpend => ({ reserve: async (m) => { if (m > capLeft) return false; capLeft -= m; log.push(m); return true; }, settle: async (d) => { capLeft -= d; log.push(d); } });

describe("the probe request is the route's own shape, tiny", () => {
  it("a Claude profile goes through InvokeModel with the Anthropic body, a capped output and one tool", () => {
    const r = probeRequest("rovara", { name: "claude-x", id: "us.anthropic.claude-x" })!;
    expect(r.kind).toBe("invoke");
    expect(r.path).toBe("/model/us.anthropic.claude-x/invoke");
    const body = JSON.parse(r.body.toString()) as Record<string, unknown>;
    expect(body).toMatchObject({ anthropic_version: "bedrock-2023-05-31", max_tokens: PROBE_MAX_OUTPUT_TOKENS, tools: [{ name: PROBE_TOOL.name }] });
    expect(body).not.toHaveProperty("stream");
  });
  it("any other Bedrock model goes through Converse (non-streaming) via the route's own translation", () => {
    const r = probeRequest("rovara", { name: "us.amazon.ergo-1.0", id: "us.amazon.ergo-1.0" })!;
    expect(r.kind).toBe("converse");
    expect(r.path).toBe("/model/us.amazon.ergo-1.0/converse");
    expect(JSON.parse(r.body.toString())).toMatchObject({ inferenceConfig: { maxTokens: PROBE_MAX_OUTPUT_TOKENS }, toolConfig: { tools: [{ toolSpec: { name: PROBE_TOOL.name } }] } });
  });
  it("OpenAI is Chat Completions with max_completion_tokens; Anthropic is Messages", () => {
    expect(JSON.parse(probeRequest("openai", { name: "gpt-9", id: "gpt-9" })!.body.toString())).toMatchObject({ model: "gpt-9", max_completion_tokens: PROBE_MAX_OUTPUT_TOKENS, stream: false, tools: [{ type: "function", function: { name: PROBE_TOOL.name } }] });
    expect(JSON.parse(probeRequest("anthropic", { name: "claude-y", id: "claude-y" })!.body.toString())).toMatchObject({ model: "claude-y", max_tokens: PROBE_MAX_OUTPUT_TOKENS });
  });
  it("OpenAI's GPT-6 models are probed on /v1/responses, as the agent route sends them (tool calls need Responses); every other model on Chat Completions", () => {
    for (const id of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"]) {
      const r = probeRequest("openai", { name: id, id })!;
      expect(r.kind, id).toBe("openai-responses");
      expect(r.path, id).toBe("/v1/responses");
      const sent = JSON.parse(r.body.toString()) as Record<string, unknown>;
      expect(sent, id).toMatchObject({ model: id, max_output_tokens: PROBE_MAX_OUTPUT_TOKENS, stream: false, store: false, tools: [{ type: "function", name: PROBE_TOOL.name }] });
      expect(sent.messages, id).toBeUndefined();
    }
    const chat = probeRequest("openai", { name: "gpt-5.4", id: "gpt-5.4" })!;
    expect([chat.kind, chat.path]).toEqual(["openai", "/v1/chat/completions"]);
  });
  it("no request for a malformed Bedrock id", () => { expect(probeRequest("rovara", { name: "x", id: "../x" })).toBeUndefined(); });
});

describe("reading the answer", () => {
  it("passes an Anthropic-shaped tool call, with readable or redacted thinking blocks (a fact, never a failure)", () => {
    const body = (content: unknown[]) => ({ content, stop_reason: "tool_use", usage: { input_tokens: 90, output_tokens: 30 } });
    expect(classifyProbe("anthropic", ok(body([{ type: "tool_use", name: "probe_ok", input: { ok: true } }])))).toMatchObject({ passed: true, reasoning: "none", inputTokens: 90, outputTokens: 30 });
    expect(classifyProbe("invoke", ok(body([{ type: "thinking", thinking: "hm" }, { type: "tool_use", name: "probe_ok" }])))).toMatchObject({ passed: true, reasoning: "text" });
    expect(classifyProbe("invoke", ok(body([{ type: "redacted_thinking", data: "x" }, { type: "tool_use", name: "probe_ok" }])))).toMatchObject({ passed: true, reasoning: "redacted" });
  });
  it("passes a Converse tool call, with redacted reasoning content", () => {
    const answer = (content: unknown[], stopReason = "tool_use") => ok({ output: { message: { content } }, stopReason, usage: { inputTokens: 80, outputTokens: 40 } });
    expect(classifyProbe("converse", answer([{ toolUse: { name: "probe_ok", toolUseId: "1", input: {} } }]))).toMatchObject({ passed: true, inputTokens: 80, outputTokens: 40 });
    expect(classifyProbe("converse", answer([{ reasoningContent: { redactedContent: "AAAA" } }, { toolUse: { name: "probe_ok" } }]))).toMatchObject({ passed: true, reasoning: "redacted" });
    expect(classifyProbe("converse", answer([{ reasoningContent: { reasoningText: { text: "think" } } }, { toolUse: { name: "probe_ok" } }]))).toMatchObject({ passed: true, reasoning: "text" });
  });
  it("passes an OpenAI tool call and counts hidden reasoning tokens as redacted reasoning", () => {
    const answer = ok({ choices: [{ message: { tool_calls: [{ function: { name: "probe_ok" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 70, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 150 } } });
    expect(classifyProbe("openai", answer)).toMatchObject({ passed: true, reasoning: "redacted", inputTokens: 70, outputTokens: 200 });
  });
  it("passes a Responses tool call (a function_call item), counts a reasoning item as redacted reasoning, and reads a cut-off, a refusal and a failure", () => {
    const whole = (output: unknown[], extra: Record<string, unknown> = {}) => ok({ status: "completed", output, usage: { input_tokens: 70, output_tokens: 200 }, ...extra });
    expect(classifyProbe("openai-responses", whole([{ type: "reasoning", summary: [] }, { type: "function_call", call_id: "c1", name: "probe_ok", arguments: "{}" }]))).toMatchObject({ passed: true, reasoning: "redacted", inputTokens: 70, outputTokens: 200 });
    expect(classifyProbe("openai-responses", whole([{ type: "function_call", name: "probe_ok" }]))).toMatchObject({ passed: true, reasoning: "none" });
    expect(classifyProbe("openai-responses", whole([{ type: "function_call", name: "other_tool" }]))).toMatchObject({ passed: false, reason: "wrong_tool" });
    expect(classifyProbe("openai-responses", whole([{ type: "message", content: [{ type: "output_text", text: "hi" }] }]))).toMatchObject({ passed: false, reason: "no_tool_call" });
    expect(classifyProbe("openai-responses", whole([{ type: "reasoning" }], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }))).toMatchObject({ passed: false, reason: "stopped_early" });
    expect(classifyProbe("openai-responses", whole([{ type: "message", content: [{ type: "refusal", refusal: "no" }] }]))).toMatchObject({ passed: false, reason: "refused" });
    expect(classifyProbe("openai-responses", ok({ status: "completed", usage: {} }))).toMatchObject({ passed: false, reason: "unreadable" });
    expect(classifyProbe("openai-responses", { status: 404, json: {} })).toMatchObject({ passed: false, reason: "refused" });
  });
  it.each([
    ["no tool call (the DeepSeek V3.2 case)", "converse", { output: { message: { content: [{ text: "done" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }, "no_tool_call"],
    ["a wrong tool", "anthropic", { content: [{ type: "tool_use", name: "other" }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } }, "wrong_tool"],
    ["a cut-off answer", "anthropic", { content: [{ type: "thinking", thinking: "..." }], stop_reason: "max_tokens", usage: { input_tokens: 1, output_tokens: 512 } }, "stopped_early"],
    ["a filtered answer", "openai", { choices: [{ message: {}, finish_reason: "content_filter" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }, "refused"],
  ] as const)("fails with a fixed word for %s", (_n, kind, json, reason) => { expect(classifyProbe(kind, ok(json))).toMatchObject({ passed: false, reason }); });
  it("answers unreadable, never throws, for anything else", () => {
    for (const kind of ["invoke", "converse", "openai", "anthropic"] as const) for (const json of [undefined, null, "x", 5, [], { choices: [] }]) expect(classifyProbe(kind, ok(json))).toMatchObject({ passed: false });
    expect(classifyProbe("openai", ok({ choices: [] }))).toMatchObject({ reason: "unreadable" });
  });
  it("a provider error is a failure for 400/403/404 (a model not enabled) and a retry for throttling and outages", () => {
    expect(classifyProbe("converse", ok({}, 403))).toMatchObject({ passed: false, reason: "refused" });
    expect(classifyProbe("converse", ok({}, 429))).toMatchObject({ retry: true });
    expect(classifyProbe("converse", ok({}, 503))).toMatchObject({ retry: true });
  });
});

describe("cost", () => {
  it("rounds up and bounds the worst case at the input bound plus the whole output allowance", () => {
    expect(tokensCostMicros(1, 1)).toBe(1);
    expect(tokensCostMicros(1_000_000, 3_300_000)).toBe(3_300_000);
    expect(probeWorstCaseMicros(price)).toBe(tokensCostMicros(400, 1_100_000) + tokensCostMicros(512, 3_300_000));
  });
  it("charges the worst case when the provider reports no usage", () => {
    expect(probeCostMicros({ inputTokens: 0, outputTokens: 0, usageUnknown: true }, price)).toBe(probeWorstCaseMicros(price));
    expect(probeCostMicros({ inputTokens: 90, outputTokens: 30 }, price)).toBe(tokensCostMicros(90, 1_100_000) + tokensCostMicros(30, 3_300_000));
  });
});

describe("runProbes", () => {
  const passing = { content: [{ type: "tool_use", name: "probe_ok" }], stop_reason: "tool_use", usage: { input_tokens: 90, output_tokens: 30 } };
  it("probes only priced models without a probe for their current version, listed or (for a seed) not", async () => {
    const models = [model("a"), model("unpriced", { price: undefined }), model("seed", { origin: "seed" }), model("gone", { goneAt: T }), model("done", { probe: { version: "done", at: T, passed: true, by: "auto", inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" } }), model("newer", { version: "newer@2", probe: { version: "newer@1", at: T, passed: true, by: "auto", inputTokens: 1, outputTokens: 1, costMicros: 1, reasoning: "none" } })];
    // A seed is probed like any model (no waiver), and a seed the list does not show is still probed; a discovered model that is gone is not.
    expect(models.filter((m) => probeDue(m)).map((m) => m.name)).toEqual(["a", "seed", "newer"]);
    expect(probeDue(model("gone-seed", { origin: "seed", goneAt: T }))).toBe(true);
    const sent: string[] = [];
    const out = await runProbes(models, { source: "anthropic", send: async (r) => { sent.push((JSON.parse(r.body.toString()) as { model: string }).model); return ok(passing); }, spend: spend(), now: () => T, dailyCapMicros: 1_000_000 });
    expect(sent).toEqual(["seed", "a", "newer"]);
    expect(out).toMatchObject({ ran: 3, passed: 3, failed: 0 });
    expect(out.models.find((m) => m.name === "a")?.probe).toMatchObject({ passed: true, version: "a", by: "auto", costMicros: probeCostMicros({ inputTokens: 90, outputTokens: 30 }, price) });
  });
  it("runs once per version: a second run sends nothing, and an operator's request runs it again and says so", async () => {
    let calls = 0;
    const send = async () => { calls++; return ok(passing); };
    const first = await runProbes([model("a")], { source: "anthropic", send, spend: spend(), now: () => T, dailyCapMicros: 1_000_000 });
    await runProbes(first.models, { source: "anthropic", send, spend: spend(), now: () => T, dailyCapMicros: 1_000_000 });
    expect(calls).toBe(1);
    const again = await runProbes(first.models, { source: "anthropic", send, spend: spend(), now: () => T + 1, dailyCapMicros: 1_000_000, forced: new Set(["a"]) });
    expect(calls).toBe(2);
    expect(again.models[0]?.probe).toMatchObject({ by: "operator", at: T + 1 });
  });
  it("records a failure (so it is not retried every day) and never offers it", async () => {
    const out = await runProbes([model("a")], { source: "anthropic", send: async () => ok({ content: [{ type: "text", text: "no" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 5 } }), spend: spend(), now: () => T, dailyCapMicros: 1_000_000 });
    expect(out).toMatchObject({ ran: 1, failed: 1 });
    expect(out.models[0]?.probe).toMatchObject({ passed: false, reason: "no_tool_call" });
    expect(probeDue(out.models[0]!)).toBe(false);
  });
  it("refuses, with a recorded reason and no request, a model whose worst case is over the per-probe cap", async () => {
    let calls = 0;
    const dear = model("dear", { price: { ...price, outputMicrosPerMTok: 600_000_000 } });
    const out = await runProbes([dear], { source: "openai", send: async () => { calls++; return ok(passing); }, spend: spend(), now: () => T, dailyCapMicros: 10_000_000 });
    expect(calls).toBe(0);
    expect(out.models[0]?.probe).toMatchObject({ passed: false, reason: "over_cost_cap", costMicros: 0 });
  });
  it("stops at the day's cap (the model waits for tomorrow, nothing recorded) and settles each probe to what it cost", async () => {
    const log: number[] = [];
    const worst = probeWorstCaseMicros(price);
    const out = await runProbes([model("a"), model("b")], { source: "anthropic", send: async () => ok(passing), spend: spend(log, worst + 5), now: () => T, dailyCapMicros: worst + 5 });
    expect(out).toMatchObject({ ran: 1, skipped: 1 });
    expect(out.models.find((m) => m.name === "b")?.probe).toBeUndefined();
    expect(log[0]).toBe(worst);
    expect(log[1]).toBe(probeCostMicros({ inputTokens: 90, outputTokens: 30 }, price) - worst);
  });
  it("a throttled or unreachable provider leaves the model unprobed and gives the reservation back", async () => {
    const log: number[] = [];
    const worst = probeWorstCaseMicros(price);
    for (const send of [async () => ok({}, 429), async () => { throw new Error("down"); }]) {
      log.length = 0;
      const out = await runProbes([model("a")], { source: "anthropic", send, spend: spend(log), now: () => T, dailyCapMicros: 1_000_000 });
      expect(out).toMatchObject({ ran: 0, skipped: 1 });
      expect(out.models[0]?.probe).toBeUndefined();
      expect(log).toEqual([worst, -worst]);
    }
  });
  it("at most the per-run number of probes", async () => {
    const many = Array.from({ length: PROBE_MAX_PER_RUN + 5 }, (_, i) => model(`m${String(i)}`));
    const out = await runProbes(many, { source: "anthropic", send: async () => ok(passing), spend: spend(), now: () => T, dailyCapMicros: 100_000_000 });
    expect(out).toMatchObject({ ran: PROBE_MAX_PER_RUN, skipped: 5 });
  });
  it("seeds are probed before any discovered model, so a full run never leaves a held-back seed waiting behind new names", async () => {
    const found = Array.from({ length: PROBE_MAX_PER_RUN }, (_, i) => model(`m${String(i)}`));
    const seed = model("seed-a", { origin: "seed" });
    const out = await runProbes([...found, seed], { source: "anthropic", send: async () => ok(passing), spend: spend(), now: () => T, dailyCapMicros: 100_000_000 });
    expect(out).toMatchObject({ ran: PROBE_MAX_PER_RUN, skipped: 1 });
    expect(out.models.find((m) => m.name === "seed-a")?.probe?.passed).toBe(true);
    expect(out.models.find((m) => m.name === `m${String(PROBE_MAX_PER_RUN - 1)}`)?.probe).toBeUndefined();
  });
});
