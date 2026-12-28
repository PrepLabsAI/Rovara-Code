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
  it("ids that name files, none of them a changed one: it ran none of the changed ones, whatever its command", () => {
    expect(ran([{ run: "npm test", tests: ["test/old.test.js::adds"] }], at("test/a.test.js"))).toEqual([]);
    expect(ran([{ run: "go test ./...", tests: ["calc/calc_test.go::TestAdds"] }], at("calc/a_test.go"))).toEqual([]);
    // A module or a package is no file, also one whose name ends as a file does.
    for (const test of ["tests::adds", "example.com/calc.go::TestAdds", "example.com/calc::TestAdds"]) expect(ran([{ run: "go test ./...", tests: [test] }], at("calc/a_test.go")), test).toEqual(["calc/a_test.go"]);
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
    // Vitest and jest take a part of a path, so this names every file with it anywhere.
    ["npx vitest run test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npx mocha test", ["test/a.test.js", "test/unit/b.test.js"]],
    ["npx vitest run src/c", ["src/c.test.js"]],
    ["npx jest test/**/*.test.js", ["test/a.test.js", "test/unit/b.test.js"]],
    ["npm test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npm run test", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
    ["npx vitest run --reporter=json --outputFile out.json", ["test/a.test.js", "test/unit/b.test.js", "src/c.test.js"]],
  ])("%s", (run, own) => { expect(ran([{ run, kind: "test" }], files)).toEqual(own); });
  // A filter, a script, another project's tests, a program: its words do not say which files, so it is read as a whole suite is, less every file a doubted check runs; with a doubted check that is not known either, it is not known.
  it.each(["npx vitest run -t adds", "pytest -k adds", "npx vitest run nowhere", "npx jest --testNamePattern adds", "npm test -w web", "pnpm --filter web test", "node scripts/check.js", "npm run typecheck", "npm run test:integration", "npx vitest run --project unit", "npm test -- --dir other", "TEST_ONLY=a npm test", "node --test test/unchanged.test.js"])("%s: every file but a doubted check's", (run) => {
    const check: Check = { run, kind: "test" };
    const paths = files.map((file) => file.path);
    expect(ran([check], files)).toEqual(paths);
    const named: Check = { run: "node --test test/a.test.js", doubted: true };
    expect(ran([check, named], files)).toEqual(paths.slice(1));
    // Whoever else runs it: the project's own suite runs every file.
    expect(ran([check, named, { run: "npm test" }], files)).toEqual(paths.slice(1));
    expect(ran([check, { run: "npm test", doubted: true }], files)).toEqual([]);
    for (const unread of ["npm run test:unit", "npx vitest run -t adds"]) expect(ran([check, { run: unread, doubted: true }], files), unread).toBeUndefined();
  });
  it("a check that names only files the change did not touch, and did not pass on the old code: none of the change's files stands in for them", () => {
    for (const whole of ["proves_change", "does_not_prove"] as const) expect(ran([{ run: "node --test test/unchanged.test.js", whole }], files), whole).toHaveLength(whole === "proves_change" ? 0 : 3);
  });
  it("a command that runs the program, not its tests, is not read as a whole suite", () => {
    expect(ran([{ run: "go run .", whole: "proves_change" }, { run: "npm test", doubted: true }], files)).toEqual([]);
  });
  it("a file a doubted check names is left out for a check that is not known, also where that doubted check was measured to run no test", () => {
    const named: Check = { run: "node --test test/a.test.js", doubted: true, whole: "not_applicable" };
    expect(ran([{ run: "npm run test:unit" }, named], files)).toEqual(["test/unit/b.test.js", "src/c.test.js"]);
    // The whole suite ran it itself.
    expect(ran([{ run: "npm test" }, named], files)).toHaveLength(3);
  });
  it("a doubted check that names only other files leaves nothing out", () => {
    expect(ran([{ run: "npm test" }, { run: "node --test test/unchanged.test.js", doubted: true }], files)).toHaveLength(3);
  });
  it("a selected Java class", () => {
    const java = at("src/test/java/demo/CalcTest.java", "src/test/java/demo/TaxTest.java");
    for (const run of ["./gradlew test --tests demo.CalcTest", "./gradlew test --tests=demo.CalcTest.adds", "mvn test -Dtest=demo.CalcTest#adds"]) expect(ran([{ run }], java), run).toEqual(["src/test/java/demo/CalcTest.java"]);
    expect(ran([{ run: "./gradlew --console=plain test --tests demo.CalcTest.adds*" }], java)).toEqual(["src/test/java/demo/CalcTest.java"]);
    expect(ran([{ run: "./gradlew test --tests demo.Other" }], java)).toHaveLength(2);
  });
  // The commands of each language's runner that name files by module, by pattern or by function.
  const PY = ["app/test_a.py", "app/test_b.py", "other/test_c.py"];
  const GO = ["calc/add_test.go", "calc/sub_test.go", "text/join_test.go"];
  const RS = ["tests/add.rs", "tests/sub/main.rs"];
  it.each([
    ["python3 -m unittest app.test_a.AddTest.test_adds", PY, [PY[0]]],
    ["python3 -m unittest app.test_a app.test_b", PY, [PY[0], PY[1]]],
    ["python3 -m unittest app/test_a.py", PY, [PY[0]]],
    ["python3 -m unittest discover -s app", PY, [PY[0], PY[1]]],
    ["python3 -m unittest discover -s app -p test_a*.py", PY, [PY[0]]],
    ["python3 -m unittest discover --start-directory=app --pattern=*_b.py", PY, [PY[1]]],
    ["python3 -m unittest discover other", PY, [PY[2]]],
    ["python3 -m pytest -q --ignore=app/test_a.py", PY, [PY[1], PY[2]]],
    ["python3 -m pytest -q --ignore app/test_a.py", PY, [PY[1], PY[2]]],
    ["cargo test --test add", RS, [RS[0]]],
    ["cargo test --test=sub", RS, [RS[1]]],
    ["go test ./...", GO, GO],
    ["go test ./calc/", GO, [GO[0], GO[1]]],
    ["go test ./calc/...", GO, [GO[0], GO[1]]],
    ["go test -run ^(TestAdd|TestJoin)$ ./...", GO, [GO[0], GO[2]]],
    ["go test ./calc/ -run TestAdd|TestJoin", GO, [GO[0]]],
    ["go test ./... -run=TestSu", GO, [GO[1]]],
  ] as const)("%s", (run, paths, own) => {
    const text = (path: string): string => { const name = /(\w)(\w+)_test\.go$/u.exec(path); return name === null ? "" : `func Test${name[1]!.toUpperCase()}${name[2]!}(t *testing.T) {`; };
    const changed = paths.map((path) => ({ repository: "app", path, text: text(path) }));
    const other = { run: "node --test x.test.js", doubted: false };
    expect(ran([{ run, kind: "test" }, other], changed)).toEqual(own);
    // Read as known, not as everything: a doubted check's files are not taken from it.
    if (own.length < paths.length) expect(ran([{ run, kind: "test" }, { run: "npm test", doubted: true }], changed)).toEqual(own);
  });
  it.each([
    ["python3 -m unittest app.test_gone", PY], ["python3 -m unittest discover -s app -p gone*.py", PY], ["python3 -m unittest discover -s gone", PY], ["python3 -m unittest discover -s app -k adds", PY], ["cargo test --test gone", RS], ["cargo test --lib adds", RS],
    ["go test ./... -run TestGone", GO], ["go test ./gone/", GO], ["go test ./... -run ^Test.*Add$", GO], ["go test ./... -skip TestAdd", GO], ["go test ./... -run ^TestAdd|TestJoin$", GO], ["go test example.com/calc", GO], ["npm test -- test/gone.test.js", PY],
  ] as const)("%s: a name in no changed file is not known, never none", (run, paths) => {
    expect(ran([{ run, kind: "test" }], at(...paths))).toEqual([...paths]);
    expect(ran([{ run, kind: "test" }, { run: "node scripts/x.js", doubted: true }], at(...paths))).toBeUndefined();
  });
  it("a go run this code cannot read is not known, never a part of it", () => {
    const changed = [["add_test.go", "TestAdd"], ["calc/sub_test.go", "TestSub"], ["calc/add_test.go", "TestAddMore"]].map(([path, name]) => ({ repository: "app", path: path!, text: `func ${name!}(t *testing.T) {` }));
    const all = changed.map((file) => file.path);
    for (const run of ["go test ./... -run ^TestAdd|TestSub$", "go test ./... -run ^Add$", "go test example.com/calc", "go test ./calc/ -skip=TestSub"]) expect(ran([{ run, kind: "test" }], changed), run).toEqual(all);
    expect(ran([{ run: "go test ./... -run Add" }], changed)).toEqual([all[0], all[2]]);
    expect(ran([{ run: "go test ./... -run ^TestAdd$" }], changed)).toEqual([all[0]]);
  });
  it("a shell line is read as the command it runs, from the folder it moves to", () => {
    const shell = (line: string): PlanDocument => ({ claims: [], checks: { proposed: [{ id: "c0", label: "t", command: { cwd: "repo/app", executable: "sh", args: ["-c", line], timeoutSeconds: 60 } }], proves: {} } }) as unknown as PlanDocument;
    const shown = (line: string, paths: readonly string[]) => testFilesOfCheck(checkScopeOf({ plan: shell(line), candidateDigest: DIGEST, doubtedCheckIds: [] }), "c0", at(...paths))?.map((file) => file.path);
    const both = ["web/test/a.test.js", "test/a.test.js"];
    expect(shown("cd web && node --test test/a.test.js", both)).toEqual([both[0]]);
    expect(shown('cd "web/src" && node --test ../test/a.test.js', both)).toEqual([both[0]]);
    expect(shown("node --test test/a.test.js", both)).toEqual([both[1]]);
    expect(shown("cd services && python3 -m unittest app.test_a", ["services/app/test_a.py", "app/test_a.py"])).toEqual(["services/app/test_a.py"]);
    // More than one command: which files the rest runs is not said.
    expect(shown("node --test test/gone.test.js; npm test", both)).toEqual(both);
    // So a doubted one that names a file and runs more leaves nothing certain for a check that is not known itself.
    const doubted = (line: string) => checkScopeOf({ plan: { claims: [], checks: { proposed: [{ id: "c1", label: "u", command: { cwd: "repo/app", executable: "npm", args: ["run", "test:unit"], timeoutSeconds: 60 } }, ...shell(line).checks!.proposed], proves: {} } } as unknown as PlanDocument, candidateDigest: DIGEST, doubtedCheckIds: ["c0"] });
    expect(testFilesOfCheck(doubted("node --test test/a.test.js"), "c1", at(...both))?.map((file) => file.path)).toEqual([both[0]]);
    for (const line of ["node --test test/a.test.js; npm test", "node --test test/gone.test.js; npm test", "npm test -- test/gone.test.js"]) expect(testFilesOfCheck(doubted(line), "c1", at(...both)), line).toBeUndefined();
    // Two suites in one line are not one whole suite: a file a doubted check names is left out, whoever else names it.
    const suites = checkScopeOf({ plan: { claims: [], checks: { proposed: [{ ...shell("npm test; npm test").checks!.proposed[0], kind: "test" }, ...["c1", "c2"].map((id) => ({ id, label: id, command: { cwd: "repo/app", executable: "node", args: ["--test", "test/a.test.js"], timeoutSeconds: 60 } }))], proves: {} } } as unknown as PlanDocument, candidateDigest: DIGEST, doubtedCheckIds: ["c1"] });
    expect(testFilesOfCheck(suites, "c0", at(...both))?.map((file) => file.path)).toEqual([both[0]]);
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
  it("an unmarked one where no file it may rest on is a doubted check's; a marked one, a review that did not run and a kind review always, all without the mark", () => {
    const reviews = { "check:c0#claim:1": passed, "check:c1#claim:1": passed, "check:c1#claim:2": { ...passed, scoped: true as const }, "check:c1#claim:3": { ran: false as const, failure: "outage" }, "check:#kind#claim:1": passed, "check:gone#claim:1": passed };
    const others = { "check:c1#claim:2": passed, "check:c1#claim:3": { ran: false, failure: "outage" }, "check:#kind#claim:1": passed };
    // Nothing doubted: it was shown nothing the rule holds against it. Only a check the plan does not hold is left out.
    expect(answersThatCount(reviews, scope, files)).toEqual({ "check:c0#claim:1": passed, "check:c1#claim:1": passed, ...others });
    // `b` is run by a doubted check and not by c1, which was shown it; the whole suite ran it too, but an undoubted check does not name it.
    const doubted: Check = { run: "node --test test/b.test.js", doubted: true };
    expect(answersThatCount(reviews, scopeOf([{ run: "npm test" }, { run: "node --test test/a.test.js" }, doubted]), files)).toEqual(others);
    expect(answersThatCount(reviews, scopeOf([{ run: "npm test" }, { run: "node --test test/a.test.js" }, { ...doubted, run: "node --test test/a.test.js" }]), files)).toEqual({ "check:c0#claim:1": passed, "check:c1#claim:1": passed, ...others });
    // A doubted check whose files are not known may run any of them.
    expect(answersThatCount(reviews, scopeOf([{ run: "npm test" }, { run: "node --test test/a.test.js" }, { ...doubted, run: "npm run test:unit" }]), files)).toEqual(others);
    expect(answersThatCount(reviews, scopeOf([{ run: "npm test" }, { run: "node --test test/a.test.js" }, { ...doubted, run: "npm run test:unit" }]), files.slice(0, 1))).toEqual({ "check:c1#claim:1": passed, ...others });
  });
  it("one that had nothing to read is no answer once the check has a test to be read", () => {
    const empty: TestReviewOutcome = { ran: false, failure: "empty" };
    const withText = files.map((file) => ({ ...file, text: "test('a')" }));
    expect(answersThatCount({ "check:c1#claim:1": empty }, scope, withText)).toEqual({});
    expect(answersThatCount({ "check:c1#claim:1": empty }, scope, files)).toEqual({ "check:c1#claim:1": empty });
    expect(answersThatCount({ "check:c1#claim:1": empty }, scopeOf([{ run: "npm test" }, { run: "npm test", tests: ["test/old.test.js::adds"] }]), withText)).toEqual({ "check:c1#claim:1": empty });
  });
});
