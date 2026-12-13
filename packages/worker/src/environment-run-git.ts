// The git and file-system parts of the Get ready run that touch a repository the SANDBOX CAN WRITE (SESSION-1). The setup sandbox bind-mounts the whole workspace read-write, so every repository's `.git`
// (hooks, `core.fsmonitor`, a `filter.*.smudge` driver, `info/attributes`) is writable by customer code. So:
//   - nothing here runs a plain `git` in such a repository: putting tracked files back goes through the isolated helper (`runIsolatedGit`: a throwaway repository, never the candidate's config or hooks);
//   - the clean copy is made from a TRUSTED copy of the repository's `.git`, taken right after the clone-only preparation and BEFORE the first command ran, kept in worker scratch (off the workspace volume, in no
//     container's mount);
//   - the clean copy lives where the worker and Docker see the same path and the agent's mount does not reach: the runtime root on an EC2 worker (`TMPDIR=/mnt/agentx-runtime/tmp`).
import { cp, lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runIsolatedGit } from "./isolated-repository.js";
import { ec2WorkerRuntime, makeWorkerScratch } from "./worker-scratch.js";
import { PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_MARKER } from "./package-cache.js";

const exec = promisify(execFile);
/** The runtime root of an EC2 worker: bind-mounted at this same path into the worker container, visible to the host's Docker daemon, hidden from every sandbox. */
export const RUNTIME_ROOT = "/mnt/agentx-runtime";

/** Puts a repository's tracked files back to its commit, through the isolated helper (the repository's own config and hooks are never read). */
export async function restoreTracked(directory: string): Promise<void> {
  await runIsolatedGit(directory, ["checkout", "--", "."], { timeout: 120_000 });
}

/** A folder for the trusted copies of the repositories' `.git`: worker scratch, on no sandbox's mount. */
export const makeTrustedRoot = (): Promise<string> => makeWorkerScratch("env-trusted-");

/** Copies the repository's `.git` to `<trustedRoot>/<name>.git` (symlinks kept as links, never followed). Called before any command of the run ran. Returns the trusted git directory. */
export async function trustGit(directory: string, trustedRoot: string, name: string): Promise<string> {
  const target = join(trustedRoot, `${name}.git`);
  await cp(join(directory, ".git"), target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  return target;
}

const GIT_ENVIRONMENT = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env["PATH"] ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });

/**
 * The clean copy: a clone of the TRUSTED git directory (no network, no template hooks), checked out at the pinned commit. The source is the worker's own copy taken before any command ran, so nothing the
 * sandbox wrote is read.
 */
export async function cloneAtCommit(trustedGitDir: string, commit: string, destination: string, repo: string): Promise<string> {
  const directory = join(destination, repo);
  const env = GIT_ENVIRONMENT(destination);
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  await exec("git", [...safe, "clone", "--quiet", "--no-hardlinks", "--no-checkout", "--template=", trustedGitDir, directory], { env, timeout: 300_000 });
  await exec("git", [...safe, "-C", directory, "checkout", "--quiet", "--detach", commit], { env, timeout: 300_000 });
  return directory;
}

/**
 * Where the clean copy goes: a folder the worker AND the host's Docker daemon see at the SAME path and the agent's sandbox does not mount. On an EC2 worker that is under the runtime root (its TMPDIR); a
 * worker whose temporary folder is anywhere else has no such place, and the clean-copy proof then says so (it never reads "ready" without it). On a laptop the temporary folder is the host's own.
 */
export async function defaultCopyRoot(environment: NodeJS.ProcessEnv = process.env, base: string = tmpdir(), runtimeRoot: string = RUNTIME_ROOT, prefix = "env-verify-"): Promise<string> {
  if (ec2WorkerRuntime(environment) && base !== runtimeRoot && !base.startsWith(`${runtimeRoot}/`)) throw new Error("no folder the worker and Docker share");
  return mkdtemp(join(base, prefix));
}

export const removeFolder = (path: string): Promise<void> => rm(path, { recursive: true, force: true });

/**
 * The private packages the preparation's install step cached (tarballs; no authentication is in them), copied into the trusted scratch folder BEFORE the first command ran (the sandbox can write the whole workspace,
 * so the cache is never read from it afterwards). Nothing when there is no cache: no marker, a marker or folder that is not a plain file or folder, or a copy that fails.
 */
export async function trustPackageCache(agentRoot: string, trustedRoot: string): Promise<string | undefined> {
  const from = join(agentRoot, PACKAGE_CACHE_DIRECTORY);
  const plain = async (path: string, kind: "file" | "directory"): Promise<boolean> => lstat(path).then((info) => (kind === "file" ? info.isFile() : info.isDirectory()), () => false);
  if (!await plain(from, "directory") || !await plain(join(from, PACKAGE_CACHE_MARKER), "file")) return undefined;
  const target = join(trustedRoot, "pkgcache");
  return cp(from, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false }).then(() => target, () => undefined);
}

/** The trusted snapshot of the cache, placed beside the clean copy so its install lines run offline from it as the agent's did. */
export async function seedPackageCache(snapshot: string, copyRoot: string): Promise<void> {
  await cp(snapshot, join(copyRoot, PACKAGE_CACHE_DIRECTORY), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
}
