// DEEP CHECK 1227: the clean copy installs the declared test tools, and a test counts as failed before only when both sides had the same tools. The cases of the independent review (A to L) as permanent tests with NO NETWORK:
// a folder of tiny local wheels (`tests/support/fake-python-wheels-1227.ts`) and a real `uv` that can read nothing else (`UV_CONFIG_FILE` with `no-index`). The real round (`createProofRound`) and the real comparison (`cleanBuildProof`) run
// over real git checkouts; only the container is a plain process in a temp folder. Skipped when `uv` or `python3` is not on this machine (the same readings are tested without them in `proof/fails-without-change.test.ts` and the unit files).
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { homeCacheEnvironment } from "../../packages/worker/src/home-cache.js";
import { dependencyStoreFolder } from "../../packages/worker/src/dependency-store.js";
import { createProofRound } from "../../packages/worker/src/proof-round.js";
import { BUILD_FILES_ALONE_NOTE, cleanBuildProof } from "../../packages/worker/src/verification/clean-build-proof.js";
import { writeFakeWheels } from "../support/fake-python-wheels-1227.js";
import { passedEntry } from "../support/test-proof-fixture.js";

const exec = promisify(execFile);
const onCi = process.env["CI"] === "true";
const which = async (program: string): Promise<string | undefined> => (await exec("which", [program]).catch(() => ({ stdout: "" }))).stdout.trim() || undefined;
let uvPath: string | undefined;
let pythonPath: string | undefined;
let pipOk = false;
let base: string;
let wheels: string;
let uvConfig: string;
let emptyUvConfig: string;
let driftVersionConfig: string;
let driftNameConfig: string;

beforeAll(async () => {
  uvPath = await which("uv");
  pythonPath = await which("python3");
  pipOk = pythonPath !== undefined && (await exec("python3", ["-m", "pip", "--version"]).then(() => true, () => false));
  const uvPythonFound = uvPath !== undefined && (await exec("uv", ["python", "find"]).then(() => true, () => false));
  if (!uvPythonFound) uvPath = undefined;
  base = await realpath(await mkdtemp(join(tmpdir(), "ccflow-")));
  wheels = join(base, "wheels");
  uvConfig = join(base, "uv.toml");
  if (uvPath === undefined || pythonPath === undefined) return;
  await writeFakeWheels(wheels);
  await writeFile(uvConfig, `no-index = true\nfind-links = ["${wheels}"]\n`);
  emptyUvConfig = join(base, "empty-uv.toml");
  await writeFile(emptyUvConfig, "\n");
  // Two later states of the index (deep check 1227, drift): a newer idna, and a newer idna that needs one more package. The original commit's entry keeps what the first round fetched; a candidate resolves afresh.
  await writeFakeWheels(join(base, "wheels-newer"), [{ name: "idna", version: "3.30", files: { "idna/__init__.py": "__version__ = '3.30'\n" } }]);
  await writeFakeWheels(join(base, "wheels-newer-name"), [{ name: "idna", version: "3.31", files: { "idna/__init__.py": "__version__ = '3.31'\n" }, requires: ["extra-lib"] }, { name: "extra-lib", version: "1.0", files: { "extra_lib.py": "" } }]);
  driftVersionConfig = join(base, "uv-newer.toml");
  driftNameConfig = join(base, "uv-newer-name.toml");
  await writeFile(driftVersionConfig, `no-index = true\nfind-links = ["${wheels}", "${join(base, "wheels-newer")}"]\n`);
  await writeFile(driftNameConfig, `no-index = true\nfind-links = ["${wheels}", "${join(base, "wheels-newer-name")}"]\n`);
}, 120_000);
afterAll(async () => { await rm(base, { recursive: true, force: true }); });

const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();
const put = async (root: string, files: Record<string, string>): Promise<void> => { for (const [path, text] of Object.entries(files)) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); } };

interface Sandboxed { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }
type Command = { executable: string; args: string[]; cwd: string; env?: Record<string, string> };
/** Wraps the real run of a command in a side's container: it may change the command before it runs and the result after (a test seam for a tool that cannot be installed on one side only). */
type Around = (command: Command, root: string, actual: (command: Command) => Promise<Sandboxed>) => Promise<Sandboxed>;

/** A sandbox that is a plain process in the side's folder: real `uv`, real `python3`, no network (uv reads only the wheel folder; pip too). */
function processSandbox(root: string, around: Around | undefined, log: string[]) {
  return {
    name: "s", start: async () => undefined, dispose: async () => undefined, quarantine: async () => undefined, stopAllProcesses: async () => true, bashOperations: () => ({}),
    runCommand: (command: Command): Promise<Sandboxed> => (around === undefined ? actual(command) : around(command, root, actual)),
  };
  function actual(command: Command): Promise<Sandboxed> {
    return new Promise<Sandboxed>((done) => {
      const env: Record<string, string> = {
        PATH: `${dirname(uvPath ?? "/usr/bin/uv")}:${dirname(pythonPath ?? "/usr/bin/python3")}:/usr/bin:/bin`, HOME: join(root, "..", "home"), UV_CONFIG_FILE: uvConfig, UV_PYTHON_DOWNLOADS: "never",
        PIP_NO_INDEX: "1", PIP_FIND_LINKS: wheels, ...homeCacheEnvironment(root), ...(command.env ?? {}),
      };
      const child = spawn(command.executable, command.args, { cwd: resolve(root, command.cwd), env });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", (error) => done({ exitCode: 127, stdout, stderr: String(error), timedOut: false }));
      child.on("close", (code) => { const full = [command.executable, ...command.args].join(" "); log.push(`${/\buv\b/u.test(full) && !full.includes("--offline") ? "ONLINE " : ""}${full.slice(0, 120)} -> ${String(code)}`); done({ exitCode: code, stdout, stderr, timedOut: false }); });
    });
  }
}

/** The offline steps (the installs and the list) see ONLY what the side's entry holds: not the test's folder of wheels, which would hide an entry that lacks a package (a real offline sandbox has no other source). */
const onlyTheEntry: Around = (command, _root, actual) => {
  const text = [command.executable, ...command.args].join(" ");
  const offline = text.includes("--offline") || (text.includes(".venv/bin/pip") && text.includes("--no-index"));
  return actual(offline ? { ...command, env: { ...command.env, PIP_FIND_LINKS: "", UV_CONFIG_FILE: emptyUvConfig } } : command);
};

interface Outcome { /** How many entries the round left in the dependency store. */ stored?: number; /** How many steps of the prefetch (uv, with the network) ran in each round. */ online: number[]; kind: string; reason?: string; items: Array<{ verdict: string; reason?: string; test?: string }>; notes: string[]; runnerMissing?: string; runs: Array<[string, string, number | null | undefined]> }

/** One case: a committed start, a committed change on top, and the check the project runs; the clean comparison the build step makes. */
async function go(start: Record<string, string>, change: Record<string, string>, cmd: string[], around?: Around, rounds = 1, between?: () => void): Promise<Outcome> {
  const root = await realpath(await mkdtemp(join(base, "case-")));
  const ws = join(root, "ws");
  await mkdir(ws);
  const log: string[] = [];
  try {
    await git(ws, "init", "-q");
    await put(ws, start); await git(ws, "add", "-A"); await git(ws, "commit", "-qm", "b");
    const baseCommit = await git(ws, "rev-parse", "HEAD");
    await put(ws, change); await git(ws, "add", "-A"); await git(ws, "commit", "-qm", "c");
    let candidateCommit = await git(ws, "rev-parse", "HEAD");
    let tree = await git(ws, "rev-parse", "HEAD^{tree}");
    const make = () => createProofRound({
      rootPath: ws, repositories: [{ repositoryId: "app", directory: ws, path: ".", baseCommit, candidateCommit, candidateTree: tree }], image: `img@sha256:${"a".repeat(64)}`, dependencyRoot: join(root, "deps"),
      scratch: (prefix) => mkdtemp(join(root, prefix)), newSandbox: ((sideRoot: string) => processSandbox(sideRoot, around, log)) as never,
    });
    const online: number[] = [];
    let outcome: Awaited<ReturnType<typeof cleanBuildProof>> | undefined;
    for (let round = 0; round < rounds; round += 1) {
      log.length = 0;
      // A second round on the SAME original commit with another candidate (a note file added): the original's entry is kept, the candidate resolves afresh (`between` moves the index to a later state).
      if (round > 0 && between !== undefined) {
        between();
        await put(ws, { "NOTES.md": "note\n" }); await git(ws, "add", "-A"); await git(ws, "commit", "-qm", "n");
        candidateCommit = await git(ws, "rev-parse", "HEAD"); tree = await git(ws, "rev-parse", "HEAD^{tree}");
      }
      outcome = await cleanBuildProof({
        makeRound: () => ({ round: make() }), plan: { source: "project", readiness: [{ cwd: ".", executable: cmd[0]!, args: cmd.slice(1), timeoutSeconds: 120 }], projectBefore: ["unknown"] }, entries: [passedEntry("readiness:0", cmd.join(" "))],
        repositories: [{ repositoryId: "app", directory: ws, startCommit: baseCommit, candidateTreeSha: tree }], candidate: [{ repositoryId: "app", commitSha: candidateCommit, treeSha: tree }], candidateDigest: "a".repeat(64), rootPath: ws,
        signal: new AbortController().signal, budgetMs: 300_000,
      });
      online.push(log.filter((line) => line.startsWith("ONLINE ")).length);
    }
    const out = outcome as unknown as { kind: string; reason?: string; proof?: { items: Outcome["items"]; originalRuns?: Array<{ side: string; after: string; exitCode?: number | null }> }; notes?: string[]; runnerMissing?: string };
    const stored = (await readdir(dirname(dependencyStoreFolder(join(root, "deps"), "x"))).catch(() => [])).filter((name) => /^[0-9a-f]{32}$/u.test(name)).length;
    return { stored, online, kind: out.kind, ...(out.reason === undefined ? {} : { reason: out.reason }), items: out.proof?.items ?? [], notes: out.notes ?? [], ...(out.runnerMissing === undefined ? {} : { runnerMissing: out.runnerMissing }), runs: (out.proof?.originalRuns ?? []).map((run) => [run.side, run.after, run.exitCode]) };
  } finally { await rm(root, { recursive: true, force: true }); }
}

// ---- the project of every case: a library with its own dependency (idna), one old test, and the change that fixes `f`.
const PY = (extra = ""): string => `[project]\nname = "mylib"\nversion = "0.1"\nrequires-python = ">=3.10"\ndependencies = ["idna>=3"]\n${extra}\n[tool.uv]\npackage = false\n`;
const TOX = (more = "", head = "pytest\n"): string => `[testenv]\ndeps =\n${head.split("\n").filter((line) => line !== "").map((line) => `    ${line}\n`).join("")}${more}commands = pytest\n`;
const OLD = "def f():\n    return 1\n\ndef g():\n    return 5\n", NEW = "def f():\n    return 2\n\ndef g():\n    return 5\n";
const T0 = "import idna\nfrom mylib import g\n\ndef test_g():\n    assert g() == 5\n\ndef test_idna():\n    assert idna.__version__.startswith('3')\n";
const start = (over: Record<string, string> = {}): Record<string, string> => ({ ".gitignore": ".venv/\n.agentx-*\n__pycache__/\nuv.lock\n", "pyproject.toml": PY(), "src/mylib/__init__.py": OLD, "tests/test_old.py": T0, ...over });
const FIX = { "src/mylib/__init__.py": NEW };
const REAL = "from mylib import f\n\ndef test_f():\n    assert f() == 2\n";
const MOCKER = "import mylib\n\ndef test_g_mocked(mocker):\n    assert mylib.g() == 5\n";
const FREEZE = "import freezegun\nfrom mylib import g\n\ndef test_g_frozen():\n    assert g() == 5\n";
const LAZY = "from mylib import g\n\ndef test_g_frozen():\n    import freezegun\n    assert g() == 5\n";
const PYTEST_M = ["python", "-m", "pytest", "-q"];
const only = (outcome: Outcome): { kind: string; verdict: string | undefined; reason: string | undefined } => ({ kind: outcome.kind, verdict: outcome.items[0]?.verdict, reason: outcome.items[0]?.reason });
const PROVES = { kind: "proof", verdict: "proves_change", reason: "failed_on_old" };
const NOT_PROOF_BH = { kind: "proof", verdict: "does_not_prove", reason: "passed_on_old" };

describe("the clean copy's tools, offline (uv and python3 needed)", () => {
  // Where uv and python3 are there the cases run. Where they are not, they are skipped on a developer's machine and FAIL on CI (`CI=true`), so a runner that lost its uv cannot go green by running nothing (as the Chromium tests).
  if (onCi) it("has uv and python3 installed (CI never skips these tests)", () => { expect(uvPath, "uv is missing or finds no python: the workflow's `Install uv` step").toBeDefined(); expect(pythonPath, "python3 is missing").toBeDefined(); });
  const run = (name: string, work: () => Promise<void>): void => { it(name, async (context) => { if (uvPath === undefined || pythonPath === undefined) { if (onCi) throw new Error("uv or python3 is missing on CI"); context.skip(); } await work(); }, 180_000); };

  run("R4 python -m pytest, pytest only in tox.ini: the tools are installed, the new test fails on the original code, and that is proof", async () => {
    const outcome = await go(start({ "tox.ini": TOX("    pytest-cov\n") }), { ...FIX, "tests/test_new.py": REAL }, [...PYTEST_M, "tests/test_new.py"]);
    expect(only(outcome)).toEqual(PROVES);
    // The note says what was installed, after it was (names only what went in).
    expect(outcome.notes.some((note) => note.startsWith("Rovara installed the test tools this repository declares (pytest, pytest-cov; read from tox.ini)"))).toBe(true);
    expect(outcome.notes.some((note) => note.includes("could not install"))).toBe(false);
  });

  run("R2 .venv/bin/pytest over the whole suite", async () => {
    expect(only(await go(start({ "tox.ini": TOX("    pytest-cov\n") }), { ...FIX, "tests/test_new.py": REAL }, ["./.venv/bin/pytest", "-q"]))).toEqual(PROVES);
  });

  run("A a plugin the CHANGE adds in tox.ini (pytest-mock): the new test passes with it, so the failure on the original code was the missing plugin, never proof", async () => {
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tox.ini": TOX("    pytest-mock\n"), "tests/test_new.py": MOCKER }, PYTEST_M);
    expect(only(outcome)).toEqual(NOT_PROOF_BH);
  });

  run("B a requirements-test.txt the change adds (freezegun), imported at the top of the new test", async () => {
    const outcome = await go(start({ "requirements-test.txt": "pytest\n" }), { ...FIX, "requirements-test.txt": "pytest\nfreezegun\n", "tests/test_new.py": FREEZE }, PYTEST_M);
    expect(outcome.kind).toBe("proof");
    expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change");
    expect(outcome.items.map((item) => item.reason)).toEqual(["passed_on_old"]);
  });

  run("C the same tool added in tox.ini, imported at the top", async () => {
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tox.ini": TOX("    freezegun\n"), "tests/test_new.py": FREEZE }, PYTEST_M);
    expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change");
  });

  run("D a test extra the change adds, imported inside the test", async () => {
    const outcome = await go(start({ "pyproject.toml": PY('[project.optional-dependencies]\ntest = ["pytest"]\n') }), { ...FIX, "pyproject.toml": PY('[project.optional-dependencies]\ntest = ["pytest", "freezegun"]\n'), "tests/test_new.py": LAZY }, PYTEST_M);
    expect(only(outcome)).toEqual(NOT_PROOF_BH);
  });

  run("E a dev-group tool the change adds (uv installs the dev group on its own: wrong on the live system before this)", async () => {
    const outcome = await go(start({ "pyproject.toml": PY('[dependency-groups]\ndev = ["pytest"]\n') }), { ...FIX, "pyproject.toml": PY('[dependency-groups]\ndev = ["pytest", "freezegun"]\n'), "tests/test_new.py": LAZY }, PYTEST_M);
    expect(only(outcome)).toEqual(NOT_PROOF_BH);
  });

  run("F the first tox.ini (pytest declared only by the change): the original code has no runner, which is never a failure of the original code", async () => {
    const outcome = await go(start(), { ...FIX, "tox.ini": TOX(), "tests/test_new.py": REAL }, PYTEST_M);
    expect(outcome.kind).toBe("proof");
    // Either BH (the original source with the change's tox.ini) shows the test failing there, which is proof with the same tools on both sides, or it is not checked: never a credit from the run that had no runner.
    const verdicts = outcome.items.map((item) => `${item.verdict}/${item.reason ?? ""}`);
    expect(verdicts.every((verdict) => verdict === "not_checked/infrastructure" || verdict === "proves_change/failed_on_old")).toBe(true);
  });

  run("G one declared tool that cannot be installed (nothing by that name): the others are installed one by one, the test runs, and the note names the tool and the real reason", async () => {
    const outcome = await go(start({ "tox.ini": TOX("    no-such-package-zzqq>=99\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M);
    expect(only(outcome)).toEqual(PROVES);
    const failure = outcome.notes.find((note) => note.startsWith("Rovara could not install all the declared test tools in the clean copy"));
    expect(failure).toContain("no-such-package-zzqq>=99:");
    expect(failure).not.toMatch(/network (is )?disabled|offline/iu);
    // pytest itself WAS installed, and the note says so.
    expect(outcome.notes.some((note) => note.startsWith("Rovara installed the test tools this repository declares (pytest;"))).toBe(true);
  });

  run("H a tox.ini line that pins the project's own package down (idna<3): the project's own idna stays, the tool is reported, and the old test that needs idna 3 still passes on both sides", async () => {
    const outcome = await go(start({ "tox.ini": TOX("    idna<3\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M);
    expect(only(outcome)).toEqual(PROVES);
    expect(outcome.notes.find((note) => note.startsWith("Rovara could not install all the declared test tools"))).toContain("idna<3:");
  });

  const oldSource = (root: string): boolean => { try { return readFileSync(join(root, "src/mylib/__init__.py"), "utf8") === OLD; } catch { return false; } };
  /** The offline tools step of one side (the original code's, or the candidate's) cannot find `pytest-mock`: the real uv says so on a marked line, the other side installs it. */
  const noMockOn = (side: "original" | "candidate", fired: { count: number }): Around => async (command, root, actual) => {
    const text = command.args.join(" ");
    if (!text.includes("--offline") || !text.includes("pytest-mock") || oldSource(root) !== (side === "original")) return actual(command);
    fired.count += 1;
    const ran = await actual({ ...command, args: command.args.map((arg) => arg.replaceAll("pytest-mock", "pytest-mock-zz-missing")) });
    // The tool keeps its own name on the marked line (the label is the plan's, the reason is uv's).
    return { ...ran, stderr: ran.stderr.replaceAll("pytest-mock-zz-missing", "pytest-mock") };
  };

  for (const side of ["original", "candidate"] as const) {
    run(`I a tool installed on one side only (${side}'s side cannot get pytest-mock): the original code's side is not made, so nothing is credited`, async () => {
      const fired = { count: 0 };
      const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, noMockOn(side, fired));
      expect(fired.count).toBeGreaterThan(0);
      expect(only(outcome)).toEqual({ kind: "proof", verdict: "not_checked", reason: "infrastructure" });
      expect(outcome.runs.map((entry) => entry[1])).toEqual(["not_run", "not_run"]);
    });
  }

  run("I2 a marked failure that names no declared tool (a step whose tool is unknown) on the original code's side only: the side is not made, so nothing is credited (the probe's own shape)", async () => {
    const around: Around = async (command, root, actual) => {
      const ran = await actual(command);
      if (!command.args.join(" ").includes("--offline") || !oldSource(root)) return ran;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: uv pip install: error: Failed to fetch: connection reset\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": MOCKER }, PYTEST_M, around);
    expect(only(outcome)).toEqual({ kind: "proof", verdict: "not_checked", reason: "infrastructure" });
  });

  run("I3 a tool only the CHANGE declares that cannot be installed (candidate and the guard run both lack it; the plain base side never declared it): the sides still have the same tools, and the test is read", async () => {
    const around: Around = async (command, _root, actual) => {
      const ran = await actual(command);
      if (!command.args.join(" ").includes("--offline") || !command.args.join(" ").includes("freezegun")) return ran;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: freezegun: error: Failed to fetch\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tox.ini": TOX("    freezegun\n"), "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("I4 the same tool installed on the candidate's side but not on the guard run's (BH): BH is not made, so the credit is not confirmed and nothing is credited", async () => {
    const around: Around = async (command, root, actual) => {
      const ran = await actual(command);
      if (!command.args.join(" ").includes("--offline") || !command.args.join(" ").includes("freezegun") || !oldSource(root)) return ran;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: freezegun: error: Failed to fetch\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tox.ini": TOX("    freezegun\n"), "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change");
  });

  const NOT_CREDITED = (outcome: Outcome): void => { expect(`${outcome.kind} ${outcome.reason ?? ""}`).toMatch(/^proof/u); expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change"); };

  run("N a change with NO code file that adds a tool in tox.ini and a test that needs it: the original code's side lacks the tool, so its failure is no proof", async () => {
    NOT_CREDITED(await go(start({ "tox.ini": TOX() }), { "tox.ini": TOX("    pytest-mock\n"), "tests/test_new.py": MOCKER }, PYTEST_M));
  });

  run("N2 the same through a test requirements file", async () => {
    NOT_CREDITED(await go(start({ "requirements-test.txt": "pytest\n" }), { "requirements-test.txt": "pytest\nfreezegun\n", "tests/test_new.py": LAZY }, PYTEST_M));
  });

  run("N3 the same through the dev group (uv installs it by itself)", async () => {
    NOT_CREDITED(await go(start({ "pyproject.toml": PY('[dependency-groups]\ndev = ["pytest"]\n') }), { "pyproject.toml": PY('[dependency-groups]\ndev = ["pytest", "freezegun"]\n'), "tests/test_new.py": LAZY }, PYTEST_M));
  });

  run("N4 a change with no code file that only bumps the project's own dependency (the declared tools the same) keeps its credit: the bump is the fix", async () => {
    const outcome = await go(start({ "pyproject.toml": PY().replace('["idna>=3"]', '["idna==2.10"]'), "tox.ini": TOX(), "tests/test_old.py": "def test_o():\n    assert True\n" }),
      { "pyproject.toml": PY().replace('["idna>=3"]', '["idna==3.22"]'), "tests/test_new.py": "import idna\n\ndef test_v():\n    assert idna.__version__ == '3.22'\n" }, PYTEST_M);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("P the fix is the version bump and code changed too: the build files alone make the test pass, and the round says so (not 'passes without the change')", async () => {
    const outcome = await go(start({ "pyproject.toml": PY().replace('["idna>=3"]', '["idna==2.10"]'), "tox.ini": TOX(), "tests/test_old.py": "def test_o():\n    assert True\n" }),
      { ...FIX, "pyproject.toml": PY().replace('["idna>=3"]', '["idna==3.22"]'), "tests/test_new.py": "import idna\n\ndef test_v():\n    assert idna.__version__ == '3.22'\n" }, PYTEST_M);
    expect(only(outcome)).toEqual(NOT_PROOF_BH);
    expect(outcome.notes).toContain(BUILD_FILES_ALONE_NOTE);
    // A comparison that never ran the build files alone does not say it.
    const plain = await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M);
    expect(plain.notes).not.toContain(BUILD_FILES_ALONE_NOTE);
  });

  // ---- NO-GO 3: the two sides are asked what they HAVE installed, so no file shape has to be parsed (T1 to T5), and honest work keeps its credit (U).
  const NEW_TEST = (name = "test_new.py") => ({ [`tests/${name}`]: LAZY });
  run("T1 requirements-test.txt includes requirements/extra.txt, which gains a tool; no code file: the original code's side lacks the tool, no credit", async () => {
    NOT_CREDITED(await go(start({ "requirements-test.txt": "pytest\n-r requirements/extra.txt\n", "requirements/extra.txt": "idna\n" }), { "requirements/extra.txt": "idna\nfreezegun\n", ...NEW_TEST() }, PYTEST_M));
  });

  run("T2 the same through ci-deps.txt, a name no reader lists", async () => {
    NOT_CREDITED(await go(start({ "requirements-test.txt": "pytest\n-r ci-deps.txt\n", "ci-deps.txt": "idna\n" }), { "ci-deps.txt": "idna\nfreezegun\n", ...NEW_TEST() }, PYTEST_M));
  });

  run("T2c the same WITH a code change (ci-deps.txt is a build file by its name, so the guard run decides): the test passes on the old code with the new tool, so no credit", async () => {
    NOT_CREDITED(await go(start({ "requirements-test.txt": "pytest\n-r ci-deps.txt\n", "ci-deps.txt": "idna\n" }), { ...FIX, "ci-deps.txt": "idna\nfreezegun\n", ...NEW_TEST() }, PYTEST_M));
  });
  // Review of f92c2d264: a requirements file can have any name. An unknown extension was read as code, so the missing tool looked like drift and the change was credited (live says nothing of it).
  for (const list of ["requirements.dev", "tools.list"]) {
    run(`T2d the same with the included list named ${list}: no credit, with a code file changed too`, async () => {
      NOT_CREDITED(await go(start({ "requirements-test.txt": `pytest\n-r ${list}\n`, [list]: "idna\n" }), { ...FIX, [list]: "idna\nfreezegun\n", ...NEW_TEST() }, PYTEST_M));
    });
  }

  // X2 (changed after the drift fix). It first asserted: a version bumped in ci-deps.txt with unrelated code and a real test, with no build file changed, was NOT credited (the same names, another version of one, was a difference), and the same change with the same versions was. Now `ci-deps.txt` is a build file by its name, versions are never compared, and the guard run decides: a real fix with a real test proves; a test that needs only the bump does not.
  run("X2 a version bumped in ci-deps.txt together with a real fix: a real test proves; a test that needs only the bumped version passes on the old code with the new file, so it does not", async () => {
    const files = start({ "requirements-test.txt": "pytest\n-r ci-deps.txt\n", "ci-deps.txt": "freezegun==1.4.0\n" });
    const NEEDS_BUMP = "import importlib.metadata\n\ndef test_bumped():\n    assert importlib.metadata.version('freezegun') == '1.5.0'\n";
    expect(only(await go(files, { ...FIX, "ci-deps.txt": "freezegun==1.5.0\n", "tests/test_new.py": REAL }, PYTEST_M))).toEqual(PROVES);
    NOT_CREDITED(await go(files, { ...FIX, "ci-deps.txt": "freezegun==1.5.0\n", "tests/test_new.py": NEEDS_BUMP }, PYTEST_M));
  });

  // Drift: an unpinned dependency (idna>=3) moves between two rounds on the same original commit: the original's entry (round 1) keeps what it fetched, the second round's candidate resolves afresh. Only code changed, so the lists are not compared.
  const drifting = (config: () => string): { around: Around; between: () => void } => {
    let later = false;
    return { between: () => { later = true; }, around: async (command, root, actual) => actual(later && !oldSource(root) ? { ...command, env: { ...command.env, UV_CONFIG_FILE: config() } } : command) };
  };
  run("DV drift of a VERSION between two rounds on the same original commit (idna 3.22 then 3.30): an honest fix keeps its credit in both rounds", async () => {
    const drift = drifting(() => driftVersionConfig);
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, drift.around, 2, drift.between);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("DN drift of a NAME between two rounds (the newer idna needs one more package): an honest fix keeps its credit in both rounds", async () => {
    const drift = drifting(() => driftNameConfig);
    const outcome = await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, drift.around, 2, drift.between);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("DN2 the same name drift with a test that needs only the new tool is still no proof (the tools differ for another reason: the change's own build file)", async () => {
    const drift = drifting(() => driftNameConfig);
    NOT_CREDITED(await go(start({ "tox.ini": TOX() }), { "tox.ini": TOX("    freezegun\n"), "tests/test_new.py": FREEZE }, PYTEST_M, drift.around, 2, drift.between));
  });

  // DR5 (reviewer): a fix that also touches a file of another kind (data, markup, a script, an image) is still only code as far as the installed tools go, so a name drift keeps its credit. A file that can declare packages still compares.
  const MORE: ReadonlyArray<readonly [string, string]> = [["data.json", "{\"a\": 1}\n"], ["config.yaml", "a: 1\n"], ["ui/app.tsx", "export const A = () => null;\n"], ["assets/logo.png", "\u0089PNG\n"], ["scripts/lint.sh", "#!/bin/sh\necho ok\n"], ["Dockerfile", "FROM scratch\n"]];
  for (const [file, text] of MORE) {
    run(`DR5 name drift with a ${file} changed beside the fix: the honest fix keeps its credit`, async () => {
      const drift = drifting(() => driftNameConfig);
      expect(only(await go(start({ "tox.ini": TOX() }), { ...FIX, [file]: text, "tests/test_new.py": REAL }, PYTEST_M, drift.around, 2, drift.between))).toEqual(PROVES);
    });
  }
  for (const [file, text] of [["Procfile", "web: x\n"], ["environment.yml", "dependencies:\n  - idna\n"], ["notes/data.txt", "x\n"], ["vendor/x.whl", "x"], ["requirements.dev", "idna\n"], ["tools.list", "idna\n"]] as const) {
    run(`DR5b name drift with ${file} changed beside the fix: the lists are still compared, so no credit (a file that can declare packages)`, async () => {
      const drift = drifting(() => driftNameConfig);
      NOT_CREDITED(await go(start({ "tox.ini": TOX() }), { ...FIX, [file]: text, "tests/test_new.py": REAL }, PYTEST_M, drift.around, 2, drift.between));
    });
  }

  // A tool that failed to install on ONE side only is refused by the round itself (`recordToolsOf`) whatever the lists say, with only code changed.
  run("V3 only code changed and a declared tool fails to install on the CANDIDATE's side only (every prefetch and offline step): the sides did not have the same tools, nothing is credited", async () => {
    const around: Around = async (command, root, actual) => {
      const text = command.args.join(" ");
      const ran = await actual(command);
      if (!text.includes("pytest-mock") || oldSource(root)) return ran;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: pytest-mock: error: Failed to fetch: connection reset\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change");
  });

  run("T3 a test extra under a table header with a trailing comment", async () => {
    const extra = (tools: string): string => PY(`\n[project.optional-dependencies] # tools\ntest = [${tools}]\n`);
    NOT_CREDITED(await go(start({ "pyproject.toml": extra('"pytest"') }), { "pyproject.toml": extra('"pytest", "freezegun"'), ...NEW_TEST() }, PYTEST_M));
  });

  // T4 (requirements-test.txt is `-e .[test]` and the extra is declared in setup.cfg) needs setuptools to build the project, which a folder of fake wheels cannot give: it runs in the real-index probe (the lists decide it exactly as T1 to T3).

  run("T5 a dependency group under a commented header", async () => {
    const group = (tools: string): string => PY(`[dependency-groups] # t\ndev = [${tools}]\n`);
    NOT_CREDITED(await go(start({ "pyproject.toml": group('"pytest"') }), { "pyproject.toml": group('"pytest", "freezegun"'), ...NEW_TEST() }, PYTEST_M));
  });

  run("U honest work: the change adds a RUNTIME dependency together with the code that uses it, and the test fails on the old code: the guard run (old code plus the change's build files) has the same packages, so the credit stands", async () => {
    const runtime = PY().replace('["idna>=3"]', '["idna>=3", "freezegun"]');
    const used = "import freezegun\n\ndef f():\n    return 2 if freezegun.__name__ else 0\n\ndef g():\n    return 5\n";
    const outcome = await go(start({ "tox.ini": TOX() }), { "pyproject.toml": runtime, "src/mylib/__init__.py": used, "tests/test_new.py": REAL }, PYTEST_M);
    expect(only(outcome)).toEqual(PROVES);
    // The guard run was made (the build file changed beside code) and read the same packages as the candidate.
    expect(outcome.runs.map((entry) => entry[0])).toContain("base_with_head_build");
  });

  run("W the original code's side cannot list what it installed (its list command fails): with code changed that is never a silent pass, no credit; the same change with the list readable is proof", async () => {
    const around: Around = async (command, root, actual) => {
      const ran = await actual(command);
      return command.args.join(" ").includes("--format json") && oldSource(root) ? { ...ran, exitCode: 1 } : ran;
    };
    NOT_CREDITED(await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around));
    expect(only(await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M))).toEqual(PROVES);
  });

  run("W2 the list command times out (after it wrote a complete list, exit 0): a list that did not finish is never read, so no credit", async () => {
    const around: Around = async (command, root, actual) => {
      const ran = await actual(command);
      return command.args.join(" ").includes("--format json") && oldSource(root) ? { ...ran, exitCode: 0, timedOut: true } : ran;
    };
    NOT_CREDITED(await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around));
  });

  run("V one network blip on the original code's side (its prefetch and its offline step both miss a tool, once): the tool is fetched again at once, and the comparison goes on", async () => {
    const fired = { prefetch: 0, offline: 0 };
    const around: Around = async (command, root, actual) => {
      const text = command.args.join(" ");
      const ran = await actual(command);
      if (!text.includes("pytest-mock") || !oldSource(root)) return ran;
      const offline = text.includes("--offline");
      if (offline ? fired.offline >= 1 : fired.prefetch >= 1) return ran;
      fired[offline ? "offline" : "prefetch"] += 1;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: pytest-mock: error: Failed to fetch: connection reset\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(fired).toEqual({ prefetch: 1, offline: 1 });
    expect(only(outcome)).toEqual(PROVES);
  });

  run("V2 the miss is not a blip (every prefetch and every offline step of the original code's side misses the tool): fetched again once, never more, and the side is not made", async () => {
    const fired = { prefetch: 0, offline: 0 };
    const around: Around = async (command, root, actual) => {
      const text = command.args.join(" ");
      const ran = await actual(command);
      if (!text.includes("pytest-mock") || !oldSource(root)) return ran;
      fired[text.includes("--offline") ? "offline" : "prefetch"] += 1;
      return { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: pytest-mock: error: Failed to fetch: connection reset\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(only(outcome)).toEqual({ kind: "proof", verdict: "not_checked", reason: "infrastructure" });
    // The original code's tool prefetch ran twice (the first and the one refetch), never a third time, however many sides the comparison tried to make.
    expect(fired.prefetch).toBe(2);
    expect(fired.offline).toBeGreaterThanOrEqual(2);
  });

  run("R uv run pytest with a tox tool", async () => {
    expect(only(await go(start({ "tox.ini": TOX() }), { ...FIX, "tests/test_new.py": REAL }, ["uv", "run", "pytest", "-q"]))).toEqual(PROVES);
  });

  run("M2 the OFFLINE step decides: a tool the prefetch reported but the offline step installed is installed (it is named in the note, no failure note), and nothing is lost for the side", async () => {
    const around: Around = async (command, _root, actual) => {
      const ran = await actual(command);
      return command.args.join(" ").includes("--offline") || !command.args.join(" ").includes("pytest-mock") ? ran : { ...ran, stderr: `${ran.stderr}rovara-test-tools-failed: pytest-mock: error: a reason the prefetch gave\n` };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(only(outcome)).toEqual(PROVES);
    expect(outcome.notes.some((note) => note.startsWith("Rovara could not install"))).toBe(false);
    expect(outcome.notes.some((note) => note.startsWith("Rovara installed the test tools this repository declares (pytest, pytest-mock;"))).toBe(true);
  });

  run("H2 a tool that cannot be installed makes the entry a local hit for the hour: the second round downloads nothing, and no round downloads more than the two commits' entries", async () => {
    const outcome = await go(start({ "tox.ini": TOX("    no-such-package-zzqq>=99\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, undefined, 2);
    expect(only(outcome)).toEqual(PROVES);
    expect(outcome.online[0]).toBeGreaterThan(0);
    // The first round fills one entry per commit (the original code's and the candidate's: uv keys an entry by its commit), two steps each; never one per side.
    expect(outcome.online[0]).toBeLessThanOrEqual(4);
    expect(outcome.online[1]).toBe(0);
  });

  run("M the prefetch's real reason is the one kept: the offline step's own words ('network disabled') for the same tool never replace it, and the note names the tool once", async () => {
    const said = (label: string, reason: string): string => `rovara-test-tools-failed: ${label}: ${reason}\n`;
    const around: Around = async (command, _root, actual) => {
      const text = command.args.join(" ");
      const ran = await actual(command);
      if (!text.includes("pytest-mock") || ran.exitCode !== 0) return ran;
      return { ...ran, stderr: ran.stderr + said("pytest-mock", text.includes("--offline") ? "network was disabled" : "error: No solution found: the real reason") };
    };
    const outcome = await go(start({ "tox.ini": TOX("    pytest-mock\n") }), { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around);
    expect(only(outcome)).toEqual(PROVES);
    const failures = outcome.notes.filter((note) => note.startsWith("Rovara could not install all the declared test tools"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("pytest-mock: error: No solution found: the real reason");
    expect(failures[0]).not.toContain("network was disabled");
  });

  // Deep check 1227 (nested requirements): requirements.txt holds `-r requirements/base.txt`, so the file the key reads (requirements.txt) is the same on both commits while the packages are not.
  const NESTED = { "requirements.txt": "-r requirements/base.txt\n", "conftest.py": "import sys, os\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), 'src'))\n" };
  const nested = (base: string): Record<string, string> => ({ ...start({ ...NESTED, "requirements/base.txt": base, "pyproject.toml": PY().replace('dependencies = ["idna>=3"]\n', "") }) });
  const USES = "import freezegun\n\ndef f():\n    return 2 if freezegun.__name__ else 0\n\ndef g():\n    return 5\n";

  run("NB honest work through a nested file: requirements.txt includes requirements/base.txt, the change adds freezegun THERE with the code that uses it and a test: the guard run has its own packages, so the credit stands", async () => {
    if (!pipOk) return;
    const outcome = await go(nested("idna\npytest\n"), { "requirements/base.txt": "idna\npytest\nfreezegun\n", "src/mylib/__init__.py": USES, "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry);
    expect(only(outcome)).toEqual(PROVES);
    expect(outcome.runs.map((entry) => entry[0])).toContain("base_with_head_build");
    // Three entries: the original code's (B and C share it), the candidate's, and the guard run's own (original + candidate). A guard scope of the candidate's commit alone would share the candidate's entry (built from the candidate's code), the original's alone would share B's.
    expect(outcome.stored).toBe(3);
  });

  run("NP a pin bumped in the nested file together with a real fix: the credit stands", async () => {
    if (!pipOk) return;
    const outcome = await go(nested("idna==2.10\npytest\n"), { ...FIX, "requirements/base.txt": "idna==3.22\npytest\n", "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry);
    expect(only(outcome)).toEqual(PROVES);
  });

  const RUNTIME = { ...nested("idna\n"), "requirements.txt": "-r deps/runtime.txt\n", "deps/runtime.txt": "idna\npytest\n" };
  const REQS = (base: string): Record<string, string> => ({ ...nested("idna\npytest\n"), "requirements.txt": "-r reqs/base.txt\n", "reqs/base.txt": base });
  run("NQ a pin bumped in reqs/base.txt (a build file by its name) together with a real fix: the credit stands", async () => {
    if (!pipOk) return;
    const outcome = await go(REQS("idna==2.10\npytest\n"), { ...FIX, "reqs/base.txt": "idna==3.22\npytest\n", "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry);
    expect(only(outcome)).toEqual(PROVES);
    expect(outcome.runs.map((entry) => entry[0])).toContain("base_with_head_build");
  });

  run("NQ2 reqs/base.txt adds freezegun, which the changed code uses: the credit stands; a test that only needs the tool is no proof", async () => {
    if (!pipOk) return;
    expect(only(await go(REQS("idna\npytest\n"), { "reqs/base.txt": "idna\npytest\nfreezegun\n", "src/mylib/__init__.py": USES, "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry))).toEqual(PROVES);
    NOT_CREDITED(await go(REQS("idna\npytest\n"), { "reqs/base.txt": "idna\npytest\nfreezegun\n", "tests/test_new.py": FREEZE }, PYTEST_M, onlyTheEntry));
  });

  run("NR the same through deps/runtime.txt: the change adds freezegun there with the code that uses it: the credit stands", async () => {
    if (!pipOk) return;
    const outcome = await go(RUNTIME, { "deps/runtime.txt": "idna\npytest\nfreezegun\n", "src/mylib/__init__.py": USES, "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("NR2 the same file, but the change has no code: a test that only needs the new tool fails on the original code for the missing tool, never a proof", async () => {
    if (!pipOk) return;
    const outcome = await go(RUNTIME, { "deps/runtime.txt": "idna\npytest\nfreezegun\n", "tests/test_new.py": FREEZE }, PYTEST_M, onlyTheEntry);
    expect(outcome.items.map((item) => item.verdict)).not.toContain("proves_change");
  });

  // A project whose dependencies are DYNAMIC (`dynamic = ["dependencies"]`, read from requirements.txt by setuptools): the recipe is pip's (requirements.txt), whose install the clean round runs, never the project's own build.
  const DYNAMIC = (): Record<string, string> => ({ ...start({ "tox.ini": TOX(), "requirements.txt": "idna\n", "conftest.py": NESTED["conftest.py"], "pyproject.toml": '[project]\nname = "mylib"\nversion = "0.1"\nrequires-python = ">=3.10"\ndynamic = ["dependencies"]\n\n[tool.setuptools.dynamic]\ndependencies = { file = ["requirements.txt"] }\n\n[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n' }) });
  run("D2 dynamic dependencies (read from requirements.txt): the change adds freezegun there with the code that uses it: the guard run has its own packages, the credit stands", async () => {
    if (!pipOk) return;
    const outcome = await go(DYNAMIC(), { "requirements.txt": "idna\nfreezegun\n", "src/mylib/__init__.py": USES, "tests/test_new.py": REAL }, PYTEST_M, onlyTheEntry);
    expect(only(outcome)).toEqual(PROVES);
  });

  run("W3 pip: the original code's side cannot list what it installed: no credit; with the list readable the same change is proof", async () => {
    if (!pipOk) return;
    const around: Around = async (command, root, actual) => {
      const ran = await actual(command);
      return command.args.join(" ").includes("--format json") && oldSource(root) ? { ...ran, exitCode: 1 } : ran;
    };
    const files = nested("idna\npytest\n");
    NOT_CREDITED(await go(files, { ...FIX, "tests/test_new.py": REAL }, PYTEST_M, around));
    expect(only(await go(files, { ...FIX, "tests/test_new.py": REAL }, PYTEST_M))).toEqual(PROVES);
  });

  run("L pip (requirements.txt) with tox's pytest and a test extra", async () => {
    if (!pipOk) return; // pip itself is not what CI installs; the uv cases are
    const files = { ...start({ "requirements.txt": "idna\n", "pyproject.toml": PY('[project.optional-dependencies]\ntest = ["pytest", "freezegun"]\n').replace('dependencies = ["idna>=3"]\n', ""), "tox.ini": TOX() }), "conftest.py": "import sys, os\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), 'src'))\n" };
    const outcome = await go(files, { ...FIX, "tests/test_new.py": REAL }, PYTEST_M);
    expect(only(outcome)).toEqual(PROVES);
  });
});

describe("CI installs the pinned uv where these tests run", () => {
  const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");
  const stepOf = (text: string): string => / {6}- name: Install uv 0\.13\.5 \(checksum pinned\)\n {8}run: \|\n((?: {10}.*\n)+)/u.exec(text)?.[1] ?? "";

  it("ci.yml's test job and release.yml's test shards have the same checksum-pinned uv step, before the tests run", () => {
    const ci = read(".github/workflows/ci.yml");
    const release = read(".github/workflows/release.yml");
    expect(stepOf(ci)).not.toBe("");
    expect(stepOf(release)).toBe(stepOf(ci));
    const step = stepOf(ci);
    expect(step).toContain("f68d291c75783122dad58ab77def0e13f3233f358731db5d6d7e8715603b928f");
    expect(step).toContain("4bb69cf95ed13f23713bb7bc09f241896ea0c75b7c557e615a20604b82f9c403");
    expect(step).toContain("sha256sum --check -");
    expect(ci.indexOf("Install uv 0.13.5")).toBeLessThan(ci.indexOf("Tests (the whole suite)"));
    expect(release.indexOf("Install uv 0.13.5")).toBeLessThan(release.indexOf("Run test shard"));
    // The ordinary account the CodeBuild shards switch to can enter the folder.
    expect(ci).toContain('"$RUNNER_TEMP/gitleaks-bin" "$RUNNER_TEMP/uv-bin"; do');
  });
});
