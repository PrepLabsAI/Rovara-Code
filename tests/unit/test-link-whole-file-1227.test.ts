// OP-FIX-MATCHTEXT 1227 (unproven deep check, group B, X1 3 and X2 2): a plan link to a whole Java or Kotlin test FILE never matched the tests that file holds, so "the test linked to this requirement was not added or changed"
// was said of a test that was. A file link now matches the ids of its own package and class (`demo/CalcGcdTest::name`), by the same rule a `file::name` link already uses, and nothing else: unsure is no match.
import { describe, expect, it } from "vitest";
import { testMatchesLink, testRequirementProofOf, testReviewKey, testReviewKeyForRequirement, type TestRequirementInput, type TestRequirementItem } from "../../packages/contracts/src/test-requirement-proof.js";

const FILE = "src/test/java/demo/CalcGcdTest.java";

describe("a link to a whole JVM test file matches the tests of its package and class", () => {
  // Kills: the whole-file link needing an equal path (the live miss).
  it("matches every test id of the class the file declares, for each JVM language and a module's source root", () => {
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", FILE)).toBe(true);
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero()", FILE)).toBe(true);
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", `${FILE}`)).toBe(true);
    expect(testMatchesLink("dev/app/EchoTest::echoes", "src/test/kotlin/dev/app/EchoTest.kt")).toBe(true);
    expect(testMatchesLink("dev/app/SpecTest::works", "src/test/groovy/dev/app/SpecTest.groovy")).toBe(true);
    expect(testMatchesLink("dev/app/SpecTest::works", "src/test/scala/dev/app/SpecTest.scala")).toBe(true);
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "services/calc/src/integrationTest/java/demo/CalcGcdTest.java")).toBe(true);
    // A link that starts at the package (no source root) is the class path itself.
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "demo/CalcGcdTest.java")).toBe(true);
  });

  // Kills: a nested class (declared inside the file) being left out of a whole-file link, and the link matching a class that only starts with the file's name.
  it("a class nested in the file is held by it, a class that only shares the start of its name is not", () => {
    expect(testMatchesLink("demo/CalcGcdTest$Zero::isZero", FILE)).toBe(true);
    expect(testMatchesLink("demo/CalcGcdTestExtra::x", FILE)).toBe(false);
    expect(testMatchesLink("demo/CalcGcdTestExtra$Inner::x", FILE)).toBe(false);
  });

  // Kills: a matcher on the class name alone (another package or another module's package) or on a suffix of the path.
  it("never matches a class of the same name in another package, or a package that only ends alike", () => {
    expect(testMatchesLink("other/CalcGcdTest::gcdOfZero", FILE)).toBe(false);
    expect(testMatchesLink("xdemo/CalcGcdTest::gcdOfZero", FILE)).toBe(false);
    expect(testMatchesLink("CalcGcdTest::gcdOfZero", FILE)).toBe(false);
    // More package folders in the link than in the id: another package (`com.acme.demo`), never `demo`.
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "src/test/java/com/acme/demo/CalcGcdTest.java")).toBe(false);
    // The id's package is longer than the link names: the link's file is not that class.
    expect(testMatchesLink("com/acme/demo/CalcGcdTest::gcdOfZero", FILE)).toBe(false);
  });

  // Kills: a link with no folder matching every package's class of that name, a file kind whose id names no class, and a link that is no source file.
  it("a file link with no folder, a Go or Rust or JS file, a folder and a test name stay as they were", () => {
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "CalcGcdTest.java")).toBe(false);
    expect(testMatchesLink("example.com/mod/pkg::TestGcd", "pkg/calc_test.go")).toBe(false);
    expect(testMatchesLink("tests/calc::adds", "crate/tests/calc.rs")).toBe(false);
    expect(testMatchesLink("demo/calc::adds", "tests/demo/calc.test.ts")).toBe(false);
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "src/test/java/demo")).toBe(false);
    expect(testMatchesLink("demo/CalcGcdTest::gcdOfZero", "src/test/java/demo/CalcGcdTest")).toBe(false);
    // The older reads: a test name, an equal id, a path suffix of a file id.
    expect(testMatchesLink("tests/calc.test.ts::adds", "tests/calc.test.ts")).toBe(true);
    expect(testMatchesLink("tests/calc.test.ts::adds", "adds")).toBe(true);
    // An id with no file part (a name only) has no class to name.
    expect(testMatchesLink("gcdOfZero", FILE)).toBe(false);
  });
});

describe("the rule: a requirement linked to a whole Java test file sees that file's tests", () => {
  const claims = [{ claimId: "1", text: "gcd of zero is the other number", visual: false }];
  const perTest = (test: string, verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"]): TestRequirementItem => ({ checkId: "k", granularity: "test", test, verdict, reason });
  const answer = { pass: true, reason: "ok" };
  const reviewed = { ran: true as const, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
  const input = (items: TestRequirementItem[], link: string): TestRequirementInput => ({
    claims, checkProves: { k: ["1"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: items, weakening: [], changedTests: [{ path: FILE, source: "x" }], changedSources: [],
    reviews: { [testReviewKey("k")]: reviewed, [testReviewKeyForRequirement("k", "1")]: reviewed }, testLinks: { "1": [link] },
  });
  const reasonOf = (items: TestRequirementItem[], link: string) => testRequirementProofOf(input(items, link)).map((verdict) => [verdict.result, verdict.reason]);

  // Kills: the live sentence "the test linked to this requirement was not added or changed" said of a test the change added.
  it("a whole-file link finds the test the change added and reads it, Proven only when it failed before and its review passed", () => {
    expect(reasonOf([perTest("demo/CalcGcdTest::gcdOfZero", "proves_change", "assertion_failed_on_old")], FILE)).toEqual([["proven", "test_failed_before_passes_now"]]);
    // A test that passed on the old code too is read as such: finding it never makes it proof.
    expect(reasonOf([perTest("demo/CalcGcdTest::gcdOfZero", "does_not_prove", "passed_on_old")], FILE)).toEqual([["checked_not_proven", "test_passes_without_change"]]);
  });

  // Kills: a link to another package's class of the same name reading this class's test.
  it("a link to another package's class of the same name finds nothing: still 'not among the new tests'", () => {
    expect(reasonOf([perTest("demo/CalcGcdTest::gcdOfZero", "proves_change", "assertion_failed_on_old")], "src/test/java/other/CalcGcdTest.java")).toEqual([["checked_not_proven", "test_not_among_new"]]);
  });
});

// A JVM or Go test id names a class or a package, never the module or the file: the same class path can be in two modules of one repository. A source link (a whole file, or `file::name`) speaks only for a test file the change holds.
describe("a source link speaks only for a test file the change really holds", () => {
  const B = "moduleB/src/test/java/demo/CalcTest.java";
  const A = "moduleA/src/test/java/demo/CalcTest.java";
  const ID = "demo/CalcTest::adds";

  // Kills: the module's own file standing for another module's class of the same name (both link forms).
  it("a link to another module's file never matches, whole file or file::name; the file the change holds does", () => {
    expect(testMatchesLink(ID, A, [B])).toBe(false);
    expect(testMatchesLink(ID, `${A}::adds`, [B])).toBe(false);
    expect(testMatchesLink(ID, B, [B])).toBe(true);
    expect(testMatchesLink(ID, `${B}::adds`, [B])).toBe(true);
    expect(testMatchesLink(ID, `./${B}`, [B])).toBe(true);
  });

  // Kills: a link that leaves out the module, or one that names more of the path than the change's list does, being refused.
  it("a link may leave out the module, or the change's own list may", () => {
    expect(testMatchesLink(ID, "src/test/java/demo/CalcTest.java", [B])).toBe(true);
    expect(testMatchesLink(ID, "src/test/java/demo/CalcTest.java::adds", [B])).toBe(true);
    expect(testMatchesLink(ID, A, ["src/test/java/demo/CalcTest.java"])).toBe(true);
    // A path that only ends alike is no suffix of a folder.
    expect(testMatchesLink(ID, "src/test/java/demo/CalcTest.java", ["xmoduleB/src/test/java/demo/CalcTestX.java"])).toBe(false);
    expect(testMatchesLink(ID, "src/test/java/demo/CalcTest.java", ["xsrc/test/java/demo/CalcTest.java"])).toBe(false);
  });

  // Kills: the change's list being read when it is not known (the sources were not read), which would turn a missing list into "no test is held".
  it("a change whose files are not known reads the link as it always did", () => {
    expect(testMatchesLink(ID, A)).toBe(true);
    expect(testMatchesLink(ID, A, [])).toBe(true);
    expect(testMatchesLink(ID, `${A}::adds`, [])).toBe(true);
  });

  // Kills: Go's file link staying outside the rule.
  it("a Go file link needs its file in the change, too", () => {
    expect(testMatchesLink("example.com/mod/pkg::TestGcd", "pkg/calc_test.go::TestGcd", ["other/calc_test.go"])).toBe(false);
    expect(testMatchesLink("example.com/mod/pkg::TestGcd", "pkg/calc_test.go::TestGcd", ["pkg/calc_test.go"])).toBe(true);
  });

  // Kills: the rule reading the link without the change's files (the review's inputs keep the older read: more tests, never fewer, so the rule is the tighter).
  it("the rule reads the change's test files: another module's link finds nothing, the held file's link proves", () => {
    const claims = [{ claimId: "1", text: "adds two numbers", visual: false }];
    const item: TestRequirementItem = { checkId: "k", granularity: "test", test: ID, verdict: "proves_change", reason: "assertion_failed_on_old" };
    const answer = { pass: true, reason: "ok" };
    const reviewed = { ran: true as const, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
    const run = (link: string) => testRequirementProofOf({
      claims, checkProves: { k: ["1"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [item], weakening: [], changedTests: [{ path: B, source: "x" }], changedSources: [],
      reviews: { [testReviewKey("k")]: reviewed, [testReviewKeyForRequirement("k", "1")]: reviewed }, testLinks: { "1": [link] },
    }).map((verdict) => [verdict.result, verdict.reason]);
    expect(run(A)).toEqual([["checked_not_proven", "test_not_among_new"]]);
    expect(run(`${A}::adds`)).toEqual([["checked_not_proven", "test_not_among_new"]]);
    expect(run(B)).toEqual([["proven", "test_failed_before_passes_now"]]);
    expect(run(`${B}::adds`)).toEqual([["proven", "test_failed_before_passes_now"]]);
  });
});
