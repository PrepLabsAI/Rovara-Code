// DEEP CHECK 1227, group F1: the clean copy installs the test tools a Python project DECLARES (tox.ini deps, test extras and groups, test requirements files), read by the reader Get ready uses; a tool declared nowhere is never guessed,
// and the steps are soft (a failure is one marked line, never a lost round), offline in the round, and part of the entry's key.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planDependencies } from "../../packages/worker/src/dependency-store.js";
import { TEST_TOOLS_FAILED_MARK, TEST_TOOLS_FAILURE_PREFIX, testToolsFailureOf, testToolsOf } from "../../packages/worker/src/dependency-test-tools.js";

const exec = promisify(execFile);
let base: string;
let checkout: string;
beforeEach(async () => { base = await realpath(await mkdtemp(join(tmpdir(), "agentx-testtools-"))); checkout = join(base, "checkout"); await mkdir(checkout, { recursive: true }); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });
const put = async (path: string, text: string): Promise<void> => { await mkdir(join(checkout, path, ".."), { recursive: true }); await writeFile(join(checkout, path), text); };
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
const plan = async (commit = "c".repeat(40)) => planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit });
const lines = (steps: ReadonlyArray<{ executable: string; args: readonly string[] }>): string[] => steps.map((step) => [step.executable, ...step.args].join(" "));
const shellOf = (step: { args: readonly string[] }): string => step.args.at(-1)!;

const PYPROJECT = '[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n\n[project]\nname = "mylib"\nversion = "0.1"\n';
const TOX = "[tox]\nenvlist = py3\n\n[testenv]\ndeps =\n    pytest\n    pytest-cov>=4\ncommands = pytest {posargs}\n";

describe("a pyproject-only project (the cachetools shape): tox.ini's deps are installed in the clean copy", () => {
  it("adds one soft uv pip step to the prefetch and an OFFLINE one to the round, a note, and tox.ini in the key", async () => {
    await put("pyproject.toml", PYPROJECT);
    const without = (await plan()).plans[0]!;
    await put("tox.ini", TOX);
    const result = await plan();
    const planned = result.plans[0]!;
    expect(planned.ecosystem).toBe("pyproject");
    // The recipe's own lines are exactly what they were; the tools come after, as soft steps.
    expect(lines(planned.prefetch.slice(0, 1))).toEqual(["uv sync"]);
    expect(lines(planned.install.slice(0, 1))).toEqual(["uv sync --offline"]);
    expect(planned.prefetch).toHaveLength(2);
    expect(shellOf(planned.prefetch[1]!)).toContain("uv pip install pytest 'pytest-cov>=4'");
    expect(shellOf(planned.prefetch[1]!)).not.toContain("--offline");
    expect(planned.install).toHaveLength(2);
    expect(shellOf(planned.install[1]!)).toContain("uv pip install --offline pytest 'pytest-cov>=4'");
    expect(planned.files.map((file) => file.path)).toContain("tox.ini");
    expect(planned.key).not.toBe(without.key);
    expect(result.notes.some((note) => note.startsWith("Rovara installed the test tools this repository declares (pytest, pytest-cov; read from tox.ini)"))).toBe(true);
    // A changed declaration is another entry.
    await put("tox.ini", TOX.replace("pytest-cov>=4", "pytest-cov>=5"));
    expect((await plan()).plans[0]!.key).not.toBe(planned.key);
  });

  it("a project that declares no test tool is planned exactly as before: no step, no note, the same key", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", "[tox]\nenvlist = py3\n\n[testenv]\ncommands = python -m unittest\n");
    const result = await plan();
    const planned = result.plans[0]!;
    expect(lines(planned.prefetch)).toEqual(["uv sync"]);
    expect(lines(planned.install)).toEqual(["uv sync --offline"]);
    expect(planned.files.map((file) => file.path)).not.toContain("tox.ini");
    expect(result.notes.some((note) => note.includes("test tools"))).toBe(false);
    // Test files that name pytest (a guess) install nothing: only a declaration does.
    await put("tests/test_a.py", "import pytest\n\ndef test_a():\n    assert True\n");
    expect(lines((await plan()).plans[0]!.prefetch)).toEqual(["uv sync"]);
  });

  it("lines that are not plain requirements (substitutions, factor-conditional lines, URLs, paths) are never put in an install line", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", "[testenv]\ndeps =\n    pytest\n    {[base]deps}\n    py38: legacy\n    git+https://example.test/x.git\n    ./local\n    evil; rm -rf /\ncommands = pytest\n");
    const tools = await testToolsOf(checkout, "pyproject");
    expect(shellOf(tools!.prefetch[0]!)).toContain("{ uv pip install pytest; }");
    expect(shellOf(tools!.prefetch[0]!)).not.toMatch(/legacy|git\+|local|evil|rm -rf/u);
  });
});

describe("uv with a lockfile, extras, groups and requirements files", () => {
  it("test extras and non-dev groups are asked for by name in a soft sync; dev (installed by uv) is not; --frozen stays", async () => {
    await put("pyproject.toml", `${PYPROJECT}\n[project.optional-dependencies]\ntest = ["pytest>=7"]\ndocs = ["sphinx"]\n\n[dependency-groups]\ndev = ["ruff"]\ntesting = ["pytest-xdist"]\n`);
    await put("uv.lock", "version = 1\n");
    const planned = (await plan()).plans[0]!;
    expect(planned.ecosystem).toBe("uv");
    expect(lines(planned.prefetch.slice(0, 1))).toEqual(["uv sync --frozen"]);
    expect(shellOf(planned.prefetch[1]!)).toContain("uv sync --frozen --extra test --group testing");
    expect(shellOf(planned.install[1]!)).toContain("uv sync --frozen --offline --extra test --group testing");
    expect(shellOf(planned.install[1]!)).not.toMatch(/docs|--group dev|ruff/u);
  });

  it("a test requirements file the repository holds, or tox.ini names with -r, is installed; one it does not hold is not", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("uv.lock", "version = 1\n");
    await put("requirements-test.txt", "pytest==8.0.0\nmock\n");
    await put("tox.ini", "[testenv]\ndeps =\n    -r extra/tests.txt\n    -r missing.txt\n    -r ../escape.txt\n");
    await put("extra/tests.txt", "pytest-mock\n");
    const planned = (await plan()).plans[0]!;
    const prefetch = lines(planned.prefetch).join("\n");
    expect(prefetch).toContain("uv pip install -r requirements-test.txt");
    expect(prefetch).toContain("uv pip install -r extra/tests.txt");
    expect(prefetch).not.toMatch(/missing\.txt|escape/u);
    expect(planned.files.map((file) => file.path)).toEqual(expect.arrayContaining(["requirements-test.txt", "extra/tests.txt", "tox.ini"]));
    // The file's bytes are in the key.
    const first = planned.key;
    await put("requirements-test.txt", "pytest==8.1.0\nmock\n");
    expect((await plan()).plans[0]!.key).not.toBe(first);
  });
});

describe("pip with requirements.txt", () => {
  it("downloads and installs the declared tools beside the wheels the recipe already keeps (no index in the round), and requirements-dev.txt as Get ready does", async () => {
    await put("requirements.txt", "flask==3.0.0\n");
    await put("requirements-dev.txt", "black\n");
    await put("tox.ini", TOX);
    const planned = (await plan()).plans[0]!;
    expect(planned.ecosystem).toBe("pip");
    expect(shellOf(planned.prefetch[1]!)).toContain("python3 -m pip download --disable-pip-version-check -d .agentx-cache/wheels -r requirements-dev.txt pytest 'pytest-cov>=4'");
    expect(shellOf(planned.install.at(-1)!)).toContain(".venv/bin/pip install --disable-pip-version-check --no-index --find-links .agentx-cache/wheels -r requirements-dev.txt pytest 'pytest-cov>=4'");
    expect(planned.shareable).toBe(true);
  });

  it("a requirements file with an option, an include or a URL makes the entry this commit's alone (never shared): the prefetch could run what it points at", async () => {
    await put("requirements.txt", "flask==3.0.0\n");
    await put("requirements-test.txt", "-r requirements.txt\npytest\n");
    const first = (await plan("1".repeat(40))).plans[0]!;
    const second = (await plan("2".repeat(40))).plans[0]!;
    expect(first.shareable).toBe(false);
    expect(first.key).not.toBe(second.key);
    // A file of plain requirements stays shared.
    await put("requirements-test.txt", "pytest\n# a comment\n");
    expect((await plan("1".repeat(40))).plans[0]!.key).toBe((await plan("2".repeat(40))).plans[0]!.key);
  });
});

describe("the steps are soft, offline in the round, and say what failed", () => {
  const withFakeUv = async (script: string): Promise<{ PATH: string }> => {
    const bin = join(base, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "uv"), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, "uv"), 0o755);
    return { PATH: `${bin}:${process.env.PATH ?? ""}` };
  };

  it("a step whose install fails exits 0 and prints one marked line with the end of the tool's own output; one that works prints nothing", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    const step = (await plan()).plans[0]!.install[1]!;
    const failing = await withFakeUv('echo "first line"; echo "error: No solution found for pytest-cov" >&2; exit 2');
    const bad = await exec(step.executable, [...step.args], { cwd: checkout, env: { ...process.env, ...failing } });
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain(TEST_TOOLS_FAILED_MARK);
    expect(bad.stderr).toContain("No solution found for pytest-cov");
    const ok = await withFakeUv("exit 0");
    const good = await exec(step.executable, [...step.args], { cwd: checkout, env: { ...process.env, ...ok } });
    expect(good.stderr).toBe("");
  });

  it("the round's note keeps the marked line, redacted, without the workspace folder, bounded; no marked line gives no note", () => {
    const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const note = testToolsFailureOf(`noise\n${TEST_TOOLS_FAILED_MARK} uv pip install: error: cannot reach ${SECRET} in /work/ws/.agentx-cache ${"x".repeat(900)}\n`, "/work/ws");
    expect(note?.startsWith(TEST_TOOLS_FAILURE_PREFIX)).toBe(true);
    expect(note).not.toContain(SECRET);
    expect(note).toContain("<workspace>/.agentx-cache");
    expect(note!.length).toBeLessThan(420);
    expect(testToolsFailureOf("all good\n", "/work/ws")).toBeUndefined();
  });

  it("Poetry and projects with no Python recipe are planned as before (their lines are not changed)", async () => {
    await put("pyproject.toml", `${PYPROJECT}\n[tool.poetry]\nname = "x"\n`);
    await put("poetry.lock", "# lock\n");
    await put("tox.ini", TOX);
    const planned = (await plan()).plans[0]!;
    expect(planned.ecosystem).toBe("poetry");
    expect(planned.prefetch).toHaveLength(1);
    expect(planned.install).toHaveLength(1);
  });
});
