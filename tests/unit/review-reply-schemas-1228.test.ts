// OP 1228 step 2: the reply format of the test review and the kind review. The schema must admit every reply the readers accept (when the model followed the prompt), steer nothing, and leave every prompt and reader as it was.
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { REQUIREMENT_KINDS } from "@agentx/contracts";
import { KIND_REVIEW_FORMAT, TEST_REVIEW_FORMAT, type ReplyFormat } from "../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { CUT_SHORT, FORMAT_UNANSWERED, SENT_UNANSWERED, callFailureOf, outcomesOfReply, reviewRovaraTest, testReviewPrompt, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import { kindOutcomesOfReply, kindReviewPrompt, reviewKinds } from "../../packages/broker/src/core/build-step/kind-review.js";
import { meterOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { runPriceFor } from "../support/hosted-run-price.js";
import { gatewayCallUsd } from "../../packages/broker/src/core-host/gateway-call-price.js";
import { REVIEW_TIMEOUT_MS } from "../../packages/broker/src/core/decisions/tier-reviewer.js";
import { TierReviewAnswerCut, TierReviewNoRetry, TierReviewTimeout, callWithDeadline, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const ajv = new Ajv({ allErrors: false });
const validator = (format: ReplyFormat) => ajv.compile(format.schema);
const admitsTest = validator(TEST_REVIEW_FORMAT);
const admitsKind = validator(KIND_REVIEW_FORMAT);

const answer = (pass: boolean, reason = "ok") => ({ pass, reason });
const DIFF = "diff --git a/t.js b/t.js\n--- a/t.js\n+++ b/t.js\n@@ -0,0 +1,3 @@\n+test('x', () => {\n+  expect(clamp(5, 0, 3)).toBe(3);\n+});\n";
const REQ = [{ id: "1", text: "clamp returns the max when over" }];
const readsTest = (reply: unknown) => outcomesOfReply(reply, REQ, DIFF)["1"]!;
const notMalformed = (reply: unknown): boolean => { const outcome = readsTest(reply); return outcome.ran || outcome.failure !== "malformed"; };

const entry = (over: Record<string, unknown> = {}) => ({ id: "1", checks: answer(true), failsForRightReason: answer(true), real: answer(true), kind: "behaviour", conditions: [], members: [], ...over });

describe("the test review's schema admits every reply the reader accepts", () => {
  const variations: Array<[string, Record<string, unknown>]> = [
    ["the plain answer", {}],
    ["a failing question with its reason", { checks: answer(false, "the test never asserts the max") }],
    ["every question failing", { checks: answer(false, "a"), failsForRightReason: answer(false, "b"), real: answer(false, "c") }],
    ["a pass with an empty reason (a pass needs none)", { real: answer(true, "") }],
    ["a reason with quotes, newlines and unicode", { checks: answer(true, "the \"max\" line\nsays \u00e9\\") }],
    ["a reason over the limit (the reader cuts it)", { checks: answer(true, "x".repeat(500)) }],
    ["no kind (the stricter rule applies)", { kind: undefined }],
    ...REQUIREMENT_KINDS.map((kind): [string, Record<string, unknown>] => [`kind ${kind}`, { kind }]),
    ["a doubt answered", { doubt: answer(true, "shown") }],
    ["a doubt refused with a reason", { doubt: answer(false, "not shown") }],
    ["a condition with its line", { conditions: [{ condition: "x over max", line: "expect(clamp(5, 0, 3)).toBe(3);" }] }],
    ["a condition with no line (null)", { conditions: [{ condition: "x over max", line: null }] }],
    ["several conditions", { conditions: [{ condition: "a", line: "l1" }, { condition: "b", line: null }] }],
    ["a member with its line, masked or not", { members: [{ member: "max", line: "expect(clamp(5, 0, 3)).toBe(3);", masked: false }, { member: "min", line: null, masked: true }] }],
    ["an id nobody asked (the reader drops it)", { id: "99" }],
  ];
  for (const [name, over] of variations) {
    it(name, () => {
      const reply = { answers: [entry(over)] };
      const text = JSON.parse(JSON.stringify(reply)) as unknown; // `undefined` members are gone, as in a reply on the wire
      expect(notMalformed(text), "the reader reads it").toBe(true);
      expect(admitsTest(text), JSON.stringify(admitsTest.errors)).toBe(true);
    });
  }

  it("admits an empty list, one answer for each of several ids, and a repeated id (the reader decides what a repeat means)", () => {
    for (const reply of [{ answers: [] }, { answers: [entry({ id: "1" }), entry({ id: "2" })] }, { answers: [entry(), entry()] }]) expect(admitsTest(reply)).toBe(true);
  });

  it("the replies the reader accepts and the schema does not admit are exactly these, none of them a reply the prompt asks for", () => {
    const accepted: Array<[string, unknown]> = [
      ["a `gap` in checks (the reader drops it: a gap is Rovara's to set)", { answers: [entry({ checks: { ...answer(true), gap: "member_masked" } })] }],
      ["an extra key in a condition entry (ignored)", { answers: [entry({ conditions: [{ condition: "c", line: null, why: "x" }] })] }],
      ["an extra key in a member entry (ignored)", { answers: [entry({ members: [{ member: "m", line: null, masked: false, why: "x" }] })] }],
      ["a kind spelled another way (`Behavior`: read as behaviour)", { answers: [entry({ kind: "Behavior" })] }],
      ["a kind that is no kind (read as none)", { answers: [entry({ kind: "something" })] }],
    ];
    for (const [name, reply] of accepted) {
      expect(notMalformed(reply), `${name}: the reader accepts it`).toBe(true);
      expect(admitsTest(reply), `${name}: the schema does not`).toBe(false);
    }
  });

  it("the reader still refuses what it refused: a schema-valid reply is read by the same strict reader, and nothing becomes easier to reach", () => {
    const stillRefused: unknown[] = [
      { answers: [entry({ conditions: [{ condition: "", line: null }] })] },
      { answers: [entry({ checks: answer(false, "") })] },
      { answers: [entry({ failsForRightReason: answer(false, "  ") })] },
    ];
    for (const reply of stillRefused) {
      expect(admitsTest(reply), "the schema admits it").toBe(true);
      expect(readsTest(reply), "the reader still refuses it").toEqual({ ran: false, failure: "malformed" });
    }
    // and what the schema refuses is wrong in the format itself
    for (const reply of [{ answers: [entry({ checks: { pass: "yes", reason: "r" } })] }, { answers: [entry({ members: [{ member: "m", line: null, masked: "no" }] })] }, { answers: [{ ...entry(), extra: 1 }] }, { answers: [entry()], more: [] }]) expect(admitsTest(reply)).toBe(false);
  });
});

describe("the kind review's schema admits every reply the reader accepts", () => {
  const KREQ = [{ id: "1", text: "the README names the setup", plannedKind: "file-text" as const }];
  const reads = (reply: unknown) => { const outcome = kindOutcomesOfReply(reply, KREQ)["1"]!; return outcome.ran || outcome.failure !== "malformed"; };
  const cases: Array<[string, unknown]> = [
    ...REQUIREMENT_KINDS.map((kind): [string, unknown] => [`kind ${kind} alone`, { answers: [{ id: "1", kind }] }]),
    ["file-text with its text answer", { answers: [{ id: "1", kind: "file-text", says: answer(true, "it does") }] }],
    ["file-text refused with a reason", { answers: [{ id: "1", kind: "file-text", says: answer(false, "it does not") }] }],
    ["a text answer with another kind (ignored)", { answers: [{ id: "1", kind: "behaviour", says: answer(true) }] }],
    ["an id nobody asked", { answers: [{ id: "7", kind: "keep" }] }],
    ["no answers", { answers: [] }],
  ];
  for (const [name, reply] of cases) it(name, () => { expect(reads(reply)).toBe(true); expect(admitsKind(reply), JSON.stringify(admitsKind.errors)).toBe(true); });
  it("does not admit an extra key or a kind spelled another way (the reader accepts them, the prompt never asks)", () => {
    for (const reply of [{ answers: [{ id: "1", kind: "behaviour", note: "x" }] }, { answers: [{ id: "1", kind: "Behavior" }] }]) { expect(reads(reply)).toBe(true); expect(admitsKind(reply)).toBe(false); }
  });
});

describe("the schemas steer nothing and are constants", () => {
  const walk = (node: unknown, visit: (value: Record<string, unknown>) => void): void => {
    if (Array.isArray(node)) { node.forEach((inner) => { walk(inner, visit); }); return; }
    if (node !== null && typeof node === "object") { visit(node as Record<string, unknown>); Object.values(node).forEach((inner) => { walk(inner, visit); }); }
  };
  for (const [name, format] of [["test review", TEST_REVIEW_FORMAT], ["kind review", KIND_REVIEW_FORMAT]] as const) {
    it(`${name}: no default, description, example, const, title, length or count limit, and every object closed`, () => {
      walk(format.schema, (node) => {
        for (const word of ["default", "description", "examples", "example", "const", "title", "minLength", "maxLength", "maximum", "minimum", "maxItems", "pattern", "format", "$comment"]) expect(Object.keys(node), word).not.toContain(word);
        if (node["type"] === "object") expect(node["additionalProperties"]).toBe(false);
      });
      // the only boolean in either schema is the `false` that closes an object
      const booleans: unknown[] = [];
      walk(format.schema, (node) => { for (const [key, value] of Object.entries(node)) if (typeof value === "boolean") booleans.push([key, value]); });
      expect(booleans.every((pair) => (pair as [string, boolean])[0] === "additionalProperties" && (pair as [string, boolean])[1] === false)).toBe(true);
    });
    it(`${name}: a frozen constant, so its bytes never change from call to call`, () => {
      expect(Object.isFrozen(format)).toBe(true);
      expect(Object.isFrozen(format.schema)).toBe(true);
      expect(JSON.stringify(format)).toBe(JSON.stringify(JSON.parse(JSON.stringify(format))));
    });
  }

  /** The keys of a value, depth first, in order, the way the prompt's reply sentence lists them. */
  const keysOf = (schema: unknown): string[] => {
    const s = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown };
    if (s.properties !== undefined) return Object.entries(s.properties).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
    return s.items === undefined ? [] : keysOf(s.items);
  };
  const promptKeys = (sentence: string): string[] => [...sentence.matchAll(/\\?"(\w+)\\?":/gu)].map((match) => match[1]!);
  it("the properties come in the order the prompts list them", () => {
    const review = { call: async () => "", model: { model: undefined, sameModelAsChecked: false }, meter: async () => true, requirements: REQ, testDiff: DIFF, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } } as unknown as TestReviewInput;
    const sentence = (prompt: string) => /Reply with JSON only: (.*?), with exactly one answer/su.exec(prompt)![1]!;
    expect(keysOf(TEST_REVIEW_FORMAT.schema)).toEqual(promptKeys(sentence(testReviewPrompt(review, "B"))));
    expect(keysOf(KIND_REVIEW_FORMAT.schema)).toEqual(promptKeys(sentence(kindReviewPrompt({ requirements: [{ id: "1", text: "t", plannedKind: "detail" }], addedText: "" }, "B"))));
  });
});

describe("the reviews send the format, and read what comes back as before", () => {
  const seen: Array<{ format?: unknown; trace?: unknown; prompt: string }> = [];
  const callOf = (reply: string): TierReviewCall => async (input) => { seen.push({ format: input.format, trace: input.trace, prompt: input.prompt }); return reply; };
  const model = { model: undefined, sameModelAsChecked: false };

  it("the test review asks with its schema (the same constant object on every call), the meter is told the format, and a window shortened by the pass sends it too, and formatOff asks plain", async () => {
    seen.length = 0;
    const meterSeen: unknown[] = [];
    const base = { model, meter: async (_prompt: string, format?: unknown) => { meterSeen.push(format); return true as const; }, requirements: REQ, testDiff: DIFF, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } } as const;
    await reviewRovaraTest({ ...base, call: callOf(JSON.stringify({ answers: [entry()] })) });
    expect(seen[0]!.format).toBe(TEST_REVIEW_FORMAT);
    expect(meterSeen).toEqual([TEST_REVIEW_FORMAT]);
    seen.length = 0; meterSeen.length = 0;
    await reviewRovaraTest({ ...base, timeoutMs: REVIEW_TIMEOUT_MS - 1, call: callOf(JSON.stringify({ answers: [entry()] })) });
    expect(seen[0]!.format, "a window the pass shortened: the format is sent all the same").toBe(TEST_REVIEW_FORMAT);
    expect(meterSeen).toEqual([TEST_REVIEW_FORMAT]);
    seen.length = 0; meterSeen.length = 0;
    await reviewRovaraTest({ ...base, formatOff: true, call: callOf(JSON.stringify({ answers: [entry()] })) });
    expect(seen[0]!.format, "an item asked plain").toBeUndefined();
    expect(seen[0]!.trace, "no format asked for: no trace, today's input").toBeUndefined();
    expect(meterSeen, "and the meter is asked as before").toEqual([undefined]);
  });

  it("the prompts are byte-identical with and without the format on the call (the format rides beside the prompt, never in it)", async () => {
    const withFormat: string[] = [];
    const base = { model, meter: async () => true as const, requirements: REQ, testDiff: DIFF, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } } as const;
    await reviewRovaraTest({ ...base, call: async (input: { prompt: string }) => { withFormat.push(input.prompt); return "{\"answers\":[]}"; } });
    const prompt = withFormat[0]!;
    expect(prompt).not.toMatch(/json_schema|output_config|additionalProperties/u);
    expect(prompt.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "B")).toBe(testReviewPrompt({ ...base, call: async () => "" } as unknown as TestReviewInput, "B").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "B"));
  });

  it("the kind review asks with its own schema, and plain when told to", async () => {
    seen.length = 0;
    const requirements = [{ id: "1", text: "the README says so", plannedKind: "file-text" as const }];
    await reviewKinds({ call: callOf("{\"answers\":[]}"), model, meter: async () => true, requirements, addedText: "+hello" });
    expect(seen[0]!.format).toBe(KIND_REVIEW_FORMAT);
    await reviewKinds({ call: callOf("{\"answers\":[]}"), model, meter: async () => true, requirements, addedText: "+hello", formatOff: true });
    expect(seen[1]!.format).toBeUndefined();
  });

  it("an unreadable reply's note says, in one fixed word, what the call did about the format (the test review and the kind review)", async () => {
    const asked = (word: string): TierReviewCall => async (input) => { if (input.trace !== undefined) input.trace.format = word as "sent"; return "this is not json at all"; };
    const notes: Array<{ replyFormat?: string }> = [];
    const base = { model, meter: async () => true as const, requirements: REQ, testDiff: DIFF, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } }, onUnreadable: (note: { replyFormat?: string }) => { notes.push(note); } } as const;
    await reviewRovaraTest({ ...base, call: asked("sent") });
    await reviewRovaraTest({ ...base, formatOff: true, call: asked("sent") });
    const requirements = [{ id: "1", text: "the README says so", plannedKind: "file-text" as const }];
    await reviewKinds({ call: asked("sent"), model, meter: async () => true, requirements, addedText: "+x", onUnreadable: (note) => { notes.push(note); } });
    await reviewKinds({ call: asked("sent"), model, meter: async () => true, requirements, addedText: "+x", formatOff: true, onUnreadable: (note) => { notes.push(note); } });
    expect(notes.map((note) => note.replyFormat)).toEqual(["sent", "plain", "sent", "plain"]);
  });

  it("a timeout or a failure after the send of a call that carried the format is asked again (`format_unanswered`, not final), never the final `sent_unanswered`; without the format it is final as before", () => {
    const tagged = <T extends TierReviewTimeout | TierReviewNoRetry>(error: T, schemaSent: boolean): T => { error.schemaSent = schemaSent; return error; };
    expect(callFailureOf(tagged(new TierReviewTimeout(), true), false)).toBe(FORMAT_UNANSWERED);
    expect(callFailureOf(tagged(new TierReviewNoRetry(), true), false)).toBe(FORMAT_UNANSWERED);
    expect(callFailureOf(tagged(new TierReviewTimeout(), true), true), "the pass's end shortened a call that carried the format: the format's word, so the next ask is plain").toBe(FORMAT_UNANSWERED);
    expect(callFailureOf(tagged(new TierReviewTimeout(), false), true), "the pass's end shortened a plain call: as before").toBe(CUT_SHORT);
    expect(callFailureOf(tagged(new TierReviewTimeout(), false), false)).toBe(SENT_UNANSWERED);
    expect(callFailureOf(tagged(new TierReviewNoRetry(), false), false)).toBe(SENT_UNANSWERED);
    expect(callFailureOf(new TierReviewAnswerCut("{"), false), "a cut answer keeps its own word").toBe("answer_cut");
  });

  it("through the reviews: a call with the format that times out is not final; the same call without the format is", async () => {
    const hang = (schemaSent: boolean): TierReviewCall => async (input) => { if (input.trace !== undefined) input.trace.schemaSent = schemaSent; throw Object.assign(new TierReviewNoRetry(), {}); };
    const base = { model, meter: async () => true as const, requirements: REQ, testDiff: DIFF, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } } as const;
    expect((await reviewRovaraTest({ ...base, call: hang(true) }))["1"]).toEqual({ ran: false, failure: FORMAT_UNANSWERED });
    expect((await reviewRovaraTest({ ...base, call: hang(false) }))["1"]).toEqual({ ran: false, failure: SENT_UNANSWERED });
    const kinds = (schemaSent: boolean) => reviewKinds({ call: hang(schemaSent), model, meter: async () => true, requirements: [{ id: "1", text: "the README says so", plannedKind: "file-text" }], addedText: "+x" });
    expect((await kinds(true))["1"]).toEqual({ ran: false, failure: FORMAT_UNANSWERED });
    expect((await kinds(false))["1"]).toEqual({ ran: false, failure: SENT_UNANSWERED });
  });
});

describe("callWithDeadline and the format", () => {
  it("sends the format and a trace whatever the window, and tells the meter the same; a call with no format is today's call", async () => {
    const calls: Array<Record<string, unknown>> = []; const meters: unknown[][] = [];
    const call: TierReviewCall = async (input) => { calls.push({ ...input }); return "ok"; };
    const meter = async (...args: unknown[]) => { meters.push(args); return true as const; };
    await callWithDeadline(call, { model: undefined, prompt: "p", purpose: "code_review", format: TEST_REVIEW_FORMAT }, REVIEW_TIMEOUT_MS, meter);
    expect(calls[0]!["format"]).toBe(TEST_REVIEW_FORMAT);
    expect(calls[0]!["trace"]).toEqual({ schemaSent: false, format: "plain" });
    expect(meters[0]).toEqual(["p", TEST_REVIEW_FORMAT]);
    await callWithDeadline(call, { model: undefined, prompt: "p", purpose: "code_review", format: TEST_REVIEW_FORMAT }, REVIEW_TIMEOUT_MS - 1, meter);
    expect(calls[1]!["format"], "a window the pass shortened").toBe(TEST_REVIEW_FORMAT);
    expect(meters[1]).toEqual(["p", TEST_REVIEW_FORMAT]);
    await callWithDeadline(call, { model: undefined, prompt: "p", purpose: "code_review" }, REVIEW_TIMEOUT_MS, meter);
    expect(Object.keys(calls[2]!).sort(), "no format asked for: today's input exactly").toEqual(["model", "prompt", "purpose", "signal"]);
    expect(meters[2], "today's one-argument meter call").toEqual(["p"]);
  });

  it("a deadline that passes while the request carried the format is a timeout that says so; one that did not carry it says not", async () => {
    vi.useFakeTimers();
    try {
      const sentWith: TierReviewCall = (input) => { if (input.trace !== undefined) input.trace.schemaSent = true; return new Promise<string>(() => undefined); };
      const pending = callWithDeadline(sentWith, { model: undefined, prompt: "p", purpose: "code_review", format: TEST_REVIEW_FORMAT }, REVIEW_TIMEOUT_MS);
      const caught = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(REVIEW_TIMEOUT_MS + 1);
      const error = await caught;
      expect(error).toBeInstanceOf(TierReviewTimeout);
      expect((error as TierReviewTimeout).schemaSent).toBe(true);
      const never: TierReviewCall = () => new Promise<string>(() => undefined);
      const other = callWithDeadline(never, { model: undefined, prompt: "p", purpose: "code_review", format: TEST_REVIEW_FORMAT }, REVIEW_TIMEOUT_MS).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(REVIEW_TIMEOUT_MS + 1);
      expect((await other as TierReviewTimeout).schemaSent).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

describe("the meter of a review passes the format on, and the price counts its bytes", () => {
  it("meterOf hands the format to the install's meter, and nothing extra when there is none", async () => {
    const seenByMeter: Array<Record<string, unknown>> = [];
    const deps = { tierReviewMeter: async (input: Record<string, unknown>) => { seenByMeter.push(input); return "no_room" as const; } };
    const meter = meterOf(deps as never, { taskId: "t1" } as never, { model: undefined, sameModelAsChecked: false }, "digest", 10);
    expect(await meter("prompt", TEST_REVIEW_FORMAT)).toBe("no_room");
    expect(await meter("prompt")).toBe("no_room");
    expect(seenByMeter[0]!["format"]).toBe(TEST_REVIEW_FORMAT);
    expect(Object.keys(seenByMeter[1]!)).not.toContain("format");
  });

  it("gatewayCallUsd: the output_config adds exactly its bytes (at the widest input rate), and nothing when there is none", () => {
    const price = runPriceFor("claude-sonnet-4-6");
    const call = { system: "", user: "u", maxOutputTokens: 100 };
    const cfg = { format: KIND_REVIEW_FORMAT };
    const costOf = (bytes: number) => Math.ceil((bytes + 256) * 30 + 100 * 40);
    const body = { model: "claude-sonnet-4-6", max_tokens: 100, system: "", messages: [{ role: "user", content: "u" }] };
    const bare = gatewayCallUsd(price, call)!;
    expect(Math.round(bare * 1e6)).toBe(costOf(Buffer.byteLength(JSON.stringify(body))));
    expect(gatewayCallUsd(price, { ...call, outputConfig: undefined })).toBe(bare);
    expect(Math.round(gatewayCallUsd(price, { ...call, outputConfig: cfg })! * 1e6)).toBe(costOf(Buffer.byteLength(JSON.stringify({ ...body, output_config: cfg }))));
  });
});
