import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BEST_EFFORT_SETUP_SECONDS, type ProjectDefinition, type StoredProjectDefinition } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";
import { assertWorkspaceReady, evaluateReadiness } from "../../packages/worker/src/readiness.js";
import { projectCheckKey, readCheckHistory } from "../../packages/worker/src/verification/check-history.js";
import { linkInstalledRuntimeDependencies } from "../../packages/verifier/src/runtime-cli.js";

const run = promisify(execFile);
describe("workspace preparation", () => {
  it("allows retained runtime dependency links at the trusted top-level backing root and still rejects repo links", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-runtime-workspace-"));
    const source = await createGitFixture("runtime-backing");
    const project = fixtureProject([{ name: "runtime-backing", commit: source.commit }]);
    const optionsWithoutBacking = {
      rootPath: root,
      project,
      materializer: async (_repository: StoredProjectDefinition["repositories"][number], destination: string) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
    };
    await prepareWorkspace(optionsWithoutBacking);

    const backing = join(root, ".agentx-runtime");
    await mkdir(join(backing, "evidence", "actual-cli", "project"), { recursive: true, mode: 0o755 });
    await chmod(backing, 0o755);
    const owner = await stat(backing);
    const runtimeBackingOwner = { uid: owner.uid, gid: owner.gid };
    // A hermetic packaged root: the host profile's own (/opt/agentx on Linux) is absent on CI hosts.
    const installedRoot = await realpath(await mkdtemp(join(tmpdir(), "agentx-installed-worker-")));
    await mkdir(join(installedRoot, "node_modules"), { recursive: true });
    await linkInstalledRuntimeDependencies(join(backing, "evidence", "actual-cli", "project"), root, installedRoot);

    await expect(prepareWorkspace({ ...optionsWithoutBacking, trustedRuntimeBackingOwner: runtimeBackingOwner })).resolves.toMatchObject({ complete: true });
    await expect(prepareWorkspace({
      ...optionsWithoutBacking,
      trustedRuntimeBackingOwner: { ...runtimeBackingOwner, uid: runtimeBackingOwner.uid + 1 },
    })).rejects.toThrow("trusted verifier runtime backing directory is not the fixed private root");

    const repositoryRoot = join(root, "repo", "runtime-backing");
    await symlink(join(source.directory, "README.md"), join(repositoryRoot, "outside-repository-link"));
    await expect(prepareWorkspace({ ...optionsWithoutBacking, trustedRuntimeBackingOwner: runtimeBackingOwner })).rejects.toThrow(
      "workspace path escapes its root",
    );
  });

  it("does not allow a configured repository to overlap the trusted verifier runtime backing directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-runtime-repository-"));
    const source = await createGitFixture("runtime-repository");
    const project = fixtureProject([{ name: "runtime-repository", commit: source.commit }]);
    const runtimeRepositoryProject: ProjectDefinition = {
      ...project,
      repositories: [{ ...project.repositories[0]!, path: ".agentx-runtime" }],
    };
    await expect(prepareWorkspace({
      rootPath: root,
      project: runtimeRepositoryProject,
      trustedRuntimeBackingOwner: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
    })).rejects.toThrow("repository path overlaps the reserved verifier runtime backing directory");
  });

  it("materializes the working tree after a no-checkout clone", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("no-checkout");
    const project = fixtureProject([{ name: "no-checkout", commit: source.commit }]);
    const credentialProvider = async () => ({ token: "short-lived-token" });

    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      credentialProvider,
      materializer: async (_repository, destination, credential) => {
        expect(credential).toEqual({ token: "short-lived-token" });
        await run("git", ["clone", "--quiet", "--no-checkout", source.directory, destination]);
      },
    });

    expect(manifest.complete).toBe(true);
    expect(manifest.repositories[0]).toMatchObject({
      defaultBranch: "main",
      resolvedCommit: source.commit,
    });
    await expect(readFile(join(root, "repo/no-checkout/README.md"), "utf8")).resolves.toBe(
      "# no-checkout\n",
    );
  });

  it("resumes a partial clone and never replaces an existing checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const sources = await Promise.all([createGitFixture("one"), createGitFixture("two")]);
    const project = fixtureProject([
      { name: "one", commit: sources[0].commit },
      { name: "two", commit: sources[1].commit },
    ]);
    const cloneCounts = new Map<string, number>();
    let failSecondClone = true;
    const materializer: RepositoryMaterializer = async (repository, destination) => {
      cloneCounts.set(repository.name, (cloneCounts.get(repository.name) ?? 0) + 1);
      if (repository.name === "two" && failSecondClone) {
        failSecondClone = false;
        throw new Error("simulated repository outage");
      }
      const source = sources[repository.name === "one" ? 0 : 1].directory;
      await run("git", ["clone", "--quiet", source, destination]);
    };

    await expect(prepareWorkspace({ rootPath: root, project, materializer })).rejects.toThrow(
      "simulated repository outage",
    );
    await writeFile(join(root, "repo/one/private-edit.txt"), "must survive\n");

    const manifest = await prepareWorkspace({ rootPath: root, project, materializer });

    expect(manifest.complete).toBe(true);
    expect(cloneCounts.get("one")).toBe(1);
    expect(cloneCounts.get("two")).toBe(2);
    await expect(readFile(join(root, "repo/one/private-edit.txt"), "utf8")).resolves.toBe("must survive\n");
  });

  it("records completed setup steps atomically and retries only unfinished work", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("setup");
    const project = {
      ...fixtureProject([{ name: "setup", commit: source.commit }]),
      setup: [
        { cwd: "repo/setup", executable: "fixture-step-zero", args: [], timeoutSeconds: 2 },
        { cwd: "repo/setup", executable: "fixture-step-one", args: [], timeoutSeconds: 2 },
      ],
    } satisfies ProjectDefinition;
    const stepRuns = [0, 0];
    let failStepOne = true;

    const options = {
      rootPath: root,
      project,
      materializer: (async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      }) satisfies RepositoryMaterializer,
      commandRunner: async (_command: ProjectDefinition["setup"][number], index: number) => {
        stepRuns[index] = (stepRuns[index] ?? 0) + 1;
        if (index === 1 && failStepOne) {
          failStepOne = false;
          throw new Error("setup failed once");
        }
        return { exitCode: 0, stdout: `step ${index}`, stderr: "" };
      },
    };

    await expect(prepareWorkspace(options)).rejects.toThrow("setup failed once");
    const manifest = await prepareWorkspace(options);

    expect(stepRuns).toEqual([1, 2]);
    expect(manifest.completedSetupSteps).toEqual([0, 1]);
    expect(JSON.parse(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8"))).toEqual(
      manifest,
    );
  });

  it("records the keys of the readiness commands it ran, so a task knows which checks passed at preparation (spec 051 Ruling J)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("ready");
    const readiness = [
      { cwd: "repo/ready", executable: "fixture-check", args: ["a"], timeoutSeconds: 2 },
      { cwd: "repo/ready", executable: "fixture-check", args: ["b"], timeoutSeconds: 2, env: { CI: "1" } },
    ];
    const project = { ...fixtureProject([{ name: "ready", commit: source.commit }]), readiness } satisfies ProjectDefinition;
    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(manifest.readinessCommandKeys).toEqual(readiness.map(projectCheckKey));
  });

  it("records passed for its readiness commands in the check history, so a stale failed cannot mask a later regression (spec 051 Ruling M)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("history");
    const readiness = [{ cwd: "repo/history", executable: "fixture-check", args: ["a"], timeoutSeconds: 2 }];
    const project = { ...fixtureProject([{ name: "history", commit: source.commit }]), readiness } satisfies ProjectDefinition;
    const key = projectCheckKey(readiness[0]!);
    const other = "f".repeat(64);
    // An earlier task's final round left the check failing, and another command's outcome.
    await mkdir(join(root, ".agentx"), { recursive: true });
    await writeFile(join(root, ".agentx/last-checks.json"), JSON.stringify({ schemaVersion: 1, outcomes: { [key]: "failed", [other]: "failed" } }));
    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(manifest.complete).toBe(true);
    const history = await readCheckHistory(root, manifest);
    expect(history.lastOutcomes).toEqual({ [key]: "passed", [other]: "failed" });
  });

  it("does not fail preparation when the check history cannot be written: it removes the history and reports it redacted (Ruling N)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("history-blocked");
    const readiness = [{ cwd: "repo/history-blocked", executable: "fixture-check", args: ["a"], timeoutSeconds: 2 }];
    const project = { ...fixtureProject([{ name: "history-blocked", commit: source.commit }]), readiness } satisfies ProjectDefinition;
    // A non-empty directory where the history goes: the write (a rename) fails, the removal does not.
    const awsKey = "AKIAIOSFODNN7EXAMPLE";
    await mkdir(join(root, ".agentx/last-checks.json", awsKey), { recursive: true });
    const diagnostics: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      onDiagnostic: (message) => { diagnostics.push(message); },
    });
    expect(manifest.complete).toBe(true);
    expect(existsSync(join(root, ".agentx/last-checks.json"))).toBe(false);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("check history");
    expect(diagnostics[0]).not.toContain(awsKey);
  });

  it("fails preparation when the check history can neither be written nor removed (Ruling N)", async (context) => {
    // chmod does not stop root (M-9).
    if (process.getuid?.() === 0) context.skip();
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("history-stuck");
    const readiness = [{ cwd: "repo/history-stuck", executable: "fixture-check", args: ["a"], timeoutSeconds: 2 }];
    const project = { ...fixtureProject([{ name: "history-stuck", commit: source.commit }]), readiness } satisfies ProjectDefinition;
    // A directory the worker cannot empty: nothing stale may survive, so preparation fails.
    const locked = join(root, ".agentx/last-checks.json/locked");
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, "stale"), "failed");
    await chmod(locked, 0o500);
    try {
      await expect(prepareWorkspace({
        rootPath: root,
        project,
        materializer: async (_repository, destination) => {
          await run("git", ["clone", "--quiet", source.directory, destination]);
        },
        commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        onDiagnostic: () => undefined,
      })).rejects.toThrow(/check history/);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it("ignores an inaccessible filesystem-owned lost+found directory at the workspace root", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("ebs-root");
    const project = fixtureProject([{ name: "ebs-root", commit: source.commit }]);
    const systemDirectory = join(root, "lost+found");
    await mkdir(systemDirectory);
    await chmod(systemDirectory, 0o000);

    try {
      const manifest = await prepareWorkspace({
        rootPath: root,
        project,
        materializer: async (_repository, destination) => {
          await run("git", ["clone", "--quiet", source.directory, destination]);
        },
      });
      expect(manifest.complete).toBe(true);
    } finally {
      await chmod(systemDirectory, 0o700);
    }
  });

  it("prepares a workspace whose stored definition has a connector of an unknown type", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("rolled-back");
    const project = {
      ...fixtureProject([{ name: "rolled-back", commit: source.commit }]),
      integrations: {
        connectors: [
          {
            name: "tracker",
            type: "future-vendor",
            credentialRef: "future-vendor-key",
            scopes: ["rolled-back"],
            tools: [{ name: "list_items", access: "read" }],
          },
        ],
      },
    } satisfies StoredProjectDefinition;

    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
    });

    expect(manifest.complete).toBe(true);
  });

  it("still rejects a project whose non-connector field is invalid", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const project: ProjectDefinition = {
      ...fixtureProject([{ name: "bad", commit: "deadbeef" }]),
      revision: -1,
    };

    await expect(prepareWorkspace({ rootPath: root, project })).rejects.toThrow();
  });

  // #54: a command's env reaches that command only, over the worker's own environment.
  it("gives a setup step and a readiness check their own env, and not the next step's", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("env");
    const record = 'printf "%s|%s|%s" "${STEP_VALUE-unset}" "${GIT_CONFIG_COUNT-unset}" "$(command -v git >/dev/null && echo path-kept)" > "$1"';
    const project = {
      ...fixtureProject([{ name: "env", commit: source.commit }]),
      setup: [
        { cwd: "repo/env", executable: "sh", args: ["-c", record, "sh", "../../step-zero.txt"], timeoutSeconds: 10, env: { STEP_VALUE: "zero value" } },
        { cwd: "repo/env", executable: "sh", args: ["-c", record, "sh", "../../step-one.txt"], timeoutSeconds: 10 },
      ],
      readiness: [
        { cwd: "repo/env", executable: "sh", args: ["-c", 'test "$READY_FLAG" = "yes, ready"'], timeoutSeconds: 10, env: { READY_FLAG: "yes, ready" } },
      ],
    } satisfies ProjectDefinition;
    const manifest = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
    });

    expect(manifest.complete).toBe(true);
    await expect(readFile(join(root, "step-zero.txt"), "utf8")).resolves.toBe("zero value|1|path-kept");
    await expect(readFile(join(root, "step-one.txt"), "utf8")).resolves.toBe("unset|1|path-kept");
  });

  it("never shows a step's env value when the step fails (#54)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("env-failure");
    const value = "env-value-that-must-not-be-shown";
    const project = {
      ...fixtureProject([{ name: "env-failure", commit: source.commit }]),
      setup: [{ cwd: "repo/env-failure", executable: "sh", args: ["-c", "exit 3"], timeoutSeconds: 10, env: { SOME_SETTING: value } }],
    } satisfies ProjectDefinition;
    const failure = await prepareWorkspace({
      rootPath: root,
      project,
      materializer: async (_repository, destination) => {
        await run("git", ["clone", "--quiet", source.directory, destination]);
      },
    }).then(() => { throw new Error("preparation unexpectedly succeeded"); }, (error: unknown) => error as Error);
    expect(failure.message).toBe("setup step 0 (sh -c exit 3 in repo/env-failure) exited 3");
    expect(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")).not.toContain(value);
  });

  it("does not permit coding until every configured readiness check succeeds", async () => {
    await expect(
      evaluateReadiness(
        {
          rootPath: "/mnt/workspace",
          commands: [{ cwd: "repo/app", executable: "check", args: [], timeoutSeconds: 1 }],
        },
        async () => ({ exitCode: 1, stdout: "", stderr: "not ready" }),
      ),
    ).resolves.toMatchObject({ ready: false });

    expect(() => assertWorkspaceReady("PREPARING")).toThrow(/not ready/i);
    expect(() => assertWorkspaceReady("PREPARATION_FAILED")).toThrow(/preparation failed/i);
    expect(() => assertWorkspaceReady("READY")).not.toThrow();
  });
});

// #154: a failed setup step or readiness check says which command failed, and why, with the last
// lines of its error output, redacted before they are cut.
describe("a failed setup or readiness command (#154)", () => {
  const TOKEN = `ghp_${"A1b2C3d4E5".repeat(4)}`;

  async function preparing(name: string, commands: { setup?: ProjectDefinition["setup"]; readiness?: ProjectDefinition["readiness"] }) {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture(name);
    const project = { ...fixtureProject([{ name, commit: source.commit }]), ...commands } satisfies ProjectDefinition;
    const materializer: RepositoryMaterializer = async (_repository, destination) => {
      await run("git", ["clone", "--quiet", source.directory, destination]);
    };
    const failure = await prepareWorkspace({ rootPath: root, project, materializer }).then(
      () => { throw new Error("preparation unexpectedly succeeded"); },
      (error: unknown) => error as Error,
    );
    const manifest = JSON.parse(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")) as { failure?: string };
    return { message: failure.message, manifest };
  }

  it("names the step's command and directory and says it timed out, with its limit", async () => {
    const { message, manifest } = await preparing("timeout", {
      setup: [{ cwd: "repo/timeout", executable: "sleep", args: ["30"], timeoutSeconds: 1 }],
    });
    expect(message).toBe("setup step 0 (sleep 30 in repo/timeout) timed out after 1 s");
    expect(manifest.failure).toBe(message);
  });

  it("says a step exited with its code and shows only the last lines of its error output", async () => {
    const { message } = await preparing("noisy", {
      setup: [{ cwd: "repo/noisy", executable: "sh", args: ["-c", "i=1; while [ $i -le 100 ]; do echo line-$i >&2; i=$((i+1)); done; exit 3"], timeoutSeconds: 10 }],
    });
    expect(message).toMatch(/^setup step 0 \(sh -c i=1; .* in repo\/noisy\) exited 3\nLast lines:\n/);
    const lines = message.split("Last lines:\n")[1]!.split("\n");
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("line-81");
    expect(lines.at(-1)).toBe("line-100");
    expect(message).not.toContain("line-80\n");
    expect(message.length).toBeLessThanOrEqual(1_000);
  });

  it("shows the last lines of a step's printed output when it wrote no error output (#225)", async () => {
    const { message, manifest } = await preparing("stdout", {
      setup: [{ cwd: "repo/stdout", executable: "sh", args: ["-c", `echo npm ci failed; echo token ghp_${"Q1w2E3r4T5".repeat(4)}; exit 1`], timeoutSeconds: 10 }],
    });
    expect(message).toBe("setup step 0 (sh -c echo npm ci failed; echo token [REDACTED]; exit 1 in repo/stdout) exited 1\nLast lines:\nnpm ci failed\ntoken [REDACTED]");
    expect(manifest.failure).toBe(message);
  });

  it("shows the printed output's last lines, then the error output's, when both have lines (#225)", async () => {
    const { message } = await preparing("both", {
      setup: [{ cwd: "repo/both", executable: "sh", args: ["-c", "echo built 3 of 4; echo step 4 broke >&2; exit 2"], timeoutSeconds: 10 }],
    });
    expect(message).toBe("setup step 0 (sh -c echo built 3 of 4; echo step 4 broke >&2; exit 2 in repo/both) exited 2\nLast lines:\nbuilt 3 of 4\nstep 4 broke");
  });

  it("gives the error output the last lines first when it fills them (#225)", async () => {
    const { message } = await preparing("both-noisy", {
      setup: [{ cwd: "repo/both-noisy", executable: "sh", args: ["-c", "echo printed; i=1; while [ $i -le 30 ]; do echo err-$i >&2; i=$((i+1)); done; exit 1"], timeoutSeconds: 10 }],
    });
    const lines = message.split("Last lines:\n")[1]!.split("\n");
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("err-11");
    expect(lines).not.toContain("printed");
  });

  it("keeps the end of more than 1 MiB of error output, where the error is, and lets the step finish", async () => {
    const script = "process.stderr.write(\"noise\\n\".repeat(400000)); process.stderr.write(\"the real error\\n\"); process.exitCode = 1;";
    const { message } = await preparing("flood", {
      setup: [{ cwd: "repo/flood", executable: process.execPath, args: ["-e", script], timeoutSeconds: 20 }],
    });
    expect(message).toMatch(/\) exited 1\nLast lines:\n/);
    expect(message.endsWith("noise\nthe real error")).toBe(true);
  });

  it("says a step could not run when its executable does not exist (#154 review)", async () => {
    const { message } = await preparing("missing-exe", {
      setup: [{ cwd: "repo/missing-exe", executable: "agentx-no-such-command-154", args: [], timeoutSeconds: 10 }],
    });
    expect(message).toMatch(/^setup step 0 \(agentx-no-such-command-154 in repo\/missing-exe\) could not run\nLast lines:\n.*ENOENT/);
  });

  it("names the step when its directory does not exist (#154 review)", async () => {
    const { message } = await preparing("missing-cwd", {
      setup: [{ cwd: "repo/missing-cwd/nowhere", executable: "true", args: [], timeoutSeconds: 10 }],
    });
    expect(message).toBe("setup step 0 (true in repo/missing-cwd/nowhere) could not run\nLast lines:\ndirectory does not exist in this workspace: repo/missing-cwd/nowhere");
  });

  it("caps the command at 120 characters", async () => {
    const { message } = await preparing("long", {
      setup: [{ cwd: "repo/long", executable: "sh", args: ["-c", `exit 1; ${"x".repeat(300)}`], timeoutSeconds: 10 }],
    });
    const shown = /^setup step 0 \((.*) in repo\/long\) exited 1$/.exec(message)?.[1];
    expect(shown).toBeDefined();
    expect(shown!.length).toBeLessThanOrEqual(120);
    expect(shown!.endsWith("...")).toBe(true);
  });

  it("says a step was killed by a signal", async () => {
    const { message } = await preparing("killed", {
      setup: [{ cwd: "repo/killed", executable: "sh", args: ["-c", "kill -KILL $$"], timeoutSeconds: 10 }],
    });
    expect(message).toBe("setup step 0 (sh -c kill -KILL $$ in repo/killed) was killed by SIGKILL");
  });

  it("redacts a token in the step's arguments and in its error output, before the output is cut", async () => {
    const { message, manifest } = await preparing("secret", {
      setup: [{ cwd: "repo/secret", executable: "sh", args: ["-c", `echo "fatal: bad credentials ${TOKEN}" >&2; exit 1`, "--token", TOKEN], timeoutSeconds: 10 }],
    });
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(TOKEN.slice(0, 12));
    expect(message).toContain("--token [REDACTED]");
    expect(message).toContain("fatal: bad credentials [REDACTED]");
    expect(JSON.stringify(manifest.failure)).not.toContain(TOKEN.slice(0, 12));
  });

  it("fails a setup step that timed out even when it exited 0 on SIGTERM (#170 review)", async () => {
    const { message } = await preparing("trapped", {
      setup: [{ cwd: "repo/trapped", executable: "sh", args: ["-c", "trap 'exit 0' TERM; sleep 30 & wait"], timeoutSeconds: 1 }],
    });
    expect(message).toBe("setup step 0 (sh -c trap 'exit 0' TERM; sleep 30 & wait in repo/trapped) timed out after 1 s");
  });

  it("is not ready when a readiness check timed out, even when it exited 0 on SIGTERM (#170 review)", async () => {
    const { message } = await preparing("trapready", {
      readiness: [{ cwd: "repo/trapready", executable: "sh", args: ["-c", "trap 'exit 0' TERM; sleep 30 & wait"], timeoutSeconds: 1 }],
    });
    expect(message).toBe("readiness check 0 (sh -c trap 'exit 0' TERM; sleep 30 & wait in repo/trapready) timed out after 1 s");
  });

  it("stores a failed preparation's reason in the manifest redacted (#170 review)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const project = fixtureProject([{ name: "clonefail", commit: "a".repeat(40) }]);
    const materializer: RepositoryMaterializer = async () => {
      throw new Error(`fatal: could not read from remote: bad credentials ${TOKEN}`);
    };
    await expect(prepareWorkspace({ rootPath: root, project, materializer })).rejects.toThrow(/could not read/);
    const stored = await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8");
    expect(stored).not.toContain(TOKEN);
    expect((JSON.parse(stored) as { failure?: string }).failure).toBe("fatal: could not read from remote: bad credentials [REDACTED]");
  });

  it("stores a readiness check's output in the manifest redacted, never raw (#170)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-"));
    const source = await createGitFixture("stored");
    const project = {
      ...fixtureProject([{ name: "stored", commit: source.commit }]),
      readiness: [{ cwd: "repo/stored", executable: "sh", args: ["-c", `echo "token ${TOKEN}"; echo "again ${TOKEN}" >&2`], timeoutSeconds: 10 }],
    } satisfies ProjectDefinition;
    const materializer: RepositoryMaterializer = async (_repository, destination) => {
      await run("git", ["clone", "--quiet", source.directory, destination]);
    };
    const manifest = await prepareWorkspace({ rootPath: root, project, materializer });
    expect(manifest.readinessResults[0]).toMatchObject({ ready: true, stdout: "token [REDACTED]\n", stderr: "again [REDACTED]\n" });
    expect(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")).not.toContain(TOKEN);
  });

  it("names the first failed readiness check, how it failed, and how many more failed", async () => {
    const { message } = await preparing("ready", {
      readiness: [
        { cwd: "repo/ready", executable: "true", args: [], timeoutSeconds: 10 },
        { cwd: "repo/ready", executable: "sh", args: ["-c", "echo 2 tests failed >&2; exit 1"], timeoutSeconds: 10 },
        { cwd: "repo/ready", executable: "false", args: [], timeoutSeconds: 10 },
      ],
    });
    expect(message).toBe("readiness check 1 (sh -c echo 2 tests failed >&2; exit 1 in repo/ready) exited 1 (and 1 more)\nLast lines:\n2 tests failed");
  });
});

// W-PREP: a task's own preparation runs in best effort. A failed setup step or readiness command is recorded in `setupOutcome` and the preparation completes; the strict preparation (the setup check) is unchanged.
describe("best effort preparation (W-PREP)", () => {
  const ok = { exitCode: 0, stdout: "", stderr: "" };
  const clone = (source: string): RepositoryMaterializer => async (_repository, destination) => { await run("git", ["clone", "--quiet", source, destination]); };
  async function project(name: string, commands: { setup?: ProjectDefinition["setup"]; readiness?: ProjectDefinition["readiness"] }) {
    const source = await createGitFixture(name);
    return { source, project: { ...fixtureProject([{ name, commit: source.commit }]), ...commands } satisfies ProjectDefinition, root: await mkdtemp(join(tmpdir(), "agentx-best-effort-")) };
  }
  const stored = async (root: string) => JSON.parse(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")) as { complete: boolean; failure?: string; setupOutcome?: unknown; readinessCommandKeys?: string[] };
  const setup = (name: string, ...executables: string[]): ProjectDefinition["setup"] => executables.map((executable) => ({ cwd: `repo/${name}`, executable, args: [], timeoutSeconds: 30 }));

  it("a failing setup step completes the manifest, records setupOutcome, skips the later steps and the readiness commands, and does not throw", async () => {
    const { project: definition, root, source } = await project("be-setup", { setup: setup("be-setup", "install", "build"), readiness: [{ cwd: "repo/be-setup", executable: "test-all", args: [], timeoutSeconds: 30 }] });
    const ran: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {},
      commandRunner: async (command) => { ran.push(command.executable); return command.executable === "install" ? { exitCode: 1, stdout: "", stderr: "npm ERR! 404" } : ok; },
    });
    expect(manifest.complete).toBe(true);
    expect(ran, "the next setup step and the readiness commands are not run").toEqual(["install"]);
    expect(manifest.setupOutcome).toEqual({ setup: "failed", readinessSkipped: true, lockfileRule: true, failed: [expect.objectContaining({ stage: "setup", index: 0, reason: "exited", exitCode: 1 })] });
    expect(manifest.failure).toBeUndefined();
    expect(manifest.readinessResults).toEqual([]);
    expect(manifest.readinessCommandKeys ?? []).toEqual([]);
    const written = await stored(root);
    expect(written.complete).toBe(true);
    expect(written.failure).toBeUndefined();
    expect(written.setupOutcome).toMatchObject({ setup: "failed" });
  });

  it("names a step that ran out of time as timed out (a step its timeout stopped failed, whatever its exit code)", async () => {
    const { project: definition, root, source } = await project("be-timeout", { setup: setup("be-timeout", "install") });
    const manifest = await prepareWorkspace({ rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {}, commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: true }) });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed", failed: [{ stage: "setup", index: 0, reason: "timed_out" }] });
  });

  it("the outcome's summary is the worker's redacted description of the step, never a credential", async () => {
    const token = `ghp_${"Z9y8X7w6V5".repeat(4)}`;
    const { project: definition, root, source } = await project("be-secret", { setup: setup("be-secret", "install") });
    const manifest = await prepareWorkspace({ rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {}, commandRunner: async () => ({ exitCode: 1, stdout: `token ${token}`, stderr: "" }) });
    expect(JSON.stringify(manifest.setupOutcome)).not.toContain(token);
    expect(JSON.stringify(manifest.setupOutcome).length).toBeLessThan(4_000);
    expect(await readFile(join(root, ".agentx/preparation-manifest.json"), "utf8")).not.toContain(token);
  });

  it("gives the project's setup 600 s in all (owner decision): each step's own time is cut to what is left, and a stuck install is recorded as timed out", async () => {
    expect(BEST_EFFORT_SETUP_SECONDS).toBe(600);
    const { project: definition, root, source } = await project("be-cap", { setup: [
      { cwd: "repo/be-cap", executable: "one", args: [], timeoutSeconds: 400 },
      { cwd: "repo/be-cap", executable: "two", args: [], timeoutSeconds: 400 },
      { cwd: "repo/be-cap", executable: "three", args: [], timeoutSeconds: 400 },
    ], readiness: [{ cwd: "repo/be-cap", executable: "tests", args: [], timeoutSeconds: 30 }] });
    let clock = 1_000_000;
    const given: Array<[string, number]> = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: { now: () => clock },
      commandRunner: async (command) => {
        given.push([command.executable, command.timeoutSeconds]);
        // Step one takes 450 s and passes; step two is given what is left (150 s), uses it all and is stopped.
        if (command.executable === "one") { clock += 450_000; return ok; }
        clock += command.timeoutSeconds * 1_000;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: true };
      },
    });
    expect(given).toEqual([["one", 400], ["two", 150]]);
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 1, reason: "timed_out" }] });
  });

  it("a step that would start after the 600 s are used is not run, and the outcome says it timed out", async () => {
    const { project: definition, root, source } = await project("be-cap-spent", { setup: [
      { cwd: "repo/be-cap-spent", executable: "one", args: [], timeoutSeconds: 700 },
      { cwd: "repo/be-cap-spent", executable: "two", args: [], timeoutSeconds: 30 },
    ] });
    let clock = 0;
    const ran: string[] = [];
    const manifest = await prepareWorkspace({
      rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: { now: () => clock },
      commandRunner: async (command) => { ran.push(command.executable); clock += 600_000; return ok; },
    });
    expect(ran).toEqual(["one"]);
    expect(manifest.setupOutcome).toMatchObject({ setup: "failed", failed: [{ stage: "setup", index: 1, reason: "timed_out" }] });
  });

  it("keeps the passing readiness commands' keys and check history, and not the failing one's; setup passed, so the outcome is partial", async () => {
    const readiness = [
      { cwd: "repo/be-ready", executable: "lint", args: [], timeoutSeconds: 30 },
      { cwd: "repo/be-ready", executable: "unit", args: [], timeoutSeconds: 30 },
      { cwd: "repo/be-ready", executable: "types", args: [], timeoutSeconds: 30 },
    ];
    const { project: definition, root, source } = await project("be-ready", { setup: setup("be-ready", "install"), readiness });
    const manifest = await prepareWorkspace({
      rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {},
      commandRunner: async (command) => command.executable === "unit" ? { exitCode: 1, stdout: "", stderr: "2 failed" } : ok,
    });
    expect(manifest.complete).toBe(true);
    expect(manifest.failure).toBeUndefined();
    expect(manifest.readinessCommandKeys).toEqual([projectCheckKey(readiness[0]!), projectCheckKey(readiness[2]!)]);
    expect(manifest.setupOutcome).toMatchObject({ setup: "partial", failed: [{ stage: "readiness", index: 1, reason: "exited", exitCode: 1 }] });
    expect(manifest.setupOutcome).not.toHaveProperty("readinessSkipped");
    const history = await readCheckHistory(root, manifest);
    expect(history.lastOutcomes).toEqual({ [projectCheckKey(readiness[0]!)]: "passed", [projectCheckKey(readiness[2]!)]: "passed" });
    expect(history.lastOutcomes[projectCheckKey(readiness[1]!)], "the failing command reads unknown, never blamed on the agent").toBeUndefined();
  });

  it("everything passing is `ok`, with no failures listed", async () => {
    const { project: definition, root, source } = await project("be-ok", { setup: setup("be-ok", "install"), readiness: [{ cwd: "repo/be-ok", executable: "unit", args: [], timeoutSeconds: 30 }] });
    const manifest = await prepareWorkspace({ rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {}, commandRunner: async () => ok });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome).toEqual({ setup: "ok", lockfileRule: true });
  });

  it("strict (no mode): the same project still throws and writes complete:false, with no setupOutcome (the setup check stays strict)", async () => {
    const { project: definition, root, source } = await project("be-strict", { setup: setup("be-strict", "install") });
    await expect(prepareWorkspace({ rootPath: root, project: definition, materializer: clone(source.directory), commandRunner: async () => ({ exitCode: 1, stdout: "", stderr: "nope" }) })).rejects.toThrow("setup step 0");
    const written = await stored(root);
    expect(written.complete).toBe(false);
    expect(written.failure).toContain("setup step 0");
    expect(written).not.toHaveProperty("setupOutcome");
    const readinessFails = await project("be-strict-ready", { readiness: [{ cwd: "repo/be-strict-ready", executable: "unit", args: [], timeoutSeconds: 30 }] });
    await expect(prepareWorkspace({ rootPath: readinessFails.root, project: readinessFails.project, materializer: clone(readinessFails.source.directory), commandRunner: async () => ({ exitCode: 1, stdout: "", stderr: "" }) })).rejects.toThrow("readiness check 0");
  });

  it("strict stays strict: a workspace a best-effort preparation finished with a failed setup is never reused by a strict one; a best-effort retry and an ok workspace are", async () => {
    const failed = await project("be-reuse", { setup: setup("be-reuse", "install") });
    await prepareWorkspace({ rootPath: failed.root, project: failed.project, materializer: clone(failed.source.directory), bestEffort: {}, commandRunner: async () => ({ exitCode: 1, stdout: "", stderr: "no" }) });
    await expect(prepareWorkspace({ rootPath: failed.root, project: failed.project, materializer: clone(failed.source.directory), commandRunner: async () => ok })).rejects.toThrow(/will not reuse it/);
    await expect(prepareWorkspace({ rootPath: failed.root, project: failed.project, materializer: clone(failed.source.directory), bestEffort: {}, commandRunner: async () => ok })).resolves.toMatchObject({ complete: true });
    const fine = await project("be-reuse-ok", { setup: setup("be-reuse-ok", "install") });
    await prepareWorkspace({ rootPath: fine.root, project: fine.project, materializer: clone(fine.source.directory), bestEffort: {}, commandRunner: async () => ok });
    await expect(prepareWorkspace({ rootPath: fine.root, project: fine.project, materializer: clone(fine.source.directory), commandRunner: async () => ok })).resolves.toMatchObject({ complete: true });
  });

  it("best effort removes a link out of the workspace that a failed command planted, once no command can run, and goes on (owner rule 2026-12-06: setup never stops a task)", async () => {
    const { project: definition, root, source } = await project("be-link", { setup: setup("be-link", "install") });
    const outside = await mkdtemp(join(tmpdir(), "agentx-best-effort-outside-"));
    await writeFile(join(outside, "keep.txt"), "kept\n");
    const manifest = await prepareWorkspace({
      rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {},
      commandRunner: async () => { await symlink(outside, join(root, "repo/be-link/escape")); return { exitCode: 1, stdout: "", stderr: "failed after planting" }; },
    });
    expect(manifest).toMatchObject({ complete: true, setupOutcome: { setup: "failed" } });
    await expect(lstat(join(root, "repo/be-link/escape"))).rejects.toThrow();
    expect(await readdir(outside)).toEqual(["keep.txt"]);
  });

  it("best effort still throws when the task sandbox cannot be removed", async () => {
    const { project: definition, root, source } = await project("be-sandbox", { setup: setup("be-sandbox", "install") });
    const docker = { run: async (args: string[]) => (args[0] === "rm" && args.includes("--force") ? { exitCode: 1, stdout: "", stderr: "device or resource busy" } : { exitCode: 0, stdout: "", stderr: "" }) };
    await expect(prepareWorkspace({ rootPath: root, project: definition, materializer: clone(source.directory), bestEffort: {}, taskShell: { kind: "sandbox", docker, image: "worker-image:test" } })).rejects.toThrow("could not be removed");
    const written = await stored(root);
    expect(written.complete).toBe(false);
    expect(written.failure).toContain("could not be removed");
  });
});

describe("a workspace prepared on another kind of machine", () => {
  // A workspace volume outlives its machine. What the project's install built (native modules) only runs on the CPU that built it, so a volume prepared on ARM
  // is never reused as it is on an x86 machine, and the other way round. A manifest with no architecture was written before machines recorded it: every one of those was ARM.
  async function prepared(architecture: string, edit?: (path: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-arch-"));
    const source = await createGitFixture("arch");
    const project = fixtureProject([{ name: "arch", commit: source.commit }]);
    let clones = 0;
    const materializer: RepositoryMaterializer = async (_repository, destination) => { clones += 1; await run("git", ["clone", "--quiet", source.directory, destination]); };
    const options = (host: string) => ({ rootPath: root, project, materializer, hostArchitecture: host });
    const first = await prepareWorkspace(options(architecture));
    await mkdir(join(root, "repo/arch/node_modules/native"), { recursive: true });
    await writeFile(join(root, "repo/arch/node_modules/native/addon.node"), "built for the first machine\n");
    if (edit) await edit(join(root, ".agentx/preparation-manifest.json"));
    return { root, first, options, clones: () => clones };
  }
  const rewrite = (change: (manifest: Record<string, unknown>) => void) => async (path: string) => {
    const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    change(manifest);
    await writeFile(path, JSON.stringify(manifest));
  };
  const addonSurvives = (root: string) => stat(join(root, "repo/arch/node_modules/native/addon.node")).then(() => true, () => false);

  it("records the machine's architecture in the manifest", async () => {
    expect((await prepared("arm64")).first).toMatchObject({ arch: "arm64" });
    expect((await prepared("x64")).first).toMatchObject({ arch: "x64" });
  });

  it("takes the architecture of the machine it runs on when none is given, and records a manifest that machine reuses", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentx-workspace-arch-default-"));
    const source = await createGitFixture("arch-default");
    const project = fixtureProject([{ name: "arch-default", commit: source.commit }]);
    let clones = 0;
    const materializer: RepositoryMaterializer = async (_repository, destination) => { clones += 1; await run("git", ["clone", "--quiet", source.directory, destination]); };
    await expect(prepareWorkspace({ rootPath: root, project, materializer })).resolves.toMatchObject({ arch: process.arch });
    await expect(prepareWorkspace({ rootPath: root, project, materializer })).resolves.toMatchObject({ complete: true });
    expect(clones).toBe(1);
  });

  it("treats a manifest whose architecture is not a string as another kind of machine's", async () => {
    const { root, options, clones } = await prepared("arm64", rewrite((manifest) => { manifest.arch = 7; }));
    await expect(prepareWorkspace(options("arm64"))).resolves.toMatchObject({ complete: true, arch: "arm64" });
    expect(await addonSurvives(root)).toBe(false);
    expect(clones()).toBe(2);
  });

  it("reuses the workspace on a machine of the same architecture", async () => {
    const { root, options, clones } = await prepared("x64");
    await expect(prepareWorkspace(options("x64"))).resolves.toMatchObject({ complete: true, arch: "x64" });
    expect(await addonSurvives(root)).toBe(true);
    expect(clones()).toBe(1);
  });

  it("wipes and prepares again when an x64 workspace comes to an ARM machine (a rollback)", async () => {
    const { root, options, clones } = await prepared("x64");
    await expect(prepareWorkspace(options("arm64"))).resolves.toMatchObject({ complete: true, arch: "arm64" });
    expect(await addonSurvives(root)).toBe(false);
    expect(clones()).toBe(2);
  });

  it("wipes and prepares again when a workspace with no recorded architecture comes to an x64 machine (every older workspace was ARM)", async () => {
    const { root, options, clones } = await prepared("arm64", rewrite((manifest) => { delete manifest.arch; }));
    await expect(prepareWorkspace(options("x64"))).resolves.toMatchObject({ complete: true, arch: "x64" });
    expect(await addonSurvives(root)).toBe(false);
    expect(clones()).toBe(2);
  });

  it("keeps a workspace with no recorded architecture on an ARM machine (nothing changes for today's fleet)", async () => {
    const { root, options, clones } = await prepared("arm64", rewrite((manifest) => { delete manifest.arch; }));
    await expect(prepareWorkspace(options("arm64"))).resolves.toMatchObject({ complete: true });
    expect(await addonSurvives(root)).toBe(true);
    expect(clones()).toBe(1);
  });
});

async function createGitFixture(name: string): Promise<{ directory: string; commit: string }> {
  const directory = await mkdtemp(join(tmpdir(), `agentx-${name}-source-`));
  await run("git", ["init", "--quiet", "--initial-branch=main", directory]);
  await writeFile(join(directory, "README.md"), `# ${name}\n`);
  await run("git", ["-C", directory, "add", "README.md"]);
  await run("git", ["-C", directory, "-c", "user.name=AgentX", "-c", "user.email=agentx@example.test", "commit", "--quiet", "-m", "fixture"]);
  const { stdout } = await run("git", ["-C", directory, "rev-parse", "HEAD"]);
  return { directory, commit: stdout.trim() };
}

function fixtureProject(repositories: Array<{ name: string; commit: string }>): ProjectDefinition {
  return {
    name: "payments",
    revision: 1,
    repositories: repositories.map((repository) => ({
      name: repository.name,
      url: `http://127.0.0.1/${repository.name}.git`,
      path: `repo/${repository.name}`,
      defaultBranch: "main",
      credentialRef: `${repository.name}-readwrite`,
    })),
    setup: [],
    readiness: [],
    orchestratorInstructions: "Delegate all code changes to the remote worker.",
  };
}
