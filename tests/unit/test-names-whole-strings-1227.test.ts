// OP-FIX-MATCHTEXT 1227 (unproven deep check, group E, X4 1.1): the words read from a test were cut at a bracket INSIDE a text ("Bananas (3)" was cut at its ")"), so the text never closed and was ignored: "the test does not name
// what the requirement names". The arguments of a naming call are read as whole string literals now. What was NOT read before still is not: a call named in a comment or in a string, a text in a test the file only mentions in a
// comment, never counts, and a call that does not close is ignored.
import { describe, expect, it } from "vitest";
import {
  testRequirementProofOf, testReviewKeyForRequirement, type ChangedTestSource, type TestRequirementClaim, type TestRequirementItem,
} from "../../packages/contracts/src/test-requirement-proof.js";
import { argumentLiterals, codeOf, literalFrom, statementsOf } from "../../packages/contracts/src/test-source-literals.js";

const after = (source: string, call: string): string[] => argumentLiterals(source, source.indexOf(call) + call.length);

describe("argumentLiterals: whole strings, to the first closing bracket that is code", () => {
  // Kills: the cut at the first `)` of the old reading (the live miss), and a string read without its escapes.
  it("a bracket inside a quoted text is part of the text", () => {
    expect(after('x.getByText("Bananas (3)")', "getByText(")).toEqual(["Bananas (3)"]);
    expect(after("x.getByText('Bananas (3)')", "getByText(")).toEqual(["Bananas (3)"]);
    expect(after("x.getByText(`Bananas (3)`)", "getByText(")).toEqual(["Bananas (3)"]);
    expect(after('x.getByText("a ) b ( c")', "getByText(")).toEqual(["a ) b ( c"]);
    expect(after('x.getByText("Say \\"hi (1)\\"")', "getByText(")).toEqual(['Say "hi (1)"']);
    expect(after("x.getByText('It\\'s (ok)')", "getByText(")).toEqual(["It's (ok)"]);
    expect(after('x.getByText("tab\\there \\u00e9")', "getByText(")).toEqual(["tab\there é"]);
    expect(after('x.getByText("two\\nlines")', "getByText(")).toEqual(["two\nlines"]);
  });

  // Kills: a regular expression cut at a bracket (escaped or in a group), and a division read as a pattern.
  it("a pattern keeps its brackets; a slash after a name is no pattern", () => {
    expect(after("x.getByText(/Bananas \\(3\\)/i)", "getByText(")).toEqual(["Bananas (3)"]);
    expect(after("x.getByText(/^(a|b) total$/)", "getByText(")).toEqual(["(a|b) total"]);
    expect(after("x.getByText(/[)/]x/)", "getByText(")).toEqual(["[)/]x"]);
    expect(after("x.getByText(label / 2)", "getByText(")).toEqual([]);
    expect(after("x.getByText(a / b / c)", "getByText(")).toEqual([]);
    expect(after("x.getByText(a / b, /c (d)/)", "getByText(")).toEqual(["c (d)"]);
    expect(after("x.getByText(/(/, /b/)", "getByText(")).toEqual(["(", "b"]);
    expect(after("x.getByText(/ab\nc/)", "getByText(")).toEqual([]);
    expect(after("x.getByText(return_ / 2 / 3)", "getByText(")).toEqual([]);
  });

  // Kills: a template string that stops at a line break or at its first `${`, and one that reads the expression's own text.
  it("a template string spans lines and leaves its expressions out", () => {
    expect(after("x.getByText(`Total ${count} (items)`)", "getByText(")).toEqual(["Total   (items)"]);
    expect(after("x.getByText(`Total ${fmt(`a ${b}`, \"}\")} (items)`)", "getByText(")).toEqual(["Total   (items)"]);
    expect(after("x.getByText(`two\nlines (x)`)", "getByText(")).toEqual(["two\nlines (x)"]);
    expect(after("x.getByText(`a \\` (b)`)", "getByText(")).toEqual(["a ` (b)"]);
    expect(after("x.getByText(`A ${f(`}`)} (b)`)", "getByText(")).toEqual(["A   (b)"]);
    expect(after("x.getByText(`A ${f(\"}\")} (b)`)", "getByText(")).toEqual(["A   (b)"]);
    expect(after("x.getByText(`A ${f(1 (b)`)", "getByText(")).toEqual([]);
    // A template that does not close within a few thousand characters is no text (as the plain characters it was read as before).
    expect(after(`x.getByText(\`${"z".repeat(6_000)}\`)`, "getByText(")).toEqual([]);
  });

  // Kills: reading further than the call (a text of the next statement), and a call that does not close counting.
  it("ends at the first bracket that is code, and a call that never closes is none", () => {
    expect(after('x.getByText("a", { exact: false }); y("b")', "getByText(")).toEqual(["a"]);
    expect(after('x.getByText(f("a"), "b")', "getByText(")).toEqual(["a"]);
    expect(after('x.getByText("a"', "getByText(")).toEqual([]);
    expect(after(`x.getByText("${"z".repeat(400)}")`, "getByText(")).toEqual(["z".repeat(400)]);
    expect(after(`x.getByText(${"1, ".repeat(200)}"late")`, "getByText(")).toEqual([]);
  });

  // Kills: a comment inside the call counting as a text (a commented-out argument), and a comment's bracket or quote ending or swallowing the call.
  it("a comment inside the call is no text, and nothing in it ends the call", () => {
    expect(after('x.getByText(/* "old (1)" */ "new")', "getByText(")).toEqual(["new"]);
    expect(after('x.getByText( // don\'t (ever)\n "new")', "getByText(")).toEqual(["new"]);
  });

  // Kills: a quote that is no string (prose, another language's character) swallowing what follows it.
  it("a quote that does not close on its line is the plain character it is", () => {
    expect(after("x.getByText(it's, \"ok\")", "getByText(")).toEqual(["ok"]);
    expect(after("x.getByText(it's, \"ok\")\nmore of it's here", "getByText(")).toEqual(["ok"]);
  });
});

describe("codeOf and statementsOf: where a call or a cut can be found", () => {
  // Kills: a call named in a comment or in a string being found as code.
  it("blanks comments and the inside of strings, nothing else", () => {
    const source = 'a("x;y"); // b(1);\n/* c(2); */ d(`e;\nf`)';
    const code = codeOf(source);
    expect(code.length).toBe(source.length);
    expect(code.split("\n").length).toBe(2);
    expect(code).not.toMatch(/b\(1\)|c\(2\)|[ef]/u);
    expect(code).toContain("a(\"");
    expect(code).toContain("d(`");
  });

  // Kills: a `;` inside a text cutting the statement (the call then never closes), and a `;` or a test block named in a comment cutting one.
  it("cuts at `;` and at a new test block only where they are code", () => {
    expect(statementsOf('it("a", () => { expect(x.getByText("Total: 3; tax: 1")).toBeInTheDocument(); });')).toEqual([
      'it("a", () => { expect(x.getByText("Total: 3; tax: 1")).toBeInTheDocument()', "})",
    ]);
    expect(statementsOf("a(); // b();\nc(); /* d();\n it(1) */ e()")).toEqual(["a()", "// b();\nc()", "/* d();\n it(1) */ e()"]);
    expect(statementsOf('a();\nit("x", () => 1)')).toEqual(["a()", 'it("x", () => 1)']);
    expect(statementsOf("const s = `one\nit(two)`")).toEqual(["const s = `one\nit(two)`"]);
  });

  it("a name option is read after name:, as a string or a pattern, never a comment", () => {
    expect(literalFrom('{ name: "Bananas (3)" }', 7)).toBe("Bananas (3)");
    expect(literalFrom("{ name:   /bananas \\(3\\)/i }", 8)).toBe("bananas (3)");
    expect(literalFrom("{ name: label }", 7)).toBeUndefined();
    expect(literalFrom('{ name: // "x"\n "y" }', 7)).toBeUndefined();
    expect(literalFrom('{ name: /* "x" */ "y" }', 7)).toBeUndefined();
  });

  // Kills: a quote or a backtick inside a regular expression opening a string that swallows the code after it (and the cuts in it), for a pattern at the start, after a word, after spaces or after a bracket.
  it("a quote or backtick inside a pattern is no string", () => {
    expect(statementsOf("x.test(/`/); y(`a;b`)")).toEqual(["x.test(/`/)", "y(`a;b`)"]);
    expect(statementsOf("/`/.test(x); y(`a;b`)")).toEqual(["/`/.test(x)", "y(`a;b`)"]);
    expect(statementsOf("return /`/.test(x); y(`a;b`)")).toEqual(["return /`/.test(x)", "y(`a;b`)"]);
    expect(statementsOf("x.test(   /`/ ); y(`a;b`)")).toEqual(["x.test(   /`/ )", "y(`a;b`)"]);
    expect(statementsOf("x.test(a / `b; c`)")).toEqual(["x.test(a / `b; c`)"]);
  });
});

describe("the names rule: a text with a bracket in it is named", () => {
  const claim: TestRequirementClaim = { claimId: "c1", text: 'The list shows "Bananas (3)" for the basket', visual: true };
  const answer = { pass: true, reason: "ok" };
  const reviewed = { ran: true as const, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
  const PROVES: TestRequirementItem = { checkId: "k1", verdict: "proves_change", reason: "assertion_failed_on_old" };
  const testOf = (body: string): ChangedTestSource => ({
    path: "src/basket/Basket.test.tsx",
    source: ['import { render, screen } from "@testing-library/react";', 'import { Basket } from "./Basket";', 'it("shows the basket", () => {', "  render(<Basket />);", ...body.split("\n"), "});"].join("\n"),
  });
  const verdictOf = (body: string, text = claim.text) => testRequirementProofOf({
    claims: [{ ...claim, text }], checkProves: { k1: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" }], proofItems: [PROVES], weakening: [], changedTests: [testOf(body)], changedSources: ["src/basket/Basket.tsx"],
    reviews: { [testReviewKeyForRequirement("k1", "c1")]: reviewed },
  })[0]!;

  // Kills: the live miss (X4 1.1): the same test without the brackets read Proven, with them "does not name".
  it("toHaveTextContent, getByText, a name option and a pattern each name a text with brackets", () => {
    expect(verdictOf('  expect(screen.getByTestId("basket")).toHaveTextContent("Bananas (3)");')).toMatchObject({ result: "proven" });
    expect(verdictOf('  expect(screen.getByText("Bananas (3)")).toBeInTheDocument();')).toMatchObject({ result: "proven" });
    expect(verdictOf('  expect(screen.getByRole("listitem", { name: "Bananas (3)" })).toBeInTheDocument();')).toMatchObject({ result: "proven" });
    expect(verdictOf("  expect(screen.getByText(/Bananas \\(3\\)/)).toBeInTheDocument();")).toMatchObject({ result: "proven" });
    expect(verdictOf("  expect(screen.getByText(`Bananas (${3})`)).toBeInTheDocument();", 'The list shows "Bananas" for the basket')).toMatchObject({ result: "proven" });
    expect(verdictOf('  expect(screen.getByText("Total: 3; Bananas (3)")).toBeInTheDocument();')).toMatchObject({ result: "proven" });
  });

  // Kills: reading more than before: the same words in a comment, in a string that is no call's argument, or in a call that never closes name nothing.
  it("the same words in a comment or in a string that is no call's argument name nothing", () => {
    const named = (body: string) => verdictOf(body).reason;
    expect(named('  // expect(screen.getByText("Bananas (3)")).toBeInTheDocument()\n  expect(screen.getByText("Oranges")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
    expect(named('  /* screen.getByText("Bananas (3)") */\n  expect(screen.getByText("Oranges")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
    expect(named('  const note = "screen.getByText(\\"Bananas (3)\\")";\n  expect(screen.getByText("Oranges")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
    expect(named('  expect(screen.getByText("Bananas")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
    // A name option inside a comment or a string is no option either.
    expect(named('  // screen.getByRole("listitem", { name: "Bananas (3)" })\n  expect(screen.getByText("Oranges")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
    expect(named('  const note = \'{ name: "Bananas (3)" }\';\n  expect(screen.getByText("Oranges")).toBeInTheDocument();')).toBe("test_does_not_name_requirement");
  });

  // Kills: a negative expectation turning positive because its text now reads whole.
  it("a text with brackets named only by a negative expectation is still negative only", () => {
    expect(verdictOf('  expect(screen.queryByText("Bananas (3)")).not.toBeInTheDocument();')).toMatchObject({ result: "checked_not_proven", reason: "test_negative_only" });
  });
});

// A test file is text a customer controls, read on the server: no input may make the reading take long or recurse without end. A template inside a `${}` that does not close used to be read again from its backtick for every way
// the rest could be cut (90 characters took 26 seconds). The bound is generous: what it guards against takes hours, not seconds.
describe("hostile sources are read in a bounded time and never throw", () => {
  const CAP = 12_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(CAP / unit.length)).slice(0, CAP);
  const HOSTILE: Record<string, string> = {
    "nested unclosed templates": fill("`${"), "nested closed templates": "`${".repeat(2000) + "}`".repeat(2000), "templates and quotes": fill("`${'`${'"), "bare backticks": fill("`"), "bare quotes": fill("\""), "mixed quotes": fill("'\"`"),
    "regex openers": fill("/["), "slashes": fill("a/b/"), "brackets": fill("(((("), "calls that do not close": fill("getByText("), "calls with templates": fill("getByText(`${"), "dollar braces": fill("${"), "lines of backticks": fill("`\n"),
  };
  it.each(Object.entries(HOSTILE))("%s", (_name, source) => {
    const began = Date.now();
    expect(() => { codeOf(source); statementsOf(source); argumentLiterals(source, 0); argumentLiterals(`getByText(${source}`, 10); }).not.toThrow();
    expect(Date.now() - began).toBeLessThan(5_000);
  });
  it("a template nested in a template's `${}` part is read whole, as deep as real code goes, and no deeper than the bound", () => {
    const nested = (levels: number): string => "`a" + "${`b".repeat(levels - 1) + "${x}" + "`}".repeat(levels - 1) + "`";
    expect(argumentLiterals(`${nested(3)})`, 0)).toHaveLength(1);
    expect(argumentLiterals(`${nested(20)})`, 0)).toHaveLength(1);
    // Deeper than any real test: no text, and no recursion without end.
    expect(argumentLiterals(`${nested(200)})`, 0)).toEqual([]);
  });
  it("a template that does not close inside a `${}` part ends the reading of that part, so the call is ignored as an unclosed one", () => {
    expect(argumentLiterals("`a ${ `b ${ c ) rest", 0)).toEqual([]);
    expect(argumentLiterals("`a ${ x } b`)", 0)).toEqual(["a   b"]);
  });
});
