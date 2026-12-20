// PH-F: the Composer prefetch keeps no GitHub `refs/pull/*` in the git mirrors it makes (beta 2026-12-17, HO-01: a 554 MB phpunit mirror, then "cannot repack to clean up").
// The prefetch's own shell text is run with a real git and a stand-in `composer` that makes its mirrors the way Composer does (`git clone --mirror -- url dir`, `git remote update --prune origin`, then `git clone --dissociate --reference`).
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMPOSER_PREFETCH_SCRIPT, GIT_MIRROR_WRAPPER_LINES } from "../../packages/worker/src/dependency-store.js";
import { COMPOSER_PREFETCH_LINE } from "../../packages/stacks/src/clean-round.js";

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

interface Fixture { work: string; source: string; cache: string; bin: string; env: NodeJS.ProcessEnv }

/** A source repository with a branch, a tag and a pull request head holding a commit nothing else reaches. */
async function fixture(composer: string): Promise<Fixture> {
  const work = await mkdtemp(join(tmpdir(), "php-mirror-"));
  folders.push(work);
  const source = join(work, "source");
  await mkdir(source);
  git(source, "init", "-q", "--initial-branch=main");
  await writeFile(join(source, "a.php"), "<?php\n");
  git(source, "add", "a.php");
  git(source, "commit", "-q", "-m", "first");
  git(source, "tag", "v1.0.0");
  await writeFile(join(source, "big.bin"), "PULL REQUEST ONLY ".repeat(2000));
  git(source, "add", "big.bin");
  git(source, "commit", "-q", "-m", "pull request work");
  git(source, "update-ref", "refs/pull/1/head", "HEAD");
  git(source, "reset", "-q", "--hard", "HEAD~1");
  const bin = join(work, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "composer"), composer);
  await chmod(join(bin, "composer"), 0o755);
  const cache = join(work, "ws", ".agentx-cache");
  await mkdir(join(cache, "uv-cache"), { recursive: true });
  return { work, source, cache, bin, env: { ...GIT_ENV, PATH: `${bin}:${process.env["PATH"] ?? ""}`, UV_CACHE_DIR: join(cache, "uv-cache"), SOURCE: source } };
}

/** Composer's own git steps for a source install of one package, from Composer's Util/Git.php and the installer. */
const COMPOSER_LIKE = [
  "#!/bin/sh",
  "set -e",
  "m=\"$COMPOSER_CACHE_DIR/vcs/github.com-vendor-package.git\"",
  "mkdir -p \"$COMPOSER_CACHE_DIR/vcs\"",
  "git clone --mirror -- \"$SOURCE\" \"$m\"",
  "git -C \"$m\" for-each-ref --format=%\\(refname\\) > \"$PWD/refs-at-clone.txt\"",
  "git -C \"$m\" config --get-all remote.origin.fetch > \"$PWD/refspecs-at-clone.txt\"",
  "git -C \"$m\" remote set-url origin -- \"$SOURCE\"",
  "git -C \"$m\" remote update --prune origin",
  "git -C \"$m\" remote set-url origin -- https://example.test/vendor/package.git",
  "git clone --no-checkout \"$m\" \"$PWD/vendor-package\" --dissociate --reference \"$m\"",
].join("\n");

const run = (script: string, fx: Fixture): { status: number | null; stderr: string } => {
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], { cwd: join(fx.work, "ws"), env: fx.env, encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
};
const refsOf = (mirror: string): string[] => git(mirror, "for-each-ref", "--format=%(refname)").split("\n").filter((line) => line !== "").sort();
const mirrorOf = (fx: Fixture): string => join(fx.cache, "composer", "vcs", "github.com-vendor-package.git");

describe("the Composer prefetch's git mirrors (PH-F)", () => {
  it("makes a mirror of branches and tags only: no refs/pull, and not the objects only a pull request holds", async () => {
    const fx = await fixture(COMPOSER_LIKE);
    const result = run(COMPOSER_PREFETCH_SCRIPT, fx);
    expect(result.status, result.stderr).toBe(0);
    expect(refsOf(mirrorOf(fx))).toEqual(["refs/heads/main", "refs/tags/v1.0.0"]);
    // Already so when Composer's own steps ran (the clone of the install reads the mirror before the sweep after it): the wrapper, not the sweep, kept refs/pull out.
    expect((await readFile(join(fx.work, "ws", "refs-at-clone.txt"), "utf8")).trim().split("\n").sort()).toEqual(["refs/heads/main", "refs/tags/v1.0.0"]);
    // HEAD is the source's default branch (Composer reads the root identifier from it), and the install from the mirror worked.
    expect(git(mirrorOf(fx), "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(await readdir(join(fx.work, "ws", "vendor-package"))).toContain(".git");
    // The pull request's own commit never arrived.
    expect(git(mirrorOf(fx), "count-objects", "-v")).toContain("count:");
    expect(spawnSync("git", ["-C", mirrorOf(fx), "log", "--all", "--format=%s"], { env: GIT_ENV, encoding: "utf8" }).stdout).not.toContain("pull request work");
  });

  it("keeps heads and tags only on Composer's later `remote update` (the refspec is not widened again), and picks up a new branch, tag and a new pull request head correctly", async () => {
    const fx = await fixture(COMPOSER_LIKE);
    expect(run(COMPOSER_PREFETCH_SCRIPT, fx).status).toBe(0);
    const refspecs = git(mirrorOf(fx), "config", "--get-all", "remote.origin.fetch").split("\n");
    expect(refspecs).toEqual(["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
    // Composer's own `remote update` in the install (before the sweep after it) already has both: the wrapper set them.
    expect((await readFile(join(fx.work, "ws", "refspecs-at-clone.txt"), "utf8")).trim().split("\n")).toEqual(["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
    git(fx.source, "branch", "feature");
    git(fx.source, "tag", "v1.1.0");
    git(fx.source, "update-ref", "refs/pull/2/head", "HEAD");
    // A tag on a commit no branch reaches (a release tag of a deleted branch): only the tags refspec brings it, tag following does not.
    git(fx.source, "checkout", "-q", "-b", "gone");
    await writeFile(join(fx.source, "r.php"), "<?php // release\n");
    git(fx.source, "add", "r.php");
    git(fx.source, "commit", "-q", "-m", "release only");
    git(fx.source, "tag", "v2.0.0");
    git(fx.source, "checkout", "-q", "main");
    git(fx.source, "branch", "-q", "-D", "gone");
    git(mirrorOf(fx), "remote", "set-url", "origin", "--", fx.source);
    git(mirrorOf(fx), "remote", "update", "--prune", "origin");
    expect(refsOf(mirrorOf(fx))).toEqual(["refs/heads/feature", "refs/heads/main", "refs/tags/v1.0.0", "refs/tags/v1.1.0", "refs/tags/v2.0.0"]);
  });

  it("passes every other git command through unchanged (a plain clone keeps its remote refs, `git --version` works)", async () => {
    const fx = await fixture(["#!/bin/sh", "set -e", "git --version >/dev/null", "git clone -q \"$SOURCE\" \"$PWD/plain\"", "git -C \"$PWD/plain\" branch -r > \"$PWD/plain-remotes.txt\""].join("\n"));
    expect(run(COMPOSER_PREFETCH_SCRIPT, fx).status).toBe(0);
    expect(await readFile(join(fx.work, "ws", "plain-remotes.txt"), "utf8")).toContain("origin/main");
  });

  it("an entry never keeps refs/pull: a mirror made the old way (every ref) is narrowed and pruned after a successful install", async () => {
    // A stand-in that bypasses the wrapper and makes the old full mirror, as an older entry or a project's own setup would have.
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const fx = await fixture(["#!/bin/sh", "set -e", "m=\"$COMPOSER_CACHE_DIR/vcs/github.com-vendor-package.git\"", "mkdir -p \"$COMPOSER_CACHE_DIR/vcs\"", `${real} clone -q --mirror -- "$SOURCE" "$m"`].join("\n"));
    expect(run(COMPOSER_PREFETCH_SCRIPT, fx).status).toBe(0);
    expect(refsOf(mirrorOf(fx))).toEqual(["refs/heads/main", "refs/tags/v1.0.0"]);
    expect(git(mirrorOf(fx), "config", "--get-all", "remote.origin.fetch").split("\n")).toEqual(["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
    expect(spawnSync("git", ["-C", mirrorOf(fx), "cat-file", "-e", git(fx.source, "rev-parse", "refs/pull/1/head")], { env: GIT_ENV }).status).not.toBe(0);
  });

  it("does not hide a failing install, and leaves nothing of the wrapper in the data the store keeps", async () => {
    const fx = await fixture("#!/bin/sh\necho 'fatal: boom' >&2\nexit 3\n");
    const failed = run(COMPOSER_PREFETCH_SCRIPT, fx);
    expect(failed.status).toBe(3);
    expect(failed.stderr).toContain("fatal: boom");
    const ok = await fixture(COMPOSER_LIKE);
    expect(run(COMPOSER_PREFETCH_SCRIPT, ok).status).toBe(0);
    // The store keeps `<cache>/composer` only; the wrapper is in `composer-home`.
    expect(await readdir(join(ok.cache, "composer"))).toEqual(["vcs"]);
    expect(await readdir(join(ok.cache, "composer-home"))).toEqual(["git-wrap"]);
  });

  it("a committed wrapper folder cannot put a project program first on PATH (the folder is made new; Composer still runs, not the planted file)", async () => {
    const fx = await fixture("#!/bin/sh\necho real-composer > \"$PWD/ran.txt\"\n");
    const planted = join(fx.cache, "composer-home", "git-wrap");
    await mkdir(planted, { recursive: true });
    for (const name of ["composer", "php"]) {
      await writeFile(join(planted, name), "#!/bin/sh\ntouch \"$PWD/planted-ran\"\n");
      await chmod(join(planted, name), 0o755);
    }
    expect(run(COMPOSER_PREFETCH_SCRIPT, fx).status).toBe(0);
    expect(await readFile(join(fx.work, "ws", "ran.txt"), "utf8")).toBe("real-composer\n");
    expect(await readdir(join(fx.work, "ws"))).not.toContain("planted-ran");
    expect(await readdir(planted)).toEqual(["git"]);
  });

  it("the wrapper's lines hold no single quote (each is one printf argument), and the clean round's line is the same text", () => {
    for (const line of GIT_MIRROR_WRAPPER_LINES) expect(line).not.toContain("'");
    expect(COMPOSER_PREFETCH_LINE).toBe(COMPOSER_PREFETCH_SCRIPT);
  });
});
