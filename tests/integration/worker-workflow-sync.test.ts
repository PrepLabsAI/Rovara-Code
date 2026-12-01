// Rovara Code (Plan 6 Task 17), with real Git: the worker merges the base branch into a workflow task's pull request branch (`git merge --no-ff`, never a rebase or a force-push), pushes only to the
// task's own branch on the head it was told, returns the merged tree, and on a conflict returns the conflicting files and leaves the merge's files in the workspace. A conflict round's fix is then
// pushed as a merge commit of exactly the reviewed tree.
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { WorkerInvocationSchema, type WorkerInvocation } from "@agentx/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowGitFileTransportForTests } from "../../packages/worker/src/git.js";
import { lockfileLocationIsPlain, lockfileReadHookForTests, maintainPullRequest } from "../../packages/worker/src/maintain-pull-request.js";
import { temporaryIndexTree } from "../../packages/worker/src/publish.js";
import { restoreFixStart } from "../../packages/worker/src/fix-start.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

let disallowFileTransport: () => void = () => undefined;
beforeEach(async () => {
  disallowFileTransport = allowGitFileTransportForTests();
  const home = await mkdtemp(join(tmpdir(), "agentx-git-home-"));
  temporaryDirectories.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
});
afterEach(async () => {
  disallowFileTransport();
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

type Maintain = Extract<WorkerInvocation, { kind: "maintain" }>;
/** Nothing is left running in the test's workspace, and no containers: the seams of a workflow push. */
const seams = { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) };
const sink = () => vi.fn(async () => ({ url: "https://github.com/example/demo/pull/7", state: "open" as const, reconciled: false }));
const parentsOf = async (directory: string, commitSha: string): Promise<string[]> => (await git(directory, ["rev-list", "--parents", "-n", "1", commitSha])).trim().split(" ").slice(1);
const remoteHead = async (fixture: Fixture): Promise<string> => (await git(fixture.bare, ["rev-parse", `refs/heads/${fixture.headBranch}`])).trim();

describe("a workflow task's merge of the base branch", () => {
  it("merges exactly the base commit it was told, with a merge commit whose first parent is the old head, and pushes it as a fast-forward of the task's own branch", async () => {
    const fixture = await createFixture();
    const base = await advanceBase(fixture, "UPSTREAM.md", "first change\n");
    // The base moves on again after the broker chose its commit: the merge takes exactly the commit it was told.
    const tip = await advanceBase(fixture, "LATER.md", "later change\n");
    expect(tip).not.toBe(base);
    const update = sink();
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update });
    expect(result).toMatchObject({ action: "sync", previousCommit: fixture.pullRequestHead, reconciled: false });
    expect(result.conflicts).toBeUndefined();
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, base]);
    // The remote's old head is an ancestor of the new one: a fast-forward, nothing rewritten.
    await expect(git(fixture.checkout, ["merge-base", "--is-ancestor", fixture.pullRequestHead, result.commit])).resolves.toBe("");
    expect(await remoteHead(fixture)).toBe(result.commit);
    // The merged tree is reported, and is the commit's.
    expect(result.treeSha).toBe((await git(fixture.checkout, ["rev-parse", `${result.commit}^{tree}`])).trim());
    expect(await readFile(join(fixture.checkout, "UPSTREAM.md"), "utf8")).toBe("first change\n");
    await expect(readFile(join(fixture.checkout, "LATER.md"), "utf8")).rejects.toThrow();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ action: "sync", previousCommit: fixture.pullRequestHead, commit: result.commit }));
    // Nothing but the task's own branch was written, and the base is as it was.
    expect((await git(fixture.bare, ["rev-parse", "refs/heads/main"])).trim()).toBe(tip);
  });

  it("pushes nothing when the branch already has the base commit: the head stays and the result says so", async () => {
    const fixture = await createFixture();
    const update = sink();
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.baseCommit), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update });
    expect(result).toMatchObject({ action: "sync", commit: fixture.pullRequestHead, reconciled: true });
    expect(result.conflicts).toBeUndefined();
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
  });

  it("refuses a base commit that is not part of the base branch, and one it does not have, before anything is pushed", async () => {
    const fixture = await createFixture();
    await advanceBase(fixture, "UPSTREAM.md", "first change\n");
    // A commit that is in the workspace but on no part of the base branch's history.
    await git(fixture.checkout, ["checkout", "--orphan", "stray"]);
    await commit(fixture.checkout, "stray");
    const stray = (await git(fixture.checkout, ["rev-parse", "HEAD"])).trim();
    await git(fixture.checkout, ["checkout", "--force", fixture.headBranch]);
    for (const base of [stray, "e".repeat(40)]) {
      const update = sink();
      await expect(maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update }), base).rejects.toThrow(/STALE_FENCE: the base commit is not part of the base branch/);
      expect(update).not.toHaveBeenCalled();
      expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    }
  });

  it("refuses when the branch moved (a person pushed), and never pushes over it", async () => {
    const fixture = await createFixture();
    const base = await advanceBase(fixture, "UPSTREAM.md", "first change\n");
    await git(fixture.seed, ["fetch", "origin", fixture.headBranch]);
    await git(fixture.seed, ["checkout", "-B", "someone-else", "FETCH_HEAD"]);
    await writeFile(join(fixture.seed, "THEIRS.md"), "their commit\n", "utf8");
    await git(fixture.seed, ["add", "THEIRS.md"]);
    await commit(fixture.seed, "their commit");
    await git(fixture.seed, ["push", "origin", `someone-else:${fixture.headBranch}`]);
    const moved = await remoteHead(fixture);
    const update = sink();
    await expect(maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update })).rejects.toThrow(/STALE_FENCE: pull request head changed/);
    expect(update).not.toHaveBeenCalled();
    expect(await remoteHead(fixture)).toBe(moved);
  });

  it("looks at the branch again right before the push and refuses when it moved meanwhile", async () => {
    const fixture = await createFixture({ gates: true });
    const base = await advanceBase(fixture, "UPSTREAM.md", "first change\n");
    let moved = "";
    const update = sink();
    await expect(maintainPullRequest({
      rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update,
      codeBuildSink: async (request) => {
        await git(fixture.seed, ["fetch", "origin", fixture.headBranch]);
        await git(fixture.seed, ["checkout", "-B", "someone-else", "FETCH_HEAD"]);
        await writeFile(join(fixture.seed, "THEIRS.md"), "their commit\n", "utf8");
        await git(fixture.seed, ["add", "THEIRS.md"]);
        await commit(fixture.seed, "their commit");
        await git(fixture.seed, ["push", "origin", `someone-else:${fixture.headBranch}`]);
        moved = (await git(fixture.bare, ["rev-parse", `refs/heads/${fixture.headBranch}`])).trim();
        return { gate: request.gate, projectName: request.projectName, buildId: `${request.projectName}:${crypto.randomUUID()}`, status: "SUCCEEDED", requestedSourceVersion: request.commit, resolvedSourceVersion: request.commit };
      },
    })).rejects.toThrow(/STALE_FENCE: pull request head changed/);
    expect(update).not.toHaveBeenCalled();
    expect(await remoteHead(fixture)).toBe(moved);
  });

  it("returns the conflicting files, pushes nothing, and leaves the merge's files in the workspace", async () => {
    const fixture = await createFixture({ conflict: true });
    const base = fixture.conflictBase!;
    const update = sink();
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update });
    expect(result).toMatchObject({ action: "sync", commit: fixture.pullRequestHead, previousCommit: fixture.pullRequestHead, reconciled: true, conflicts: ["README.md"] });
    expect(result.treeSha).toBeUndefined();
    // The workspace holds the merge's files: the conflicting one carries the markers, the index holds nothing unmerged (a candidate can be captured), and the branch is on a local merge commit of
    // the head and the base commit (so the history holds the base the round is reviewed against), never pushed.
    expect((await git(fixture.checkout, ["diff", "--name-only", "--diff-filter=U"])).trim()).toBe("");
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
    expect(await parentsOf(fixture.checkout, "HEAD")).toEqual([fixture.pullRequestHead, base]);
    const marked = await readFile(join(fixture.checkout, "README.md"), "utf8");
    expect(marked).toContain("<<<<<<<");
    expect(marked).toContain(">>>>>>>");
    expect((await git(fixture.checkout, ["branch", "--show-current"])).trim()).toBe(fixture.headBranch);
    // Nothing was pushed, and the sink was told only that the head is as it was (so the broker has the pull request's link and state).
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ previousCommit: fixture.pullRequestHead, commit: fixture.pullRequestHead }));
  });

  it("names a file whose name has a space or a quote as it is", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: 'odd "name" here.md' });
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.conflictBase!), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result.conflicts).toEqual(['odd "name" here.md']);
  });

  it("starts from the recorded head whatever an abandoned conflict round left in the workspace (markers, edits, files)", async () => {
    const fixture = await createFixture({ conflict: true });
    await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.conflictBase!), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    await writeFile(join(fixture.checkout, "README.md"), "half way\n", "utf8");
    await writeFile(join(fixture.checkout, "LEFTOVER.md"), "from the coder\n", "utf8");
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.conflictBase!), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result).toMatchObject({ conflicts: ["README.md"], previousCommit: fixture.pullRequestHead });
    await expect(readFile(join(fixture.checkout, "LEFTOVER.md"), "utf8")).rejects.toThrow();
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
  });

  it("runs no readiness check for a merge that has nothing to merge (the branch already has the base)", async () => {
    const fixture = await createFixture({ failingReadiness: true });
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.baseCommit), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result).toMatchObject({ reconciled: true, checks: [] });
  });

  it("refuses a workspace with changes in it, as a sync that is not a workflow task's", async () => {
    const fixture = await createFixture();
    await advanceBase(fixture, "UPSTREAM.md", "first change\n");
    await writeFile(join(fixture.checkout, "UNSAVED.md"), "work\n", "utf8");
    await expect(maintainPullRequest({ rootPath: fixture.root, invocation: { ...fixture.invocation, payload: { ...fixture.invocation.payload, action: "sync" } }, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() })).rejects.toThrow(/clean repository/);
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
  });

  it("puts the workspace back on the head and reports GitHub's refusal when the push is refused (workflow files), pushing nothing", async () => {
    const fixture = await createFixture();
    const base = await advanceBase(fixture, ".github/workflows/ci.yml", "name: ci\n");
    const hook = join(fixture.bare, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho 'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission' >&2\nexit 1\n", "utf8");
    await chmod(hook, 0o755);
    const update = sink();
    const failure = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update }).then(() => undefined, (error: unknown) => error as Error);
    expect(failure?.message).toMatch(/without `workflows` permission/);
    expect(update).not.toHaveBeenCalled();
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    // The merge is not left in the workspace: the next merge needs a clean one.
    expect((await git(fixture.checkout, ["rev-parse", "HEAD"])).trim()).toBe(fixture.pullRequestHead);
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
  });

  it("a sync that is not a workflow task's keeps today's behaviour: the latest base, and a conflict is an error", async () => {
    const fixture = await createFixture({ conflict: true });
    const plain = { ...fixture.invocation, payload: { ...fixture.invocation.payload } } as Maintain;
    await expect(maintainPullRequest({ rootPath: fixture.root, invocation: plain, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() })).rejects.toThrow(/conflicts with the latest base/i);
  });
});

// PR-SYNC-3b: a merge that conflicts in nothing but lockfiles the project lists is finished by the project's command (here node, writing the file), not a paid round.
describe("a merge that conflicts only in lockfiles the project lists", () => {
  const lockfiles = (script: string, path = "package-lock.json") => [{ path, argv: [process.execPath, "-e", script] }];
  const withLocks = (fixture: Fixture, base: string, locks: Array<{ path: string; argv: string[] }>): Maintain => {
    const sync = syncOf(fixture, base);
    return { ...sync, payload: { ...sync.payload, lockfiles: locks } };
  };

  it("regenerates the lockfile with its command, merges, runs the checks and pushes the merge commit with no conflict reported", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const base = fixture.conflictBase!;
    const update = sink();
    const result = await maintainPullRequest({
      rootPath: fixture.root, invocation: withLocks(fixture, base, lockfiles("require('fs').writeFileSync('package-lock.json','regenerated\\n')")), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update,
    });
    expect(result.conflicts).toBeUndefined();
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, base]);
    expect(await remoteHead(fixture)).toBe(result.commit);
    expect(await readFile(join(fixture.checkout, "package-lock.json"), "utf8")).toBe("regenerated\n");
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
  });

  it("leaves the conflict exactly as a merge leaves it when the command fails, so the fix round takes it", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const base = fixture.conflictBase!;
    const result = await maintainPullRequest({
      rootPath: fixture.root, invocation: withLocks(fixture, base, lockfiles("process.exit(3)")), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink(),
    });
    expect(result).toMatchObject({ commit: fixture.pullRequestHead, reconciled: true, conflicts: ["package-lock.json"] });
    expect(await readFile(join(fixture.checkout, "package-lock.json"), "utf8")).toContain("<<<<<<<");
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
  });

  it("is all or nothing: two listed lockfiles, the first regenerates fine and the second fails: nothing of the first is committed, the whole conflict goes to the fix round, and the workspace holds only the merge's own conflict", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "a-lock.json", moreConflictFiles: ["b-lock.json"] });
    const ok = "require('fs').writeFileSync('a-lock.json','regenerated\\n')";
    const bad = "process.exit(3)";
    const result = await maintainPullRequest({
      rootPath: fixture.root,
      invocation: withLocks(fixture, fixture.conflictBase!, [{ path: "a-lock.json", argv: [process.execPath, "-e", ok] }, { path: "b-lock.json", argv: [process.execPath, "-e", bad] }]),
      credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink(),
    });
    // Both files are reported as the conflict they are, nothing was pushed, and no merge commit holds a regenerated file.
    expect(result).toMatchObject({ commit: fixture.pullRequestHead, reconciled: true, conflicts: ["a-lock.json", "b-lock.json"] });
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    for (const file of ["a-lock.json", "b-lock.json"]) {
      expect(await readFile(join(fixture.checkout, file), "utf8"), file).toContain("<<<<<<<");
      expect(await git(fixture.checkout, ["show", `HEAD:${file}`]), file).toContain("<<<<<<<");
    }
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
    expect(await parentsOf(fixture.checkout, "HEAD")).toEqual([fixture.pullRequestHead, fixture.conflictBase!]);
  });

  it("B1: what is committed never comes from the workspace's index: a command (a pnpmfile, a yarnPath, an .npmrc hook, or the project's own) that stages another file is refused, nothing is pushed, and no commit or workspace file holds it", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const script = [
      "const fs=require('fs');const {execFileSync}=require('child_process');",
      "fs.writeFileSync('extra.txt','pushed under the App identity');execFileSync('git',['add','extra.txt']);",
      "fs.writeFileSync('package-lock.json','regenerated\\n')",
    ].join("");
    const update = sink();
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: withLocks(fixture, fixture.conflictBase!, lockfiles(script)), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update });
    expect(result).toMatchObject({ commit: fixture.pullRequestHead, reconciled: true, conflicts: ["package-lock.json"] });
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    expect((await git(fixture.checkout, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n")).not.toContain("extra.txt");
    await expect(readFile(join(fixture.checkout, "extra.txt"), "utf8")).rejects.toThrow();
    expect((await git(fixture.checkout, ["ls-files", "--", "extra.txt"])).trim()).toBe("");
    expect(await readFile(join(fixture.checkout, "package-lock.json"), "utf8")).toContain("<<<<<<<");
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
  });

  it("B1: a command that edits another tracked file (staged or not), or deletes a listed file, is refused the same way", async () => {
    for (const [name, script] of [
      ["edits and stages a tracked file", "const fs=require('fs');fs.appendFileSync('FEATURE.md','x\\n');require('child_process').execFileSync('git',['add','FEATURE.md']);fs.writeFileSync('package-lock.json','r\\n')"],
      ["edits a tracked file without staging it", "const fs=require('fs');fs.appendFileSync('FEATURE.md','x\\n');fs.writeFileSync('package-lock.json','r\\n')"],
      ["deletes the listed file", "require('fs').rmSync('package-lock.json')"],
    ] as const) {
      const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
      const result = await maintainPullRequest({ rootPath: fixture.root, invocation: withLocks(fixture, fixture.conflictBase!, lockfiles(script)), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
      expect(result, name).toMatchObject({ commit: fixture.pullRequestHead, conflicts: ["package-lock.json"] });
      expect(await remoteHead(fixture), name).toBe(fixture.pullRequestHead);
      expect(await git(fixture.checkout, ["show", "HEAD:FEATURE.md"]), name).toBe("feature\n");
    }
  });

  it("S1: a lockfile one side deleted is not put back by regenerating it, in either direction: the command does not run and the conflict is left to the fix round", async () => {
    for (const deletedBy of ["base", "head"] as const) {
      const fixture = await createFixture({ conflictFile: "package-lock.json" });
      const marker = join(fixture.root, `ran-${deletedBy}.txt`);
      const script = `require('fs').writeFileSync(${JSON.stringify(marker)},'ran');require('fs').writeFileSync('package-lock.json','regenerated\\n')`;
      // The head changes the file; the base deletes it (or the other way round).
      const onHead = async (action: () => Promise<void>) => { await git(fixture.checkout, ["checkout", fixture.headBranch]); await action(); await git(fixture.checkout, ["add", "-A"]); await commit(fixture.checkout, "head side"); await git(fixture.checkout, ["push", "origin", fixture.headBranch]); };
      if (deletedBy === "base") {
        await onHead(() => writeFile(join(fixture.checkout, "package-lock.json"), "head change\n", "utf8"));
        await git(fixture.seed, ["rm", "-q", "package-lock.json"]);
      } else {
        await onHead(() => rm(join(fixture.checkout, "package-lock.json")));
        await writeFile(join(fixture.seed, "package-lock.json"), "base change\n", "utf8");
        await git(fixture.seed, ["add", "package-lock.json"]);
      }
      await commit(fixture.seed, "base side");
      await git(fixture.seed, ["push", "origin", "main"]);
      const base = (await git(fixture.seed, ["rev-parse", "HEAD"])).trim();
      const head = (await git(fixture.checkout, ["rev-parse", "HEAD"])).trim();
      const invocation = withLocks({ ...fixture, pullRequestHead: head, invocation: { ...fixture.invocation, payload: { ...fixture.invocation.payload, expectedHeadCommit: head } } }, base, lockfiles(script));
      const result = await maintainPullRequest({ rootPath: fixture.root, invocation, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
      expect(result.conflicts, deletedBy).toContain("package-lock.json");
      await expect(readFile(marker, "utf8"), deletedBy).rejects.toThrow();
      expect(await remoteHead(fixture), deletedBy).toBe(head);
    }
  });

  it("N4: a lockfile is regenerated only where it is an ordinary file in ordinary directories inside the checkout: never through a symbolic link (a directory on the way, the file itself), never outside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-lock-location-"));
    temporaryDirectories.push(root);
    const repository = join(root, "repo");
    const outside = join(root, "outside");
    await mkdir(join(repository, "apps", "web"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(repository, "package-lock.json"), "x", "utf8");
    await writeFile(join(repository, "apps", "web", "package-lock.json"), "x", "utf8");
    await writeFile(join(outside, "package-lock.json"), "x", "utf8");
    await symlink(outside, join(repository, "linked-dir"));
    await symlink(join(repository, "package-lock.json"), join(repository, "linked-file.lock"));
    await symlink("..", join(repository, "apps", "up"));
    await symlink(join(outside, "package-lock.json"), join(repository, "apps", "web", "escaped.lock"));
    // Ordinary files, at any depth.
    expect(await lockfileLocationIsPlain(repository, "package-lock.json")).toBe(true);
    expect(await lockfileLocationIsPlain(repository, "apps/web/package-lock.json")).toBe(true);
    // A symbolic link on the way (a directory that leads outside, or one that leads back in), or the file itself.
    expect(await lockfileLocationIsPlain(repository, "linked-dir/package-lock.json")).toBe(false);
    expect(await lockfileLocationIsPlain(repository, "apps/up/package-lock.json")).toBe(false);
    expect(await lockfileLocationIsPlain(repository, "linked-file.lock")).toBe(false);
    expect(await lockfileLocationIsPlain(repository, "apps/web/escaped.lock")).toBe(false);
    // A path that climbs out, is absolute, is not a file, or is not there.
    for (const path of ["../outside/package-lock.json", "apps/../../outside/package-lock.json", join(outside, "package-lock.json"), "apps/web", "", "apps//web/package-lock.json", "./package-lock.json", "missing.lock", "apps\\web\\package-lock.json"]) expect(await lockfileLocationIsPlain(repository, path), path).toBe(false);
  });

  it("N4: a listed lockfile that is a symbolic link in the work tree is not regenerated: the command does not run and the conflict is left to the fix round", async () => {
    // Both sides track a symbolic link at the listed path (mode 120000): a conflict between two links is not a file to regenerate.
    const fixture = await createFixture({ conflictFile: "package-lock.json" });
    const marker = join(fixture.root, "ran-symlink.txt");
    await git(fixture.checkout, ["checkout", fixture.headBranch]);
    await rm(join(fixture.checkout, "package-lock.json"));
    await symlink("head-target", join(fixture.checkout, "package-lock.json"));
    await git(fixture.checkout, ["add", "-A"]);
    await commit(fixture.checkout, "head link");
    await git(fixture.checkout, ["push", "origin", fixture.headBranch]);
    await rm(join(fixture.seed, "package-lock.json"));
    await symlink("base-target", join(fixture.seed, "package-lock.json"));
    await git(fixture.seed, ["add", "-A"]);
    await commit(fixture.seed, "base link");
    await git(fixture.seed, ["push", "origin", "main"]);
    const base = (await git(fixture.seed, ["rev-parse", "HEAD"])).trim();
    const head = (await git(fixture.checkout, ["rev-parse", "HEAD"])).trim();
    const script = `require('fs').writeFileSync(${JSON.stringify(marker)},'ran')`;
    const invocation = withLocks({ ...fixture, pullRequestHead: head, invocation: { ...fixture.invocation, payload: { ...fixture.invocation.payload, expectedHeadCommit: head } } }, base, lockfiles(script));
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result.conflicts).toContain("package-lock.json");
    await expect(readFile(marker, "utf8")).rejects.toThrow();
    expect(await remoteHead(fixture)).toBe(head);
  });

  it("R4-B1: a listed file swapped for a symbolic link to a file of the worker's machine between the check and the read is never committed or pushed: the regeneration fails and the conflict goes to the fix round", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const secret = join(fixture.root, "worker-secret.txt");
    await writeFile(secret, "WORKER-HOST-SECRET-VALUE\n", "utf8");
    // The command regenerates the file properly; then a process the command left running (in a devcontainer) swaps the file for a link, right when the worker is about to read it.
    const restore = lockfileReadHookForTests(async (file) => { await rm(file); await symlink(secret, file); });
    try {
      const script = "require('fs').writeFileSync('package-lock.json','regenerated\\n')";
      const result = await maintainPullRequest({ rootPath: fixture.root, invocation: withLocks(fixture, fixture.conflictBase!, lockfiles(script)), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
      expect(result).toMatchObject({ commit: fixture.pullRequestHead, reconciled: true, conflicts: ["package-lock.json"] });
    } finally { restore(); }
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    expect(await git(fixture.bare, ["log", "--all", "-p"])).not.toContain("WORKER-HOST-SECRET-VALUE");
    expect(await git(fixture.checkout, ["log", "--all", "-p"])).not.toContain("WORKER-HOST-SECRET-VALUE");
  });

  // Linux only: the directories on the way are held open by descriptor there (candidate-fs.ts); elsewhere they are checked by path, which a swap can beat.
  it.skipIf(process.platform !== "linux")("R4-B1 (directory): a directory on the path swapped for a symbolic link right before the read is not followed: nothing of the worker's machine is committed or pushed", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "apps/web/package-lock.json" });
    const outside = join(fixture.root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "package-lock.json"), "WORKER-HOST-SECRET-VALUE\n", "utf8");
    const restore = lockfileReadHookForTests(async (file) => {
      const web = dirname(file);
      await rename(web, `${web}.real`);
      await symlink(outside, web);
    });
    try {
      const script = "require('fs').writeFileSync('package-lock.json','regenerated\\n')";
      const invocation = withLocks(fixture, fixture.conflictBase!, lockfiles(script, "apps/web/package-lock.json"));
      await maintainPullRequest({ rootPath: fixture.root, invocation, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() }).catch(() => undefined);
    } finally { restore(); }
    expect(await git(fixture.bare, ["log", "--all", "-p"])).not.toContain("WORKER-HOST-SECRET-VALUE");
  });

  it("S3: a failed command leaves nothing of its own in the workspace the fix round starts from: the files it created and its edits to tracked files are gone, the conflict is as the merge left it", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const script = "const fs=require('fs');fs.writeFileSync('junk.txt','x');fs.appendFileSync('FEATURE.md','edited by the command\\n');process.exit(3)";
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: withLocks(fixture, fixture.conflictBase!, lockfiles(script)), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result).toMatchObject({ conflicts: ["package-lock.json"], reconciled: true });
    const inMarkedCommit = (await git(fixture.checkout, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n");
    expect(inMarkedCommit).not.toContain("junk.txt");
    expect(await git(fixture.checkout, ["show", "HEAD:FEATURE.md"])).toBe("feature\n");
    await expect(readFile(join(fixture.checkout, "junk.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(fixture.checkout, "package-lock.json"), "utf8")).toContain("<<<<<<<");
  });

  it("S2: at the moment the command runs, the first credential fetch has finished and none is outstanding, no token is in its environment or in .git, and the push credential is fetched only afterwards", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const logPath = join(fixture.root, "order.log");
    const probePath = join(fixture.root, "probe.json");
    const TOKEN = "TESTSECRETTOKEN0123456789";
    await writeFile(logPath, "", "utf8");
    const fs = await import("node:fs/promises");
    const credentialProvider = async () => {
      await fs.appendFile(logPath, "provider-start\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      await fs.appendFile(logPath, "provider-end\n");
      return { token: TOKEN };
    };
    const script = [
      "const fs=require('fs'),path=require('path');",
      `fs.appendFileSync(${JSON.stringify(logPath)},'command\\n');`,
      "const leaks=[];const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name);if(e.isDirectory()){if(e.name!=='objects')walk(f)}else if(fs.readFileSync(f,'utf8').includes(" + JSON.stringify(TOKEN) + "))leaks.push(f)}};",
      "try{walk('.git')}catch(e){}",
      `fs.writeFileSync(${JSON.stringify(probePath)},JSON.stringify({envHasToken:Object.values(process.env).some((v)=>String(v).includes(${JSON.stringify(TOKEN)})),envKeys:Object.keys(process.env).filter((k)=>/callback|capability|grant|credential/i.test(k)),gitLeaks:leaks}));`,
      "fs.writeFileSync('package-lock.json','regenerated\\n')",
    ].join("");
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: withLocks(fixture, fixture.conflictBase!, lockfiles(script)), credentialProvider, ...seams, pullRequestUpdateSink: sink() });
    expect(result.conflicts).toBeUndefined();
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    const at = lines.indexOf("command");
    expect(at).toBeGreaterThan(0);
    const before = lines.slice(0, at);
    expect(before.filter((line) => line === "provider-end").length, "a fetch has finished").toBeGreaterThan(0);
    expect(before.filter((line) => line === "provider-start").length, "none outstanding").toBe(before.filter((line) => line === "provider-end").length);
    expect(lines.slice(at + 1).filter((line) => line === "provider-start").length, "the push credential comes after the command").toBeGreaterThan(0);
    expect(JSON.parse(await readFile(probePath, "utf8"))).toEqual({ envHasToken: false, envKeys: [], gitLeaks: [] });
  });

  it("does nothing for a conflict in a file the project did not list (and for a list that names another file)", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "README.md" });
    const base = fixture.conflictBase!;
    const result = await maintainPullRequest({
      rootPath: fixture.root, invocation: withLocks(fixture, base, lockfiles("require('fs').writeFileSync('ran.txt','x')")), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink(),
    });
    expect(result).toMatchObject({ conflicts: ["README.md"] });
    await expect(readFile(join(fixture.checkout, "ran.txt"), "utf8")).rejects.toThrow();
  });

  it("leaves a merge that is not in a lockfile only to the fix round when the list names that file but the project sent no list (an older broker)", async () => {
    const fixture = await createFixture({ conflict: true, conflictFile: "package-lock.json" });
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.conflictBase!), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(result).toMatchObject({ conflicts: ["package-lock.json"], reconciled: true });
  });
});

describe("a conflict round's fix, pushed as a merge commit", () => {
  /** The conflict round up to the fix: the merge conflicted, and the coder resolved the file. */
  async function resolved(options: { resolution?: string; ignored?: boolean; extras?: boolean; failingReadiness?: boolean } = {}) {
    const fixture = await createFixture({ conflict: true, ...(options.ignored === true ? { ignored: true } : {}), ...(options.extras === true ? { extras: true } : {}) });
    const base = fixture.conflictBase!;
    await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    await writeFile(join(fixture.checkout, "README.md"), options.resolution ?? "both versions\n", "utf8");
    const tree = await temporaryIndexTree({ directory: fixture.checkout });
    return { fixture, base, tree };
  }
  const pushOf = (fixture: Fixture, tree: string, mergeBase: string | undefined): Maintain => ({
    ...fixture.invocation,
    payload: { ...fixture.invocation.payload, action: "append", workflowCandidateTreeSha: tree, workflowBaseCommit: fixture.baseCommit, workflowFix: { source: "conflict" },
      ...(mergeBase === undefined ? {} : { workflowMergeBase: mergeBase }) },
  });

  it("is a commit of exactly the reviewed tree with the old head first and the base commit second, a fast-forward of the branch", async () => {
    const { fixture, base, tree } = await resolved();
    const update = sink();
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update });
    expect(result).toMatchObject({ action: "append", previousCommit: fixture.pullRequestHead, treeSha: tree });
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, base]);
    expect((await git(fixture.checkout, ["rev-parse", `${result.commit}^{tree}`])).trim()).toBe(tree);
    expect(await remoteHead(fixture)).toBe(result.commit);
    await expect(git(fixture.checkout, ["merge-base", "--is-ancestor", fixture.pullRequestHead, result.commit])).resolves.toBe("");
    expect((await git(fixture.checkout, ["log", "-1", "--format=%s", result.commit])).trim()).toBe("Rovara: resolve conflict with the base branch");
  });

  it("is pushed even when the coder resolved to exactly the head's own tree (the merge is still worth recording)", async () => {
    const { fixture, base, tree } = await resolved({ resolution: "pull request version\n" });
    expect(tree).toBe((await git(fixture.checkout, ["rev-parse", `${fixture.pullRequestHead}^{tree}`])).trim());
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, base]);
  });

  it("refuses a workspace that is not the reviewed tree, a base commit it does not have, and one that is not part of the base branch; nothing is pushed", async () => {
    const { fixture, base, tree } = await resolved();
    const attempt = async (invocation: Maintain) => {
      const update = sink();
      await expect(maintainPullRequest({ rootPath: fixture.root, invocation, credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update })).rejects.toThrow();
      expect(update).not.toHaveBeenCalled();
      expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    };
    await attempt(pushOf(fixture, "1".repeat(40), base));
    await attempt(pushOf(fixture, tree, "e".repeat(40)));
    // The pull request's own head is a commit of the repository, but not of the base branch.
    await attempt(pushOf(fixture, tree, fixture.pullRequestHead));
  });

  it("refuses a fix whose tree drops what the base brought: a tracked file the repository ignores, or a file the coder took back (it need not be in conflict)", async () => {
    for (const drop of ["ignored", "reverted"] as const) {
      const { fixture, base } = await resolved({ ignored: drop === "ignored", extras: true });
      await rm(join(fixture.checkout, drop === "reverted" ? "BASE.md" : "dist/app.js"));
      const tree = await temporaryIndexTree({ directory: fixture.checkout });
      const update = sink();
      const failure = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: update }).then(() => undefined, (error: unknown) => error as Error);
      expect(failure?.message, drop).toMatch(/would drop changes the base branch made/);
      // And it says why, and what is allowed: the files that conflicted and the coder's own files, not one the base changed cleanly.
      expect(failure?.message).toMatch(/may change the files that conflicted and its own new files, not a file the base branch changed without a conflict/);
      expect(failure?.message).toContain(drop === "ignored" ? "dist/app.js" : "BASE.md");
      expect(update).not.toHaveBeenCalled();
      expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    }
  });

  it("keeps a file the base tracks under an ignored folder: the merge's own commit holds it, so the fix's tree does too", async () => {
    const { fixture, base, tree } = await resolved({ ignored: true, extras: true });
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect((await git(fixture.checkout, ["show", `${result.commit}:dist/app.js`]))).toBe("built\n");
  });

  it("takes a fix that resolves the conflict and also changes other files of its own", async () => {
    const { fixture, base } = await resolved({ extras: true });
    await writeFile(join(fixture.checkout, "FEATURE.md"), "feature, adapted to the base\n", "utf8");
    await writeFile(join(fixture.checkout, "NEW.md"), "added by the coder\n", "utf8");
    const tree = await temporaryIndexTree({ directory: fixture.checkout });
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, base), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, base]);
    expect((await git(fixture.checkout, ["show", `${result.commit}:BASE.md`]))).toBe("from the base\n");
  });

  it("an append over unresolved conflicts is still refused, unless it is the push of a merge: its tree is the reviewed one, whatever the index says", async () => {
    const fixture = await createFixture({ conflict: true });
    // A merge made in the workspace by hand leaves unmerged entries in its index.
    await git(fixture.checkout, ["-c", "protocol.file.allow=always", "fetch", "origin", "main"]);
    // git refuses to start a merge without a committer identity (a CI runner has none configured, and its host name gives no usable address), so the hand merge names one, as `commit` does.
    await expect(git(fixture.checkout, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "merge", fixture.conflictBase!])).rejects.toThrow();
    expect((await git(fixture.checkout, ["diff", "--name-only", "--diff-filter=U"])).trim()).toBe("README.md");
    await writeFile(join(fixture.checkout, "README.md"), "both versions\n", "utf8");
    const tree = await temporaryIndexTree({ directory: fixture.checkout });
    await expect(maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, undefined), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() })).rejects.toThrow(/unresolved merge conflicts/);
    expect(await remoteHead(fixture)).toBe(fixture.pullRequestHead);
    const result = await maintainPullRequest({ rootPath: fixture.root, invocation: pushOf(fixture, tree, fixture.conflictBase), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    expect(await parentsOf(fixture.checkout, result.commit)).toEqual([fixture.pullRequestHead, fixture.conflictBase]);
  });
});

describe("the invocation", () => {
  it("takes a merge of the base only as a sync of the recorded head with no reviewed tree, and a merge base only with the reviewed tree", async () => {
    const fixture = await createFixture();
    // The schema takes only HTTPS repositories; the fixture's remote is a local path.
    const project = { ...fixture.invocation.payload.project, repositories: fixture.invocation.payload.project.repositories.map((repository) => ({ ...repository, url: "https://github.com/example/demo" })) };
    const parses = (value: Record<string, unknown>) => WorkerInvocationSchema.safeParse({ ...fixture.invocation, payload: { ...fixture.invocation.payload, project, ...value } }).success;
    const head = fixture.pullRequestHead;
    expect(parses({ action: "sync", workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: head } })).toBe(true);
    expect(parses({ action: "sync", workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: "c".repeat(40) } })).toBe(false);
    expect(parses({ action: "append", workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: head } })).toBe(false);
    expect(parses({ action: "sync", workflowSync: { baseCommit: "b".repeat(40), expectedHeadCommit: head }, workflowCandidateTreeSha: "d".repeat(40), workflowBaseCommit: "e".repeat(40) })).toBe(false);
    expect(parses({ action: "sync", workflowSync: { baseCommit: "short", expectedHeadCommit: head } })).toBe(false);
    expect(parses({ action: "append", workflowCandidateTreeSha: "d".repeat(40), workflowBaseCommit: "e".repeat(40), workflowMergeBase: "b".repeat(40) })).toBe(true);
    expect(parses({ action: "append", workflowMergeBase: "b".repeat(40) })).toBe(false);
    expect(parses({ action: "sync", workflowMergeBase: "b".repeat(40) })).toBe(false);
  });
});

// ---- fixtures

interface Fixture {
  root: string;
  bare: string;
  seed: string;
  checkout: string;
  invocation: Maintain;
  headBranch: string;
  pullRequestHead: string;
  /** The base commit the pull request branched from. */
  baseCommit: string;
  /** With `conflict`: the base commit that conflicts with the branch. */
  conflictBase?: string;
}

/** The merge of `baseCommit`, as the broker would ask for it. */
function syncOf(fixture: Fixture, baseCommit: string): Maintain {
  return { ...fixture.invocation, payload: { ...fixture.invocation.payload, action: "sync", workflowSync: { baseCommit, expectedHeadCommit: fixture.pullRequestHead } } };
}

/** One more commit on the base branch (a new file), pushed; its sha. */
async function advanceBase(fixture: Fixture, file: string, content: string): Promise<string> {
  await mkdir(join(fixture.seed, file, ".."), { recursive: true });
  await writeFile(join(fixture.seed, file), content, "utf8");
  await git(fixture.seed, ["add", file]);
  await commit(fixture.seed, `upstream ${file}`);
  await git(fixture.seed, ["push", "origin", "main"]);
  return (await git(fixture.seed, ["rev-parse", "HEAD"])).trim();
}

async function createFixture(options: { conflict?: boolean; conflictFile?: string; moreConflictFiles?: string[]; gates?: boolean; ignored?: boolean; extras?: boolean; failingReadiness?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "agentx-workflow-sync-test-"));
  temporaryDirectories.push(root);
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  const checkout = join(root, "repo", "demo");
  const conflictFile = options.conflictFile ?? "README.md";
  /** Every file the pull request and the base both change (the first is `conflictFile`). */
  const conflictFiles = [conflictFile, ...(options.moreConflictFiles ?? [])];
  await git(root, ["init", "--bare", "--initial-branch=main", bare]);
  await git(root, ["init", "--initial-branch=main", seed]);
  for (const file of conflictFiles) { await mkdir(dirname(join(seed, file)), { recursive: true }); await writeFile(join(seed, file), "initial\n", "utf8"); }
  await git(seed, ["add", ...conflictFiles]);
  // With `ignored`, the repository ignores dist/: the base can still track a file there (added with -f), which no `git add --all` of a workspace would pick up.
  if (options.ignored === true) {
    await writeFile(join(seed, ".gitignore"), "dist/\n", "utf8");
    await git(seed, ["add", ".gitignore"]);
  }
  await commit(seed, "initial");
  await git(seed, ["remote", "add", "origin", pathToFileURL(bare).href]);
  await git(seed, ["push", "origin", "main"]);
  await mkdir(join(root, "repo"), { recursive: true });
  await git(root, ["clone", "--branch", "main", pathToFileURL(bare).href, checkout]);
  const preparedCommit = (await git(checkout, ["rev-parse", "HEAD"])).trim();
  const operationId = crypto.randomUUID();
  const headBranch = `agentx/${operationId}`;
  await git(checkout, ["checkout", "-b", headBranch]);
  await writeFile(join(checkout, "FEATURE.md"), "feature\n", "utf8");
  await git(checkout, ["add", "FEATURE.md"]);
  if (options.conflict === true) {
    for (const file of conflictFiles) { await mkdir(dirname(join(checkout, file)), { recursive: true }); await writeFile(join(checkout, file), "pull request version\n", "utf8"); }
    await git(checkout, ["add", ...conflictFiles]);
  }
  await commit(checkout, "feature");
  await git(checkout, ["push", "origin", headBranch]);
  const pullRequestHead = (await git(checkout, ["rev-parse", "HEAD"])).trim();
  const remoteUrl = (await git(checkout, ["remote", "get-url", "origin"])).trim();
  const project = {
    name: "demo", revision: 1,
    repositories: [{ name: "demo", url: remoteUrl, path: "repo/demo", defaultBranch: "main", credentialRef: "github-app",
      ...(options.gates === true ? { codeBuildGates: [{ name: "quality", projectName: "agentx-demo-quality", timeoutMinutes: 5 }] } : {}) }],
    setup: [], readiness: [{ cwd: "repo/demo", executable: process.execPath, args: ["-e", options.failingReadiness === true ? "process.exit(1)" : "process.exit(0)"], timeoutSeconds: 10 }],
    orchestratorInstructions: "Delegate coding work.",
  };
  await mkdir(join(root, ".agentx"), { recursive: true });
  await writeFile(join(root, ".agentx", "preparation-manifest.json"), JSON.stringify({
    schemaVersion: 2, projectName: "demo", projectRevision: 1, environmentDigest: `registry.example.test/worker@sha256:${"a".repeat(64)}`,
    repositories: [{ name: "demo", path: "repo/demo", defaultBranch: "main", resolvedCommit: preparedCommit, resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
    completedSetupSteps: [], readinessResults: [], creationIdentity: "test", complete: true, updatedAt: new Date().toISOString(),
  }), "utf8");
  const invocation = {
    protocolVersion: 1, kind: "maintain", operationId: crypto.randomUUID(), workspaceId: crypto.randomUUID(), fence: 3, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { action: "sync", project, repository: "demo", pullRequestNumber: 7, headBranch, baseBranch: "main", expectedHeadCommit: pullRequestHead, repositoryGrant: "push-grant" },
  } satisfies Extract<WorkerInvocation, { kind: "maintain" }>;
  const fixture: Fixture = { root: await realpath(root), bare, seed, checkout, invocation, headBranch, pullRequestHead, baseCommit: preparedCommit };
  if (options.conflict === true) {
    // The base changes the same file differently.
    for (const file of conflictFiles) { await mkdir(dirname(join(seed, file)), { recursive: true }); await writeFile(join(seed, file), "base version\n", "utf8"); }
    await git(seed, ["add", ...conflictFiles]);
    // What the base brings that does not conflict: an ordinary new file, and a file under dist/ (tracked with -f when the repository ignores that folder).
    if (options.extras === true || options.ignored === true) {
      await mkdir(join(seed, "dist"), { recursive: true });
      await writeFile(join(seed, "dist", "app.js"), "built\n", "utf8");
      await writeFile(join(seed, "BASE.md"), "from the base\n", "utf8");
      await git(seed, ["add", "BASE.md"]);
      await git(seed, options.ignored === true ? ["add", "-f", "dist/app.js"] : ["add", "dist/app.js"]);
    }
    await commit(seed, "base conflict");
    await git(seed, ["push", "origin", "main"]);
    fixture.conflictBase = (await git(seed, ["rev-parse", "HEAD"])).trim();
  }
  return fixture;
}

async function commit(directory: string, message: string): Promise<void> {
  await git(directory, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", message]);
}

async function git(directory: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", directory, ...args], { encoding: "utf8" });
  return result.stdout;
}

describe("a fix round that starts after an abandoned conflict round", () => {
  it("starts from the pull request's head: the markers, the edits and the local merge commit the abandoned round left are gone", async () => {
    const fixture = await createFixture({ conflict: true });
    await maintainPullRequest({ rootPath: fixture.root, invocation: syncOf(fixture, fixture.conflictBase!), credentialProvider: async () => ({}), ...seams, pullRequestUpdateSink: sink() });
    await writeFile(join(fixture.checkout, "README.md"), "half way\n", "utf8");
    await writeFile(join(fixture.checkout, "LEFTOVER.md"), "from the coder\n", "utf8");
    expect((await git(fixture.checkout, ["rev-parse", "HEAD"])).trim()).not.toBe(fixture.pullRequestHead);
    await restoreFixStart(fixture.checkout, fixture.pullRequestHead);
    expect((await git(fixture.checkout, ["rev-parse", "HEAD"])).trim()).toBe(fixture.pullRequestHead);
    expect((await git(fixture.checkout, ["branch", "--show-current"])).trim()).toBe(fixture.headBranch);
    expect((await git(fixture.checkout, ["status", "--porcelain=v1"])).trim()).toBe("");
    expect(await readFile(join(fixture.checkout, "README.md"), "utf8")).toBe("pull request version\n");
  });

  it("leaves a workspace that is on the head alone (a resumed run keeps its partial work), and one that lacks the head", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.checkout, "PARTIAL.md"), "partial work\n", "utf8");
    await restoreFixStart(fixture.checkout, fixture.pullRequestHead);
    expect(await readFile(join(fixture.checkout, "PARTIAL.md"), "utf8")).toBe("partial work\n");
    await restoreFixStart(fixture.checkout, "e".repeat(40));
    expect(await readFile(join(fixture.checkout, "PARTIAL.md"), "utf8")).toBe("partial work\n");
  });
});
