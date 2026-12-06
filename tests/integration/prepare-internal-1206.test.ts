// Beta 2026-12-06: after the package manager line started making pnpm and yarn available (`corepack enable --install-directory` into the sandbox's Python user base, which is under the workspace), every task with pnpm or yarn and
// no saved setup failed its preparation in about 4 s: corepack's links point at its own files outside the workspace, and the link check after the setup step threw "workspace path escapes its root" (the operation's error; the
// worker log only said `errorClass: "internal"`). These tests hold the exact shape: the line now writes small scripts (no link), a best-effort setup step that leaves an escaping link is recorded and the task goes on, and the
// worker log names the failure with a fixed label.
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ProjectDefinition } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { ENABLE_PACKAGE_MANAGER_LINE } from "../../packages/broker/src/core/environment/detected-install.js";
import { assertContainedSymlinks, prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";
import { SHELL_SESSION_SCRIPT } from "../../packages/worker/src/shell-session.js";
import { describeFailure } from "../../packages/worker/src/worker-log.js";

const run = promisify(execFile);
const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

/** One setup line the way the sandbox runs it: bash, the session script, PATH with the image's folders and then the user base's bin. */
function runLine(line: string, options: { cwd: string; pathFolders: string[]; userBase: string; home: string }): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { PATH: [...options.pathFolders, join(options.userBase, "bin")].join(delimiter), HOME: options.home, PYTHONUSERBASE: options.userBase };
  const ran = spawnSync("bash", ["-c", 'eval "$1"', "bash", SHELL_SESSION_SCRIPT, "", line], { cwd: options.cwd, env, encoding: "utf8" });
  return { status: ran.status, stdout: ran.stdout ?? "", stderr: ran.stderr ?? "" };
}

const realCorepack = spawnSync("sh", ["-c", "command -v corepack"], { encoding: "utf8" }).stdout.trim();

describe("the package manager line leaves no link out of the workspace (beta 2026-12-06: workspace path escapes its root)", () => {
  it.skipIf(realCorepack === "")("the old `corepack enable --install-directory` under the workspace fails the link check with the beta error; the new line passes it", async () => {
    const folders = (process.env["PATH"] ?? "").split(delimiter);
    const oldRoot = tmp("rv-prep-old-");
    const oldBase = join(oldRoot, ".agentx-python");
    mkdirSync(join(oldBase, "bin"), { recursive: true });
    const linked = spawnSync("corepack", ["enable", "pnpm", "yarn", "--install-directory", join(oldBase, "bin")], { encoding: "utf8", env: { ...process.env, HOME: tmp("rv-prep-home-") } });
    expect(linked.status, linked.stderr).toBe(0);
    expect(lstatSync(join(oldBase, "bin", "pnpm")).isSymbolicLink()).toBe(true);
    await expect(assertContainedSymlinks(oldRoot)).rejects.toThrow("workspace path escapes its root");

    const root = tmp("rv-prep-new-");
    const userBase = join(root, ".agentx-python");
    const ran = runLine(ENABLE_PACKAGE_MANAGER_LINE, { cwd: root, pathFolders: folders, userBase, home: tmp("rv-prep-home-") });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).not.toContain("couldn't enable");
    for (const name of ["pnpm", "pnpx", "yarn", "yarnpkg"]) expect(lstatSync(join(userBase, "bin", name)).isFile()).toBe(true);
    await expect(assertContainedSymlinks(root)).resolves.toBeUndefined();
  });

  it("the scripts it writes run corepack with the tool's name and every argument, and replace a link an older run left (never writing through it)", () => {
    const image = tmp("rv-prep-image-");
    writeFileSync(join(image, "corepack"), "#!/bin/sh\necho \"corepack $*\"\n");
    chmodSync(join(image, "corepack"), 0o755);
    for (const tool of ["bash", "sh", "mkdir", "rm", "chmod", "printf", "tail", "tr", "cut"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found.startsWith("/") && !existsSync(join(image, tool))) spawnSync("ln", ["-s", found, join(image, tool)]);
    }
    const root = tmp("rv-prep-wrap-");
    const userBase = join(root, ".agentx-python");
    mkdirSync(join(userBase, "bin"), { recursive: true });
    const target = join(tmp("rv-prep-outside-"), "pnpm.js");
    writeFileSync(target, "untouched\n");
    spawnSync("ln", ["-s", target, join(userBase, "bin", "pnpm")]);
    const where = { cwd: root, pathFolders: [image], userBase, home: tmp("rv-prep-home-") };
    expect(runLine(ENABLE_PACKAGE_MANAGER_LINE, where).status).toBe(0);
    expect(lstatSync(join(userBase, "bin", "pnpm")).isSymbolicLink()).toBe(false);
    expect(spawnSync("cat", [target], { encoding: "utf8" }).stdout).toBe("untouched\n");
    expect(readdirSync(join(userBase, "bin")).sort()).toEqual(["pnpm", "pnpx", "yarn", "yarnpkg"]);
    const install = runLine("pnpm install --frozen-lockfile", where);
    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout).toContain("corepack pnpm install --frozen-lockfile");
  });
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rv-prep-source-"));
  await run("git", ["init", "--quiet", "--initial-branch=main", directory]);
  await writeFile(join(directory, "package.json"), "{\"private\":true}\n");
  await run("git", ["-C", directory, "add", "-A"]);
  await run("git", ["-C", directory, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture"]);
  return directory;
}

const clone = (source: string): RepositoryMaterializer => async (_repository, destination) => { await run("git", ["clone", "--quiet", source, destination]); };

const project = (): ProjectDefinition => ({
  name: "monorepo",
  revision: 1,
  repositories: [{ name: "app", url: "http://127.0.0.1/app.git", path: "repo/app", defaultBranch: "main", credentialRef: "app-readwrite" }],
  setup: [
    { cwd: "repo/app", executable: "enable-package-manager", args: [], timeoutSeconds: 120 },
    { cwd: "repo/app", executable: "pnpm", args: ["install", "--frozen-lockfile"], timeoutSeconds: 600 },
  ],
  readiness: [{ cwd: "repo/app", executable: "pnpm", args: ["test"], timeoutSeconds: 30 }],
  orchestratorInstructions: "Delegate all code changes to the remote worker.",
});

describe("a setup step that leaves a link out of the workspace never fails a task's own preparation (owner rule: setup never stops a task)", () => {
  it("best effort: the link is removed (not what it points at), the step is recorded as the one that stopped the setup, and the preparation completes", async () => {
    const root = await mkdtemp(join(tmpdir(), "rv-prep-be-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-prep-be-outside-"));
    await writeFile(join(outside, "pnpm.js"), "corepack's own file\n");
    const ran: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: project(), materializer: clone(await fixture()), bestEffort: {},
      commandRunner: async (command) => {
        ran.push(command.executable);
        // The beta shape: the first setup step links pnpm, under the workspace, to a file outside it.
        if (command.executable === "enable-package-manager") {
          await run("mkdir", ["-p", join(root, ".agentx-python/bin")]);
          await symlink(join(outside, "pnpm.js"), join(root, ".agentx-python/bin/pnpm"));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(manifest.complete).toBe(true);
    expect(ran).toEqual(["enable-package-manager"]);
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", summary: expect.stringContaining("left a link to outside the workspace") as unknown }] });
    expect(existsSync(join(root, ".agentx-python/bin/pnpm"))).toBe(false);
    expect(existsSync(join(outside, "pnpm.js"))).toBe(true);
  });

  it("best effort: a link to a FOLDER outside the workspace, nested in a real folder, is removed as a link; nothing inside the folder it pointed at is touched", async () => {
    const root = await mkdtemp(join(tmpdir(), "rv-prep-dir-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-prep-dir-outside-"));
    await writeFile(join(outside, "keep.txt"), "kept\n");
    const manifest = await prepareWorkspace({
      rootPath: root, project: project(), materializer: clone(await fixture()), bestEffort: {},
      commandRunner: async (command) => {
        if (command.executable === "enable-package-manager") {
          await mkdir(join(root, "repo/app/a/b"), { recursive: true });
          await symlink(outside, join(root, "repo/app/a/b/out"));
          await symlink(join(root, "does-not-exist"), join(root, "repo/app/a/dangling"));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed" });
    expect(existsSync(join(root, "repo/app/a/b"))).toBe(true);
    expect(lstatSync(join(root, "repo/app/a/b")).isDirectory()).toBe(true);
    expect(() => lstatSync(join(root, "repo/app/a/b/out"))).toThrow();
    expect(() => lstatSync(join(root, "repo/app/a/dangling"))).toThrow();
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
  });

  it("best effort: nothing is removed while the setup's sandbox may still run (a swapped folder could turn the unlink outside the workspace); the link goes only at the end", async () => {
    const root = await mkdtemp(join(tmpdir(), "rv-prep-late-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-prep-late-outside-"));
    const link = join(root, "repo/app/escape");
    const seen: boolean[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: project(), materializer: clone(await fixture()), bestEffort: {},
      onDiagnostic: (message) => { if (message.startsWith("setup step 1 left")) seen.push(lstatSync(link).isSymbolicLink()); },
      commandRunner: async (command) => {
        if (command.executable === "enable-package-manager") await symlink(outside, link);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(seen).toEqual([true]);
    expect(manifest.complete).toBe(true);
    expect(() => lstatSync(link)).toThrow();
  });

  it("best effort: a link a READINESS command leaves is removed at the end too, and the preparation completes (owner rule: setup never stops a task)", async () => {
    const root = await mkdtemp(join(tmpdir(), "rv-prep-ready-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-prep-ready-outside-"));
    await writeFile(join(outside, "keep.txt"), "kept\n");
    const diagnostics: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: project(), materializer: clone(await fixture()), bestEffort: {},
      onDiagnostic: (message) => { diagnostics.push(message); },
      commandRunner: async (command) => {
        if (command.executable === "pnpm" && command.args[0] === "test") await symlink(outside, join(root, "repo/app/from-test"));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toMatchObject({ setup: "ok" });
    expect(() => lstatSync(join(root, "repo/app/from-test"))).toThrow();
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    expect(diagnostics).toContain("removed 1 link(s) to outside the workspace");
  });

  it("strict (the setup check) still refuses it, as before", async () => {
    const root = await mkdtemp(join(tmpdir(), "rv-prep-strict-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-prep-strict-outside-"));
    await expect(prepareWorkspace({
      rootPath: root, project: project(), materializer: clone(await fixture()),
      commandRunner: async (command) => {
        if (command.executable === "enable-package-manager") await symlink(outside, join(root, "repo/app/escape"));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    })).rejects.toThrow("workspace path escapes its root");
  });
});

describe("invocation.failed names an internal failure with a fixed label, never its text", () => {
  it("labels the beta error, and gives no label to text it does not know", () => {
    expect(describeFailure(new Error("workspace path escapes its root"))).toEqual({ errorClass: "internal", failureLabel: "workspace-link-escapes" });
    expect(describeFailure(new Error("broken symlink is not allowed in workspace: repo/app/secret-name"))).toEqual({ errorClass: "internal", failureLabel: "workspace-link-broken" });
    expect(describeFailure(new Error("something about repo/app/secret-name"))).toEqual({ errorClass: "internal" });
  });
});
