// GET READY LOCAL AWS (12-13): a repository whose own files show AWS services has its TEST check run in a sealed round against Rovara local AWS, and the row records what the services did. The safety rules:
//   - a project that needs no test services (no plan, or no entry for the repository) behaves EXACTLY as before: no start, no note, the same row;
//   - an old worker (no port) with a plan on its run behaves as before;
//   - a start that fails is "works with limits: local AWS couldn't start (<reason>)", never a broken run, and the check then runs the ordinary way.
// Every outside thing is a fake (no Docker, no model, no AWS, no money), as in worker-environment-run.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SETUP_AGENT_LIMITS_DEFAULT, TestServicesUsageRecordSchema, type ProjectCommand, type TaskDependencyPlan, type TestServicesUsageRecord } from "@agentx/contracts";
import { RepoResultBodySchema } from "../../packages/broker/src/core/environment/session.js";
import { runEnvironmentSession, type EnvironmentRunInput, type EnvironmentRunPorts } from "../../packages/worker/src/environment-run.js";
import { localAwsCouldNotStart, type EnvironmentTestServicesPort, type RunTestServices, type TestServicesStart } from "../../packages/worker/src/environment-run-services.js";
import { createEnvironmentTestServices } from "../../packages/worker/src/environment-run-services-port.js";

const OPERATION = "22222222-2222-4222-8222-222222222222";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const commitOf = (name: string): string => (name === "web" ? "a" : "b").repeat(40);
const PLAN = [{ id: "aws-s3", name: "Rovara local AWS", family: "aws:s3", backing: "emulated" }] as unknown as TaskDependencyPlan[];
const USAGE: TestServicesUsageRecord = TestServicesUsageRecordSchema.parse({ schemaVersion: 1, dependencies: [{ id: "aws-s3", started: true, healthy: true, startMs: 900, resetCount: 1 }], unknownCalls: { domains: [], otherCount: 0 } });
const FAILED_USAGE: TestServicesUsageRecord = TestServicesUsageRecordSchema.parse({ schemaVersion: 1, dependencies: [{ id: "aws-s3", started: false, healthy: false, startMs: 0, resetCount: 0, failure: "start_failed" }], unknownCalls: { domains: [], otherCount: 0 } });

const scanOf = (repo: string, checks: Array<[string, string, string]> = [["unit", "npm test", "test"]]) => ({
  repo, commit: commitOf(repo), state: "read", scannerVersion: "1", digest: "d", ecosystems: [{ id: "node", folder: "." }], versions: [], browserDownloads: [], registries: [], notes: [],
  install: [{ text: "npm ci", source: { kind: "scan" } }], checks: checks.map(([id, text, kind]) => ({ id, label: id, text, kind, source: { kind: "scan" } })),
});

interface Options {
  repos?: string[];
  scans?: Record<string, ReturnType<typeof scanOf>>;
  /** The plan the run carries (per repository). Absent: the run has none. */
  plan?: Array<{ repo: string; dependencies: readonly TaskDependencyPlan[] }>;
  /** What the sandbox does with a command (exit code). */
  exit?: (input: { sandbox: string; command: string }) => number;
  /** The port: absent = an old worker; `start` answers or throws. */
  port?: "absent" | { start?: (request: { repo: string }) => Promise<TestServicesStart>; sealedExit?: number; sealedTimedOut?: boolean; sealedThrows?: boolean };
  files?: () => { ok: boolean };
  refuseRowWith?: (body: Record<string, unknown>) => boolean;
  /** Runs when a sealed test command ran (a test makes the repository's files differ from the commit after it). */
  onSealed?: () => void;
}

async function world(options: Options = {}) {
  const rootPath = await mkdtemp(join(tmpdir(), "env-aws-"));
  roots.push(rootPath);
  const names = options.repos ?? ["web"];
  for (const name of names) await mkdir(join(rootPath, "repo", name), { recursive: true });
  const order: string[] = [];
  const callbacks: Array<Record<string, unknown>> = [];
  const started: Array<{ repo: string; dependencies: readonly TaskDependencyPlan[]; sandboxId: string }> = [];
  const sealedRuns: ProjectCommand[] = [];
  const aborted: string[] = [];
  let finished = 0;
  let control: Parameters<EnvironmentRunPorts["register"]>[0] | undefined;
  const port: EnvironmentTestServicesPort | undefined = options.port === "absent" ? undefined : {
    async start(request) {
      order.push(`services.start:${request.repo}`);
      started.push({ repo: request.repo, dependencies: request.dependencies, sandboxId: (request.sandbox as unknown as { id: string }).id });
      const spec = options.port === undefined || options.port === "absent" ? {} : options.port;
      if (spec.start !== undefined) return spec.start(request);
      const running: RunTestServices = {
        async run(command) { order.push(`services.run:${command.cwd}:${command.executable} ${command.args.join(" ")}`); sealedRuns.push(command); options.onSealed?.(); if (spec.sealedThrows === true) throw new Error("The test services could not be put back as they were seeded"); return { exitCode: spec.sealedExit ?? 0, timedOut: spec.sealedTimedOut === true, tail: "4 passed" }; },
        async finish() { finished += 1; order.push(`services.finish:${request.repo}`); return USAGE; },
        async abort() { aborted.push(request.repo); },
      };
      return { started: running };
    },
  };
  const ports: EnvironmentRunPorts = {
    startNetwork: async () => ({ name: "n", subnet: "", gateway: "", helperName: "h", helperIp: "", sandboxIp: "", readBlocked: async () => [], stop: async () => undefined }),
    createSandbox: (_network, spec) => {
      order.push(`sandbox.create:${spec.id}`);
      return {
        id: spec.id,
        bashOperations: () => ({ async exec(command: string, _cwd: string, opts: { onData: (data: Buffer) => void }) { order.push(`exec:${spec.id}:${command}`); opts.onData(Buffer.from("ok\n")); return { exitCode: options.exit?.({ sandbox: spec.id, command }) ?? 0 }; } }),
        fileOpsTarget: () => ({ container: spec.id }), dispose: async () => { order.push(`sandbox.dispose:${spec.id}`); return true; },
      } as never;
    },
    ...(port === undefined ? {} : { testServices: port }),
    callback: async (body) => {
      callbacks.push(body as Record<string, unknown>);
      if ((body as { kind?: string }).kind === "repo_result" && options.refuseRowWith?.(body as Record<string, unknown>) === true) throw new Error("the repository result is not one of its shapes");
      return {};
    },
    progress: async () => undefined,
    register: (registered) => { control = registered; return () => undefined; },
    scanRepo: async (_directory, repo) => (options.scans?.[repo] ?? scanOf(repo)) as never,
    trustedCopy: { make: async (_directory, name) => `/trusted/${name}.git`, dispose: async () => undefined },
    copyRepo: async (_source, _commit, destination, repo) => join(destination, repo),
    restore: async () => undefined,
    checkFiles: async () => (options.files?.() ?? { ok: true }) as never,
    makeCopyRoot: async () => { const path = await mkdtemp(join(tmpdir(), "env-aws-verify-")); roots.push(path); return path; },
    removeCopyRoot: async (path: string) => { await rm(path, { recursive: true, force: true }); },
    tickMs: 5,
  };
  const input: EnvironmentRunInput = {
    rootPath, operationId: OPERATION, limits: { ...SETUP_AGENT_LIMITS_DEFAULT, budgetCents: 300, commands: 120 }, price: undefined,
    repositories: names.map((name) => ({ name, path: `repo/${name}`, resolvedCommit: commitOf(name) })), commits: names.map((name) => ({ repository: name, commit: commitOf(name) })),
    environmentRun: { reason: "first", repos: names.map((repo) => ({ repo, startedFrom: "scan" as const })), ...(options.plan === undefined ? {} : { testServices: options.plan }) }, ports,
  };
  const rows = () => callbacks.filter((body) => body["kind"] === "repo_result");
  return { input, order, callbacks, rows, started, sealedRuns, aborted, finished: () => finished, control: () => control!, rootPath };
}

/** A row without what differs by the clock. */
const stable = (row: Record<string, unknown> | undefined) => { const { aiCents: _a, ...rest } = row ?? {}; void _a; return rest; };

describe("a project that needs no test services behaves exactly as today (golden)", () => {
  it("a run with no plan: the port is never asked, the test check runs in the setup sandbox, and the row is the row a worker without the port makes", async () => {
    const withPort = await world({ port: {} });
    const without = await world({ port: "absent" });
    await runEnvironmentSession(withPort.input);
    await runEnvironmentSession(without.input);
    expect(withPort.started).toEqual([]);
    expect(withPort.rows()).toHaveLength(1);
    expect(withPort.order).toContain(`exec:${OPERATION}-web:npm test`);
    expect(withPort.order.filter((entry) => entry.startsWith("services."))).toEqual([]);
    expect(stable(withPort.rows()[0])).toEqual(stable(without.rows()[0]));
    expect(withPort.rows()[0]).not.toHaveProperty("testServicesUsage");
    expect(withPort.rows()[0]).toMatchObject({ outcome: "ok", verified: true, checks: [{ id: "unit", result: { status: "passed" } }], notes: [] });
    expect(withPort.order).toEqual(without.order);
  });

  it("a repository with no entry in a run that has a plan for another is untouched; the other one runs sealed", async () => {
    const w = await world({ repos: ["web", "api"], plan: [{ repo: "web", dependencies: PLAN }], port: {} });
    await runEnvironmentSession(w.input);
    expect(w.started.map((entry) => entry.repo)).toEqual(["web"]);
    const [web, api] = w.rows();
    expect(web).toHaveProperty("testServicesUsage");
    expect(api).not.toHaveProperty("testServicesUsage");
    expect(api).toMatchObject({ repo: "api", outcome: "ok", verified: true, notes: [] });
    expect(w.order).toContain(`exec:${OPERATION}-api:npm test`);
    expect(w.order).not.toContain(`exec:${OPERATION}-web:npm test`);
  });

  it("a check that is not a test (a build, a lint) runs in the setup sandbox even with a plan", async () => {
    const w = await world({ scans: { web: scanOf("web", [["lint", "npm run lint", "lint"]]) }, plan: [{ repo: "web", dependencies: PLAN }], port: {} });
    await runEnvironmentSession(w.input);
    expect(w.started).toEqual([]);
    expect(w.order).toContain(`exec:${OPERATION}-web:npm run lint`);
    expect(w.rows()[0]).toMatchObject({ outcome: "ok", notes: [] });
    expect(w.rows()[0]).not.toHaveProperty("testServicesUsage");
  });
});

describe("an old worker (no port) with a plan on its run behaves as today", () => {
  it("runs the check in the setup sandbox, says nothing about local AWS and records no usage", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: "absent" });
    await runEnvironmentSession(w.input);
    expect(w.order).toContain(`exec:${OPERATION}-web:npm test`);
    expect(w.rows()[0]).toMatchObject({ outcome: "ok", verified: true, notes: [] });
    expect(w.rows()[0]).not.toHaveProperty("testServicesUsage");
  });
});

describe("an AWS project", () => {
  it("starts the repository's services on its own open sandbox, runs the test sealed in the repository's folder, reads ready, and records what the services did", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: {} });
    const result = await runEnvironmentSession(w.input);
    expect(result.environmentRunSummary.stop).toBe("done");
    expect(w.started).toEqual([{ repo: "web", dependencies: PLAN, sandboxId: `${OPERATION}-web` }]);
    expect(w.sealedRuns).toEqual([expect.objectContaining({ cwd: "repo/web", executable: "npm", args: ["test"] })]);
    expect(w.order).not.toContain(`exec:${OPERATION}-web:npm test`);
    const row = w.rows()[0]!;
    expect(row).toMatchObject({ repo: "web", outcome: "ok", verified: true, notes: [], checks: [{ id: "unit", result: { status: "passed" } }], testServicesUsage: USAGE });
    // The services end before the row is made and before the sandbox that holds their teardown goes.
    expect(w.order.indexOf("services.finish:web")).toBeLessThan(w.order.indexOf(`sandbox.dispose:${OPERATION}-web`));
    expect(w.finished()).toBe(1);
    // The row reads as the broker's contract (the older-broker steps leave the member out, a current one keeps it).
    expect(RepoResultBodySchema.safeParse(row).success).toBe(true);
  });

  it("a sealed test check never runs longer than the run's wall clock has left (the setup shell's own cap)", async () => {
    const long = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: {} });
    await runEnvironmentSession(long.input);
    expect(long.sealedRuns[0]?.timeoutSeconds).toBe(600);
    const short = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: {} });
    await runEnvironmentSession({ ...short.input, limits: { ...short.input.limits, wallClockMin: 2 } });
    expect(short.sealedRuns[0]?.timeoutSeconds).toBeGreaterThan(0);
    expect(short.sealedRuns[0]?.timeoutSeconds).toBeLessThanOrEqual(120);
  });

  it("a failing test is still a recorded result, not a setup problem: the row is ok with the failed check and the services' record", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: { sealedExit: 1 } });
    await runEnvironmentSession(w.input);
    expect(w.rows()[0]).toMatchObject({ outcome: "ok", checks: [{ result: { status: "failed" } }], testServicesUsage: USAGE });
    expect(w.rows()[0]!["notes"]).toEqual([]);
  });

  it("a test over its time is recorded slow", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: { sealedTimedOut: true, sealedExit: 0 } });
    await runEnvironmentSession(w.input);
    expect(w.rows()[0]).toMatchObject({ checks: [{ result: { status: "slow" } }] });
  });

  it("a test that changed a tracked file ends the repository as needs_code_change, as any command does", async () => {
    const seen = { sealed: false };
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: {}, files: () => ({ ok: !seen.sealed }), onSealed: () => { seen.sealed = true; } });
    await runEnvironmentSession(w.input);
    expect(w.rows()[0]).toMatchObject({ outcome: "limits", reason: "needs_code_change", testServicesUsage: USAGE });
  });

  it("Stop reaches the services while their test runs: the run ends without a row for the repository, and the services are told to stop", async () => {
    const stops: string[] = [];
    const ref: { w?: Awaited<ReturnType<typeof world>> } = {};
    const running: RunTestServices = { run: async () => { await ref.w!.control().abort(); return { exitCode: 1, timedOut: false, tail: "" }; }, finish: async () => USAGE, abort: async () => { stops.push("web"); } };
    ref.w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: { start: async () => ({ started: running }) } });
    const result = await runEnvironmentSession(ref.w.input);
    expect(stops).toEqual(["web"]);
    expect(result.environmentRunSummary.stop).toBe("infrastructure");
    expect(ref.w.rows()).toEqual([]);
  });
});

describe("local AWS cannot start: works with limits plus the reason, never a broken run", () => {
  const REASON = "The test services could not be started";
  it("a refused start: the check runs the ordinary way, the row says why in fixed words and carries the failed-start record", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: { start: async () => ({ refused: { reason: REASON, usage: FAILED_USAGE } }) } });
    const result = await runEnvironmentSession(w.input);
    expect(result.environmentRunSummary.stop).toBe("done");
    expect(w.order).toContain(`exec:${OPERATION}-web:npm test`);
    expect(w.rows()[0]).toMatchObject({ outcome: "limits", reason: "not_checked", verified: true, notes: [localAwsCouldNotStart(REASON)], testServicesUsage: FAILED_USAGE });
    expect(localAwsCouldNotStart(REASON)).toBe("Works with limits: local AWS couldn't start (The test services could not be started), so this repository's tests ran without it.");
  });

  it("a start that throws is the same: no crash, the other repositories still finish", async () => {
    const w = await world({ repos: ["web", "api"], plan: [{ repo: "web", dependencies: PLAN }], port: { start: async () => { throw new Error("docker is gone"); } } });
    const result = await runEnvironmentSession(w.input);
    expect(result.environmentRunSummary.stop).toBe("done");
    expect(w.rows().map((row) => [row["repo"], row["outcome"]])).toEqual([["web", "limits"], ["api", "ok"]]);
    expect(String((w.rows()[0]!["notes"] as string[])[0])).toContain("couldn't start");
  });

  it("a sealed round that cannot run is the same, and the services still end", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: { sealedThrows: true } });
    await runEnvironmentSession(w.input);
    expect(w.order).toContain(`exec:${OPERATION}-web:npm test`);
    expect(w.rows()[0]).toMatchObject({ outcome: "limits", reason: "not_checked", testServicesUsage: USAGE });
    expect(String((w.rows()[0]!["notes"] as string[])[0])).toBe(localAwsCouldNotStart("The test services could not be put back as they were seeded"));
    expect(w.finished()).toBe(1);
  });

  it("an older broker that refuses the usage member is sent the row again without it", async () => {
    const w = await world({ plan: [{ repo: "web", dependencies: PLAN }], port: {}, refuseRowWith: (body) => "testServicesUsage" in body });
    await runEnvironmentSession(w.input);
    expect(w.rows()).toHaveLength(2);
    expect(w.rows()[1]).not.toHaveProperty("testServicesUsage");
    expect(w.rows()[1]).toMatchObject({ repo: "web", outcome: "ok", verified: true });
  });
});

describe("the real port (the preparation's own start, on the repository's sandbox)", () => {
  const sandbox = { id: "s" } as never;
  it("starts through the preparation's services and runs the test command sealed; the usage record is the one the services reported", async () => {
    const seen: Array<{ operationId: string; devcontainer: boolean; dependencies: number }> = [];
    const port = createEnvironmentTestServices({
      operationId: OPERATION, rootPath: "/ws", repositoryPaths: ["/ws/repo/web"],
      start: async (input) => {
        seen.push({ operationId: input.operationId, devcontainer: input.devcontainer, dependencies: input.options!.dependencies.length });
        return { sealedReadiness: () => async (command) => ({ exitCode: command.args[0] === "test" ? 0 : 1, stdout: "1 passed", stderr: "", timedOut: false }), finish: async () => { await input.options!.onUsageRecord?.(USAGE); } };
      },
    });
    const result = await port.start({ repo: "web", dependencies: PLAN, sandbox });
    expect(seen).toEqual([{ operationId: `${OPERATION}-web`, devcontainer: false, dependencies: 1 }]);
    if (!("started" in result)) throw new Error("expected a start");
    expect(await result.started.run({ cwd: "repo/web", executable: "npm", args: ["test"], timeoutSeconds: 600 })).toEqual({ exitCode: 0, timedOut: false, tail: "1 passed" });
    expect(await result.started.finish()).toEqual(USAGE);
  });

  it("a failed start answers the fixed sentence of the services and its failed-start record", async () => {
    const port = createEnvironmentTestServices({ operationId: OPERATION, rootPath: "/ws", repositoryPaths: [], start: async (input) => { await input.options!.onUsageRecord?.(FAILED_USAGE); throw new Error("RUNTIME_UNAVAILABLE: Dependency image not available on this worker"); } });
    expect(await port.start({ repo: "web", dependencies: PLAN, sandbox })).toEqual({ refused: { reason: "Dependency image not available on this worker", usage: FAILED_USAGE } });
  });

  it("a round that could not be opened is Rovara's, never the repository's failing test", async () => {
    const port = createEnvironmentTestServices({
      operationId: OPERATION, rootPath: "/ws", repositoryPaths: [],
      start: async () => ({ sealedReadiness: () => async () => ({ exitCode: -1, stdout: "", stderr: "Rovara did not run this check: the test services could not be put back as they were seeded." }), finish: async () => undefined }),
    });
    const result = await port.start({ repo: "web", dependencies: PLAN, sandbox });
    if (!("started" in result)) throw new Error("expected a start");
    await expect(result.started.run({ cwd: "repo/web", executable: "npm", args: ["test"], timeoutSeconds: 600 })).rejects.toThrow(/put back as they were seeded/u);
  });
});
