// G1205-246 / beta 2026-12-06: a pnpm-workspace repository with no saved setup, prepared the way a hosted task prepares it now: the clone phase first (the workspace is readable at once, nothing is installed), then the install
// phase with the install lines Rovara detects for it (the package manager line, then `pnpm install`). A change the day before broke every beta prepare of this shape, so the whole path is run against a real clone: the
// phases end where one pass ends, the links corepack leaves cannot fail the task, and a question task (which stops after the clone phase) never installs anything.
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectDefinition } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { ENABLE_PACKAGE_MANAGER_LINE, stepsOfInstallLines } from "../../packages/broker/src/core/environment/detected-install.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const run = promisify(execFile);

async function pnpmWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rv-pnpm-source-"));
  await run("git", ["init", "--quiet", "--initial-branch=main", directory]);
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "monorepo", private: true, packageManager: "pnpm@9.12.0", scripts: { test: "pnpm -r test" } }));
  await writeFile(join(directory, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeFile(join(directory, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await mkdir(join(directory, "packages/api"), { recursive: true });
  await writeFile(join(directory, "packages/api/package.json"), JSON.stringify({ name: "@acme/api", scripts: { test: "vitest run" } }));
  await run("git", ["-C", directory, "add", "-A"]);
  await run("git", ["-C", directory, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture"]);
  return directory;
}

/** The project as a task with no saved setup is dispatched: the install lines Rovara detected become the setup steps (the package manager line first), the project's own test command the readiness. */
const detectedProject = (): ProjectDefinition => ({
  name: "monorepo", revision: 1,
  repositories: [{ name: "app", url: "http://127.0.0.1/app.git", path: "repo/app", defaultBranch: "main", credentialRef: "app-readwrite" }],
  setup: stepsOfInstallLines([ENABLE_PACKAGE_MANAGER_LINE, "pnpm install --frozen-lockfile"], "repo/app"),
  readiness: [{ cwd: "repo/app", executable: "pnpm", args: ["test"], timeoutSeconds: 30 }],
  orchestratorInstructions: "Delegate all code changes to the remote worker.",
});

describe("a pnpm-workspace repository with no saved setup, prepared in two phases", () => {
  it("the detected install lines include the package manager line and the install, in that order", () => {
    const lines = detectedProject().setup.map((step) => `${step.executable} ${step.args.join(" ")}`);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.some((line) => line.includes("corepack") || line.includes("enable-package-manager") || line.includes("ROVARA_PACKAGE_MANAGER_NOTE"))).toBe(true);
    expect(lines.at(-1)).toContain("pnpm");
  });

  it("the clone phase clones and runs nothing: the repository is readable, nothing is installed, the install is pending", async () => {
    const source = await pnpmWorkspace();
    const root = await mkdtemp(join(tmpdir(), "rv-pnpm-clone-"));
    const ran: string[] = [];
    const manifest = await prepareWorkspace({ rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, phase: "clone", commandRunner: async (command) => { ran.push(command.executable); return ok; } });
    expect(ran).toEqual([]);
    expect(manifest).toMatchObject({ complete: true, installPending: true });
    expect(await readFile(join(root, "repo/app/pnpm-workspace.yaml"), "utf8")).toContain("packages/*");
    expect(await readFile(join(root, "repo/app/packages/api/package.json"), "utf8")).toContain("@acme/api");
  });

  it("the install phase then runs the lines and ends where one pass ends, even when corepack leaves a link out of the workspace (the beta break): the task goes on", async () => {
    const source = await pnpmWorkspace();
    const root = await mkdtemp(join(tmpdir(), "rv-pnpm-install-"));
    const outside = await mkdtemp(join(tmpdir(), "rv-pnpm-outside-"));
    await writeFile(join(outside, "pnpm.js"), "corepack's own file\n");
    await prepareWorkspace({ rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, phase: "clone", commandRunner: async () => ok });
    const ran: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, phase: "install",
      commandRunner: async (command) => {
        ran.push(command.executable);
        if (ran.length === 1) { await mkdir(join(root, ".agentx-python/bin"), { recursive: true }); await symlink(join(outside, "pnpm.js"), join(root, ".agentx-python/bin/pnpm")); }
        return ok;
      },
    });
    expect(manifest.complete).toBe(true);
    expect(manifest.installPending).toBeFalsy();
    // The step that left the link is recorded as the one that stopped the setup (never the task), the link is gone, and what it pointed at is untouched.
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed", failed: [{ stage: "setup", index: 0 }] });
    expect(ran).toHaveLength(1);
    expect(() => lstatSync(join(root, ".agentx-python/bin/pnpm"))).toThrow();
    expect(await readFile(join(outside, "pnpm.js"), "utf8")).toBe("corepack's own file\n");
  });

  it("the install phase with nothing in the way runs every setup line, then the readiness command, and the setup reads ok", async () => {
    const source = await pnpmWorkspace();
    const root = await mkdtemp(join(tmpdir(), "rv-pnpm-clean-"));
    await prepareWorkspace({ rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, phase: "clone", commandRunner: async () => ok });
    const ran: string[] = [];
    const manifest = await prepareWorkspace({ rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, phase: "install", commandRunner: async (command) => { ran.push(command.executable); return ok; } });
    expect(manifest).toMatchObject({ complete: true, setupOutcome: { setup: "ok" } });
    expect(ran).toHaveLength(detectedProject().setup.length + 1);
    expect(ran.at(-1)).toBe("pnpm");
  });

  it("one pass (a worker that does not list the phases, or a project with nothing to defer) reads the same: setup, then readiness, complete", async () => {
    const source = await pnpmWorkspace();
    const root = await mkdtemp(join(tmpdir(), "rv-pnpm-onepass-"));
    const ran: string[] = [];
    const manifest = await prepareWorkspace({ rootPath: root, project: detectedProject(), materializer: clone(source), bestEffort: {}, commandRunner: async (command) => { ran.push(command.executable); return ok; } });
    expect(manifest.complete).toBe(true);
    expect(manifest.installPending).toBeFalsy();
    expect(ran.at(-1)).toBe("pnpm");
  });
});

const ok = { exitCode: 0, stdout: "", stderr: "" };
const clone = (source: string): RepositoryMaterializer => async (_repository, destination) => { await run("git", ["clone", "--quiet", source, destination]); };
