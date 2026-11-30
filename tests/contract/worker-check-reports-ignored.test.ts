// Check reports v2. A check's report file is hidden from every candidate snapshot with an exclude pathspec, and `git add` refuses an exclude pathspec that names a path the repository's .gitignore already ignores ("The following
// paths are ignored by one of your .gitignore files"), once the ignored folder exists. So a path Git already ignores is never hidden (it is outside the snapshot anyway), judged again on every snapshot by the same isolated Git the add runs
// in; a hidden path whose parent became a link is left out of the excludes too. Both used to make every later snapshot and commit fail ("not a readable Git worktree" / "could not be safely committed").
import { execFile as execFileCallback } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectCommand } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { addWorkTree, hiddenPathPlan, hiddenPathsToExclude, withIsolatedGit, type IsolatedGit } from "../../packages/worker/src/isolated-git.js";
import { gitOriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { describeFailure } from "../../packages/worker/src/worker-log.js";
import { hideCheckReports } from "../../packages/worker/src/verification/check-report-paths.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function repository(root: string, name: string, files: Record<string, string>): Promise<{ repositoryId: string; directory: string }> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { repositoryId: name, directory };
}

async function workspace(files: Record<string, string> = { "src/app.py": "x = 1\n" }): Promise<{ root: string; directory: string; repositories: Array<{ repositoryId: string; directory: string }> }> {
  const root = await mkdtemp(join(tmpdir(), "agentx-reports-v2-"));
  roots.push(root);
  const api = await repository(root, "api", files);
  return { root, directory: api.directory, repositories: [api] };
}

const pytest: ProjectCommand = { cwd: "api", executable: "uv", args: ["run", "pytest", "-q", "--junitxml=reports/junit.xml"], timeoutSeconds: 60 };
let counter = 0;
const runCheck = async (directory: string): Promise<void> => {
  await mkdir(join(directory, "reports"), { recursive: true });
  await writeFile(join(directory, "reports/junit.xml"), `<testsuite timestamp="${String(counter += 1)}"/>\n`);
};
const committedFiles = (directory: string): Promise<string> => git(directory, "ls-tree", "-r", "--name-only", "HEAD");

describe("a report path the repository's .gitignore already ignores", () => {
  it("snapshots and commits once reports/ exists (the beta failure), and the report is not committed", async () => {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    expect((await hideCheckReports([pytest], root, repositories)).hidden).toEqual(["api/reports/junit.xml"]);
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(baseline);
    await runCheck(directory);
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(baseline);
    await runCheck(directory);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    const changed = (await readCandidateRepositories(repositories))[0]!.treeSha;
    expect(changed).not.toBe(baseline);
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(directory)).toBe(".gitignore\nsrc/app.py");
  });

  it("keeps a report that is NOT ignored out of the candidate, as before", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest], root, repositories);
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    await runCheck(directory);
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(baseline);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(directory)).toBe("src/app.py");
  });

  it("is judged on every snapshot: a .gitignore edited after the path was hidden, in either direction", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest], root, repositories);
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    await runCheck(directory);
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(baseline);
    // The agent now ignores the folder (untracked .gitignore: it is a code change, the report still is not one).
    await writeFile(join(directory, ".gitignore"), "reports/\n");
    const ignored = (await readCandidateRepositories(repositories))[0]!.treeSha;
    expect(await git(directory, "ls-tree", "-r", "--name-only", ignored)).toBe(".gitignore\nsrc/app.py");
    // And takes the line out again: the report is hidden once more rather than counted.
    await writeFile(join(directory, ".gitignore"), "# nothing\n");
    await runCheck(directory);
    expect(await git(directory, "ls-tree", "-r", "--name-only", (await readCandidateRepositories(repositories))[0]!.treeSha)).toBe(".gitignore\nsrc/app.py");
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(directory)).toBe(".gitignore\nsrc/app.py");
  });

  it("plans a tracked path under an ignored folder as a restore, not an exclude (Git refuses that exclude)", async () => {
    const { directory } = await workspace({ "src/app.py": "x = 1\n", "lessons/a.md": "one\n" });
    await writeFile(join(directory, ".gitignore"), "lessons/\n");
    await withIsolatedGit(directory, "read", async (isolated) => {
      await isolated.text(["read-tree", await isolated.headCommit()]);
      const plan = await hiddenPathPlan(isolated, "temporary", ["lessons/a.md", "lessons/new.md", "src/app.py"]);
      expect(plan).toEqual({ exclude: ["src/app.py"], restore: ["lessons/a.md"] });
    });
  });

  it("P2: a report the agent force-committed under an ignored folder still snapshots and commits, and the snapshot never stages an edit to it", async () => {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    expect((await hideCheckReports([pytest], root, repositories)).hidden).toEqual(["api/reports/junit.xml"]);
    await runCheck(directory);
    await git(directory, "add", "-f", "reports/junit.xml");
    await git(directory, "commit", "--quiet", "-m", "agent commits the report");
    const head = await git(directory, "rev-parse", "HEAD^{tree}");
    const committedReport = await git(directory, "rev-parse", "HEAD:reports/junit.xml");
    // Unmodified, then a fresh report from the next check run, then a deleted one: the report entry stays as HEAD has it each time.
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(head);
    await runCheck(directory);
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(head);
    await rm(join(directory, "reports/junit.xml"));
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(head);
    await runCheck(directory);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    const changed = (await readCandidateRepositories(repositories))[0]!.treeSha;
    expect(await git(directory, "rev-parse", `${changed}:reports/junit.xml`)).toBe(committedReport);
    expect(await git(directory, "diff-tree", "-r", "--name-only", head, changed)).toBe("src/app.py");
    await commitCandidateWorktree(repositories);
    expect(await git(directory, "diff-tree", "-r", "--name-only", "HEAD~1", "HEAD")).toBe("src/app.py");
    expect(await git(directory, "rev-parse", "HEAD:reports/junit.xml")).toBe(committedReport);
  });
});

describe("a report path that starts with a colon (review S2)", () => {
  const colon: ProjectCommand = { cwd: "api", executable: "uv", args: ["run", "pytest", "-q", "--junitxml=:colon.xml"], timeoutSeconds: 60 };
  it.each([
    ["ignored by the .gitignore", ".gitignore", ":colon.xml\n"],
    ["not ignored", "NOTES.md", "notes\n"],
  ])("is read as a literal path when %s", async (_name, file, text) => {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", [file]: text });
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    expect((await hideCheckReports([colon], root, repositories)).hidden).toEqual(["api/:colon.xml"]);
    await writeFile(join(directory, ":colon.xml"), "<x/>\n");
    expect((await readCandidateRepositories(repositories))[0]!.treeSha).toBe(baseline);
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(directory)).toBe(`${file}\nsrc/app.py`.split("\n").sort().join("\n"));
  });
  it("maps the answer back to the path as declared", async () => {
    const { directory } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": ":ign.xml\n" });
    await withIsolatedGit(directory, "read", async (isolated) => {
      await isolated.text(["read-tree", await isolated.headCommit()]);
      expect(await hiddenPathPlan(isolated, "temporary", [":ign.xml", ":keep.xml"])).toEqual({ exclude: [":keep.xml"], restore: [] });
    });
  });
});

describe("a parent of a hidden path turned into a link after the path was hidden (review S1)", () => {
  it("snapshots and commits still read; the link itself is code the review sees", async () => {
    const { root, directory, repositories } = await workspace();
    await hideCheckReports([pytest], root, repositories);
    await runCheck(directory);
    await rm(join(directory, "reports"), { recursive: true, force: true });
    await symlink("src", join(directory, "reports"));
    const tree = (await readCandidateRepositories(repositories))[0]!.treeSha;
    expect(await git(directory, "ls-tree", "-r", "--name-only", tree)).toBe("reports\nsrc/app.py");
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(directory)).toBe("reports\nsrc/app.py");
  });
});

describe("several repositories (the beta shape)", () => {
  it("an unchanged repository with an ignored reports/ passes next to a changed one", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-reports-v2-multi-"));
    roots.push(root);
    const api = await repository(root, "api", { "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    const web = await repository(root, "web", { "index.ts": "export {};\n" });
    const repositories = [api, web];
    const vitest: ProjectCommand = { cwd: "web", executable: "npx", args: ["vitest", "run", "--reporter=junit", "--outputFile=out/junit.xml"], timeoutSeconds: 60 };
    const hiding = await hideCheckReports([pytest, vitest], root, repositories);
    expect(hiding.hidden).toEqual(["api/reports/junit.xml", "web/out/junit.xml"]);
    const apiTree = await git(api.directory, "rev-parse", "HEAD^{tree}");
    await runCheck(api.directory);
    await mkdir(join(web.directory, "out"), { recursive: true });
    await writeFile(join(web.directory, "out/junit.xml"), "<x/>\n");
    await writeFile(join(web.directory, "index.ts"), "export const changed = 1;\n");
    const candidates = await readCandidateRepositories(repositories);
    expect(candidates.map((entry) => entry.repositoryId)).toEqual(["api", "web"]);
    expect(candidates[0]!.treeSha).toBe(apiTree);
    await commitCandidateWorktree(repositories);
    expect(await committedFiles(api.directory)).toBe(".gitignore\nsrc/app.py");
    expect(await committedFiles(web.directory)).toBe("index.ts");
    expect(await git(web.directory, "log", "--format=%s", "-1")).not.toBe("baseline");
  });
});

describe("the ignore check fails closed", () => {
  const fake = (error: unknown, stdout = ""): IsolatedGit => ({ text: async () => { if (error === undefined) return stdout; throw error as Error; } }) as unknown as IsolatedGit;
  it("treats exit 0 as ignored paths, exit 1 as none, and anything else as a clear failure", async () => {
    expect(await hiddenPathsToExclude(fake(undefined, "a\0"), "temporary", ["a", "b"])).toEqual(["b"]);
    expect(await hiddenPathsToExclude(fake(Object.assign(new Error("exit 1"), { code: 1, stdout: "" })), "temporary", ["a", "b"])).toEqual(["a", "b"]);
    const failure = Object.assign(new Error("exit 128"), { code: 128, stderr: "fatal: bad config" });
    await expect(hiddenPathsToExclude(fake(failure), "temporary", ["a"])).rejects.toThrow(/could not tell which hidden paths Git already ignores/u);
    const thrown = await hiddenPathsToExclude(fake(failure), "temporary", ["a"]).catch((error: unknown) => error);
    expect((thrown as Error).cause).toBe(failure);
    await expect(hiddenPathsToExclude(fake(Object.assign(new Error("spawn"), { code: "ENOENT" })), "temporary", ["a"])).rejects.toThrow(/could not tell/u);
  });
  it("runs nothing when nothing is hidden", async () => {
    expect(await hiddenPathsToExclude(fake(new Error("must not run")), "temporary", [])).toEqual([]);
  });
});

describe("the real git failure reaches the worker log", () => {
  it("a candidate read that fails on git carries its cause, and describeFailure labels it without the text", async () => {
    const { directory, repositories } = await workspace();
    // Remove the baseline commit's tree object: Git cannot read the tree, which is a real failed command under the candidate's generic "not a readable Git worktree".
    const tree = await git(directory, "rev-parse", "HEAD^{tree}");
    await execFile("git", ["-C", directory, "repack", "-a", "-d", "-q"]).catch(() => undefined);
    await rm(join(directory, ".git/objects", tree.slice(0, 2), tree.slice(2)), { force: true });
    for (const pack of (await readdir(join(directory, ".git/objects/pack")).catch(() => [] as string[]))) await rm(join(directory, ".git/objects/pack", pack), { force: true });
    const error = await readCandidateRepositories(repositories).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(/is not a readable Git worktree/u);
    expect((error as Error).cause).toBeInstanceOf(Error);
    const described = describeFailure(error);
    expect(described).toMatchObject({ errorClass: "git", gitCause: expect.any(String) as string });
    expect(JSON.stringify(described)).not.toContain(directory);
  });
});

describe("the original-code round trip leaves a hidden report as the agent has it (recheck R1)", () => {
  /** The agent force-commits the report after the task started (so HEAD holds it, and `.gitignore` keeps ignoring its folder), then edits it on disk. */
  async function committedReport(ignore: string): Promise<{ directory: string; start: string; repositories: Array<{ repositoryId: string; directory: string }> }> {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": ignore });
    const start = await git(directory, "rev-parse", "HEAD");
    expect((await hideCheckReports([pytest], root, repositories)).hidden).toEqual(["api/reports/junit.xml"]);
    await runCheck(directory);
    await git(directory, "add", "-f", "reports/junit.xml");
    await git(directory, "commit", "--quiet", "-m", "agent commits the report");
    await writeFile(join(directory, "reports/junit.xml"), "<testsuite edited=\"by the check run\"/>\n");
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    return { directory, start, repositories };
  }

  it.each([["reports/\n", "under an ignored folder"], ["# nothing ignored\n", "that no ignore rule matches"]])("never deletes a report the agent committed, %s", async (ignore) => {
    const { directory, start } = await committedReport(ignore);
    const report = join(directory, "reports/junit.xml");
    const before = await readFile(report, "utf8");
    const status = await git(directory, "status", "--porcelain", "--untracked-files=all");
    const seen = await gitOriginalCode([{ directory: await realpath(directory), commit: start }]).run(async () => ({ source: await readFile(join(directory, "src/app.py"), "utf8") }));
    // The source shows the original code during the run, and is the agent's again after it.
    expect(seen.source).toBe("x = 1\n");
    expect(await readFile(join(directory, "src/app.py"), "utf8")).toBe("x = 2\n");
    expect(await readFile(report, "utf8")).toBe(before);
    expect(await git(directory, "status", "--porcelain", "--untracked-files=all")).toBe(status);
  });
});

describe("an intent-to-add report keeps being one (recheck R2)", () => {
  it("is not written back as an empty file: the work index still holds it as intent-to-add and the tree leaves it out", async () => {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    expect((await hideCheckReports([pytest], root, repositories)).hidden).toEqual(["api/reports/junit.xml"]);
    await runCheck(directory);
    await git(directory, "add", "-N", "-f", "reports/junit.xml");
    const baseline = await git(directory, "rev-parse", "HEAD^{tree}");
    const inspected = await withIsolatedGit(directory, "write", async (isolated) => {
      // The "work" index of the original-code round trip: a copy of the repository's own index.
      await copyFile(join(directory, ".git/index"), join(isolated.scratch, "work-index"));
      await addWorkTree(isolated, "work", []);
      return {
        tree: (await isolated.text(["write-tree"], { index: "work" })).trim(),
        added: (await isolated.text(["diff-files", "--name-only", "--diff-filter=A", "-z"], { index: "work" })).split("\0").filter(Boolean),
      };
    });
    expect(inspected.tree).toBe(baseline);
    expect(inspected.added).toEqual(["reports/junit.xml"]);
  });

  it("keeps the report's content on disk through the original-code round trip", async () => {
    const { root, directory, repositories } = await workspace({ "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    const start = await git(directory, "rev-parse", "HEAD");
    await hideCheckReports([pytest], root, repositories);
    await runCheck(directory);
    await git(directory, "add", "-N", "-f", "reports/junit.xml");
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    const before = await readFile(join(directory, "reports/junit.xml"), "utf8");
    await gitOriginalCode([{ directory: await realpath(directory), commit: start }]).run(async () => undefined);
    expect(await readFile(join(directory, "reports/junit.xml"), "utf8")).toBe(before);
    expect(await git(directory, "status", "--porcelain", "--untracked-files=all")).toContain("src/app.py");
  });
});
