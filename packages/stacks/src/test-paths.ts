// The paths that count as tests (today's TWO lists: `contracts/src/test-paths.ts` `isTestPath`, and `worker/src/verification/missing-compiled-names.ts` `COMPILED_TEST_PATH`), as rules a row owns. Each rule says which of
// today's lists holds it, so the two lists read back exactly (tests/unit/stacks-tests.test.ts compares them over a corpus of paths and against the originals' sources). T2d merges them into one.
import type { TestPathRule } from "./types.js";

/** isTestPath: a `test/`, `tests/`, `__tests__/`, `spec/` or `e2e/` directory anywhere above the file's name. */
export const TEST_DIRECTORY: TestPathRule = { pattern: /(?:^|\/)(?:test|tests|__tests__|spec|e2e)\//u, lists: ["shared"] };
/** isTestPath: `foo.test.ts`, `foo.spec.js` (the name's last two dots). */
export const DOT_TEST_NAME: TestPathRule = { pattern: /\.(?:test|spec)\.[^./]+$/u, lists: ["shared"] };
/** isTestPath: `foo_test.go`, `foo_test.py`, `foo_spec.rb`. */
export const UNDERSCORE_TEST_NAME: TestPathRule = { pattern: /_(?:test|spec)\.[^./]+$/u, lists: ["shared"] };
/** isTestPath: `test_foo.py` (only a Python file starts with `test_`). */
export const PYTHON_TEST_NAME: TestPathRule = { pattern: /(?:^|\/)test_[^/]+\.py$/u, lists: ["shared"] };
/** COMPILED_TEST_PATH: `FooTest.java`, `FooTests.cs`, `FooSpec.scala`, `FooIT.kt`, `FooTests.swift`. */
export const COMPILED_TEST_NAME: TestPathRule = { pattern: /(?:Tests?|Spec|IT)\.(?:java|kts?|cs|swift|scala)$/u, lists: ["compiled"] };
/** COMPILED_TEST_PATH: anything under a `Tests`, `androidTest`, `IntegrationTest(s)` or `UnitTest(s)` folder. */
export const COMPILED_TEST_DIRECTORY: TestPathRule = { pattern: /(?:^|\/)(?:Tests|androidTest|IntegrationTests?|UnitTests?)\//u, lists: ["compiled"] };

/** Directories rule plus the rules of one family. */
export const JS_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, DOT_TEST_NAME];
export const PYTHON_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, PYTHON_TEST_NAME, UNDERSCORE_TEST_NAME];
export const GO_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, UNDERSCORE_TEST_NAME];
export const RUST_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY];
export const JVM_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, COMPILED_TEST_NAME, COMPILED_TEST_DIRECTORY];
export const RUBY_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, UNDERSCORE_TEST_NAME];
export const PHP_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY];
export const DOTNET_TEST_PATHS: readonly TestPathRule[] = [TEST_DIRECTORY, COMPILED_TEST_NAME, COMPILED_TEST_DIRECTORY];
