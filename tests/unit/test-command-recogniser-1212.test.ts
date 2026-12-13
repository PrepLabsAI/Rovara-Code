// One shared test-command recogniser (toolchain audit 12-12): Rovara's own proposed commands read as tests, builds and deploys never do,
// and the narrow replay/mutation reading is unchanged. Also the new failure patterns of couldnt-run.ts, each with real output and a negative.
import { describe, expect, it } from "vitest";
import { isTestCommandHead, isTestRunnerCommand, matchTestCommand, textRunsTests } from "../../packages/contracts/src/index.js";
import { isTestSuiteRun } from "../../packages/broker/src/core/build-step/check-results.js";
import { missingProgramIn, runnerBrokenReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";

const words = (line: string): string[] => line.split(" ");

const TESTS = [
  "gradle --console=plain test", "./gradlew --console=plain test", "gradle clean test --tests Foo", "./gradlew :app:test", "gradlew.bat test", "mvn -B test", "./mvnw test", "mvn -pl app -B clean test",
  "uv run pytest", "uv run --python 3.12 pytest -q", "uv run python -m pytest", "poetry run pytest", "pipenv run pytest", "cargo nextest run", "cargo test", "cargo +nightly test --locked",
  "dotnet test", "dotnet test --no-build", "bun test", "bun run test", "pnpm run test", "pnpm test", "pnpm -r test", "pnpm --filter app test", "pnpm exec vitest run", "npx -y vitest run", "bunx jest", "npx jest --ci",
  "npm test", "npm run test", "npm --prefix web test", "yarn test", "yarn workspace app test", "yarn jest", "pytest", ".venv/bin/pytest -q", "python3 -m pytest", "/usr/bin/python3.11 -m unittest discover",
  "go test ./...", "node --test", "make test", "make -C app check", "bundle exec rspec", "bundle exec rake test", "composer test", "./vendor/bin/phpunit", "php vendor/bin/phpunit", "tox", "nox -s tests", "ctest",
  "gradle9 --console=plain test", "gradle9 test", "corepack pnpm test", "corepack yarn test", "corepack pnpm run test", ".venv/bin/pytest",
  "env X=1 pytest", "FOO=1 BAR=2 npm test", "timeout 60 pytest", "timeout -s KILL 60 ./gradlew test", "env X=1 timeout 5 uv run pytest", "/usr/bin/env CI=1 npx vitest",
];
const NOT_TESTS = [
  "env X=1 ./scripts/deploy", "timeout 5 python3 server.py", "gradle build", "./gradlew build -x test", "gradle -x test assemble", "mvn package", "mvn -DskipTests test", "mvn install", "cargo build", "cargo nextest list", "npm run build",
  "npm install", "npm ci", "pnpm install", "pnpm run build", "yarn build", "bun install", "dotnet build", "go build ./...", "go vet ./...", "make build", "uv run python server.py", "uv sync", "poetry install", "uv run ruff check",
  "gradle9 build", "gradle9 build -x test", "corepack pnpm install", "corepack enable", "corepack yarn build", "python3 tools/gen.py", "python3 -m pip install pytest", "echo done", "my-pytest-wrapper -q", "npm run test:unit", "npx prettier --write .", "bundle install", "composer install", "env", "timeout", "",
];

describe("the shared test-command recogniser", () => {
  it.each(TESTS)("%s is a test command", (line) => {
    expect(isTestRunnerCommand(words(line))).toBe(true);
    expect(textRunsTests(line)).toBe(true);
  });

  it.each(NOT_TESTS)("%s is not a test command", (line) => {
    expect(isTestRunnerCommand(words(line))).toBe(false);
    // A script text names runners anywhere (as before), so `pip install pytest` reads as one there: only the words reading is exact for it.
    if (!line.endsWith("install pytest")) expect(textRunsTests(line)).toBe(false);
  });

  it("reads every head the narrow validator knows (it is a superset)", () => {
    const heads = ["node --test", "npm test", "npm run test", "pnpm test", "yarn test", "pytest -q", "python -m pytest", "go test ./...", "cargo test", "make test", "mvn test", "gradle test", "./gradlew test", "bundle exec rspec", "phpunit", "tox",
      "python3 -m pytest", "jest", "npx jest", "yarn jest", "pnpm jest", "vitest run", "npx vitest", "yarn vitest", "pnpm vitest", "mocha", "npx mocha", "yarn mocha", "pnpm mocha"];
    for (const head of heads) {
      expect(isTestCommandHead(words(head)), head).toBe(true);
      expect(isTestRunnerCommand(words(head)), head).toBe(true);
    }
  });

  it("keeps the narrow reading for replay and mutation: a flag before the subcommand or a wrapper is never replayed", () => {
    for (const line of ["gradle9 test", "corepack pnpm test", "gradle --console=plain test", "mvn -B test", "uv run pytest", "poetry run pytest", "cargo nextest run", "dotnet test", "bun test", "pnpm run test"]) {
      expect(isTestCommandHead(words(line)), line).toBe(false);
      expect(matchTestCommand(line), line).toBeUndefined();
    }
    expect(matchTestCommand("npm test")).toBe("npm test");
  });

  it("reads a script text: a CI run line, a shell wrapper, a chain", () => {
    for (const text of ["      run: npm test", "- run: ./gradlew --console=plain test", `sh -c "uv run pytest -q"`, "cd app && mvn -B test | tail -20", "bash -lc 'cargo nextest run'"]) expect(textRunsTests(text), text).toBe(true);
    for (const text of ["      run: npm run build", "- run: ./scripts/deploy --prod", "echo hello && gradle build", "uses: actions/checkout@v4", "cargo build --tests"]) expect(textRunsTests(text), text).toBe(false);
  });

  it("a package manager's test:* script counts only when asked (a plan's own proof check is not the project's suite)", () => {
    expect(isTestRunnerCommand(words("npm run test:badge"))).toBe(false);
    expect(isTestRunnerCommand(words("npm run test:badge"), { testScripts: true })).toBe(true);
    expect(textRunsTests("pnpm test:e2e", { testScripts: true })).toBe(true);
    expect(isTestRunnerCommand(words("npm run build:test"), { testScripts: true })).toBe(false);
  });

  it("the CI guard still sees a removed test step named test-unit, test.ci, TEST or check-all, as its old reading did", () => {
    for (const line of ["- run: make test-integration", "run: npm run test-unit", "run: pnpm run test.ci", "run: npm run TEST", "run: yarn test-e2e", "run: make check-all"]) {
      expect(textRunsTests(line, { testScripts: true }), line).toBe(true);
      expect(textRunsTests(line), line).toBe(false);
    }
    for (const line of ["run: make tests-report", "run: npm run test_data", "run: make build"]) expect(textRunsTests(line, { testScripts: true }), line).toBe(false);
  });

  it("check-results reads Rovara's own proposed commands as a test-suite run, and a proof check for new behaviour as not", () => {
    const check = (executable: string, args: string[]) => ({ command: { executable, args } });
    expect(isTestSuiteRun(check("gradle", ["--console=plain", "test"]))).toBe(true);
    expect(isTestSuiteRun(check("sh", ["-c", "uv run pytest"]))).toBe(true);
    expect(isTestSuiteRun({ kind: "test", ...check("./run-it", []) })).toBe(true);
    expect(isTestSuiteRun(check("npm", ["run", "test:badge"]))).toBe(false);
    expect(isTestSuiteRun(check("gradle", ["build"]))).toBe(false);
  });
});

const GRADLE_JAVA = "FAILURE: Build failed with an exception.\n\n* What went wrong:\nCould not determine java version from '25.0.1'.\n\n* Try:\n> Run with --stacktrace option to get the stack trace.\n\nBUILD FAILED in 1s\n";
const GRADLE_CLASSFILE = "FAILURE: Build failed with an exception.\n\n* What went wrong:\nExecution failed for task ':compileJava'.\n> java.lang.IllegalArgumentException: Unsupported class file major version 69\n\nBUILD FAILED in 3s\n";
const MAVEN_RELEASE = "[ERROR] Failed to execute goal org.apache.maven.plugins:maven-compiler-plugin:3.11.0:compile (default-compile) on project demo: Fatal error compiling: error: release version 21 not supported -> [Help 1]\n[ERROR]\n[ERROR] BUILD FAILURE\n";
const GRADLE_PLUGIN = "FAILURE: Build failed with an exception.\n\n* What went wrong:\nPlugin [id: 'org.springframework.boot', version: '3.2.0'] was not found in any of the following sources:\n\n- Gradle Core Plugins (plugin is not in 'org.gradle' namespace)\n\nBUILD FAILED in 2s\n";
const CARGO_TOOLCHAIN = "error: toolchain 'nightly-x86_64-unknown-linux-gnu' is not installed\n";
const CARGO_EDITION = "error: failed to parse manifest at `/root/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/clap_builder-4.5.20/Cargo.toml`\n\nCaused by:\n  feature `edition2024` is required\n\n  The package requires the Cargo feature called `edition2024`, but that feature is not stabilized in this version of Cargo (1.82.0).\n";
const UV_INTERPRETER = "error: No interpreter found for Python >=3.13 in managed installations or search path\n";
const DASH_VITEST = "\n> app@1.0.0 test\n> vitest run\n\nsh: 1: vitest: not found\n";
const DASH_BIN_SH = "/bin/sh: 1: jest: not found\n";

describe("couldnt-run: new environment and build failures, only when no test ran", () => {
  it.each([
    ["Gradle cannot read the JDK's version", GRADLE_JAVA],
    ["Gradle's compiler cannot read newer class files", GRADLE_CLASSFILE],
    ["Maven: the JDK is too old for the release", MAVEN_RELEASE],
    ["cargo: the toolchain is not installed", CARGO_TOOLCHAIN],
    ["cargo: a dependency needs a newer cargo", CARGO_EDITION],
    ["uv: no Python interpreter", UV_INTERPRETER],
  ])("%s excuses a project check, never a check meant to prove the change (the change may be what asks for the newer toolchain)", (_name, output) => {
    expect(runnerBrokenReason(output)).toBe("its test runner or build fails on the unchanged code too");
    expect(runnerBrokenReason(output, true)).toBeUndefined();
  });

  it("a Gradle plugin that is not found (with its version) is a broken build file: not an environment cause for a proof check", () => {
    expect(runnerBrokenReason(GRADLE_PLUGIN)).toBe("its test runner or build fails on the unchanged code too");
    expect(runnerBrokenReason(GRADLE_PLUGIN, true)).toBeUndefined();
    expect(runnerBrokenReason("Plugin [id: 'java'] was not found in any of the following sources:\n")).toBeDefined();
    expect(runnerBrokenReason("Plugin [id: 'x', version: '1', apply: false] was not found in any of the following sources:\n")).toBeDefined();
  });

  it("dash's `sh: 1: X: not found` names the missing program", () => {
    expect(missingProgramIn(DASH_VITEST)).toBe("vitest");
    expect(missingProgramIn(DASH_BIN_SH)).toBe("jest");
    expect(runnerBrokenReason(DASH_VITEST, true)).toBe("vitest isn't installed");
    expect(missingProgramIn("bash: line 1: vitest: command not found\n")).toBe("vitest");
    // A bare number is a shell's line number only after the shell's name: an app's own error never names a program.
    expect(missingProgramIn("AssertionError: 404: user: not found\n")).toBeUndefined();
  });

  it.each([
    ["Gradle: tests ran and failed, the output also names a class file version", "5 tests completed, 1 failed\nUnsupported class file major version 69\nBUILD FAILED in 3s\n"],
    ["Maven: tests ran and failed", "[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\nrelease version 21 not supported\n"],
    ["cargo: a test failed", "test result: FAILED. 0 passed; 1 failed; 0 ignored\nerror: toolchain 'nightly' is not installed\n"],
    ["pytest: a test failed and printed uv's words", "FAILED tests/test_x.py::test_a\nerror: No interpreter found for Python 3.99\n1 failed in 0.2s\n"],
    ["dotnet: a test failed", "sh: 1: tool: not found\nFailed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3, Duration: 5 ms - App.Tests.dll (net8.0)\n"],
    ["phpunit: a test failed", "sh: 1: tool: not found\nFAILURES!\nTests: 3, Assertions: 4, Failures: 1.\n"],
    ["phpunit: an error", "sh: 1: tool: not found\nERRORS!\nTests: 3, Assertions: 1, Errors: 1.\n"],
    ["a failure that says nothing about a toolchain", "boom\n"],
    ["a plugin line that is not Gradle's", "the plugin was not found\n"],
  ])("%s is the code's: not a runner that could not start", (_name, output) => {
    expect(runnerBrokenReason(output)).toBeUndefined();
  });

  it("a successful dotnet or phpunit run is not a failure pattern either", () => {
    expect(runnerBrokenReason("Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3\n")).toBeUndefined();
    expect(runnerBrokenReason("OK (3 tests, 4 assertions)\n")).toBeUndefined();
  });
});
