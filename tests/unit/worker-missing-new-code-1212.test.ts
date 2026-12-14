// Beta 1212: a task that adds a plain new function and its test was never Proven, because the new test's failure on the original code ("slugify is not a function") was no assertion. It proves the change when what it cannot find is
// code THE CHANGE ADDED, and only then. Real runner output for each language; the negatives are the failures that are some other cause (a missing package, a file that does not parse, a name nobody added).
import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectCommand } from "../../packages/contracts/src/index.js";
import { absentOnBase, addedCodeOf, namesOnlyNewCode } from "../../packages/worker/src/verification/missing-new-code.js";
import { failureVerdict, runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { git, passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const exec = promisify(execFile);

const diff = (path: string, added: string[], created = false) => [
  `diff --git a/${path} b/${path}`, created ? "new file mode 100644" : `index 1111111..2222222 100644`, created ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`, "@@ -0,0 +1 @@", ...added.map((line) => `+${line}`),
].join("\n");

describe("what the change adds", () => {
  it("is the words of the lines it adds to code, and the name of a code file it creates", () => {
    const added = addedCodeOf([diff("src/index.js", ["function slugify(text) {", "module.exports = { greet, slugify };"]), diff("app/mathx.py", ["def clamp(value, low, high):"], false), diff("app/slug.py", ["x = 1"], true)].join("\n"));
    expect(added.words).toContain("slugify");
    expect(added.words).toContain("clamp");
    expect(added.files).toEqual(new Set(["slug"]));
  });

  it("ignores test files, lock files and data files: their words are not code the change wrote", () => {
    const added = addedCodeOf([diff("test/index.test.js", ["function inTest() {}"]), diff("package-lock.json", ['"slugify": "1.0.0"']), diff("README.md", ["slugify docs"]), diff("tests/helpers.py", ["def helper():"], true)].join("\n"));
    expect(added.words.size + added.files.size).toBe(0);
  });
});

const ADDED = { words: new Set(["slugify", "clamp", "parseDuration"]), files: new Set(["durations"]) };

describe("a failure that names only code the change added", () => {
  const node = `TAP version 13
# Subtest: slugify lowercases
not ok 2 - slugify lowercases
  ---
  failureType: 'testCodeFailure'
  error: 'slugify is not a function'
  code: 'ERR_TEST_FAILURE'
  name: 'TypeError'
  stack: |-
    TestContext.<anonymous> (/work/test/index.test.js:6:49)
  ...
# fail 1
`;
  it.each([
    ["Node's test runner (TAP, the TypeError is not on the message line: the real shape of fx-node-small)", node],
    ["Vitest or Jest: TypeError", "FAIL test/index.test.js > slugify\nTypeError: slugify is not a function\n ❯ test/index.test.js:6:5"],
    ["a compiled import, `(0 , _index.slugify)`", "TypeError: (0 , _index.slugify) is not a function"],
    ["Node ESM: the module has no such export", "SyntaxError: The requested module '../src/index.js' does not provide an export named 'slugify'"],
    ["Jest: the file the change created", "Test suite failed to run\n\n  Cannot find module '../src/durations' from 'test/durations.test.js'"],
    ["Vitest: the file the change created", 'Error: Failed to resolve import "../src/durations.js" from "test/durations.test.js". Does the file exist?'],
    ["Python unittest: AttributeError on the module (the real shape of fx-py-small)", "ERROR: test_clamp (__main__.MathxTests.test_clamp)\nTraceback (most recent call last):\nAttributeError: module 'mathx' has no attribute 'clamp'\n\nFAILED (errors=1)"],
    ["pytest: the import in the test module", "ImportError while importing test module '/w/tests/test_mathx.py'.\nE   ImportError: cannot import name 'clamp' from 'mathx' (/w/mathx.py)\nERROR tests/test_mathx.py\n!!! Interrupted: 1 error during collection !!!"],
    ["Python: a module the change created", "E   ModuleNotFoundError: No module named 'app.durations'"],
    ["Python NameError", "NameError: name 'clamp' is not defined"],
    ["Go: a function the change added", "# example.com/pkg [example.com/pkg.test]\n./slug_test.go:9:9: undefined: slugify\nFAIL\texample.com/pkg [build failed]"],
  ])("%s proves the change", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED)).toBe(true);
    expect(failureVerdict(output, ADDED)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("is not told apart without knowing what the change added: the older reading stands (a load failure that proves nothing)", () => {
    expect(failureVerdict(node)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });
});

describe("a failure with some other cause proves nothing", () => {
  it.each([
    ["a package that is not installed", "Error: Cannot find module 'lodash'"],
    ["a Python package that is not installed", "ModuleNotFoundError: No module named 'requests'"],
    ["a name nobody added", "TypeError: helperThatDoesNotExist is not a function"],
    ["a name the change added AND one it did not", "TypeError: slugify is not a function\nTypeError: ghost is not a function"],
    ["a syntax error in a file, beside the missing name", "SyntaxError: Unexpected token '}'\nTypeError: slugify is not a function"],
    ["a Python syntax error in another file", "  File \"/w/app/other.py\", line 3\n    def (:\nSyntaxError: invalid syntax\nAttributeError: module 'mathx' has no attribute 'clamp'"],
    ["a TypeScript error that names no missing thing", "test/a.test.ts(3,5): error TS2339: Property 'x' does not exist on type 'Y'.\nTypeError: slugify is not a function"],
    ["a Go compile error that is not a missing name", "./slug_test.go:9:9: cannot use 1 (untyped int constant) as string value\n./slug_test.go:10:2: undefined: slugify"],
    ["a failure that names nothing missing (a crash, a port in use)", "Error: listen EADDRINUSE: address already in use :::3000"],
    ["Node ESM: a package missing beside the new name", "TypeError: slugify is not a function\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /w/test/a.test.js"],
  ])("%s", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED)).toBe(false);
    expect(failureVerdict(output, ADDED).reason).not.toBe("new_code_missing_on_old");
  });

  // Review 2087: "added code" is every word on an added line, so the word alone must never make a failure the change's. Each case below read as proving before the review.
  const WORDY = { words: new Set(["client", "requests", "json", "resp", "map", "list", "x", "undefined"]), files: new Set<string>() };
  it.each([
    ["a module whose name is only a word on an added line (`client.send()`), missing on the original code for another reason", "Error: Cannot find module './generated/client' from 'test/a.test.js'"],
    ["a third-party package the change imports (`import requests`), not installed where the original code ran", "ModuleNotFoundError: No module named 'requests'"],
    ["a None value, not missing code (`resp.json()` on a None)", "AttributeError: 'NoneType' object has no attribute 'json'"],
    ["an undefined value called", "TypeError: undefined is not a function"],
  ])("%s proves nothing", (_name, output) => {
    expect(namesOnlyNewCode(output, WORDY)).toBe(false);
    expect(failureVerdict(output, WORDY).reason).not.toBe("new_code_missing_on_old");
  });

  it("a check run that reads no failure of its own proves nothing", () => {
    expect(namesOnlyNewCode("", ADDED)).toBe(false);
  });
});

// The whole path on a real repository with the real runner (Node's own test runner, the shape of the fx-node-small task): the start commit, the candidate, the run on the original code, the output read.
describe("a real node --test run on the original code", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const COMMAND: ProjectCommand = { cwd: ".", executable: "node", args: ["--test", "test/index.test.js"], timeoutSeconds: 60 };
  const TEST = (imports: string, body: string) => `const assert = require("node:assert/strict");\nconst { test } = require("node:test");\n${imports}\ntest("greet", () => { assert.equal(greet("A"), "Hello, A!"); });\n${body}`;
  const GREET = 'function greet(n) { return `Hello, ${n}!`; }\n';

  async function proofOf(candidate: { source: string; test: string }) {
    const made = await repositoryWithCandidate({ "src/index.js": `${GREET}module.exports = { greet };\n`, "test/index.test.js": TEST('const { greet } = require("../src");', "") }, { "src/index.js": candidate.source, "test/index.test.js": candidate.test });
    cleanup.push(made.directory);
    const runners = {
      async runProjectCommand(command: ProjectCommand) {
        try { const done = await exec(command.executable, command.args, { cwd: made.directory, encoding: "utf8" }); return { exitCode: 0, timedOut: false, stdout: done.stdout, stderr: done.stderr }; }
        catch (error) { const failed = error as { code?: number; stdout?: string; stderr?: string }; return { exitCode: failed.code ?? 1, timedOut: false, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" }; }
      },
      async runAgentCommand(): Promise<never> { throw new Error("no agent commands in a project-check proof"); },
    };
    return runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "node --test")], runners,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
  }

  it("a new function and its test: the test fails on the original code only because the function is not there, which proves the change", async () => {
    const proof = await proofOf({
      source: `${GREET}function slugify(text) { return String(text).toLowerCase(); }\nmodule.exports = { greet, slugify };\n`,
      test: TEST('const { greet, slugify } = require("../src");', 'test("slugify", () => { assert.equal(slugify("Hi"), "hi"); });\n'),
    });
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "new_code_missing_on_old" })]);
  });

  // Review 2087: a word on an added line that the original code already had (`map`) is not new code: the original code is missing it for another reason (here: a value that is not an array), never because of the change.
  it("a missing name the original code already had is not new code, even on a line the change adds", async () => {
    const made = await repositoryWithCandidate({ "src/a.js": "const map = 1;\nmodule.exports = { map };\n" }, { "src/a.js": "const map = 1;\nconst twice = (list) => list.map((x) => x * 2);\nmodule.exports = { map, twice };\n" });
    cleanup.push(made.directory);
    const repository = { directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha };
    const added = addedCodeOf(git(made.directory, "diff-tree", "-r", "-p", "-U0", "--no-renames", `${made.startCommit}^{tree}`, made.candidateTreeSha));
    expect(added.words).toContain("map");
    const output = "TypeError: items.map is not a function";
    const narrowed = await absentOnBase(added, [output], [repository]);
    expect(narrowed?.words.has("map")).toBe(false);
    expect(narrowed?.words.has("twice")).toBe(true);
    expect(failureVerdict(output, narrowed)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    expect(failureVerdict("TypeError: twice is not a function", await absentOnBase(added, ["TypeError: twice is not a function"], [repository]))).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  // P3 (rules 3): a load failure on the original code is read against the control run, not the text. The original code's own tests pass, so the new test's failure there is the change's ("fails without the change", still subject
  // to the review). A package that only the change's build files bring in is the build-file guard's (fails-without-change tests); here no build file changed.
  it("a new test that needs a package that is not installed: read against the control run, not the text", async () => {
    const proof = await proofOf({
      source: `${GREET}module.exports = { greet, extra: 1 };\n`,
      test: TEST('const { greet } = require("../src");\nconst missing = require("a-package-nobody-installed");', 'test("uses it", () => { missing(); });\n'),
    });
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "proves_change", reason: "needs_change_to_load" })]);
  });
});

// Beta 1213 round 2: Java and Kotlin tasks that add a method and test it read 0 proven, because the compilers' "cannot find symbol" / "Unresolved reference" were read as a load failure. Real compiler output, one sample per compiler.
describe("compiled languages: a compile error that names only code the change added proves the change", () => {
  const ADDED_COMPILED = { words: new Set(["isPalindrome", "isAnagram", "reverseWords", "wordCount", "Reverse", "shout", "slugify", "titleCase", "Slugger"]), files: new Set<string>() };
  const javac = `> Task :compileTestJava FAILED
/w/src/test/java/example/StringsTest.java:11: error: cannot find symbol
        assertTrue(Strings.isPalindrome("abba"));
                          ^
  symbol:   method isPalindrome(String)
  location: class Strings
1 error

FAILURE: Build failed with an exception.
* What went wrong:
Execution failed for task ':compileTestJava'.
> Compilation failed; see the compiler error output for details.`;
  const maven = `[ERROR] COMPILATION ERROR :
[ERROR] /w/src/test/java/example/StringsTest.java:[11,27] cannot find symbol
[ERROR]   symbol:   method isPalindrome(java.lang.String)
[ERROR]   location: class example.Strings
[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.11.0:testCompile (default-testCompile) on project demo: Compilation failure`;
  const kotlin1 = `> Task :compileTestKotlin FAILED
e: /w/src/test/kotlin/AnagramTest.kt: (12, 20): Unresolved reference: isAnagram

FAILURE: Build failed with an exception.
Execution failed for task ':compileTestKotlin'.
> Compilation error. See log for more details`;
  const kotlin2 = `> Task :compileTestKotlin FAILED
e: file:///w/src/test/kotlin/AnagramTest.kt:12:20 Unresolved reference 'isAnagram'.

FAILURE: Build failed with an exception.
> Compilation error. See log for more details`;
  const csharp = `/w/StringsTests/StringsTests.cs(12,20): error CS0103: The name 'Reverse' does not exist in the current context [/w/StringsTests/StringsTests.csproj]
Build FAILED.`;
  const csharpMember = "/w/StringsTests/StringsTests.cs(12,27): error CS1061: 'string' does not contain a definition for 'shout' and no accessible extension method 'shout' accepting a first argument of type 'string' could be found (are you missing a using directive or an assembly reference?) [/w/StringsTests/StringsTests.csproj]";
  const csharpType = "/w/StringsTests/StringsTests.cs(12,27): error CS0117: 'Strings' does not contain a definition for 'slugify' [/w/StringsTests/StringsTests.csproj]";
  const rustFunction = `error[E0425]: cannot find function \`wordCount\` in this scope
 --> src/lib.rs:20:20
  |
20 |         assert_eq!(wordCount("a b"), 2);
  |                    ^^^^^^^^^ not found in this scope

error: could not compile \`demo\` (lib test) due to 1 previous error`;
  const rustMethod = `error[E0599]: no method named \`titleCase\` found for reference \`&str\` in the current scope
  --> tests/words.rs:5:24

error: could not compile \`demo\` (test "words") due to 1 previous error`;
  const swift = `/w/Tests/StringsTests/StringsTests.swift:9:16: error: cannot find 'reverseWords' in scope
        XCTAssertEqual(reverseWords("a b"), "b a")
                       ^~~~~~~~~~~~
error: fatalError`;
  const swiftMember = "/w/Tests/StringsTests/StringsTests.swift:9:30: error: value of type 'String' has no member 'isPalindrome'";
  const scala2 = `[error] /w/src/test/scala/StringsSpec.scala:10:12: not found: value slugify
[error]     slugify("Hi") shouldBe "hi"
[error]     ^
[error] one error found`;
  const scalaMember = "[error] /w/src/test/scala/StringsSpec.scala:10:12: value titleCase is not a member of String";

  it.each([
    ["javac through Gradle", javac], ["javac through Maven", maven], ["kotlinc 1.x", kotlin1], ["kotlinc 2.x", kotlin2],
    ["C# CS0103", csharp], ["C# CS1061", csharpMember], ["C# CS0117", csharpType],
    ["Rust E0425", rustFunction], ["Rust E0599", rustMethod], ["Swift: cannot find in scope", swift], ["Swift: no member", swiftMember],
    ["Scala: not found", scala2], ["Scala: not a member", scalaMember],
  ])("%s", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED_COMPILED)).toBe(true);
    expect(failureVerdict(output, ADDED_COMPILED)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("the older reading stands without knowing what the change added: a load failure that proves nothing", () => {
    expect(failureVerdict(javac)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });

  it.each([
    ["javac: a name nobody added", javac.replaceAll("isPalindrome", "ghost")],
    ["javac: a missing name beside a file that does not parse", `${javac}\n/w/src/main/java/example/Other.java:3: error: ';' expected`],
    ["javac: a package that does not exist beside the new name", `${javac}\n/w/src/test/java/example/StringsTest.java:2: error: package org.junit.jupiter.nope does not exist`],
    ["javac through Maven: a package that does not exist beside the new name", `${maven}\n[ERROR] /w/src/test/java/example/StringsTest.java:[2,30] package org.junit.jupiter.nope does not exist`],
    ["javac through Maven: a missing name beside a file that does not parse", `${maven}\n[ERROR] /w/src/main/java/example/Other.java:[3,10] ';' expected`],
    ["kotlinc: another compile error beside the new name", `${kotlin1}\ne: /w/src/test/kotlin/AnagramTest.kt: (14, 5): Type mismatch: inferred type is String but Int was expected`],
    ["kotlinc 2.x: a name nobody added", kotlin2.replace("isAnagram", "ghost")],
    ["C#: another compile error beside the new name", `${csharp}\n/w/StringsTests/StringsTests.cs(14,5): error CS0029: Cannot implicitly convert type 'int' to 'string'`],
    ["Rust: a name nobody added", rustFunction.replace("wordCount", "ghost")],
    ["Swift: another compile error beside the new name", `${swift}\n/w/Tests/StringsTests/StringsTests.swift:12:5: error: cannot convert value of type 'Int' to expected argument type 'String'`],
    ["Scala: another compile error beside the new name", `${scala2}\n[error] /w/src/test/scala/StringsSpec.scala:12:5: type mismatch;`],
  ])("%s proves nothing", (_name, output) => {
    expect(namesOnlyNewCode(output, ADDED_COMPILED)).toBe(false);
    expect(failureVerdict(output, ADDED_COMPILED).reason).not.toBe("new_code_missing_on_old");
  });

  it("test files of these languages are not code the change wrote, so the word a new test uses never makes the failure the change's", () => {
    const added = addedCodeOf([
      diff("src/test/java/example/StringsTest.java", ["assertTrue(Strings.isPalindrome(\"abba\"));"]),
      diff("StringsTests/StringsTests.cs", ["Assert.Equal(\"a\", Strings.Reverse(\"a\"));"]),
      diff("Tests/StringsTests/StringsTests.swift", ["XCTAssertEqual(reverseWords(\"a b\"), \"b a\")"]),
      diff("src/test/kotlin/AnagramTest.kt", ["assertTrue(isAnagram(\"a\", \"a\"))"]),
      diff("src/main/java/example/Strings.java", ["static String trim(String s) { return s.strip(); }"]),
    ].join("\n"));
    expect(added.words).toContain("trim");
    for (const word of ["isPalindrome", "Reverse", "reverseWords", "isAnagram"]) expect(added.words).not.toContain(word);
  });
});

describe("compiled languages on a real repository: a missing name that exists in the original code is not new code", () => {
  const cleanup: string[] = [];
  afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
  const KOTLIN_UNRESOLVED = (name: string) => `> Task :compileTestKotlin FAILED\ne: file:///w/src/test/kotlin/AnagramTest.kt:12:20 Unresolved reference '${name}'.\n> Compilation error. See log for more details\n`;
  const JAVAC_SYMBOL = (name: string) => `/w/src/test/java/StringsTest.java:11: error: cannot find symbol\n  symbol:   method ${name}(String)\n  location: class Strings\n`;

  async function narrowed(base: Record<string, string>, candidate: Record<string, string>, output: string) {
    const made = await repositoryWithCandidate(base, candidate);
    cleanup.push(made.directory);
    const repository = { directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha };
    const added = addedCodeOf(git(made.directory, "diff-tree", "-r", "-p", "-U0", "--no-renames", `${made.startCommit}^{tree}`, made.candidateTreeSha));
    return absentOnBase(added, [output], [repository]);
  }

  it("Kotlin: a function the change adds is missing new code, so the failure proves the change", async () => {
    const output = KOTLIN_UNRESOLVED("isAnagram");
    const added = await narrowed({ "src/main/kotlin/Words.kt": "fun upper(s: String) = s.uppercase()\n" }, { "src/main/kotlin/Words.kt": "fun upper(s: String) = s.uppercase()\nfun isAnagram(a: String, b: String) = a.toList().sorted() == b.toList().sorted()\n", "src/test/kotlin/AnagramTest.kt": "class AnagramTest { fun t() = isAnagram(\"a\", \"a\") }\n" }, output);
    expect(failureVerdict(output, added)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("Kotlin: a name the original code already had (and the change only mentions) is missing for another reason", async () => {
    const output = KOTLIN_UNRESOLVED("upper");
    const added = await narrowed({ "src/main/kotlin/Words.kt": "fun upper(s: String) = s.uppercase()\n" }, { "src/main/kotlin/Words.kt": "fun upper(s: String) = s.uppercase()\nfun loud(s: String) = upper(s) + \"!\"\n", "src/test/kotlin/WordsTest.kt": "class WordsTest { fun t() = upper(\"a\") }\n" }, output);
    expect(failureVerdict(output, added)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });

  it("Java: a method the change adds proves the change; one the original code already had does not", async () => {
    const base = { "src/main/java/Strings.java": "class Strings { static String trim(String s) { return s.strip(); } }\n" };
    const candidate = { "src/main/java/Strings.java": "class Strings { static String trim(String s) { return s.strip(); }\n static boolean isPalindrome(String s) { return trim(s).equals(trim(s)); } }\n", "src/test/java/StringsTest.java": "class StringsTest { void t() { Strings.isPalindrome(\"a\"); Strings.trim(\"a\"); } }\n" };
    const fresh = JAVAC_SYMBOL("isPalindrome");
    expect(failureVerdict(fresh, await narrowed(base, candidate, fresh))).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    const old = JAVAC_SYMBOL("trim");
    expect(failureVerdict(old, await narrowed(base, candidate, old))).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });
});
