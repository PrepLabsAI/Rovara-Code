// NAMED MEMBERS 1224, review round (B1, D1, D3). What the member check reads as the test:
//   B1  a requirement to KEEP behaviour, in a review that was shown the kept tests, may quote a member line from those kept test files (what was shown, size cut included); no other requirement ever may, and conditions stay diff-only.
//   D1  the prompt says when a line is NOT masked (one rule covers several members; no line could show the member alone).
//   D3  for members only: Rust and PHP attributes that carry a case (`#[case(...)]`, `#[TestWith(...)]`) and rows inside a triple-quoted value (a table in a string) are code; a real comment or docstring never is. Conditions read as before.
// D2 (a row of an existing table outside the diff's hunk) is NOT built: see the report of this change.
// The reviewer here is SCRIPTED. Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { replyForEach } from "../support/test-review-replies.js";
import { REVIEW_CONTEXT_FILE_MAX_CHARS } from "../../packages/broker/src/core/build-step/test-review-context.js";
import { keptTestFilesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { KEPT_TESTS_RULE, NAMED_MEMBER_RULES, conditionsAnswerOf, membersAnswerOf, outcomeOfReply, reviewRovaraTest, testReviewPrompt, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import type { CheckingModel, TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const diffOf = (patch: string, path: string): string => `--- ${path}\n${patch}`;
const member = (name: string, line: string | null, masked = false) => ({ member: name, line, masked });
const ANSWERS = {
  checks: { pass: true, reason: "the kept tests check each role" }, failsForRightReason: { pass: true, reason: "passes before and after" }, real: { pass: true, reason: "real calls" }, conditions: [],
};
const MODEL: CheckingModel = { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false };
const ROLES = "All existing roles keep their access: editor, viewer and guest";

// The change itself touches an unrelated file; the roles are covered by a test file the change does not touch.
const OTHER_PATCH = ["@@ -0,0 +1,2 @@", "+export const unrelated = 1;", "+export const alsoUnrelated = 2;"].join("\n");
const KEPT_FILE = { path: "test/roles.test.js", text: ["import { access } from '../src/access.js';", "it('editor keeps access', () => { expect(access('editor')).toBe(true); });", "it('viewer keeps access', () => { expect(access('viewer')).toBe(true); });", "it('guest keeps access', () => { expect(access('guest')).toBe(true); });"].join("\n") };
const KEPT_MEMBERS = [member("editor", "it('editor keeps access', () => { expect(access('editor')).toBe(true); });"), member("viewer", "it('viewer keeps access', () => { expect(access('viewer')).toBe(true); });"), member("guest", "it('guest keeps access', () => { expect(access('guest')).toBe(true); });")];

function review(over: Partial<TestReviewInput> & { requirement?: { id: string; text: string; keepsBehaviour?: true; shownByKeptTests?: true } }, reply: Record<string, unknown>): TestReviewInput & { prompts: string[] } {
  const prompts: string[] = [];
  const call: TierReviewCall = async ({ prompt }) => { prompts.push(prompt); return replyForEach(reply)(prompt); };
  const { requirement, ...rest } = over;
  return Object.assign({
    call, model: MODEL, meter: async () => true as const, requirements: [requirement ?? { id: "1", text: ROLES, keepsBehaviour: true as const, shownByKeptTests: true as const }], testDiff: diffOf(OTHER_PATCH, "src/unrelated.js"),
    results: { candidate: "passed", original: { verdict: "does_not_prove", reason: "passed_on_old" }, keptTests: ["test/roles.test.js::editor keeps access"] } as const, keptTestFiles: [KEPT_FILE], ...rest,
  } as TestReviewInput, { prompts });
}

describe("B1: a requirement to keep may quote a member line from the kept test files", () => {
  // Kills: the member rule reading the test diff alone, so a requirement to keep that the kept tests show always fails (the review's blocker).
  it("each role quoted from the kept test file: the review passes", async () => {
    const answers = await reviewRovaraTest(review({}, { ...ANSWERS, members: KEPT_MEMBERS }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
  });

  // Kills: a kept file helping a requirement that does not keep behaviour (the kept tests never count for it).
  it("the same reply for a requirement without keepsBehaviour fails: nothing in a kept file counts", async () => {
    const answers = await reviewRovaraTest(review({ requirement: { id: "1", text: ROLES } }, { ...ANSWERS, members: KEPT_MEMBERS }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
  });

  // Kills: a requirement that only shares a call with one the kept tests show borrowing that one's evidence (the rule reads it from the change's own tests).
  it("two requirements in one call: only the one the kept tests show may quote them", async () => {
    const both = [{ id: "1", text: ROLES, keepsBehaviour: true as const, shownByKeptTests: true as const }, { id: "2", text: ROLES, keepsBehaviour: true as const }];
    const answers = await reviewRovaraTest(review({ requirements: both }, { ...ANSWERS, members: KEPT_MEMBERS }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    expect(answers["2"]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
    expect(testReviewPrompt(review({ requirements: both }, ANSWERS), "B")).not.toContain("shownByKeptTests");
  });

  // Kills: kept files read for a review that was not shown kept tests (the gate is the review's keptTests, not the files).
  it("a review with no keptTests reads no kept file, whatever the requirement says", async () => {
    const answers = await reviewRovaraTest(review({ results: { candidate: "passed", original: { verdict: "does_not_prove", reason: "passed_on_old" } } }, { ...ANSWERS, members: KEPT_MEMBERS }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
  });

  // Kills: the kept file's lines read without the reviewer having been shown them (an empty keptTestFiles must help nothing).
  it("with no kept file shown, a requirement to keep still needs a line in the test diff", async () => {
    const answers = await reviewRovaraTest(review({ keptTestFiles: [] }, { ...ANSWERS, members: KEPT_MEMBERS }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "member_not_exercised" } } });
  });

  // Kills: a member's masked flag ignored for a kept line (the line must still not be masked).
  it("a masked line from a kept file is still masked", () => {
    expect(membersAnswerOf([member("guest", KEPT_MEMBERS[2]!.line, true)], diffOf(OTHER_PATCH, "src/unrelated.js"), [KEPT_FILE])).toMatchObject({ pass: false, gap: "member_masked" });
  });

  // Kills: the kept file read past the size cut (a line the reviewer was never shown). The text kept is what the reviewer saw: cut at the per-file limit.
  it("a line past the size cut fails, one before it passes", async () => {
    const filler = Array.from({ length: 1_500 }, (_, index) => `const filler${String(index)} = ${String(index)};`);
    const before = "it('guest keeps access', () => { expect(access('guest')).toBe(true); });";
    const text = (at: number) => [...filler.slice(0, at), before, ...filler.slice(at)].join("\n");
    for (const [at, passes] of [[10, true], [1_400, false]] as const) {
      const whole = text(at);
      expect(whole.length).toBeGreaterThan(REVIEW_CONTEXT_FILE_MAX_CHARS);
      const files = await keptTestFilesOf(["test/roles.test.js::guest keeps access"], async () => whole, undefined);
      expect(files[0]!.text.length).toBe(REVIEW_CONTEXT_FILE_MAX_CHARS);
      const answers = await reviewRovaraTest(review({ keptTestFiles: files }, { ...ANSWERS, members: [member("guest", before)] }));
      expect(answers["1"], String(at)).toMatchObject({ ran: true, verdict: { checks: { pass: passes } } });
    }
  });

  // Kills: conditions read from the kept files too (they stay diff-only: a setup line in a kept test is not this change's setup).
  it("a condition quoted from a kept file still fails", async () => {
    const kept = { path: "test/offline.test.js", text: "process.env.DATABASE_URL = undefined; // the database is unset\n" };
    const answers = await reviewRovaraTest(review({ keptTestFiles: [kept] }, { ...ANSWERS, conditions: [{ condition: "DATABASE_URL is unset", line: "process.env.DATABASE_URL = undefined;" }], members: [] }));
    expect(answers["1"]).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "condition_not_created" } } });
  });

  // Kills: a quote that runs from the end of the diff into the start of a kept file (two sources read as one text).
  it("a quote of several lines cannot span the diff and a kept file", () => {
    const diff = diffOf(["@@ -0,0 +1,1 @@", "+const last = 1;"].join("\n"), "src/a.js");
    expect(membersAnswerOf([member("x", "const last = 1;\nimport { access } from '../src/access.js';")], diff, [KEPT_FILE])).toMatchObject({ pass: false });
    expect(membersAnswerOf([member("x", "import { access } from '../src/access.js';\nit('editor keeps access', () => { expect(access('editor')).toBe(true); });")], diff, [KEPT_FILE])).toEqual({ pass: true });
  });

  // Kills: the rule not told to the reviewer (it would quote the diff, find nothing, and fail every kept requirement).
  it("the prompt tells the reviewer a line may come from keptTestFiles for a requirement to keep, and only when kept tests are shown", () => {
    expect(KEPT_TESTS_RULE).toMatch(/members[^.]*keepsBehaviour true[^.]*keptTestFiles|keepsBehaviour true[^.]*member[^.]*keptTestFiles/u);
    expect(KEPT_TESTS_RULE).toMatch(/a condition's line is still copied from the test diff only/u);
    const withKept = review({}, ANSWERS);
    expect(testReviewPrompt({ ...withKept, keptTestFiles: [KEPT_FILE] }, "B")).toContain("keptTestFiles");
    expect(testReviewPrompt({ ...withKept, results: { candidate: "passed", original: { verdict: "x", reason: "y" } } }, "B")).not.toMatch(/member[^"]{0,200}keptTestFiles/u);
  });
});

describe("D1: when a line is not masked (the words the reviewer is given)", () => {
  const rules = NAMED_MEMBER_RULES.join("\n");
  // Kills: the overlap case left out: one rule that covers several members (one type test for null, undefined and a number) read as masking all of them, so a good test fails for good.
  it("says a line is not masked when one rule covers several members, or when no line could show the member alone", () => {
    expect(rules).toMatch(/Masked means a DIFFERENT rule gives the result/u);
    expect(rules).toMatch(/members that share one check[^.]*do not mask each other/u);
    expect(rules).toMatch(/gives the result for EVERY value of this member, so no possible line could show this member alone, is a line for it not masked/u);
  });
  // Kills: the original case no longer masked (a bad max that also puts min above max) once the overlap words are added.
  it("still masks a bad value that another value of the same member would show alone", () => {
    expect(rules).toMatch(/a bad value for one argument that also puts another argument out of its allowed range is masked for the first/u);
    expect(rules).toMatch(/another value for this member would give the result by itself/u);
  });
});

describe("D1, review: a shared check never unmasks the original case", () => {
  // Kills: "a line for any of several members of one check is not masked" said without a limit. The usual fix for the original case is one check over all three arguments ([value, min, max].every(isFinite)), so those words would have
  // made its masked max line (min above max throws there too) "not masked" again: the false Proven this change is for.
  it("says a line a different rule also decides stays masked even when the members share one check", () => {
    expect(NAMED_MEMBER_RULES.join("\n")).toMatch(/a line where a different rule also gives the result is still masked, even when the members share one check/u);
    expect(NAMED_MEMBER_RULES.join("\n")).not.toMatch(/a line for any of them is not masked/u);
  });
});

describe("D3: attributes and triple-quoted tables are code for members, nothing else changes", () => {
  const rust = diffOf(["@@ -0,0 +1,5 @@", "+#[rstest]", "+#[case(\"editor\", 403)]", "+#[case(\"viewer\", 403)]", "+// #[case(\"guest\", 403)]", "+fn denies(#[case] role: &str, #[case] status: u16) {}"].join("\n"), "tests/access.rs");
  // Kills: a Rust attribute row dropped as a comment (a good table of cases fails).
  it("Rust #[case(...)] rows count; a comment that holds the same text does not", () => {
    expect(membersAnswerOf([member("editor", "#[case(\"editor\", 403)]"), member("viewer", "#[case(\"viewer\", 403)]")], rust)).toEqual({ pass: true });
    expect(membersAnswerOf([member("guest", "#[case(\"guest\", 403)]")], rust)).toMatchObject({ pass: false, gap: "member_not_exercised" });
    expect(membersAnswerOf([member("guest", "// #[case(\"guest\", 403)]")], rust)).toMatchObject({ pass: false });
  });
  const php = diffOf(["@@ -0,0 +1,4 @@", "+#[TestWith([\"editor\", 403])]", "+#[TestWith([\"viewer\", 403])]", "+# [TestWith([\"guest\", 403])]", "+public function testDenies(string $role, int $status): void {}"].join("\n"), "tests/AccessTest.php");
  // Kills: the attribute rule applied to a PHP comment (`# [..]` with a space) or missing for PHP.
  it("PHP #[TestWith(...)] rows count; a # comment does not", () => {
    expect(membersAnswerOf([member("editor", "#[TestWith([\"editor\", 403])]"), member("viewer", "#[TestWith([\"viewer\", 403])]")], php)).toEqual({ pass: true });
    expect(membersAnswerOf([member("guest", "# [TestWith([\"guest\", 403])]")], php)).toMatchObject({ pass: false });
  });
  // Kills: the attribute rule applied to every language (a Python or shell comment that starts #[ read as code).
  it("in a language where #[ starts a comment, the line is still a comment", () => {
    const python = diffOf(["@@ -0,0 +1,2 @@", "+#[case(\"editor\", 403)]", "+def test_x(): pass"].join("\n"), "tests/test_access.py");
    expect(membersAnswerOf([member("editor", "#[case(\"editor\", 403)]")], python)).toMatchObject({ pass: false, gap: "member_not_exercised" });
  });
  // Kills: the language read from the wrong file (the first file's rule kept for the next file of the diff).
  it("the rule follows the file of each part of the diff", () => {
    const both = `${rust}\n${diffOf("@@ -0,0 +1,1 @@\n+#[case(\"admin\", 200)]", "tests/test_access.py")}`;
    expect(membersAnswerOf([member("editor", "#[case(\"editor\", 403)]")], both)).toEqual({ pass: true });
    expect(membersAnswerOf([member("admin", "#[case(\"admin\", 200)]")], both)).toMatchObject({ pass: false });
  });

  const table = diffOf(["@@ -0,0 +1,9 @@", "+CASES = \"\"\"", "+editor,403", "+viewer,403", "+\"\"\"", "+", "+def test_denies():", "+    \"\"\"", "+    guest,403", "+    \"\"\""].join("\n"), "tests/test_access.py");
  // Kills: rows inside a triple-quoted value dropped (a table in a string), and a docstring's text counted.
  it("rows of a triple-quoted value count; the text of a docstring does not", () => {
    expect(membersAnswerOf([member("editor", "editor,403"), member("viewer", "viewer,403")], table)).toEqual({ pass: true });
    expect(membersAnswerOf([member("guest", "guest,403")], table)).toMatchObject({ pass: false });
  });
  // Kills: the state of a value kept past its closing quotes (the code after the table read as inside it) or never started.
  it("a Java text block and a one-line docstring behave the same way", () => {
    const java = diffOf(["@@ -0,0 +1,6 @@", "+String rows = \"\"\"", "+    editor,403", "+    viewer,403", "+    \"\"\";", "+/** \"\"\" */", "+void denies() {}"].join("\n"), "src/test/java/AccessTest.java");
    expect(membersAnswerOf([member("editor", "editor,403"), member("viewer", "viewer,403")], java)).toEqual({ pass: true });
    const oneLine = diffOf(["@@ -0,0 +1,3 @@", "+def test_x():", "+    \"\"\"guest,403\"\"\"", "+    assert 1"].join("\n"), "tests/test_access.py");
    expect(membersAnswerOf([member("guest", "guest,403")], oneLine)).toMatchObject({ pass: false });
  });
  // Kills: the docstring or value state of one file carried into the next file of the diff (a hunk that ends inside a docstring hides the next file).
  it("a hunk that ends inside a docstring does not hide the next file", () => {
    const first = diffOf(["@@ -3,2 +3,2 @@", "+def test_x():", "+    \"\"\"", "+    the editor is denied"].join("\n"), "tests/test_a.py");
    const second = diffOf(["@@ -0,0 +1,1 @@", "+#[case(\"viewer\", 403)]"].join("\n"), "tests/b.rs");
    expect(membersAnswerOf([member("viewer", "#[case(\"viewer\", 403)]")], `${first}\n${second}`)).toEqual({ pass: true });
    expect(membersAnswerOf([member("editor", "the editor is denied")], `${first}\n${second}`)).toMatchObject({ pass: false });
  });

  // Kills: a quote written with the attribute or the table row read by the reviewer's own stripping (the quote is read by the same reader).
  it("a quote of the attribute with the diff's plus mark still matches", () => {
    expect(membersAnswerOf([member("editor", "+#[case(\"editor\", 403)]")], rust)).toEqual({ pass: true });
  });

  // Kills: the conditions reader changed with the members reader: a setup line that is an attribute, or sits in a triple-quoted value, must still not create a condition.
  it("conditions read exactly as before: attributes and triple-quoted rows still create nothing", () => {
    const attribute = diffOf(["@@ -0,0 +1,2 @@", "+#[env(DATABASE_URL = \"\")]", "+fn offline() {}"].join("\n"), "tests/offline.rs");
    expect(conditionsAnswerOf([{ condition: "DATABASE_URL is not configured", line: "#[env(DATABASE_URL = \"\")]" }], attribute)).toMatchObject({ pass: false, gap: "condition_not_created" });
    const inString = diffOf(["@@ -0,0 +1,4 @@", "+SETUP = \"\"\"", "+monkeypatch.delenv(\"DATABASE_URL\")", "+\"\"\"", "+def test_x(): pass"].join("\n"), "tests/test_offline.py");
    expect(conditionsAnswerOf([{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\")" }], inString)).toMatchObject({ pass: false, gap: "condition_not_created" });
    // The same lines as members count (the two readers differ only where D3 says), and the whole answer takes each reader's own reading.
    expect(membersAnswerOf([member("env", "#[env(DATABASE_URL = \"\")]")], attribute)).toEqual({ pass: true });
    expect(outcomeOfReply({ ...ANSWERS, conditions: [{ condition: "DATABASE_URL is not configured", line: "#[env(DATABASE_URL = \"\")]" }], members: [] }, attribute)).toMatchObject({ ran: true, verdict: { checks: { pass: false, gap: "condition_not_created" } } });
  });
  // Kills: conditions that do read their code lines (a plain setup line) failing after the change.
  it("a plain setup line still creates the condition", () => {
    const plain = diffOf(["@@ -0,0 +1,2 @@", "+monkeypatch.delenv(\"DATABASE_URL\")", "+def test_x(): pass"].join("\n"), "tests/test_offline.py");
    expect(conditionsAnswerOf([{ condition: "DATABASE_URL is not configured", line: "monkeypatch.delenv(\"DATABASE_URL\")" }], plain)).toEqual({ pass: true });
  });

  const counts = (path: string, lines: string[], quote: string): boolean => {
    const diff = diffOf(["@@ -0,0 +1,9 @@", ...lines.map((line) => (/^(?:@@|-)/u.test(line) ? line : `+${line}`))].join("\n"), path);
    return (membersAnswerOf([member("guest", quote)], diff) as { pass: boolean }).pass;
  };
  // Kills: the value state kept into the next hunk, where that file's comments were then read as code.
  it("a table that a hunk leaves open does not turn the next hunk's comments into code", () => {
    expect(counts("tests/test_a.py", ["ROWS = \"\"\"", "editor,403", "@@ -90,2 +92,3 @@", "# deny(\"guest\", 403)", "x = 1"], "deny(\"guest\", 403)")).toBe(false);
  });
  // Kills: triple quotes inside an ordinary string of a language that has no triple-quoted strings opening a value.
  it("triple quotes in a JavaScript string open nothing", () => {
    expect(counts("test/a.test.js", ["const quotes = '\"\"\"';", "// deny('guest', 403)", "run();"], "deny('guest', 403)")).toBe(false);
  });
  // Kills: a docstring on the line of its def or class read as a value, and a Rust doc attribute read as a case.
  it("a docstring on the def's own line and a #[doc] attribute are still documentation", () => {
    expect(counts("tests/test_a.py", ["def test_roles(): \"\"\"checks", "deny(\"guest\", 403)", "\"\"\""], "deny(\"guest\", 403)")).toBe(false);
    expect(counts("tests/a.rs", ["#[doc = \"denies guest 403\"]", "fn denies() {}"], "#[doc = \"denies guest 403\"]")).toBe(false);
    expect(counts("tests/a.rs", ["-#[case(\"guest\", 403)]", "fn denies() {}"], "#[case(\"guest\", 403)]")).toBe(false);
  });
});
