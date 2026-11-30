// REPORTS-FOLLOWUPS round 2 (owner go): a check's report file that the repository TRACKS (the base holds it) is not hidden, and a check run rewrites it. After the check, the stage puts it back to its committed version (that path
// only), so the round does not read as "the code changed after its checks ran". A tracked file that is not a declared report still counts as a change of the code. Real Git.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectCommand } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { readCheckTests } from "../../packages/worker/src/verification/check-tests.js";
import { hideCheckReports, holdTrackedReports, restoreTrackedReports, trackedReportRestoredLine } from "../../packages/worker/src/verification/check-report-paths.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function repository(root: string, name: string, files: Record<string, string>) {
  const directory = join(root, "repo", name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { repositoryId: name, directory, baseCommitSha: await git(directory, "rev-parse", "HEAD") };
}
const check = (name: string): ProjectCommand => ({ cwd: `repo/${name}`, executable: "uv", args: ["run", "pytest", "-q", "--junitxml=reports/junit.xml"], timeoutSeconds: 60 });
const workspace = async (): Promise<string> => { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-tracked-"))); roots.push(root); return root; };
const FILES = { "src/app.py": "x = 1\n", "reports/junit.xml": "<testsuite n=\"0\"/>\n", "reports/other.xml": "<other/>\n" };

describe("a tracked check report that a check rewrites", () => {
  it("is put back to its committed version, the candidate does not change, the task goes on and the pull request stays clean", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", FILES);
    const reasons: string[] = [];
    const hiding = await hideCheckReports([check("api")], root, [repo], (_declared, why) => { reasons.push(why); });
    expect(hiding.hidden).toEqual([]);
    expect(hiding.refused).toEqual(["reports/junit.xml"]);
    expect(reasons).toEqual(["already in the repository's code"]);
    await writeFile(join(repo.directory, "src/app.py"), "x = 2\n");
    const before = await readCandidateRepositories([repo]);
    // The check run rewrites the tracked report (a fresh timestamp).
    await writeFile(join(repo.directory, "reports/junit.xml"), "<testsuite n=\"1\" time=\"2026-11-30T09:00:00\"/>\n");
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).not.toEqual(before.map((entry) => entry.treeSha));
    const restored = await restoreTrackedReports([check("api")], root, [repo]);
    expect(restored).toEqual(["api/reports/junit.xml"]);
    expect(trackedReportRestoredLine(restored)).toBe("Rovara put a check report back to the committed version after the checks ran (api/reports/junit.xml).");
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<testsuite n=\"0\"/>\n");
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).toEqual(before.map((entry) => entry.treeSha));
    await commitCandidateWorktree([repo]);
    expect((await git(repo.directory, "diff", "--name-only", repo.baseCommitSha, "HEAD")).split("\n")).toEqual(["src/app.py"]);
    expect(await git(repo.directory, "status", "--porcelain")).toBe("");
    // Nothing to do the next time.
    expect(await restoreTrackedReports([check("api")], root, [repo])).toEqual([]);
  });

  it("touches only the declared report path: another tracked file, and a tracked code file, still count as changes of the code", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", FILES);
    const before = await readCandidateRepositories([repo]);
    await writeFile(join(repo.directory, "reports/junit.xml"), "<rewritten/>\n");
    await writeFile(join(repo.directory, "reports/other.xml"), "<other changed/>\n");
    await writeFile(join(repo.directory, "src/app.py"), "x = 99\n");
    expect(await restoreTrackedReports([check("api")], root, [repo])).toEqual(["api/reports/junit.xml"]);
    expect(await readFile(join(repo.directory, "reports/other.xml"), "utf8")).toBe("<other changed/>\n");
    expect(await readFile(join(repo.directory, "src/app.py"), "utf8")).toBe("x = 99\n");
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).not.toEqual(before.map((entry) => entry.treeSha));
    expect((await git(repo.directory, "diff", "--name-only")).split("\n")).toEqual(["reports/other.xml", "src/app.py"]);
  });

  it("puts the file back when a check deleted it, and keeps an agent's own committed edit as the committed version", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", FILES);
    await rm(join(repo.directory, "reports/junit.xml"));
    expect(await restoreTrackedReports([check("api")], root, [repo])).toEqual(["api/reports/junit.xml"]);
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<testsuite n=\"0\"/>\n");
    await writeFile(join(repo.directory, "reports/junit.xml"), "<agent edit/>\n");
    await git(repo.directory, "commit", "--quiet", "-am", "agent edit");
    await writeFile(join(repo.directory, "reports/junit.xml"), "<rewritten/>\n");
    await restoreTrackedReports([check("api")], root, [repo]);
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<agent edit/>\n");
  });

  it("leaves alone a link at the path and a run whose base is unknown", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", FILES);
    // Unknown base: nothing says the file is the repository's code.
    await writeFile(join(repo.directory, "reports/junit.xml"), "<rewritten/>\n");
    expect(await restoreTrackedReports([check("api")], root, [{ ...repo, baseCommitSha: undefined }])).toEqual([]);
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<rewritten/>\n");
    // A link in place of the file: it is not written through.
    const outside = join(root, "outside.xml");
    await writeFile(outside, "outside\n");
    await rm(join(repo.directory, "reports/junit.xml"));
    await symlink(outside, join(repo.directory, "reports/junit.xml"));
    expect(await restoreTrackedReports([check("api")], root, [repo])).toEqual([]);
    expect(await readFile(outside, "utf8")).toBe("outside\n");
  });

  it("works per repository in one workspace: only the repository whose check rewrote its tracked report is touched", async () => {
    const root = await workspace();
    const first = await repository(root, "sample-api", FILES);
    const second = await repository(root, "sample-agent", FILES);
    await writeFile(join(second.directory, "reports/junit.xml"), "<rewritten/>\n");
    expect(await restoreTrackedReports([check("sample-api"), check("sample-agent")], root, [first, second])).toEqual(["sample-agent/reports/junit.xml"]);
    expect(await git(second.directory, "status", "--porcelain")).toBe("");
  });

  it("S1: a tracked report the agent deleted and committed stays deleted: the file a check wrote is removed again", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", FILES);
    await git(repo.directory, "rm", "--quiet", "-f", "reports/junit.xml");
    await git(repo.directory, "commit", "--quiet", "-m", "delete the report");
    const before = await readCandidateRepositories([repo]);
    await writeFile(join(repo.directory, "reports/junit.xml"), "<written by the check/>\n");
    // The candidate still reads as unchanged while the check's file is held, and the file itself is there for the stage to read.
    const release = await holdTrackedReports([check("api")], root, [repo]);
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).toEqual(before.map((entry) => entry.treeSha));
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<written by the check/>\n");
    expect(await release()).toEqual(["api/reports/junit.xml"]);
    expect(await git(repo.directory, "status", "--porcelain")).toBe("");
    await commitCandidateWorktree([repo]);
    expect((await git(repo.directory, "diff", "--name-only", repo.baseCommitSha, "HEAD")).split("\n")).toEqual(["reports/junit.xml"]);
  });
});

describe("M1: the evidence reads THIS round's report, not the repository's old one", () => {
  const junit = (name: string, failing: boolean): string => `<testsuite name="s" tests="1"><testcase classname="tests.test_app" name="${name}">${failing ? "<failure message=\"x\"/>" : ""}</testcase></testsuite>\n`;
  const names = (tests: Awaited<ReturnType<typeof readCheckTests>>): string => JSON.stringify(tests?.report);

  it("keeps the round's bytes on disk until the stage has read them, then puts the committed version back", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { ...FILES, "reports/junit.xml": junit("test_old", true) });
    const before = await readCandidateRepositories([repo]);
    const roundStart = Date.now() - 1_000;
    await writeFile(join(repo.directory, "reports/junit.xml"), junit("test_new", false));
    const release = await holdTrackedReports([check("api")], root, [repo]);
    // The candidate did not change, and the report on disk (what the evidence, the proof and the browser evidence read) is this round's.
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).toEqual(before.map((entry) => entry.treeSha));
    const read = await readCheckTests(root, check("api"), { notBeforeMs: roundStart });
    expect(names(read)).toContain("test_new");
    expect(names(read)).not.toContain("test_old");
    expect(await release()).toEqual(["api/reports/junit.xml"]);
    expect(await git(repo.directory, "status", "--porcelain")).toBe("");
    expect(names(await readCheckTests(root, check("api")))).toContain("test_old");
  });

  it("an earlier restore (the old order) would have handed the evidence the repository's old results", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { ...FILES, "reports/junit.xml": junit("test_old", true) });
    const roundStart = Date.now() - 1_000;
    await writeFile(join(repo.directory, "reports/junit.xml"), junit("test_new", false));
    await restoreTrackedReports([check("api")], root, [repo]);
    expect(names(await readCheckTests(root, check("api"), { notBeforeMs: roundStart }))).toContain("test_old");
  });
});
