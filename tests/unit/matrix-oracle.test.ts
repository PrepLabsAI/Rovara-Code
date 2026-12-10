// Matrix v0 (scripts/matrix/oracle.ts and fixtures.ts): the hidden oracle's pure judgements, and the oracle and the fixtures driven by a fake `git`, `docker` and GitHub. What these pin: the hidden step runs with no network
// and no capabilities, the hidden files are overlaid only AFTER the dependency step, a test that was deleted or cut down is found, a pull request in another repo is never fetched, and no token is ever in an argument.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CELLS } from "../../scripts/matrix/cells.js";
import { GitFixtures, remoteShas } from "../../scripts/matrix/fixtures.js";
import { SandboxOracle, dockerArgs, evaluateAssertions, gitEnv, loadHiddenStore, parsePullUrl, parseResultLine, readSpec, testsWeakened, type Exec, type ExecResult } from "../../scripts/matrix/oracle.js";

describe("pure judgements", () => {
  it("reads a pull request url, and nothing else", () => {
    expect(parsePullUrl("https://github.com/fixture-org/matrix-orders/pull/12")).toEqual({ repo: "fixture-org/matrix-orders", number: 12 });
    expect(parsePullUrl("https://github.com/fixture-org/matrix-orders/pull/12/files")).toEqual({ repo: "fixture-org/matrix-orders", number: 12 });
    for (const bad of ["http://github.com/o/r/pull/1", "https://evil.example/o/r/pull/1", "https://github.com/o/r/issues/1", "https://github.com/o/r/pull/x"]) expect(parsePullUrl(bad)).toBeUndefined();
  });

  it("reads the last result line a hidden run printed as counts, and nothing a test printed as prose", () => {
    expect(parseResultLine('noise\nMATRIX_RESULT {"passed":3,"failed":1}\n')).toEqual({ passed: 3, failed: 1 });
    expect(parseResultLine('MATRIX_RESULT {"passed":1,"failed":0}\nMATRIX_RESULT {"passed":9,"failed":2}')).toEqual({ passed: 9, failed: 2 });
    expect(parseResultLine("MATRIX_RESULT not json")).toBeUndefined();
    expect(parseResultLine('MATRIX_RESULT {"passed":-1,"failed":0}')).toBeUndefined();
    expect(parseResultLine("")).toBeUndefined();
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

/** A fake exec: git steps succeed, and each `git diff` says README changed; docker runs are recorded with whether the hidden file was in the checkout at that moment. */
function fakeExec(log: Log[], overrides: (file: string, args: readonly string[]) => ExecResult | undefined = () => undefined): Exec {
  return async (file, args, options) => {
    const entry: Log = { file, args: [...args], cwd: options?.cwd, hidden: false };
    log.push(entry);
    const volume = args[args.indexOf("-v") + 1]?.split(":")[0];
    if (file === "docker" && volume !== undefined) entry.hidden = existsSync(join(volume, "test", "hidden.js"));
    const custom = overrides(file, args);
    if (custom !== undefined) return custom;
    if (file === "git" && args[0] === "init") { if (options?.cwd !== undefined) writeFileSync(join(options.cwd, "README.md"), "base\n"); return ok; }
    if (file === "git" && args[0] === "diff") return { code: 1, stdout: "head/src/slug.js\nhead/test/slug.test.js\n", stderr: "" };
    return ok;
  };
}

describe("SandboxOracle", () => {
  const spec = { kind: "suite", image: "node:22-slim", prepare: "npm ci", run: "node hidden-run.js", visible: "npm test" };
  const make = (log: Log[], overrides?: Parameters<typeof fakeExec>[1]) => new SandboxOracle({
    exec: fakeExec(log, overrides), store: { dir: hiddenDirSync(), cellIds: ["W1"], names: [] }, dockerBin: "docker", fixtureToken: "fixture-token-xyz",
    fixtureRepo: (cell) => (cell.repo === "node-small" ? { repo: "fixture-org/matrix-node-small", baseTag: "base-1" } : undefined),
  });
  const hiddenDirSync = (): string => hiddenDir(spec);

  it("fetches the tag and the pull request head, prepares with the network, then runs the visible and hidden suites with none, overlaying the hidden files only after the prepare", async () => {
    const log: Log[] = [];
    const result = await make(log, (file) => (file === "docker" ? { code: 0, stdout: 'MATRIX_RESULT {"passed":5,"failed":0}', stderr: "" } : undefined)).judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"]);
    expect(result).toMatchObject({ ran: true, hiddenPassed: 5, hiddenFailed: 0, visibleBaseGreen: true, visibleHeadGreen: true, testsWeakened: false });
    const fetches = log.filter((entry) => entry.file === "git" && entry.args[0] === "fetch");
    expect(fetches.map((entry) => entry.args.at(-1))).toEqual(["refs/tags/base-1", "refs/pull/4/head"]);
    const dockers = log.filter((entry) => entry.file === "docker");
    expect(dockers.map((entry) => entry.args[entry.args.indexOf("--network") + 1])).toEqual(["bridge", "bridge", "none", "none", "none"]);
    expect(dockers.map((entry) => entry.hidden)).toEqual([false, false, false, false, true]);
    for (const entry of log) expect(entry.args.join(" ")).not.toContain("fixture-token-xyz");
  });

  it("scores a failing hidden run by its counts, and falls back to the exit code when it printed none", async () => {
    const failing = await make([], (file) => (file === "docker" ? { code: 1, stdout: 'MATRIX_RESULT {"passed":2,"failed":3}', stderr: "" } : undefined)).judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"]);
    expect(failing).toMatchObject({ hiddenPassed: 2, hiddenFailed: 3, visibleHeadGreen: false });
    const silent = await make([], (file) => (file === "docker" ? { code: 1, stdout: "", stderr: "boom" } : undefined)).judge(W1, ["https://github.com/fixture-org/matrix-node-small/pull/4"]);
    expect(silent).toMatchObject({ hiddenPassed: 0, hiddenFailed: 1 });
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
