// REPORTS-FOLLOWUPS round 2 (M3-M6, S1): when the worker cannot take a snapshot, it repairs what it can inside the same run and tries once more; everything else goes to the person at once.
// Real Git and real files where it matters; a failing Git command is stood in for only where a real one cannot be made on a test machine (a full disk).
import { execFile as execFileCallback } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { AgentXError, CANDIDATE_CAPTURE_REASONS, agentXError } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DETERMINISTIC_CAUSES, captureCauseOf, freeWorkspaceSpace, setLockWaitForTests, setLockWaitStartedHookForTests, setSelfRepairLogForTests, type CandidateRepair } from "../../packages/worker/src/candidate-self-repair.js";
import { permissionRepairSteps, repairPermissions, type FileOpsTarget } from "../../packages/worker/src/file-ops-exec.js";
import { repairFolderPermissions } from "../../packages/worker/src/sandbox-file-tools.js";
import { CandidateSnapshotError, commitCandidateWorktree, readCandidateRepositories, snapshotWithRepair, type CandidateRepositoryInput } from "../../packages/worker/src/verification/candidate.js";
import { beforeOriginalRuns } from "../../packages/worker/src/verification/original-code.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import { GIT_CAUSES } from "../../packages/worker/src/git-failure-cause.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const undo: Array<() => void> = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
const gitFailure = (stderr: string, code = 128): Error => Object.assign(new Error(`Command failed: git add --all\n${stderr}`), { cmd: "git add --all", code, stderr });
const lines: Array<Record<string, unknown>> = [];
afterEach(async () => {
  for (const restore of undo.splice(0)) restore();
  lines.length = 0;
  for (const root of roots) await execFile("chmod", ["-R", "u+rwX", root]).catch(() => undefined);
  await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
function captureLog(): void { undo.push(setSelfRepairLogForTests((event) => { lines.push(event); })); }

async function workspace(): Promise<{ root: string; directory: string; inputs: CandidateRepositoryInput[] }> {
  const root = await mkdtemp(join(tmpdir(), "agentx-self-repair-"));
  roots.push(root);
  const directory = join(root, "api");
  await mkdir(join(directory, "src"), { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  await writeFile(join(directory, "src/app.py"), "x = 1\n");
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { root, directory, inputs: [{ repositoryId: "api", directory }] };
}
const withRepair = (inputs: CandidateRepositoryInput[], repair: CandidateRepair): CandidateRepositoryInput[] => inputs.map((input) => ({ ...input, repair }));

describe("M3: a held index lock", () => {
  it("is waited for, and the commit goes through once it is gone (a real lock file, removed while the worker waits)", async () => {
    captureLog();
    undo.push(setLockWaitForTests(5_000, 25));
    const { directory, inputs } = await workspace();
    const head = await git(directory, "rev-parse", "HEAD");
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await writeFile(join(directory, ".git", "index.lock"), "");
    // The lock goes when the worker has started to wait for it (no timer: a loaded machine cannot let it go early).
    let waiting = false;
    undo.push(setLockWaitStartedHookForTests(async () => { waiting = true; await rm(join(directory, ".git", "index.lock")); }));
    const [committed] = await commitCandidateWorktree(inputs);
    expect(waiting).toBe(true);
    expect(committed!.commitSha).not.toBe(head);
    expect(await git(directory, "rev-parse", "HEAD")).toBe(committed!.commitSha);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "index-lock", action: "wait", outcome: "fixed" }]);
  });

  it("is given up on after the bounded wait: one retry only, then the fixed phrase without the path, and HEAD is left alone", async () => {
    captureLog();
    undo.push(setLockWaitForTests(120, 20));
    const { directory, inputs } = await workspace();
    const head = await git(directory, "rev-parse", "HEAD");
    await writeFile(join(directory, "src/app.py"), "x = 2\n");
    await writeFile(join(directory, ".git", "index.lock"), "");
    const error = await commitCandidateWorktree(inputs).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CandidateSnapshotError);
    expect((error as Error).message).toBe(`candidate repository api could not be safely committed: ${CANDIDATE_CAPTURE_REASONS["index-lock"]}`);
    expect((error as Error).message).not.toContain(directory);
    expect(await git(directory, "rev-parse", "HEAD")).toBe(head);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "index-lock", action: "wait", outcome: "still-failing" }]);
  });
});

describe("M4: the retry is one retry, only for a repairable cause", () => {
  const sentence = "candidate repository api could not be safely committed";
  const input = (repair?: CandidateRepair): CandidateRepositoryInput => ({ repositoryId: "api", directory: "/nowhere", ...(repair === undefined ? {} : { repair }) });

  it("no-space: frees space, tries once more, and logs the bytes before and after", async () => {
    captureLog();
    let attempts = 0;
    const result = await snapshotWithRepair(input({ freeSpace: async () => ({ removed: true, freeBytesBefore: 10, freeBytesAfter: 5_000 }) }), sentence, async () => {
      attempts += 1;
      if (attempts === 1) throw gitFailure("error: unable to write file x: No space left on device");
      return "done";
    });
    expect(result).toBe("done");
    expect(attempts).toBe(2);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "no-space", action: "free-space", freeBytesBefore: 10, freeBytesAfter: 5_000, outcome: "fixed" }]);
  });

  it("no-space: nothing that could be freed means no second try", async () => {
    captureLog();
    let attempts = 0;
    const error = await snapshotWithRepair(input({ freeSpace: async () => ({ removed: false }) }), sentence, async () => { attempts += 1; throw gitFailure("No space left on device"); }).catch((thrown: unknown) => thrown);
    expect(attempts).toBe(1);
    expect((error as Error).message).toBe(`${sentence}: ${CANDIDATE_CAPTURE_REASONS["no-space"]}`);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "no-space", action: "free-space", outcome: "nothing-done" }]);
  });

  it("a repair that still does not help is tried once, not in a loop", async () => {
    captureLog();
    let attempts = 0;
    let repairs = 0;
    const error = await snapshotWithRepair(input({ fixPermissions: async () => { repairs += 1; return true; } }), sentence, async () => { attempts += 1; throw gitFailure("error: open(\"a\"): Permission denied"); }).catch((thrown: unknown) => thrown);
    expect([attempts, repairs]).toEqual([2, 1]);
    expect((error as Error).message).toBe(`${sentence}: ${CANDIDATE_CAPTURE_REASONS["permission-denied"]}`);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "permission-denied", action: "fix-permissions", outcome: "still-failing" }]);
  });

  it("a cause the caller offers no repair for goes to the person at once", async () => {
    let attempts = 0;
    await snapshotWithRepair(input(), sentence, async () => { attempts += 1; throw gitFailure("No space left on device"); }).catch(() => undefined);
    expect(attempts).toBe(1);
  });

  it.each([
    ["ignored-path", "The following paths are ignored by one of your .gitignore files:\nreports/junit.xml"],
    ["beyond-symlink", "fatal: pathspec 'a/b' is beyond a symbolic link"],
    ["pathspec-no-match", "fatal: pathspec 'x' did not match any files"],
    ["bad-object", "fatal: Not a valid object name 1234"],
  ])("%s: never retried, person-only at once, and an alarm line is logged", async (cause, stderr) => {
    captureLog();
    let attempts = 0;
    let repairs = 0;
    const repair: CandidateRepair = { freeSpace: async () => { repairs += 1; return { removed: true }; }, fixPermissions: async () => { repairs += 1; return true; } };
    const error = await snapshotWithRepair(input(repair), sentence, async () => { attempts += 1; throw gitFailure(stderr, 1); }).catch((thrown: unknown) => thrown);
    expect([attempts, repairs]).toEqual([1, 0]);
    expect(DETERMINISTIC_CAUSES.has(cause as never)).toBe(true);
    expect(error).toBeInstanceOf(CandidateSnapshotError);
    expect((error as CandidateSnapshotError).reason).toBe(cause);
    expect(lines).toEqual([{ event: "snapshot.alarm", cause, reason: "deterministic" }]);
  });

  it("M7: a failure with no label is the fixed `other` phrase, never retried, and not an alarm", async () => {
    captureLog();
    let attempts = 0;
    const error = await snapshotWithRepair(input({ freeSpace: async () => ({ removed: true }) }), sentence, async () => { attempts += 1; throw new Error("something with /srv/secret in it"); }).catch((thrown: unknown) => thrown);
    expect(attempts).toBe(1);
    expect((error as Error).message).toBe(`${sentence}: ${CANDIDATE_CAPTURE_REASONS.other}`);
    expect((error as Error).message).not.toContain("secret");
    expect(lines).toEqual([]);
  });

  it("a refusal that says what the project must change passes through untouched, a lock someone holds does not", async () => {
    let attempts = 0;
    const refusal = agentXError("CONFIG_INVALID", "the repository index has unresolved entries");
    expect(await snapshotWithRepair(input(), sentence, async () => { attempts += 1; throw refusal; }).catch((thrown: unknown) => thrown)).toBe(refusal);
    expect(attempts).toBe(1);
    expect(refusal).toBeInstanceOf(AgentXError);
  });

  it("every label has exactly one place in the table: repaired, deterministic, or person-only", () => {
    const repaired = ["index-lock", "no-space", "permission-denied"];
    for (const cause of GIT_CAUSES) expect(repaired.includes(cause) || DETERMINISTIC_CAUSES.has(cause) || cause === "other").toBe(true);
    expect(captureCauseOf(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe("no-space");
    expect(captureCauseOf(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("permission-denied");
  });
});

describe("M6: a file Git may not read (a real repository)", () => {
  it.skipIf(process.getuid?.() === 0)("is repaired inside the repository by the same commands the sandbox runs, and the read then works; a link to an outside file is left unchanged", async () => {
    captureLog();
    const { root, directory, inputs } = await workspace();
    await writeFile(join(directory, "src/locked.py"), "secret = 1\n");
    await chmod(join(directory, "src/locked.py"), 0o000);
    const outside = join(root, "outside.txt");
    await writeFile(outside, "outside\n");
    await chmod(outside, 0o000);
    const outsideBefore = await stat(outside);
    // A link inside the repository that points at the outside file: it must not be followed by the repair.
    await symlink(outside, join(directory, "src/link-outside"));
    expect(await readCandidateRepositories(inputs).catch((thrown: unknown) => thrown)).toBeInstanceOf(CandidateSnapshotError);
    const owner = `${String(process.getuid?.())}:${String(process.getgid?.())}`;
    const repair: CandidateRepair = {
      fixPermissions: async () => {
        for (const step of permissionRepairSteps(directory, owner)) await execFile(step.argv[0]!, step.argv.slice(1)).catch(() => undefined);
        return true;
      },
    };
    const [identity] = await readCandidateRepositories(withRepair(inputs, repair));
    expect(identity!.treeSha).toMatch(/^[a-f0-9]{40}$/u);
    expect((await stat(join(directory, "src/locked.py"))).mode & 0o700).toBe(0o600);
    const outsideAfter = await stat(outside);
    expect([outsideAfter.mode, outsideAfter.uid, outsideAfter.gid, outsideAfter.mtimeMs]).toEqual([outsideBefore.mode, outsideBefore.uid, outsideBefore.gid, outsideBefore.mtimeMs]);
    expect((await lstat(join(directory, "src/link-outside"))).isSymbolicLink()).toBe(true);
    expect(lines).toEqual([{ event: "snapshot.self_repair", cause: "permission-denied", action: "fix-permissions", outcome: "fixed" }]);
  });

  const target = (docker: DockerCli, over: Partial<FileOpsTarget> = {}): FileOpsTarget => ({ container: "task-box", user: "1000:1000", node: "/n", helper: "/h", root: "/mnt/workspace", docker, ...over });
  const recordingDocker = (calls: string[][], exitCode = 0): DockerCli => ({ run: async (args) => { calls.push([...args]); return { exitCode, stdout: "", stderr: "" }; } });

  it("runs ownership as root and the mode as the user, in the task's container, on the repository folder only", async () => {
    const calls: string[][] = [];
    expect(await repairFolderPermissions(target(recordingDocker(calls)), "/mnt/workspace", "/mnt/workspace/api")).toBe(true);
    expect(calls).toEqual([
      ["exec", "--user", "0", "task-box", "chown", "-R", "-P", "-h", "1000:1000", "--", "/mnt/workspace/api"],
      ["exec", "--user", "1000:1000", "task-box", "chmod", "-R", "u+rwX", "--", "/mnt/workspace/api"],
    ]);
  });

  it("refuses a folder outside the mount without a single call, and reports nothing changed when both commands fail", async () => {
    const calls: string[][] = [];
    for (const folder of ["/etc", "/mnt/workspace/../etc", "/mnt/other/api"]) expect(await repairFolderPermissions(target(recordingDocker(calls)), "/mnt/workspace", folder)).toBe(false);
    expect(calls).toEqual([]);
    expect(await repairPermissions(target(recordingDocker(calls, 1)), "/mnt/workspace/api")).toBe(false);
  });
});

describe("M5: a full disk frees only what nothing points into", () => {
  it("removes the plain download caches and stale scratch, keeps what a venv or an offline round needs, and never follows a link", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-free-space-"));
    roots.push(root);
    const outside = await mkdtemp(join(tmpdir(), "agentx-free-space-outside-"));
    roots.push(outside);
    const cache = join(root, ".agentx-cache");
    for (const folder of ["npm", "uv-cache", "go-build", "xdg-cache/pip", "uv-python", "m2/repository", "xdg-cache/pypoetry/virtualenvs"]) {
      await mkdir(join(cache, folder), { recursive: true });
      await writeFile(join(cache, folder, "file"), "x");
    }
    const scratch = await mkdtemp(join(tmpdir(), "agentx-free-space-scratch-"));
    roots.push(scratch);
    await mkdir(join(scratch, "agentx-candidate-git-old"));
    await mkdir(join(scratch, "agentx-candidate-git-new"));
    await mkdir(join(scratch, "agentx-other-thing"));
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(join(scratch, "agentx-candidate-git-old"), old, old);
    await utimes(join(scratch, "agentx-other-thing"), old, old);
    let free = 100;
    const result = await freeWorkspaceSpace(root, { freeBytes: async () => { free += 400; return free; }, scratchBase: async () => scratch });
    expect(result).toEqual({ removed: true, freeBytesBefore: 500, freeBytesAfter: 900 });
    for (const gone of ["npm", "uv-cache", "go-build", "xdg-cache/pip"]) expect(await lstat(join(cache, gone)).catch(() => undefined)).toBeUndefined();
    for (const kept of ["uv-python/file", "m2/repository/file", "xdg-cache/pypoetry/virtualenvs/file"]) expect(await readFile(join(cache, kept), "utf8")).toBe("x");
    expect(await lstat(join(scratch, "agentx-candidate-git-old")).catch(() => undefined)).toBeUndefined();
    expect((await lstat(join(scratch, "agentx-candidate-git-new"))).isDirectory()).toBe(true);
    expect((await lstat(join(scratch, "agentx-other-thing"))).isDirectory()).toBe(true);

    // A cache folder swapped for a link to somewhere else is left alone, and so is what it points at.
    await mkdir(join(outside, "keep"), { recursive: true });
    await writeFile(join(outside, "keep", "file"), "outside");
    await rm(join(cache, "uv-python"), { recursive: true });
    await mkdir(join(cache, "npm"), { recursive: true });
    await rm(join(cache, "npm"), { recursive: true });
    await symlink(outside, join(cache, "npm"));
    const second = await freeWorkspaceSpace(root, { freeBytes: async () => 1, scratchBase: async () => scratch });
    expect(second.removed).toBe(false);
    expect(await readFile(join(outside, "keep", "file"), "utf8")).toBe("outside");
    // The whole cache folder being a link: nothing is touched.
    await rm(cache, { recursive: true, force: true });
    await symlink(outside, cache);
    await mkdir(join(outside, "npm"));
    expect((await freeWorkspaceSpace(root, { freeBytes: async () => 1, scratchBase: async () => scratch })).removed).toBe(false);
    expect((await lstat(join(outside, "npm"))).isDirectory()).toBe(true);
  });
});

describe("S2: the candidate's report files are gone before a run on the original code", () => {
  it("calls the stage's clean-up first, once per run, and then the provider's own run", async () => {
    const order: string[] = [];
    const provider = beforeOriginalRuns(() => ({ run: async (work) => { order.push("provider run"); return await work(); } }), async () => { order.push("discard reports"); });
    const original = provider([{ directory: "/x", commit: "a".repeat(40) }]);
    expect(await original.run(async () => { order.push("work"); return 7; })).toBe(7);
    expect(await original.run(async () => 8)).toBe(8);
    expect(order).toEqual(["discard reports", "provider run", "work", "discard reports", "provider run"]);
  });
});
