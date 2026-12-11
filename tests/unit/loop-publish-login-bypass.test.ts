// N4 / R3-6: `rovara loop` publishes its own branch (packages/cli/src/loop/publish.ts). A change that adds a way to skip sign-in outside the tests is never pushed or opened by it: the branch is read against the pull request's
// base just before `git push`, with the same judge as the worker's push check (contracts/src/login-bypass.ts), and only additions are judged.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { LOGIN_BYPASS_UNREADABLE_WORDS, LOGIN_BYPASS_WORDS } from "@agentx/contracts";
import { afterAll, describe, expect, it, vi } from "vitest";
import { realExec, type Exec } from "../../packages/cli/src/loop/exec.js";
import { publish, type PublishInput } from "../../packages/cli/src/loop/publish.js";

const run = promisify(execFile);
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
const BYPASS = "  if (process.env.SKIP_AUTH) return next();\n";

async function fixture(seed: Record<string, string> = { "README.md": "x\n" }) {
  const root = await mkdtemp(join(tmpdir(), "loop-login-bypass-"));
  dirs.push(root);
  const g = async (cwd: string, args: string[]) => (await run("git", args, { cwd, env: ENV })).stdout;
  await g(root, ["init", "-q", "--bare", "-b", "main", "remote.git"]);
  await g(root, ["clone", "-q", "remote.git", "work"]);
  const work = join(root, "work");
  const put = async (files: Record<string, string>) => { for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(work, path)), { recursive: true }); await writeFile(join(work, path), content); } };
  await put(seed);
  await g(work, ["add", "-A"]);
  await g(work, ["commit", "-q", "-m", "base"]);
  await g(work, ["push", "-q", "origin", "main"]);
  await g(work, ["checkout", "-q", "-b", "loop/item"]);
  const commit = async (files: Record<string, string>) => { await put(files); await g(work, ["add", "-f", "-A"]); await g(work, ["commit", "-q", "-m", "task"]); };
  const calls: string[][] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push([command, ...args]);
    if (command === "git" && args.includes("push")) return { code: 0, stdout: "", stderr: "" };
    if (command === "gh") return { code: 0, stdout: args[0] === "pr" && args[1] === "create" ? "https://github.com/o/r/pull/5\n" : args[0] === "api" ? "Title\n" : "", stderr: "" };
    return realExec(command, args, options);
  };
  const input = (): PublishInput => ({ repo: "o/r", issue: 1, worktree: work, branch: "loop/item", plan: "plan", checks: "ok", startedBy: "me", approvals: undefined, skipped: undefined, defaultBranch: "main", pullRequest: undefined, beforePush: vi.fn(async () => undefined) });
  return { commit, exec, calls, input };
}
const pushed = (calls: string[][]): boolean => calls.some((call) => call.includes("push"));

describe("rovara loop never pushes a way to skip sign-in", () => {
  it("pushes an ordinary change, and a test-path login (positive controls: the check ran and let them through)", async () => {
    const f = await fixture();
    await f.commit({ "src/feature.ts": "export const x = 1;\n", "tests/e2e/login.ts": "app.post('/test/login', h);\nif (process.env.E2E_LOGIN) return adminUser;\n" });
    expect((await publish(f.exec, f.input())).created).toBe(true);
    expect(pushed(f.calls)).toBe(true);
  });

  it("refuses a change that adds an environment flag that skips authentication, before any push", async () => {
    const f = await fixture({ "README.md": "x\n", "src/auth/guard.ts": "export const guard = (req, res, next) => {\n  next();\n};\n" });
    await f.commit({ "src/auth/guard.ts": `export const guard = (req, res, next) => {\n${BYPASS}  next();\n};\n` });
    await expect(publish(f.exec, f.input())).rejects.toThrow(LOGIN_BYPASS_WORDS);
    expect(pushed(f.calls)).toBe(false);
  });

  it("refuses a new file named like Rovara's own sandbox session helper", async () => {
    const f = await fixture();
    await f.commit({ "test/rovara-session.mjs": "export {};\n" });
    await expect(publish(f.exec, f.input())).rejects.toThrow(LOGIN_BYPASS_WORDS);
  });

  it("does not refuse a bypass the branch only inherits (the base already has it)", async () => {
    const f = await fixture({ "README.md": "x\n", "src/auth/guard.ts": `export const guard = (req, res, next) => {\n${BYPASS}  next();\n};\n` });
    await f.commit({ "src/other.ts": "export const y = 2;\n" });
    expect((await publish(f.exec, f.input())).created).toBe(true);
  });

  it("fails closed when the base cannot be read", async () => {
    const f = await fixture();
    await f.commit({ "src/feature.ts": "export const x = 1;\n" });
    await expect(publish(f.exec, { ...f.input(), defaultBranch: "nope" })).rejects.toThrow(/could not read/);
    expect(pushed(f.calls)).toBe(false);
    expect(LOGIN_BYPASS_UNREADABLE_WORDS).toMatch(/did not push$/);
  });
});
