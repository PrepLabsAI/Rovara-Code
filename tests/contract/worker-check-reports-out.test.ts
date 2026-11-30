// A check's own report file (pytest --junitxml, vitest --outputFile, a SARIF -o) is Rovara's output: it is kept out of every candidate snapshot, so a check run never counts as a code change and the report never reaches the
// pull request. A real code change still counts; a declared path outside the repository, or naming Git or Rovara state, is refused and never hidden.
import { execFile as execFileCallback } from "node:child_process";
import { lstat, readFile, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectCommand } from "@agentx/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { declaredReportPaths, discardCheckReports, hideCheckReports } from "../../packages/worker/src/verification/check-report-paths.js";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const readFileText = (path: string): Promise<string> => readFile(path, "utf8");
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

/** A workspace root holding repository `api` (no .gitignore, as the pilot's Python repositories). */
async function workspace(): Promise<{ root: string; directory: string; repositories: Array<{ repositoryId: string; directory: string }> }> {
  const root = await mkdtemp(join(tmpdir(), "agentx-checkreports-"));
  roots.push(root);
  const directory = join(root, "api");
  await mkdir(join(directory, "src"), { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  await writeFile(join(directory, "src/app.py"), "x = 1\n");
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { root, directory, repositories: [{ repositoryId: "api", directory }] };
}

const pytest = (...extra: string[]): ProjectCommand => ({ cwd: "api", executable: "uv", args: ["run", "pytest", "-q", "--junitxml=reports/junit.xml", ...extra], timeoutSeconds: 60 });
const treeOf = async (repositories: Array<{ repositoryId: string; directory: string }>): Promise<string> => (await readCandidateRepositories(repositories))[0]!.treeSha;
let counter = 0;
/** What a check run does: write the report with a fresh timestamp, as pytest does. */
const runCheck = async (directory: string, path = "reports/junit.xml"): Promise<void> => {
  await mkdir(join(directory, path, ".."), { recursive: true });
  await writeFile(join(directory, path), `<testsuite timestamp="${String(counter += 1)}" time="0.0${String(counter)}"/>\n`);
};

describe("the report files a check declares", () => {
  it("are read from the command's own line: junit, SARIF and a coverage xml", () => {
    expect(declaredReportPaths(pytest())).toEqual(["reports/junit.xml"]);
    expect(declaredReportPaths({ cwd: "api", executable: "semgrep", args: ["scan", "--sarif", "-o", "out/semgrep.sarif"], timeoutSeconds: 60 })).toEqual(["out/semgrep.sarif"]);
    expect(declaredReportPaths(pytest("--cov-report=xml:cov/coverage.xml"))).toEqual(["reports/junit.xml", "cov/coverage.xml"]);
    expect(declaredReportPaths({ cwd: "svc", executable: "go", args: ["run", "gotest.tools/gotestsum@v1.12.0", "--junitfile", "gotestsum-junit.xml", "--", "-coverprofile=coverage.out", "./..."], timeoutSeconds: 60 })).toEqual(["gotestsum-junit.xml", "coverage.out"]);
    expect(declaredReportPaths({ cwd: "svc", executable: "go", args: ["test", "./..."], timeoutSeconds: 60 })).toEqual([]);
    expect(declaredReportPaths({ cwd: ".", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 })).toEqual([]);
  });
});

describe("hideCheckReports", () => {
  it("without it the report changes the candidate on every check run (the bug)", async () => {
    const { directory, repositories } = await workspace();
    await runCheck(directory);
    const first = await treeOf(repositories);
    await runCheck(directory);
    expect(await treeOf(repositories)).not.toBe(first);
  });

  it("keeps the candidate identical across check runs, and the report out of the commit", async () => {
    const { root, directory, repositories } = await workspace();
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    const hiding = await hideCheckReports([pytest()], root, repositories);
    expect(hiding).toEqual({ hidden: ["api/reports/junit.xml"], refused: [] });
    const before = await treeOf(repositories);
    expect(before).toBe(baseline);
    await runCheck(directory);
    const first = await treeOf(repositories);
    await runCheck(directory);
    expect(await treeOf(repositories)).toBe(first);
    expect(first).toBe(before);
    // The report is on disk but in no commit the task makes.
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await commitCandidateWorktree(repositories);
    expect(await git(directory, "ls-tree", "-r", "--name-only", "HEAD")).toBe("src/app.py");
    expect(await git(directory, "diff", "--name-only", baseline, "HEAD")).toBe("src/app.py");
  });

  it("still counts a real code change next to the report", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest()], root, repositories);
    const before = await treeOf(repositories);
    await runCheck(directory);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    const changed = await treeOf(repositories);
    expect(changed).not.toBe(before);
    expect(await git(directory, "ls-tree", "-r", "--name-only", changed)).toBe("src/app.py");
    await writeFile(join(directory, "src/new.py"), "y = 1\n");
    expect(await git(directory, "ls-tree", "-r", "--name-only", await treeOf(repositories))).toBe("src/app.py\nsrc/new.py");
  });

  it("hides only the declared file, not its folder: other files under reports/ are code", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest()], root, repositories);
    await runCheck(directory);
    await writeFile(join(directory, "reports/notes.md"), "kept\n");
    expect(await git(directory, "ls-tree", "-r", "--name-only", await treeOf(repositories))).toBe("reports/notes.md\nsrc/app.py");
  });

  it("refuses a path the repository already tracks: the agent's edit to real code still ships", async () => {
    const { root, directory, repositories } = await workspace();
    const tracked: ProjectCommand = { cwd: "api", executable: "pytest", args: ["--junitxml=src/app.py"], timeoutSeconds: 60 };
    const hiding = await hideCheckReports([tracked], root, repositories);
    expect(hiding).toEqual({ hidden: [], refused: ["src/app.py"] });
    const before = await treeOf(repositories);
    await writeFile(join(directory, "src/app.py"), "x = 2  # the agent's edit\n");
    expect(await treeOf(repositories)).not.toBe(before);
    await commitCandidateWorktree(repositories);
    expect(await git(directory, "show", "HEAD:src/app.py")).toContain("the agent's edit");
  });

  it("refuses a path the task's base holds, even when HEAD no longer does", async () => {
    const { root, directory, repositories } = await workspace();
    await mkdir(join(directory, "reports"));
    await writeFile(join(directory, "reports/junit.xml"), "<committed/>\n");
    await git(directory, "add", "-A");
    await git(directory, "commit", "--quiet", "-m", "base holds a report");
    const base = await git(directory, "rev-parse", "HEAD");
    await git(directory, "rm", "--quiet", "reports/junit.xml");
    await git(directory, "commit", "--quiet", "-m", "removed");
    expect((await hideCheckReports([pytest()], root, [{ ...repositories[0]!, baseCommitSha: base }])).refused).toEqual(["reports/junit.xml"]);
    expect((await hideCheckReports([pytest()], root, repositories)).hidden).toEqual(["api/reports/junit.xml"]);
  });

  it("refuses a folder, whether it holds tracked code or is only a folder now", async () => {
    const { root, directory, repositories } = await workspace();
    expect((await hideCheckReports([{ cwd: "api", executable: "pytest", args: ["--junitxml=src"], timeoutSeconds: 60 }], root, repositories)).hidden).toEqual([]);
    await mkdir(join(directory, "reports/junit.xml"), { recursive: true });
    expect((await hideCheckReports([pytest()], root, repositories)).refused).toEqual(["reports/junit.xml"]);
    const before = await treeOf(repositories);
    await writeFile(join(directory, "src/new.py"), "n = 1\n");
    expect(await treeOf(repositories)).not.toBe(before);
  });

  it("refuses a path under a link, and later snapshots still read", async () => {
    const { root, directory, repositories } = await workspace();
    await symlink("src", join(directory, "lnk"));
    await git(directory, "add", "-A");
    await git(directory, "commit", "--quiet", "-m", "link");
    const hiding = await hideCheckReports([{ cwd: "api", executable: "pytest", args: ["--junitxml=lnk/other.xml"], timeoutSeconds: 60 }, { cwd: "api", executable: "pytest", args: ["--junitxml=lnk"], timeoutSeconds: 60 }], root, repositories);
    expect(hiding.hidden).toEqual([]);
    expect(hiding.refused).toEqual(["lnk/other.xml", "lnk"]);
    await expect(readCandidateRepositories(repositories)).resolves.toHaveLength(1);
  });

  it("deletes only the untracked report files once a stage has read them, leaving a clean work tree", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest()], root, repositories);
    await runCheck(directory);
    await writeFile(join(directory, "reports/notes.md"), "kept\n");
    expect(await discardCheckReports([pytest()], root, repositories)).toEqual(["api/reports/junit.xml"]);
    expect(await lstat(join(directory, "reports/junit.xml")).catch(() => undefined)).toBeUndefined();
    expect(await readFileText(join(directory, "reports/notes.md"))).toBe("kept\n");
    // A report the agent committed meanwhile is the repository's now: never deleted.
    await runCheck(directory);
    await git(directory, "add", "-f", "reports/junit.xml");
    await git(directory, "commit", "--quiet", "-m", "agent committed the report");
    expect(await discardCheckReports([pytest()], root, repositories)).toEqual([]);
    expect(await lstat(join(directory, "reports/junit.xml"))).toBeDefined();
  });

  it("a fresh worker (empty hiding registry) reads the candidate the first one verified, and publication's tree and status agree", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest()], root, repositories);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await commitCandidateWorktree(repositories);
    await runCheck(directory);
    const verified = await treeOf(repositories);
    await discardCheckReports([pytest()], root, repositories);
    // A restarted worker: modules loaded again, nothing registered.
    vi.resetModules();
    const fresh = await import("../../packages/worker/src/verification/candidate.js");
    const publish = await import("../../packages/worker/src/publish.js");
    expect((await fresh.readCandidateRepositories(repositories))[0]!.treeSha).toBe(verified);
    expect(await publish.temporaryIndexTree({ directory })).toBe(verified);
    expect(await git(directory, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
  });

  it("finds the right repository of several, and uses the command's own folder", async () => {
    const first = await workspace();
    const second = join(first.root, "web");
    await mkdir(second);
    await execFile("git", ["init", "--quiet", second]);
    await git(second, "config", "user.email", "agentx@example.invalid");
    await git(second, "config", "user.name", "AgentX Test");
    await writeFile(join(second, "index.ts"), "export {};\n");
    await git(second, "add", "-A");
    await git(second, "commit", "--quiet", "-m", "baseline");
    const repositories = [...first.repositories, { repositoryId: "web", directory: second }];
    const vitest: ProjectCommand = { cwd: "web", executable: "npx", args: ["vitest", "run", "--reporter=junit", "--outputFile=out/junit.xml"], timeoutSeconds: 60 };
    expect(await hideCheckReports([pytest(), vitest], first.root, repositories)).toEqual({ hidden: ["api/reports/junit.xml", "web/out/junit.xml"], refused: [] });
    const before = (await readCandidateRepositories(repositories)).map((entry) => entry.treeSha);
    await runCheck(first.directory);
    await runCheck(second, "out/junit.xml");
    expect((await readCandidateRepositories(repositories)).map((entry) => entry.treeSha)).toEqual(before);
  });

  it("refuses a report path outside the repository, a traversal, an absolute path elsewhere, and Git or Rovara state", async () => {
    const { root, directory, repositories } = await workspace();
    const outside = await mkdtemp(join(tmpdir(), "agentx-checkreports-out-"));
    roots.push(outside);
    const refusals: ProjectCommand[] = [
      { cwd: "api", executable: "pytest", args: ["--junitxml=../escape.xml"], timeoutSeconds: 60 },
      { cwd: "api", executable: "pytest", args: ["--junitxml=reports/../../escape.xml"], timeoutSeconds: 60 },
      { cwd: "api", executable: "pytest", args: [`--junitxml=${join(outside, "r.xml")}`], timeoutSeconds: 60 },
      { cwd: "api", executable: "pytest", args: ["--junitxml=.git/hooks/report.xml"], timeoutSeconds: 60 },
      { cwd: "api", executable: "pytest", args: ["--junitxml=.agentx-out/r.xml"], timeoutSeconds: 60 },
      { cwd: ".", executable: "pytest", args: ["--junitxml=stray.xml"], timeoutSeconds: 60 },
    ];
    const hiding = await hideCheckReports(refusals, root, repositories);
    expect(hiding.hidden).toEqual([]);
    expect(hiding.refused).toHaveLength(refusals.length);
    // Nothing was hidden: a file at one of the refused paths inside the repository still counts as code.
    await mkdir(join(directory, ".agentx-out"), { recursive: true });
    await writeFile(join(directory, "stray.xml"), "<x/>\n");
    expect(await git(directory, "ls-tree", "-r", "--name-only", await treeOf(repositories))).toContain("stray.xml");
  });

  it("a path that stays inside the repository after normalising is accepted", async () => {
    const { root, repositories } = await workspace();
    expect((await hideCheckReports([{ cwd: "api", executable: "pytest", args: ["--junitxml=reports/../out/j.xml"], timeoutSeconds: 60 }], root, repositories)).hidden).toEqual(["api/out/j.xml"]);
  });

  it("does nothing for no checks or no repositories", async () => {
    const { root, repositories } = await workspace();
    expect(await hideCheckReports(undefined, root, repositories)).toEqual({ hidden: [], refused: [] });
    expect(await hideCheckReports([], root, repositories)).toEqual({ hidden: [], refused: [] });
    expect(await hideCheckReports([pytest()], root, [])).toEqual({ hidden: [], refused: [] });
  });
});
