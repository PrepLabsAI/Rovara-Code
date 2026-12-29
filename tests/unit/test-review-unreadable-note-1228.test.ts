// OP-SCHEMA 1228 (step 1): the log line of an unreadable reply names WHY it was not asked again, how it fails to parse, its fence and the kind of its first and last character: fixed words only. The text of the reply and the parser's
// message are never in it. Made-up replies; no paid call. Every row also checks what is kept for the requirement, so the words are tied to the real decision.
import { describe, expect, it } from "vitest";
import { shapeOf } from "../../packages/broker/src/core/build-step/unreadable-ask.js";
import { reviewKinds } from "../../packages/broker/src/core/build-step/kind-review.js";
import type { UnreadableNote } from "../../packages/broker/src/core/build-step/unreadable-ask.js";
import { PASSED } from "../support/cut-world-1225.js";
import { replyKept } from "../support/unreadable-ask-1227.js";

const J = JSON.stringify;
const entry = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ id, ...PASSED, ...over });
const ONE = ["1"];
const lacking = (id: string): Record<string, unknown> => { const value = entry(id); delete value["real"]; return value; };
/** A reply with one entry whose first reason is `reason` written as it is (the caller decides what is escaped). */
const withReason = (reason: string): string => J({ answers: [entry("1")] }).replace(/"reason":"[^"]*"/u, `"reason":"${reason}"`);

describe("the unreadable-reply line says why, in words", () => {
  const rows: Array<[string, string, { stopWhy: string; parse: string; fence: string; first: string; last: string; misread: string; kept: string }]> = [
    ["a quote inside a reason", withReason("calls \"gcd\" twice"), { stopWhy: "entry_unparsed", parse: "text_after_quote", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["a raw newline in a reason", withReason("line one\nline two"), { stopWhy: "entry_unparsed", parse: "bad_control", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["a bad escape in a reason", withReason("matches \\d+ here"), { stopWhy: "entry_unparsed", parse: "bad_escape", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["a trailing comma", J({ answers: [entry("1")] }).replace(/\]\}$/u, ",]}"), { stopWhy: "list_shape", parse: "unexpected_token", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["one closing brace too many", `${J({ answers: [entry("1")] })}}`, { stopWhy: "list_shape", parse: "trailing_text", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["a sentence before bare JSON", `Here is my review: ${J({ answers: [entry("1")] })}`, { stopWhy: "start_not_format", parse: "starts_with_text", fence: "none", first: "letter", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["an upper-case fence tag", "```JSON\n" + J({ answers: [entry("1")] }) + "\n```", { stopWhy: "start_not_format", parse: "starts_with_text", fence: "other", first: "backtick", last: "backtick", misread: "not_json", kept: "stopped" }],
    ["the word false in a reason of an unparsed reply", withReason("never \"false\" here"), { stopWhy: "shows_no", parse: "text_after_quote", fence: "none", first: "open_brace", last: "close_brace", misread: "not_json", kept: "stopped" }],
    ["JSON that is an object with another key", J({ answers: [entry("1")], extra: 1 }), { stopWhy: "not_a_bare_list", parse: "ok", fence: "none", first: "open_brace", last: "close_brace", misread: "wrong_shape", kept: "stopped" }],
    ["a bare list with text beside it", `Done.\n${J([entry("1")])}`, { stopWhy: "start_not_format", parse: "starts_with_text", fence: "none", first: "letter", last: "close_bracket", misread: "not_json", kept: "stopped" }],
    ["a bare list in a fence with a sentence after it", "```json\n" + J([entry("1")]) + "\n```\nThat is all.", { stopWhy: "text_outside_list", parse: "ok", fence: "json", first: "backtick", last: "other", misread: "wrong_shape", kept: "stopped" }],
    ["a bare list whose entry says no", J([entry("1", { real: { pass: false, reason: "mocked" } })]), { stopWhy: "entry_not_counting", parse: "ok", fence: "none", first: "open_bracket", last: "close_bracket", misread: "wrong_shape", kept: "stopped" }],
    ["a bare list with an id nobody asked", J([entry("9")]), { stopWhy: "id_bad", parse: "ok", fence: "none", first: "open_bracket", last: "close_bracket", misread: "wrong_shape", kept: "stopped" }],
    ["a bare list that holds only an entry for another id and one for the asked id", J([entry("1"), entry("1")]), { stopWhy: "id_bad", parse: "ok", fence: "none", first: "open_bracket", last: "close_bracket", misread: "wrong_shape", kept: "stopped" }],
    ["a bare list that counts (asked again)", J([entry("1")]), { stopWhy: "none", parse: "ok", fence: "none", first: "open_bracket", last: "close_bracket", misread: "wrong_shape", kept: "ask" }],
    ["an empty reply (asked again)", "", { stopWhy: "none", parse: "starts_with_text", fence: "none", first: "none", last: "none", misread: "not_json", kept: "ask" }],
  ];
  for (const [label, text, want] of rows) {
    it(label, async () => {
      const { kept, notes } = await replyKept(text, ONE);
      expect(kept["1"]).toBe(want.kept);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ stopWhy: want.stopWhy, parse: want.parse, fence: want.fence, first: want.first, last: want.last, misread: want.misread, stopReason: "complete", length: text.length });
    });
  }

  it("names the first reason when a list has several (an id nobody asked beats an entry that says no)", async () => {
    const { notes } = await replyKept(J([entry("9"), entry("1", { real: { pass: false, reason: "mocked" } })]), ONE);
    expect(notes[0]).toMatchObject({ stopWhy: "id_bad" });
  });

  it("a reply cut with no flag: the first stop is named, and an entry cut before its id is a cut entry", async () => {
    const first = await replyKept(`{"answers":[${J(lacking("1"))},{"id":"2","checks":`, ["1", "2"]);
    expect(first.kept).toEqual({ "1": "stopped", "2": "stopped" });
    expect(first.notes[0]).toMatchObject({ stopWhy: "entry_not_counting", misread: "not_json", askAgain: 0, stopped: 2 });
    const second = await replyKept(`{"answers":[${J(entry("1"))},{"che`, ["1", "2"]);
    expect(second.kept).toEqual({ "1": "ask", "2": "stopped" });
    expect(second.notes[0]).toMatchObject({ stopWhy: "entry_cut", askAgain: 1, stopped: 1 });
    const third = await replyKept(`{"answers":[${J(entry("1"))},{"id":"2","che`, ["1", "2"]);
    expect(third.kept).toEqual({ "1": "ask", "2": "stopped" });
    expect(third.notes[0]).toMatchObject({ stopWhy: "entry_cut", askAgain: 1, stopped: 1 });
    const fourth = await replyKept(`{"answers":[${J(entry("1"))},`, ["1", "2"]);
    expect(fourth.kept).toEqual({ "1": "ask", "2": "ask" });
    expect(fourth.notes[0]).toMatchObject({ stopWhy: "none", askAgain: 2, stopped: 0 });
  });

  it("a reply cut with no flag that holds an entry for an id nobody asked", async () => {
    const { kept, notes } = await replyKept(`{"answers":[${J(entry("9"))},`, ["1", "2"]);
    expect(kept).toEqual({ "1": "stopped", "2": "stopped" });
    expect(notes[0]).toMatchObject({ stopWhy: "id_bad", misread: "not_json" });
  });

  it("names a requirement the list leaves out", async () => {
    const { kept, notes } = await replyKept(J([entry("1")]), ["1", "2"]);
    expect(kept).toEqual({ "1": "stopped", "2": "stopped" });
    expect(notes[0]).toMatchObject({ stopWhy: "target_missing", askAgain: 0, stopped: 2 });
  });

  it("never holds any text of the reply or the parser's message", async () => {
    const secret = "zebra-quartz-7731";
    for (const text of [withReason(`calls "${secret}" twice`), `${secret} ${J({ answers: [entry("1")] })}`, withReason(`line\n${secret}`), J({ answers: [entry("1")], [secret]: 1 })]) {
      const { notes } = await replyKept(text, ONE);
      const line = J(notes);
      expect(line).not.toContain(secret);
      expect(line).not.toMatch(/position|Unexpected|Expected|JSON|token|column/u);
      for (const value of Object.values(notes[0]!)) expect(typeof value === "number" || /^[a-z_]+$/u.test(String(value))).toBe(true);
    }
  });

  it("names the class of a parse error by its kind, whatever the position", () => {
    expect(shapeOf("{\"a\":\"x").parse).toBe("unterminated_string");
    expect(shapeOf("{\"a\":").parse).toBe("unexpected_end");
    expect(shapeOf("{\"a\":1} tail").parse).toBe("trailing_text");
    expect(shapeOf("{a:1}").parse).toBe("bad_punctuation");
    expect(shapeOf("{\"a\" 1}").parse).toBe("bad_punctuation");
    expect(shapeOf("{\"a\":tru}").parse).toBe("unexpected_token");
    expect(shapeOf("{\"a\":\"x\"?}").parse).toBe("bad_punctuation");
    expect(shapeOf("{\"a\":\"x\"9}").parse).toBe("text_after_quote");
    expect(shapeOf("[1,2]").parse).toBe("ok");
    expect(shapeOf("```json\n[1]\n```").parse).toBe("ok");
    expect(shapeOf("```json\n{\"a\":}\n```")).toMatchObject({ parse: "unexpected_token", fence: "json" });
  });

  it("classes the first and last character, never the character", () => {
    expect(shapeOf("  \n3 apples ?  ")).toMatchObject({ first: "digit", last: "other" });
    expect(shapeOf("\"x\"")).toMatchObject({ first: "quote", last: "quote" });
    expect(shapeOf("é]")).toMatchObject({ first: "letter", last: "close_bracket" });
    expect(shapeOf("[x}")).toMatchObject({ first: "open_bracket", last: "close_brace" });
  });

  it("the kind review's line carries the same words", async () => {
    const notes: UnreadableNote[] = [];
    const text = "{\"answers\":[{\"id\":\"1\",\"kind\":\"file-text\",\"says\":{\"pass\":true,\"reason\":\"the \"Run\" line is there\"}}]}";
    const answers = await reviewKinds({ call: async () => text, model: { model: undefined, sameModelAsChecked: false }, requirements: [{ id: "1", text: "The README has a Troubleshooting section", plannedKind: "file-text" }], addedText: "+x", meter: async () => true, onUnreadable: (note) => { notes.push(note); } });
    expect(answers["1"]).toMatchObject({ ran: false, failure: "malformed" });
    expect(notes).toEqual([{ length: text.length, stopReason: "complete", misread: "not_json", askAgain: 0, stopped: 1, stopWhy: "entry_unparsed", parse: "text_after_quote", fence: "none", first: "open_brace", last: "close_brace", replyFormat: "plain" }]);
  });
});
