// The guard against a repeat of 2026-12-06 (a change to the package manager line broke every beta preparation in 4 s): ONE full hosted prepare of a pnpm-workspace repository with no saved setup, end to end. The broker starts the
// task (and reads the repository where it holds a code host), the dispatcher sends the preparation (its code host refuses every call), and the worker's own `prepareWorkspace` runs the steps the payload carries against a real git
// checkout, with the real link check, until the preparation completes with its setup recorded. The package manager line runs for real wherever corepack exists (the beta break was in what it left behind); the install and the guard
// are recorded, not run (no registry, and the fake host's content ids are not git's).
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { StoredProjectDefinitionSchema, formatCommandLine } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { ENABLE_PACKAGE_MANAGER_LINE } from "../../packages/broker/src/core/environment/detected-install.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";
import { SHELL_SESSION_SCRIPT } from "../../packages/worker/src/shell-session.js";
import { PNPM_STEPS, PNPM_WORKSPACE, hostedWorld, refusing } from "../support/hosted-prepare-world.js";

const run = promisify(execFile);
const hasCorepack = spawnSync("sh", ["-c", "command -v corepack"], { encoding: "utf8" }).stdout.trim() !== "";

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "rv-hosted-prep-source-"));
  await run("git", ["init", "--quiet", "--initial-branch=main", directory]);
  for (const [path, text] of Object.entries(PNPM_WORKSPACE)) {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  await run("git", ["-C", directory, "add", "-A"]);
  await run("git", ["-C", directory, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture"]);
  return directory;
}
const clone = (source: string): RepositoryMaterializer => async (_repository, destination) => { await run("git", ["clone", "--quiet", source, destination]); };

describe("a full hosted prepare of a pnpm-workspace repository with no saved setup", () => {
  it("start (broker) -> dispatch (no code host) -> the worker's prepare: the steps are the detected install, the preparation completes and records its setup, and no link leaves the workspace", async () => {
    const w = await hostedWorld();
    w.wireStartRead();
    const started = await w.start();
    w.useHost(refusing(w.host));
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const sent = await w.prepareJob(started.task.workspaceId);
    const payload = sent.job?.payload as { project: Record<string, unknown> } | undefined;
    expect(payload?.project).toBeDefined();
    const steps = (payload!.project["setup"] as Array<{ executable: string; args: string[]; cwd: string }>);
    expect(steps.map((step) => formatCommandLine(step as never)).slice(1)).toEqual(PNPM_STEPS);

    const root = await mkdtemp(join(tmpdir(), "rv-hosted-prep-"));
    const userBase = join(root, ".agentx-python");
    const ran: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: StoredProjectDefinitionSchema.parse(payload!.project), materializer: clone(await fixture()), bestEffort: {},
      commandRunner: async (command) => {
        const line = formatCommandLine(command);
        ran.push(line);
        if (line === ENABLE_PACKAGE_MANAGER_LINE && hasCorepack) {
          const env: NodeJS.ProcessEnv = { PATH: [...(process.env["PATH"] ?? "").split(delimiter), join(userBase, "bin")].join(delimiter), HOME: mkdtempSync(join(tmpdir(), "rv-hosted-prep-home-")), PYTHONUSERBASE: userBase };
          mkdirSync(userBase, { recursive: true });
          const result = spawnSync("bash", ["-c", 'eval "$1"', "bash", SHELL_SESSION_SCRIPT, "", line], { cwd: join(root, command.cwd), env, encoding: "utf8" });
          return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toMatchObject({ setup: "ok" });
    expect(ran.at(-1)).toContain("pnpm install --frozen-lockfile");
    expect(ran).toContain(ENABLE_PACKAGE_MANAGER_LINE);
    // Where corepack exists the line really ran and left small scripts, never links, in the sandbox's user base.
    if (hasCorepack) expect(readdirSync(join(userBase, "bin")).sort()).toEqual(["pnpm", "pnpx", "yarn", "yarnpkg"]);
    expect(readdirSync(join(root, "repo/demo"))).toEqual(expect.arrayContaining(["pnpm-workspace.yaml", "packages"]));
  });
});
