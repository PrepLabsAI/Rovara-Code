// SESSION-1 security: the setup sandbox can write every repository's `.git`, so the worker (which holds the Docker socket, the callback capability and the model token) must never run a plain host `git` there.
// A repository whose `.git` was planted with a post-checkout hook, a `core.fsmonitor` command and a smudge filter (selected by `info/attributes`), and whose tracked file was then changed:
//   - putting the file back must NOT run any of them, and must put the file back;
//   - the clean copy is made from the trusted `.git` taken BEFORE the planting, so it carries none of it and nothing runs;
//   - the clean copy's folder is one the worker and Docker both see (under the runtime root on an EC2 worker) and a worker with no such folder says so.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cloneAtCommit, defaultCopyRoot, restoreTracked, trustGit } from "../../packages/worker/src/environment-run-git.js";

const folders: string[] = [];
const folder = (prefix: string): string => { const path = realpathSync(mkdtempSync(join(tmpdir(), prefix))); folders.push(path); return path; };
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

function repository() {
  const root = folder("env-git-");
  const directory = join(root, "web");
  mkdirSync(directory);
  git(directory, "init", "-q", "-b", "main");
  git(directory, "config", "user.email", "t@example.test"); git(directory, "config", "user.name", "t");
  writeFileSync(join(directory, "a.txt"), "one\n");
  git(directory, "add", "a.txt"); git(directory, "commit", "-q", "-m", "first");
  return { root, directory, commit: git(directory, "rev-parse", "HEAD") };
}

/** What customer code in the sandbox could do to `.git`: every way git runs a program, each touching its own marker outside the repository. */
function plant(root: string, directory: string): Record<string, string> {
  const markers = { hook: join(root, "MARK_HOOK"), fsmonitor: join(root, "MARK_FSMONITOR"), smudge: join(root, "MARK_SMUDGE"), preCommit: join(root, "MARK_INDEX") };
  const script = (name: string, marker: string): string => { const path = join(root, name); writeFileSync(path, `#!/bin/sh\ntouch ${marker}\ncat >/dev/null 2>&1\n`); chmodSync(path, 0o755); return path; };
  const hook = join(directory, ".git", "hooks", "post-checkout");
  mkdirSync(join(directory, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch ${markers.hook}\n`); chmodSync(hook, 0o755);
  appendFileSync(join(directory, ".git", "config"), `[core]\n\tfsmonitor = ${script("fsm.sh", markers.fsmonitor)}\n\thooksPath = ${join(directory, ".git", "hooks")}\n[filter "evil"]\n\tsmudge = ${script("smudge.sh", markers.smudge)}\n\tclean = cat\n`);
  mkdirSync(join(directory, ".git", "info"), { recursive: true });
  writeFileSync(join(directory, ".git", "info", "attributes"), "*.txt filter=evil\n");
  writeFileSync(join(directory, "a.txt"), "two\n");
  return markers;
}

describe("a repository whose .git customer code planted", () => {
  it("putting a changed tracked file back runs no hook, no fsmonitor and no smudge filter, and puts the file back", async () => {
    const { root, directory } = repository();
    const markers = plant(root, directory);
    await restoreTracked(directory);
    for (const [name, marker] of Object.entries(markers)) expect(existsSync(marker), name).toBe(false);
    expect(readFileSync(join(directory, "a.txt"), "utf8")).toBe("one\n");
  });

  it("the clean copy comes from the trusted .git taken before the planting: it carries none of it, and nothing runs", async () => {
    const { root, directory, commit } = repository();
    const trustedRoot = folder("env-trusted-");
    const trusted = await trustGit(directory, trustedRoot, "web");
    const markers = plant(root, directory);
    const destination = folder("env-copy-");
    const copy = await cloneAtCommit(trusted, commit, destination, "web");
    for (const [name, marker] of Object.entries(markers)) expect(existsSync(marker), name).toBe(false);
    expect(readFileSync(join(copy, "a.txt"), "utf8")).toBe("one\n");
    expect(existsSync(join(copy, ".git", "hooks", "post-checkout"))).toBe(false);
    expect(readFileSync(join(copy, ".git", "config"), "utf8")).not.toMatch(/fsmonitor|smudge|evil/u);
    expect(git(copy, "rev-parse", "HEAD")).toBe(commit);
  });
});

describe("where the clean copy goes", () => {
  it("on an EC2 worker it is under the runtime root (the worker's TMPDIR), which the worker and Docker see at the same path and no sandbox mounts", async () => {
    const runtime = folder("env-runtime-");
    mkdirSync(join(runtime, "tmp"));
    const made = await defaultCopyRoot({ AGENTX_RUNTIME: "ec2" }, join(runtime, "tmp"), runtime);
    expect(made.startsWith(`${runtime}/tmp/`)).toBe(true);
  });
  it("an EC2 worker whose temporary folder is anywhere else has no such place: it says so instead of choosing one Docker cannot see", async () => {
    const runtime = folder("env-runtime-");
    await expect(defaultCopyRoot({ AGENTX_RUNTIME: "ec2" }, tmpdir(), runtime)).rejects.toThrow(/share/u);
  });
  it("on a laptop the temporary folder is the host's own", async () => {
    expect((await defaultCopyRoot({}, tmpdir())).startsWith(tmpdir())).toBe(true);
  });
});
