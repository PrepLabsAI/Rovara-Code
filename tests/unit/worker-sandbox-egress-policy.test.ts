// NETWORK-B slice 2: the worker's keeper of the machine's egress policy file: set before any command of an invocation, closed on any doubt, switched before a task can use the machine, no other kind of invocation changes it.
import { mkdtemp, readFile, rm, stat, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EGRESS_OPEN_HEARTBEAT_MS, EGRESS_OPEN_MAX_MS, parsePolicyFile, type EgressPolicy, type WorkerInvocation } from "@agentx/contracts";
import {
  EGRESS_POLICY_DIRECTORY, EGRESS_POLICY_FILE, EGRESS_POLICY_WRITE_FAILED, EGRESS_SWITCH_SETTLE_MS, EgressPolicyKeeper, combineEgressPolicies, egressPolicyOf, listSandboxNetworkMembers, withEgressPolicy, type SandboxMember,
} from "../../packages/worker/src/sandbox-egress-policy.js";
import { pinEgressGateway, resetPinnedEgressGatewayForTest } from "../../packages/worker/src/workspace-containers.js";

const dirs: string[] = [];
afterAll(async () => { while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true }); });
const folder = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), "egress-policy-")); dirs.push(d); return d; };
const GATEWAY = { AGENTX_RUNTIME: "ec2", AGENTX_SANDBOX_EGRESS: "gateway" };
const OPEN: EgressPolicy = { phase: "open", hosts: [] };
const RESTRICTED: EgressPolicy = { phase: "restricted", hosts: ["tools.example.org"] };
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Kind = WorkerInvocation["kind"];
const invocation = (kind: Kind, n: number, egressPolicy?: EgressPolicy) => ({ kind, operationId: id(n), payload: egressPolicy === undefined ? {} : { egressPolicy } }) as unknown as Pick<WorkerInvocation, "kind" | "operationId" | "payload">;

const NOW = 1_800_000_000_000;
async function setup(options: { settle?: (ms: number) => Promise<void>; environment?: NodeJS.ProcessEnv } = {}) {
  const directory = await folder();
  const settled: number[] = [];
  const keeper = new EgressPolicyKeeper({ environment: options.environment ?? GATEWAY, directory, now: () => NOW, settle: options.settle ?? (async (ms) => { settled.push(ms); }), sandboxMembers: async () => [] });
  const file = join(directory, "egress-policy.json");
  const policy = async () => parsePolicyFile(await readFile(file, "utf8"), NOW);
  return { keeper, directory, file, policy, settled };
}

describe("what an invocation carries", () => {
  it("reads the field, and anything missing or odd is closed with no project hosts", () => {
    expect(egressPolicyOf(invocation("task", 1, RESTRICTED))).toEqual(RESTRICTED);
    expect(egressPolicyOf(invocation("task", 1))).toEqual({ phase: "restricted", hosts: [] });
    expect(egressPolicyOf({ payload: { egressPolicy: { phase: "open" } } } as never)).toEqual({ phase: "restricted", hosts: [] });
  });
  it("the machine is open only while every invocation on it is open", () => {
    expect(combineEgressPolicies([])).toEqual({ phase: "restricted", hosts: [] });
    expect(combineEgressPolicies([OPEN])).toEqual(OPEN);
    expect(combineEgressPolicies([OPEN, OPEN])).toEqual(OPEN);
    expect(combineEgressPolicies([OPEN, RESTRICTED])).toEqual({ phase: "restricted", hosts: ["tools.example.org"] });
    expect(combineEgressPolicies([RESTRICTED, { phase: "restricted", hosts: ["a.example.org"] }]).hosts).toEqual(["a.example.org", "tools.example.org"]);
  });
  it("the fixed folder is the one the boot makes and the gateway reads", () => {
    expect(EGRESS_POLICY_FILE).toBe(`${EGRESS_POLICY_DIRECTORY}/egress-policy.json`);
  });
});

describe("the policy is in place before the invocation runs", () => {
  it("is written (private file) and read back before begin returns, and withdrawn after", async () => {
    const h = await setup();
    const end = await h.keeper.begin(invocation("prepare", 1, OPEN));
    expect(await h.policy()).toEqual(OPEN);
    expect((await stat(h.file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(h.file, "utf8"))).toMatchObject({ version: 1, phase: "open", notAfter: NOW + EGRESS_OPEN_MAX_MS });
    await end();
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: [] });
  });

  it("a task that follows a Get ready run finds the machine closed (the file says restricted with its own hosts) before its first command, and the pause for the gateway's sweep was taken", async () => {
    const h = await setup();
    const order: string[] = [];
    const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory: h.directory, now: () => NOW, settle: async (ms) => { order.push(`settle:${String(ms)}:${JSON.stringify(await h.policy())}`); }, sandboxMembers: async () => [] });
    await withEgressPolicy(keeper, invocation("prepare", 1, OPEN), async () => { order.push(`prepare sees ${(await h.policy()).phase}`); });
    await withEgressPolicy(keeper, invocation("task", 2, OPEN), async () => { order.push(`ready task sees ${(await h.policy()).phase}`); });
    await withEgressPolicy(keeper, invocation("task", 3, RESTRICTED), async () => { order.push(`coding task sees ${JSON.stringify(await h.policy())}`); });
    // The file said closed BEFORE the pause, and the task's command ran only after both.
    expect(order).toEqual([
      "prepare sees open",
      `settle:${String(EGRESS_SWITCH_SETTLE_MS)}:{"phase":"restricted","hosts":[]}`,
      "ready task sees open",
      `settle:${String(EGRESS_SWITCH_SETTLE_MS)}:{"phase":"restricted","hosts":[]}`,
      'coding task sees {"phase":"restricted","hosts":["tools.example.org"]}',
    ]);
  });

  it("a task that starts BESIDE a running Get ready run closes the machine for both, and the Get ready run's end then leaves it as the task needs it", async () => {
    const h = await setup();
    const endReady = await h.keeper.begin(invocation("task", 1, OPEN));
    expect(await h.policy()).toEqual(OPEN);
    const endTask = await h.keeper.begin(invocation("task", 2, RESTRICTED));
    expect(await h.policy()).toEqual(RESTRICTED);
    expect(h.settled).toEqual([EGRESS_SWITCH_SETTLE_MS]);
    await endReady();
    expect(await h.policy()).toEqual(RESTRICTED);
    await endTask();
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: [] });
  });

  it("the machine does not wait when nothing was open", async () => {
    const h = await setup();
    await withEgressPolicy(h.keeper, invocation("task", 1, RESTRICTED), async () => undefined);
    await withEgressPolicy(h.keeper, invocation("publish", 2, RESTRICTED), async () => undefined);
    expect(h.settled).toEqual([]);
  });

  it("the policy is withdrawn when the invocation throws", async () => {
    const h = await setup();
    await expect(withEgressPolicy(h.keeper, invocation("prepare", 1, OPEN), async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: [] });
  });

  it("a kind that runs no code (cancel, close, resume) changes nothing, so a cancel cannot close a running Get ready run", async () => {
    const h = await setup();
    const end = await h.keeper.begin(invocation("prepare", 1, OPEN));
    for (const kind of ["cancel", "close", "resume"] as const) {
      const done = await h.keeper.begin(invocation(kind, 5));
      await done();
      expect(await h.policy(), kind).toEqual(OPEN);
    }
    await end();
  });

  it("an invocation of the setup smoke kind carries none and runs closed", async () => {
    const h = await setup();
    const end = await h.keeper.begin(invocation("project-setup-smoke", 1));
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: [] });
    await end();
  });
});

describe("fail closed", () => {
  it("a folder that is missing, a link or a file refuses to run the invocation, with the fixed words", async () => {
    const directory = await folder();
    await mkdir(join(directory, "real"));
    await symlink(join(directory, "real"), join(directory, "link"));
    await writeFile(join(directory, "plain"), "x");
    for (const target of [join(directory, "absent"), join(directory, "link"), join(directory, "plain")]) {
      const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory: target, now: () => NOW, settle: async () => undefined, sandboxMembers: async () => [] });
      await expect(keeper.begin(invocation("prepare", 1, OPEN))).rejects.toThrow(EGRESS_POLICY_WRITE_FAILED);
    }
    await expect(stat(join(directory, "real", "egress-policy.json"))).rejects.toThrow();
  });

  it("a failed write takes away an older file (a missing file reads as closed), so a failure never leaves the machine open", async () => {
    const h = await setup();
    const end = await h.keeper.begin(invocation("prepare", 1, OPEN));
    expect(await h.policy()).toEqual(OPEN);
    // The next write cannot happen (its temporary file's name is taken by a folder).
    await mkdir(`${h.file}.${String(process.pid)}.tmp`);
    await expect(h.keeper.begin(invocation("task", 2, RESTRICTED))).rejects.toThrow(EGRESS_POLICY_WRITE_FAILED);
    await expect(stat(h.file)).rejects.toThrow();
    await end();
  });

  it("the invocation that failed to start is not left registered: a later one starts from nothing", async () => {
    const h = await setup();
    const failing = new EgressPolicyKeeper({ environment: GATEWAY, directory: join(h.directory, "absent"), now: () => NOW, settle: async () => undefined, sandboxMembers: async () => [] });
    await expect(failing.begin(invocation("task", 1, OPEN))).rejects.toThrow();
    await failing.reset();
    const good = await h.keeper.begin(invocation("task", 2, RESTRICTED));
    expect(await h.policy()).toEqual(RESTRICTED);
    await good();
  });

  it("a restarted worker closes the machine at boot, whatever the last one left", async () => {
    const h = await setup();
    await writeFile(h.file, JSON.stringify({ version: 1, phase: "open", hosts: [], notAfter: NOW + 1000 }));
    expect(await h.keeper.reset()).toBe("reset");
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: [] });
  });
});

describe("no gate, nothing to do", () => {
  it.each([[{}], [{ AGENTX_RUNTIME: "ec2" }], [{ AGENTX_RUNTIME: "ec2", AGENTX_SANDBOX_EGRESS: "bridge" }], [{ AGENTX_SANDBOX_EGRESS: "gateway" }]])("a worker that is not a gateway-mode EC2 worker writes nothing (%j)", async (environment) => {
    const h = await setup({ environment });
    expect(h.keeper.enabled).toBe(false);
    const end = await h.keeper.begin(invocation("prepare", 1, OPEN));
    await end();
    expect(await h.keeper.reset()).toBe("skipped");
    await expect(stat(h.file)).rejects.toThrow();
  });
});

describe("the worker's wiring", () => {
  it("every invocation runs under its policy, set before the first command: the keeper wraps the whole execute and boot resets it before the worker serves", async () => {
    const { readFile: read } = await import("node:fs/promises");
    const main = await read(new URL("../../packages/worker/src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("return withEgressPolicy(egressPolicy, invocation, async () => {");
    expect(main.indexOf("assertWorkerScratchReady(workerScratch);")).toBeLessThan(main.indexOf("return withEgressPolicy(egressPolicy, invocation"));
    expect(main.indexOf("return withEgressPolicy(egressPolicy, invocation")).toBeLessThan(main.indexOf('if (invocation.kind === "project-setup-smoke")'));
    expect(main.indexOf("await egressPolicy.reset()")).toBeLessThan(main.indexOf("startWorkerServer(state"));
    expect(main).not.toContain("publishEgressS3Allow");
  });
});

describe("the open lease (round 2, F2)", () => {
  /** A timer the test fires by hand, and a clock it moves. */
  function leased() {
    const fired: Array<() => void> = [];
    const stopped: boolean[] = [];
    const clock = { now: NOW };
    const timer = { start(run: () => void, milliseconds: number) { expect(milliseconds).toBe(EGRESS_OPEN_HEARTBEAT_MS); fired.push(run); const index = stopped.length; stopped.push(false); return () => { stopped[index] = true; const at = fired.indexOf(run); if (at >= 0) fired.splice(at, 1); }; } };
    return { fired, stopped, clock, timer };
  }
  const setupLeased = async () => {
    const directory = await folder();
    const lease = leased();
    const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory, now: () => lease.clock.now, settle: async () => undefined, timer: lease.timer, sandboxMembers: async () => [] });
    const file = join(directory, "egress-policy.json");
    const text = async () => JSON.parse(await readFile(file, "utf8")) as { phase: string; notAfter?: number };
    return { keeper, lease, file, text, directory };
  };

  it("an open invocation renews its lease every heartbeat (a short one, ninety seconds), and a closed one has no timer", async () => {
    const h = await setupLeased();
    expect(EGRESS_OPEN_MAX_MS).toBeLessThanOrEqual(120_000);
    expect(EGRESS_OPEN_HEARTBEAT_MS * 2).toBeLessThan(EGRESS_OPEN_MAX_MS);
    const restricted = await h.keeper.begin(invocation("task", 1, RESTRICTED));
    expect(h.lease.fired.length).toBe(0);
    await restricted();
    const end = await h.keeper.begin(invocation("prepare", 2, OPEN));
    expect(h.lease.fired.length).toBe(1);
    expect((await h.text()).notAfter).toBe(NOW + EGRESS_OPEN_MAX_MS);
    h.lease.clock.now = NOW + EGRESS_OPEN_HEARTBEAT_MS;
    h.lease.fired[0]!();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect((await h.text()).notAfter).toBe(NOW + EGRESS_OPEN_HEARTBEAT_MS + EGRESS_OPEN_MAX_MS);
    await end();
    expect(h.lease.fired.length).toBe(0);
    expect(h.lease.stopped).toEqual([true]);
    expect((await h.text()).phase).toBe("restricted");
  });

  it("a worker that stops renewing is restricted when the lease ends: the gateway's reading of the file at that moment", async () => {
    const h = await setupLeased();
    await h.keeper.begin(invocation("prepare", 1, OPEN));
    const raw = await readFile(h.file, "utf8");
    expect(parsePolicyFile(raw, NOW + EGRESS_OPEN_MAX_MS - 1).phase).toBe("open");
    expect(parsePolicyFile(raw, NOW + EGRESS_OPEN_MAX_MS + 1).phase).toBe("restricted");
  });

  it("a renewal that cannot be written removes the file (closed) and stops renewing", async () => {
    const h = await setupLeased();
    await h.keeper.begin(invocation("prepare", 1, OPEN));
    await mkdir(`${h.file}.${String(process.pid)}.tmp`);
    h.lease.fired[0]!();
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    await expect(stat(h.file)).rejects.toThrow();
    expect(h.lease.fired.length).toBe(0);
  });

  it("the restore unit takes the policy file away after a reboot, before the gateway starts", async () => {
    const stage = await readFile(new URL("../../packages/worker/ec2/sandbox-egress.sh", import.meta.url), "utf8");
    expect(stage).toContain('rm -f "$SE_ALLOW_FILE" || exit 1');
    expect(stage).toContain("SE_ALLOW_FILE=%s SE_DROPIN=%s");
  });

  it("one worker per host: the boot starts exactly one named worker container, so one keeper owns the file", async () => {
    const boot = await readFile(new URL("../../packages/worker/ec2/boot.sh", import.meta.url), "utf8");
    expect(boot).toContain('args=(run --rm --name "$WORKER_CONTAINER" --network host');
    expect(boot.match(/--name "\$WORKER_CONTAINER"/gu)?.length).toBe(1);
    expect(boot.match(/readonly WORKER_UNIT=/gu)?.length).toBe(1);
  });
});

describe("the open phase refuses to open while a container that is not the Get ready run's is on the sandbox network (owner guard, PER-SANDBOX-POOLING-DESIGN)", () => {
  const WORKSPACE = "11111111-1111-4111-8111-111111111111";
  /** A keeper whose sandbox network, clock and heartbeat the test moves. */
  async function guarded(members: { current: SandboxMember[] | Error }, gatewayId: string | null = GATEWAY_ID) {
    const directory = await folder();
    const clock = { now: NOW };
    const fired: Array<() => void> = [];
    const settled: number[] = [];
    let asked = 0;
    const keeper = new EgressPolicyKeeper({
      environment: GATEWAY, directory, now: () => clock.now, settle: async (ms) => { settled.push(ms); },
      timer: { start(run) { fired.push(run); return () => { fired.splice(fired.indexOf(run), 1); }; } },
      gatewayId: () => gatewayId ?? undefined,
      sandboxMembers: async () => { asked += 1; if (members.current instanceof Error) throw members.current; return members.current; },
    });
    const file = join(directory, "egress-policy.json");
    const policy = async () => parsePolicyFile(await readFile(file, "utf8"), clock.now);
    const renew = async (): Promise<void> => { clock.now += 30_000; fired[0]!(); await new Promise((resolve) => { setTimeout(resolve, 30); }); };
    return { keeper, policy, renew, clock, fired, settled, asked: () => asked };
  }
  const member = (name: string, task: string, createdMs: number | undefined): SandboxMember => ({ id: `id-${name}`, name, task, createdMs });
  /** The real gateway as the pin saw it: the pinned full ID, the creation label and the exact name. */
  const GATEWAY_ID = "f".repeat(64);
  const gateway = (overrides: Partial<SandboxMember> = {}): SandboxMember => ({ id: GATEWAY_ID, name: "rovara-egw", task: "", createdMs: NOW - 9_999_999, gatewayLabel: "gateway", ...overrides });
  const ready = (n: number) => ({ ...invocation("prepare", n, { phase: "open", hosts: ["tools.example.org"] }), workspaceId: WORKSPACE });

  it("a dev container an earlier invocation left (no label of a running invocation, created before the run began) keeps the machine restricted, with the project's hosts", async () => {
    const members = { current: [member("devcontainer-old", "", NOW - 3_600_000)] as SandboxMember[] | Error };
    const h = await guarded(members);
    const end = await h.keeper.begin(ready(1));
    expect(await h.policy()).toEqual({ phase: "restricted", hosts: ["tools.example.org"] });
    await end();
  });

  it("the gateway, a sandbox labelled with a running operation (and not older than the run), and a container the run created after it began do not count", async () => {
    const members = { current: [gateway(), member("agentx-task-x", id(1), undefined), member("agentx-task-y", id(1), NOW + 500), member("devcontainer-new", "", NOW + 1000)] as SandboxMember[] | Error };
    const h = await guarded(members);
    const end = await h.keeper.begin(ready(1));
    expect((await h.policy()).phase).toBe("open");
    await end();
  });

  describe("the gateway is the container the worker pinned at boot, never one that only has its name (EGW-ISOWN-1202)", () => {
    const opens = async (members: SandboxMember[], gatewayId?: string | null) => {
      const h = await guarded({ current: members }, gatewayId);
      const end = await h.keeper.begin(ready(1));
      const phase = (await h.policy()).phase;
      await end();
      return phase;
    };
    const old = (overrides: Partial<SandboxMember>): SandboxMember => ({ id: "b".repeat(64), name: "rovara-egw", task: "", createdMs: NOW - 3_600_000, ...overrides });

    it("a container made by a task with the gateway's name alone is foreign: the machine stays restricted", async () => {
      expect(await opens([old({})])).toBe("restricted");
      expect(await opens([gateway({ id: "b".repeat(64), gatewayLabel: "" })])).toBe("restricted");
    });

    it("the name and the label with another ID are foreign (the label can be copied; the pinned ID cannot)", async () => {
      expect(await opens([old({ gatewayLabel: "gateway" })])).toBe("restricted");
      expect(await opens([gateway(), old({ gatewayLabel: "gateway" })])).toBe("restricted");
    });

    it("the pinned ID with a wrong label or a wrong name is foreign", async () => {
      expect(await opens([gateway({ gatewayLabel: "" })])).toBe("restricted");
      expect(await opens([gateway({ gatewayLabel: "other" })])).toBe("restricted");
      expect(await opens([gateway({ name: "rovara-egw-2" })])).toBe("restricted");
      expect(await opens([gateway({ name: "rovara-egw,other" })])).toBe("restricted");
    });

    it("the real pinned gateway (ID, label and name) does not count against opening", async () => {
      expect(await opens([gateway()])).toBe("open");
    });

    it("production wiring: a keeper built without the test seam reads the ID the worker pinned at boot (no pin: restricted; the pinned gateway: open; a same-name look-alike: restricted)", async () => {
      const real = { id: GATEWAY_ID, names: ["/rovara-egw"], labels: { "rovara.sandbox-egress": "gateway" }, state: "running", networks: ["rovara-snet", "rovara-xnet"] };
      const docker = { listContainers: async () => [real], removeContainer: async () => undefined };
      const run = async (members: SandboxMember[]): Promise<string> => {
        const directory = await folder();
        const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory, now: () => NOW, settle: async () => undefined, timer: { start() { return () => undefined; } }, sandboxMembers: async () => members });
        const end = await keeper.begin(ready(1));
        const phase = parsePolicyFile(await readFile(join(directory, "egress-policy.json"), "utf8"), NOW).phase;
        await end();
        return phase;
      };
      resetPinnedEgressGatewayForTest();
      try {
        expect(await run([gateway()])).toBe("restricted");
        await pinEgressGateway({ docker: docker as never, innerNetwork: "rovara-snet", outerNetwork: "rovara-xnet" });
        expect(await run([gateway()])).toBe("open");
        expect(await run([gateway({ id: "b".repeat(64), createdMs: NOW - 3_600_000 })])).toBe("restricted");
      } finally { resetPinnedEgressGatewayForTest(); }
    });

    it("no pin (the worker could not read the gateway at boot): even the real gateway is not trusted, so the machine stays restricted (fail closed)", async () => {
      expect(await opens([gateway()], null)).toBe("restricted");
      expect(await opens([old({ gatewayLabel: "gateway" })], null)).toBe("restricted");
    });
  });

  it("N1: a sandbox of an earlier invocation of the SAME workspace (it carries the workspace id) is a leftover, and so is an old container that claims a running operation id", async () => {
    for (const leftover of [member("agentx-task-prepare-old", WORKSPACE, NOW - 5000), member("devcontainer-spoof", id(1), NOW - 5000)]) {
      const h = await guarded({ current: [leftover] as SandboxMember[] | Error });
      const end = await h.keeper.begin(ready(1));
      expect((await h.policy()).phase, leftover.name).toBe("restricted");
      await end();
    }
    // The run's own prepare sandbox, created after it began, carries the workspace id too and is fine.
    const own = await guarded({ current: [member("agentx-task-prepare-new", WORKSPACE, NOW + 200)] as SandboxMember[] | Error });
    const end = await own.keeper.begin(ready(1));
    expect((await own.policy()).phase).toBe("open");
    await end();
  });

  it("N2: a dev container the session's first invocation made is the session's own in its second invocation, and not after a restricted invocation or in another workspace", async () => {
    const dev = member("devcontainer-session", "", NOW + 1000);
    const run = async (restrictedBetween: boolean, workspace: string): Promise<string> => {
      const members = { current: [] as SandboxMember[] | Error };
      const h = await guarded(members);
      const first = await h.keeper.begin(ready(1));
      members.current = [dev]; // made by the first invocation, after it began
      await first(); // its end remembers what is its own, before its records go
      if (restrictedBetween) await (await h.keeper.begin(invocation("task", 5, RESTRICTED)))();
      h.clock.now = NOW + 120_000;
      const second = await h.keeper.begin({ ...invocation("task", 2, { phase: "open", hosts: [] }), workspaceId: workspace });
      const phase = (await h.policy()).phase;
      await second();
      return phase;
    };
    expect(await run(false, WORKSPACE)).toBe("open");
    expect(await run(true, WORKSPACE)).toBe("restricted");
    expect(await run(false, "22222222-2222-4222-8222-222222222222")).toBe("restricted");
  });

  it("is checked at every renewal: a foreign container that appears closes the machine, and when it is gone the next renewal opens it again", async () => {
    const members = { current: [] as SandboxMember[] | Error };
    const h = await guarded(members);
    await h.keeper.begin(ready(1));
    expect((await h.policy()).phase).toBe("open");
    members.current = [member("leftover", "", NOW - 60_000)];
    await h.renew();
    expect((await h.policy()).phase).toBe("restricted");
    expect(h.settled).toEqual([EGRESS_SWITCH_SETTLE_MS]);
    expect(h.fired.length).toBe(1); // still renewing
    members.current = [];
    await h.renew();
    expect((await h.policy()).phase).toBe("open");
  });

  it("fails closed: when Docker cannot say who is on the network the machine is not opened", async () => {
    const members = { current: new Error("docker is down") as SandboxMember[] | Error };
    const h = await guarded(members);
    await h.keeper.begin(ready(1));
    expect((await h.policy()).phase).toBe("restricted");
  });

  it("a restricted invocation never asks (nothing to open), and a machine with a Get ready run and a task is restricted without a question about the network being needed", async () => {
    const members = { current: [] as SandboxMember[] | Error };
    const h = await guarded(members);
    const end = await h.keeper.begin(invocation("task", 2, RESTRICTED));
    expect(h.asked()).toBe(0);
    await end();
  });

  it("the production list is Docker's: running containers on the network with their task label and creation time; a Docker failure throws", async () => {
    const calls: string[][] = [];
    const docker = { async run(args: readonly string[]) {
      calls.push([...args]);
      if (args[0] === "ps") return { exitCode: 0, stdout: "aaa\trovara-egw\t\tgateway\nbbb\tdevcontainer-x\t\t\nccc\tagentx-task-y\tabc\t\n", stderr: "" };
      return { exitCode: 0, stdout: "aaa\t2026-11-30T10:00:00.000000000Z\nbbb\t2026-11-30T11:00:00.000000000Z\nccc\tnot a time\n", stderr: "" };
    } } as never;
    const listed = await listSandboxNetworkMembers(docker, "rovara-snet");
    expect(calls[0]).toEqual(expect.arrayContaining(["--filter", "network=rovara-snet"]));
    expect(calls[0]!.join(" ")).toContain('{{.Label "rovara.sandbox-egress"}}');
    expect(listed.map((entry) => [entry.id, entry.name, entry.task, entry.gatewayLabel, entry.createdMs])).toEqual([["aaa", "rovara-egw", "", "gateway", Date.parse("2026-11-30T10:00:00Z")], ["bbb", "devcontainer-x", "", "", Date.parse("2026-11-30T11:00:00Z")], ["ccc", "agentx-task-y", "abc", "", undefined]]);
    const failing = { async run() { return { exitCode: 1, stdout: "", stderr: "no" }; } };
    await expect(listSandboxNetworkMembers(failing as never, "rovara-snet")).rejects.toThrow();
  });
});
