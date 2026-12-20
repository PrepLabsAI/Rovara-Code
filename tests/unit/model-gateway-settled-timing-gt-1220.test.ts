// GT-1220 (REVIEW-BC2-2279 B1): the gateway's `settled` log line says when the provider's response head, first stream event, first VISIBLE output and end came (ms from the send, the gateway's own clock),
// how the stream ended and which provider and Claude line it was, so one Logs Insights query can tell whether `message_start` arrives well before a thinking call's first visible output (the hidden thinking time).
// Numbers and fixed words only: nothing of the request, the answer, a key or a company.
import { describe, expect, it } from "vitest";
import { call, claims, mint, requestBody, setup, sse } from "./model-gateway-fixture.js";
import { claudeLine, StreamTimes, VisibleOutputSpotter } from "../../packages/model-gateway/src/stream-timing.js";
import type { ProviderRequest } from "../../packages/model-gateway/src/provider.js";

const START = 1_800_000_000_000;
const PROMPT = "CANARY-PROMPT-TEXT";
const ANSWER = "CANARY-ANSWER-TEXT";
type Settled = Record<string, unknown> & { event: "settled" };
const settledOf = (logs: unknown[]): Settled[] => logs.filter((l): l is Settled => (l as { event?: unknown }).event === "settled");

/** A Claude call whose provider sends head, message_start, hidden thinking, then the answer, at the given gateway-clock offsets (ms from the send). */
function world(opts: { head: number; start: number; visible: number; end: number; thinkingText?: string; breakBeforeVisible?: boolean; stream?: boolean }) {
  const w = setup();
  let clock = START;
  w.deps.now = () => clock;
  const forwarded: ProviderRequest[] = [];
  w.deps.transport = async (request) => {
    forwarded.push(request);
    const sentAt = clock;
    clock = sentAt + opts.head;
    if (opts.stream === false) return { status: 200, body: (async function* () { clock = sentAt + opts.start; yield Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: ANSWER }], usage: { input_tokens: 20, output_tokens: 7 } })); clock = sentAt + opts.end; })() };
    return { status: 200, body: (async function* () {
      clock = sentAt + opts.start;
      yield sse("message_start", { message: { usage: { input_tokens: 20, output_tokens: 0 } } });
      yield sse("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } });
      yield sse("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: opts.thinkingText ?? "" } });
      yield sse("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig" } });
      yield sse("content_block_stop", { index: 0 });
      if (opts.breakBeforeVisible === true) { clock = sentAt + opts.end; throw new Error("socket hang up"); }
      clock = sentAt + opts.visible;
      yield sse("content_block_start", { index: 1, content_block: { type: "text", text: "" } });
      yield sse("content_block_delta", { index: 1, delta: { type: "text_delta", text: ANSWER } });
      yield sse("content_block_stop", { index: 1 });
      clock = sentAt + opts.end;
      yield sse("message_delta", { usage: { output_tokens: 7 } });
      yield sse("message_stop");
    })() };
  };
  return { ...w, forwarded };
}
const body = (extra: Record<string, unknown> = {}) => ({ ...requestBody, messages: [{ role: "user", content: PROMPT }], ...extra });

describe("the settled line carries the stream timing (GT-1220)", () => {
  it("a thinking call: head, first event, first visible output and end are numbers, in order, from the send", async () => {
    const w = world({ head: 120, start: 180, visible: 9_180, end: 9_400 });
    const sink = await call(w.deps, body({ thinking: { type: "enabled", budget_tokens: 1_024 } }));
    expect(sink.status).toBe(200);
    const lines = settledOf(w.logs);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatchObject({ firstHeadMs: 120, firstEventMs: 180, firstVisibleOutputMs: 9_180, endMs: 9_400, streamOutcome: "complete", providerFamily: "anthropic" });
    const t = [line.firstHeadMs, line.firstEventMs, line.firstVisibleOutputMs, line.endMs] as number[];
    expect(t.every((n) => Number.isInteger(n))).toBe(true);
    expect([...t].sort((a, b) => a - b)).toEqual(t);
    // The hidden thinking time is the gap a query reads.
    expect((line.firstVisibleOutputMs as number) - (line.firstEventMs as number)).toBe(9_000);
  });
  it("hidden reasoning never counts as visible output, even when its text is streamed", async () => {
    const w = world({ head: 10, start: 20, visible: 5_000, end: 5_100, thinkingText: "step by step" });
    await call(w.deps, body({ thinking: { type: "enabled", budget_tokens: 1_024 } }));
    expect(settledOf(w.logs)[0]).toMatchObject({ firstEventMs: 20, firstVisibleOutputMs: 5_000 });
  });
  it("a stream that breaks during the thinking is `broken`, with an end time and no visible output", async () => {
    const w = world({ head: 50, start: 90, visible: 0, end: 30_000, breakBeforeVisible: true });
    await call(w.deps, body({ thinking: { type: "enabled", budget_tokens: 1_024 } }));
    const line = settledOf(w.logs)[0]!;
    expect(line).toMatchObject({ streamOutcome: "broken", firstHeadMs: 50, firstEventMs: 90, endMs: 30_000 });
    expect(line).not.toHaveProperty("firstVisibleOutputMs");
  });
  it("a whole (not streamed) answer has no visible-output time, and still has head, first event, end and outcome", async () => {
    const w = world({ head: 40, start: 700, visible: 0, end: 705, stream: false });
    const sink = await call(w.deps, body({ stream: false }));
    expect(sink.status).toBe(200);
    const line = settledOf(w.logs)[0]!;
    expect(line).toMatchObject({ firstHeadMs: 40, firstEventMs: 700, endMs: 705, streamOutcome: "complete" });
    expect(line).not.toHaveProperty("firstVisibleOutputMs");
  });
  it("a provider that answers an error head has a head time and nothing after it: no first event, visible output or outcome", async () => {
    const w = setup(); let clock = START; w.deps.now = () => clock;
    w.deps.transport = async () => { clock += 75; return { status: 529, body: (async function* () { /* no output */ })() }; };
    await call(w.deps, body());
    const line = settledOf(w.logs)[0]!;
    expect(line).toMatchObject({ firstHeadMs: 75, costMicros: 0 });
    for (const k of ["firstEventMs", "firstVisibleOutputMs", "streamOutcome"]) expect(line).not.toHaveProperty(k);
  });
  it("the call settles exactly as before: one settled line, the same cost and estimate, the answer unchanged", async () => {
    const w = world({ head: 5, start: 6, visible: 7, end: 8 });
    const sink = await call(w.deps, body());
    expect(sink.text()).toContain(ANSWER);
    expect(sink.text()).toContain("message_stop");
    const lines = settledOf(w.logs);
    expect(lines).toHaveLength(1);
    // 20 input and 7 output tokens at 1 and 2 micro-dollars a token (the fixture's $1 and $2 per million): the usage the provider reported, settled in full.
    expect(lines[0]).toMatchObject({ estimated: false, costMicros: 34, firstHeadMs: 5, streamOutcome: "complete" });
    expect(w.logs.filter((l) => (l as { event?: string }).event === "settle_failed")).toHaveLength(0);
  });
  it("logs nothing of the request, the answer, a key or the token: only numbers and fixed words, from a fixed list of fields", async () => {
    const w = world({ head: 5, start: 6, visible: 7, end: 8, thinkingText: "private reasoning" });
    const token = mint();
    await call(w.deps, body({ thinking: { type: "enabled", budget_tokens: 1_024 } }), token);
    const all = JSON.stringify(w.logs);
    for (const secret of [PROMPT, ANSWER, "private reasoning", w.providerKey, token, claims.pid, claims.cid, "message_start"]) expect(all).not.toContain(secret);
    const line = settledOf(w.logs)[0]!;
    expect(line).toMatchObject({ firstHeadMs: 5, firstEventMs: 6, firstVisibleOutputMs: 7, endMs: 8, claudeLine: "sonnet-4", reasoningUnseen: true });
    const timing = ["streamOutcome", "providerFamily", "claudeLine", "reasoningUnseen", "firstHeadMs", "firstEventMs", "firstVisibleOutputMs", "endMs"];
    for (const k of timing) expect(["number", "string", "boolean", "undefined"]).toContain(typeof line[k]);
    expect(Object.keys(line).filter((k) => !["event", "estimated", "costMicros", "appliedMaxOutputTokens", "route", ...timing].includes(k))).toEqual([]);
    expect(String(line.claudeLine)).toMatch(/^(opus|sonnet|haiku)-\d{1,2}$|^undefined$/u);
  });
});

describe("claudeLine", () => {
  it.each([
    ["claude-opus-5-5", "opus-5"], ["claude-sonnet-4-5-20250929", "sonnet-4"], ["claude-haiku-4-5", "haiku-4"],
    ["us.anthropic.claude-opus-5-5-20261001-v1:0", "opus-5"], ["anthropic.claude-sonnet-5-v1:0", "sonnet-5"], ["CLAUDE-OPUS-5", "opus-5"],
  ])("%s is %s", (model, line) => expect(claudeLine(model)).toBe(line));
  it.each([["gpt-5"], ["vendor/model"], ["claude"], ["claude-opus"], ["claude-opus-20250514"], ["claude-instant-1"], [""], ["claude-opus-" + "9".repeat(5_000)]])("%s names no line", (model) => expect(claudeLine(model)).toBeUndefined());
  it("never returns request text: a hostile id yields fixed words and a number or nothing", () => {
    const line = claudeLine("claude-opus-5 \"} injected\n{\"event\":\"x\"");
    expect(line).toBe("opus-5");
  });
});

describe("StreamTimes", () => {
  const base = { sentAt: 100, firstEventAt: Number.NaN, failure: undefined, provider: "anthropic", model: undefined, hold: undefined };
  const sseBytes = (...e: Buffer[]) => Buffer.concat(e);
  it("is empty of times when nothing happened, and when the call was never sent, whatever else is set", () => {
    expect(new StreamTimes().fields({ ...base, sentAt: Number.NaN })).toEqual({ providerFamily: "anthropic" });
    const t = new StreamTimes(); t.answered(5, true, "anthropic"); t.ended(9);
    expect(t.fields({ ...base, sentAt: Number.NaN, firstEventAt: 7 })).toEqual({ streamOutcome: "complete", providerFamily: "anthropic" });
  });
  it("gives whole milliseconds from the send, never negative, and reads the clock only at the first visible output", () => {
    const t = new StreamTimes(); let reads = 0; const clock = () => { reads++; return 4_000.6; };
    t.answered(150.4, true, "bedrock");
    t.read(sseBytes(sse("message_start", {})), clock);
    expect(reads).toBe(0);
    t.read(sseBytes(sse("content_block_delta", { delta: { text: "x" } })), clock); t.read(sseBytes(sse("content_block_delta", { delta: { text: "y" } })), clock);
    expect(reads).toBe(1);
    t.ended(1_000);
    expect(t.fields({ ...base, firstEventAt: 99 })).toEqual({ streamOutcome: "complete", providerFamily: "anthropic", firstHeadMs: 50, firstEventMs: 0, firstVisibleOutputMs: 3_901, endMs: 900 });
  });
  it("a failure is `broken` with its end now, but an end already seen stays", () => {
    const t = new StreamTimes(); t.answered(110, true, "anthropic"); t.failed(500); t.failed(900);
    expect(t.fields({ ...base, failure: { cause: "provider" } })).toMatchObject({ streamOutcome: "broken", endMs: 400 });
    const u = new StreamTimes(); u.ended(300); u.failed(900);
    expect(u.fields({ ...base, failure: {} })).toMatchObject({ streamOutcome: "broken", endMs: 200 });
  });
  it("only a streamed answer of a Claude route is read for visible output", () => {
    for (const [streaming, provider] of [[false, "anthropic"], [true, "openrouter"], [true, "openai"]] as const) {
      const t = new StreamTimes(); t.answered(110, streaming, provider);
      t.read(sseBytes(sse("content_block_delta", { delta: { text: "x" } })), () => 200);
      expect(t.fields({ ...base, provider })).not.toHaveProperty("firstVisibleOutputMs");
    }
  });
  it("carries the Claude line and the reasoning flag, and logs a provider word only when it is a plain word", () => {
    expect(new StreamTimes().fields({ ...base, provider: "bedrock", model: "us.anthropic.claude-opus-5-5-v1:0", hold: { reasoningUnseen: true } })).toEqual({ providerFamily: "bedrock", claudeLine: "opus-5", reasoningUnseen: true });
    for (const hostile of ["", "Anthropic", "a b", "x".repeat(33), "bedrock\n{\"event\":\"x\"}"]) expect(new StreamTimes().fields({ ...base, provider: hostile })).not.toHaveProperty("providerFamily");
  });
});

describe("VisibleOutputSpotter", () => {
  const events = [
    sse("message_start", { message: { usage: { input_tokens: 1, output_tokens: 0 } } }),
    sse("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }),
    sse("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "héllo wörld" } }),
    sse("content_block_stop", { index: 0 }),
    sse("content_block_start", { index: 1, content_block: { type: "tool_use", id: "t", name: "read", input: {} } }),
  ];
  it("sees the first visible output when the bytes are split anywhere, including inside a multi-byte character, and reports it once", () => {
    const all = Buffer.concat(events);
    for (let cut = 1; cut < all.length; cut += 7) {
      const spotter = new VisibleOutputSpotter();
      const hits = [spotter.push(all.subarray(0, cut)), spotter.push(all.subarray(cut)), spotter.push(sse("content_block_delta", { delta: { text: "more" } }))];
      expect(hits.filter(Boolean)).toHaveLength(1);
    }
  });
  it("counts a tool call and non-empty answer text, but not a reasoning block, an empty delta, a ping or a start event", () => {
    const spotter = new VisibleOutputSpotter();
    for (const hidden of [events[0]!, events[1]!, events[2]!, events[3]!, sse("ping"), sse("content_block_start", { content_block: { type: "redacted_thinking", data: "x" } }), sse("content_block_delta", { delta: { type: "text_delta", text: "" } }), sse("content_block_delta", { delta: { type: "input_json_delta", partial_json: "" } })]) expect(spotter.push(hidden)).toBe(false);
    expect(spotter.push(sse("content_block_delta", { delta: { type: "input_json_delta", partial_json: "{\"a\"" } }))).toBe(true);
  });
  it("ignores lines that are not JSON data, and gives up on a line past a megabyte without throwing", () => {
    const spotter = new VisibleOutputSpotter();
    expect(spotter.push(Buffer.from("data: {not json\n\n: comment\nevent: x\n\n"))).toBe(false);
    expect(spotter.push(Buffer.from("data: " + "x".repeat(1_100_000)))).toBe(false);
    expect(spotter.push(sse("content_block_delta", { delta: { text: "late" } }))).toBe(false);
  });
});
