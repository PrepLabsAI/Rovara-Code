// C10 (proven-rate batch P, lane P5): Python setup installs the test dependencies the repository DECLARES (tox.ini deps, test extras, test requirements files, test dependency groups), so the test runner the recorded
// command uses is in the environment. A repository that declares none still gets its pytest command with the existing "not declared" note (Get ready then runs it once, and the row is not verified when it fails).
import { describe, expect, it } from "vitest";
import { EnvironmentSaveRequestSchema } from "@preplabsai/rovara-code-api";
import { boundedReader, lineProblem, scanRepository } from "@agentx/environment";
import { declaredTestDeps, plainRequirement, requirementArgs, toxDeps } from "../../packages/environment/src/scan/python-test-deps.js";

type Files = Record<string, string>;
const scan = (files: Files) => scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "c".repeat(40) });
const texts = (lines: ReadonlyArray<{ text: string }>): string[] => lines.map((line) => line.text);
const TEST_FILE = { "tests/test_a.py": "def test_a():\n    assert True\n" };

async function proposed(files: Files) {
  const result = await scan({ ...TEST_FILE, ...files });
  // Every line is one the Environment would accept from the scan, and the strict save request reads them.
  for (const line of [...result.install, ...result.checks]) expect("command" in lineProblem(line.text, "repo/svc", false), line.text).toBe(true);
  expect(EnvironmentSaveRequestSchema.safeParse({ expectedRevision: 0, install: result.install.map((line) => ({ text: line.text })), checks: [] }).success).toBe(true);
  return result;
}

describe("pytest declared only in tox.ini", () => {
  const tox = "[tox]\nenvlist = py312\n\n[testenv]\ndeps =\n    pytest>=7\n    pytest-cov  # coverage\n    {env:EXTRA}\n    py38: legacy-thing\ncommands = pytest {posargs}\n";
  it("makes the environment and installs those deps, with tox.ini as the source", async () => {
    const result = await proposed({ "tox.ini": tox, "setup.py": "from setuptools import setup\nsetup()\n" });
    expect(texts(result.install)).toEqual([
      "python3.12 -m venv .venv && .venv/bin/pip install -e .",
      ".venv/bin/pip install 'pytest>=7' pytest-cov",
    ]);
    expect(result.install.at(-1)?.source).toMatchObject({ kind: "scan", file: "tox.ini" });
    expect(texts(result.checks)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    expect(result.notes.join(" ")).not.toContain("pytest is not listed");
  });
  it("makes the environment itself when tox.ini is all there is", async () => {
    const result = await proposed({ "tox.ini": tox });
    expect(texts(result.install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install 'pytest>=7' pytest-cov"]);
  });
  it("with uv or poetry the same deps go through that tool", async () => {
    expect(texts((await proposed({ "tox.ini": tox, "pyproject.toml": "[project]\nname='x'\n", "uv.lock": "l" })).install)).toEqual(["uv sync", "uv pip install 'pytest>=7' pytest-cov"]);
    expect(texts((await proposed({ "tox.ini": tox, "pyproject.toml": "[tool.poetry]\nname='x'\n", "poetry.lock": "l" })).install)).toEqual(["poetry install", "poetry run pip install 'pytest>=7' pytest-cov"]);
  });
  it("a `-r` file named by tox.ini is installed when it exists, and only then", async () => {
    const withFile = "[testenv]\ndeps =\n    -r requirements-ci.txt\n    pytest\n";
    expect(texts((await proposed({ "tox.ini": withFile, "requirements-ci.txt": "pytest\n" })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -r requirements-ci.txt", ".venv/bin/pip install pytest"]);
    expect(texts((await proposed({ "tox.ini": withFile })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install pytest"]);
  });
});

describe("pytest declared in an extra, a group or a test requirements file", () => {
  it("a test extra is installed with the project (pip) or asked for by name (uv)", async () => {
    const toml = "[project]\nname='x'\n[project.optional-dependencies]\ndocs = ['sphinx']\ntest = [\n  'pytest>=7',\n  'pytest-cov[toml]',\n]\n";
    expect(texts((await proposed({ "pyproject.toml": toml })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -e '.[test]'"]);
    expect(texts((await proposed({ "pyproject.toml": toml, "uv.lock": "l" })).install)).toEqual(["uv sync --extra test"]);
    const result = await proposed({ "pyproject.toml": toml });
    expect(texts(result.checks)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    expect(result.notes.join(" ")).not.toContain("pytest is not listed");
  });
  it("`dev` is used only when there is no test-like extra", async () => {
    expect(texts((await proposed({ "pyproject.toml": "[project]\nname='x'\n[project.optional-dependencies]\ndev = ['pytest']\n" })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -e '.[dev]'"]);
    expect(texts((await proposed({ "pyproject.toml": "[project]\nname='x'\n[project.optional-dependencies]\ndev = ['black']\ntests = ['pytest']\n" })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -e '.[tests]'"]);
  });
  it("a dependency group is read as plain requirements for pip and asked for by name for uv (`dev` is uv's own default)", async () => {
    const toml = "[project]\nname='x'\n[dependency-groups]\ntest = ['pytest', 'coverage>=7', {include-group = 'lint'}]\ndev = ['pytest']\n";
    expect(texts((await proposed({ "pyproject.toml": toml })).install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -e .", ".venv/bin/pip install pytest 'coverage>=7'"]);
    expect(texts((await proposed({ "pyproject.toml": toml, "uv.lock": "l" })).install)).toEqual(["uv sync --group test"]);
  });
  it("a test requirements file is installed next to requirements.txt", async () => {
    const result = await proposed({ "requirements.txt": "flask\n", "requirements-test.txt": "pytest\n" });
    expect(texts(result.install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt", ".venv/bin/pip install -r requirements-test.txt"]);
    expect(result.install.at(-1)?.source).toMatchObject({ file: "requirements-test.txt" });
    expect(texts(result.checks)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
  });
  it("an optional Poetry group named test is asked for by name; a default group is not", async () => {
    const optional = "[tool.poetry]\nname='x'\n[tool.poetry.group.test]\noptional = true\n[tool.poetry.group.test.dependencies]\npytest = '*'\n";
    expect(texts((await proposed({ "pyproject.toml": optional, "poetry.lock": "l" })).install)).toEqual(["poetry install --with test"]);
    const plain = "[tool.poetry]\nname='x'\n[tool.poetry.group.test.dependencies]\npytest = '*'\n";
    expect(texts((await proposed({ "pyproject.toml": plain, "poetry.lock": "l" })).install)).toEqual(["poetry install"]);
  });
});

describe("pytest declared nowhere", () => {
  it("proposes no extra install line, keeps the pytest command, and says it may not run", async () => {
    const result = await proposed({ "requirements.txt": "flask\n" });
    expect(texts(result.install)).toEqual(["python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt"]);
    expect(texts(result.checks)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    expect(result.notes.join(" ")).toContain("pytest is not listed in the project's dependencies");
  });
  it("tests written with unittest keep Python's own runner", async () => {
    const result = await scan({ "requirements.txt": "flask\n", "tests/test_a.py": "import unittest\nclass A(unittest.TestCase):\n    def test_a(self):\n        pass\n" });
    expect(texts(result.checks)).toEqual([".venv/bin/python -m unittest discover -s tests"]);
  });
});

describe("what is read from the files is only ever a plain requirement", () => {
  it.each(["pytest", "pytest>=7", "pytest[extra]==7.*", "pytest-cov>=4,<5", "Django>=3.2.1"])("%s is plain", (spec) => expect(plainRequirement(spec)).toBe(spec));
  it.each(["git+https://example.com/x.git", "./local", "-e .", "pytest; python_version<'3.9'", "pytest>=7 --index-url http://x", "$(touch x)", "a b c", "pytest @ https://x/y.whl", "`id`"])("%s is left out", (spec) => expect(plainRequirement(spec)).toBeUndefined());
  it("an enormous line is refused fast, not read", () => {
    const started = Date.now();
    expect(plainRequirement(`pytest${" ".repeat(250_000)}x`)).toBeUndefined();
    expect(toxDeps(`[testenv]\ndeps =\n    pytest${" ".repeat(250_000)}x\n`, [])).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(plainRequirement(`${"a".repeat(201)}`)).toBeUndefined();
  });
  it("a requirement list is cut at the line limit and a repeat is dropped", () => {
    const many = Array.from({ length: 200 }, (_, index) => `package-number-${String(index)}>=1.0`);
    const args = requirementArgs([...many, "package-number-0>=1.0"]);
    expect(args.length).toBeLessThanOrEqual(900);
    expect(args.split(" ").length).toBeLessThanOrEqual(30);
    expect(args.split(" ").filter((word) => word === "'package-number-0>=1.0'")).toHaveLength(1);
  });
  it("tox deps and test files come out only for what is in the repository", async () => {
    expect(toxDeps("[testenv]\ndeps = pytest\n", [])).toMatchObject({ specs: ["pytest"] });
    expect(toxDeps("[testenv]\ndeps =\n    -r ../outside.txt\n", ["../outside.txt"])).toBeUndefined();
    expect(toxDeps("[testenv:lint]\ndeps = flake8\n", [])).toBeUndefined();
    const found = await declaredTestDeps({ paths: ["requirements/test.txt"], read: () => Promise.resolve("pytest==8\n") });
    expect(found.files.map((file) => file.path)).toEqual(["requirements/test.txt"]);
    expect(found.pytestAt).toEqual({ path: "requirements/test.txt", line: 1 });
  });
});
