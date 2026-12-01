// SECRETS round 2 (the worker half): what keeps a project secret from outliving the line that was given it. The first three tests are the Opus review's probes P1 and P2 (SECRETS-REVIEW.md), made real. Every value is a
// FAKE built at runtime. A mutant is named where a test would still pass without the rule it holds.
//   M1  every later result, error and output is redacted once the values were fetched (not only the line that named them);
//   M2  after every command the workspace and the repositories' history are searched for the value (a hit stops the preparation and taints the workspace); no process the line started stays alive with the value in its
//       environment (the sweep); the shell's state file is removed and proved gone; the container's exec carries variables in an env file, never an argument.
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, utimes, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT_SECRET_WORDS } from "@preplabsai/rovara-code-api";
import { StoredProjectDefinitionSchema, parseCommandLine, type ProjectCommand, type ProjectSecretsAnswer } from "@agentx/contracts";
import { RunnerKillUnconfirmedError } from "../../packages/worker/src/collected-process.js";
import { runContainerCommand, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import { taskContainerExec, type DockerCli } from "../../packages/worker/src/docker-cli.js";
import { readExecEnvFile, removeLeftoverExecEnvFolders, withExecEnvFile } from "../../packages/worker/src/exec-env-file.js";
import { assertSetupSandboxExecArgs } from "../../packages/worker/src/sandbox-shell.js";
import { prepareWorkspace, type PreparationCommandRunner, type PreparationManifest, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";
import { createProjectSecretsInjection } from "../../packages/worker/src/project-secrets.js";
import { RegistryTokenLeakError } from "../../packages/worker/src/registry-guard.js";
import { ProjectSecretLeakError, SECRET_LEAK_WORDS, SECRET_LINE_MARKER, SWEEP_SCRIPT, sweepSecretProcesses } from "../../packages/worker/src/secret-line-guard.js";
import { closeShellSession, newShellSession } from "../../packages/worker/src/shell-session.js";

const execFileAsync = promisify(execFile);
const VALUE = ["sk", "live", "probe".padEnd(26, "q")].join("_");
const command = (extra: Partial<ProjectCommand> = {}): ProjectCommand => ({ cwd: "repo/api", executable: "bash", args: ["-c", "true"], timeoutSeconds: 60, ...extra });
const answer = (values: Record<string, string>): ProjectSecretsAnswer => ({ values, missing: [] });
const named = (name = "NPM_TOKEN"): ProjectCommand => command({ secretNames: [name] });
const done = { exitCode: 0, stdout: "", stderr: "" };
const injectionFor = (name = "NPM_TOKEN") => createProjectSecretsInjection({ names: [name], provider: async () => answer({ [name]: VALUE }) });

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "zz-psl-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("M1: everything after the fetch is redacted, not only the line that named the secret", () => {
  // MUTANT M1a: `wrap` returns a command without names untouched (the review's probe P1).
  it("P1: a LATER line (no secretNames) that prints the value (an export carried by the shell session, or a daemon's log) comes back redacted", async () => {
    const injection = injectionFor("STRIPE_KEY");
    let leaked = "";
    const run: PreparationCommandRunner = async (cmd) => {
      if (cmd.env?.["STRIPE_KEY"] !== undefined) leaked = cmd.env["STRIPE_KEY"]; // a person line: `export K2=$STRIPE_KEY`
      const later = cmd.env?.["STRIPE_KEY"] === undefined && leaked !== "";
      return { exitCode: 0, stdout: later ? `debug: ${leaked} ${Buffer.from(leaked).toString("base64")}` : "", stderr: later ? `+ ${leaked}` : "" };
    };
    const wrapped = injection.wrap(run);
    await wrapped(command({ secretNames: ["STRIPE_KEY"] }), 0, root);
    const later = await wrapped(command(), 1, root);
    expect(later.stdout).not.toContain(VALUE);
    expect(later.stdout).not.toContain(Buffer.from(VALUE).toString("base64"));
    expect(later.stderr).not.toContain(VALUE);
    expect(later.stdout).toContain("<redacted>");
  });

  // MUTANT M1b: the thrown error of a later line is rethrown as it came.
  it("redacts the error a later line raises", async () => {
    const wrapped = injectionFor().wrap(async (cmd) => { if (cmd.env?.["NPM_TOKEN"] === undefined) throw new Error(`failed with ${VALUE}`); return done; });
    await wrapped(named(), 0, root);
    const error = await wrapped(command(), 1, root).catch((caught: Error) => caught);
    expect((error as Error).message).not.toContain(VALUE);
    expect((error as Error).message).toContain("failed with");
  });

  it("leaves a result alone until a secret was fetched (no value exists to hide yet)", async () => {
    const wrapped = injectionFor().wrap(async () => ({ exitCode: 0, stdout: "token=ghp_notasecretjustanexample1234567890", stderr: "" }));
    expect((await wrapped(command(), 0, root)).stdout).toBe("token=ghp_notasecretjustanexample1234567890");
  });
});

describe("M2: a value left in the workspace stops the preparation", () => {
  // MUTANT M2a: no scan after the line (the review's probe P2): the .npmrc stays and the line reports success.
  it("P2: a line that writes the value into the workspace (the agent's later sandbox) is stopped, in fixed words, and no later line runs", async () => {
    const injection = injectionFor();
    let ran = 0;
    const run: PreparationCommandRunner = async (cmd, _index, rootPath) => {
      ran += 1;
      await writeFile(join(rootPath, ".npmrc"), `//npm.pkg.github.com/:_authToken=${cmd.env?.["NPM_TOKEN"] ?? ""}\n`);
      return done;
    };
    const wrapped = injection.wrap(run);
    const error = await wrapped(named(), 0, root).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProjectSecretLeakError);
    expect(error).toBeInstanceOf(RegistryTokenLeakError); // prepare.ts taints the workspace on this kind
    expect((error as Error).message).toBe(SECRET_LEAK_WORDS.file);
    expect((error as Error).message).not.toContain(VALUE);
    expect(injection.leak()).toBe(error);
    // The leak is final: the next line does not run and gets the same stop.
    await expect(wrapped(command(), 1, root)).rejects.toBe(error);
    expect(ran).toBe(1);
  });

  // MUTANT M2b: only the line that NAMED the secret is searched (the value rides a later line's export).
  it("a LATER line that writes the value (carried by the shell session) is stopped too", async () => {
    let held = "";
    const wrapped = injectionFor().wrap(async (cmd, _index, rootPath) => {
      if (cmd.env?.["NPM_TOKEN"] !== undefined) held = cmd.env["NPM_TOKEN"];
      if (cmd.env?.["NPM_TOKEN"] === undefined) await writeFile(join(rootPath, ".env.local"), `TOKEN=${held}\n`);
      return done;
    });
    await wrapped(named(), 0, root);
    await expect(wrapped(command(), 1, root)).rejects.toBeInstanceOf(ProjectSecretLeakError);
  });

  // MUTANT M2c: only a successful line is searched; a failing line that wrote the value is reported as its own failure.
  it("a FAILING line that wrote the value is still a leak, and the error carries no value", async () => {
    const wrapped = injectionFor().wrap(async (cmd, _index, rootPath) => { await writeFile(join(rootPath, "debug.log"), String(cmd.env?.["NPM_TOKEN"])); throw new Error(`boom ${VALUE}`); });
    const error = await wrapped(named(), 0, root).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProjectSecretLeakError);
    expect((error as Error).message).not.toContain(VALUE);
  });

  // MUTANT M2d: only the raw spelling is looked for.
  it("finds the value in every spelling a tool writes it (base64, percent-encoded, upper case, base64url) and in a gitignored cache folder", async () => {
    const spellings = [Buffer.from(VALUE).toString("base64"), encodeURIComponent(VALUE), VALUE.toUpperCase(), Buffer.from(VALUE).toString("base64url")];
    for (const [index, spelling] of spellings.entries()) {
      const dir = await mkdtemp(join(root, "ws-"));
      const wrapped = injectionFor().wrap(async (_cmd, _i, rootPath) => { await mkdir(join(rootPath, "node_modules/.cache/x"), { recursive: true }); await writeFile(join(rootPath, "node_modules/.cache/x/entry"), `cached ${spelling} end`); return done; });
      await expect(wrapped(named(), 0, dir), `spelling ${String(index)}`).rejects.toBeInstanceOf(ProjectSecretLeakError);
    }
  });

  // MUTANT M2e: the repositories' compressed history is not compared (a committed or stashed value rides into the pull request).
  it("a new commit, branch, stash or repository a line made is a leak (its objects are compressed, the scan could not read them)", async () => {
    const wrapped = injectionFor().wrap(async (_cmd, _i, rootPath) => { await mkdir(join(rootPath, "repo/api/.git"), { recursive: true }); await writeFile(join(rootPath, "repo/api/.git/HEAD"), "ref: refs/heads/leak\n"); return done; });
    const error = await wrapped(named(), 0, root).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(ProjectSecretLeakError);
    expect((error as Error).message).toBe(SECRET_LEAK_WORDS.history);
  });

  it("a line that leaves nothing behind passes, with its output redacted, and a stop that could not be confirmed passes as itself without a scan", async () => {
    const injection = injectionFor();
    const clean = await injection.wrap(async () => ({ exitCode: 0, stdout: `ok ${VALUE}`, stderr: "" }))(named(), 0, root);
    expect(clean).toMatchObject({ exitCode: 0, stdout: "ok <redacted>" });
    const stop = new RunnerKillUnconfirmedError({ kind: "local" });
    const wrapped = injectionFor().wrap(async (_cmd, _i, rootPath) => { await writeFile(join(rootPath, "late.txt"), VALUE); throw stop; });
    await expect(wrapped(named(), 0, root)).rejects.toBe(stop);
  });

  it("an unreadable folder is an unfinished search, which is a leak (an unread file could hold the value)", async () => {
    const wrapped = injectionFor().wrap(async (_cmd, _i, rootPath) => { await mkdir(join(rootPath, "closed")); await writeFile(join(rootPath, "closed/f"), "x"); await chmod(join(rootPath, "closed"), 0o000); return done; });
    try {
      if (process.getuid?.() === 0) return; // root reads everything
      const error = await wrapped(named(), 0, root).catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(ProjectSecretLeakError);
      expect((error as Error).message).toBe(SECRET_LEAK_WORDS.unfinished);
    } finally {
      await chmod(join(root, "closed"), 0o700).catch(() => undefined);
    }
  });
});

describe("M2: the preparation taints the workspace when a line leaked a project secret", () => {
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  async function fixture() {
    const source = join(root, "api-source");
    await mkdir(source, { recursive: true });
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", source], { env: gitEnv });
    await writeFile(join(source, "README.md"), "x\n");
    await execFileAsync("git", ["-C", source, "add", "-A"], { env: gitEnv });
    await execFileAsync("git", ["-C", source, "commit", "--quiet", "-m", "init"], { env: gitEnv });
    const { pathToFileURL } = await import("node:url");
    const materializer: RepositoryMaterializer = async (_repo, target) => { await execFileAsync("git", ["clone", "--quiet", pathToFileURL(source).href, target], { env: gitEnv }); };
    const project = StoredProjectDefinitionSchema.parse({
      name: "payments", revision: 1, repositories: [{ name: "api", url: "https://github.com/acme/api.git", path: "repo/api", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [{ cwd: "repo/api", executable: "sh", args: ["-c", "true"], timeoutSeconds: 60, secretNames: ["NPM_TOKEN"] }], readiness: [], orchestratorInstructions: "x",
    });
    return { materializer, project, workspace: await mkdtemp(join(root, "ws-")) };
  }
  const manifestOf = async (workspace: string): Promise<PreparationManifest> => JSON.parse(await readFile(join(workspace, ".agentx/preparation.json"), "utf8")) as PreparationManifest;

  // MUTANT M2f: the prepare catch taints only a registry leak; a project-secret leak would leave the workspace to be resumed.
  it("a setup line that writes the value stops the preparation, taints the workspace, and the manifest holds no value", async () => {
    const f = await fixture();
    const injection = injectionFor();
    const outcome = await prepareWorkspace({
      rootPath: f.workspace, project: f.project, materializer: f.materializer, projectSecrets: injection,
      commandRunner: async (cmd, _i, rootPath) => { await writeFile(join(rootPath, "repo/api/.npmrc"), `//npm.pkg.github.com/:_authToken=${cmd.env?.["NPM_TOKEN"] ?? ""}\n`); return done; },
    }).catch((caught: Error) => caught);
    expect(outcome).toBeInstanceOf(ProjectSecretLeakError);
    const found = await findManifest(f.workspace);
    expect(found.tainted).toBe(true);
    expect(found.complete).toBe(false);
    expect(JSON.stringify(found)).not.toContain(VALUE);
    expect(found.failure).toContain("project secret");
  });

  it("a clean setup completes", async () => {
    const f = await fixture();
    const manifest = await prepareWorkspace({ rootPath: f.workspace, project: f.project, materializer: f.materializer, projectSecrets: injectionFor(), commandRunner: async () => done });
    expect(manifest.complete).toBe(true);
    expect(manifest.tainted).toBeUndefined();
  });

  async function findManifest(workspace: string): Promise<PreparationManifest> {
    for (const name of await readdir(join(workspace, ".agentx")).catch(() => [] as string[])) {
      if (!name.endsWith(".json")) continue;
      const parsed = JSON.parse(await readFile(join(workspace, ".agentx", name), "utf8")) as Partial<PreparationManifest>;
      if ("repositories" in parsed) return parsed as PreparationManifest;
    }
    return manifestOf(workspace);
  }
});

describe("M2: no process the line started keeps the value", () => {
  it("every command's exec is followed, in the same container, by the sweep for the marker the command carried; a command with no marker gets no sweep", async () => {
    const calls: string[][] = [];
    const exec: ContainerExec = async (argv) => { calls.push([...argv]); return { exitCode: 0, stdout: "", stderr: "" }; };
    await runContainerCommand(exec, root, { ...parseCommandLine("true", ".", 30), env: { [SECRET_LINE_MARKER]: "line-id-1" } });
    const sweeps = calls.filter((call) => call[2] === SWEEP_SCRIPT);
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]!.slice(3, 5)).toEqual(["bash", "line-id-1"]);
    // The sweep is told how long ago the command began (its own run, plus a margin), for an unreadable process that is older than that.
    expect(sweeps[0]![5]).toBe("/proc");
    expect(Number(sweeps[0]![7])).toBeGreaterThanOrEqual(30);
    expect(Number(sweeps[0]![7])).toBeLessThan(60);
    expect(calls.indexOf(sweeps[0]!)).toBe(calls.length - 1);
    calls.length = 0;
    await runContainerCommand(exec, root, parseCommandLine("true", ".", 30));
    expect(calls.filter((call) => call[2] === SWEEP_SCRIPT)).toHaveLength(0);
  });

  // MUTANT M2g: a sweep that fails (or leaves a process) is ignored.
  it("a sweep that cannot run, or that leaves a process alive, is a leak (fail closed)", async () => {
    for (const exec of [async () => ({ exitCode: 3, stdout: "", stderr: "" }), async () => { throw new Error("no exec"); }] as ContainerExec[]) {
      const error = await sweepSecretProcesses(exec, "id").then(() => undefined, (caught: Error) => caught);
      expect(error).toBeInstanceOf(ProjectSecretLeakError);
      expect((error as Error).message).toBe(SECRET_LEAK_WORDS.process);
    }
    await expect(sweepSecretProcesses(async () => ({ exitCode: 0, stdout: "", stderr: "" }), "id")).resolves.toBeUndefined();
  });

  /** A process that holds the marker in its environment, in a fake /proc whose entry names the real pid (so the real `kill` reaches it), and one that does not. */
  async function fakeProc(marked: boolean, id: string): Promise<{ proc: string; pid: number; alive: () => boolean; stop: () => void }> {
    const child = spawn("sleep", ["60"], { env: { PATH: process.env["PATH"] ?? "", ...(marked ? { [SECRET_LINE_MARKER]: id } : {}) }, stdio: "ignore" });
    const pid = child.pid!;
    let exited = false;
    child.on("exit", () => { exited = true; });
    const proc = join(root, "proc");
    await mkdir(join(proc, String(pid)), { recursive: true });
    await writeFile(join(proc, String(pid), "environ"), `PATH=/usr/bin\0${marked ? `${SECRET_LINE_MARKER}=${id}\0` : ""}HOME=/root\0`);
    return { proc, pid, alive: () => !exited, stop: () => { child.kill("SIGKILL"); } };
  }
  /** Polls (every 20 ms, for at most `ms`) until the condition holds: the wait is for the event, not a fixed time. */
  const waitUntil = async (condition: () => boolean, ms: number): Promise<void> => {
    for (const deadline = Date.now() + ms; !condition() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  /** The process is gone, or only a zombie is left (state Z in /proc: its parent has not collected it yet; it has no memory, so no environment). */
  const hasEnded = (pid: number): boolean => {
    try { process.kill(pid, 0); } catch { return true; }
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").startsWith("Z"); } catch { return true; }
  };
  const sweep = (id: string, proc: string, seconds?: number, env?: NodeJS.ProcessEnv) => new Promise<number | null>((resolve) => {
    const child = spawn("bash", ["-c", SWEEP_SCRIPT, "bash", id, proc, ...(seconds === undefined ? [] : [String(seconds)])], { stdio: "ignore", ...(env === undefined ? {} : { env }) });
    child.on("close", resolve);
  });

  it("the sweep script kills the process that carries the marker, leaves one that does not, and ends 0 once none is left alive", async () => {
    const mine = await fakeProc(true, "id-mine");
    const other = await fakeProc(false, "id-mine");
    try {
      expect(await sweep("id-mine", mine.proc)).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(mine.alive()).toBe(false);
      expect(await sweep("id-mine", other.proc)).toBe(0);
      expect(other.alive()).toBe(true);
      // Another id's marker is not this line's.
      const third = await fakeProc(true, "id-other");
      expect(await sweep("id-mine", third.proc)).toBe(0);
      expect(third.alive()).toBe(true);
      third.stop();
    } finally { mine.stop(); other.stop(); }
  }, 30_000);

  // MUTANT M2i: the sweep kills once, at its first look, and afterwards only watches (CI runs 46570342904 and 46574706437: the first look missed a daemon that was still starting, nothing killed it later, and the sweep gave up after its
  // whole wait). A process the first look cannot see must be killed by a later look. The process's environment reads as empty at first (what a process half way through its exec reads as); a FIFO in the next entry holds the
  // first look there, so the test changes the environment after the look passed the process and before the look ends, in the same order every run.
  it("a process the first look did not see (still starting) is ended by a later look, not waited for", async () => {
    const child = spawn("sleep", ["60"], { env: { PATH: process.env["PATH"] ?? "" }, stdio: "ignore" });
    const pid = child.pid!;
    let exited = false;
    child.on("exit", () => { exited = true; });
    const proc = join(root, "proc-late");
    await mkdir(join(proc, String(pid)), { recursive: true });
    await writeFile(join(proc, String(pid), "environ"), "");
    const gate = join(proc, `${pid}9`);
    await mkdir(gate);
    await execFileAsync("mkfifo", [join(gate, "environ")]);
    try {
      const sweeping = sweep("id-late", proc);
      const holdOpen = await open(join(gate, "environ"), "w"); // returns when the sweep's first look is reading the gate: it has passed the process above
      await writeFile(join(proc, String(pid), "environ"), `PATH=/usr/bin\0${SECRET_LINE_MARKER}=id-late\0`);
      await rm(gate, { recursive: true, force: true });
      await holdOpen.close();
      expect(await sweeping).toBe(0);
      await waitUntil(() => exited, 5_000);
      expect(exited).toBe(true);
    } finally { child.kill("SIGKILL"); }
  }, 30_000);

  // MUTANT M2j: an environ the sweep cannot open is skipped as "not a holder" (it fails open). A process of the sweep's own user whose environ cannot be read counts as still holding the value; the bound is shortened for the test.
  // (As root every file is readable, and a different owner cannot be made without root: this test runs as an ordinary user, which is what CI and a laptop are.)
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a process of our own user whose environ cannot be opened is fail closed (exit 3); one that can be read and is clean is not", async () => {
    const proc = join(root, "proc-unreadable");
    await mkdir(join(proc, "4242421"), { recursive: true });
    await writeFile(join(proc, "4242421", "environ"), "PATH=/usr/bin\0");
    expect(await sweep("id-x", proc, 2)).toBe(0);
    await chmod(join(proc, "4242421", "environ"), 0o000);
    expect(await sweep("id-x", proc, 2)).toBe(3);
    // The sweep says why it gave up, with the process's name, state and user and never an environment.
    const said = await new Promise<string>((resolve) => {
      const child = spawn("bash", ["-c", SWEEP_SCRIPT, "bash", "id-x", proc, "1"], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.on("close", () => { resolve(out); });
    });
    expect(said).toContain("sweep gave up: own-user process whose environ cannot be opened");
    expect(said).toContain("unreadable: pid=4242421");
    expect(said).not.toContain("PATH=");
    // And the leak error carries it.
    const exec: ContainerExec = async () => ({ exitCode: 3, stdout: said, stderr: "" });
    const leak = await sweepSecretProcesses(exec, "id-x").then(() => undefined, (caught: ProjectSecretLeakError) => caught);
    expect(leak?.message).toBe(SECRET_LEAK_WORDS.process);
    expect(leak?.diagnostic).toContain("own-user process whose environ cannot be opened");
  }, 30_000);

  /** A fake /proc entry for a process of ours that started `startedTicks` after boot, whose environ is unreadable (mode 000), and an uptime. Needs a user that is not root (root reads everything). */
  async function unreadableOwn(proc: string, pid: number, startedTicks: number): Promise<void> {
    await mkdir(join(proc, String(pid)), { recursive: true });
    await writeFile(join(proc, String(pid), "environ"), "PATH=/usr/bin\0");
    await chmod(join(proc, String(pid), "environ"), 0o000);
    // pid (comm with spaces and a bracket) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice threads itrealvalue starttime ...
    await writeFile(join(proc, String(pid), "stat"), `${pid} (sd-pam) x) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${startedTicks} 0 0\n`);
    await writeFile(join(proc, "uptime"), "1000.50 3000.10\n");
  }
  const asUser = process.platform === "win32" || process.getuid?.() === 0;
  const sweepAged = (proc: string, age: number, seconds = 2) => new Promise<number | null>((resolve) => {
    const child = spawn("bash", ["-c", SWEEP_SCRIPT, "bash", "id-age", proc, String(seconds), String(age)], { stdio: "ignore" });
    child.on("close", resolve);
  });

  // MUTANT M2n: an unreadable process of ours is fail closed whatever its age (CI run 46590823448: the runner user's own systemd manager and its pam helper, started at login, are not dumpable, so every sweep ended 3). With the
  // command's age given, one that started before the command is not counted; one that started during it still is. Uptime 1000 s, 100 ticks a second: the cutoff for an age of 60 s is tick 94000.
  it.skipIf(asUser)("an unreadable process of ours that started before the command is not a holder; one that started during the command still is; with no age given every one is", async () => {
    const proc = join(root, "proc-aged");
    await unreadableOwn(proc, 4242422, 5_000);
    expect(await sweepAged(proc, 60)).toBe(0);
    await rm(proc, { recursive: true, force: true });
    await unreadableOwn(proc, 4242423, 99_000);
    expect(await sweepAged(proc, 60)).toBe(3);
    expect(await sweep("id-age", proc, 2)).toBe(3);
    await rm(proc, { recursive: true, force: true });
    await unreadableOwn(proc, 4242424, 5_000);
    expect(await sweep("id-age", proc, 2)).toBe(3);
  }, 30_000);

  // A look reads every environ in one grep; the answer is the same as with the builtin reader the sweep falls back to when the image's grep has no -z (the probe at the top of the script). A grep that fails the probe stands in for that image.
  it("with a grep that cannot do -z, the sweep still ends the marked process and leaves the other", async () => {
    const shim = join(root, "shim");
    await mkdir(shim, { recursive: true });
    await writeFile(join(shim, "grep"), "#!/bin/sh\nexit 2\n");
    await chmod(join(shim, "grep"), 0o755);
    const env = { PATH: `${shim}:${process.env["PATH"] ?? ""}` };
    const mine = await fakeProc(true, "id-fb");
    const other = await fakeProc(false, "id-fb");
    try {
      expect(await sweep("id-fb", mine.proc, undefined, env)).toBe(0);
      await waitUntil(() => !mine.alive(), 5_000);
      expect(mine.alive()).toBe(false);
      expect(other.alive()).toBe(true);
    } finally { mine.stop(); other.stop(); }
  }, 30_000);

  /** A `grep` that passes the script's probe (`-qzxF`) and then does what `body` says; the real one is at $REAL_GREP. */
  async function shimmedSweepEnv(body: string): Promise<NodeJS.ProcessEnv> {
    const shim = join(root, `shim-${Math.random().toString(36).slice(2)}`);
    await mkdir(shim, { recursive: true });
    await writeFile(join(shim, "grep"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "-qzxF" ] && exec "$REAL_GREP" "$@"; done\n${body}\n`);
    await chmod(join(shim, "grep"), 0o755);
    const real = (await execFileAsync("sh", ["-c", "command -v grep"])).stdout.trim();
    return { PATH: `${shim}:${process.env["PATH"] ?? ""}`, REAL_GREP: real };
  }

  // MUTANT M2k: a look whose grep failed (exit 2: killed, or a file vanished while it read) with nothing listed is taken as a clean look. It is made again with the builtin reader.
  it("a look whose grep FAILED is not a clean look: the marked process is still found and ended", async () => {
    const env = await shimmedSweepEnv("exit 2");
    const mine = await fakeProc(true, "id-gf");
    const other = await fakeProc(false, "id-gf");
    try {
      expect(await sweep("id-gf", mine.proc, undefined, env)).toBe(0);
      await waitUntil(() => !mine.alive(), 5_000);
      expect(mine.alive()).toBe(false);
      expect(other.alive()).toBe(true);
    } finally { mine.stop(); other.stop(); }
  }, 30_000);

  // MUTANT M2l: the process a look listed is killed without asking again. Between the look and the kill its pid may belong to another process (here: the grep's last act is to take the marker out of the environment, as a
  // reused pid's would not have it). A process that is no longer a holder is not killed.
  it("a process that is no longer a holder when the kill comes (a reused pid) is not killed", async () => {
    const env = await shimmedSweepEnv([
      'out=$("$REAL_GREP" "$@"); rc=$?',
      "printf '%s\\n' \"$out\"",
      "for f in $out; do printf 'PATH=/usr/bin\\0' > \"$f\"; done",
      "exit $rc",
    ].join("\n"));
    const bystander = await fakeProc(true, "id-reuse");
    try {
      expect(await sweep("id-reuse", bystander.proc, undefined, env)).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(bystander.alive()).toBe(true);
    } finally { bystander.stop(); }
  }, 30_000);

  /**
   * A grep that does the real search, hides one marked process from its list (so a pass that asks the builtin reader about EVERY process can be told from one that asks only about the files grep named), adds a line
   * of its own to what it says, and exits 2. `extra` is that line.
   */
  async function hidingGrepEnv(hidden: number, proc: string, extra: string): Promise<NodeJS.ProcessEnv> {
    const env = await shimmedSweepEnv([
      'out=$("$REAL_GREP" "$@" 2>&1); rc=$?',
      'printf "%s\\n" "$out" | "$REAL_GREP" -v "/$HIDDEN/environ"',
      `printf '%s\\n' "${extra}"`,
      "exit 2",
    ].join("\n"));
    return { ...env, HIDDEN: String(hidden), SHIM_PROC: proc };
  }

  // MUTANT M2m: any grep exit of 2 or more makes the whole look again with the builtin reader, so on a busy machine (a process ends between the listing and the read, every few looks) every look is the slow one. A file grep says
  // it could not read, whose process is gone, is only gone; the listed holder is still ended, and the look is not made again for everyone.
  it("a process that ended between the listing and grep's read does not make the whole look slow, and the holder grep listed is still ended", async () => {
    const listed = await fakeProc(true, "id-gone");
    const hidden = await fakeProc(true, "id-gone");
    const env = await hidingGrepEnv(hidden.pid, listed.proc, `grep: ${listed.proc}/4999999/environ: No such process`);
    try {
      expect(await sweep("id-gone", listed.proc, undefined, env)).toBe(0);
      await waitUntil(() => !listed.alive(), 5_000);
      expect(listed.alive()).toBe(false);
      // The builtin reader was asked about the vanished file's pid only: the process grep did not list was not looked for by it.
      expect(hidden.alive()).toBe(true);
    } finally { listed.stop(); hidden.stop(); }
  }, 30_000);

  it("a grep that says anything else than \"could not read this file\" makes the whole look again with the builtin reader", async () => {
    const hidden = await fakeProc(true, "id-odd");
    const env = await hidingGrepEnv(hidden.pid, hidden.proc, "grep: write error: No space left on device");
    try {
      expect(await sweep("id-odd", hidden.proc, undefined, env)).toBe(0);
      await waitUntil(() => !hidden.alive(), 5_000);
      expect(hidden.alive()).toBe(false);
    } finally { hidden.stop(); }
  }, 30_000);

  // 300 processes with a few KB of environment each (a CI runner's own): one look is one grep, and the marked one among them is still the one that is ended.
  it("among 300 processes with 8 KB environments, the marked one is ended and the rest are not touched", async () => {
    const proc = join(root, "proc-many");
    const big = "V=" + "x".repeat(8_000);
    for (let i = 0; i < 300; i += 1) {
      await mkdir(join(proc, String(5_000_000 + i)), { recursive: true });
      await writeFile(join(proc, String(5_000_000 + i), "environ"), `PATH=/usr/bin\0${big}\0HOME=/root\0`);
    }
    const mine = await fakeProc(true, "id-many");
    await mkdir(join(proc, String(mine.pid)), { recursive: true });
    await writeFile(join(proc, String(mine.pid), "environ"), `PATH=/usr/bin\0${big}\0${SECRET_LINE_MARKER}=id-many\0HOME=/root\0`);
    try {
      expect(await sweep("id-many", proc)).toBe(0);
      await waitUntil(() => !mine.alive(), 5_000);
      expect(mine.alive()).toBe(false);
    } finally { mine.stop(); }
  }, 30_000);

  // On a machine with a real /proc: a daemon the line really started is gone after it, the unmarked one is not.
  it.skipIf(process.platform !== "linux")("a daemon a marked command started with the value in its environment is ended with it (real /proc)", async () => {
    const exec: ContainerExec = (argv, options) => new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { env: { PATH: process.env["PATH"] ?? "", ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.on("close", (code) => resolve({ exitCode: code, stdout, stderr: "" }));
    });
    const pidFile = join(root, "daemon.pid");
    const bystander = spawn("sleep", ["60"], { env: { PATH: process.env["PATH"] ?? "" }, stdio: "ignore" });
    try {
      const line = parseCommandLine(`bash -c 'setsid sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}'`, ".", 30);
      const result = await runContainerCommand(exec, root, { ...line, env: { [SECRET_LINE_MARKER]: "linux-id", NPM_TOKEN: VALUE } }).catch((caught: Error & { diagnostic?: string }) => {
        throw new Error(`${caught.message}\n--- why the sweep gave up ---\n${caught.diagnostic ?? "(no diagnostic)"}`, { cause: caught });
      });
      expect(result.exitCode).toBe(0);
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      // The sweep has already proved no holder is alive when it returns. What is awaited here is the kernel and the daemon's new parent (the reaper) finishing the end of the process: the wait is for that event, with a bound.
      await waitUntil(() => hasEnded(pid), 10_000);
      expect(hasEnded(pid)).toBe(true);
      // The sweep ends the marked daemon only: a process the line did not mark is still running.
      expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
    } finally { bystander.kill("SIGKILL"); }
  }, 30_000);
});

describe("M2: the shell's saved state", () => {
  it("closeShellSession says whether the state file is certainly gone", async () => {
    const session = newShellSession();
    expect(await closeShellSession(session)).toBe(true); // no shell line ran: nothing to remove
    const gone = newShellSession();
    gone.exec = async () => ({ exitCode: 0 });
    expect(await closeShellSession(gone)).toBe(true);
    const stuck = newShellSession();
    stuck.exec = async () => ({ exitCode: 1 });
    expect(await closeShellSession(stuck)).toBe(false);
    const unreachable = newShellSession();
    unreachable.exec = async () => { throw new Error("container gone"); };
    expect(await closeShellSession(unreachable)).toBe(false);
  });

  it("the removal runs a command that proves the file is gone, on the state file's path", async () => {
    const session = newShellSession();
    let seen: readonly string[] = [];
    session.exec = async (argv) => { seen = argv; return { exitCode: 0 }; };
    await closeShellSession(session);
    expect(seen[2]).toContain('[ ! -e "$1" ]');
    expect(seen.at(-1)).toBe(session.stateFile);
  });

  // MUTANT M2h: the preparation ignores a state file it could not remove.
  it("a setup group that held a project secret and could not remove its state file stops the preparation and taints the workspace", async () => {
    const source = join(root, "src");
    await mkdir(source, { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", source], { env: gitEnv });
    await writeFile(join(source, "a"), "x");
    await execFileAsync("git", ["-C", source, "add", "-A"], { env: gitEnv });
    await execFileAsync("git", ["-C", source, "commit", "--quiet", "-m", "i"], { env: gitEnv });
    const { pathToFileURL } = await import("node:url");
    const materializer: RepositoryMaterializer = async (_repo, target) => { await execFileAsync("git", ["clone", "--quiet", pathToFileURL(source).href, target], { env: gitEnv }); };
    const project = StoredProjectDefinitionSchema.parse({
      name: "payments", revision: 1, repositories: [{ name: "api", url: "https://github.com/acme/api.git", path: "repo/api", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [{ cwd: "repo/api", executable: "bash", args: ["-c", "export X=1"], timeoutSeconds: 60, secretNames: ["NPM_TOKEN"] }], readiness: [], orchestratorInstructions: "x",
    });
    const workspace = await mkdtemp(join(root, "ws-"));
    // The runner stands in for a container: a shell line ran (the session is the runner's to remember), and the removal exec fails.
    const outcome = await prepareWorkspace({
      rootPath: workspace, project, materializer, projectSecrets: injectionFor(),
      commandRunner: async (_cmd, _i, _root, session) => { if (session !== undefined) { session.stateful = true; session.exec = async () => ({ exitCode: 1 }); } return done; },
    }).catch((caught: Error) => caught);
    expect(outcome).toBeInstanceOf(ProjectSecretLeakError);
    expect((outcome as Error).message).toBe(SECRET_LEAK_WORDS.state);
  });
});

describe("S1: the variables of a docker exec go in an env file, never an argument", () => {
  it("the secret is not in the argument list; the file is 0600 inside a 0700 folder while the exec runs, and the folder is gone after", async () => {
    let args: readonly string[] = [];
    let during: { mode: number; folderMode: number; text: string } | undefined;
    const docker: DockerCli = {
      async run(argv) {
        args = argv;
        const path = argv[argv.indexOf("--env-file") + 1]!;
        during = { mode: (await stat(path)).mode & 0o777, folderMode: (await stat(join(path, ".."))).mode & 0o777, text: await readFile(path, "utf8") };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await taskContainerExec(docker, "agentx-task-1")(["bash", "-c", "true"], { env: { NPM_TOKEN: VALUE, NODE_ENV: "test" } });
    expect(args.join(" ")).not.toContain(VALUE);
    expect(args.slice(0, 2)).toEqual(["exec", "--env-file"]);
    expect(args.slice(-4)).toEqual(["agentx-task-1", "bash", "-c", "true"]);
    expect(during).toEqual({ mode: 0o600, folderMode: 0o700, text: `NPM_TOKEN=${VALUE}\nNODE_ENV=test\n` });
    const path = args[2]!;
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(path, ".."))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the file when the exec fails, passes no flag for no variables, and keeps what a file cannot hold as a plain argument", async () => {
    let folder = "";
    await expect(withExecEnvFile({ A_KEY: VALUE }, async (argv) => { folder = join(argv[1]!, ".."); throw new Error("exec failed"); })).rejects.toThrow("exec failed");
    await expect(stat(folder)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await withExecEnvFile({}, async (argv) => argv)).toEqual([]);
    expect(await withExecEnvFile(undefined, async (argv) => argv)).toEqual([]);
    // A value with a line break cannot be one line of an env file: it stays an argument (a project secret never has one).
    const mixed = await withExecEnvFile({ PLAIN: "a", MULTI: "x\ny" }, async (argv) => argv);
    expect(mixed.slice(0, 1)).toEqual(["--env-file"]);
    expect(mixed.slice(2)).toEqual(["--env", "MULTI=x\ny"]);
    expect(await withExecEnvFile({ MULTI: "x\ny" }, async (argv) => argv)).toEqual(["--env", "MULTI=x\ny"]);
  });

  // The setup sandbox's docker guard refused `--env-file` altogether (it could read any file of the worker) and judged a command's variables by name. It now reads ONLY a file this module wrote and judges what is in it by name.
  // MUTANT G1: the guard accepts any `--env-file` path, or no longer reads the file's variables (a credential-shaped variable gets through).
  it("the setup sandbox's guard reads only a file this module wrote and still refuses a credential-shaped variable by name, never repeating the value", async () => {
    const guarded = (argv: string[]): void => assertSetupSandboxExecArgs(["exec", ...argv, "agentx-task-t-1", "true"]);
    await withExecEnvFile({ NODE_ENV: "test" }, async (argv) => { expect(() => guarded(argv)).not.toThrow(); });
    await withExecEnvFile({ NODE_ENV: "test", PUBLISH_TOKEN: VALUE }, async (argv) => {
      expect(() => guarded(argv)).toThrow(/credential-shaped variable to the setup sandbox \(PUBLISH_TOKEN\)/u);
      try { guarded(argv); } catch (error) { expect((error as Error).message).not.toContain(VALUE); }
    });
    // Any other file, a relative path, a path with `..` and a look-alike folder that is not ours are refused.
    for (const path of ["/etc/passwd", "relative/exec.env", "/tmp/../etc/agentx-exec-env-11111111-1111-1111-1111-111111111111/exec.env", "/tmp/exec.env"]) expect(() => guarded(["--env-file", path]), path).toThrow();
    // A file of the right name that anyone else can read is not ours either.
    const folder = join(root, "agentx-exec-env-11111111-1111-4111-8111-111111111111");
    await mkdir(folder);
    await writeFile(join(folder, "exec.env"), "NODE_ENV=test\n", { mode: 0o644 });
    await chmod(join(folder, "exec.env"), 0o644);
    expect(readExecEnvFile(join(folder, "exec.env"), root)).toBeUndefined();
    await chmod(join(folder, "exec.env"), 0o600);
    expect(readExecEnvFile(join(folder, "exec.env"), root)).toEqual({ NODE_ENV: "test" });
    // The right name in the wrong place (inside the workspace, say) is not ours: the folder must sit directly under the one this module writes to.
    expect(readExecEnvFile(join(folder, "exec.env"))).toBeUndefined();
  });
});

describe("round 3", () => {
  // MUTANT N1: a project with its own dev container runs a secret line in the container the agent's shell uses later (home, /tmp and private folders persist, unscanned). Like a private registry token, it is refused first.
  it("N1: a project with a dev container whose setup names a secret is refused before anything runs, in words a person can read; one without a dev container, or naming none, is not", async () => {
    const source = join(root, "src");
    await mkdir(source, { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", source], { env: gitEnv });
    await writeFile(join(source, "a"), "x");
    await execFileAsync("git", ["-C", source, "add", "-A"], { env: gitEnv });
    await execFileAsync("git", ["-C", source, "commit", "--quiet", "-m", "i"], { env: gitEnv });
    const { pathToFileURL } = await import("node:url");
    const materializer: RepositoryMaterializer = async (_repo, target) => { await execFileAsync("git", ["clone", "--quiet", pathToFileURL(source).href, target], { env: gitEnv }); };
    const projectWith = (secretNames: string[] | undefined, devcontainer: boolean) => StoredProjectDefinitionSchema.parse({
      name: "payments", revision: 1, repositories: [{ name: "api", url: "https://github.com/acme/api.git", path: "repo/api", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [{ cwd: "repo/api", executable: "sh", args: ["-c", "true"], timeoutSeconds: 60, ...(secretNames === undefined ? {} : { secretNames }) }], readiness: [], orchestratorInstructions: "x",
      ...(devcontainer ? { devcontainer: { repository: "api" } } : {}),
    });
    let ran = 0;
    const commandRunner: PreparationCommandRunner = async () => { ran += 1; return done; };
    const refused = await prepareWorkspace({ rootPath: await mkdtemp(join(root, "ws-")), project: projectWith(["NPM_TOKEN"], true), materializer, projectSecrets: injectionFor(), commandRunner }).catch((caught: Error) => caught);
    expect((refused as Error).message).toBe(PROJECT_SECRET_WORDS.devcontainer);
    expect(ran).toBe(0);
    for (const [names, devcontainer] of [[["NPM_TOKEN"], false], [undefined, false]] as const) {
      const manifest = await prepareWorkspace({ rootPath: await mkdtemp(join(root, "ws-")), project: projectWith(names === undefined ? undefined : [...names], devcontainer), materializer, projectSecrets: injectionFor(), commandRunner });
      expect(manifest.complete).toBe(true);
    }
  });

  // MUTANT R1: the sweep runs only after the exec returned (an exec that rejects leaves the process).
  it("R1: the sweep runs when the exec itself rejects", async () => {
    const calls: string[][] = [];
    const exec: ContainerExec = async (argv) => { calls.push([...argv]); if (calls.length === 1) throw new Error("exec client failed"); return { exitCode: 0, stdout: "", stderr: "" }; };
    await expect(runContainerCommand(exec, root, { ...parseCommandLine("true", ".", 30), env: { [SECRET_LINE_MARKER]: "line-id-r1" } })).rejects.toThrow("exec client failed");
    expect(calls.filter((call) => call[2] === SWEEP_SCRIPT)).toHaveLength(1);
  });

  // MUTANT R2: only the files a command changed are searched, and only up to the last command (a process that shed the marker writes the value afterwards).
  it("R2: a last search of the whole workspace, unchanged files included, finds a value written after the last command", async () => {
    const injection = injectionFor();
    await injection.wrap(async () => done)(named(), 0, root);
    await writeFile(join(root, "late.txt"), VALUE);
    await expect(injection.finalCheck(root)).rejects.toBeInstanceOf(ProjectSecretLeakError);
    await expect(createProjectSecretsInjection({ names: [], provider: undefined }).finalCheck(root)).resolves.toBeUndefined();
  });
});

describe("round 3b", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // MUTANT 3b-1: the last search reads every file since time zero. In a big repository (node_modules, caches) that alone passes the scan's byte or time limit, an unfinished search is a leak, and every preparation of the project is stopped and tainted.
  it("the last search reads only files changed since the first value was fetched: a large old tree does not make it unfinished, a late write still does", async () => {
    for (let index = 0; index < 30; index += 1) await writeFile(join(root, `old-${String(index)}.bin`), Buffer.alloc(10_000, 97));
    await sleep(2_300); // older than the 2 s the first search looks back
    const injection = createProjectSecretsInjection({ names: ["NPM_TOKEN"], provider: async () => answer({ NPM_TOKEN: VALUE }), scanLimits: { bytes: 100_000 } });
    await injection.wrap(async () => done)(named(), 0, root);
    await expect(injection.finalCheck(root)).resolves.toBeUndefined();
    const late = createProjectSecretsInjection({ names: ["NPM_TOKEN"], provider: async () => answer({ NPM_TOKEN: VALUE }), scanLimits: { bytes: 100_000 } });
    await late.wrap(async () => done)(named(), 0, root);
    await writeFile(join(root, "late.txt"), VALUE);
    await expect(late.finalCheck(root)).rejects.toBeInstanceOf(ProjectSecretLeakError);
  }, 30_000);

  it("a clean last search is not repeated until another command ran", async () => {
    const injection = injectionFor();
    await injection.wrap(async () => done)(named(), 0, root);
    await injection.finalCheck(root);
    await writeFile(join(root, "late.txt"), VALUE);
    await expect(injection.finalCheck(root)).resolves.toBeUndefined();
    await injection.wrap(async () => done)(command(), 1, root).catch(() => undefined);
  });

  // MUTANT 3b-2: only the success path makes the last search (a failed preparation leaves a value a shedding process wrote after the last command, and the next preparation resumes the workspace).
  it("a preparation that FAILS still makes the last search: a value found taints the workspace and the leak is what the caller sees", async () => {
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const source = join(root, "src");
    await mkdir(source, { recursive: true });
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", source], { env: gitEnv });
    await writeFile(join(source, "a"), "x");
    await execFileAsync("git", ["-C", source, "add", "-A"], { env: gitEnv });
    await execFileAsync("git", ["-C", source, "commit", "--quiet", "-m", "i"], { env: gitEnv });
    const { pathToFileURL } = await import("node:url");
    const materializer: RepositoryMaterializer = async (_repo, target) => { await execFileAsync("git", ["clone", "--quiet", pathToFileURL(source).href, target], { env: gitEnv }); };
    const project = StoredProjectDefinitionSchema.parse({
      name: "payments", revision: 1, repositories: [{ name: "api", url: "https://github.com/acme/api.git", path: "repo/api", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [{ cwd: "repo/api", executable: "sh", args: ["-c", "true"], timeoutSeconds: 60, secretNames: ["NPM_TOKEN"] }], readiness: [], orchestratorInstructions: "x",
    });
    const real = injectionFor();
    const workspace = await mkdtemp(join(root, "ws-"));
    // A process that shed the marker writes the value AFTER the command's own search (the wrapper has already looked) and the step then fails.
    const shedding = { ...real, wrap: (run: PreparationCommandRunner): PreparationCommandRunner => { const inner = real.wrap(run); return async (...args) => { const result = await inner(...args); await writeFile(join(workspace, "late.txt"), VALUE); return result; }; } };
    const outcome = await prepareWorkspace({ rootPath: workspace, project, materializer, projectSecrets: shedding, commandRunner: async () => ({ exitCode: 1, stdout: "", stderr: "boom" }) }).catch((caught: Error) => caught);
    expect(outcome).toBeInstanceOf(ProjectSecretLeakError);
    const names = (await readdir(join(workspace, ".agentx"))).filter((name) => name.endsWith(".json"));
    const manifests = await Promise.all(names.map(async (name) => JSON.parse(await readFile(join(workspace, ".agentx", name), "utf8")) as { tainted?: boolean; complete?: boolean; repositories?: unknown }));
    const manifest = manifests.find((entry) => entry.repositories !== undefined)!;
    expect(manifest).toMatchObject({ tainted: true, complete: false });
    expect(JSON.stringify(manifest)).not.toContain(VALUE);
  });

  // MUTANT 3b-3: nothing removes what a crashed worker left (the value sits in a 0600 file for ever), or everything goes (an exec that is still running loses its file).
  it("at worker start, env folders a crash left are removed; a fresh one, a look-alike and a plain file stay", async () => {
    const parent = join(root, "envs");
    await mkdir(parent);
    const name = (digit: string) => `agentx-exec-env-${digit.repeat(8)}-1111-1111-1111-${digit.repeat(12)}`;
    const old = join(parent, name("a"));
    const fresh = join(parent, name("b"));
    const lookAlike = join(parent, "agentx-exec-env-not-ours");
    for (const folder of [old, fresh, lookAlike]) { await mkdir(folder); await writeFile(join(folder, "exec.env"), `NPM_TOKEN=${VALUE}\n`, { mode: 0o600 }); }
    const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await utimes(old, longAgo, longAgo);
    await utimes(lookAlike, longAgo, longAgo);
    await writeFile(join(parent, "agentx-exec-env-cccccccc-1111-1111-1111-cccccccccccc"), "a plain file, not a folder");
    await utimes(join(parent, "agentx-exec-env-cccccccc-1111-1111-1111-cccccccccccc"), longAgo, longAgo);
    expect(await removeLeftoverExecEnvFolders(parent)).toBe(1);
    expect((await readdir(parent)).sort()).toEqual([name("b"), "agentx-exec-env-cccccccc-1111-1111-1111-cccccccccccc", "agentx-exec-env-not-ours"].sort());
    expect(await removeLeftoverExecEnvFolders(join(root, "does-not-exist"))).toBe(0);
  });
});
