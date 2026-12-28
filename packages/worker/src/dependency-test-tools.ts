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
// BEST EFFORT, NEVER LOUDER THAN BEFORE: a project that already gets its runner another way (a `dev` group, a pinned lock) must not lose its clean round because a tox.ini line cannot be fetched. Every step here is a soft step: the whole line is tried first,
// then each tool on its own, and a tool that cannot be installed prints ONE marked line (`TEST_TOOLS_FAILED_MARK`, its name and why) that the round reads into its notes; the round goes on. The runner is then missing, and says so.
//
// THE PROJECT'S OWN PACKAGES ARE NEVER CHANGED: the tools go in under a constraints file made from what is installed already (`uv pip freeze --exclude-editable`, `pip freeze`), so a tox.ini line that pins a project package to another version
// (`idna<3`) cannot replace the version the project's own install chose; that tool is then reported as not installable.
//
// THE NOTE COMES AFTER THE STEPS (`testToolsNote`): it names only what was installed, and the failures say why (`testToolsFailureNote`). The two sides of a comparison must have had the same tools: `proof-round.ts` compares them.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SHELL_ARGS_PREFIX, SHELL_PROGRAM, redactText } from "@agentx/contracts";
import { declaredTestDeps, plainRequirement, requirementArgs } from "@agentx/environment";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";

/** One command of a plan, as the recipes write them. */
export interface ToolStep { executable: string; args: readonly string[] }

/** What a soft step prints on stderr for a tool it could not install: `rovara-test-tools-failed: <tool>: <why>`. */
export const TEST_TOOLS_FAILED_MARK = "rovara-test-tools-failed:";

/** The Python stacks that install the declared test tools here (Poetry's frozen two-environment line is not changed: see the lane report). */
export type TestToolsStack = "uv" | "pyproject" | "pip";

/** One thing the steps put in, by the label its failure line carries: a requirement (`pytest>=7`), a requirements file (`requirements-test.txt`) or the project's own extras and groups (`uv sync`). */
export interface ToolUnit { label: string; /** What the note shows for it (`pytest`, `requirements-test.txt`, `extra test`). Empty: a file, shown by its path. */ name: string; kind: "spec" | "file" | "extras" }

export interface TestTools {
  /** Where they are declared, in words (`tox.ini`, `pyproject.toml`, `requirements-test.txt`). */
  where: string[];
  prefetch: ToolStep[];
  install: ToolStep[];
  /** What the steps put in, one unit each, in the order they are tried. */
  units: ToolUnit[];
  /** The declaring files, hashed into the entry's key (a changed declaration is another entry). */
  keyFiles: Array<{ path: string; bytes: Buffer }>;
  /** A requirements file holds a line pip or uv reads as more than a plain requirement: the entry is this commit's alone. */
  localLines: boolean;
}

/** What a plan keeps of its tools for the round's notes and the comparison of the two sides (never the steps). */
export interface TestToolsInfo { where: string[]; units: ToolUnit[] }

const FILE_MAX_BYTES = 1024 * 1024;
const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
/** Every name `python-test-deps.ts` `TEST_REQUIREMENT_FILES` accepts, listed (the reader matches names in a list of paths, so the list is what the repository may hold). */
const TEST_FILE_CANDIDATES: readonly string[] = [
  "requirements-test.txt", "requirements-tests.txt", "requirements_test.txt", "requirements_tests.txt", "requirements.test.txt", "requirements.tests.txt",
  "requirements/test.txt", "requirements/tests.txt", "requirements/testing.txt", "test-requirements.txt", "tests-requirements.txt", "test_requirements.txt", "tests_requirements.txt",
  "requirements-testing.txt", "requirements_testing.txt", "requirements.testing.txt", "test/requirements.txt", "tests/requirements.txt",
];
/**
 * A requirements line that is not a plain index requirement: any option (a line that starts with `-`: `-e`, `-r`, `-c`, `-f`, `--index-url`, `--extra-index-url`, `--find-links`, `--trusted-host`, ...; only a `--hash` continuation line of a
 * pinned requirement is not one), a local folder or file, any address (`://` anywhere), a VCS reference, or a direct reference (`name @ url`, any `@`). Its content is not in the key, so the entry is this commit's own (`entryScope`): an
 * `--index-url file:///...` line used to stay shared across commits, and so did `evil @ file:///...` and `evil@git+https://...`.
 */
export const PIP_LOCAL_LINE = /^\s*(?:-(?!-hash[=\s])|\.|\/|~|file:|[a-z0-9+.-]+\+[a-z]+:)|:\/\/|@/iu;

/** A regular file of the checkout (never a link), at most `FILE_MAX_BYTES`, or undefined. */
async function readRegular(folder: string, path: string): Promise<Buffer | undefined> {
  if (!SAFE_PATH.test(path) || path.includes("..")) return undefined;
  const found = await lstat(join(folder, path)).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size > FILE_MAX_BYTES) return undefined;
  return readFile(join(folder, path)).catch(() => undefined);
}

/** The `-r file` words of a tox.ini (the reader keeps only those named in the list of paths it is given). */
export const toxIncludes = (tox: string): string[] => [...tox.matchAll(/(?:^|[\s=])-r[ \t]*([A-Za-z0-9_][A-Za-z0-9_./-]*)/gmu)].map((match) => match[1]!);

const nameOf = (spec: string): string => /^[A-Za-z0-9][A-Za-z0-9._-]*/u.exec(spec)?.[0] ?? spec;
/** One shell word, in single quotes (a word holds no single quote: requirements are plain, paths are safe). */
const word = (text: string): string => `'${text.replace(/'/gu, "")}'`;

/** The project's installed packages, kept where every tool install reads them as constraints (it is inside the project's own environment, which a clean copy throws away). */
const CONSTRAINTS = ".venv/rovara-test-tools-constraints.txt";

/**
 * The script of one phase: the marker function, the project's own extras and groups (`head`), then the installed packages listed as constraints, then each requirements file and each requirement tried (a failing whole line retried tool by tool).
 * Pure shell, and nothing on stdout or stderr but the marked lines. `list` is empty for a phase that has no environment to list yet (pip's download).
 */
function script(input: { head: string[]; list: string; install: (args: string) => string; files: readonly string[]; specs: readonly string[] }): string {
  const attempt = (args: string, label: string): string => `out=$( ${input.install(args)} 2>&1 ) || mark ${word(label)} "$out"`;
  const body: string[] = input.files.map((file) => attempt(`-r ${word(file)}`, file));
  if (input.specs.length === 1) body.push(attempt(word(input.specs[0]!), input.specs[0]!));
  else if (input.specs.length > 1) body.push(`out=$( ${input.install(input.specs.map(word).join(" "))} 2>&1 ) || { ${input.specs.map((spec) => attempt(word(spec), spec)).join("; ")}; }`);
  const lines = ["set +e", `mark() { printf '%s\\n' "${TEST_TOOLS_FAILED_MARK} $1: $(printf '%s' "$2" | tail -n 2 | tr '\\n' ' ' | cut -c1-300)" >&2; }`, ...input.head];
  if (input.list === "") lines.push(...body);
  else lines.push(`if { ${input.list} > ${CONSTRAINTS}; } 2>/dev/null; then`, ...(body.length === 0 ? ["  :"] : body.map((line) => `  ${line}`)), "else mark 'the installed packages' 'they could not be listed, so no test tool was added'; fi");
  return lines.join("\n");
}

const softStep = (text: string): ToolStep => ({ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, text] });

interface Declared { specs: string[]; files: string[]; flags: string; extraNames: string[] }

/** The steps for one stack, from what the project declares: a prefetch (network) and an install (offline) script. */
function stepsOf(stack: TestToolsStack, declared: Declared, requirementsConstraint: string | undefined): { prefetch: ToolStep[]; install: ToolStep[] } {
  const { specs, files, flags } = declared;
  if (stack === "pip") {
    const wheels = join(SANDBOX_CACHE_DIRECTORY, "wheels");
    const download = (args: string): string => `python3 -m pip download --disable-pip-version-check -d ${wheels}${requirementsConstraint === undefined ? "" : ` -c ${word(requirementsConstraint)}`} ${args}`;
    const installOffline = (args: string): string => `.venv/bin/pip install --disable-pip-version-check --no-index --find-links ${wheels} -c ${CONSTRAINTS} ${args}`;
    return {
      prefetch: [softStep(script({ head: [], list: "", install: download, files, specs }))],
      install: [softStep(script({ head: [], list: ".venv/bin/pip freeze --exclude-editable --disable-pip-version-check", install: installOffline, files, specs }))],
    };
  }
  // uv: the project's own sync asks for the test extras and groups by name (the same flags Get ready's `uv sync` line has), then the requirements files and plain requirements go in through `uv pip`, as Get ready does, under the constraints.
  const frozen = stack === "uv" ? " --frozen" : "";
  const phase = (offline: boolean): ToolStep => {
    const net = offline ? " --offline" : "";
    const head = flags === "" ? [] : [`out=$( uv sync${frozen}${net} ${flags} 2>&1 ) || mark 'uv sync' "$out"`];
    return softStep(script({ head, list: "uv pip freeze --exclude-editable", install: (args) => `uv pip install${net} -c ${CONSTRAINTS} ${args}`, files, specs }));
  };
  return { prefetch: [phase(false)], install: [phase(true)] };
}

/** The units of the steps, in order: the project's extras and groups, each requirements file, each requirement. */
function unitsOf(stack: TestToolsStack, declared: Declared): ToolUnit[] {
  return [
    ...(stack !== "pip" && declared.flags !== "" ? [{ label: "uv sync", name: declared.extraNames.join(", "), kind: "extras" as const }] : []),
    ...declared.files.map((file) => ({ label: file, name: file, kind: "file" as const })),
    ...declared.specs.map((spec) => ({ label: spec, name: nameOf(spec), kind: "spec" as const })),
  ];
}

/** Whether every line of a requirements text is a plain requirement (so it can stand as the constraints of a download). */
const plainRequirementsText = (text: string): boolean => text.split("\n").every((line) => { const bare = line.replace(/\s#.*$/u, "").replace(/^\s*#.*$/u, "").trim(); return bare === "" || plainRequirement(bare) !== undefined; });

/** Whether a requirements text has a line that is not a plain index requirement (an option, an include, a path, a URL or any `@` address): the entry made from it is the commit's own. */
const hasLocalLine = (text: string): boolean => text.split("\n").some((line) => PIP_LOCAL_LINE.test(line.replace(/\s#.*$/u, "").replace(/^\s*#.*$/u, "")));

/** The requirements the install line carries (the words `requirementArgs` keeps, unquoted), the uv sync flags for the test extras and groups (never the `dev` group: uv installs that by itself, so the two sides would differ), and the groups named. */
function toolArguments(stack: TestToolsStack, tests: Awaited<ReturnType<typeof declaredTestDeps>>): { specs: string[]; flags: string; groups: string[] } {
  const wanted = stack === "pip" ? [...tests.specs, ...tests.groupSpecs] : tests.specs;
  const specs = requirementArgs(wanted).split(" ").filter((text) => text !== "").map((text) => text.replace(/^'|'$/gu, ""));
  const groups = tests.groups.filter((name) => name !== "dev");
  const flags = stack === "pip" ? "" : [...tests.extras.map((name) => `--extra ${name}`), ...groups.map((name) => `--group ${name}`)].join(" ");
  return { specs, flags, groups };
}

/** The text of a TOML table (`[name]` up to the next table header), or "" when there is none. */
function tableText(toml: string | undefined, name: string): string {
  if (toml === undefined) return "";
  const start = new RegExp(`^\\[${name.replace(/[.[\]]/gu, "\\$&")}\\][ \\t]*$`, "mu").exec(toml);
  if (start === null) return "";
  const rest = toml.slice(start.index + start[0].length);
  const next = /^\[/mu.exec(rest);
  return next === null ? rest : rest.slice(0, next.index);
}

/**
 * What a revision of the repository DECLARES for its tests, as one string, so two revisions can be compared by content: tox.ini's deps and the content of every test requirements file the reader accepts (and every file tox.ini includes
 * with `-r`), and the pyproject tables that hold the test extras and the dependency groups (`dev` too: uv installs it by itself). `readAt` reads a path of the revision (undefined when it is not there). Never throws.
 */
export async function declaredToolsFingerprint(readAt: (path: string) => Promise<string | undefined>): Promise<string> {
  try {
    const pyproject = await readAt("pyproject.toml");
    const tox = await readAt("tox.ini");
    const held = new Map<string, string>();
    for (const path of new Set([...TEST_FILE_CANDIDATES, "requirements-dev.txt", ...(tox === undefined ? [] : toxIncludes(tox))])) {
      const text = SAFE_PATH.test(path) && !path.includes("..") ? await readAt(path) : undefined;
      if (text !== undefined) held.set(path, text);
    }
    const found = await declaredTestDeps({ paths: [...held.keys()], pyproject, tox, read: (path) => Promise.resolve(held.get(path)) });
    return JSON.stringify([found.specs, found.groupSpecs, found.extras, found.groups, [...held].sort(([a], [b]) => (a < b ? -1 : 1)), tableText(pyproject, "project.optional-dependencies"), tableText(pyproject, "dependency-groups")]);
  } catch {
    return "unreadable";
  }
}

/** The regular files of the checkout the reader may be handed (the test file names, requirements-dev.txt for pip, and the files tox.ini includes), by path. */
async function heldFiles(folder: string, stack: TestToolsStack, tox: string | undefined): Promise<Map<string, Buffer>> {
  const candidates = [...TEST_FILE_CANDIDATES, ...(stack === "pip" ? ["requirements-dev.txt"] : []), ...(tox === undefined ? [] : toxIncludes(tox))];
  const held = new Map<string, Buffer>();
  for (const path of candidates) { const bytes = held.has(path) ? undefined : await readRegular(folder, path); if (bytes !== undefined) held.set(path, bytes); }
  return held;
}

/**
 * The test tools the repository at `folder` declares, as steps for the Python stack its plan uses; undefined when it declares none (the plan is then exactly what it was). Reads only regular files of the checkout. Never throws.
 */
export async function testToolsOf(folder: string, stack: TestToolsStack): Promise<TestTools | undefined> {
  try {
    const pyproject = (await readRegular(folder, "pyproject.toml"))?.toString("utf8");
    const toxBytes = await readRegular(folder, "tox.ini");
    const tox = toxBytes?.toString("utf8");
    const held = await heldFiles(folder, stack, tox);
    const tests = await declaredTestDeps({ paths: [...held.keys()], pyproject, tox, read: (path) => Promise.resolve(held.get(path)?.toString("utf8")) });
    // Get ready installs requirements-dev.txt beside requirements.txt for pip; the reader does not list it (it names test files), so it is added here, once.
    const files = [...new Set([...tests.files.map((file) => file.path), ...(stack === "pip" && held.has("requirements-dev.txt") ? ["requirements-dev.txt"] : [])])].filter((path) => (stack !== "pip" || path !== "requirements.txt") && held.has(path));
    const { specs, flags, groups } = toolArguments(stack, tests);
    if (specs.length === 0 && files.length === 0 && flags === "") return undefined;
    const declared: Declared = { specs, files, flags, extraNames: [...tests.extras.map((name) => `extra ${name}`), ...groups.map((name) => `group ${name}`)] };
    const requirements = stack === "pip" ? (await readRegular(folder, "requirements.txt"))?.toString("utf8") : undefined;
    const { prefetch, install } = stepsOf(stack, declared, requirements !== undefined && plainRequirementsText(requirements) ? "requirements.txt" : undefined);
    const declaring = [...(tox !== undefined && (tests.specs.length > 0 || tests.files.length > 0) ? ["tox.ini"] : []), ...(flags !== "" || tests.groupSpecs.length > 0 ? ["pyproject.toml"] : []), ...files];
    const keyFiles: Array<{ path: string; bytes: Buffer }> = [...files.map((path) => ({ path, bytes: held.get(path)! })), ...(toxBytes !== undefined && declaring.includes("tox.ini") ? [{ path: "tox.ini", bytes: toxBytes }] : [])];
    const localLines = files.some((path) => hasLocalLine(held.get(path)!.toString("utf8")));
    return { where: declaring, prefetch, install, units: unitsOf(stack, declared), keyFiles, localLines };
  } catch {
    return undefined;
  }
}

// ---- one comparison's tools, by repository and label
//
// A tool is named by its repository folder and its label (`pytest`, `uv sync`, a requirements file path): two repositories of one task can declare the same label, and a failure in one must not be read as the other's. The OFFLINE step of a
// side decides whether a tool is installed there (it is the step that runs in the side's container); the prefetch only gives the reason (it had the network, so its words are the real ones).

/** A tool's key in a comparison. */
export const toolKey = (repoPath: string, label: string): string => `${repoPath}\u0000${label}`;
const labelOfKey = (key: string): string => key.slice(key.indexOf("\u0000") + 1);

/** The reasons a prefetch gave (its marked `label: why` lines), by key. */
export function prefetchReasonsOf(repoPath: string, lines: readonly string[]): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const failure of testToolFailuresOf(lines.map((line) => `${TEST_TOOLS_FAILED_MARK} ${line}`).join("\n"))) reasons.set(toolKey(repoPath, failure.label), failure.reason);
  return reasons;
}

/** What an offline step's stderr says could not be installed, added to `failed` (key to reason): the step decides THAT a tool failed; the reason is the prefetch's when it gave one. */
export function addOfflineFailures(repoPath: string, stderr: string, prefetchReasons: ReadonlyMap<string, string>, failed: Map<string, string>): void {
  for (const failure of testToolFailuresOf(stderr)) {
    const key = toolKey(repoPath, failure.label);
    if (!failed.has(key)) failed.set(key, prefetchReasons.get(key) ?? failure.reason);
  }
}

/** The first tool the two sides did not have alike: installed on one and not on the other, unless the other side does not declare it at all (the change added it: the guard run decides that). A failed step that no declared tool names is unknown, so it counts. */
export function toolsDifference(one: { declared: ReadonlySet<string>; failed: ReadonlySet<string> }, other: { declared: ReadonlySet<string>; failed: ReadonlySet<string> }): string | undefined {
  const key = [...new Set([...one.failed, ...other.failed])].find((tool) => one.failed.has(tool) !== other.failed.has(tool) && one.declared.has(tool) === other.declared.has(tool));
  return key === undefined ? undefined : labelOfKey(key);
}

/** The labels of one repository's failed tools (for its note), and every failure with the repository named when it is not the root (for the failure note). */
export const failedLabelsOf = (failed: ReadonlyMap<string, string>, repoPath: string): Set<string> => new Set([...failed.keys()].filter((key) => key.startsWith(`${repoPath}\u0000`)).map(labelOfKey));
export function failureWords(failed: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...failed].map(([key, reason]) => { const at = key.indexOf("\u0000"); const repo = key.slice(0, at); return [`${repo === "." ? "" : `${repo}: `}${key.slice(at + 1)}`, reason] as const; }));
}

/** The start of the round's note when a tool could not be installed (read back by the clean comparison to say why a runner is missing). */
export const TEST_TOOLS_FAILURE_PREFIX = "Rovara could not install all the declared test tools in the clean copy";

/** The tools a step's stderr says it could not install: `label` (the tool) and `reason` (the end of the tool's own words), in order, once each. */
export function testToolFailuresOf(stderr: string): Array<{ label: string; reason: string }> {
  const found = new Map<string, string>();
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(TEST_TOOLS_FAILED_MARK)) continue;
    const text = line.slice(TEST_TOOLS_FAILED_MARK.length).trim();
    const at = text.indexOf(": ");
    const label = (at < 0 ? text : text.slice(0, at)).trim().slice(0, 120);
    if (label !== "" && !found.has(label)) found.set(label, at < 0 ? "" : text.slice(at + 2).trim());
  }
  return [...found].map(([label, reason]) => ({ label, reason }));
}

/** The round's note for tools that could not be installed: each one with the real reason (redacted, the workspace folder named `<workspace>`, one line, bounded). Undefined when none failed. */
export function testToolsFailureNote(failures: ReadonlyMap<string, string>, root: string): string | undefined {
  if (failures.size === 0) return undefined;
  const said = [...failures].map(([label, reason]) => `${label}: ${reason === "" ? "no reason was printed" : reason}`).join("; ");
  const text = redactText(said.split(root).join("<workspace>")).replace(/\s+/gu, " ").trim().slice(0, 300);
  return `${TEST_TOOLS_FAILURE_PREFIX} (${text})`;
}

/**
 * The sentence the round's notes carry for the test tools that WERE put in the clean copy, written after the steps ran: only the units that did not fail, the requirements by name, a requirements file by its path, and (uv only) the extras
 * and groups the project asked for. Undefined when nothing was installed (then there is no note and no empty list).
 */
export function testToolsNote(info: TestToolsInfo, where: string, failed: ReadonlySet<string>): string | undefined {
  const installed = info.units.filter((unit) => !failed.has(unit.label));
  if (installed.length === 0) return undefined;
  const names = [...new Set(installed.map((unit) => unit.name).filter((name) => name !== ""))];
  const shown = `${names.slice(0, 6).join(", ")}${names.length > 6 ? ", ..." : ""}`;
  return `Rovara installed the test tools ${where === "." ? "this repository" : where} declares (${shown === "" ? "" : `${shown}; `}read from ${info.where.join(", ")}) in the clean copy, offline from the dependency store`;
}
