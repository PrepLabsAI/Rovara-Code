// OP-RULES 1227 (H2): a complete reply that does not read is asked ONCE more (kept as `answer_cut`), unless what can be seen of it shows a "no" or could hide one (then it stays `malformed`, and the run keeps it as `answer_cut_again`, final). The table below is the cases that
// must stay a no / not proven, and the ones that are asked again. Every row is also read by the whole-reply reader: a readable answer is never touched. No paid call: the reviewer is a script.
import { describe, expect, it } from "vitest";
import { outcomesOfReply } from "../../packages/broker/src/core/build-step/test-review.js";
import { jsonIn } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { PASSED } from "../support/cut-world-1225.js";
import { reqsOf, replyKept } from "../support/unreadable-ask-1227.js";

const J = JSON.stringify;
const entry = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ id, ...PASSED, ...over });
const without = (id: string, ...keys: string[]): Record<string, unknown> => { const value: Record<string, unknown> = entry(id); for (const key of keys) delete value[key]; return value; };
const reply = (...entries: object[]): string => J({ answers: entries });

type Row = [label: string, text: string, expected: Record<string, string>, misread?: string, plannedKind?: "keep" | "behaviour" | "detail"];
const ALL = (value: string) => ({ "1": value, "2": value, "3": value });
const ROWS: Row[] = [
  // ---- asked once more: every entry would count, and nothing else in the reply holds a word, a number, a false or a null
  ["a list on its own, every entry counts", J([entry("1"), entry("2"), entry("3")]), ALL("ask"), "wrong_shape"],
  ["a list on its own in one fence", "```json\n" + J([entry("1"), entry("2"), entry("3")]) + "\n```", ALL("ask"), "wrong_shape"],
  ["a list on its own in a fence, blank lines around it", "\n\n```json\n" + J([entry("1"), entry("2"), entry("3")]) + "\n```\n\n", ALL("ask"), "wrong_shape"],
  ["a list on its own, spaces around it", "  \n" + J([entry("1"), entry("2"), entry("3")]) + "\n  ", ALL("ask"), "wrong_shape"],
  ["a reply that is only the start of the format", "{\"answers\":[", ALL("ask"), "not_json"],
  ["an empty reply (nothing in it shows a no)", "", ALL("ask"), "not_json"],
  ["a reply cut at an entry's end with no cut flag", `{"answers":[${J(entry("1"))},`, ALL("ask"), "not_json"],
  ["a reply cut after two entries, no cut flag", `{"answers":[${J(entry("1"))},${J(entry("2"))},`, ALL("ask"), "not_json"],
  // ---- stays final: any key beside answers (its name or its words can carry a no), even one that holds only true
  ["an extra key beside answers that holds only true", J({ answers: [entry("1"), entry("2"), entry("3")], complete: true }), ALL("stopped"), "wrong_shape"],
  ["an extra object of true beside answers", J({ answers: [entry("1"), entry("2"), entry("3")], meta: { done: true } }), ALL("stopped"), "wrong_shape"],
  ["a rejected key that is true", J({ answers: [entry("1"), entry("2"), entry("3")], rejected: true }), ALL("stopped"), "wrong_shape"],
  ["a concerns key that is true", J({ answers: [entry("1"), entry("2"), entry("3")], hasConcerns: true }), ALL("stopped"), "wrong_shape"],
  ["a not-verified key that is true", J({ answers: [entry("1"), entry("2"), entry("3")], notVerified: true }), ALL("stopped"), "wrong_shape"],
  ["a not-verified key that names a requirement", J({ answers: [entry("1"), entry("2"), entry("3")], not_verified: { "2": true } }), ALL("stopped"), "wrong_shape"],
  ["a key in another language that says it failed", J({ answers: [entry("1"), entry("2"), entry("3")], echec: true }), ALL("stopped"), "wrong_shape"],
  ["a failed key with a requirement", J({ answers: [entry("1"), entry("2"), entry("3")], failed: { requirement: "2" } }), ALL("stopped"), "wrong_shape"],
  ["an empty extra key", J({ answers: [entry("1"), entry("2"), entry("3")], flagged: {} }), ALL("stopped"), "wrong_shape"],
  ["a verdict key that overrides the entries", J({ answers: [entry("1"), entry("2"), entry("3")], overall: true, overrides: [] }), ALL("stopped"), "wrong_shape"],
  // ---- stays final: a sentence outside the list (before or after it, bare or in the fence) can say a no in words
  ["a sentence that says no, then the list in a fence", "Requirement 1 is not checked by this test.\n```json\n" + J([entry("1"), entry("2"), entry("3")]) + "\n```", ALL("stopped"), "wrong_shape"],
  ["the list in a fence, then a sentence that says no", "```json\n" + J([entry("1"), entry("2"), entry("3")]) + "\n```\nRequirement 2 is not checked by this test.", ALL("stopped"), "wrong_shape"],
  ["a sentence that says no, then a fenced {answers, complete}", "Requirement 1 is not checked by this test.\n```json\n" + J({ answers: [entry("1"), entry("2"), entry("3")], complete: true }) + "\n```", ALL("stopped"), "wrong_shape"],
  ["a harmless sentence before the list in a fence", "Here is my review.\n```json\n" + J([entry("1"), entry("2"), entry("3")]) + "\n```", ALL("stopped"), "wrong_shape"],
  ["two fences", "```json\n" + J([entry("1")]) + "\n```\n```json\n" + J([entry("2"), entry("3")]) + "\n```", ALL("stopped"), "wrong_shape"],
  // ---- stays final: a word, a number, a false, a null or a key that could say no, beside entries that all count
  ["an extra key with a word", J({ answers: [entry("1"), entry("2"), entry("3")], summary: "ok" }), ALL("stopped"), "wrong_shape"],
  ["an extra key with a word that says no", J({ answers: [entry("1"), entry("2"), entry("3")], summary: "requirement 2 is not checked" }), ALL("stopped"), "wrong_shape"],
  ["an extra key that holds a false", J({ answers: [entry("1"), entry("2"), entry("3")], ok: false }), ALL("stopped"), "wrong_shape"],
  ["an extra key that holds a number", J({ answers: [entry("1"), entry("2"), entry("3")], confidence: 0.9 }), ALL("stopped"), "wrong_shape"],
  ["an extra key that holds a null", J({ answers: [entry("1"), entry("2"), entry("3")], error: null }), ALL("stopped"), "wrong_shape"],
  ["an extra key that holds a list of ids", J({ answers: [entry("1"), entry("2"), entry("3")], failed: ["2"] }), ALL("stopped"), "wrong_shape"],
  ["a list on its own, with a no in an entry", J([entry("1"), entry("2", { real: { pass: false, reason: "mocks it" } }), entry("3")]), ALL("stopped"), "wrong_shape"],
  ["a list on its own, an entry that does not read", J([entry("1"), without("2", "members"), entry("3")]), ALL("stopped"), "wrong_shape"],
  ["a list on its own, an entry for an id nobody asked", J([entry("1"), entry("2"), entry("3"), entry("9")]), ALL("stopped"), "wrong_shape"],
  ["a list on its own, an entry with no id", J([entry("1"), entry("2"), without("3", "id")]), ALL("stopped"), "wrong_shape"],
  ["a list on its own, one id twice", J([entry("1"), entry("2"), entry("2"), entry("3")]), ALL("stopped"), "wrong_shape"],
  ["a list on its own, one requirement left out", J([entry("1"), entry("3")]), ALL("stopped"), "wrong_shape"],
  ["a key written twice in an entry (the kind)", `[${J(entry("1"))},${J(entry("2")).replace(/\}$/u, ',"kind":"keep"}')},${J(entry("3"))}]`.replace('"id":"2"', '"id":"2","kind":"behaviour"'), ALL("stopped"), "wrong_shape"],
  ["a no hidden by a key written twice (the later one passes)", `{"answers":[${J(entry("1"))},{"id":"2","checks":{"pass":false,"reason":"r"},"checks":{"pass":true,"reason":"r"}}],"complete":true}`, ALL("stopped"), "wrong_shape"],
  ["a reply that is JSON and not the format", J({ result: "looks fine" }), ALL("stopped"), "wrong_shape"],
  ["a JSON reply that is not the format and holds a no", J({ results: [{ id: "1", pass: false }] }), ALL("stopped"), "wrong_shape"],
  // ---- stays final: an entry that does not read itself (its reason can say no in any words)
  ["entry 2 left out its members, the rest pass", reply(entry("1"), without("2", "members"), entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["entry 2 left out its conditions, the rest pass", reply(entry("1"), without("2", "conditions"), entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["entry 2 left out a question, the rest pass", reply(entry("1"), without("2", "real"), entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["entry 2 shows a no and also left out its members", reply(entry("1"), { ...without("2", "members"), real: { pass: false, reason: "mocks it" } }, entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["a pass that is the word yes (not true)", reply(entry("1"), { ...without("2", "members"), checks: { pass: "yes", reason: "r" } }, entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["a masked member and no conditions", reply(entry("1"), { ...without("2", "conditions"), members: [{ member: "a", line: "x", masked: true }] }, entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["a condition with no line found, and no members", reply(entry("1"), { ...without("2", "members"), conditions: [{ condition: "a queue", line: null }] }, entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["a reason in another language that says no, members left out", reply(entry("1"), { ...without("2", "members"), checks: { pass: true, reason: "le test ne verifie pas le texte" } }, entry("3")), { "1": "ran", "2": "stopped", "3": "ran" }, "entry"],
  ["an entry for an id nobody asked", reply(entry("1"), without("2", "members"), entry("9")), { "1": "ran", "2": "stopped", "3": "not_answered" }, "entry"],
  ["an entry with no id", reply(entry("1"), without("2", "members"), without("3", "id")), { "1": "ran", "2": "stopped", "3": "not_answered" }, "entry"],
  ["a requirement answered twice", reply(entry("1"), without("2", "members"), without("2", "members"), entry("3")), { "1": "ran", "2": "not_answered", "3": "ran" }, "entry"],
  ["a kind that disputes the planned kind, members left out", reply({ ...without("1", "members"), kind: "behaviour" }, entry("2"), entry("3")), { "1": "stopped", "2": "ran", "3": "ran" }, "entry", "keep"],
  ["a kind that is not a word", reply({ ...without("1", "members"), kind: 7 }, entry("2"), entry("3")), { "1": "stopped", "2": "ran", "3": "ran" }, "entry"],
  // ---- stays final: words, not the format, an empty reply, a start that is not the format
  ["prose only", "The tests look fine to me and I would approve them.", ALL("stopped"), "not_json"],
  ["prose saying no, no JSON", "The test does not check the requirement.", ALL("stopped"), "not_json"],
  ["a sentence that says no, then the start of the format", "Requirement 1 is not checked by this test.\n{\"answers\":[", ALL("stopped"), "not_json"],
  ["a harmless sentence, then a fence opened and cut", "Here is my review.\n```json\n{\"answers\":[", ALL("stopped"), "not_json"],
  ["words before the JSON", `Here you go: ${J({ answers: [entry("1"), entry("2"), entry("3")] })}`, ALL("stopped"), "not_json"],
  ["words before the JSON, with an extra key", `Here you go: ${J({ answers: [entry("1"), entry("2"), entry("3")], x: 1 })}`, ALL("stopped"), "not_json"],
  ["JSON with a syntax error and a false", `{"answers":[{"id":"1","checks":{"pass":false,"reason":"a "b" c"}}]}`, ALL("stopped"), "not_json"],
  ["a no in a second fenced block, the first block is a list", `\`\`\`json\n${J([entry("1"), entry("2"), entry("3")])}\n\`\`\`\nand also\n\`\`\`json\n${J({ answers: [entry("1", { real: { pass: false, reason: "x" } })] })}\n\`\`\``, ALL("stopped"), "wrong_shape"],
  ["an entry that never closes whose id is visible", `{"answers":[${J(entry("1"))},{"id":"2","checks":{"pass":true,"reason":"r"},`, { "1": "ask", "2": "stopped", "3": "ask" }, "not_json"],
  ["a cut reply whose complete entry shows a no", `{"answers":[${J(entry("1", { real: { pass: false, reason: "x" } }))},`, ALL("stopped"), "not_json"],
];

describe("an unreadable complete answer: asked once more, or final", () => {
  it.each(ROWS)("%s", async (_label, text, expected, misread, plannedKind) => {
    const { kept, notes } = await replyKept(text, ["1", "2", "3"], plannedKind);
    expect(kept).toEqual(expected);
    // A readable answer is read as it always was, row by row: what is not `ran` here was `malformed` or `not_answered` under the reader alone.
    const plain = outcomesOfReply(jsonIn(text), reqsOf(["1", "2", "3"], plannedKind), "+x", false);
    for (const [id, value] of Object.entries(kept)) expect(value === "ran" ? plain[id]!.ran : plain[id]!.ran === false).toBe(true);
    if (misread !== undefined && notes.length > 0) expect(notes[0]!.misread).toBe(misread);
    // The line holds numbers and fixed words, never a word of the reply.
    for (const note of notes) { expect(Object.keys(note).sort()).toEqual(["askAgain", "fence", "first", "last", "length", "misread", "parse", "replyFormat", "stopReason", "stopWhy", "stopped"]); for (const [key, value] of Object.entries(note)) if (typeof value === "string") expect(value, key).toMatch(/^[a-z_]+$/u); expect(note.length).toBe(text.length); expect(note.stopReason).toBe("complete"); }
  });

  it("the table is not one-sided: some rows are asked again and some are final", () => {
    const values = ROWS.flatMap((row) => Object.values(row[2]));
    expect(values).toContain("ask");
    expect(values).toContain("stopped");
  });
});
