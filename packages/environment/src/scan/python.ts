// Python: install into a virtual environment (uv and poetry when their lockfile is there), pytest with the report path the config already writes, ruff, flake8, mypy, bandit. The commands run through the
// environment's own tool prefix (`uv run`, `poetry run`, `.venv/bin/`), because a system Python is often externally managed and refuses a global pip install. Moved from the worker's env-detect/python.ts.
import { parseCommandLine } from "@agentx/contracts";
import { findLine } from "../reader.js";
import { declaredTestDeps, requirementArgs, type DeclaredTestDeps } from "./python-test-deps.js";
import type { BuildContext, BuildDetector } from "./types.js";

async function firstExisting(context: BuildContext, names: readonly string[]): Promise<{ path: string; text: string } | undefined> {
  for (const name of names) {
    if (!context.repo.paths.includes(name)) continue;
    const text = await context.repo.read(name);
    if (text !== undefined) return { path: name, text };
  }
  return undefined;
}

type Setup = NonNullable<Awaited<ReturnType<BuildDetector>>["setupCommands"]>;

/** The tool prefix of the environment the install lines make: `uv run ` with a uv lockfile, `poetry run ` with a poetry one, else the virtual environment's own `.venv/bin/`. */
export const pythonToolPrefix = (paths: readonly string[]): string => (paths.includes("uv.lock") ? "uv run " : paths.includes("poetry.lock") ? "poetry run " : ".venv/bin/");

/**
 * The install line(s) for what the repository has (uv, poetry, requirements, setup.py or the project itself), pushed onto `setup`, then the project's DECLARED test dependencies (tox.ini deps, a test extra or group, a test
 * requirements file: python-test-deps.ts), so the test runner is in the environment the recorded test command uses. Returns the tool prefix of the environment they make (`uv run `, `poetry run `, `.venv/bin/`).
 */
function pythonInstall(paths: readonly string[], pyproject: { path: string; text: string } | undefined, command: (line: string, timeoutSeconds: number) => ReturnType<typeof parseCommandLine>, setup: Setup, interpreter: string, tests: DeclaredTestDeps): string {
  const projectAt = pyproject !== undefined && /^\[(?:project|tool\.poetry)\]/mu.test(pyproject.text) ? { path: "pyproject.toml", line: findLine(pyproject.text, /^\[(?:project|tool\.poetry)\]/mu) ?? 1 } : undefined;
  const push: Push = (line, source) => { setup.push({ value: command(line, 900), source }); };
  const specsAt = tests.specsAt ?? { path: tests.groupSpecs.length > 0 ? "pyproject.toml" : "tox.ini", line: 1 };
  if (paths.includes("uv.lock")) uvInstall(push, tests, specsAt);
  else if (paths.includes("poetry.lock")) poetryInstall(push, tests, specsAt);
  else pipInstall({ push, paths, tests, specsAt, projectAt, venv: `${interpreter} -m venv .venv` });
  return pythonToolPrefix(paths);
}

type Source = { path: string; line: number };
type Push = (line: string, source: Source) => void;
const specLineOf = (tests: DeclaredTestDeps): string | undefined => (tests.specs.length === 0 ? undefined : requirementArgs(tests.specs));

/** uv: `uv sync` installs the `dev` group by itself; the test extras and the other test groups are asked for by name, then the test requirements files and specs. */
function uvInstall(push: Push, tests: DeclaredTestDeps, specsAt: Source): void {
  const flags = [...tests.extras.map((name) => ` --extra ${name}`), ...tests.groups.filter((name) => name !== "dev").map((name) => ` --group ${name}`)].join("");
  push(`uv sync${flags}`, { path: "uv.lock", line: 1 });
  for (const file of tests.files) push(`uv pip install -r ${file.path}`, { path: file.path, line: file.line });
  const specLine = specLineOf(tests);
  if (specLine !== undefined) push(`uv pip install ${specLine}`, specsAt);
}

/** Poetry: `poetry install` with the test groups, then the test requirements files and specs through its environment. */
function poetryInstall(push: Push, tests: DeclaredTestDeps, specsAt: Source): void {
  push(`poetry install${tests.groups.length === 0 ? "" : ` --with ${tests.groups.join(",")}`}`, { path: "poetry.lock", line: 1 });
  for (const file of tests.files) push(`poetry run pip install -r ${file.path}`, { path: file.path, line: file.line });
  const specLine = specLineOf(tests);
  if (specLine !== undefined) push(`poetry run pip install ${specLine}`, specsAt);
}

/**
 * pip into `.venv` (made with the first line): requirements, else the project itself, else a setup.py project when there are test dependencies to install beside it (a unittest project with a bare setup.py needs no environment: its tests
 * run with the system Python), then the test requirements files and specs. pip reads a test dependency group as plain requirements (its `--group` needs a newer pip than the image's).
 */
function pipInstall(input: { push: Push; paths: readonly string[]; tests: DeclaredTestDeps; specsAt: Source; projectAt: Source | undefined; venv: string }): void {
  const { push, paths, tests, specsAt, projectAt, venv } = input;
  const pipSpecLine = tests.specs.length + tests.groupSpecs.length === 0 ? undefined : requirementArgs([...tests.specs, ...tests.groupSpecs]);
  let made = false;
  // One `pip` line each; the virtual environment is made with the first of them.
  const pip: Push = (line, source) => { push(`${made ? "" : `${venv} && `}.venv/bin/pip install ${line}`, source); made = true; };
  const extras = tests.extras.length === 0 || projectAt === undefined ? "" : `'.[${tests.extras.join(",")}]'`;
  if (paths.includes("requirements.txt")) pipRequirements(pip, paths, extras, projectAt);
  else if (projectAt !== undefined) pip(`-e ${extras === "" ? "." : extras}`, projectAt);
  else if (paths.includes("setup.py") && (pipSpecLine !== undefined || tests.files.length > 0)) pip("-e .", { path: "setup.py", line: 1 });
  for (const file of tests.files) if (file.path !== "requirements.txt" && file.path !== "requirements-dev.txt") pip(`-r ${file.path}`, { path: file.path, line: file.line });
  if (pipSpecLine !== undefined) pip(pipSpecLine, specsAt);
}

/** requirements.txt, requirements-dev.txt beside it, and the project's test extras. */
function pipRequirements(pip: Push, paths: readonly string[], extras: string, projectAt: Source | undefined): void {
  pip("-r requirements.txt", { path: "requirements.txt", line: 1 });
  if (paths.includes("requirements-dev.txt")) pip("-r requirements-dev.txt", { path: "requirements-dev.txt", line: 1 });
  if (extras !== "" && projectAt !== undefined) pip(`-e ${extras}`, { ...projectAt });
}

/** Whether the test files are written with `unittest` (a `unittest.TestCase` class or an import of it), read from the first few. A file that cannot be read says nothing. */
async function usesUnittest(context: BuildContext, testFiles: readonly string[]): Promise<boolean> {
  for (const path of testFiles.slice(0, 5)) {
    const text = await context.repo.read(path);
    if (text !== undefined && /^\s*(?:import unittest\b|from unittest\b)|\bunittest\.TestCase\b/mu.test(text)) return true;
  }
  return false;
}

/**
 * `unittest discover` from the project root only walks into folders that are packages (`__init__.py`): tests in a plain `tests/` folder are never found ("Ran 0 tests", exit 5 on Python 3.12). When every test file sits under one
 * top folder that is not a package, discovery starts there (` -s tests`; the project root stays importable, since `python -m` puts the working folder on the path). Otherwise nothing is added.
 */
function unittestStartOf(paths: readonly string[], testFiles: readonly string[]): string {
  const tops = new Set(testFiles.map((path) => (path.includes("/") ? path.slice(0, path.indexOf("/")) : "")));
  const [top] = [...tops];
  return tops.size === 1 && top !== undefined && top !== "" && /^[A-Za-z0-9_.-]+$/u.test(top) && !paths.includes(`${top}/__init__.py`) ? ` -s ${top}` : "";
}

type Found = { setupCommands: Setup; checks: NonNullable<Awaited<ReturnType<BuildDetector>>["checks"]>; notes: string[] };
type CommandOf = (line: string, timeoutSeconds: number) => ReturnType<typeof parseCommandLine>;

/** The project's test check: Python's own runner for `unittest` tests when pytest is not declared, else pytest (with a note when it is not declared). */
async function pythonTestCheck(context: BuildContext, input: { found: Found; pytestAt: { path: string; line: number } | undefined; configs: ReadonlyArray<{ path: string; text: string }>; prefix: string; run: (tool: string, args: string[], timeoutSeconds: number) => ReturnType<typeof parseCommandLine>; command: CommandOf }): Promise<void> {
  const { found, pytestAt, configs, prefix, run, command } = input;
  const { repo } = context;
  const testFiles = repo.paths.filter((path) => /(?:^|\/)test_[^/]+\.py$/u.test(path));
  // pytest is DECLARED when a config section, a requirements line or any mention in the project's own config files names it. Test files alone do not install it: a project with `unittest` tests and no pytest has none in its environment.
  const pytestDeclared = pytestAt !== undefined || configs.some((config) => /\bpytest\b/u.test(config.text));
  const unittestStyle = !pytestDeclared && testFiles.length > 0 && await usesUnittest(context, testFiles);
  const looksTested = pytestAt !== undefined || testFiles.length > 0;
  if (looksTested && unittestStyle) {
    // Python's own runner, which every environment has. Proposed with the environment's own interpreter (or `python3` when no environment is made), so no package has to be installed to run it.
    found.checks.push({
      value: { id: "unit", label: "Unit tests (unittest)", kind: "test", command: command(`${found.setupCommands.length === 0 ? "python3" : `${prefix}python`} -m unittest discover${unittestStartOf(repo.paths, testFiles)}`, 1_800) },
      source: "detector:python",
    });
    found.notes.push("The tests are written with unittest and pytest is not declared, so the proposed command is `python -m unittest discover` (it prints no JUnit report, so test names and counts are read from its summary).");
  } else if (looksTested) {
    const text = configs.map((config) => config.text).join("\n");
    const junit = /--junit-?xml[= ]([A-Za-z0-9_./-]{1,200})/u.exec(text)?.[1];
    const coverage = /--cov-report[= ]xml:([A-Za-z0-9_./-]{1,200})/u.exec(text)?.[1] ?? (/--cov-report[= ]xml(?![:\w])/u.test(text) ? "coverage.xml" : undefined);
    const reportPath = junit ?? "reports/junit.xml";
    const args = ["-q", ...(junit === undefined ? [`--junitxml=${reportPath}`] : [])];
    found.checks.push({
      value: { id: "unit", label: "Unit tests (pytest)", kind: "test", command: run("pytest", args, 1_800), reportPath, ...(coverage === undefined ? {} : { coveragePath: coverage }), selectArgs: ["{tests}"] },
      source: pytestAt ?? "detector:python",
    });
    if (!pytestDeclared) found.notes.push("The test files are named like pytest tests, but pytest is not listed in the project's dependencies, so the proposed pytest command may fail where it is not installed. Add pytest to the project's dependencies, or give the project's own test command.");
    if (junit === undefined) found.notes.push("pytest does not write a JUnit report yet: the proposed command adds --junitxml so test names and counts can be shown.");
    if (coverage === undefined) found.notes.push("No XML coverage report is configured, so changed-line coverage will show as not measured.");
  }
}

/** `requires-python` bounds that leave 3.12 out and keep 3.11 (`<3.12`, `<=3.11`, `==3.11`, `~=3.11.0`), and a `.python-version` of 3.11. */
const NEEDS_311 = /^\s*requires-python\s*=\s*["'][^"'\n]{0,80}?(?:<\s*3\.12(?![\d.]*[1-9])|<=\s*3\.11(?!\d)|==\s*3\.11(?!\d)|~=\s*3\.11\.\d)/mu;
/**
 * The interpreter a virtual environment is made with: the image's own Python 3.12 (`python3` is Debian's 3.11, which a project written for 3.12 may not run on), unless the project's own files rule 3.12 out and name 3.11
 * (Debian's `python3.11`, which the image also has).
 */
function venvInterpreter(pyproject: string | undefined, pythonVersion: string | undefined): string {
  return /^\s*3\.11(?!\d)/u.test(pythonVersion ?? "") || NEEDS_311.test(pyproject ?? "") ? "python3.11" : "python3.12";
}

/** A Pipfile and nothing else that makes an environment (a uv or poetry lock, requirements.txt, a `[project]` or `[tool.poetry]` table). */
function pipfileOnly(paths: readonly string[], pyproject: { text: string } | undefined): boolean {
  return paths.includes("Pipfile") && !["uv.lock", "poetry.lock", "requirements.txt"].some((name) => paths.includes(name)) && !/^\[(?:project|tool\.poetry)\]/mu.test(pyproject?.text ?? "");
}

const hasPythonFiles = (paths: readonly string[]): boolean => paths.some((path) => path.endsWith(".py")) || ["pyproject.toml", "setup.py", "setup.cfg", "tox.ini", "pytest.ini", "requirements.txt", "Pipfile"].some((name) => paths.includes(name));

export const detectPythonBuild: BuildDetector = async (context) => {
  const { repo, cwd } = context;
  if (!hasPythonFiles(repo.paths)) return {};
  const found = { setupCommands: [] as NonNullable<Awaited<ReturnType<BuildDetector>>["setupCommands"]>, checks: [] as NonNullable<Awaited<ReturnType<BuildDetector>>["checks"]>, notes: [] as string[] };
  const command = (line: string, timeoutSeconds: number) => parseCommandLine(line, cwd, timeoutSeconds);
  const pyproject = await firstExisting(context, ["pyproject.toml"]);
  const pytestIni = await firstExisting(context, ["pytest.ini", "tox.ini", "setup.cfg"]);
  const configs = [pyproject, pytestIni].filter((item) => item !== undefined);
  const requirements = await firstExisting(context, ["requirements-dev.txt", "requirements.txt"]);

  // A Pipfile with nothing else to install from: pipenv is not in the image, so no install or Python command is proposed (they would run without the project's packages). Said plainly, never guessed.
  if (pipfileOnly(repo.paths, pyproject)) return { ...found, notes: ["A Pipfile was found, and pipenv projects are not supported yet: no install or test command is proposed. Add the install and test commands by hand, or add a requirements.txt."] };
  const tests = await declaredTestDeps({ paths: repo.paths, pyproject: pyproject?.text, tox: (await firstExisting(context, ["tox.ini"]))?.text, read: (path) => repo.read(path) });
  const prefix = pythonInstall(repo.paths, pyproject, command, found.setupCommands, venvInterpreter(pyproject?.text, (await firstExisting(context, [".python-version"]))?.text), tests);
  const run = (tool: string, args: string[], timeoutSeconds: number) => command(`${prefix}${tool}${args.length === 0 ? "" : ` ${args.join(" ")}`}`, timeoutSeconds);

  // pytest
  let pytestAt: { path: string; line: number } | undefined;
  for (const config of configs) {
    const line = findLine(config.text, /^\[(?:tool\.pytest\.ini_options|tool:pytest|pytest)\]/mu);
    if (line !== undefined) { pytestAt = { path: config.path, line }; break; }
  }
  if (pytestAt === undefined && requirements !== undefined) {
    const line = findLine(requirements.text, /^[ \t]*pytest(?:[<>=!~\s[]|$)/mu);
    if (line !== undefined) pytestAt = { path: requirements.path, line };
  }
  // pytest named only among the test dependencies Get ready installs (tox.ini deps, a test extra or group, a test requirements file) is declared too.
  pytestAt ??= tests.pytestAt;
  await pythonTestCheck(context, { found, pytestAt, configs, prefix, run, command });

  // linters and type checkers
  const toml = pyproject?.text ?? "";
  const ruff = findLine(toml, /^\[tool\.ruff/mu);
  if (ruff !== undefined || repo.paths.includes("ruff.toml") || repo.paths.includes(".ruff.toml")) found.checks.push({ value: { id: "lint", label: "Lint (ruff)", kind: "lint", command: run("ruff", ["check", "."], 600) }, source: ruff === undefined ? { path: repo.paths.includes("ruff.toml") ? "ruff.toml" : ".ruff.toml", line: 1 } : { path: "pyproject.toml", line: ruff } });
  else if (repo.paths.includes(".flake8") || /^\[flake8\]/mu.test(pytestIni?.text ?? "")) found.checks.push({ value: { id: "lint", label: "Lint (flake8)", kind: "lint", command: run("flake8", [], 600) }, source: repo.paths.includes(".flake8") ? { path: ".flake8", line: 1 } : { path: pytestIni?.path ?? "setup.cfg", line: findLine(pytestIni?.text ?? "", /^\[flake8\]/mu) ?? 1 } });
  const mypy = findLine(toml, /^\[tool\.mypy\]/mu);
  if (mypy !== undefined || repo.paths.includes("mypy.ini")) found.checks.push({ value: { id: "typecheck", label: "Type check (mypy)", kind: "typecheck", command: run("mypy", ["."], 600) }, source: mypy === undefined ? { path: "mypy.ini", line: 1 } : { path: "pyproject.toml", line: mypy } });
  const bandit = findLine(toml, /^\[tool\.bandit/mu);
  if (bandit !== undefined || repo.paths.includes(".bandit")) found.checks.push({ value: { id: "security", label: "Security scan (bandit)", kind: "security", command: run("bandit", ["-r", ".", "-f", "sarif", "-o", "reports/bandit.sarif"], 600), sarifPath: "reports/bandit.sarif" }, source: bandit === undefined ? { path: ".bandit", line: 1 } : { path: "pyproject.toml", line: bandit } });
  return found;
};
