// Beta 12-18 (X3): after the proof round stopped the agent's sandbox, the agent ran a file tool and a shell command at once. The file tool skipped the start, its
// isolation gate found no container and removed "the sandbox": the container and the name files a concurrent shell start had just made. `docker run` then failed
// ("bind source path does not exist: .../resolv.conf") and that failed start was kept for the rest of the operation. These tests hold the fix: file tools start the
// sandbox first, concurrent starts share one, a start deletes only its own name files, and a failed start is tried again (bounded), never kept.
import { access, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_START_ATTEMPTS, TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";

const IMAGE = `registry.example.test/agentx/worker@sha256:${"c".repeat(64)}`;
const TASK = "5c1d1f4e-0a3b-4d6e-9f21-7b8c9d0e1f2a";
const GATEWAY = { AGENTX_RUNTIME: "ec2", AGENTX_SANDBOX_EGRESS: "gateway", AGENTX_SANDBOX_NETWORK: "rovara-snet", AGENTX_SANDBOX_DNS: "172.28.250.2" };
const MAC_FORMAT = '{{(index .NetworkSettings.Networks "rovara-snet").MacAddress}}';

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const exists = (path: string) => access(path).then(() => true, () => false);

/** The run-* name-file directories under the gateway base (one level below the workspace's hash folder). */
async function nameFileDirectories(base: string): Promise<string[]> {
  const found: string[] = [];
  for (const hash of await readdir(base).catch(() => [] as string[])) {
    for (const entry of await readdir(join(base, hash)).catch(() => [] as string[])) if (entry.startsWith("run-")) found.push(join(base, hash, entry));
  }
  return found;
}

/**
 * A fake daemon that behaves like Docker where the race lives: `docker run` checks its bind sources a moment after it is called (as the daemon does), a container exists only between a
 * successful `run` and an `rm`, and the isolation gate's `inspect` of a container that does not exist fails. That `inspect` waits until a start has made its name files first, so the old
 * ordering (gate clean-up during a start) happens every time, not by luck.
 */
function gatewayDocker(base: string, behaviour: { failCreates?: number; createDelayMs?: number; onKill?: () => void; onCreate?: () => Promise<void> } = {}) {
  let running = false;
  let timeOutAfterCreate = false;
  let failCreates = behaviour.failCreates ?? 0;
  /** A held endpoint check: the next isolation `inspect` waits for `release()`, then answers as the daemon did when it was asked (the container was gone). */
  let held: { reached: () => void; released: Promise<void> } | undefined;
  const calls: string[][] = [];
  const execBytesCalls: string[][] = [];
  const docker: DockerCli = {
    run: async (args) => {
      calls.push([...args]);
      const [verb] = args;
      if (verb === "run" && args[1] === "--detach") {
        await behaviour.onCreate?.();
        await pause(behaviour.createDelayMs ?? 30);
        const mount = args.find((arg) => arg.includes("dst=/etc/resolv.conf"));
        const source = mount?.split(",src=")[1]?.split(",dst=")[0];
        if (source !== undefined && !(await exists(source))) return { exitCode: 125, stdout: "", stderr: `docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${source}` };
        if (failCreates > 0) { failCreates -= 1; return { exitCode: 125, stdout: "", stderr: "docker: Error response from daemon: failed to create task" }; }
        running = true;
        // The daemon created the container, but the CLI call ran out of time first (a start failure after the create, which the start does not try again).
        if (timeOutAfterCreate) return { exitCode: 125, stdout: "", stderr: "", timedOut: true };
        return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      }
      if (verb === "run") return { exitCode: 0, stdout: "", stderr: "" }; // the isolation helper (`run --rm`)
      if (verb === "inspect" && args.includes(MAC_FORMAT)) {
        if (held !== undefined) {
          const hold = held;
          held = undefined;
          hold.reached();
          await hold.released;
          return { exitCode: 1, stdout: "", stderr: "Error: No such object" };
        }
        if (running) return { exitCode: 0, stdout: "02:42:ac:1c:fa:03\n", stderr: "" };
        for (let waited = 0; waited < 500 && (await nameFileDirectories(base)).length === 0; waited += 5) await pause(5);
        return { exitCode: 1, stdout: "", stderr: "Error: No such object" };
      }
      if (verb === "inspect" && args.includes("{{.State.Running}}")) return running ? { exitCode: 0, stdout: "true\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "Error: No such object" };
      if (verb === "exec" && args.includes("-e")) return running ? { exitCode: 0, stdout: "101", stderr: "" } : { exitCode: 1, stdout: "", stderr: "Error: No such container" };
      if (verb === "exec") return running ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 1, stdout: "", stderr: "Error: No such container" };
      if (verb === "rm") { running = false; return { exitCode: 0, stdout: "", stderr: "" }; }
      if (verb === "kill") { behaviour.onKill?.(); await pause(5); return { exitCode: 0, stdout: "", stderr: "" }; }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    execBytes: async (args) => {
      execBytesCalls.push([...args]);
      return running ? { exitCode: 0, stdout: Buffer.from("{}\n"), stderr: "" } : { exitCode: 1, stdout: Buffer.alloc(0), stderr: "Error: No such container" };
    },
  };
  return {
    docker, calls, execBytesCalls, creates: () => calls.filter((args) => args[0] === "run" && args[1] === "--detach"), isRunning: () => running,
    /** The container is gone without Rovara removing it (the agent stopped its init, the daemon lost it). */
    vanish: () => { running = false; },
    /** Holds the next isolation check (a slow gate): `reached` resolves when it is asked, `release` lets it answer "no such object". */
    holdNextEndpointCheck: () => {
      let release!: () => void;
      let reached!: () => void;
      const reachedPromise = new Promise<void>((done) => { reached = done; });
      held = { reached, released: new Promise<void>((done) => { release = done; }) };
      return { reached: reachedPromise, release };
    },
    removals: () => calls.filter((args) => args[0] === "rm"),
    /** Every later docker run creates the container and then times out. */
    timeOutAfterCreate: () => { timeOutAfterCreate = true; },
  };
}

describe("a stopped task sandbox restarts safely for the shell and the file tools together", () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
  const setup = async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sb-race-")));
    cleanup.push(root);
    return { root, base: join(root, "name-files") };
  };
  const sandboxOf = (root: string, base: string, docker: DockerCli, log?: (event: Record<string, unknown>) => void) =>
    new TaskSandbox({ rootPath: root, taskId: TASK, docker, image: IMAGE, gatewayResolverDirectory: base, environment: GATEWAY, ...(log === undefined ? {} : { log }) });

  it("runs a shell command and a file tool issued at the same moment right after stopAllProcesses: both succeed, with one docker run", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base);
    const sandbox = sandboxOf(root, base, fake.docker);
    await sandbox.exec(["true"], {});
    expect(await sandbox.stopAllProcesses()).toBe(true);
    expect(await nameFileDirectories(base)).toEqual([]);
    const before = fake.creates().length;
    const fileTools = sandbox.fileOpsTarget().docker!;
    const [shell, file] = await Promise.allSettled([
      sandbox.exec(["bash", "-c", "cargo test"], {}),
      fileTools.execBytes!(["exec", "-i", "--user", "1000:1000", sandbox.name, "node", "helper.js", "e30"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 }),
    ]);
    expect(shell.status).toBe("fulfilled");
    expect(file.status).toBe("fulfilled");
    expect(fake.creates().length - before).toBe(1);
    // The running container's name files are there, and only one set of them.
    const directories = await nameFileDirectories(base);
    expect(directories).toHaveLength(1);
    expect(await exists(join(directories[0]!, "resolv.conf"))).toBe(true);
    await sandbox.dispose();
    expect(await nameFileDirectories(base)).toEqual([]);
  });

  it("restarts a stopped sandbox for a file tool alone (the file tools start it, then gate it)", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base);
    const sandbox = sandboxOf(root, base, fake.docker);
    await sandbox.start();
    expect(await sandbox.stopAllProcesses()).toBe(true);
    const reply = await sandbox.fileOpsTarget().docker!.execBytes!(["exec", sandbox.name, "node"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 });
    expect(reply.exitCode).toBe(0);
    expect(fake.creates()).toHaveLength(2);
    // The gate still ran for the file tool's own call: an inspect of the endpoint after the second create.
    const lastCreate = fake.calls.lastIndexOf(fake.creates()[1]!);
    expect(fake.calls.slice(lastCreate).filter((args) => args[0] === "inspect" && args.includes(MAC_FORMAT)).length).toBeGreaterThanOrEqual(2);
    await sandbox.dispose();
  });

  it("shares one start between every caller while it runs (single flight)", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base);
    const sandbox = sandboxOf(root, base, fake.docker);
    const fileTools = sandbox.fileOpsTarget().docker!;
    const starts = [sandbox.start(), sandbox.start(), sandbox.exec(["true"], {}), fileTools.execBytes!(["exec", sandbox.name, "node"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 }), fileTools.run(["exec", sandbox.name, "true"], { timeoutMs: 1_000 })];
    expect(sandbox.start()).toBe(sandbox.start());
    await Promise.all(starts);
    expect(fake.creates()).toHaveLength(1);
    expect(await nameFileDirectories(base)).toHaveLength(1);
    await sandbox.dispose();
  });

  it("a start that fails deletes only its own name files, never the running container's", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base, { failCreates: 2 });
    const sandbox = sandboxOf(root, base, fake.docker, () => undefined);
    await expect(sandbox.start()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // Each failed attempt removed the directory it made, and nothing is left behind.
    expect(await nameFileDirectories(base)).toEqual([]);
    await sandbox.start();
    const running = await nameFileDirectories(base);
    expect(running).toHaveLength(1);
    await sandbox.dispose();
    expect(await nameFileDirectories(base)).toEqual([]);
  });

  it("the gate's clean-up during another start never deletes that start's name files", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base, { createDelayMs: 60 });
    const sandbox = sandboxOf(root, base, fake.docker);
    const starting = sandbox.start();
    // Something gated (not a file tool: those start first now) asks while the start is between its name files and `docker run`.
    while ((await nameFileDirectories(base)).length === 0) await pause(2);
    const gated = await (sandbox as unknown as { docker: DockerCli }).docker.run(["exec", sandbox.name, "true"], { timeoutMs: 1_000 }).then(() => "ran", (error: unknown) => error);
    expect(gated).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // The start in flight still finds its own resolv.conf, so its docker run does not fail with "bind source path does not exist" (and needs no second try).
    await expect(starting).resolves.toBeUndefined();
    expect(fake.creates()).toHaveLength(1);
    expect(await nameFileDirectories(base)).toHaveLength(1);
    // F2 keeps single flight: a gate that failed while the start was in flight does not forget that start, so the next command joins it and makes no second docker run.
    await expect(sandbox.exec(["true"], {})).resolves.toBeDefined();
    expect(fake.creates()).toHaveLength(1);
    await sandbox.dispose();
  });

  it("F2: a container that vanished after a successful start is started again in full on the next command, not kept as started", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base);
    const sandbox = sandboxOf(root, base, fake.docker);
    await sandbox.exec(["true"], {});
    expect(fake.creates()).toHaveLength(1);
    fake.vanish();
    // The command that finds it gone is refused by the gate (nothing runs unisolated)...
    await expect(sandbox.exec(["true"], {})).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await nameFileDirectories(base)).toEqual([]);
    // ...and the next one does the whole start again: a new docker run with new name files, then the gate (an endpoint inspect after the new create) before the command itself.
    await expect(sandbox.exec(["true"], {})).resolves.toBeDefined();
    expect(fake.creates()).toHaveLength(2);
    const directories = await nameFileDirectories(base);
    expect(directories).toHaveLength(1);
    expect(await exists(join(directories[0]!, "resolv.conf"))).toBe(true);
    const lastCreate = fake.calls.lastIndexOf(fake.creates()[1]!);
    expect(fake.calls.slice(lastCreate).filter((args) => args[0] === "inspect" && args.includes(MAC_FORMAT)).length).toBeGreaterThanOrEqual(2);
    // The file tools restart through the same full start.
    fake.vanish();
    await expect(sandbox.fileOpsTarget().docker!.execBytes!(["exec", sandbox.name, "node"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 })).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    const reply = await sandbox.fileOpsTarget().docker!.execBytes!(["exec", sandbox.name, "node"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 });
    expect(reply.exitCode).toBe(0);
    expect(fake.creates()).toHaveLength(3);
    await sandbox.dispose();
  });

  it("a slower gate that fails after its start was replaced removes nothing: the new start's container stays and is used", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base);
    const sandbox = sandboxOf(root, base, fake.docker);
    await sandbox.exec(["true"], {});
    fake.vanish();
    // Commands A and B both passed start() on the first start; B's isolation check is the slow one.
    const slow = fake.holdNextEndpointCheck();
    const b = sandbox.exec(["true"], {}).then(() => "ran", (error: unknown) => error);
    await slow.reached;
    // A's gate fails first: it removes the vanished container and forgets the first start.
    await expect(sandbox.exec(["true"], {})).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // C begins and finishes the second start (a new docker run, gated) and runs.
    await expect(sandbox.exec(["true"], {})).resolves.toBeDefined();
    expect(fake.creates()).toHaveLength(2);
    const removalsBefore = fake.removals().length;
    // B's check now fails (it was asked while the container was gone): B is refused, and its clean-up leaves the second start's container alone.
    slow.release();
    expect(await b).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(fake.removals()).toHaveLength(removalsBefore);
    expect(fake.isRunning()).toBe(true);
    expect(await nameFileDirectories(base)).toHaveLength(1);
    // The second start is still the one start: the next command uses it, with no third docker run.
    await expect(sandbox.exec(["true"], {})).resolves.toBeDefined();
    expect(fake.creates()).toHaveLength(2);
    await sandbox.dispose();
    expect(fake.isRunning()).toBe(false);
  });

  it("a slower gate's clean-up during a new start's docker run does not lose that container: dispose still removes it when the start fails after the create", async () => {
    const { root, base } = await setup();
    const box: { slow?: { reached: Promise<void>; release(): void }; b?: Promise<unknown> } = {};
    let creates = 0;
    const fake = gatewayDocker(base, {
      // The second start's docker run: B's slow check answers and B's clean-up runs while the daemon is creating the container.
      onCreate: async () => {
        creates += 1;
        if (creates !== 2) return;
        box.slow!.release();
        await box.b;
      },
    });
    const sandbox = sandboxOf(root, base, fake.docker, () => undefined);
    await sandbox.exec(["true"], {});
    fake.vanish();
    box.slow = fake.holdNextEndpointCheck();
    box.b = sandbox.exec(["true"], {}).then(() => "ran", (error: unknown) => error);
    await box.slow.reached;
    await expect(sandbox.exec(["true"], {})).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // C's start: its docker run creates the container, then the CLI call times out (not tried again), so the start fails with a container left under the name.
    fake.timeOutAfterCreate();
    await expect(sandbox.exec(["true"], {})).rejects.toThrow(/timed out/u);
    expect(await box.b).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(fake.isRunning()).toBe(true);
    // The container that start may have left is still known: dispose removes it.
    await sandbox.dispose();
    expect(fake.isRunning()).toBe(false);
  });

  it("F3: stopAllProcesses forgets only the start it waited on, never a start another command began meanwhile", async () => {
    const { root, base } = await setup();
    const held: { sandbox?: TaskSandbox } = {};
    let second: Promise<unknown> | undefined;
    // The first start fails both its tries; as stopAllProcesses kills the container, another command begins a second start.
    const fake = gatewayDocker(base, { failCreates: 2, onKill: () => { second ??= held.sandbox!.exec(["true"], {}); } });
    const sandbox = sandboxOf(root, base, fake.docker, () => undefined);
    held.sandbox = sandbox;
    const first = sandbox.start().then(() => "started", (error: unknown) => error);
    expect(await sandbox.stopAllProcesses()).toBe(true);
    expect(await first).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(second).toBeDefined();
    // A third command joins the second start: one docker run for both, never two under the same name.
    const third = sandbox.exec(["true"], {});
    await expect(second).resolves.toBeDefined();
    await expect(third).resolves.toBeDefined();
    expect(fake.creates()).toHaveLength(3);
    expect(fake.isRunning()).toBe(true);
    await sandbox.dispose();
  });

  it("records a failed start as a typed fact, cleared by the next start that succeeds (never by a command's words)", async () => {
    const { root, base } = await setup();
    const fake = gatewayDocker(base, { failCreates: 2 });
    const sandbox = sandboxOf(root, base, fake.docker, () => undefined);
    expect(sandbox.startFailedSinceLastSuccess()).toBe(false);
    await expect(sandbox.exec(["true"], {})).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(sandbox.startFailedSinceLastSuccess()).toBe(true);
    await expect(sandbox.exec(["true"], {})).resolves.toBeDefined();
    expect(sandbox.startFailedSinceLastSuccess()).toBe(false);
    // A gate refusal after a successful start is not a failed start.
    fake.vanish();
    await expect(sandbox.exec(["true"], {})).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(sandbox.startFailedSinceLastSuccess()).toBe(false);
    await sandbox.dispose();
  });

  it("does not keep a failed start: the same start tries again once, and the next command starts again", async () => {
    const { root, base } = await setup();
    const events: Array<Record<string, unknown>> = [];
    // One failure: the start's own second try succeeds.
    const once = gatewayDocker(base, { failCreates: 1 });
    const first = sandboxOf(root, base, once.docker, (event) => events.push(event));
    await expect(first.exec(["true"], {})).resolves.toBeDefined();
    expect(once.creates()).toHaveLength(2);
    expect(events).toContainEqual({ event: "task-sandbox.start.retry", container: first.name, taskId: TASK, attempt: 1 });
    // The created container a failed attempt may have left is removed by its own name before the next try.
    const retryAt = once.calls.indexOf(once.creates()[1]!);
    expect(once.calls.slice(once.calls.indexOf(once.creates()[0]!), retryAt)).toContainEqual(["rm", "--force", first.name]);
    await first.dispose();

    // Every try of a start fails: the start fails, bounded; the next command starts again and succeeds (nothing cached).
    const twice = gatewayDocker(base, { failCreates: 2 });
    const second = sandboxOf(root, base, twice.docker, () => undefined);
    await expect(second.exec(["true"], {})).rejects.toThrow(/could not start the task sandbox/u);
    // F5: the bound itself, as a number: one start makes at most TWO docker runs (never a constant read back from the code under test).
    expect(SANDBOX_START_ATTEMPTS).toBe(2);
    expect(twice.creates()).toHaveLength(2);
    await expect(second.exec(["true"], {})).resolves.toBeDefined();
    expect(twice.creates()).toHaveLength(3);
    expect(twice.isRunning()).toBe(true);
    await second.dispose();
  });

  it("does not try a timed-out docker run again inside the same start, and never retries a refusal made before docker run", async () => {
    const { root } = await setup();
    const calls: string[][] = [];
    const docker: DockerCli = {
      run: async (args) => {
        calls.push([...args]);
        return args[0] === "run" && args[1] === "--detach" ? { exitCode: 125, stdout: "", stderr: "", timedOut: true } : { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const sandbox = new TaskSandbox({ rootPath: root, taskId: TASK, docker, image: IMAGE });
    await expect(sandbox.start()).rejects.toThrow(/\(timed out\)/u);
    expect(calls.filter((args) => args[0] === "run")).toHaveLength(1);

    const none: string[][] = [];
    const noImage = new TaskSandbox({ rootPath: root, taskId: TASK, docker: { run: async (args) => { none.push([...args]); return { exitCode: 0, stdout: "", stderr: "" }; } }, environment: {} });
    await expect(noImage.start()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    await expect(noImage.start()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(none).toEqual([]);
  });
});
