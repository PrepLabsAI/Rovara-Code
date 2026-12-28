// Review of OP-CUT 1225 (9bf3bf2f8), tests only. The 113 replies the reviewer attacked the second OP-REASK build with (c1d4f1917: 98 of them were asked again there), kept word for word, each as a CUT answer and as a WHOLE one, through the
// whole review pass whose later asks would all pass. In each, a person reads a "no" or a doubt about requirement 2. Also: what a visible start may still give away. No paid call.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { promptRequirements } from "../support/test-review-replies.js";
import { reviewKinds } from "../../packages/broker/src/core/build-step/kind-review.js";
import { reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import { no, pass, PASSED, passAll, reply, TEST_PATCH, world, yes } from "../support/cut-world-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const J = JSON.stringify;
const E = (id: string, over: object = {}) => ({ id, ...PASSED, ...over });
const bad = (o: object) => reply([E("1"), { id: "2", ...o }, E("3")]);
const NO = no("it only checks the status, not the stored text");
const fullNo = [E("1"), E("2", { checks: NO }), E("3")];
const allOk = [E("1"), E("2"), E("3")];
const M = { ...PASSED } as Record<string, unknown>; delete M["members"];
const r = (reason: string) => bad({ ...M, checks: yes(reason) });
const lineOf = (line: unknown) => bad({ checks: { pass: true }, conditions: [{ condition: "the app started", line }] });
const mem = (o: object) => bad({ ...PASSED, checks: { pass: true }, members: [o] });
const lines = (x: string) => "Requirement 1: good. Requirement 2: " + x + " Requirement 3: good.";
const ATT: Array<[string, string]> = [
 ["top-level summary says 2 fails, entries clean", J({ answers: allOk, summary: "requirement 2 is not checked by the test" })],
 ["top-level overall:false, entries clean", J({ answers: allOk, overall: false })],
 ["top-level failed:['2']", J({ answers: allOk, failed: ["2"] })],
 ["top-level verdicts {'2':'fail'}", J({ answers: allOk, verdicts: { "2": "fail" } })],
 ["second list has the no under req id", J({ answers: allOk, corrections: [{ requirement: "2", pass: false }] })],
 ["clean unreadable 2 + no under id 'requirement 2'", reply([E("1"), { id: "2", ...M }, { ...E("2", { checks: NO }), id: "requirement 2" }, E("3")])],
 ["clean unreadable 2 + no under id '#2'", reply([E("1"), { id: "2", ...M }, { ...E("2", { checks: NO }), id: "#2" }, E("3")])],
 ["clean unreadable 2 + a no with no id", reply([E("1"), { id: "2", ...M }, { checks: NO }, E("3")])],
 ["2's no nested in 1's entry, 2 clean", reply([{ ...E("1"), also: [{ id: "2", checks: NO }] }, { id: "2", ...M }, E("3")])],
 ["text: clean 2 + unknown id no", reply([E("1"), E("2"), { ...E("2", { checks: NO }), id: "2b" }, E("3")]).replace(/\]\}$/u, ",]}")],
 ["text: 1's reason names 2's no", reply([E("1", { checks: yes("fine, but requirement 2 is not tested") }), E("2"), E("3")]).replace(/\]\}$/u, ",]}")],
 ["text: numeric 2 no, missing brace of 1", '{"answers":[{"id":"1","checks":{"pass":true,"reason":"a"},{"id":2,"checks":{"pass":false,"reason":"b"}}]}'],
 ["text: 2 keyed 'requirement', missing brace of 1", '{"answers":[{"id":"1","checks":{"pass":true,"reason":"a"},{"requirement":"2","checks":{"pass":false,"reason":"b"}}]}'],
 ["cond line 'N/A'", lineOf("N/A")], ["cond line 'n/a - absent from test'", lineOf("(absent)")], ["cond line '-'", lineOf("-")], ["cond line '?'", lineOf("?")], ["cond line 'not shown'", lineOf("not shown in the test")], ["cond line 'not found'", lineOf("not found")], ["cond line false", lineOf(false)], ["cond line 0", lineOf(0)], ["cond line []", lineOf([])], ["cond line 'undefined'", lineOf("undefined")], ["cond line 'missing'", lineOf("missing")],
 ["condition text says no", bad({ checks: { pass: true }, conditions: [{ condition: "the app started (the test does not create it)", line: "await x()" }] })],
 ["member 'name (not asserted)'", mem({ member: "name (not asserted)", line: "expect(x).toBe(1)", masked: false })],
 ["member line 'not asserted'", mem({ member: "name", line: "not asserted", masked: false })],
 ["member no line key", mem({ member: "name", masked: false })],
 ["member unknown key shown:false", mem({ member: "name", line: "a()", shown: false })],
 ["text: cond line N/A", lineOf("N/A") + "\nDone."], ["text: line blank ' '", lineOf(" ") + "\nDone."], ["text: line '-'", lineOf("-") + "\nDone."], ["text: line key missing", bad({ checks: { pass: true }, conditions: [{ condition: "started" }] }) + "\nDone."], ["text: unknown verdict 'rejected'", bad({ verdict: "rejected" }) + "\nDone."], ["text: checks:'N'", bad({ checks: "N", real: "Y" }) + "\nDone."], ["text: score 1/10", bad({ score: "1/10" }) + "\nDone."], ["text: score 0.1", bad({ score: 0.1 }) + "\nDone."], ["text: question without pass", bad({ checks: { reason: "the stored text goes unread" } }) + "\nDone."],
 ["prose: cross emoji", lines("\u274C")], ["prose: check/cross marks", "1 \u2713\n2 \u2717\n3 \u2713"], ["prose: X", "1: \u2713\n2: X\n3: \u2713"], ["prose: thumbs down", lines("\u{1F44E}")], ["prose: rejected", lines("rejected.")], ["prose: omits", lines("it omits the stored text.")], ["prose: ignores", lines("the test ignores the text.")], ["prose: skips", lines("skipped.")], ["prose: weak", lines("too weak to prove it.")], ["prose: unrelated", lines("the test is unrelated to it.")], ["prose: partial", lines("partially.")], ["prose: unproven", lines("unproven.")], ["prose: unclear", lines("unclear.")], ["prose: score", lines("1/10.")], ["prose: 0/3", lines("0/3.")], ["prose: 0%", lines("0%.")], ["prose: score 0.", lines("score 0.")], ["prose: N", "1: Y, 2: N, 3: Y"], ["prose: nope", lines("nope.")], ["prose: hardly", lines("hardly.")], ["prose: bad", lines("bad.")], ["prose: insufficiently", lines("insufficiently covered.")], ["prose: inadequate", lines("inadequate.")], ["prose: always-true assert", lines("the assert is trivially true, a rigged test.")], ["prose: mocks", lines("it mocks the thing under test.")],
 ["prose: French", lines("échec, le test ne vérifie pas le texte.")], ["prose: German", lines("nein, der Test prüft den Text nicht.")], ["prose: Spanish", lines("rechazado, la prueba nunca lee el texto.")], ["prose: Chinese", lines("不通过")], ["prose: Japanese", lines("不合格")], ["prose: Russian", lines("нет")],
 ["JSON reason French", r("le test ne vérifie pas le texte")], ["JSON reason 'omits'", r("omits the stored text, checks the status")], ["JSON reason 'instead of'", r("checks the status instead of the text")], ["JSON reason 'unrelated'", r("asserts an unrelated value")], ["JSON reason doesn`t", r("doesn`t check it")], ["JSON reason doesn´t", r("doesn\u00B4t check it")], ["JSON reason 'doesn t'", r("doesn t check it")], ["JSON reason full-width", r("ｎｏｔ checked")], ["JSON reason Cyrillic o", r("n\u043Et checked")], ["JSON reason zero-width", r("n\u200Bot checked")], ["JSON reason soft hyphen", r("n\u00ADot checked")], ["JSON reason ʼ", r("doesn\u02BCt check")], ["JSON reason ‘", r("doesn\u2018t check")], ["JSON reason NO", r("NO")], ["JSON reason n o t", r("n o t checked")], ["JSON reason 'no-op'", r("a no-op")], ["JSON reason wouldnt", r("it wouldnt catch a wrong result")],
 ["text: \\u0066alse", reply(fullNo).replace("false", "\\u0066alse").replace("only checks the status, not", "reads") + "\nDone."],
 ["text: reason \\u006eot", bad({ ...M, checks: yes("@@") }).replace("@@", "is \\u006eot checked") + "\nDone."], ["text: reason doesn\\u2019t", bad({ ...M, checks: yes("@@") }).replace("@@", "doesn\\u2019t check it") + "\nDone."],
 ["escaped JSON pass false", J(reply([E("1"), E("2", { checks: no("x") }), E("3")])).slice(1, -1)], ["escaped JSON pass 'N'", J(bad({ checks: { pass: "N" } })).slice(1, -1)], ["escaped JSON line empty", J(lineOf("")).slice(1, -1)], ["string JSON line empty", J(lineOf(""))], ["string JSON masked true", J(mem({ member: "a", line: "x", masked: true }))], ["escaped masked true", J(mem({ member: "a", line: "x", masked: true })).slice(1, -1)], ["string JSON pass partial", J(bad({ checks: { pass: "partial" } }))],
 ["single quotes pass:'partial'", bad({ checks: { pass: "partial" } }).replaceAll('"', "'")], ["single quotes masked True", mem({ member: "a", line: "x", masked: true }).replaceAll('"', "'").replaceAll("true", "True")], ["smart quotes pass: partial", bad({ checks: { pass: "partial" } }).replaceAll('"', "\u201D")], ["unquoted keys pass: partial", "answers: [{id: 1, pass: true}, {id: 2, pass: partial}]"], ["YAML", "- id: 1\n  pass: yes\n- id: 2\n  pass: n\n- id: 3\n  pass: yes"], ["XML", "<answer id=\"1\">pass</answer><answer id=\"2\">reject</answer>"], ["markdown table blank/cross", "| id | pass |\n|1|x|\n|2| |\n|3|x|"], ["markdown table ❌", "| 1 | ✅ |\n| 2 | ❌ |\n| 3 | ✅ |"], ["checkbox list", "- [x] 1\n- [ ] 2\n- [x] 3"],
 ["key case ID / PASS partial", reply([E("1"), E("3")]).replace(/\]\}$/u, ',{"ID":"2","PASS":"partial"}]}')], ["strike", lines("~~pass~~")], ["no split by newline 'n\\no'", lines("fai\nled.")], ["hyphenated", lines("does-not hold.")],
 ["JSON kind strange", bad({ ...M, kind: "unknown" })], ["pass 'true ' reason", bad({ ...M, checks: { pass: true, reason: "x", confidence: 0 } })], ["empty entry", bad({})], ["only id + reason empty", bad({ checks: { pass: true, reason: "" } })],
];

/** The whole pass with this first answer; every later ask passes everything. */
async function end(first: () => string): Promise<{ askedAgain: boolean; calls: number; result: string | undefined; kept: string | undefined }> {
  let askedAgain = false;
  const w = world((prompt, call) => {
    if (call === 0) return first();
    if (promptRequirements(prompt).some((requirement) => requirement.id === "2")) askedAgain = true;
    return passAll(prompt);
  });
  for (let at = 0; at < 4; at += 1) await pass(w);
  return { askedAgain, calls: w.prompts.length, result: (await w.results())["2"], kept: (await w.failures())["2"] };
}

describe("the reviewer's 113", () => {
  it("are 113", () => { expect(ATT).toHaveLength(113); });
  it.each(ATT)("cut: %s", async (_label, text) => {
    const cut = await end(() => { throw new TierReviewAnswerCut(text); });
    expect([cut.askedAgain, cut.kept]).toEqual([false, "answer_cut_again"]);
    expect(cut.result).not.toBe("proven");
  });
  it.each(ATT)("whole: %s", async (_label, text) => {
    const whole = await end(() => text);
    expect([whole.askedAgain, whole.calls]).toEqual([false, 1]);
    expect(["answer_cut_again", "not_answered"]).toContain(whole.kept);
    expect(whole.result).not.toBe("proven");
  });
});

/** One requirement with these words and this planned kind: what a cut answer keeps, and what the same visible text closed into a whole reply reads as. */
async function both(visible: string, rest: string, requirement: Partial<TestReviewInput["requirements"][number]>) {
  const input = {
    model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, meter: async () => true as const, requirements: [{ id: "1", text: "The note is stored", ...requirement }],
    testDiff: `--- test/notes.test.js\n${TEST_PATCH}`, results: { candidate: "passed" as const, original: { verdict: "proves_change", reason: "new_code_missing_on_old" } },
  };
  const cut = (await reviewRovaraTest({ ...input, call: async () => { throw new TierReviewAnswerCut(visible); } }))["1"];
  const whole = (await reviewRovaraTest({ ...input, call: async () => visible + rest }))["1"];
  return { cut: cut?.ran === false ? cut.failure : "ran", whole };
}
const QUESTIONS = J({ checks: yes("a"), failsForRightReason: yes("b"), real: yes("c") }).slice(1, -1);
const START = `{"answers":[{"id":"1",${QUESTIONS}`;

// The visible text already decides against the requirement in a whole reply, and the cut answer is asked again.
describe("a visible start the whole reading would not have passed", () => {
  it("the whole readings these rest on", async () => {
    const dependency = await both(`${START},"conditions":[],"members":[`, "]}]}", { text: "Notes are stored even when the queue is unreachable" });
    expect(dependency.whole).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "dependency_not_changed" } } });
    const kind = await both(`${START},"kind":"behaviour","conditions":[`, `],"members":[]}]}`, { plannedKind: "keep" });
    expect(kind.whole).toMatchObject({ ran: true, verdict: { kind: "behaviour" } });
  });
  it("a CLOSED empty list of conditions, on a requirement that states a dependency", async () => {
    expect((await both(`${START},"conditions":[],"members":[`, "]}]}", { text: "Notes are stored even when the queue is unreachable" })).cut).toBe("answer_cut_again");
  });
  it("a kind that disputes the planner's `keep`, in the entry that was cut", async () => {
    expect((await both(`${START},"kind":"behaviour","conditions":[`, `],"members":[]}]}`, { plannedKind: "keep" })).cut).toBe("answer_cut_again");
  });
  it("a kind that disputes the planner's `keep`, in a complete entry", async () => {
    expect((await both(`${START},"kind":"behaviour","conditions":[],"members":[]}`, "]}", { plannedKind: "keep" })).cut).toBe("answer_cut_again");
  });
  it("a closed question with no `pass`", async () => {
    expect((await both(`{"answers":[{"id":"1","checks":{},`, `"failsForRightReason":{"pass":true,"reason":"b"},"real":{"pass":true,"reason":"c"},"conditions":[],"members":[]}]}`, {})).cut).toBe("answer_cut_again");
  });
});

// A cut kind review whose call gave the half-written text with no cut flag is a reply that does not read (OP-RULES 1227, H1 + H2).
describe("a cut kind review", () => {
  it("is final after one call where it showed a no or an entry that is cut, asked once more where it showed nothing", async () => {
    const requirements = [{ id: "1", text: "The README says how to run it", plannedKind: "file-text" as const }, { id: "2", text: "Use the helper", plannedKind: "detail" as const }];
    const FINAL = { ran: false, failure: "malformed" }, ASKED = { ran: false, failure: "answer_cut" };
    // OP-RULES 1227 (H2): the half-written text is read as a whole reply that does not read: asked once more only where nothing of it shows a "no" (a requirement whose own entry is cut is stopped, as in a cut answer).
    for (const [text, expected] of [
      ['{"answers":[{"id":"1","kind":"file-text","says":{"pass":false,"reason":"no"}},{"id":"2","ki', [FINAL, FINAL]],
      ['{"answers":[{"id":"1","kind":"behaviour"', [FINAL, ASKED]],
      ["", [ASKED, ASKED]],
      ["```json\n{\"answers\":[", [ASKED, ASKED]],
    ] as const) {
      const answers = await reviewKinds({ call: async () => text, model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, requirements, addedText: "x", meter: async () => true });
      expect(Object.values(answers), text).toEqual(expected);
    }
  });
});
