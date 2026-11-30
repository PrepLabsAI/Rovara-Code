// NETWORK-B slice 2: the worker's keeper of the machine's egress policy file: set before any command of an invocation, closed on any doubt, switched before a task can use the machine, no other kind of invocation changes it.
import { mkdtemp, readFile, rm, stat, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EGRESS_OPEN_MAX_MS, parsePolicyFile, type EgressPolicy, type WorkerInvocation } from "@agentx/contracts";
import {
  EGRESS_POLICY_DIRECTORY, EGRESS_POLICY_FILE, EGRESS_POLICY_WRITE_FAILED, EGRESS_SWITCH_SETTLE_MS, EgressPolicyKeeper, combineEgressPolicies, egressPolicyOf, withEgressPolicy,
} from "../../packages/worker/src/sandbox-egress-policy.js";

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
  const keeper = new EgressPolicyKeeper({ environment: options.environment ?? GATEWAY, directory, now: () => NOW, settle: options.settle ?? (async (ms) => { settled.push(ms); }) });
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
    const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory: h.directory, now: () => NOW, settle: async (ms) => { order.push(`settle:${String(ms)}:${JSON.stringify(await h.policy())}`); } });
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
      const keeper = new EgressPolicyKeeper({ environment: GATEWAY, directory: target, now: () => NOW, settle: async () => undefined });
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
    const failing = new EgressPolicyKeeper({ environment: GATEWAY, directory: join(h.directory, "absent"), now: () => NOW, settle: async () => undefined });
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
