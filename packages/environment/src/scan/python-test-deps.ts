// Python: the test dependencies a repository DECLARES, read from its own files so Get ready installs them (a project whose pytest is listed only in tox.ini, a test extra, a test requirements file or a test dependency group
// otherwise has no `pytest` in the virtual environment, and the recorded test command exits "not found"). Pure text reading: nothing here runs, and a line that is not a plain requirement is left out, never rewritten.
import { findLine } from "../reader.js";

/** One requirement as pip reads it (a name, optional extras, optional version bounds) and nothing else: no URL, path, option or environment marker, so it is safe to put in an install line. */
const REQUIREMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:(?:===?|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+!_-]+(?:,(?:===?|>=|<=|~=|!=|<|>)[A-Za-z0-9.*+!_-]+)*)?$/u;
const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
/** The most requirements one install line carries, and the most characters it may have (the Environment's line limit is 1024). */
const MAX_SPECS = 30;
const MAX_LINE_CHARS = 900;
/** The longest single requirement read (the install line itself is cut at MAX_LINE_CHARS). */
const MAX_REQUIREMENT_CHARS = 200;

/** The extras and groups a project keeps its test tools in. `dev` is only used when the project has none of the others. */
const TEST_NAMES = /^(?:tests?|testing)$/u;
const DEV_NAME = /^dev$/u;

export interface DeclaredTestDeps {
  /** Plain requirements (`pytest>=7`) the project declares for its tests outside its own package (tox.ini deps, a test dependency group read by pip). */
  specs: string[];
  /** The requirements of PEP 735 test groups, read as plain requirements for pip (uv and Poetry ask for the group by name instead). */
  groupSpecs: string[];
  /** Where the specs were read (the file and line). */
  specsAt?: { path: string; line: number } | undefined;
  /** Requirement files the tests use (`requirements-test.txt`, `-r` lines of tox.ini). Only files that exist in the repository. */
  files: Array<{ path: string; line: number }>;
  /** Optional dependency names of the project (`[project.optional-dependencies]`) that hold test tools. */
  extras: string[];
  /** PEP 735 dependency groups (`[dependency-groups]`) and optional Poetry groups that hold test tools. */
  groups: string[];
  /** The location of the first requirement that is pytest, when one is declared in any of the above. */
  pytestAt?: { path: string; line: number } | undefined;
}

/** A requirement with its spaces removed, or undefined when it is not a plain requirement. */
export function plainRequirement(raw: string): string | undefined {
  // A real requirement is short; refusing a long one first keeps the space-stripping below linear (a line of 200 000 spaces would otherwise take it a minute: it backtracks over every run of spaces).
  if (raw.length > MAX_REQUIREMENT_CHARS) return undefined;
  // Spaces around a version operator or a comma are dropped (`pytest >= 7`); a space anywhere else means it is not one requirement.
  const spec = raw.trim().replace(/\s*(===?|>=|<=|~=|!=|<|>|,)\s*/gu, "$1");
  return REQUIREMENT.test(spec) ? spec : undefined;
}

const isPytest = (spec: string): boolean => /^pytest(?![A-Za-z0-9_-])/iu.test(spec);

/** A requirement as one shell word: quoted when it holds a character the shell would read (`>`, `<`, `[`, `!`). */
export const quotedRequirement = (spec: string): string => (/^[A-Za-z0-9._-]+$/u.test(spec) ? spec : `'${spec}'`);

/** The requirements as install arguments, in order, cut at the limits above. */
export function requirementArgs(specs: readonly string[]): string {
  const words: string[] = [];
  let size = 0;
  for (const spec of specs) {
    const word = quotedRequirement(spec);
    if (words.length >= MAX_SPECS || size + word.length + 1 > MAX_LINE_CHARS) break;
    if (!words.includes(word)) { words.push(word); size += word.length + 1; }
  }
  return words.join(" ");
}

/** The body of the `[section]` table (up to the next table) and the line it starts on. Section names are matched exactly. */
function sectionOf(text: string, name: string): { body: string; line: number } | undefined {
  const escaped = name.replace(/[.[\]()*+?^${}|\\]/gu, "\\$&");
  const header = new RegExp(`^\\[${escaped}\\][ \\t]*(?:#.*)?$`, "mu").exec(text);
  if (header === null) return undefined;
  const start = header.index + header[0].length;
  const rest = text.slice(start);
  const next = /^\[/mu.exec(rest);
  return { body: next === null ? rest : rest.slice(0, next.index), line: findLine(text, new RegExp(`^\\[${escaped}\\]`, "mu")) ?? 1 };
}

/** The keys a table assigns (`name = ...` at the start of a line). */
const keysOf = (body: string): string[] => [...body.matchAll(/^[ \t]*([A-Za-z0-9_.-]+|"[^"\n]+")[ \t]*=/gmu)].map((match) => match[1]!.replace(/^"|"$/gu, ""));

/** tox.ini's `[testenv]` deps: plain requirements and `-r file` lines. Substitutions (`{...}`), factor-conditional lines (`py38: ...`), constraints and everything else are left out. */
export function toxDeps(text: string, paths: readonly string[]): { specs: string[]; files: string[]; line: number } | undefined {
  const section = sectionOf(text, "testenv");
  if (section === undefined) return undefined;
  const lines = section.body.split("\n");
  const specs: string[] = [];
  const files: string[] = [];
  let collecting = false;
  let line = section.line;
  for (const [index, raw] of lines.entries()) {
    const key = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*[=:](.*)$/u.exec(raw);
    let value: string | undefined;
    if (key !== null && !/^[ \t]/u.test(raw)) {
      collecting = key[1] === "deps";
      if (collecting) { value = key[2]; line = section.line + index + 1; }
    } else if (collecting && /^[ \t]+\S/u.test(raw)) value = raw;
    else if (collecting && raw.trim() !== "" && !raw.trim().startsWith("#")) collecting = false;
    if (value === undefined) continue;
    const entry = value.replace(/(?:^|[ \t])#.*$/u, "").trim();
    if (entry === "" || entry.includes("{")) continue;
    const required = /^-r[ \t]*([^\s]+)$/u.exec(entry)?.[1];
    if (required !== undefined) { if (SAFE_PATH.test(required) && !required.includes("..") && paths.includes(required)) files.push(required); continue; }
    const spec = plainRequirement(entry);
    if (spec !== undefined) specs.push(spec);
  }
  return specs.length === 0 && files.length === 0 ? undefined : { specs, files, line };
}

/** The strings of the array a key opens (`key = [ "a", "b" ]`), read with its brackets and quotes counted. Entries that are tables (`{ include-group = "x" }`) are skipped. */
function arrayStrings(body: string, key: string): string[] {
  const open = new RegExp(`^[ \\t]*"?${key.replace(/[.[\]()*+?^${}|\\]/gu, "\\$&")}"?[ \\t]*=[ \\t]*\\[`, "mu").exec(body);
  if (open === null) return [];
  const strings: string[] = [];
  let depth = 1;
  let quote: string | undefined;
  let current = "";
  for (let index = open.index + open[0].length; index < body.length && depth > 0; index += 1) {
    const char = body[index]!;
    if (quote !== undefined) {
      if (char === quote) { strings.push(current); quote = undefined; current = ""; } else if (char === "\n") { quote = undefined; current = ""; } else current += char;
    } else if (char === '"' || char === "'") { if (depth === 1) quote = char; } else if (char === "[" || char === "{") depth += 1; else if (char === "]" || char === "}") depth -= 1;
    else if (char === "#") { while (index < body.length && body[index] !== "\n") index += 1; }
  }
  return strings;
}

/** The names that hold test tools: every test-like name, else `dev`. */
const testLike = (names: readonly string[]): string[] => {
  const tests = names.filter((name) => TEST_NAMES.test(name));
  return tests.length > 0 ? tests : names.filter((name) => DEV_NAME.test(name));
};

/** Requirement files a project keeps its test tools in (dev files are installed by the install step already, next to `requirements.txt`). */
const TEST_REQUIREMENT_FILES = /^(?:requirements[-_.]?tests?\.txt|requirements\/tests?\.txt|requirements\/testing\.txt|tests?[-_]requirements\.txt|requirements[-_]testing\.txt|tests?\/requirements\.txt)$/u;

/**
 * Everything a repository declares for running its tests, from its pyproject.toml, tox.ini and requirement files. The extras and groups are only NAMES here (the install line asks the tool for them: `pip install -e '.[test]'`,
 * `uv sync --extra test`); a dependency group is also read as plain requirements, because pip's `--group` needs a newer pip than the image's venv has.
 */
export async function declaredTestDeps(input: { paths: readonly string[]; pyproject?: string | undefined; tox?: string | undefined; read: (path: string) => Promise<string | undefined> }): Promise<DeclaredTestDeps> {
  const found: DeclaredTestDeps = { specs: [], groupSpecs: [], files: [], extras: [], groups: [] };
  const note = (spec: string, at: { path: string; line: number }): void => { if (found.pytestAt === undefined && isPytest(spec)) found.pytestAt = at; };

  if (input.tox !== undefined) {
    const tox = toxDeps(input.tox, input.paths);
    if (tox !== undefined) {
      const at = { path: "tox.ini", line: tox.line };
      found.specs.push(...tox.specs);
      found.specsAt = at;
      for (const spec of tox.specs) note(spec, at);
      for (const path of tox.files) found.files.push({ path, line: 1 });
    }
  }
  for (const path of input.paths) if (TEST_REQUIREMENT_FILES.test(path) && !found.files.some((file) => file.path === path)) found.files.push({ path, line: 1 });
  for (const file of found.files) {
    const text = await input.read(file.path);
    const line = text === undefined ? undefined : findLine(text, /^[ \t]*pytest(?![A-Za-z0-9_-])/imu);
    if (line !== undefined) note("pytest", { path: file.path, line });
  }

  const toml = input.pyproject;
  if (toml !== undefined) {
    const extras = sectionOf(toml, "project.optional-dependencies");
    if (extras !== undefined) {
      found.extras = testLike(keysOf(extras.body));
      for (const name of found.extras) for (const spec of arrayStrings(extras.body, name)) note(spec.trim(), { path: "pyproject.toml", line: extras.line });
    }
    const groups = sectionOf(toml, "dependency-groups");
    if (groups !== undefined) {
      found.groups = testLike(keysOf(groups.body));
      for (const name of found.groups) {
        for (const spec of arrayStrings(groups.body, name).map(plainRequirement)) if (spec !== undefined) { found.groupSpecs.push(spec); note(spec, { path: "pyproject.toml", line: groups.line }); }
      }
    }
    // Poetry: a group marked optional is not installed by `poetry install`; the test-like ones are asked for by name.
    const poetry = [...toml.matchAll(/^\[tool\.poetry\.group\.([A-Za-z0-9_-]+)\][ \t]*$/gmu)].map((match) => match[1]!);
    for (const name of testLike(poetry)) {
      const table = sectionOf(toml, `tool.poetry.group.${name}`);
      if (table !== undefined && /^[ \t]*optional[ \t]*=[ \t]*true\b/mu.test(table.body)) found.groups.push(name);
    }
    for (const name of poetry) {
      const table = sectionOf(toml, `tool.poetry.group.${name}.dependencies`);
      if (table !== undefined && /^[ \t]*pytest[ \t]*=/mu.test(table.body)) note("pytest", { path: "pyproject.toml", line: table.line });
    }
  }
  return found;
}
