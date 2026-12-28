// Live task W5 (2026-12-27): which of the change's test files ONE check ran (`check-test-files.ts`). A check's review is shown those, and its rules read them; a check this code cannot place is credited with none (fails closed).
import { describe, expect, it } from "vitest";
import type { PlanDocument } from "@agentx/contracts";
import { answersThatCount, checkScopeOf, testFilesOfCheck, type ChangedTest, type CheckScope } from "../../../packages/broker/src/core/proof/check-test-files.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";

const DIGEST = "a".repeat(64);
interface Check { run: string; cwd?: string; tests?: readonly string[]; whole?: "proves_change" | "does_not_prove" | "not_applicable"; doubted?: boolean; kind?: "test" }
/** The scope of a plan whose checks are these, named c0, c1, ... */
function scopeOf(checks: readonly Check[]): CheckScope {
  const ids = checks.map((_, index) => `c${String(index)}`);
  const reasonOf = { proves_change: "failed_on_old", does_not_prove: "passed_on_old", not_applicable: "not_a_test_check" } as const;
  return checkScopeOf({
    plan: { claims: [], checks: { proposed: checks.map((check, index) => ({ id: ids[index], label: check.run, ...(check.kind === undefined ? {} : { kind: check.kind }), command: { cwd: check.cwd ?? "repo/app", executable: check.run.split(" ")[0], args: check.run.split(" ").slice(1), timeoutSeconds: 60 } })), proves: {} } } as unknown as PlanDocument,
    candidateDigest: DIGEST, recordedCheckIds: ids, doubtedCheckIds: ids.filter((_, index) => checks[index]!.doubted === true),
    testProof: {
      schemaVersion: 1, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1,
      items: checks.flatMap((check, index) => [
        ...(check.tests ?? []).map((test) => ({ checkId: `readiness:${String(index)}`, label: "t", granularity: "test", test, verdict: "proves_change", reason: "assertion_failed_on_old" })),
        ...(check.whole === undefined ? [] : [{ checkId: `readiness:${String(index)}`, label: "t", granularity: "check", verdict: check.whole, reason: reasonOf[check.whole] }]),
      ]),
    },
  });
}
const at = (...paths: string[]): ChangedTest[] => paths.map((path) => ({ repository: "app", path }));
const ran = (checks: readonly Check[], files: readonly ChangedTest[], id = "c0") => testFilesOfCheck(scopeOf(checks), id, files)?.map((file) => file.path);

describe("its own test ids first", () => {
  it.each([
    ["node or vitest, from the check's folder", { run: "npx vitest run", cwd: "repo/app/web", tests: ["test/a.test.ts::adds"] }, ["web/test/a.test.ts", "api/test/a.test.ts"], ["web/test/a.test.ts"]],
    ["pytest", { run: "pytest", tests: ["tests/test_a.py::test_adds"] }, ["tests/test_a.py", "tests/test_b.py"], ["tests/test_a.py"]],
    ["a Java class path", { run: "./gradlew test", tests: ["demo/CalcTest::adds"] }, ["src/test/java/demo/CalcTest.java", "src/test/java/demo/TaxTest.java"], ["src/test/java/demo/CalcTest.java"]],
    ["a Kotlin class path", { run: "./gradlew test", tests: ["demo/CalcTest::adds"] }, ["src/test/kotlin/demo/CalcTest.kt", "src/test/kotlin/demo/TaxTest.kt"], ["src/test/kotlin/demo/CalcTest.kt"]],
    ["a file two checks share", { run: "npm test", tests: ["test/a.test.ts::one", "test/a.test.ts::two"] }, ["test/a.test.ts", "test/b.test.ts"], ["test/a.test.ts"]],
  ] as const)("%s", (_, check, files, own) => { expect(ran([check], at(...files))).toEqual(own); });
  it("ids that name no changed file (node's own report names none) leave it to the command", () => {
    expect(ran([{ run: "node --test test/a.test.js", tests: ["test::adds"] }], at("test/a.test.js", "test/b.test.js"))).toEqual(["test/a.test.js"]);
  });
  it("a check measured to run no test ran none, whatever its command", () => {
    expect(ran([{ run: "npm test", whole: "not_applicable" }], at("test/a.test.js"))).toEqual([]);
  });
});

describe("then its command", () => {
  const files = at("test/a.test.js", "test/unit/b.test.js", "src/c.test.js");
  it.each([
    ["node --test test/a.test.js", ["test/a.test.js"]],
    ["npm test -- ./test/a.test.js", ["test/a.test.js"]],
    ["pytest test/a.test.js::case", ["test/a.test.js"]],
    ["node --test test/unchanged.test.js", []],
    // Vitest and jest take a part of a path, so this names every file with it anywhere.
    ["npx vitest run test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npx mocha test", ["test/a.test.js", "test/unit/b.test.js"]],
    ["npx vitest run src/c", ["src/c.test.js"]],
    ["npx jest test/**/*.test.js", ["test/a.test.js", "test/unit/b.test.js"]],
    ["npm test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npm run test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npx vitest run --reporter=json --outputFile out.json", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
  ])("%s", (run, own) => { expect(ran([{ run, kind: "test" }], files)).toEqual(own); });
  // Fails closed: what it runs cannot be read, so no file is credited to it.
  it.each(["npx vitest run -t adds", "pytest -k adds", "npx vitest run nowhere", "npx jest --testNamePattern adds", "npm test -w web", "pnpm --filter web test", "node scripts/check.js", "npm run typecheck", "npx vitest run --project unit", "npm test -- --dir other", "TEST_ONLY=a npm test"])("%s: not known", (run) => {
    expect(ran([{ run, kind: "test", whole: "proves_change" }], files)).toBeUndefined();
  });
  it("a command that runs the program, not its tests: not known", () => {
    expect(ran([{ run: "go run .", whole: "proves_change" }], files)).toBeUndefined();
  });
  it("a selected Java class", () => {
    const java = at("src/test/java/demo/CalcTest.java", "src/test/java/demo/TaxTest.java");
    for (const run of ["./gradlew test --tests demo.CalcTest", "./gradlew test --tests=demo.CalcTest.adds", "mvn test -Dtest=demo.CalcTest#adds"]) expect(ran([{ run }], java), run).toEqual(["src/test/java/demo/CalcTest.java"]);
    expect(ran([{ run: "./gradlew test --tests demo.Other" }], java)).toBeUndefined();
  });
  it("a test script that does not say which: the change's one test file, and only where it did not pass on the old code with it", () => {
    const run = "npm run test:integration";
    expect(ran([{ run, whole: "proves_change" }], at("test/a.test.js"))).toEqual(["test/a.test.js"]);
    expect(ran([{ run, whole: "does_not_prove" }], at("test/a.test.js"))).toBeUndefined();
    expect(ran([{ run }], at("test/a.test.js"))).toBeUndefined();
    expect(ran([{ run, whole: "proves_change" }], files)).toBeUndefined();
  });
  it("a run of the whole suite keeps every file but those only a doubted check is known to run", () => {
    const suite: Check = { run: "npm test" };
    const two = at("test/a.test.js", "test/b.test.js");
    expect(ran([suite, { run: "node --test test/a.test.js", doubted: true }], two)).toEqual(["test/b.test.js"]);
    expect(ran([suite, { run: "node --test test/a.test.js" }], two)).toEqual(["test/a.test.js", "test/b.test.js"]);
    expect(ran([suite, { run: "node --test test/a.test.js", doubted: true }, { run: "vitest run test/a.test.js" }], two)).toEqual(["test/a.test.js", "test/b.test.js"]);
    // The doubted check's own reading, and a suite run in one folder.
    expect(ran([{ ...suite, doubted: true }], two)).toEqual(["test/a.test.js", "test/b.test.js"]);
    expect(ran([{ run: "npm test", cwd: "repo/app/web" }], at("web/a.test.js", "api/b.test.js"))).toEqual(["web/a.test.js"]);
  });
  it("in several repositories, the check's own", () => {
    const both: ChangedTest[] = [{ repository: "acme/web", path: "test/a.test.js" }, { repository: "acme/api", path: "test/a.test.js" }];
    expect(testFilesOfCheck(scopeOf([{ run: "npm test", cwd: "repo/api" }]), "c0", both)).toEqual([both[1]]);
    expect(testFilesOfCheck(scopeOf([{ run: "node --test test/a.test.js", cwd: "repo/api" }]), "c0", both)).toEqual([both[1]]);
  });
  it("a check the plan does not hold is not known", () => { expect(ran([], at("test/a.test.js"), "gone")).toBeUndefined(); });
});

it("a changed fixture its tests read goes with them", () => {
  const files: ChangedTest[] = [{ repository: "app", path: "test/a.test.js", text: 'import { rows } from "./fixtures/rows.js";' }, { repository: "app", path: "test/fixtures/rows.js", text: "export const rows = [];" }, { repository: "app", path: "test/b.test.js", text: "" }];
  expect(ran([{ run: "node --test test/a.test.js" }], files)).toEqual(["test/a.test.js", "test/fixtures/rows.js"]);
});

describe("the kept answers that count", () => {
  const yes = { pass: true, reason: "ok" };
  const passed: TestReviewOutcome = { ran: true, verdict: { checks: yes, failsForRightReason: yes, real: yes } };
  const files = at("test/a.test.js", "test/b.test.js");
  const scope = scopeOf([{ run: "npm test" }, { run: "node --test test/a.test.js" }]);
  it("an unmarked one only for a check that ran every file; a marked one, a review that did not run and a kind review always, all without the mark", () => {
    const reviews = { "check:c0#claim:1": passed, "check:c1#claim:1": passed, "check:c1#claim:2": { ...passed, scoped: true as const }, "check:c1#claim:3": { ran: false as const, failure: "outage" }, "check:#kind#claim:1": passed, "check:gone#claim:1": passed };
    expect(answersThatCount(reviews, scope, files)).toEqual({ "check:c0#claim:1": passed, "check:c1#claim:2": passed, "check:c1#claim:3": { ran: false, failure: "outage" }, "check:#kind#claim:1": passed });
  });
});
