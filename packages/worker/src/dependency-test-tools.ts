// CLEAN-COPY TEST TOOLS (deep check 1227, group F1): the test tools a Python project DECLARES, installed in the clean proof round beside its dependencies.
//
// The clean copy used to install with `uv sync` (or the pip/uv recipes of dependency-store.ts) alone, so a project that lists pytest only in `tox.ini`, a test extra, a test dependency group or a test requirements file had no pytest in the
// clean copy: `python -m pytest` exited 1 ("No module named pytest") and read as a failing test; `.venv/bin/pytest` was not there at all.
//
// SOURCE OF TRUTH: the reader Get ready uses (`declaredTestDeps`, environment/src/scan/python-test-deps.ts) decides what is declared; nothing here reads a file of its own kind of declaration. NEVER A GUESS: a tool declared nowhere is not installed
// (the round then says the runner is missing: `runner-missing.ts`). Only plain requirements reach an install line (the reader's own filter: no URL, path, option or marker), and requirement FILES are used only when the repository holds them.
//
// NETWORK AND SECRETS ARE AS THEY WERE: the prefetch steps run in the same network-allowed prefetch container as the rest of the plan, and the steps of the round are OFFLINE (`--offline`, `--no-index --find-links`) from the same entry. No
// credential or setting is added. A requirements file with an option, a URL, an editable or a nested include is the one case where the prefetch could run project code: the entry is then this commit's alone (`localLines`), like a pip
// requirements.txt that does.
//
// BEST EFFORT, NEVER LOUDER THAN BEFORE: a project that already gets its runner another way (a `dev` group, a pinned lock) must not lose its clean round because a tox.ini line cannot be fetched. Every step here is a soft step: a failure prints one
// marked line (`TEST_TOOLS_FAILED_MARK`) that the round reads into its notes, and the round goes on. The runner is then missing, and says so.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SHELL_ARGS_PREFIX, SHELL_PROGRAM, redactText } from "@agentx/contracts";
import { declaredTestDeps, requirementArgs, type DeclaredTestDeps } from "@agentx/environment";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";

/** One command of a plan, as the recipes write them. */
export interface ToolStep { executable: string; args: readonly string[] }

/** What a soft step prints on stderr when it fails; the round's offline install keeps the line as a note. */
export const TEST_TOOLS_FAILED_MARK = "rovara-test-tools-failed:";

/** The Python stacks that install the declared test tools here (Poetry's frozen two-environment line is not changed: see the lane report). */
export type TestToolsStack = "uv" | "pyproject" | "pip";

export interface TestTools {
  /** The tools' names (`pytest`, `pytest-cov`) for the round's note, in the order declared. */
  names: string[];
  /** Where they are declared, in words (`tox.ini`, `pyproject.toml`, `requirements-test.txt`). */
  where: string[];
  prefetch: ToolStep[];
  install: ToolStep[];
  /** The declaring files, hashed into the entry's key (a changed declaration is another entry). */
  keyFiles: Array<{ path: string; bytes: Buffer }>;
  /** A requirements file holds a line pip or uv reads as more than a plain requirement: the entry is this commit's alone. */
  localLines: boolean;
}

const FILE_MAX_BYTES = 1024 * 1024;
const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
/** Every name `python-test-deps.ts` `TEST_REQUIREMENT_FILES` accepts, listed (the reader matches names in a list of paths, so the list is what the repository may hold). */
const TEST_FILE_CANDIDATES: readonly string[] = [
  "requirements-test.txt", "requirements-tests.txt", "requirements_test.txt", "requirements_tests.txt", "requirements.test.txt", "requirements.tests.txt",
  "requirements/test.txt", "requirements/tests.txt", "requirements/testing.txt", "test-requirements.txt", "tests-requirements.txt", "test_requirements.txt", "tests_requirements.txt",
  "requirements-testing.txt", "requirements_testing.txt", "requirements.testing.txt", "test/requirements.txt", "tests/requirements.txt",
];
/** A requirements line that is anything but a plain index requirement (an option, an include, an editable, a path, a URL or a VCS address). */
const NOT_PLAIN_LINE = /^\s*(?:-|\.|\/|~|file:|[a-z][a-z0-9+.-]*:\/\/|[a-z0-9+.-]+\+[a-z]+:)/iu;

/** A regular file of the checkout (never a link), at most `FILE_MAX_BYTES`, or undefined. */
async function readRegular(folder: string, path: string): Promise<Buffer | undefined> {
  if (!SAFE_PATH.test(path) || path.includes("..")) return undefined;
  const found = await lstat(join(folder, path)).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size > FILE_MAX_BYTES) return undefined;
  return readFile(join(folder, path)).catch(() => undefined);
}

/** The `-r file` words of a tox.ini (the reader keeps only those named in the list of paths it is given). */
const toxIncludes = (tox: string): string[] => [...tox.matchAll(/(?:^|[\s=])-r[ \t]*([A-Za-z0-9_][A-Za-z0-9_./-]*)/gmu)].map((match) => match[1]!);

/** A soft step: the line runs, and a failure prints one marked line and exits 0. Only the end of the tool's own output is kept (the tool names the package that did not resolve). */
function soft(label: string, line: string): ToolStep {
  const script = `out=$( { ${line}; } 2>&1 ) || printf '%s\\n' "${TEST_TOOLS_FAILED_MARK} ${label}: $(printf '%s' "$out" | tail -n 2 | tr '\\n' ' ' | cut -c1-300)" >&2`;
  return { executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, script] };
}

const nameOf = (spec: string): string => /^[A-Za-z0-9][A-Za-z0-9._-]*/u.exec(spec)?.[0] ?? spec;

/** The steps for one stack, from what the project declares. `undefined` fields are left out. */
function stepsOf(stack: TestToolsStack, tests: DeclaredTestDeps, files: readonly string[]): { prefetch: ToolStep[]; install: ToolStep[] } {
  const specs = stack === "pip" ? [...tests.specs, ...tests.groupSpecs] : tests.specs;
  const specLine = specs.length === 0 ? "" : requirementArgs(specs);
  const fileWords = files.map((file) => `-r ${file}`).join(" ");
  if (stack === "pip") {
    const wheels = join(SANDBOX_CACHE_DIRECTORY, "wheels");
    const words = [fileWords, specLine].filter((word) => word !== "").join(" ");
    return {
      prefetch: [soft("pip download", `python3 -m pip download --disable-pip-version-check -d ${wheels} ${words}`)],
      install: [soft("pip install", `.venv/bin/pip install --disable-pip-version-check --no-index --find-links ${wheels} ${words}`)],
    };
  }
  // uv: the project's own sync asks for the test extras and groups by name (the same flags Get ready's `uv sync` line has), then the requirements files and plain requirements go in through `uv pip`, as Get ready does.
  const flags = [...tests.extras.map((name) => `--extra ${name}`), ...tests.groups.filter((name) => name !== "dev").map((name) => `--group ${name}`)].join(" ");
  const frozen = stack === "uv" ? " --frozen" : "";
  const steps = (offline: boolean): ToolStep[] => {
    const net = offline ? " --offline" : "";
    return [
      ...(flags === "" ? [] : [soft("uv sync", `uv sync${frozen}${net} ${flags}`)]),
      ...files.map((file) => soft("uv pip install", `uv pip install${net} -r ${file}`)),
      ...(specLine === "" ? [] : [soft("uv pip install", `uv pip install${net} ${specLine}`)]),
    ];
  };
  return { prefetch: steps(false), install: steps(true) };
}

/**
 * The test tools the repository at `folder` declares, as steps for the Python stack its plan uses; undefined when it declares none (the plan is then exactly what it was). Reads only regular files of the checkout. Never throws.
 */
export async function testToolsOf(folder: string, stack: TestToolsStack): Promise<TestTools | undefined> {
  try {
    const pyproject = (await readRegular(folder, "pyproject.toml"))?.toString("utf8");
    const toxBytes = await readRegular(folder, "tox.ini");
    const tox = toxBytes?.toString("utf8");
    const candidates = [...TEST_FILE_CANDIDATES, ...(stack === "pip" ? ["requirements-dev.txt"] : []), ...(tox === undefined ? [] : toxIncludes(tox))];
    const held = new Map<string, Buffer>();
    for (const path of candidates) { const bytes = held.has(path) ? undefined : await readRegular(folder, path); if (bytes !== undefined) held.set(path, bytes); }
    const tests = await declaredTestDeps({ paths: [...held.keys()], pyproject, tox, read: (path) => Promise.resolve(held.get(path)?.toString("utf8")) });
    // Get ready installs requirements-dev.txt beside requirements.txt for pip; the reader does not list it (it names test files), so it is added here, once.
    const files = [...new Set([...tests.files.map((file) => file.path), ...(stack === "pip" && held.has("requirements-dev.txt") ? ["requirements-dev.txt"] : [])])].filter((path) => (stack !== "pip" || path !== "requirements.txt") && held.has(path));
    const specs = stack === "pip" ? [...tests.specs, ...tests.groupSpecs] : tests.specs;
    const hasFlags = stack !== "pip" && (tests.extras.length > 0 || tests.groups.some((name) => name !== "dev"));
    if (specs.length === 0 && files.length === 0 && !hasFlags) return undefined;
    const { prefetch, install } = stepsOf(stack, tests, files);
    const declaring = [...(tox !== undefined && (tests.specs.length > 0 || tests.files.length > 0) ? ["tox.ini"] : []), ...(hasFlags || tests.groupSpecs.length > 0 ? ["pyproject.toml"] : []), ...files];
    const keyFiles: Array<{ path: string; bytes: Buffer }> = [...files.map((path) => ({ path, bytes: held.get(path)! })), ...(toxBytes !== undefined && declaring.includes("tox.ini") ? [{ path: "tox.ini", bytes: toxBytes }] : [])];
    const localLines = files.some((path) => held.get(path)!.toString("utf8").split("\n").some((line) => NOT_PLAIN_LINE.test(line.replace(/\s#.*$/u, "").replace(/^\s*#.*$/u, ""))));
    return { names: [...new Set([...specs.map(nameOf), ...tests.extras.map((name) => `extra ${name}`), ...tests.groups.map((name) => `group ${name}`)])], where: declaring, prefetch, install, keyFiles, localLines };
  } catch {
    return undefined;
  }
}

/** The sentence the round's notes carry when test tools were put in the clean copy. */
export const testToolsNote = (tools: TestTools, where: string): string =>
  `Rovara installed the test tools ${where === "." ? "this repository" : where} declares (${tools.names.slice(0, 6).join(", ")}${tools.names.length > 6 ? ", ..." : ""}; read from ${tools.where.join(", ")}) in the clean copy, offline from the dependency store`;

/** The start of the round's note when a soft step did not finish (read back by the clean comparison to say why a runner is missing). */
export const TEST_TOOLS_FAILURE_PREFIX = "Rovara could not install all the declared test tools in the clean copy";

/** The round's note for a soft step that did not finish (its marked line, read from the step's stderr): redacted, the workspace folder named `<workspace>`, one line, bounded. Undefined when no step said so. */
export function testToolsFailureOf(stderr: string, root: string): string | undefined {
  const line = stderr.split("\n").find((text) => text.startsWith(TEST_TOOLS_FAILED_MARK));
  if (line === undefined) return undefined;
  const said = redactText(line.slice(TEST_TOOLS_FAILED_MARK.length).split(root).join("<workspace>")).replace(/\s+/gu, " ").trim().slice(0, 300);
  return `${TEST_TOOLS_FAILURE_PREFIX} (${said === "" ? "no reason was printed" : said})`;
}

/** Keeps the round's note for a soft step that did not finish (once). Never throws. */
export function keepTestToolsFailure(notes: string[], stderr: string, root: string): void {
  const failed = testToolsFailureOf(stderr, root);
  if (failed !== undefined && !notes.includes(failed)) notes.push(failed);
}
