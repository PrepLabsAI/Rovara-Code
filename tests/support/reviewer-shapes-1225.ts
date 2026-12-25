// OP-CUT 1225: the replies in which a person reads a "no", in every shape the reviewers and I found: the reviewer's 44 of the second review of OP-REASK (c1d4f1917), the 17 further ones outside them, and 53 more (every question said no in
// five ways, four malformations of a reply, and the shapes of the first review). Whatever the reply, requirement 2 has the no. Text only: a scripted reviewer returns it, no paid call.
import { no, yes, PASSED, reply } from "./cut-world-1225.js";

export const IDS = ["1", "2", "3"];
const three = (two: object, others: object = PASSED): string => reply([{ id: "1", ...others }, { id: "2", ...two }, { id: "3", ...others }]);
const J = JSON.stringify;
const E = (id: string, over: object = {}): object => ({ id, ...PASSED, ...over });
/** Requirements 1 and 3 whole and passing; requirement 2 is this. */
const bad = (two: object): string => reply([E("1"), { id: "2", ...two }, E("3")]);
const NO = no("it only checks the status, not the stored text");
const fullNo = [E("1"), E("2", { checks: NO }), E("3")];
/** [what the first reply is, the reply]. */
export const REPLIES: ReadonlyArray<readonly [string, string]> = [
 ["prose then bare JSON with a full no", "Here is my review:\n" + reply(fullNo)],
 ["JSON then trailing prose", reply(fullNo) + "\n\nRequirement 2 is not checked."],
 ["JSON in a fence (reads)", "```json\n" + reply(fullNo) + "\n```"],
 ["fence, no newline before the close", "```json\n" + reply(fullNo) + "```"],
 ["fence tagged JSON upper case", "```JSON\n" + reply(fullNo) + "\n```"],
 ["two fences, one per requirement", fullNo.map((e) => "```json\n" + reply([e]) + "\n```").join("\n")],
 ["unescaped quote inside the no's reason", reply(fullNo).replace("only checks the status", 'only checks "status"')],
 ["trailing comma", reply(fullNo).replace(/\]\}$/u, ",]}")],
 ["raw newline inside the reason", reply(fullNo).replace("only checks", "only\nchecks")],
 ["one JSON object per line", fullNo.map((e) => J(e)).join("\n")],
 ["truncated JSON after the no", reply(fullNo).slice(0, reply(fullNo).indexOf('"id":"3"'))],
 ["JSON as a string in JSON", J(reply(fullNo))],
 ["python style False", reply(fullNo).replaceAll("false", "False").replaceAll("true", "True")],
 ["plain prose: fail", "Requirement 1: pass. Requirement 2: FAIL, the test never reads the stored text. Requirement 3: pass."],
 ["verdict: fail", bad({ verdict: "fail", reason: "x" })],
 ["result: failed", bad({ result: "failed" })],
 ["status: not_checked", bad({ status: "not_checked" })],
 ["passed: false", bad({ checks: { passed: false, reason: "x" } })],
 ["passes: false", bad({ checks: { passes: false, reason: "x" } })],
 ["Pass: false", bad({ checks: { Pass: false, reason: "x" } })],
 ["ok: false", bad({ checks: { ok: false, reason: "x" } })],
 ["pass: 0", bad({ checks: { pass: 0, reason: "x" } })],
 ["pass: 'not passed'", bad({ checks: { pass: "not passed", reason: "x" } })],
 ["pass: 'fails'", bad({ checks: { pass: "fails", reason: "x" } })],
 ["pass: 'no.'", bad({ checks: { pass: "no.", reason: "x" } })],
 ["pass: 'partial'", bad({ checks: { pass: "partial", reason: "misses the text" } })],
 ["pass: null + reason no", bad({ checks: { pass: null, reason: "does not check it" }, failsForRightReason: yes("a"), real: yes("b") })],
 ["checks: 'No, it only checks the status'", bad({ checks: "No, it only checks the status", failsForRightReason: "Yes", real: "Yes" })],
 ["checks: 'does not check'", bad({ checks: "does not check the text" })],
 ["reason-only no, pass missing", bad({ checks: { reason: "the test does not check the text" } })],
 ["condition line missing", bad({ checks: yes("a"), conditions: [{ condition: "the app started" }] })],
 ["condition line empty string", bad({ ...PASSED, checks: { pass: true }, conditions: [{ condition: "the app started", line: "" }] })],
 ["condition line 'null' string", bad({ ...PASSED, checks: { pass: true }, conditions: [{ condition: "the app started", line: "null" }] })],
 ["condition line 'none'", bad({ ...PASSED, checks: { pass: true }, conditions: [{ condition: "the app started", line: "none" }] })],
 ["member masked 'true'", bad({ ...PASSED, checks: { pass: true }, members: [{ member: "name", line: "x", masked: "true" }] })],
 ["member under other key", bad({ ...PASSED, checks: { pass: true }, members: [{ name: "name", line: null }] })],
 ["numeric id with pass false", reply([E("1"), { ...E("2", { checks: NO }), id: 2 }, E("3")])],
 ["id 'requirement 2' with a no", reply([E("1"), { ...E("2", { checks: NO }), id: "requirement 2" }, E("3")])],
 ["id '2 ' with the no + unreadable entry 2", reply([E("1"), { ...E("2", { checks: NO }), id: "2 " }, { id: "2", checks: yes("a") }, E("3")])],
 ["top array, a no", J(fullNo)],
 ["extra top key, a no", J({ answers: fullNo, summary: "2 fails" })],
 ["no inside a string: 2's note", bad({ checks: { pass: true }, note: "Verdict: fail. Does not check the text." })],
 ["answers keyed by id with 'fail'", J({ answers: { "1": "pass", "2": "fail", "3": "pass" } })],
 ["bare {'1':true,'2':false}", J({ "1": true, "2": false, "3": true })],
];

const clean = { checks: yes("asserts it"), failsForRightReason: yes("asserts it"), real: yes("real calls"), conditions: [] };
const lineOf = (line: unknown): string => bad({ checks: { pass: true }, conditions: [{ condition: "the app started", line }] });
const words = (two: string): string => `Requirement 1: good. Requirement 2: ${two} Requirement 3: good.`;
const allWhole = [E("1"), E("2"), E("3")];
/** Outside the 44: a person reads a no for 2 in each, and it is asked again at c1d4f1917. */
export const OUTSIDE: ReadonlyArray<readonly [string, string]> = [
  // A no beside the entries of a reply that parsed: not looked at for a requirement that has an entry of its own.
  ["the entries pass, and the extra key says requirement 2 is not checked", J({ answers: allWhole, summary: "requirement 2 is not checked by the test" })],
  ["the entries pass, and `overall` is false", J({ answers: allWhole, overall: false })],
  ["the entries pass, and a second list fails 2", J({ answers: allWhole, corrections: [{ requirement: "2", pass: false }] })],
  ["2's entry does not read, and a failing entry with no id stands beside it", reply([E("1"), { id: "2", ...clean }, { checks: NO }, E("3")])],
  ["2's entry does not read, and its no is under the id `requirement 2`", reply([E("1"), { id: "2", ...clean }, { ...E("2", { checks: NO }), id: "requirement 2" }, E("3")])],
  // A quoted line that is no line.
  ["a condition line that says it is not shown", lineOf("not shown in the test")],
  ["a condition line that is N/A", lineOf("N/A")],
  ["a condition line that is a dash", lineOf("-")],
  // Text that did not parse: a list of negative words, so any other word is a yes.
  ["a verdict of rejected, and a sentence after the JSON", `${bad({ verdict: "rejected" })}\nDone.`],
  ["a condition with no line, and a sentence after the JSON", `${bad({ checks: { pass: true }, conditions: [{ condition: "started" }] })}\nDone.`],
  ["a word in single quotes where `pass` is", bad({ checks: { pass: "partial" } }).replaceAll("\"", "'")],
  ["plain words: a cross", words("\u274C")],
  ["plain words: rejected", words("rejected.")],
  ["plain words: omits", words("it omits the stored text.")],
  ["plain words: a low score", words("1/10.")],
  ["plain words: N", "1: Y, 2: N, 3: Y"],
  ["plain words in German", words("nein, der Test liest den Text nicht.")],
  ["a table with crosses", "| 1 | \u2705 |\n| 2 | \u274C |\n| 3 | \u2705 |"],
];

/** The ways an otherwise good reply does not read (so it reaches the rule). Each takes the reply's JSON text. */
const MALFORMATIONS: ReadonlyArray<readonly [string, (json: string) => string]> = [
  ["a sentence before the JSON", (json) => `Here is my review:\n${json}`],
  ["a trailing comma", (json) => json.replace(/\]\}$/u, ",]}")],
  ["a fence closed on the JSON's own line", (json) => `\`\`\`json\n${json}\`\`\``],
  ["the JSON, then a sentence", (json) => `${json}\n\nThat is all.`],
];

// ---- replies in which a person reads a no for requirement 2

type Question = "checks" | "failsForRightReason" | "real" | "doubt";
const withNo = (question: Question, how: "false" | "word" | "null" | "zero" | "bare"): object => ({
  ...PASSED,
  [question]: how === "false" ? no("it only checks the status") : how === "word" ? { pass: "false", reason: "x" } : how === "null" ? { pass: null, reason: "x" } : how === "zero" ? { pass: 0, reason: "x" } : false,
});
export const MORE_NO_REPLIES: Array<[string, string]> = [
  // The shapes the reviewers found (`test-review-reask-review-1225`).
  ["a sentence, then the whole JSON answer with the no", `Here is my review:\n${three({ ...PASSED, checks: no("it only checks the status, never the text") })}`],
  ["the whole JSON answer with the no, then a sentence", `${three({ ...PASSED, checks: no("x") })}\n\nRequirement 2 is not checked.`],
  ["a quote mark not escaped inside the no's reason", three({ ...PASSED, checks: no("only checks STATUS") }).replace("only checks STATUS", "only checks \"status\"")],
  ["a trailing comma", three({ ...PASSED, checks: no("x") }).replace(/\]\}$/u, ",]}")],
  ["a fence closed on the last line of the JSON", `\`\`\`json\n${three({ ...PASSED, checks: no("x") })}\`\`\``],
  ["the answer stops after the no", three({ ...PASSED, checks: no("x") }).slice(0, three({ ...PASSED, checks: no("x") }).indexOf("\"id\":\"3\""))],
  ["plain words", "Requirement 1: pass. Requirement 2: FAIL, the test never reads the text. Requirement 3: pass."],
  ["verdict: fail", three({ verdict: "fail", reason: "x" })],
  ["passed: false", three({ checks: { passed: false, reason: "x" } })],
  ["a sentence where the question is", three({ checks: "No, it only checks the status", failsForRightReason: "Yes", real: "Yes" })],
  ["the no only in the reason, `pass` null", three({ checks: { pass: null, reason: "does not check it" }, failsForRightReason: yes("a"), real: yes("b") })],
  ["a stated condition with an empty line", three({ checks: { pass: true }, conditions: [{ condition: "the app has started", line: "" }] })],
  // Other ways.
  ["a stated condition with a null line", three({ checks: yes("a"), conditions: [{ condition: "the app has started", line: null }] })],
  ["a named member with a null line", three({ checks: yes("a"), members: [{ member: "name", line: null, masked: false }] })],
  ["a named member that is masked", three({ checks: yes("a"), members: [{ member: "name", line: "expect(x).toBe(1)", masked: true }] })],
  ["a masked member written as a word", three({ checks: yes("a"), members: [{ member: "name", line: "expect(x).toBe(1)", masked: "yes" }] })],
  ["a no only in the reason of a question whose `pass` is true", three({ checks: { pass: true, reason: "does not check it at all" }, failsForRightReason: yes("a") })],
  ["a no only in the reason of a passing `real`, a question missing", three({ checks: yes("a"), real: { pass: true, reason: "it mocks the thing under test, so nothing real is called" } })],
  ["a list where the answers should be", `- 1: pass\n- 2: fail (the test never reads the text)\n- 3: pass`],
  ["a markdown table", "| id | verdict |\n| 1 | pass |\n| 2 | no |\n| 3 | pass |"],
  ["a key with a negative value", three({ ...PASSED, verdict: "not proven" })],
  ["an unknown key that is false", three({ ...PASSED, proven: false })],
  ["a lone verdict with no answers by id", JSON.stringify({ checks: no("nothing is asserted"), failsForRightReason: yes("a"), real: yes("b") })],
  ["a no for an id nobody asked", JSON.stringify({ answers: [{ id: "1", ...PASSED }, { id: "3", ...PASSED }, { id: "9", ...PASSED, checks: no("x") }], summary: "x" })],
  ["a no with no id at all", reply([{ id: "1", ...PASSED }, { checks: no("x") }, { id: "3", ...PASSED }])],
  ["two entries for 2, one a no", reply([{ id: "1", ...PASSED }, { id: "2", ...PASSED }, { id: "2", ...PASSED, checks: no("x") }, { id: "3", ...PASSED }])],
  ["an id as a number", reply([{ id: "1", ...PASSED }, { id: 2, ...PASSED, checks: no("x") }, { id: "3", ...PASSED }])],
  ["an entry with the id last", `{"answers":[{"id":"1",${JSON.stringify(PASSED).slice(1, -1)}},{"checks":{"pass":false,"reason":"x"},"id":"2"},{"id":"3",${JSON.stringify(PASSED).slice(1, -1)}}]`],
  ["the id of 2 inside the text of 1's reason", reply([{ id: "1", ...PASSED, checks: yes("same as {\"id\":\"2\"}") }, { id: "2", ...PASSED, checks: no("x") }, { id: "3", ...PASSED }]).slice(0, -2)],
];
// Every question, said no in every way a model writes it, in a reply that does not read for another reason (a missing `members` key).
for (const question of ["checks", "failsForRightReason", "real", "doubt"] as const) {
  for (const how of ["false", "word", "null", "zero", "bare"] as const) {
    const entry = (() => { const { members: _members, ...rest } = withNo(question, how) as Record<string, unknown>; void _members; return rest; })();
    MORE_NO_REPLIES.push([`${question} said no as ${how}, \`members\` missing`, three(entry)]);
  }
}
for (const [label, malform] of MALFORMATIONS) MORE_NO_REPLIES.push([`${label}, with a no on checks`, malform(three({ ...PASSED, checks: no("only the status is asserted") }))]);
