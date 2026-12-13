// Owner, 2026-12-06 (beta rerun on 6ea2302f2): Rovara never blocks a task because of setup; it plans, builds and tests its own work. Five fixes, each tested with the shape of the beta task it came from.
//   A (pnpm monorepo, no saved setup): the install died with exit 127 and `pnpm test` could not run; the live repository read said "could not read the repository just now" in every run.
//   B (tests already failing on main): the pull request called the requirement "failed", counted a failed check and raised the risk for a failure that was there before the change.
//   1. The package manager is enabled where a non-root user can write, so `pnpm` is found by the install and by the checks. The guard that confirms the lockfiles is run the way setup runs it.
//   2. The repository scan ends "unavailable" for a task start only because the dispatcher's Lambda had no scan thread; the cause of an unavailable scan is now logged, and the thread ships with the dispatcher.
//   3. A requirement whose only failing check was already failing before the change is "not proven (already failing before this change)", never failed; the counts, the risk and the report agree.
//   4. "The change adds no test" is not said for a change that only touches comments or whitespace.
//   5. A check that could not run is said once (under "Couldn't run"), not again as "Something was not tested".
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { SCAN_WORDS } from "@preplabsai/rovara-code-api";
import {
  ALREADY_FAILING_WORDS, WorkflowSnapshotSchema, builtinFileCheckCommand, createCandidateManifest, createWorkflowSnapshot, formatCommandLine, parseCommandLine, setupFailureHeadline, prVerdictOf, type PlanDocument, type PrVerdictInput, type WorkflowSnapshot,
} from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { ENABLE_PACKAGE_MANAGER_LINE, guardedInstallLine, installFilesDigest, installGuardLine, stepsOfInstallLines } from "../../packages/broker/src/core/environment/detected-install.js";
import { setupOutcomeLogOf } from "../../packages/broker/src/core/prepare/outcome.js";
import { outcomeFailureOf } from "../../packages/worker/src/prepare-best-effort.js";
import { SHELL_SESSION_SCRIPT } from "../../packages/worker/src/shell-session.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "../../packages/broker/src/core/environment/scan.js";
import { changedFilesFromHostFiles, parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { failedOnBase } from "../support/recorded-base-runs.js";
import { buildProofTable, NOT_TESTED_REASONS } from "../../packages/broker/src/core/proof/proof-table.js";
import { requirementsOf } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import { ALREADY_FAILING_REPORT_REASON, verificationReport } from "../../packages/broker/src/core/proof/verification-report.js";
import { assessRisk } from "../../packages/broker/src/core/proof/risk.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { CONTROL_PLANE_LAMBDAS } from "../../scripts/test-deploy.js";
import { createHarness } from "../support/task-flow-harness.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const cleanups: string[] = [];
const tmp = (prefix: string): string => { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanups.push(dir); return dir; };
afterEach(() => { for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Runs one setup line the way the sandbox does: `bash -c <line>` in the repository, the sandbox's PYTHONUSERBASE set, and its bin put AFTER the image's own PATH folders. */
function runLikeSetup(line: string, options: { cwd: string; pathFolders: readonly string[]; userBase: string | undefined; home: string }): { status: number | null; stdout: string; stderr: string } {
  const step = parseCommandLine(line, ".", 60);
  const userBin = options.userBase === undefined ? [] : [join(options.userBase, "bin")];
  const env: NodeJS.ProcessEnv = { PATH: [...options.pathFolders, ...userBin].join(delimiter), HOME: options.home, ...(options.userBase === undefined ? {} : { PYTHONUSERBASE: options.userBase }) };
  const run = spawnSync(step.executable, step.args, { cwd: options.cwd, env, encoding: "utf8" });
  // A program that is not found is what `docker exec` reports as 127 (it is the shell's own answer for a shell line).
  const notFound = (run.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  return { status: notFound ? 127 : run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

/**
 * Runs setup lines the way the worker's setup session does (worker/src/shell-session.ts, the real script): each line its own `bash` started by the container wrapper, under `set -e -o pipefail`, with what the lines before it
 * exported or defined carried in the session's state file. Stops at the first failing line, as the setup does. The result is that line's (or the last line's).
 */
function runSessionLike(lines: readonly string[], options: { cwd: string; pathFolders: readonly string[]; userBase: string | undefined; home: string }): { status: number | null; stdout: string; stderr: string } {
  const userBin = options.userBase === undefined ? [] : [join(options.userBase, "bin")];
  const env: NodeJS.ProcessEnv = { PATH: [...options.pathFolders, ...userBin].join(delimiter), HOME: options.home, ...(options.userBase === undefined ? {} : { PYTHONUSERBASE: options.userBase }) };
  const state = join(tmp("rv-session-"), "state");
  let last = { status: 0 as number | null, stdout: "", stderr: "" };
  for (const line of lines) {
    const run = spawnSync("bash", ["-c", 'eval "$1"', "bash", SHELL_SESSION_SCRIPT, state, line], { cwd: options.cwd, env, encoding: "utf8" });
    last = { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
    if (run.status !== 0) break;
  }
  return last;
}

/** The major version of the bash these tests run (the image's is 5; macOS's own is 3.2, which has no `command_not_found_handle`). */
const bashMajor = (): number => Number(spawnSync("bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout.trim());

/** The image's tools as a PATH folder, without `pnpm`; and a `corepack` that behaves as the image's does for the non-root `node` user: it may link only into a folder it is told to (`--install-directory`, which must exist), never into its default one. */
function fakeImage(): { folder: string; readonlyDefault: string } {
  const folder = tmp("rv-image-");
  const readonlyDefault = join(folder, "usr-local-bin");
  mkdirSync(readonlyDefault);
  chmodSync(readonlyDefault, 0o555);
  const script = [
    "#!/bin/sh",
    // `corepack pnpm install` (what the scripts the line writes run): the tool by its name, with every argument.
    'if [ "$1" != "enable" ]; then tool="$1"; shift; echo "$tool $@ ran"; exit 0; fi',
    "shift",
    'names=""; dir=""',
    'while [ $# -gt 0 ]; do case "$1" in --install-directory) dir="$2"; shift 2;; *) names="$names $1"; shift;; esac; done',
    `[ -n "$dir" ] || dir='${readonlyDefault}'`,
    '[ -d "$dir" ] || { echo "Internal Error: ENOENT: no such file or directory, lstat $dir" >&2; exit 1; }',
    '[ -w "$dir" ] || { echo "Internal Error: EACCES: permission denied, symlink $dir/pnpm" >&2; exit 1; }',
    'for name in ${names:-pnpm yarn}; do printf \'#!/bin/sh\\necho "%s $@ ran"\\n\' "$name" > "$dir/$name"; chmod +x "$dir/$name"; done',
  ].join("\n");
  writeFileSync(join(folder, "corepack"), `${script}\n`);
  chmodSync(join(folder, "corepack"), 0o755);
  for (const tool of ["bash", "sh", "git", "awk", "sort", "cut", "mkdir", "rm", "cat", "printf", "chmod", "echo", "env"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found !== "" && !existsSync(join(folder, tool))) symlinkSync(found, join(folder, tool));
  }
  for (const tool of ["sha256sum", "shasum"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found !== "") symlinkSync(found, join(folder, tool));
  }
  return { folder, readonlyDefault };
}

describe("1. A: the install ended with exit 127 because pnpm was never enabled (the line's own failure was swallowed)", () => {
  it("the old line cannot link pnpm for a non-root user, says nothing, and the install line after it dies with 127; the new line puts pnpm where setup, the agent and the checks find it", () => {
    const image = fakeImage();
    const home = tmp("rv-home-");
    const repo = tmp("rv-repo-");
    const userBase = join(tmp("rv-workspace-"), ".agentx-python");
    mkdirSync(userBase);
    const where = { cwd: repo, pathFolders: [image.folder], userBase, home };

    const old = runLikeSetup("corepack enable || true", where);
    expect(old.status).toBe(0);
    const installBefore = runLikeSetup("pnpm install --frozen-lockfile", where);
    expect(installBefore.status).toBe(127);

    const enabled = runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, where);
    expect(enabled.status, enabled.stderr).toBe(0);
    expect(existsSync(join(userBase, "bin", "pnpm"))).toBe(true);
    const install = runLikeSetup("pnpm install --frozen-lockfile", where);
    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout).toContain("pnpm install --frozen-lockfile ran");
    // The check that follows (`pnpm test`) runs in a new shell with the same PATH: it finds pnpm too.
    expect(runLikeSetup("pnpm test", where).stdout).toContain("pnpm test ran");
  });

  it("the folder it links into need not exist yet (corepack refuses a folder that is not there), and with no PYTHONUSERBASE it is the user's own ~/.local/bin", () => {
    const image = fakeImage();
    const home = tmp("rv-home-");
    const fresh = join(tmp("rv-workspace-"), ".agentx-python");
    expect(existsSync(fresh)).toBe(false);
    expect(runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, { cwd: home, pathFolders: [image.folder], userBase: fresh, home }).status).toBe(0);
    expect(lstatSync(join(fresh, "bin", "pnpm")).isFile()).toBe(true);
    expect(runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, { cwd: home, pathFolders: [image.folder], userBase: undefined, home }).status).toBe(0);
    expect(existsSync(join(home, ".local", "bin", "pnpm"))).toBe(true);
  });

  it("the real corepack of this Node writes the shims there, offline (nothing is downloaded until pnpm runs)", () => {
    const corepack = spawnSync("sh", ["-c", "command -v corepack"], { encoding: "utf8" }).stdout.trim();
    if (corepack === "") return; // a Node without corepack: the fake image above is the proof
    const home = tmp("rv-home-");
    const userBase = join(tmp("rv-workspace-"), ".agentx-python");
    const folders = (process.env["PATH"] ?? "").split(delimiter);
    const ran = runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, { cwd: home, pathFolders: folders, userBase, home });
    expect(ran.status, ran.stderr).toBe(0);
    expect(existsSync(join(userBase, "bin", "pnpm"))).toBe(true);
    // Nothing was linked into the folder corepack itself lives in.
    expect(existsSync(join(userBase, "bin", "pnpx"))).toBe(true);
  });

  it("the guard that confirms the lockfiles runs with git, awk, sort, cut and sha256sum (or shasum), the way setup runs it: a match runs the install, a mismatch exits 1 with its words, and pnpm missing is 127 and is not the guard", () => {
    const image = fakeImage();
    const home = tmp("rv-home-");
    const repo = tmp("rv-repo-");
    const userBase = join(tmp("rv-workspace-"), ".agentx-python");
    const git = (...args: string[]) => { const run = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); expect(run.status, run.stderr).toBe(0); return run.stdout.trim(); };
    git("init", "-q");
    writeFileSync(join(repo, "package.json"), "{\"private\":true}\n");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    git("add", ".");
    const recorded = ["package.json", "pnpm-lock.yaml"].map((path) => ({ path, id: git("hash-object", path) }));
    const guarded = guardedInstallLine("pnpm install --frozen-lockfile", installFilesDigest(recorded));
    const where = { cwd: repo, pathFolders: [image.folder], userBase, home };
    // No pnpm: the guard passes (the lockfiles are the recorded ones) and the install line is what exits 127.
    const missing = runLikeSetup(guarded, where);
    expect(missing.status).toBe(127);
    expect(missing.stderr).not.toContain("Rovara did not run this install");
    runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, where);
    const matched = runLikeSetup(guarded, where);
    expect(matched.status, matched.stderr).toBe(0);
    expect(matched.stdout).toContain("pnpm install --frozen-lockfile ran");
    // With only the tools of a host without GNU coreutils' sha256sum, the same digest comes out of shasum.
    const noGnu = fakeImage();
    rmSync(join(noGnu.folder, "sha256sum"), { force: true });
    const viaShasum = runLikeSetup(guarded, { ...where, pathFolders: [noGnu.folder] });
    expect(viaShasum.stderr).not.toContain("Rovara did not run this install");
    // A lockfile that is not the recorded one: nothing runs, exit 1, the words.
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\npackages: {}\n");
    git("add", ".");
    const changed = runLikeSetup(guarded, where);
    expect(changed.status).toBe(1);
    expect(changed.stdout).toBe("");
    expect(changed.stderr).toContain("Rovara did not run this install");
  });

  it("a corepack that cannot enable is said plainly and never stops the setup: the step exits 0 with 'Rovara couldn't enable pnpm or yarn: <reason>', and the install still runs with a pnpm already on PATH", () => {
    const failing = tmp("rv-image-");
    writeFileSync(join(failing, "corepack"), "#!/bin/sh\necho \"corepack $*\"\n");
    chmodSync(join(failing, "corepack"), 0o755);
    for (const tool of ["bash", "sh", "mkdir", "rm", "chmod", "tail", "tr", "cut", "printf"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found.startsWith("/")) symlinkSync(found, join(failing, tool));
    }
    const home = tmp("rv-home-");
    // The folder the commands go in cannot be made (its parent is read-only), so pnpm and yarn cannot be enabled.
    const readOnly = tmp("rv-workspace-");
    chmodSync(readOnly, 0o555);
    const where = { cwd: home, pathFolders: [failing], userBase: join(readOnly, ".agentx-python"), home };
    const ran = runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, where);
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toMatch(/Rovara couldn't enable pnpm or yarn: mkdir: .*Permission denied/u);
    // No pnpm anywhere: the install line after it (same setup session) exits 127 and its output names the program, and with a bash that has `command_not_found_handle` (4+, the image's) why it is missing too.
    const missing = runSessionLike([ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"], where);
    expect(missing.status).toBe(127);
    expect(missing.stderr).toMatch(/command not found: pnpm \(Rovara couldn't enable pnpm or yarn: mkdir: |pnpm: command not found/u);
    if (bashMajor() >= 4) expect(missing.stderr).toContain("command not found: pnpm (Rovara couldn't enable pnpm or yarn: mkdir: ");
    // A pnpm already on PATH (the image's, or the user's own): the install runs.
    writeFileSync(join(failing, "pnpm"), "#!/bin/sh\necho \"image pnpm $@ ran\"\n");
    chmodSync(join(failing, "pnpm"), 0o755);
    const installed = runSessionLike([ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"], where);
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stdout).toContain("image pnpm install --frozen-lockfile ran");
    chmodSync(readOnly, 0o755);
  });

  it("no corepack at all is said plainly too, and the step still exits 0", () => {
    const bare = tmp("rv-image-");
    for (const tool of ["bash", "sh", "mkdir"]) symlinkSync(spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim(), join(bare, tool));
    const home = tmp("rv-home-");
    const ran = runLikeSetup(ENABLE_PACKAGE_MANAGER_LINE, { cwd: home, pathFolders: [bare], userBase: undefined, home });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toContain("Rovara couldn't enable pnpm or yarn: this environment has no corepack");
  });

  it("a repository that pins yarn berry gets the corepack yarn in setup, not the image's yarn classic that comes first on the sandbox's PATH", () => {
    const image = fakeImage();
    writeFileSync(join(image.folder, "yarn"), "#!/bin/sh\necho \"yarn classic $@ ran\"\n");
    chmodSync(join(image.folder, "yarn"), 0o755);
    const home = tmp("rv-home-");
    const repo = tmp("rv-repo-");
    writeFileSync(join(repo, "package.json"), "{\"packageManager\":\"yarn@4.5.0\"}\n");
    const userBase = join(tmp("rv-workspace-"), ".agentx-python");
    const where = { cwd: repo, pathFolders: [image.folder], userBase, home };
    // Without the line, the image's yarn classic answers (its folder is before the user base on PATH).
    expect(runLikeSetup("yarn install --immutable", where).stdout).toContain("yarn classic");
    const ran = runSessionLike([ENABLE_PACKAGE_MANAGER_LINE, "yarn install --immutable"], where);
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toContain("yarn install --immutable ran");
    expect(ran.stdout).not.toContain("yarn classic");
  });

  it("with a guard, the guard is a step of its own before the install, so a failed install step's headline names the install line itself (the shown command is cut at 120 characters)", () => {
    const digest = "a".repeat(64);
    const guard = parseCommandLine(installGuardLine(digest), "repo/demo", 120);
    const install = parseCommandLine("pnpm install --frozen-lockfile", "repo/demo", 600);
    expect(formatCommandLine(install)).toBe("pnpm install --frozen-lockfile");
    const failed = outcomeFailureOf("setup", 2, install, { exitCode: 127, stdout: "", stderr: "command not found: pnpm\n", durationMs: 1 } as never);
    expect(setupFailureHeadline({ stage: "setup", step: 3, reason: failed.reason, exitCode: failed.exitCode!, command: failed.command! })).toBe("Setup step 3 failed: `pnpm install --frozen-lockfile` (exit 127)");
    // The guard's own headline, when the guard is what failed, starts with words that say what it is.
    const guardFailed = outcomeFailureOf("setup", 0, guard, { exitCode: 1, stdout: "", stderr: "Rovara did not run this install\n", durationMs: 1 } as never);
    expect(guardFailed.command).toMatch(/^: Rovara checks the lockfiles are the ones of its last read; /u);
    expect(guardedInstallLine("pnpm install --frozen-lockfile", digest)).toBe(`${installGuardLine(digest)}; pnpm install --frozen-lockfile`);
  });

  it("an exit 127 is logged with the program that was not found and why pnpm or yarn could not be enabled (fixed fields only, never the output)", () => {
    const outcome = { setup: "failed" as const, readinessSkipped: true as const, failed: [{ stage: "setup" as const, index: 2, reason: "exited" as const, exitCode: 127, command: "pnpm install --frozen-lockfile", outputTail: "command not found: pnpm (Rovara couldn't enable pnpm or yarn: Internal Error: EACCES: permission denied, symlink /secret/path)" }] };
    const entry = setupOutcomeLogOf("task-1", outcome);
    expect(entry).toEqual({ event: "prepare.setup_outcome", taskId: "task-1", setup: "failed", stage: "setup", step: 3, reason: "exited", exitCode: 127, missingCommand: "pnpm", packageManagerEnabled: false, packageManagerError: "EACCES" });
    expect(JSON.stringify(entry)).not.toContain("/secret/path");
    // bash's own words (a bash without the handler) still name the program.
    expect(setupOutcomeLogOf("task-1", { ...outcome, failed: [{ ...outcome.failed[0]!, outputTail: "bash: line 1: pnpm: command not found" }] })).toMatchObject({ missingCommand: "pnpm" });
    expect(setupOutcomeLogOf("task-1", { ...outcome, failed: [{ ...outcome.failed[0]!, outputTail: "bash: line 1: pnpm: command not found" }] })).not.toHaveProperty("packageManagerEnabled");
    // Another exit is not read for a program name; a setup that finished is logged with its state only.
    expect(setupOutcomeLogOf("task-1", { ...outcome, failed: [{ ...outcome.failed[0]!, exitCode: 1 }] })).not.toHaveProperty("missingCommand");
    expect(setupOutcomeLogOf("task-1", { setup: "ok" })).toEqual({ event: "prepare.setup_outcome", taskId: "task-1", setup: "ok" });
  });

  it("the guard says a missing git, awk or hash tool as that, never as a lockfile mismatch and never as 127 (the exit 127 of beta is the install line's pnpm, the last command of the line)", () => {
    const repo = tmp("rv-repo-");
    const home = tmp("rv-home-");
    const guarded = guardedInstallLine("pnpm install --frozen-lockfile", "a".repeat(64));
    for (const missing of [["git"], ["awk"], ["sha256sum", "shasum"]]) {
      const image = fakeImage();
      for (const tool of missing) rmSync(join(image.folder, tool), { force: true });
      const ran = runLikeSetup(guarded, { cwd: repo, pathFolders: [image.folder], userBase: undefined, home });
      expect(ran.status, missing.join()).toBe(1);
      expect(ran.stderr).toContain("has no git, awk or sha256sum");
      expect(ran.stderr).not.toContain("not the same as at its last good read");
    }
  });

  it("a yarn line gets the same line first; an npm line none", () => {
    expect(stepsOfInstallLines(["yarn install --frozen-lockfile"], "repo/demo").map((step) => step.args.at(-1))[0]).toBe(ENABLE_PACKAGE_MANAGER_LINE);
    expect(stepsOfInstallLines(["npm ci"], "repo/demo")).toHaveLength(1);
  });
});

describe("2. A: the live repository read failed in every run (the dispatcher had no scan thread)", () => {
  const HOST_URL = "https://examplehost.test/acme/app";
  const handleOf = (host: FakeCodeHost): ScanRepositoryHandle => ({ name: "demo", defaultBranch: "main", repository: { url: HOST_URL }, scope: { orgId: TEST_COMPANY }, host });
  const files = { "package.json": "{\"private\":true}", "pnpm-lock.yaml": "lock", "README.md": "readme" };
  const withLambdaRoot = async <T>(root: string, work: () => Promise<T>): Promise<T> => {
    const before = process.env["LAMBDA_TASK_ROOT"];
    process.env["LAMBDA_TASK_ROOT"] = root;
    try { return await work(); } finally { if (before === undefined) delete process.env["LAMBDA_TASK_ROOT"]; else process.env["LAMBDA_TASK_ROOT"] = before; }
  };

  it("the code host answers and the files are read, but a Lambda with no scan thread beside its handler ends 'unavailable': the log names the guard, not the host; the thread beside the handler reads", async () => {
    const h = createHarness({ understandFirst: false });
    const host = new FakeCodeHost(new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files }));
    const root = tmp("rv-lambda-");
    const logged: Array<Record<string, unknown>> = [];
    const deps = { store: h.store, orgId: h.deps.companyId, project: "payments", now: () => Date.now(), log: (entry: Record<string, unknown>) => logged.push(entry) };

    const without = await withLambdaRoot(root, () => scanRepositoryOf(deps, handleOf(host), { fresh: true }));
    expect(without).toMatchObject({ state: "unavailable", words: SCAN_WORDS.noGuard });
    expect(logged.map((entry) => entry["event"])).toContain("environment_scan.guard_unavailable");
    expect(logged.map((entry) => entry["event"])).not.toContain("environment_scan.head_unavailable");
    expect(logged.find((entry) => entry["event"] === "environment_scan.guard_unavailable")).toMatchObject({ repository: "demo", words: SCAN_WORDS.noGuard });

    await build({ entryPoints: [join(REPO_ROOT, "packages/environment/src/scan/thread.ts")], bundle: true, platform: "node", target: "node22", outfile: join(root, "scan-thread.js"), logLevel: "silent" });
    const withThread = await withLambdaRoot(root, () => scanRepositoryOf(deps, handleOf(host), { fresh: true }));
    expect(withThread.state).toBe("read");
    expect(withThread.install.map((line) => line.text)).toEqual(["pnpm install --frozen-lockfile"]);
  }, 60_000);

  it("a code host that cannot name the base commit is logged with the class and code of its error, never its message (a message can name the repository)", async () => {
    const h = createHarness({ understandFirst: false });
    const host = new FakeCodeHost(new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files }));
    const failing = Object.assign(Object.create(host) as FakeCodeHost, { baseBranchHead: async () => { throw Object.assign(new Error("GitHub branch lookup failed for acme/app with HTTP 403"), { name: "AgentXError", code: "RUNTIME_UNAVAILABLE" }); } });
    const logged: Array<Record<string, unknown>> = [];
    const scan = await scanRepositoryOf({ store: h.store, orgId: h.deps.companyId, project: "payments", now: () => Date.now(), log: (entry) => logged.push(entry) }, handleOf(failing), { fresh: true });
    expect(scan.state).toBe("unavailable");
    const entry = logged.find((item) => item["event"] === "environment_scan.head_unavailable");
    expect(entry).toMatchObject({ repository: "demo", errorClass: "AgentXError", errorCode: "RUNTIME_UNAVAILABLE" });
    expect(JSON.stringify(entry)).not.toContain("acme");
  });

  it("the dispatcher ships the scan thread beside its handler, in the infra, the test deploy and the load check, as the broker does", () => {
    expect(CONTROL_PLANE_LAMBDAS.dispatcher).toMatchObject({ builtFiles: [{ entry: "packages/environment/src/scan/thread.ts", name: "scan-thread.js" }] });
    expect(CONTROL_PLANE_LAMBDAS.dispatcher.builtFiles).toEqual(CONTROL_PLANE_LAMBDAS.broker.builtFiles);
    const infra = readFileSync(join(REPO_ROOT, "infra/lib/control-plane.ts"), "utf8");
    const dispatcher = infra.slice(infra.indexOf('"Dispatcher",'), infra.indexOf("dispatchQueue.grantConsumeMessages(dispatcher)"));
    expect(dispatcher).toContain('["packages/environment/src/scan/thread.ts", "scan-thread.js"]');
  });

  it("every control-plane Lambda whose bundle holds the detected install (the task start's repository scan) ships the scan thread, in the infra call and in the test deploy (derived from the bundles: a Lambda that starts scanning later fails here until its thread ships)", async () => {
    const infra = readFileSync(join(REPO_ROOT, "infra/lib/control-plane.ts"), "utf8");
    const callOf = (entry: string): string => {
      const start = infra.indexOf(`"${entry}"`);
      expect(start, entry).toBeGreaterThan(-1);
      let depth = 0;
      for (let at = infra.lastIndexOf("packagedFunction(", start); at < infra.length; at += 1) {
        if (infra[at] === "(") depth += 1;
        if (infra[at] === ")" && --depth === 0) return infra.slice(infra.lastIndexOf("packagedFunction(", start), at);
      }
      throw new Error("no end of the call");
    };
    // The file that runs the guarded scan for a task that has no saved setup (the detected install, called at the task's preparation). A Lambda whose bundle holds it starts the scan thread; the broker's HTTP scan routes are in
    // other bundles that only carry them unused (the Slack Lambda bundles the engine but never serves them), so they are not the signal.
    const SCAN_CALLERS = /packages\/broker\/src\/core\/environment\/detected-install\.ts$/u;
    const reachesScan: string[] = [];
    for (const [name, spec] of Object.entries(CONTROL_PLANE_LAMBDAS)) {
      const bundle = await build({ entryPoints: [join(REPO_ROOT, spec.entry)], bundle: true, platform: "node", target: "node22", write: false, metafile: true, logLevel: "silent", external: ["@aws-sdk/*", "@smithy/*"] });
      if (Object.keys(bundle.metafile.inputs).some((input) => SCAN_CALLERS.test(input))) reachesScan.push(name);
    }
    // Positive control: the two Lambdas that scan today are found by the bundles themselves.
    expect(reachesScan).toEqual(expect.arrayContaining(["broker", "dispatcher"]));
    for (const name of reachesScan) {
      const spec = CONTROL_PLANE_LAMBDAS[name as keyof typeof CONTROL_PLANE_LAMBDAS] as { entry: string; builtFiles?: Array<{ name: string }> };
      expect(spec.builtFiles?.map((file) => file.name), `${name} (test deploy)`).toContain("scan-thread.js");
      expect(callOf(spec.entry), `${name} (infra packagedFunction)`).toContain('"scan-thread.js"');
    }
  }, 120_000);
});

// ---- the pull request: shape B (tests already failing on main) and shape A (the check could not run)

const NOW = "2026-12-06T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const CWD = "repo/app";
/* Rovara's own file check, as the planner writes it (the scripts before #1993 read their file and text as shell arguments, which never prove by reading). */
const reads = (id: string, label: string, text: string, path: string) => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: CWD, path, text }), timeoutSeconds: 30 } });
const suite = { id: "suite", label: "Full test suite runs with pytest", command: { cwd: CWD, executable: "uvx", args: ["pytest", "-v"], timeoutSeconds: 60 } };
const pnpmTest = { id: "unit", label: "Unit tests pass for core package", command: { cwd: "repo/mono", executable: "pnpm", args: ["test"], timeoutSeconds: 60 } };
const CALC = reads("calc", "calc.py has the new comment", "# No-setup check", "app/calc.py");

function planOf(over: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "t", why: [{ text: "why", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...over };
}
const B_PLAN = planOf({
  claims: [{ id: "1", text: "Comment 'No-setup check' added at top of calc.py" }, { id: "2", text: "Full test suite runs with pytest" }],
  checks: { proposed: [CALC, suite], proves: { calc: ["1"], suite: ["2"] }, expectOnBase: { calc: "fail" } },
});
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>, results: object[]): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
    stage: "REVIEW", state: "WAITING", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results },
    reviews: [review("CRITIC"), review("SECURITY")],
  });
}
/** Shape B: the comment check passed; the project's test suite failed on the change, and failed the same way on the unchanged code. */
const B_FAILED_BEFORE = workflowWith([CALC, suite], [{ checkId: "calc", status: "PASS" }, { checkId: "suite", status: "FAILED", alreadyFailing: true }]);
/** The same, but the failure is the change's own. */
const B_REGRESSION = workflowWith([CALC, suite], [{ checkId: "calc", status: "PASS" }, { checkId: "suite", status: "FAILED" }]);
const COMMENT_ONLY = changedFilesFromHostFiles("app", [{ path: "app/calc.py", status: "modified", additions: 1, deletions: 0, patch: "@@ -1,2 +1,3 @@\n+# No-setup check L6 rerun 1206.\n def add(a, b):\n     return a + b" }], true);
const task = { title: "Add a comment" } as never;
const bodyOf = (workflow: WorkflowSnapshot, plan: PlanDocument, changedFiles: unknown) => workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles, proof: { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } } as never);
const lineOf = (body: string, start: string) => body.split("\n").find((line) => line.startsWith(start)) ?? "";

describe("3. B: a check that was already failing before the change is not a failure of the change", () => {
  it("B shape: the requirement reads 'not proven (already failing before this change)', the counts match, nothing says failed, and the risk is not raised for a failure", () => {
    const body = bodyOf(B_FAILED_BEFORE, B_PLAN, COMMENT_ONLY);
    expect(body).not.toContain("a requirement is not met");
    expect(body).not.toContain("❌");
    expect(body).not.toContain("1 failed");
    expect(body).not.toContain("failed on the latest code");
    // ONE-PLAN 1210: the line ends with the proof record's checks sentence, the words every surface says.
    expect(lineOf(body, "**Proven**")).toBe(`**Proven** 1 of 2 requirements proven. Proven: file contents read. 1 not proven (${ALREADY_FAILING_WORDS}). Checks: 1 passed, 1 already failing before this change.`);
    expect(body).toContain(`Not proven (${ALREADY_FAILING_WORDS}).`);
    expect(body).toContain(`| 2: Full test suite runs with pytest | Full test suite runs with pytest (${ALREADY_FAILING_WORDS}) | ⚠ Not proven (${ALREADY_FAILING_WORDS}) |`);
    expect(body).toContain(`Requirements and proof: 1 of 2 proven, 1 not proven (${ALREADY_FAILING_WORDS})`);
    // The check itself is listed once as already failing (the old wording, which was right).
    expect(body).toContain("**Already failing before this change**");
    expect(lineOf(body, "**Risk**")).toContain("Low");
  });

  it("a failure of the change itself is still a failure: failed requirement, a failed check, and the risk says so", () => {
    const body = bodyOf(B_REGRESSION, B_PLAN, COMMENT_ONLY);
    expect(body).toContain("Failed: a requirement is not met");
    expect(lineOf(body, "**Proven**")).toContain("1 failed");
    expect(lineOf(body, "**Risk**")).toContain("Medium");
    expect(lineOf(body, "**Risk**")).toContain("1 check failed on the latest code");
  });

  it("a requirement with BOTH an already-failing check and a check the change broke still reads failed (the table, the verdict, the counts and the risk)", () => {
    const own = { id: "own", label: "Lint passes", command: { cwd: CWD, executable: "uvx", args: ["ruff", "check"], timeoutSeconds: 60 } };
    const plan = planOf({ claims: [{ id: "1", text: "The project's checks pass" }], checks: { proposed: [suite, own], proves: { suite: ["1"], own: ["1"] } } });
    const workflow = workflowWith([suite, own], [{ checkId: "suite", status: "FAILED", alreadyFailing: true }, { checkId: "own", status: "FAILED" }]);
    const parts = proofParts(workflow, { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) }, COMMENT_ONLY)!;
    expect(parts.table.rows[0]).toMatchObject({ result: "failed" });
    expect(requirementsOf(parts)![0]).toMatchObject({ result: "failed" });
    expect(requirementsOf(parts)![0]!.checkAlreadyFailing).toBeUndefined();
    const body = bodyOf(workflow, plan, COMMENT_ONLY);
    expect(body).toContain("Failed: a requirement is not met");
    expect(lineOf(body, "**Proven**")).toContain("1 failed");
    expect(lineOf(body, "**Proven**").split(" Checks:")[0]).not.toContain(ALREADY_FAILING_WORDS);
    expect(lineOf(body, "**Risk**")).toContain("1 check failed on the latest code");
    // The already-failing check is still named as already failing, not as one of the failures.
    expect(body).toContain("**Already failing before this change**");
  });

  it("the table reads the check as not checked (never failed) and says why, once per kind: the claim, the check", () => {
    const table = buildProofTable({
      plan: B_PLAN, checkResults: [{ checkId: "calc", label: CALC.label, status: "PASS" }, { checkId: "suite", label: suite.label, status: "FAILED", alreadyFailing: true }],
      scenarioRows: [], testProof: undefined, candidateDigest: undefined,
    });
    const row = table.rows.find((entry) => entry.claimId === "2")!;
    expect(row.result).toBe("not_tested");
    expect(row.evidence).toEqual([expect.objectContaining({ state: "not_checked", alreadyFailing: true })]);
    expect(table.notTested.find((item) => item.kind === "claim")?.reason).toBe(NOT_TESTED_REASONS.claimAlreadyFailing);
    expect(table.notTested.find((item) => item.kind === "check")?.reason).toBe(NOT_TESTED_REASONS.checkAlreadyFailing);
    // A command that could not run is not "already failing", whatever else the result says.
    const broken = buildProofTable({ plan: B_PLAN, checkResults: [{ checkId: "suite", label: suite.label, status: "FAILED", alreadyFailing: true, couldNotRun: true }], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    expect(broken.notTested.find((item) => item.kind === "check")?.reason).toBe(NOT_TESTED_REASONS.checkCouldNotRun);
  });

  it("one requirement with a passing check and an already-failing one is partly tested; the evidence index sends the plain reason", () => {
    const plan = planOf({ claims: [{ id: "1", text: "It works" }], checks: { proposed: [CALC, suite], proves: { calc: ["1"], suite: ["1"] } } });
    const workflow = B_FAILED_BEFORE;
    const parts = proofParts(workflow, { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) }, COMMENT_ONLY)!;
    const requirements = requirementsOf(parts)!;
    expect(requirements[0]).toMatchObject({ result: "partly_tested" });
    expect(requirements[0]!.checkAlreadyFailing).toBeUndefined();
  });

  it("the verdict's own words and counts: items, the Proven line and the drawer's summary agree", () => {
    const input: PrVerdictInput = {
      asOf: NOW, checks: [{ label: "Suite", status: "known_failing", reason: "known_failing_only" }, { label: "Comment", status: "passed" }],
      requirements: [{ id: "1", text: "a", result: "proven" }, { id: "2", text: "b", result: "not_tested", checkAlreadyFailing: true }, { id: "3", text: "c", result: "not_tested", checkCouldNotRun: true }],
      risk: { level: "low", reasons: [], judged: true }, reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false },
    };
    const verdict = prVerdictOf(input);
    expect(verdict.lines.proven).toContain(`1 of 3 requirements proven. Proven: test. 1 couldn't check (the check couldn't run). 1 not proven (${ALREADY_FAILING_WORDS}).`);
    expect(verdict.items.map((item) => item.title)).toContain(`Not proven (${ALREADY_FAILING_WORDS}).`);
    expect(verdict.items.map((item) => item.title)).toContain("Couldn't check: its check couldn't run.");
    expect(verdict.items.some((item) => item.kind === "requirement_failed")).toBe(false);
    expect(verdict.drawers.requirements).toContain(`1 not proven (${ALREADY_FAILING_WORDS})`);
  });

  it("the report lists it as not checked with its reason (never failed); the risk adds a reason only when nothing else passed", () => {
    const report = verificationReport(B_FAILED_BEFORE, COMMENT_ONLY.files, {});
    expect(report.failed).toEqual([]);
    expect(report.notChecked).toEqual([{ label: suite.label, reason: ALREADY_FAILING_REPORT_REASON }]);
    const risk = (r: typeof report) => assessRisk({ changedFiles: COMMENT_ONLY.files, changedFilesComplete: true, report: r, acceptedFindings: [], securityFindings: 0, candidateDigest: CODE.digest });
    expect(risk(report).level).toBe("low");
    expect(risk(report).reasons.join(" ")).not.toContain("failed on the latest code");
    expect(risk(report).reasons.join(" ")).not.toContain("could not be run");
    // Nothing else passed: nothing checked the change, which is its own reason (not a failure, not a check that could not run).
    const onlySuite = verificationReport(workflowWith([suite], [{ checkId: "suite", status: "FAILED", alreadyFailing: true }]), COMMENT_ONLY.files, {});
    expect(onlySuite.failed).toEqual([]);
    expect(risk(onlySuite).level).toBe("medium");
    expect(risk(onlySuite).reasons.join(" ")).toContain("already failed before this change, so nothing checked it");
    expect(risk(onlySuite).reasons.join(" ")).not.toContain("failed on the latest code");
    // A regression is still a failure.
    expect(verificationReport(B_REGRESSION, COMMENT_ONLY.files, {}).failed).toHaveLength(1);
  });
});

describe("4. B: 'the change adds no test' is not said for a comment or whitespace change", () => {
  const hunk = (path: string, body: string) => `## app\n### status\n### diff\ndiff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,3 +1,4 @@\n${body}`;
  const flagged = (path: string, body: string) => parseChangedFiles(hunk(path, body)).files[0]!;

  it("L6 shape: one added '#' comment line at the top of a Python file is comments only; a code line beside it is not", () => {
    expect(flagged("app/calc.py", "+# No-setup check L6 rerun 1206.\n def add(a, b):\n     return a + b").commentsOnly).toBe(true);
    expect(flagged("app/calc.py", "+# a comment\n+x = 1\n def add(a, b):").commentsOnly).toBeUndefined();
    expect(flagged("app/calc.py", "+# a comment\n+\n def add(a, b):").commentsOnly).toBe(true);
  });

  it("comments in other languages, a comment taken out, and a whitespace-only move (a line re-indented) are comments only; an edited code line, an unknown language and a shebang are not", () => {
    expect(flagged("src/a.ts", "+// why\n+/**\n+ * docs\n+ */\n export const a = 1;").commentsOnly).toBe(true);
    expect(flagged("src/a.ts", "-// old\n export const a = 1;").commentsOnly).toBe(true);
    expect(flagged("src/a.ts", "-  return a+b;\n+    return a + b;\n export const a = 1;").commentsOnly).toBe(true);
    expect(flagged("src/a.ts", "-  return a + b;\n+  return a - b;\n export const a = 1;").commentsOnly).toBeUndefined();
    expect(flagged("src/a.xyz", "+// looks like a comment\n content").commentsOnly).toBeUndefined();
    expect(flagged("run.sh", "+#!/bin/sh\n echo hi").commentsOnly).toBeUndefined();
    expect(flagged("run.sh", "+# explain\n echo hi").commentsOnly).toBe(true);
  });

  it("a real code change is not hidden by comments beside it: commenting code out or in, a line moved or reordered, a line indented in Python, a string's inner whitespace, code after a block comment, a continued expression", () => {
    // Code commented out: only the opener and closer are added, the code between them is context.
    expect(flagged("src/a.ts", "+/*\n run();\n+*/\n export const a = 1;").commentsOnly).toBeUndefined();
    // Code commented back in: the opener and closer are taken out.
    expect(flagged("src/a.ts", "-/*\n run();\n-*/\n export const a = 1;").commentsOnly).toBeUndefined();
    // A block comment that closes after a line of code is code.
    expect(flagged("src/a.ts", "+/* note */ run();\n export const a = 1;").commentsOnly).toBeUndefined();
    expect(flagged("src/a.ts", "+/**\n+ * note\n+ */ run();\n export const a = 1;").commentsOnly).toBeUndefined();
    // A line that starts with an asterisk outside a block comment is code (a continued product), not a comment.
    expect(flagged("src/a.ts", "+  * factor;\n export const a = 1;").commentsOnly).toBeUndefined();
    // Two lines swapped is a change of order, however equal the lines are.
    expect(flagged("src/a.ts", "-first();\n-second();\n+second();\n+first();\n export const a = 1;").commentsOnly).toBeUndefined();
    // Python reads indentation: a line moved out of its block is code, a trailing-space change is not.
    expect(flagged("app/calc.py", "-    total = a + b\n+total = a + b\n def add(a, b):").commentsOnly).toBeUndefined();
    expect(flagged("app/calc.py", "-    total = a + b\n+    total = a + b   \n def add(a, b):").commentsOnly).toBe(true);
    // A string's inside whitespace is its value.
    expect(flagged("src/a.ts", "-const s = \"a  b\";\n+const s = \"a b\";\n export const a = 1;").commentsOnly).toBeUndefined();
    // A brace language's code outside strings may be reformatted.
    expect(flagged("src/a.ts", "-  return a+b;\n+    return a + b;\n export const a = 1;").commentsOnly).toBe(true);
    // A glob in a context line opens no block comment: the code line after it that changes is still a change.
    expect(flagged("src/a.ts", " files: [\"src/**/*.ts\"],\n-  run(a);\n+  run(b);").commentsOnly).toBeUndefined();
    // A JSDoc line edited inside its comment (the opener is in the hunk) is a comment change; a code line edited beside it is not.
    expect(flagged("src/a.ts", " /**\n- * old words\n+ * new words\n  */\n export const a = 1;").commentsOnly).toBe(true);
    expect(flagged("src/a.ts", " /**\n- * old words\n+ * new words\n  */\n-export const a = 1;\n+export const a = 2;").commentsOnly).toBeUndefined();
    // Several hunks: one real change among comment hunks is a real change.
    const twoHunks = `${hunk("src/a.ts", "+// why\n export const a = 1;")}\n@@ -20,1 +21,1 @@\n-run(a);\n+run(b);`;
    expect(parseChangedFiles(twoHunks).files[0]!.commentsOnly).toBeUndefined();
  });

  it("Opus review: a space that separates two names or two symbols is code (`return x` is not `returnx`, `j + ++k` is not `j++ + k`), and a line inside a string of several lines is its value, not a comment", () => {
    expect(flagged("src/a.ts", "-  return x;\n+  returnx;\n export const a = 1;").commentsOnly).toBeUndefined();
    expect(flagged("src/a.ts", "-  i = j + ++k;\n+  i = j++ + k;\n export const a = 1;").commentsOnly).toBeUndefined();
    expect(flagged("src/a.ts", "-  i = a - -b;\n+  i = a --b;\n export const a = 1;").commentsOnly).toBeUndefined();
    expect(flagged("src/a.ts", "-  f(a,b);\n+  f( a, b );\n export const a = 1;").commentsOnly).toBe(true);
    // A Python triple-quoted string, a template literal, a shell here-document and a YAML block scalar: a line in them that starts like a comment is the string's text.
    expect(flagged("app/q.py", " SQL = \"\"\"\n-# select 1\n+# select 2\n \"\"\"").commentsOnly).toBeUndefined();
    expect(flagged("src/a.ts", " const t = `\n-// one\n+// two\n `;").commentsOnly).toBeUndefined();
    expect(flagged("run.sh", " cat <<EOF > out\n-# one\n+# two\n EOF").commentsOnly).toBeUndefined();
    expect(flagged("ci.yml", "   run: |\n-    # one\n+    # two\n     echo hi").commentsOnly).toBeUndefined();
    // A backtick inside a comment is no string: the comment change still reads as one.
    expect(flagged("src/a.ts", "-// use `a`\n+// use `b`\n export const a = 1;").commentsOnly).toBe(true);
  });

  it("the host's own counts must be the patch's (a cut patch is not the whole change)", () => {
    const whole = changedFilesFromHostFiles("app", [{ path: "app/calc.py", status: "modified", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+# note\n def add(a, b):" }], true);
    expect(whole.files[0]!.commentsOnly).toBe(true);
    const cut = changedFilesFromHostFiles("app", [{ path: "app/calc.py", status: "modified", additions: 5, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+# note\n def add(a, b):" }], true);
    expect(cut.files[0]!.commentsOnly).toBeUndefined();
    const noPatch = changedFilesFromHostFiles("app", [{ path: "app/calc.py", status: "modified", additions: 1, deletions: 0 }], true);
    expect(noPatch.files[0]!.commentsOnly).toBeUndefined();
  });

  it("B shape: the description has no 'adds no test' item for the comment-only change; a code change with no test still has it", () => {
    expect(bodyOf(B_FAILED_BEFORE, B_PLAN, COMMENT_ONLY)).not.toContain("The change adds no test.");
    const code = changedFilesFromHostFiles("app", [{ path: "app/calc.py", status: "modified", additions: 2, deletions: 1, patch: "@@ -1,3 +1,4 @@\n-    return a + b\n+    total = a + b\n+    return total" }], true);
    expect(bodyOf(B_FAILED_BEFORE, B_PLAN, code)).toContain("The change adds no test.");
  });
});

describe("5. A: a check that could not run is said once", () => {
  const A_PLAN = planOf({
    claims: [{ id: "1", text: "isBlankString returns true for empty strings" }, { id: "2", text: "All core package tests pass with pnpm" }],
    checks: { proposed: [pnpmTest], proves: { unit: ["1", "2"] } },
  });
  const A_WORKFLOW = workflowWith([pnpmTest], [{ checkId: "unit", status: "FAILED", broken: true, programNotFound: true, reason: "pnpm isn't installed" }]);
  const code = changedFilesFromHostFiles("mono", [{ path: "packages/core/src/index.js", status: "modified", additions: 9, deletions: 1, patch: "@@ -1,2 +1,10 @@\n-export {};\n+export function isBlankString(value) {\n+  return typeof value === \"string\" && value.trim() === \"\";\n+}" }, { path: "packages/core/test/core.test.js", status: "modified", additions: 17, deletions: 0, patch: "@@ -1,1 +1,18 @@\n+test(\"blank\", () => {});" }], true);

  it("A shape: 'Couldn't run' names the check once; the 'Something was not tested' item is not made for it (the requirements say what was not proven)", () => {
    const body = bodyOf(A_WORKFLOW, A_PLAN, code);
    expect(body).toContain("Couldn't run");
    expect(body).not.toContain("Something was not tested");
    expect(body).not.toContain("Check: Unit tests pass for core package (it could not run)");
    // The check is still listed where its result belongs: the first things-to-check item, and the Checks table.
    expect(body.split("\n").filter((line) => line.includes("- Unit tests pass for core package")).length).toBeGreaterThanOrEqual(1);
    // Fable 1213B P0-1: "All core package tests pass" is the run record's (only the project's own whole-suite run shows it), so only requirement 1 is "its check couldn't run".
    expect(body).toContain("Couldn't check: its check couldn't run.");
    expect(body).toContain("Requirement 2: All core package tests pass with pnpm (only the project's own run of its whole test suite can show it, and none is in the run record)");
  });

  it("a check whose recorded result gave no answer (unknown) is no row of 'Couldn't run', so it is still listed as not tested", () => {
    const unknown = workflowWith([CALC, pnpmTest], [{ checkId: "calc", status: "PASS" }, { checkId: "unit", status: "UNKNOWN" }]);
    expect(bodyOf(unknown, A_PLAN, code)).toMatch(/Something was not tested|things were not tested/u);
  });

  it("a check that has no recorded result at all (removed, never run) is still listed as not tested", () => {
    const none = workflowWith([CALC, pnpmTest], [{ checkId: "calc", status: "PASS" }]);
    expect(bodyOf(none, A_PLAN, code)).toMatch(/Something was not tested|things were not tested/u);
  });
});

