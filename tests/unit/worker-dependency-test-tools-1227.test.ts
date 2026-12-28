// DEEP CHECK 1227, group F1: the clean copy installs the test tools a Python project DECLARES (tox.ini deps, test extras and groups, test requirements files), read by the reader Get ready uses; a tool declared nowhere is never guessed,
// and the steps are soft (a failure is one marked line, never a lost round), offline in the round, and part of the entry's key.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { containerPrefetch } from "../../packages/worker/src/dependency-prefetch.js";
import type { DependencyPlan } from "../../packages/worker/src/dependency-store.js";
import type { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { DEPENDENCY_MARKER, discardFlaggedDependencies, ensureDependencies, placeDependencies, planDependencies, storedDependencies, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { combinedNames, inRepository, installedNamesOf, normalisedName } from "../../packages/worker/src/installed-names.js";
import { addOfflineFailures, sharedRequirementsText, failedLabelsOf, failureWords, prefetchReasonsOf, toolKey, toolsDifference, TEST_TOOLS_FAILED_MARK, TEST_TOOLS_FAILURE_PREFIX, testToolFailuresOf, testToolsFailureNote, testToolsNote, testToolsOf } from "../../packages/worker/src/dependency-test-tools.js";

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


const toolsOf = async (stack: "uv" | "pyproject" | "pip" = "pyproject") => testToolsOf(checkout, stack);

describe("a pyproject-only project (the cachetools shape): tox.ini's deps are installed in the clean copy", () => {
  it("adds ONE soft script to the prefetch and one OFFLINE to the round, tox.ini in the key, and no note at plan time (the note is written after the steps)", async () => {
    await put("pyproject.toml", PYPROJECT);
    const without = (await plan()).plans[0]!;
    await put("tox.ini", TOX);
    const result = await plan();
    const planned = result.plans[0]!;
    expect(planned.ecosystem).toBe("pyproject");
    // The recipe's own lines are exactly what they were; the tools come after, as soft scripts.
    expect(lines(planned.prefetch.slice(0, 1))).toEqual(["uv sync"]);
    expect(lines(planned.install.slice(0, 1))).toEqual(["uv sync --offline"]);
    expect(planned.prefetch).toHaveLength(2);
    expect(planned.install).toHaveLength(2);
    const prefetch = shellOf(planned.prefetch[1]!);
    const install = shellOf(planned.install[1]!);
    expect(prefetch).toContain("uv pip freeze --exclude-editable");
    expect(prefetch).toContain("uv pip install -c .venv/rovara-test-tools-constraints.txt 'pytest' 'pytest-cov>=4'");
    expect(prefetch).not.toContain("--offline");
    expect(install).toContain("uv pip install --offline -c .venv/rovara-test-tools-constraints.txt 'pytest' 'pytest-cov>=4'");
    expect(planned.files.map((file) => file.path)).toContain("tox.ini");
    expect(planned.key).not.toBe(without.key);
    expect(planned.tools).toEqual({ where: ["tox.ini"], units: [{ label: "pytest", name: "pytest", kind: "spec" }, { label: "pytest-cov>=4", name: "pytest-cov", kind: "spec" }] });
    // Said at plan time would be said before anything is installed: only the manifest note is there.
    expect(result.notes.some((note) => note.includes("test tools"))).toBe(false);
    await put("tox.ini", TOX.replace("pytest-cov>=4", "pytest-cov>=5"));
    expect((await plan()).plans[0]!.key).not.toBe(planned.key);
  });

  it("a project that declares no test tool is planned exactly as before: no step, no tools, the same key", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", "[tox]\nenvlist = py3\n\n[testenv]\ncommands = python -m unittest\n");
    const planned = (await plan()).plans[0]!;
    expect(lines(planned.prefetch)).toEqual(["uv sync"]);
    expect(lines(planned.install)).toEqual(["uv sync --offline"]);
    expect(planned.files.map((file) => file.path)).not.toContain("tox.ini");
    expect(planned.tools).toBeUndefined();
    // Test files that name pytest (a guess) install nothing: only a declaration does.
    await put("tests/test_a.py", "import pytest\n\ndef test_a():\n    assert True\n");
    expect(lines((await plan()).plans[0]!.prefetch)).toEqual(["uv sync"]);
  });

  it("lines that are not plain requirements (substitutions, factor-conditional lines, URLs, paths, direct references) are never put in an install line", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", "[testenv]\ndeps =\n    pytest\n    {[base]deps}\n    py38: legacy\n    git+https://example.test/x.git\n    ./local\n    evil; rm -rf /\n    evil @ file:///tmp/x\n    evil@git+https://example.test/x.git\ncommands = pytest\n");
    const tools = await toolsOf();
    expect(tools?.units.map((unit) => unit.label)).toEqual(["pytest"]);
    expect(shellOf(tools!.prefetch[0]!)).not.toMatch(/legacy|git\+|local|evil|rm -rf|file:/u);
  });

  it("only regular files of the checkout are read: a tox.ini that is a link, and one over the size limit, declare nothing", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("elsewhere.ini", TOX);
    await symlink(join(checkout, "elsewhere.ini"), join(checkout, "tox.ini"));
    expect(await toolsOf()).toBeUndefined();
    await rm(join(checkout, "tox.ini"));
    await put("tox.ini", `${TOX}\n# ${"x".repeat(1_100_000)}\n`);
    expect(await toolsOf()).toBeUndefined();
    await rm(join(checkout, "tox.ini"));
    await put("requirements-test.txt", "pytest\n");
    await rm(join(checkout, "requirements-test.txt"));
    await put("real.txt", "pytest\n");
    await symlink(join(checkout, "real.txt"), join(checkout, "requirements-test.txt"));
    expect(await toolsOf()).toBeUndefined();
  });
});

describe("uv with a lockfile, extras, groups and requirements files", () => {
  it("test extras and non-dev groups are asked for by name; `dev` (installed by uv itself) is NEVER asked for; --frozen stays", async () => {
    await put("pyproject.toml", `${PYPROJECT}\n[project.optional-dependencies]\ntest = ["pytest>=7"]\ndocs = ["sphinx"]\n\n[dependency-groups]\ndev = ["ruff"]\ntesting = ["pytest-xdist"]\n`);
    await put("uv.lock", "version = 1\n");
    const planned = (await plan()).plans[0]!;
    expect(planned.ecosystem).toBe("uv");
    expect(lines(planned.prefetch.slice(0, 1))).toEqual(["uv sync --frozen"]);
    expect(shellOf(planned.prefetch[1]!)).toContain("uv sync --frozen --extra test --group testing");
    expect(shellOf(planned.install[1]!)).toContain("uv sync --frozen --offline --extra test --group testing");
    expect(shellOf(planned.prefetch[1]!) + shellOf(planned.install[1]!)).not.toMatch(/docs|--group dev|ruff/u);
    expect(planned.tools?.units).toEqual([{ label: "uv sync", name: "extra test, group testing", kind: "extras" }]);
    // A project whose only test group is `dev` asks for nothing: uv installs it with the project, on both sides.
    await put("pyproject.toml", `${PYPROJECT}\n[dependency-groups]\ndev = ["pytest"]\n`);
    expect((await plan()).plans[0]!.tools).toBeUndefined();
    expect(lines((await plan()).plans[0]!.prefetch)).toEqual(["uv sync --frozen"]);
  });

  it("a test requirements file the repository holds, or tox.ini names with -r, is installed; one it does not hold is not", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("uv.lock", "version = 1\n");
    await put("requirements-test.txt", "pytest==8.0.0\nmock\n");
    await put("tox.ini", "[testenv]\ndeps =\n    -r extra/tests.txt\n    -r missing.txt\n    -r ../escape.txt\n");
    await put("extra/tests.txt", "pytest-mock\n");
    const planned = (await plan()).plans[0]!;
    const prefetch = shellOf(planned.prefetch[1]!);
    expect(prefetch).toContain("-r 'requirements-test.txt'");
    expect(prefetch).toContain("-r 'extra/tests.txt'");
    expect(prefetch).not.toMatch(/missing\.txt|escape/u);
    expect(planned.files.map((file) => file.path)).toEqual(expect.arrayContaining(["requirements-test.txt", "extra/tests.txt", "tox.ini"]));
    const first = planned.key;
    await put("requirements-test.txt", "pytest==8.1.0\nmock\n");
    expect((await plan()).plans[0]!.key).not.toBe(first);
  });
});

describe("pip with requirements.txt", () => {
  it("downloads and installs the declared tools beside the wheels the recipe keeps (no index in the round), under constraints, and requirements-dev.txt as Get ready does", async () => {
    await put("requirements.txt", "flask==3.0.0\n");
    await put("requirements-dev.txt", "black\n");
    await put("tox.ini", TOX);
    const planned = (await plan()).plans[0]!;
    expect(planned.ecosystem).toBe("pip");
    const prefetch = shellOf(planned.prefetch[1]!);
    const install = shellOf(planned.install.at(-1)!);
    // The download is held to the project's own pinned versions (a plain requirements.txt is its constraints), the install to what the environment holds.
    expect(prefetch).toContain("python3 -m pip download --disable-pip-version-check -d .agentx-cache/wheels -c 'requirements.txt' -r 'requirements-dev.txt'");
    expect(prefetch).toContain("'pytest' 'pytest-cov>=4'");
    expect(install).toContain(".venv/bin/pip freeze --exclude-editable");
    expect(install).toContain(".venv/bin/pip install --disable-pip-version-check --no-index --find-links .agentx-cache/wheels -c .venv/rovara-test-tools-constraints.txt -r 'requirements-dev.txt'");
    expect(planned.shareable).toBe(true);
    // No extras and groups for pip: it is never asked for any, so the units name none.
    await put("pyproject.toml", `${PYPROJECT}\n[project.optional-dependencies]\ntest = ["pytest-xdist"]\n`);
    expect((await plan()).plans[0]!.tools?.units.map((unit) => unit.kind)).not.toContain("extras");
  });

  it("a requirements.txt that holds an option or an include is no constraint for the download", async () => {
    await put("requirements.txt", "-r base.txt\nflask==3.0.0\n");
    await put("tox.ini", TOX);
    expect(shellOf((await plan()).plans[0]!.prefetch[1]!)).not.toContain("-c 'requirements.txt'");
  });

  it("a requirements file with an option, an include, a URL or a DIRECT REFERENCE (any @) makes the entry this commit's alone; plain requirements stay shared", async () => {
    await put("requirements.txt", "flask==3.0.0\n");
    for (const line of ["-r requirements.txt", "evil @ file:///tmp/x", "evil@git+https://example.test/x.git", "evil @ https://example.test/x.whl", "-e ./local", "git+https://example.test/x.git"]) {
      await put("requirements-test.txt", `${line}\npytest\n`);
      const first = (await plan("1".repeat(40))).plans[0]!;
      const second = (await plan("2".repeat(40))).plans[0]!;
      expect(first.shareable, line).toBe(false);
      expect(first.key, line).not.toBe(second.key);
    }
    await put("requirements-test.txt", "pytest\n# a comment\n");
    expect((await plan("1".repeat(40))).plans[0]!.key).toBe((await plan("2".repeat(40))).plans[0]!.key);
  });

  it("the project's own requirements.txt is scoped the same way: a direct reference in it is this commit's alone (it was shared before)", async () => {
    for (const line of ["evil @ file:///tmp/x", "evil@git+https://example.test/x.git", "evil @ https://example.test/x.whl", "--index-url file:///tmp/index", "--extra-index-url http://mirror.example.test/simple", "--hash=sha256:aa -e ./vendor/evil", "--hash=sha256:aa -r base.txt", "vendor/evil", "${PWD}/vendor/evil", "-i https://user:pw@mirror.example.test/simple"]) {
      await put("requirements.txt", `flask==3.0.0\n${line}\n`);
      const first = (await plan("1".repeat(40))).plans[0]!;
      expect(first.shareable, line).toBe(false);
      expect(first.key, line).not.toBe((await plan("2".repeat(40))).plans[0]!.key);
    }
    await put("requirements.txt", "flask==3.0.0 ; python_version >= '3.9' \\\n    --hash=sha256:abcdef\nidna>=3 # fixed, see foo@bar and https://example.test\n");
    expect((await plan("1".repeat(40))).plans[0]!.key).toBe((await plan("2".repeat(40))).plans[0]!.key);
    // An ordinary https index option has the shared store back.
    await put("requirements.txt", "--index-url https://mirror.example.test/simple\nflask==3.0.0\n");
    expect((await plan("1".repeat(40))).plans[0]!.key).toBe((await plan("2".repeat(40))).plans[0]!.key);
    expect((await plan("1".repeat(40))).plans[0]!.shareable).toBe(true);
  });

  it("sharedRequirementsText: only plain requirements, hash-only lines, comments and https index options stay shared", () => {
    const own = [
      "-e .", "--editable x", "-r a.txt", "-c c.txt", "-f dir", "./a", "/a", "~/a", "file:///a", "https://x/y.whl", "git+https://x/y.git", "name @ file:///a", "name@git+https://x", "n @ https://x", "--index-url file:///x",
      "--index-url http://x/simple", "--extra-index-url https://u:p@x/simple", "--index-url https://x/${DIR}", "--trusted-host x", "--no-binary :all:", "  -Z", "flask==3.0 ; python_version > '3' https://x",
      // An option after a hash entry, a bare path, a variable path (the review's cases).
      "--hash=sha256:aa -e ./vendor/evil", "--hash=sha256:aa --hash=sha256:bb -r base.txt", "flask==1 --hash=sha256:aa -e ./vendor/evil", "vendor/evil", "${PWD}/vendor/evil", "vendor/evil.whl", "name==1 ; os_name == '$X'", "name==1 ; python_version > '3' @ x",
    ];
    for (const line of own) expect(sharedRequirementsText(line), line).toBe(false);
    const shared = [
      "flask==3.0.0", "idna>=3,<4", "pytest[testing]>=7", "numpy ; python_version >= '3.9'", "    --hash=sha256:abcdef", "--hash sha256:abcdef".replace("--hash sha256:abcdef", "# a comment"), "", "   ",
      "flask==3.0.0 --hash=sha256:abcdef --hash=sha256:012345 \\", "    --hash=sha256:abcdef --hash=sha256:012345", "flask==3.0.0 \\", "idna>=3 # fixed, see foo@bar and https://example.test",
      "--index-url https://pypi.example.test/simple", "--extra-index-url=https://pypi.example.test/simple", "-i https://pypi.example.test/simple", "flask==3.0.0 ; python_version >= '3.9' and (os_name == 'posix')",
    ];
    for (const line of shared) expect(sharedRequirementsText(line), line).toBe(true);
    // A name pip reads as a local archive, and a character that splits a line for pip (a form feed in a comment hides a line after it).
    for (const line of ["evil.tar.gz", "evil.whl", "evil.zip", "evil.tgz==1", "evil.zip[x]>=1", "evil.tar.bz2", "evil.egg"]) expect(sharedRequirementsText(line), line).toBe(false);
    for (const text of ["flask==1 # note\f-e ./vendor/evil\n", "flask==1\u000bvendor/evil\n", "flask==1 # x\u2028-e ./v\n", "flask==1 # x\u0085-e ./v\n", "flask==1\r-e ./v\n", "flask==1\u0000\n", "flask==1 # x\u001c-e ./v\n"]) expect(sharedRequirementsText(text), JSON.stringify(text)).toBe(false);
    for (const line of ["zipp==3.19", "pytest-gzip>=1", "tarfile-x==1", "whl-tools"]) expect(sharedRequirementsText(line), line).toBe(true);
    expect(sharedRequirementsText("flask==1\r\nidna==2\r\n")).toBe(true);
    // One own line makes the whole text the commit's own.
    expect(sharedRequirementsText("flask==1\nvendor/evil\nidna==2\n")).toBe(false);
    expect(sharedRequirementsText("flask==1\n--index-url https://x.test/simple\nidna==2 --hash=sha256:aa\n")).toBe(true);
  });
});

describe("the steps are soft, per tool, constrained, and say what failed", () => {
  /** A fake `uv`: logs its arguments, lists `idna==3.22` as installed, and cannot install any requirement that names `no-such` or `conflict`. */
  const withFakeUv = async (): Promise<{ env: NodeJS.ProcessEnv; log: () => Promise<string[]> }> => {
    const bin = join(base, "bin");
    await mkdir(bin, { recursive: true });
    const logFile = join(base, "uv.log");
    await writeFile(logFile, "");
    await writeFile(join(bin, "uv"), `#!/bin/sh\necho "$@" >> '${logFile}'\ncase "$*" in\n  "pip freeze"*) echo "idna==3.22"; exit 0;;\n  *no-such*) echo "error: No solution found: no-such-package-zzqq was not found in the package registry" >&2; exit 2;;\n  *conflict*) echo "Because idna==3.22 is locked and you require idna<3 your requirements are unsatisfiable" >&2; exit 1;;\nesac\nexit 0\n`);
    await chmod(join(bin, "uv"), 0o755);
    await mkdir(join(checkout, ".venv"), { recursive: true });
    return { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, log: async () => (await readFile(logFile, "utf8")).split("\n").filter((line) => line !== "") };
  };
  const runStep = async (step: { executable: string; args: readonly string[] }, env: NodeJS.ProcessEnv) => exec(step.executable, [...step.args], { cwd: checkout, env });

  it("the whole line is tried first; when it fails each tool is tried alone, and ONE marked line names each tool that cannot be installed, with the real reason", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", "[testenv]\ndeps =\n    pytest\n    no-such-package-zzqq>=99\n    pytest-cov\n    idna<3 conflict\ncommands = pytest\n");
    // `idna<3 conflict` is not a requirement and is not read; use the plain forms below.
    await put("tox.ini", "[testenv]\ndeps =\n    pytest\n    no-such-package-zzqq>=99\n    pytest-cov\n    conflict-pkg<3\ncommands = pytest\n");
    const step = (await plan()).plans[0]!.prefetch[1]!;
    const { env, log } = await withFakeUv();
    const result = await runStep(step, env);
    expect(result.stdout).toBe("");
    const failures = testToolFailuresOf(result.stderr);
    expect(failures.map((failure) => failure.label)).toEqual(["no-such-package-zzqq>=99", "conflict-pkg<3"]);
    expect(failures[0]!.reason).toContain("No solution found");
    expect(failures[1]!.reason).toContain("unsatisfiable");
    const calls = await log();
    // The installed packages are listed once, then the whole line, then (it failed) each tool alone: the ones that work are installed.
    expect(calls[0]).toBe("pip freeze --exclude-editable");
    expect(calls[1]).toContain("pip install -c .venv/rovara-test-tools-constraints.txt pytest no-such-package-zzqq>=99 pytest-cov conflict-pkg<3");
    expect(calls.slice(2)).toEqual([
      "pip install -c .venv/rovara-test-tools-constraints.txt pytest", "pip install -c .venv/rovara-test-tools-constraints.txt no-such-package-zzqq>=99",
      "pip install -c .venv/rovara-test-tools-constraints.txt pytest-cov", "pip install -c .venv/rovara-test-tools-constraints.txt conflict-pkg<3",
    ]);
    // The constraints are what was installed, so a tool cannot move a package the project's own install chose.
    expect(await readFile(join(checkout, ".venv/rovara-test-tools-constraints.txt"), "utf8")).toBe("idna==3.22\n");
  });

  it("a whole line that works is one install and no marked line; a single tool that fails is named once", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    const { env, log } = await withFakeUv();
    const good = await runStep((await plan()).plans[0]!.install[1]!, env);
    expect(good.stderr).toBe("");
    expect((await log()).filter((call) => call.startsWith("pip install"))).toHaveLength(1);
    await put("tox.ini", "[testenv]\ndeps =\n    no-such-package-zzqq\ncommands = pytest\n");
    const bad = await runStep((await plan()).plans[0]!.install[1]!, env);
    expect(testToolFailuresOf(bad.stderr).map((failure) => failure.label)).toEqual(["no-such-package-zzqq"]);
  });

  it("when the installed packages cannot be listed nothing is installed and one line says so (a tool is never put in without the constraints)", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    const bin = join(base, "bin2");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "uv"), `#!/bin/sh\necho "$@" >> '${join(base, "uv2.log")}'\n[ "$1 $2" = "pip freeze" ] && exit 3\nexit 0\n`);
    await chmod(join(bin, "uv"), 0o755);
    await mkdir(join(checkout, ".venv"), { recursive: true });
    const result = await runStep((await plan()).plans[0]!.prefetch[1]!, { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(testToolFailuresOf(result.stderr).map((failure) => failure.label)).toEqual(["the installed packages"]);
    expect((await readFile(join(base, "uv2.log"), "utf8")).includes("pip install")).toBe(false);
  });

  it("the extras and groups are one 'uv sync' unit: its failure is named by that label", async () => {
    await put("pyproject.toml", `${PYPROJECT}\n[project.optional-dependencies]\ntest = ["pytest>=7"]\n`);
    await put("uv.lock", "version = 1\n");
    const bin = join(base, "bin3");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "uv"), `#!/bin/sh\n[ "$1" = sync ] && { echo "error: the extra test is not declared" >&2; exit 2; }\n[ "$1 $2" = "pip freeze" ] && echo "idna==3.22"\nexit 0\n`);
    await chmod(join(bin, "uv"), 0o755);
    await mkdir(join(checkout, ".venv"), { recursive: true });
    const result = await runStep((await plan()).plans[0]!.prefetch[1]!, { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` });
    const failures = testToolFailuresOf(result.stderr);
    expect(failures.map((failure) => failure.label)).toEqual(["uv sync"]);
    expect(failures[0]!.reason).toContain("extra test is not declared");
  });
});

describe("the notes are written after the steps, for what was installed", () => {
  const SECRET = `ghp_${"a1B2c3D4e5".repeat(4)}`;
  const info = { where: ["tox.ini", "requirements-test.txt"], units: [{ label: "uv sync", name: "extra test", kind: "extras" as const }, { label: "requirements-test.txt", name: "requirements-test.txt", kind: "file" as const }, { label: "pytest", name: "pytest", kind: "spec" as const }, { label: "mock>=2", name: "mock", kind: "spec" as const }] };

  it("names only the units that did not fail, each once; none installed gives no note at all", () => {
    expect(testToolsNote(info, ".", new Set())).toBe("Rovara installed the test tools this repository declares (extra test, requirements-test.txt, pytest, mock; read from tox.ini, requirements-test.txt) in the clean copy, offline from the dependency store");
    expect(testToolsNote(info, "services/api", new Set(["pytest", "mock>=2"]))).toContain("declares (extra test, requirements-test.txt;");
    expect(testToolsNote(info, ".", new Set(["uv sync", "pytest", "mock>=2"]))).toContain("declares (requirements-test.txt;");
    expect(testToolsNote(info, ".", new Set(info.units.map((unit) => unit.label)))).toBeUndefined();
    expect(testToolsNote({ where: [], units: [] }, ".", new Set())).toBeUndefined();
  });

  it("never prints an empty list: a unit with no name to show leaves the parentheses out of the list", () => {
    const note = testToolsNote({ where: ["pyproject.toml"], units: [{ label: "uv sync", name: "", kind: "extras" }, { label: "pytest", name: "pytest", kind: "spec" }] }, ".", new Set(["pytest"]));
    expect(note).toBeDefined();
    expect(note).toContain("declares (read from pyproject.toml)");
    expect(note).not.toContain("(;");
  });

  it("the failure note carries each tool and its real reason, redacted, with the workspace folder named, bounded", () => {
    const note = testToolsFailureNote(new Map([["no-such-package-zzqq", `error: No solution found; token ${SECRET} in /work/ws/.venv/x`], ["idna<3", "unsatisfiable"]]), "/work/ws");
    expect(note?.startsWith(TEST_TOOLS_FAILURE_PREFIX)).toBe(true);
    expect(note).toContain("no-such-package-zzqq: error: No solution found");
    expect(note).toContain("idna<3: unsatisfiable");
    expect(note).not.toContain(SECRET);
    expect(note).toContain("<workspace>/.venv/x");
    expect(note!.length).toBeLessThanOrEqual(TEST_TOOLS_FAILURE_PREFIX.length + 305);
    expect(testToolsFailureNote(new Map(), "/work/ws")).toBeUndefined();
    expect(testToolsFailureNote(new Map([["x", ""]]), "/w")).toContain("x: no reason was printed");
  });

  it("the marked lines of a step's stderr are read once per tool, in order; other lines are not read", () => {
    const stderr = `noise\n${TEST_TOOLS_FAILED_MARK} a: first\nmore noise\n${TEST_TOOLS_FAILED_MARK} b: second: with colon\n${TEST_TOOLS_FAILED_MARK} a: again\n`;
    expect(testToolFailuresOf(stderr)).toEqual([{ label: "a", reason: "first" }, { label: "b", reason: "second: with colon" }]);
    expect(testToolFailuresOf("all good\n")).toEqual([]);
  });
});

describe("an entry whose prefetch could not install a declared tool is never stored for anyone else", () => {
  /** A prefetch that leaves data and says which tools it could not install. */
  const prefetchWith = (toolFailures: string[] | undefined): PrefetchRun & { runs: number } => {
    const made = { runs: 0 } as PrefetchRun & { runs: number };
    made.run = async () => {
      made.runs += 1;
      const root = await mkdtemp(join(base, "prefetch-"));
      await mkdir(join(root, ".agentx-cache/uv-cache"), { recursive: true });
      await writeFile(join(root, ".agentx-cache/uv-cache/data.txt"), "data");
      return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); }, ...(toolFailures === undefined ? {} : { toolFailures }) };
    };
    return made;
  };
  const options = { signal: new AbortController().signal, image: IMAGE };
  const store = (): string => join(base, "store");

  it("an entry with a failed tool is a LOCAL hit for one hour (the failures come back with it, nothing is downloaded again), never shared; after the hour the next round replaces it; a clean prefetch is stored as always", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    await mkdir(store(), { recursive: true });
    const planned = (await plan()).plans[0]!;
    const at = (minutes: number) => ({ ...options, now: () => new Date(Date.UTC(2026, 11, 28, 12, minutes)) });
    const flaky = prefetchWith(["no-such-package-zzqq: error: No solution found"]);
    expect(await ensureDependencies(store(), planned, flaky, at(0))).toEqual({ ok: true, hit: false, toolFailures: ["no-such-package-zzqq: error: No solution found"] });
    // Not shared: the project's saved copy and the cache fill read `storedDependencies` and never see it; the round that places it does.
    expect(await storedDependencies(store(), planned)).toBeUndefined();
    expect(await storedDependencies(store(), planned, { withToolFailures: true })).toBeDefined();
    const marker = JSON.parse(await readFile(join(store(), "deps", planned.key, DEPENDENCY_MARKER), "utf8")) as { toolFailures?: string[] };
    expect(marker.toolFailures).toEqual(["no-such-package-zzqq: error: No solution found"]);
    const roundRoot = join(base, "round");
    await mkdir(roundRoot, { recursive: true });
    await placeDependencies(store(), planned, roundRoot);
    expect(await readFile(join(roundRoot, ".agentx-cache/uv-cache/data.txt"), "utf8")).toBe("data");
    // A later round inside the hour: a hit, with the stored failures, and no prefetch (a dead tool does not make every round download everything again).
    const again = prefetchWith(["other: x"]);
    expect(await ensureDependencies(store(), planned, again, at(59))).toEqual({ ok: true, hit: true, toolFailures: ["no-such-package-zzqq: error: No solution found"] });
    expect(again.runs).toBe(0);
    // At the hour, and after it: not a hit; the prefetch runs again and replaces the entry.
    const afterHour = prefetchWith(undefined);
    expect(await ensureDependencies(store(), planned, afterHour, at(60))).toEqual({ ok: true, hit: false });
    expect(afterHour.runs).toBe(1);
    expect(await storedDependencies(store(), planned)).toBeDefined();
    const hit = prefetchWith(["x: y"]);
    expect(await ensureDependencies(store(), planned, hit, at(61))).toEqual({ ok: true, hit: true });
    expect(hit.runs).toBe(0);
  });

  it("discardFlaggedDependencies removes a flagged entry (so the next prefetch is a real one) and leaves a whole entry and an absent one alone", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    await mkdir(store(), { recursive: true });
    const planned = (await plan()).plans[0]!;
    expect(await discardFlaggedDependencies(store(), planned)).toBe(false);
    await ensureDependencies(store(), planned, prefetchWith(["a: b"]), options);
    expect(await storedDependencies(store(), planned, { withToolFailures: true })).toBeDefined();
    expect(await discardFlaggedDependencies(store(), planned)).toBe(true);
    expect(await storedDependencies(store(), planned, { withToolFailures: true })).toBeUndefined();
    const fresh = prefetchWith(undefined);
    expect(await ensureDependencies(store(), planned, fresh, options)).toEqual({ ok: true, hit: false });
    expect(fresh.runs).toBe(1);
    expect(await discardFlaggedDependencies(store(), planned)).toBe(false);
    expect(await storedDependencies(store(), planned)).toBeDefined();
  });

  it("a flagged entry whose clock is unreadable or in the future is not trusted: it is replaced", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    await mkdir(store(), { recursive: true });
    const planned = (await plan()).plans[0]!;
    await ensureDependencies(store(), planned, prefetchWith(["a: b"]), { ...options, now: () => new Date(Date.UTC(2026, 11, 28, 12, 30)) });
    const early = prefetchWith(undefined);
    expect(await ensureDependencies(store(), planned, early, { ...options, now: () => new Date(Date.UTC(2026, 11, 28, 11, 0)) })).toEqual({ ok: true, hit: false });
    expect(early.runs).toBe(1);
  });

  it("a second round that asks for the same key at the same time is told the same failures", async () => {
    await put("pyproject.toml", PYPROJECT);
    await put("tox.ini", TOX);
    await mkdir(store(), { recursive: true });
    const planned = (await plan()).plans[0]!;
    const flaky = prefetchWith(["a: b"]);
    const [one, two] = await Promise.all([ensureDependencies(store(), planned, flaky, options), ensureDependencies(store(), planned, flaky, options)]);
    expect(one).toMatchObject({ ok: true, toolFailures: ["a: b"] });
    expect(two).toMatchObject({ ok: true, toolFailures: ["a: b"] });
    expect(flaky.runs).toBe(1);
  });
});

describe("the trusted prefetch reports the tools its steps could not install", () => {
  const PLAN = { prefetch: [{ executable: "bash", args: ["-c", "uv sync"] }, { executable: "bash", args: ["-c", "tools"] }], words: "Python packages (pyproject)" } as unknown as DependencyPlan;
  async function ports(stderrs: string[]) {
    await writeFile(join(base, "side-marker"), "");
    const side = join(base, "side");
    await mkdir(side, { recursive: true });
    await writeFile(join(side, "pyproject.toml"), PYPROJECT);
    let call = 0;
    const sandbox = { runCommand: async () => ({ exitCode: 0, stdout: "", stderr: stderrs[call++] ?? "", timedOut: false }), dispose: async () => undefined } as unknown as TaskSandbox;
    return { sideRoot: side, scratch: async (prefix: string) => mkdtemp(join(base, prefix)), newSandbox: () => sandbox };
  }

  it("collects the marked lines of every step (the tool and why), at most ten, and nothing else; no marked line leaves the result as it was", async () => {
    const noisy = `warning: something\n${TEST_TOOLS_FAILED_MARK} a>=1: error: No solution found\n${TEST_TOOLS_FAILED_MARK} b: unsatisfiable\n`;
    const outcome = await containerPrefetch(await ports(["", noisy])).run(PLAN, new AbortController().signal);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) { expect(outcome.toolFailures).toEqual(["a>=1: error: No solution found", "b: unsatisfiable"]); await outcome.cleanup(); }
    const many = Array.from({ length: 30 }, (_value, index) => `${TEST_TOOLS_FAILED_MARK} t${index}: no`).join("\n");
    const capped = await containerPrefetch(await ports([many, ""])).run(PLAN, new AbortController().signal);
    if (capped.ok) { expect(capped.toolFailures).toHaveLength(10); await capped.cleanup(); }
    const clean = await containerPrefetch(await ports(["", ""])).run(PLAN, new AbortController().signal);
    expect(clean.ok).toBe(true);
    if (clean.ok) { expect("toolFailures" in clean).toBe(false); await clean.cleanup(); }
  });
});

describe("the tools of one comparison are named by repository and label; the offline step decides, the prefetch gives the reason", () => {
  const side = (declared: string[], failed: string[]) => ({ declared: new Set(declared), failed: new Set(failed) });

  it("a failure on one side only is a difference (both directions); a tool only one side declares is not (the guard run reads that); a step no declared tool names is unknown, so it counts", () => {
    const pytest = toolKey(".", "pytest-mock");
    expect(toolsDifference(side([pytest], [pytest]), side([pytest], []))).toBe("pytest-mock");
    expect(toolsDifference(side([pytest], []), side([pytest], [pytest]))).toBe("pytest-mock");
    expect(toolsDifference(side([pytest], [pytest]), side([pytest], [pytest]))).toBeUndefined();
    expect(toolsDifference(side([pytest], []), side([pytest], []))).toBeUndefined();
    // The change added the tool: the other side does not declare it at all.
    expect(toolsDifference(side([pytest], [pytest]), side([], []))).toBeUndefined();
    expect(toolsDifference(side([], []), side([pytest], [pytest]))).toBeUndefined();
    // Unknown step (no side declares it): one side only is a difference, in both directions.
    const unknown = toolKey(".", "uv pip install");
    expect(toolsDifference(side([pytest], [unknown]), side([pytest], []))).toBe("uv pip install");
    expect(toolsDifference(side([pytest], []), side([pytest], [unknown]))).toBe("uv pip install");
    // The same label in two repositories is two tools: a failure in one repository is not the other's.
    expect(toolsDifference(side([toolKey("a", "pytest"), toolKey("b", "pytest")], [toolKey("a", "pytest")]), side([toolKey("a", "pytest"), toolKey("b", "pytest")], [toolKey("b", "pytest")]))).toBe("pytest");
    expect(failedLabelsOf(new Map([[toolKey("a", "pytest"), "x"], [toolKey("b", "mock"), "y"]]), "a")).toEqual(new Set(["pytest"]));
    expect([...failureWords(new Map([[toolKey(".", "pytest"), "x"], [toolKey("svc/api", "mock"), "y"]])).keys()]).toEqual(["pytest", "svc/api: mock"]);
  });

  it("the prefetch's marked lines are carried by key and are only reasons: a tool counts as failed only when the offline step says so, with the prefetch's words", () => {
    const reasons = prefetchReasonsOf("svc", ["pytest-mock: error: No solution found", "freezegun: gone"]);
    expect([...reasons]).toEqual([[toolKey("svc", "pytest-mock"), "error: No solution found"], [toolKey("svc", "freezegun"), "gone"]]);
    const failed = new Map<string, string>();
    // The offline step names only pytest-mock (words "network was disabled") and a tool the prefetch did not name.
    addOfflineFailures("svc", `${TEST_TOOLS_FAILED_MARK} pytest-mock: network was disabled\n${TEST_TOOLS_FAILED_MARK} other: offline reason\n`, reasons, failed);
    expect([...failed]).toEqual([[toolKey("svc", "pytest-mock"), "error: No solution found"], [toolKey("svc", "other"), "offline reason"]]);
    // freezegun failed in the prefetch only: the offline step installed it, so it is not a failure of this side.
    expect(failed.has(toolKey("svc", "freezegun"))).toBe(false);
    // The same label of another repository is not touched.
    expect(failed.has(toolKey(".", "pytest-mock"))).toBe(false);
  });
});

describe("every Python stack lists what it installed, and names the environment it lists", () => {
  const lock = (name: string, text = "# lock\n"): Promise<void> => put(name, text);
  it("uv, pyproject, Poetry and pip each carry a list command that reads the project's own .venv; other stacks carry none", async () => {
    const cases: Array<[string, () => Promise<void>, string]> = [
      ["pyproject", async () => { await put("pyproject.toml", PYPROJECT); }, "uv pip list --python .venv/bin/python --offline --format json"],
      ["uv", async () => { await put("pyproject.toml", PYPROJECT); await lock("uv.lock"); }, "uv pip list --python .venv/bin/python --offline --format json"],
      ["poetry", async () => { await put("pyproject.toml", PYPROJECT); await lock("poetry.lock"); }, "uv pip list --python .venv/bin/python --offline --format json"],
      ["pip", async () => { await put("requirements.txt", "flask==3.0.0\n"); }, ".venv/bin/pip list --disable-pip-version-check --format json"],
    ];
    for (const [ecosystem, make, command] of cases) {
      await rm(checkout, { recursive: true, force: true });
      await mkdir(checkout, { recursive: true });
      await make();
      const planned = (await plan()).plans.find((one) => one.ecosystem === ecosystem);
      expect(planned, ecosystem).toBeDefined();
      expect(planned!.freeze?.args.join(" ").includes(`pwd -P; ${command}`), ecosystem).toBe(true);
    }
    await rm(checkout, { recursive: true, force: true });
    await mkdir(checkout, { recursive: true });
    await put("package.json", '{ "name": "x" }\n');
    expect((await plan()).plans.every((one) => one.freeze === undefined)).toBe(true);
  });

  it("the guard run's scope: Python entries are its own (both commits), another stack's is as it was", async () => {
    await put("pyproject.toml", PYPROJECT);
    const own = (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit: "a".repeat(40) })).plans[0]!;
    const guard = (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit: "a".repeat(40), pythonScope: `${"a".repeat(40)}+${"b".repeat(40)}` })).plans[0]!;
    expect(guard.key).not.toBe(own.key);
    await rm(checkout, { recursive: true, force: true });
    await mkdir(checkout, { recursive: true });
    // A stack whose entries are one commit's alone (Bundler) keeps the commit's own scope: the guard's scope is for the Python stacks only.
    await put("Gemfile", "source 'https://rubygems.org'\n");
    await put("Gemfile.lock", "GEM\n  specs:\n\nDEPENDENCIES\n");
    const ruby = (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit: "a".repeat(40) })).plans.find((one) => one.ecosystem === "bundler")!;
    const rubyGuard = (await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE, commit: "a".repeat(40), pythonScope: "x" })).plans.find((one) => one.ecosystem === "bundler")!;
    expect(ruby).toBeDefined();
    expect(rubyGuard.key).toBe(ruby.key);
  });
});

describe("installed names: what a side really has, read from its own environment", () => {
  const out = (folder: string, list: unknown): string => `${folder}\n${JSON.stringify(list)}`;

  it("normalises names, leaves the project's own editable install out (a rename is no difference) and keeps any other editable", () => {
    const text = out("/ws/repo", [{ name: "My_Project", version: "1", editable_project_location: "/ws/repo" }, { name: "Foo.Bar_baz", version: "1" }, { name: "evil", version: "0", editable_project_location: "/ws/repo/vendor/evil" }, { name: "PyTest", version: "8" }]);
    expect(installedNamesOf(text)).toMatchObject({ state: "read", names: ["evil", "foo-bar-baz", "pytest"] });
    expect(installedNamesOf(out("/ws/repo/", [{ name: "x", editable_project_location: "/ws/repo" }]))).toMatchObject({ state: "read", names: [] });
    expect(normalisedName("A__b..C--d")).toBe("a-b-c-d");
  });

  it("keeps name==version, and ties every entry to its repository (one repository's packages never stand for another's)", () => {
    const text = out("/ws/repo", [{ name: "Foo_bar", version: "1.2" }, { name: "pytest", version: "8.0" }]);
    expect(installedNamesOf(text)).toEqual({ state: "read", names: ["foo-bar", "pytest"], versions: ["foo-bar==1.2", "pytest==8.0"] });
    const one = inRepository(installedNamesOf(text), "svc/a");
    expect(one).toEqual({ state: "read", names: ["svc/a\u0000foo-bar", "svc/a\u0000pytest"], versions: ["svc/a\u0000foo-bar==1.2", "svc/a\u0000pytest==8.0"] });
    // A tool one repository lacks is not hidden by the same name in the other.
    const both = combinedNames([one, inRepository({ state: "read", names: ["pytest", "freezegun"] }, "svc/b")]);
    expect(both).toMatchObject({ state: "read", names: ["svc/a\u0000foo-bar", "svc/a\u0000pytest", "svc/b\u0000freezegun", "svc/b\u0000pytest"] });
    expect(inRepository({ state: "unreadable" }, "x")).toEqual({ state: "unreadable" });
  });

  it("anything it cannot read is unreadable, never an empty list", () => {
    for (const text of ["", "no newline", "/ws\nnot json", "/ws\n{}", "\n[]", out("/ws", [{ version: "1" }]), out("/ws", [{ name: 3 }]), out("/ws", [null])]) expect(installedNamesOf(text), text).toEqual({ state: "unreadable" });
    expect(installedNamesOf(out("/ws", []))).toMatchObject({ state: "read", names: [] });
  });

  it("several lists are one list of every name, and one that cannot be read makes the whole unreadable", () => {
    expect(combinedNames([{ state: "read", names: ["b", "a"] }, { state: "read", names: ["c", "a"] }])).toEqual({ state: "read", names: ["a", "b", "c"] });
    expect(combinedNames([{ state: "read", names: ["a"] }, { state: "unreadable" }])).toEqual({ state: "unreadable" });
    expect(combinedNames([])).toEqual({ state: "read", names: [], versions: [] });
  });
});
