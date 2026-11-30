// HOME-CACHES review M-1 and S-1: the registry guard and the sandbox's home caches (`<workspace>/.agentx-cache`). uv writes `.git` files into its cache on every run, which must not look like a
// repository change (that tainted and wiped every prepare, in a loop); and a cache hard-linked into a venv must not be read and counted twice by the token scan.
import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RegistryTokenLeakError, gitStates, gitStatesDiffer, workspaceHoldsToken } from "../../packages/worker/src/registry-guard.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const workspace = async (): Promise<string> => { const root = await mkdtemp(join(tmpdir(), "guard-cache-")); roots.push(root); return root; };
const put = async (path: string, text: string): Promise<void> => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, text); };

describe("gitStates and the home caches", () => {
  it("does not count the .git entries uv and cargo leave in .agentx-cache (an empty sdists-v10/.git file, a git dependency's checkout)", async () => {
    const root = await workspace();
    await mkdir(join(root, "repo", "web", ".git", "objects"), { recursive: true });
    await put(join(root, "repo", "web", ".git", "HEAD"), "ref: refs/heads/main\n");
    const before = await gitStates(root);
    expect([...before.keys()]).toEqual(["/repo/web/.git"]);
    await put(join(root, ".agentx-cache", "uv-cache", "sdists-v10", ".git"), "");
    await put(join(root, ".agentx-cache", "uv-cache", "git-v1", "checkouts", "abc", "def", ".git", "HEAD"), "ref: refs/heads/x\n");
    await put(join(root, ".agentx-cache", "cargo", "git", "db", "x", ".git"), "gitdir: nowhere\n");
    expect(gitStatesDiffer(before, await gitStates(root))).toBe(false);
  });

  it("still sees a new .git anywhere else, including a folder with a look-alike name", async () => {
    const root = await workspace();
    const before = await gitStates(root);
    await put(join(root, "repo", "web", ".agentx-cache", ".git"), "");
    expect(gitStatesDiffer(before, await gitStates(root))).toBe(true);
    const second = await workspace();
    const beforeSecond = await gitStates(second);
    await put(join(second, "repo", "web", ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(gitStatesDiffer(beforeSecond, await gitStates(second))).toBe(true);
  });
});

describe("the token scan and the home caches", () => {
  const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
  const scan = (root: string, limits?: { files?: number; bytes?: number }) => workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: 0, ...(limits === undefined ? {} : { limits }), log: () => undefined });

  it("still reads the cache: a token a tool cached there is found", async () => {
    const root = await workspace();
    await put(join(root, ".agentx-cache", "gradle", "gradle.properties"), `token=${TOKEN}\n`);
    expect(await scan(root)).toBe(true);
  });

  it("reads and counts a hard-linked file once, so a cache and the venv linked to it do not count twice", async () => {
    const root = await workspace();
    await put(join(root, ".agentx-cache", "uv-cache", "wheel.bin"), "x".repeat(1000));
    await mkdir(join(root, "repo", ".venv"), { recursive: true });
    await link(join(root, ".agentx-cache", "uv-cache", "wheel.bin"), join(root, "repo", ".venv", "wheel.bin"));
    // 1000 bytes and one file really exist: both limits sit exactly there, and the two paths do not push it over.
    expect(await scan(root, { bytes: 1000, files: 1 })).toBe(false);
    // Two separate files of the same size do.
    await put(join(root, "repo", "other.bin"), "y".repeat(1000));
    await expect(scan(root, { bytes: 1000, files: 1 })).rejects.toBeInstanceOf(RegistryTokenLeakError);
  });

  it("finds a token in a hard-linked file once, wherever its first path is", async () => {
    const root = await workspace();
    await put(join(root, "a", "file"), `x${TOKEN}`);
    await mkdir(join(root, "b"), { recursive: true });
    await link(join(root, "a", "file"), join(root, "b", "file"));
    expect(await scan(root)).toBe(true);
  });
});
