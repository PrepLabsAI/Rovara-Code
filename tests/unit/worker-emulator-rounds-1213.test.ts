// EMULATOR INTEGRATION 1213, the worker's side (beta smoke, fx-aws-small, S3 + DynamoDB + SQS on Rovara local AWS). A fake Docker daemon (tests/support/fake-services-docker.ts), the sealed round's own ports stubbed as in
// worker-wide-aws-plan.test.ts.
//   - the proof's runs on the change and on the original code are separate rounds, each on a NEW emulator (the first is removed before the next starts), so no table, bucket or queue of one is seen by the other;
//   - two checks of ONE round no longer share the emulator's state: it is put back between them (`POST /_rovara/reset`), when the plan says `between_checks` (the proposal's default for the emulator);
//   - the worker's log says which services were started, from which image, and that they were healthy (fixed fields, no credential), and why a usage record could not be saved (the callback's own code);
//   - the cumulative usage record is handed on after EVERY round, and each round's record is the round's own.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TestEnvironmentBodySchema, agentXError, type ProjectCommand, type ServiceCatalog, type TaskDependencyPlan, type TestServicesUsageRecord } from "@agentx/contracts";
import { AWS_EMULATOR_ENGINE_VERSION } from "../../packages/contracts/src/generated/aws-emulator-services.js";
import { taskDependencyPlansOf } from "../../packages/broker/src/core/test-env/dependency-plan.js";
import { withDetachedWorking } from "../../packages/worker/src/check-sandbox.js";
import { forgetWorkerStartSweeps } from "../../packages/worker/src/service-runner.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { startTestServicesRun, type SealedRoundPorts, type TestServicesConfig } from "../../packages/worker/src/test-services-run.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { fakeServicesDocker } from "../support/fake-services-docker.js";
import { pinnedCatalog, verifiedCatalog } from "../support/catalog-pinning.js";

const IMAGE = `registry.example.test/agentx/worker@sha256:${"b".repeat(64)}`;
const REGISTRY = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
const OPERATION = "66666666-6666-4666-8666-666666666666";
const SIGNAL = new AbortController().signal;
const cmd = (executable: string, args: string[] = []): ProjectCommand => ({ cwd: "service", executable, args, timeoutSeconds: 600 });

const roots: string[] = [];
beforeEach(() => forgetWorkerStartSweeps());
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

const aws = (service: string, over: Record<string, unknown> = {}) => ({
  id: `aws-${service}`, name: service, kind: "cloud_api", family: `aws:${service}`, found: [{ path: "template.yaml", line: 4 }], usedBy: ["integration"],
  backing: { kind: "emulated", catalogId: "local-aws@r1", awsServices: [service], region: "us-east-1" },
  connect: { env: [], hostAliases: service === "s3" ? ["aws"] : [] }, seeds: [], reset: "between_checks", ...over,
});
const body = (dependencies: unknown[]) => TestEnvironmentBodySchema.parse({
  tier: "sandbox", repos: [{ repositoryId: "service", setupCommands: [], checks: [{ id: "unit", label: "Unit tests", command: cmd("node", ["--test"]), kind: "test" }] }],
  roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, nightly: { enabled: false, cronUtc: "0 6 * * *", branch: "main" }, services: [],
  data: { seeds: [], generator: "faker_seeded", seed: 1 }, accounts: [], prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false }, dependencies,
});
const catalog: ServiceCatalog = pinnedCatalog();
const planOf = (dependencies: unknown[]): TaskDependencyPlan[] => {
  const result = taskDependencyPlansOf({ body: body(dependencies), catalog: verifiedCatalog(catalog), edition: "public" });
  if (!result.ok) throw new Error(result.reason);
  return result.dependencies;
};
const NOTES_PLAN = (reset: "between_checks" | "fresh_per_round" = "between_checks") => planOf([aws("s3", { reset }), aws("dynamodb", { reset }), aws("sqs", { reset })]);

/** The sealed round's ports, stubbed: the round's runners answer, and the usage record is the round's own (its own call counts), so a record that leaked from one round to the next would show. */
function stubSealed(): SealedRoundPorts & { rounds: number } {
  const ports = {
    rounds: 0,
    withSealedCheckRound(setup: Parameters<SealedRoundPorts["withSealedCheckRound"]>[0], round: Parameters<SealedRoundPorts["withSealedCheckRound"]>[1]) {
      ports.rounds += 1;
      return withDetachedWorking(setup.docker, setup.plan, async (start) => {
        await start();
        const runners: CheckRunners = {
          runProjectCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }),
          runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
        };
        return round(runners);
      });
    },
    buildServiceUsageRecord(input: Parameters<SealedRoundPorts["buildServiceUsageRecord"]>[0]): Promise<TestServicesUsageRecord> {
      return Promise.resolve({
        schemaVersion: 1,
        dependencies: input.planned.map((id) => ({ id, started: true, healthy: true, startMs: ports.rounds * 10, resetCount: input.resetCounts?.get(id) ?? 0 })),
        unknownCalls: { domains: [], otherCount: 0 },
      });
    },
  };
  return ports as SealedRoundPorts & { rounds: number };
}

async function harness(sink?: (artifact: { name: string; mediaType: string; content: string }) => Promise<void>) {
  const fake = fakeServicesDocker();
  const root = await temp("rer-workspace-");
  await mkdir(join(root, "app"));
  const runParent = await temp("rer-runs-");
  const logs: Array<Record<string, unknown>> = [];
  const config: TestServicesConfig = {
    docker: fake.docker, registry: REGISTRY, catalogEnv: "staging", edition: "public", probeImage: IMAGE, guardImage: IMAGE, maxMemMiB: 3072, runDirectoryParent: runParent,
    catalog: () => Promise.resolve(catalog), sealedRound: stubSealed(), sleep: () => Promise.resolve(), log: (event) => { logs.push(event); },
  };
  const sandbox = new TaskSandbox({ rootPath: root, taskId: OPERATION, docker: fake.docker, image: IMAGE, log: () => undefined });
  await sandbox.start();
  const start = (dependencies: readonly TaskDependencyPlan[]) => startTestServicesRun(config, { dependencies, hasDevcontainer: false, operationId: OPERATION, rootPath: root, repositoryPaths: [join(root, "app")], sandbox, ...(sink === undefined ? {} : { artifactSink: sink }) });
  return { fake, logs, start };
}
/** The emulator's own containers now alive (`rovara-svc-<run>-h<hash>`: the helper; the `-p` probe, the `-dns` name server and the `-check` sandbox are other containers of a run). */
const emulatorContainers = (names: Iterable<string>): string[] => [...names].filter((name) => /^rovara-svc-[0-9a-f]+-h[0-9a-f]+$/u.test(name));
const noRunners: CheckRunners = { runProjectCommand: () => Promise.reject(new Error("no")), runAgentCommand: () => Promise.reject(new Error("no")) };

describe("the change's proof run and the original-code proof run each get their own emulator", () => {
  it("round 1 ends and its emulator is removed before round 2 starts a different one: no state of one round is seen by the next", async () => {
    const h = await harness();
    const run = await h.start(NOTES_PLAN());
    try {
      // The working phase (the agent's own runs) has an emulator of its own, started with the run.
      const working = emulatorContainers(h.fake.containers.keys());
      expect(working).toHaveLength(1);
      const runners = run.checkRunners(noRunners);
      // The change's run (head).
      await runners.freshServices?.(SIGNAL);
      const [workingHelper, headHelper, ...extra] = emulatorContainers(h.fake.containers.keys());
      expect(extra).toEqual([]);
      expect(workingHelper).toBe(working[0]);
      expect(headHelper).toBeDefined();
      await runners.endRound?.();
      // The round's emulator is gone when the round ends; the working phase's is not the round's.
      expect(emulatorContainers(h.fake.containers.keys())).toEqual([workingHelper]);
      // The original code's run (base): a new round, a new emulator.
      await runners.freshServices?.(SIGNAL);
      const [workingAgain, baseHelper, ...more] = emulatorContainers(h.fake.containers.keys());
      expect(more).toEqual([]);
      expect(workingAgain).toBe(workingHelper);
      expect(baseHelper).toBeDefined();
      expect(baseHelper).not.toBe(headHelper);
      expect(baseHelper).not.toBe(workingHelper);
      await runners.endRound?.();
      expect(emulatorContainers(h.fake.containers.keys())).toEqual([workingHelper]);
      // Every emulator that was ever started has its own name: none was started twice, none reused for a second round.
      const started = h.fake.verbs("run").map((call) => call[call.indexOf("--name") + 1]!).filter((name) => /^rovara-svc-[0-9a-f]+-h[0-9a-f]+$/u.test(name));
      expect(started).toEqual([workingHelper, headHelper, baseHelper]);
    } finally {
      await run.dispose();
    }
  });

  it("each round's usage record is its own and the cumulative record is handed on after every round, so a later round's failure never hides an earlier round", async () => {
    const posted: Array<{ name: string; record: TestServicesUsageRecord }> = [];
    const h = await harness(async (artifact) => { posted.push({ name: artifact.name, record: JSON.parse(artifact.content) as TestServicesUsageRecord }); });
    const run = await h.start(NOTES_PLAN());
    try {
      const runners = run.checkRunners(noRunners);
      for (let round = 1; round <= 3; round += 1) {
        await runners.freshServices?.(SIGNAL);
        await runners.endRound?.();
        expect(posted, `after round ${String(round)}`).toHaveLength(round);
      }
      expect(new Set(posted.map((entry) => entry.name))).toEqual(new Set(["test-services-usage.json"]));
      // The records differ round to round (the stub counts the round in `startMs`; the worker keeps the latest health), and every one names all three services.
      for (const entry of posted) expect(entry.record.dependencies.map((dependency) => dependency.id).sort()).toEqual(["aws-dynamodb", "aws-s3", "aws-sqs"]);
    } finally {
      await run.dispose();
    }
  });
});

describe("two checks of one round do not share the emulator's state", () => {
  const resetCalls = (calls: readonly string[][]): number => calls.filter((call) => call.includes("/_rovara/reset")).length;

  it("with `between_checks` (the proposal's default for the emulator) the emulator is reset before the second check, not before the first", async () => {
    const h = await harness();
    const run = await h.start(NOTES_PLAN("between_checks"));
    try {
      const runners = run.checkRunners(noRunners);
      await runners.freshServices?.(SIGNAL);
      const before = resetCalls(h.fake.calls);
      await runners.resetBetweenChecks?.(SIGNAL);
      expect(resetCalls(h.fake.calls)).toBeGreaterThan(before);
      await runners.endRound?.();
    } finally {
      await run.dispose();
    }
  });

  it("with `fresh_per_round` (an approved environment that says so) the emulator is left as it is between checks: the old behaviour is still available", async () => {
    const h = await harness();
    const run = await h.start(NOTES_PLAN("fresh_per_round"));
    try {
      const runners = run.checkRunners(noRunners);
      await runners.freshServices?.(SIGNAL);
      await runners.resetBetweenChecks?.(SIGNAL);
      expect(resetCalls(h.fake.calls)).toBe(0);
      await runners.endRound?.();
    } finally {
      await run.dispose();
    }
  });
});

describe("the worker's log says what the test services did", () => {
  it("names the emulator's image (by repository and short digest), its engine release, region and services, and that it was healthy: fixed fields, nothing secret", async () => {
    const h = await harness();
    const run = await h.start(NOTES_PLAN());
    try {
      const runners = run.checkRunners(noRunners);
      await runners.freshServices?.(SIGNAL);
      await runners.endRound?.();
    } finally {
      await run.dispose();
    }
    const starts = h.logs.filter((entry) => entry["event"] === "test-services.start");
    const healthy = h.logs.filter((entry) => entry["event"] === "test-services.healthy");
    expect(starts.map((entry) => entry["phase"])).toEqual(["working", "round"]);
    expect(healthy.map((entry) => entry["phase"])).toEqual(["working", "round"]);
    const helper = (starts[1]!["helpers"] as Array<Record<string, unknown>>)[0]!;
    expect(helper).toMatchObject({ family: "local-aws" });
    expect(String(helper["image"])).toMatch(/^svc\/[a-z0-9._-]+@sha256:[a-f0-9]{12}$/u);
    expect(helper["aws"]).toMatchObject({ region: "us-east-1" });
    expect((helper["aws"] as { services: string[] }).services.sort()).toEqual(["dynamodb", "s3", "sqs"]);
    expect(typeof healthy[1]!["ms"]).toBe("number");
    expect((healthy[1]!["helpers"] as string[]).length).toBeGreaterThan(0);
    // No credential, token, registry host, address or path reaches the log.
    const text = JSON.stringify([...starts, ...healthy]);
    expect(text).not.toMatch(/dkr\.ecr|password|token|secret|\/mnt\/|\/tmp\//iu);
    expect(AWS_EMULATOR_ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
  });

  it("says why a usage record could not be saved: the callback's own code, never its message", async () => {
    const h = await harness(async () => { throw agentXError("CALLBACK_FORBIDDEN", "this artifact was already saved and cannot be replaced with detail that must not be logged"); });
    const run = await h.start(NOTES_PLAN());
    try {
      const runners = run.checkRunners(noRunners);
      await runners.freshServices?.(SIGNAL);
      await runners.endRound?.();
    } finally {
      await run.dispose();
    }
    const failed = h.logs.filter((entry) => entry["event"] === "test-services.usage.save.failed");
    expect(failed).toEqual([{ event: "test-services.usage.save.failed", reason: "CALLBACK_FORBIDDEN" }]);
    expect(JSON.stringify(failed)).not.toContain("detail that must not be logged");
    // An error with no code of its own says "unknown".
    const other = await harness(async () => { throw new Error("socket hang up 10.0.0.1"); });
    const run2 = await other.start(NOTES_PLAN());
    try {
      const runners = run2.checkRunners(noRunners);
      await runners.freshServices?.(SIGNAL);
      await runners.endRound?.();
    } finally {
      await run2.dispose();
    }
    expect(other.logs.filter((entry) => entry["event"] === "test-services.usage.save.failed")).toEqual([{ event: "test-services.usage.save.failed", reason: "unknown" }]);
  });
});
