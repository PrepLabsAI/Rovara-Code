// BATCH B, B1 (DEEP-CHECK-1215 cluster C, step 1): the control run (C) planned from the change's test identity, not copied from the check's command.
//
// The control is the old code with its own tests. It used to run the check's command word for word. When that command selects a test file the change ADDED (`go test ./x/new_test.go`, `pytest tests/test_new.py`,
// `cargo test --test new`, `gradle test --tests pkg.NewTest`, `mvn test -Dtest=NewTest`: the #2211 planner rule asks for exactly that), the old code has no such file, so C ran nothing and said nothing, and the only way left to
// read B was each language's error text. Here C runs the same command WITHOUT the words that select the change's added test files, so it runs the old code's own tests (or, with nothing else selected, the runner's default suite).
// "B failed to load the new test, C passed, H passed" is then read with no error text: B and H differ only in the change's code files, and B and C only in the change's test files.
//
// Only words that name an added test file are dropped, and only for a command the stack table knows as a test runner (its arguments are selections). A word that names an existing file, a test-name filter (`-k`, `-run`,
// `--test-name-pattern`), a wildcard or anything else is kept as it is. Nothing to drop: no plan, and C runs the check's command as before.
import { posix } from "node:path";
import type { ProjectCommand } from "@agentx/contracts";
import type { RunnerId } from "@agentx/stacks";

/** A selector word as a path relative to the command's folder (`./a/b_test.go` -> `a/b_test.go`); a pytest node id's file (`tests/t.py::test_x` -> `tests/t.py`). */
const asPath = (word: string): string => posix.normalize(word.split("::")[0]!.replaceAll("\\", "/"));
const stemOf = (path: string): string => path.replace(/\.[^./]+$/u, "");
const WILDCARD = /[*?[\]{}]/u;

/** Whether a dotted or slashed class name (`demo.StringsTest`, `StringsTest`) is the class of an added test file: its path without the extension ends with the name as folders. */
function classIsAdded(name: string, added: readonly string[]): boolean {
  if (name === "" || WILDCARD.test(name)) return false;
  const tail = name.replaceAll(".", "/");
  return added.some((path) => { const stem = stemOf(path); return stem === tail || stem.endsWith(`/${tail}`); });
}

/** Gradle's `--tests` pattern: a class, or a class and a method (`demo.StringsTest.capitalize`). */
const gradlePatternIsAdded = (pattern: string, added: readonly string[]): boolean => classIsAdded(pattern, added) || (pattern.includes(".") && classIsAdded(pattern.slice(0, pattern.lastIndexOf(".")), added));

/** cargo's `--test <name>`: the integration test target `tests/<name>.rs` (or `tests/<name>/main.rs`). */
const cargoTargetIsAdded = (name: string, added: readonly string[]): boolean => added.includes(`tests/${name}.rs`) || added.includes(`tests/${name}/main.rs`);

/** Maven's `-Dtest=A,B#method`: the classes that stay once the added ones are taken out (undefined: none was added). */
function mavenTestsLeft(value: string, added: readonly string[]): string[] | undefined {
  const entries = value.split(",");
  const left = entries.filter((entry) => !classIsAdded(entry.split("#")[0]!.trim(), added));
  return left.length === entries.length ? undefined : left;
}

/** The runner's own flags whose VALUE selects tests by a name that maps to a file, as `[flag, isAdded]`. */
const VALUE_SELECTORS: Partial<Record<RunnerId, ReadonlyArray<readonly [string, (value: string, added: readonly string[]) => boolean]>>> = {
  "cargo-test": [["--test", cargoTargetIsAdded]],
  nextest: [["--test", cargoTargetIsAdded]],
  "gradle-test": [["--tests", gradlePatternIsAdded]],
};

/** One word's fate: kept, dropped, or rewritten (Maven's `-Dtest=` with only some classes added); `skipNext`: the word was a flag whose value (the next word) is dropped with it. */
type WordFate = { kind: "keep" } | { kind: "drop"; skipNext?: boolean } | { kind: "rewrite"; to: string | undefined };

function fateOf(runner: RunnerId, word: string, next: string | undefined, added: readonly string[]): WordFate {
  const selectors = VALUE_SELECTORS[runner] ?? [];
  const pair = selectors.find(([flag]) => word === flag);
  if (pair !== undefined && next !== undefined && pair[1](next, added)) return { kind: "drop", skipNext: true };
  const inline = selectors.find(([flag]) => word.startsWith(`${flag}=`));
  if (inline !== undefined && inline[1](word.slice(inline[0].length + 1), added)) return { kind: "drop" };
  if (runner === "maven-surefire" && word.startsWith("-Dtest=")) {
    const left = mavenTestsLeft(word.slice("-Dtest=".length), added);
    if (left !== undefined) return { kind: "rewrite", to: left.length > 0 ? `-Dtest=${left.join(",")}` : undefined };
  }
  return !word.startsWith("-") && added.includes(asPath(word)) ? { kind: "drop" } : { kind: "keep" };
}

/**
 * Review of #2236: `go test ./x/new_test.go` (a test in package x_test, which needs no other file) with the file left out is `go test`, the module root's package: not the package the check tested, and often one with no Go file.
 * With no Go file left, C runs the dropped files' packages instead (`go test ./x`), so it builds the old code the new test needed. A package the change added is not there on the old code: C then fails, and stays unknown.
 */
function goPackagesOf(runner: RunnerId, dropped: readonly string[], kept: readonly string[]): string[] {
  const files = runner === "go-test" ? dropped.filter((word) => word.endsWith(".go")) : [];
  if (files.length === 0 || kept.some((word) => word.endsWith(".go"))) return [];
  return [...new Set(files.map((word) => { const folder = posix.dirname(asPath(word)); return folder === "." ? "." : `./${folder}`; }))];
}

/** The check's command words without those that select an added test file. */
function wordsAfter(runner: RunnerId, args: readonly string[], added: readonly string[]): { args: string[]; dropped: boolean } {
  const kept: string[] = [];
  const droppedWords: string[] = [];
  let dropped = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const fate = fateOf(runner, word, args[index + 1], added);
    if (fate.kind === "keep") { kept.push(word); continue; }
    dropped = true;
    if (fate.kind === "rewrite") { if (fate.to !== undefined) kept.push(fate.to); continue; }
    droppedWords.push(word);
    if (fate.skipNext === true) index += 1;
  }
  kept.push(...goPackagesOf(runner, droppedWords, kept));
  // `npm test -- tests/new.test.js` without the file leaves a `--` with nothing after it.
  if (dropped && kept.at(-1) === "--") kept.pop();
  return { args: kept, dropped };
}

/**
 * The control command for a check: the check's own command without the words that select a test file the change added (`added`: those files' paths relative to the command's folder). Undefined when the command is not a
 * known test runner or selects no added file: C then runs the check's command exactly, as before.
 */
export function controlCommandOf(command: ProjectCommand, runner: RunnerId | undefined, added: readonly string[]): ProjectCommand | undefined {
  if (runner === undefined || added.length === 0) return undefined;
  const { args, dropped } = wordsAfter(runner, command.args, added);
  return dropped ? { ...command, args } : undefined;
}
