// ONE PROOF PATH, step T1: golden tests for the stack table's test data (today table 6): the test-path lists, the runners' recognition and report flags, and the wording a check's output is read by.
// Each asserts the rows give the same answer as today's code, so the T2d switch-over is provably behaviour-preserving.
import { describe, expect, it } from "vitest";
import { isTestPath } from "../../packages/contracts/src/test-paths.js";
import { isTestRunnerCommand } from "../../packages/contracts/src/test-command.js";
import { showsTestsRan, testsRanCountOf } from "../../packages/contracts/src/tests-ran.js";
import { COMPILED_MISSING_NAME, COMPILED_TEST_PATH } from "../../packages/worker/src/verification/missing-compiled-names.js";
import { MISSING_MODULE, MISSING_NAME } from "../../packages/worker/src/verification/missing-new-code.js";
import { extraReportSourceOf } from "../../packages/worker/src/verification/test-proof-reports.js";
import { ASSERTION_FAILURE, LOAD_FAILURE, reportSpecOf } from "../../packages/worker/src/verification/test-proof.js";
import { proofEnvironment } from "../../packages/worker/src/proof-tools.js";
import {
  COMPILED_MISSING_NAME_PATTERNS, RUNNERS_WITHOUT_ROWS, STACK_ROWS, limitsOf, stackRowOf, type CommandLike, type RunnerId, type RunnerRow, type SideFiles, type StackId,
} from "../../packages/stacks/src/index.js";

const allRunners: RunnerRow[] = [...new Map(STACK_ROWS.flatMap((row) => row.tests.runners).map((runner) => [runner.id, runner])).values()];
const runnerOf = (id: RunnerId): RunnerRow => allRunners.find((runner) => runner.id === id)!;
const keyOf = (pattern: RegExp): string => `${pattern.source}/${pattern.flags}`;
const keys = (patterns: readonly RegExp[]): string[] => [...new Set(patterns.map(keyOf))].sort();
/** Today's readers take mutable argument lists. */
const mutable = (command: CommandLike): { executable: string; args: string[] } => ({ executable: command.executable, args: [...command.args] });
const noFiles: SideFiles = { read: () => Promise.resolve(undefined) };

describe("table 6: the test-path rules read back both of today's lists exactly", () => {
  const PATHS = [
    "tests/a.py", "test/a.py", "src/__tests__/a.ts", "spec/a.rb", "e2e/a.ts", "tests", "src/tests", "a/tests/b/c.txt", "mytests/a.ts", "src/test.ts", "src/a.test.ts", "src/a.spec.js", "src/a.test", "a.test.b/c",
    "pkg/a_test.go", "a_spec.rb", "a_test.py", "test_a.py", "pkg/test_a.py", "test_a.js", "a/test_.py", "x/mytest_a.py", "a_testing.go",
    "src/test/java/FooTest.java", "src/FooTest.java", "src/FooTests.cs", "src/FooSpec.scala", "src/FooIT.kt", "src/FooTests.swift", "src/FooTest.kts", "src/Foo.java", "app/androidTest/Foo.kt", "Tests/Foo.swift",
    "IntegrationTests/a.cs", "IntegrationTest/a.cs", "UnitTests/a.cs", "UnitTest/a.cs", "src/Tests", "README.md", "", "a/b/", "x.test.", "src/Foo.Test.cs", "a_spec", "src/e2e",
  ];
  const rules = STACK_ROWS.flatMap((row) => row.tests.paths);
  const listed = (list: "shared" | "compiled", path: string): boolean => rules.some((rule) => rule.lists.includes(list) && rule.pattern.test(path));
  it("the shared list is `isTestPath` and the compiled list is `COMPILED_TEST_PATH`, for every path of a layout corpus", () => {
    for (const path of PATHS) {
      expect(listed("shared", path), `isTestPath ${path}`).toBe(isTestPath(path));
      expect(listed("compiled", path), `COMPILED_TEST_PATH ${path}`).toBe(COMPILED_TEST_PATH.test(path));
    }
  });
  it("the compiled rules, joined, are the original's pattern and flags", () => {
    const compiled = [...new Set(rules.filter((rule) => rule.lists.includes("compiled")).map((rule) => rule.pattern))];
    expect(compiled.map((pattern) => pattern.source).join("|")).toBe(COMPILED_TEST_PATH.source);
    expect(compiled.every((pattern) => pattern.flags === COMPILED_TEST_PATH.flags)).toBe(true);
  });
  it("a path in the compiled list and not the shared one is a layout T2d's merge makes visible: C#, Swift, Scala, Java test classes", () => {
    for (const path of ["src/FooTests.cs", "src/FooSpec.scala", "src/FooTests.swift", "src/FooTest.java", "Tests/Foo.swift"]) {
      expect(isTestPath(path) === false && COMPILED_TEST_PATH.test(path), path).toBe(true);
    }
  });
});

describe("table 6: the wording a check's output is read by is today's lists, pattern for pattern", () => {
  const union = (pick: (runner: RunnerRow) => readonly RegExp[]): string[] => keys(allRunners.flatMap((runner) => [...pick(runner)]));
  it("load failures", () => { expect(union((runner) => runner.fallback.loadFailure)).toEqual(keys(LOAD_FAILURE)); });
  it("assertion failures", () => { expect(union((runner) => runner.fallback.assertion)).toEqual(keys(ASSERTION_FAILURE)); });
  it("missing names and modules", () => { expect(union((runner) => runner.fallback.missingName)).toEqual(keys([...MISSING_NAME, ...MISSING_MODULE])); });
  it("the compiled missing names are the original's, in its order", () => {
    expect(COMPILED_MISSING_NAME_PATTERNS.map(keyOf)).toEqual(COMPILED_MISSING_NAME.map(keyOf));
  });
});

describe("table 6: runner recognition", () => {
  const command = (line: string): CommandLike => { const [executable = "", ...args] = line.split(" "); return { executable, args }; };
  const CASES: ReadonlyArray<[string, RunnerId | undefined]> = [
    ["pytest -q", "pytest"], ["py.test", "pytest"], ["python -m pytest tests", "pytest"], ["python3.12 -m pytest", "pytest"], [".venv/bin/pytest -q", "pytest"],
    ["vitest run", "vitest"], ["jest --ci", "jest"], ["./node_modules/.bin/vitest", "vitest"],
    ["go test ./...", "go-test"], ["go -C sub test ./...", "go-test"], ["go build ./...", undefined], ["go vet ./...", undefined],
    ["./gradlew test", "gradle-test"], ["gradle --console=plain test", "gradle-test"], ["gradle9 :app:test", "gradle-test"], ["./gradlew build", undefined], ["./gradlew build -x test", undefined],
    ["mvn -B test", "maven-surefire"], ["./mvnw test", "maven-surefire"], ["mvn test -DskipTests", undefined], ["mvn package", undefined], ["mvn -B -q dependency:go-offline", undefined],
    ["cargo test", "cargo-test"], ["cargo +nightly test", "cargo-test"], ["cargo build", undefined], ["cargo nextest run", "nextest"],
    ["dotnet test", "dotnet-test"], ["dotnet build", undefined], ["phpunit", "phpunit"], ["php artisan test", "phpunit"], ["php index.php", undefined], ["rspec", "rspec"],
    // P4: Ruby and PHP, direct forms and through Bundler. `isTestRunnerCommand` says the same about every one of them.
    ["ruby -Ilib -Itest test/lru_cache_test.rb", "minitest"], ["ruby test/test_cache.rb", "minitest"], ["bundle exec ruby -Itest test/cart_test.rb", "minitest"], ["ruby script.rb", undefined], ["ruby -e puts", undefined],
    ["rake test", "minitest"], ["bundle exec rake test", "minitest"], ["rake test:units", "minitest"], ["rails test", "minitest"], ["bin/rails test test/models", "minitest"], ["rails server", undefined], ["rake build", undefined],
    ["bundle exec rspec", "rspec"], ["bundle exec rspec spec/models", "rspec"], ["rake spec", "rspec"], ["bundle exec rake spec:models", "rspec"], ["vendor/bin/phpunit", "phpunit"], ["php vendor/bin/phpunit --filter X", "phpunit"], ["pest", "phpunit"], ["composer install", undefined],
    ["uv run pytest -q", "pytest"], ["poetry run pytest -q tests/test_stats.py", "pytest"], ["uv run --with pytest-cov pytest", "pytest"], ["pipenv run python -m pytest", "pytest"], ["uv run python script.py", undefined], ["poetry install", undefined], ["uv sync", undefined],
    ["node --test", "node-test"], ["node --test test/index.test.js", "node-test"], ["node index.js", undefined],
  ];
  for (const [line, expected] of CASES) {
    it(`${line}`, async () => {
      const matching: RunnerId[] = [];
      for (const runner of allRunners) if (await runner.matches(command(line), noFiles)) matching.push(runner.id);
      expect(matching, line).toEqual(expected === undefined ? [] : [expected]);
      // Today's broad reading says the same about every direct command (a runner row exists exactly when it says yes).
      expect(isTestRunnerCommand(line.split(" ")), line).toBe(expected !== undefined);
    });
  }
  it("what today's reading knows and no row models is listed", () => {
    for (const line of ["mocha", "tox", "nox", "ctest", "python -m unittest", "node --test", "make test", "rake test", "rake spec", "npm test", "composer test"]) {
      expect(isTestRunnerCommand(line.split(" ")), line).toBe(true);
    }
    // `node --test` has a row now (NODE_TEST): the ten that remain are modelled by no row.
    expect(RUNNERS_WITHOUT_ROWS).toHaveLength(8);
    expect(RUNNERS_WITHOUT_ROWS).not.toContain("node --test");
  });
  it("a package-manager script that is exactly `vitest run` is the vitest runner, read from the side's own package.json", async () => {
    const side: SideFiles = { read: (path) => Promise.resolve(path === "package.json" ? JSON.stringify({ scripts: { test: "vitest run --coverage", unit: "jest --ci", lint: "eslint ." } }) : undefined) };
    expect(await runnerOf("vitest").matches(command("npm test"), side)).toBe(true);
    expect(await runnerOf("vitest").matches(command("pnpm run test"), side)).toBe(true);
    expect(await runnerOf("jest").matches(command("npm run unit"), side)).toBe(true);
    expect(await runnerOf("vitest").matches(command("npm run lint"), side)).toBe(false);
    expect(await runnerOf("vitest").matches(command("npm test"), noFiles)).toBe(false);
  });
});

describe("table 6: the report flags, and what today's readers make of them", () => {
  const nonce = ".rovara/nonce-1";
  const apply = (id: RunnerId, line: string): CommandLike => { const [executable = "", ...args] = line.split(" "); return runnerOf(id).report!.apply({ executable, args }, nonce); };
  it("vitest and jest: the flags are ones `reportSpecOf` already reads as a JSON report at the nonce folder", () => {
    expect(reportSpecOf({ cwd: ".", timeoutSeconds: 1, ...mutable(apply("vitest", "vitest run")) })).toEqual({ kind: "json", argument: `${nonce}/vitest.json` });
    expect(reportSpecOf({ cwd: ".", timeoutSeconds: 1, ...mutable(apply("jest", "jest --ci")) })).toEqual({ kind: "json", argument: `${nonce}/jest.json` });
    expect(apply("vitest", "npm test").args).toEqual(["test", "--", "--reporter=default", "--reporter=json", `--outputFile.json=${nonce}/vitest.json`]);
    expect(apply("vitest", "pnpm test").args).toEqual(["test", "--reporter=default", "--reporter=json", `--outputFile.json=${nonce}/vitest.json`]);
  });
  it("go test: `-json` is the output source `extraReportSourceOf` reads; a command that has it is unchanged", () => {
    const applied = apply("go-test", "go test ./...");
    expect(applied.args).toEqual(["test", "-json", "./..."]);
    expect(extraReportSourceOf(mutable(applied))).toEqual({ kind: "gotest", source: "output", argument: "" });
    expect(apply("go-test", "go test -json ./...")).toEqual({ executable: "go", args: ["test", "-json", "./..."] });
  });
  it("gradle and maven: the default folders `extraReportSourceOf` reads, with the command left as it is", () => {
    expect(apply("gradle-test", "./gradlew test")).toEqual({ executable: "./gradlew", args: ["test"] });
    expect(extraReportSourceOf(mutable(apply("gradle-test", "./gradlew test")))).toEqual({ kind: "records", source: "folder", argument: "build/test-results/test" });
    expect(extraReportSourceOf(mutable(apply("maven-surefire", "mvn -B test")))).toEqual({ kind: "records", source: "folder", argument: "target/surefire-reports" });
    expect(runnerOf("gradle-test").report?.how).toBe("default_folder");
    expect(runnerOf("maven-surefire").report?.how).toBe("default_folder");
  });
  it("pytest: the environment variable carries the image's own `-p no:cacheprovider` (proof-tools.ts) and a JUnit file at the nonce folder", () => {
    const applied = apply("pytest", "pytest -q");
    expect(applied.env?.["PYTEST_ADDOPTS"]).toBe(`--junitxml=${nonce}/report.xml -p no:cacheprovider`);
    expect(applied.env?.["PYTEST_ADDOPTS"]).toContain(proofEnvironment("/work", undefined, () => false)["PYTEST_ADDOPTS"]!);
    expect(applied.args).toEqual(["-q"]);
  });
  it("the other runners' flags (P2): dotnet gets one trx per project in a folder of Rovara's, PHPUnit a JUnit log, RSpec a JSON file beside a console formatter; nextest's waits for T5", () => {
    expect(apply("dotnet-test", "dotnet test").args).toEqual(["test", "--logger", "trx", "--results-directory", nonce]);
    expect(apply("dotnet-test", "dotnet test -- RunConfiguration.X=1").args).toEqual(["test", "--logger", "trx", "--results-directory", nonce, "--", "RunConfiguration.X=1"]);
    expect(apply("phpunit", "phpunit").args).toEqual(["--log-junit", `${nonce}/r.xml`]);
    expect(apply("rspec", "rspec").args).toEqual(["--format", "progress", "--format", "json", "--out", `${nonce}/r.json`]);
    expect(apply("rspec", "rspec --format documentation").args).toEqual(["--format", "documentation", "--format", "json", "--out", `${nonce}/r.json`]);
    expect(apply("nextest", "cargo nextest run").args).toEqual(["nextest", "run", "--profile", "rovara"]);
    expect(runnerOf("cargo-test").report).toBeUndefined();
  });
  it("go test: `-json` goes right after `test` (not at args[0], not after -args)", () => {
    expect(apply("go-test", "go -C svc test ./...").args).toEqual(["-C", "svc", "test", "-json", "./..."]);
    expect(apply("go-test", "go test ./... -args -v").args).toEqual(["test", "-json", "./...", "-args", "-v"]);
  });
  it("pytest keeps a PYTEST_ADDOPTS the command sets itself, and adds only the report to it", () => {
    const own = runnerOf("pytest").report!.apply({ executable: "pytest", args: [], env: { PYTEST_ADDOPTS: "-x" } }, nonce);
    expect(own.env?.["PYTEST_ADDOPTS"]).toBe(`-x --junitxml=${nonce}/report.xml`);
  });
  it("every row has a runner with a structured report (cargo's is nextest, which waits for T5)", () => {
    const limited = STACK_ROWS.filter((row) => limitsOf(row).includes("no per-test report: proof per check")).map((row) => row.id);
    expect(limited).toEqual([]);
  });
});

describe("table 6: each runner's summary wording is what `showsTestsRan` reads, and the counter reads the same shapes", () => {
  const PASSING: ReadonlyArray<[RunnerId, string, number | undefined]> = [
    ["pytest", "collected 3 items\n\n===== 3 passed in 0.42s =====", 3],
    ["vitest", " Test Files  1 passed (1)\n      Tests  5 passed (5)\n   Duration  1.2s", 5],
    ["jest", "Tests:       6 passed, 10 total\nTime: 1.2 s", 6],
    ["go-test", "ok  \texample.com/pkg\t0.012s", 1],
    ["cargo-test", "running 5 tests\ntest result: ok. 5 passed; 0 failed; 0 ignored", 5],
    ["maven-surefire", "[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS", 12],
    ["dotnet-test", "Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 1 s", 5],
    ["phpunit", "OK (5 tests, 9 assertions)", 5],
    ["rspec", "Finished in 0.1 seconds\n5 examples, 0 failures", 5],
    ["gradle-test", "BUILD SUCCESSFUL in 3s\n4 actionable tasks: 4 executed", undefined],
    ["nextest", "     Summary [   0.123s] 5 tests run: 5 passed, 0 skipped", undefined],
  ];
  const NOT_RAN: ReadonlyArray<[RunnerId, string]> = [
    ["pytest", "no tests ran in 0.01s"], ["go-test", "?   \texample.com/pkg\t[no test files]"], ["rspec", "0 examples, 0 failures"], ["phpunit", "No tests executed!"], ["jest", "Tests:       0 total"],
    ["maven-surefire", "[INFO] No tests to run."], ["cargo-test", "running 0 tests"],
  ];
  const matchesSummary = (runner: RunnerRow, output: string): boolean => output.split(/\r?\n/u).map((line) => line.trim()).some((line) => runner.fallback.summary.some((pattern) => pattern.test(line)));
  for (const [id, output, count] of PASSING) {
    it(`${id}: passing output`, () => {
      expect(matchesSummary(runnerOf(id), output), `${id} summary`).toBe(showsTestsRan(output));
      expect(testsRanCountOf(output)).toBe(count);
    });
  }
  for (const [id, output] of NOT_RAN) {
    it(`${id}: an output that shows no test ran`, () => {
      expect(showsTestsRan(output)).toBe(false);
      expect(matchesSummary(runnerOf(id), output), id).toBe(false);
    });
  }
  it("the readers disagree: bun's `5 pass` shows tests ran but is not counted; a clean Gradle run and nextest's summary are read by neither", () => {
    expect(showsTestsRan("5 pass\n0 fail")).toBe(true);
    expect(testsRanCountOf("5 pass\n0 fail")).toBeUndefined();
    for (const [id, output] of PASSING.filter(([runner]) => runner === "gradle-test" || runner === "nextest")) {
      expect(showsTestsRan(output), id).toBe(false);
      expect(matchesSummary(runnerOf(id), output), id).toBe(false);
    }
  });
  it("every stack row names the runners its row type owns", () => {
    const ids = (stack: StackId): string[] => stackRowOf(stack).tests.runners.map((runner) => runner.id);
    expect(ids("npm")).toEqual(["vitest", "jest", "node-test"]);
    expect(ids("pip")).toEqual(["pytest"]);
    expect(ids("cargo")).toEqual(["cargo-test", "nextest"]);
    expect(allRunners.map((runner) => runner.id).sort()).toEqual(["cargo-test", "dotnet-test", "go-test", "gradle-test", "jest", "maven-surefire", "minitest", "nextest", "node-test", "phpunit", "pytest", "rspec", "vitest"]);
  });
});
