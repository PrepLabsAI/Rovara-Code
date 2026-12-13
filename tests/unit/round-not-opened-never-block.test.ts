// NEVER-BLOCK, beta 12-13 (E-4): a task whose plan had "Test services: Postgres" stopped at Proof with "Rovara couldn't run the selected checks" because the sealed round could not open (the sealed sandbox refused its own
// arguments on a machine with a tool store). A round Rovara or the machine could not open must read "couldn't run" per check, with the reason, and never stop the whole step. A start the project's own files can cause keeps its old reading.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckEntrySchema, TestEnvironmentBodySchema, agentXError, type CheckEntry, type ProjectCommand, type ServiceCatalog, type TaskDependencyPlan } from "@agentx/contracts";
import { reportsOnlyUnstartedServices, verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { taskDependencyPlansOf } from "../../packages/broker/src/core/test-env/dependency-plan.js";
import { forgetWorkerStartSweeps } from "../../packages/worker/src/service-runner.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { startTestServicesRun, withRoundNotOpened, type SealedRoundPorts, type TestServicesConfig } from "../../packages/worker/src/test-services-run.js";
import { fakeServicesDocker } from "../support/fake-services-docker.js";
import { pinnedCatalog, verifiedCatalog } from "../support/catalog-pinning.js";
import { randomUUID } from "node:crypto";
import { WORKFLOW_BLOCK_REASONS, change, createCandidateManifest } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const IMAGE = `registry.example.test/agentx/worker@sha256:${"b".repeat(64)}`;
const REGISTRY = "123456789012.dkr.ecr.us-west-2.amazonaws.com";
const OPERATION = "77777777-7777-4777-8777-777777777777";
const cmd = (executable: string, args: string[] = []): ProjectCommand => ({ cwd: "service", executable, args, timeoutSeconds: 600 });

const roots: string[] = [];
beforeEach(() => forgetWorkerStartSweeps());
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

const postgres = {
  id: "postgres", name: "Postgres", kind: "database", family: "postgres", found: [{ path: "docker-compose.yml", line: 3 }], usedBy: ["integration"], backing: { kind: "local", catalogId: "postgres@16", config: { database: "app", user: "app" } },
  connect: { env: [{ name: "DATABASE_URL", template: "postgres://{user}:{password}@{host}:{port}/{db}" }], hostAliases: ["postgres"] }, seeds: [], reset: "fresh_per_round",
};
const body = TestEnvironmentBodySchema.parse({
  tier: "sandbox", repos: [{ repositoryId: "service", setupCommands: [], checks: [{ id: "unit", label: "Unit tests", command: cmd("pytest", ["-q"]), kind: "test" }] }],
  roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, nightly: { enabled: false, cronUtc: "0 6 * * *", branch: "main" }, services: [],
  data: { seeds: [], generator: "faker_seeded", seed: 1 }, accounts: [], prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false }, dependencies: [postgres],
});
const catalog: ServiceCatalog = pinnedCatalog();
const planned = (initFiles?: string[]): TaskDependencyPlan[] => {
  const withInit = initFiles === undefined ? body : TestEnvironmentBodySchema.parse({ ...body, dependencies: [{ ...postgres, backing: { ...postgres.backing, config: { ...postgres.backing.config, initFiles } } }] });
  const result = taskDependencyPlansOf({ body: withInit, catalog: verifiedCatalog(catalog), edition: "public" });
  if (!result.ok) throw new Error(result.reason);
  return result.dependencies;
};

/** A sealed round that cannot open: the check sandbox refuses its own arguments, as it did on beta. */
const refusingSealed: SealedRoundPorts = {
  withSealedCheckRound: () => Promise.reject(agentXError("CONFIG_INVALID", "the sealed check sandbox's arguments are unsound: does not hold exactly the workspace, resolv.conf and hosts mounts")),
  buildServiceUsageRecord: (input) => Promise.resolve({ schemaVersion: 1, dependencies: input.planned.map((id) => ({ id, started: false, healthy: false, startMs: 0, resetCount: 0 })), unknownCalls: { domains: [], otherCount: 0 } }),
};

async function start(options: { initFiles?: string[]; helpersExit?: () => boolean } = {}) {
  const fake = fakeServicesDocker(options.helpersExit === undefined ? {} : { stateOf: () => (options.helpersExit!() ? "exited" : "running") });
  const root = await temp("rsv-workspace-");
  await mkdir(join(root, "app", "db"), { recursive: true });
  await writeFile(join(root, "app", "db", "init.sql"), "create table t (id int);\n");
  const runParent = await temp("rsv-runs-");
  const config: TestServicesConfig = {
    docker: fake.docker, registry: REGISTRY, catalogEnv: "staging", edition: "public", probeImage: IMAGE, guardImage: IMAGE, maxMemMiB: 3072, runDirectoryParent: runParent,
    catalog: () => Promise.resolve(catalog), sealedRound: refusingSealed, sleep: () => Promise.resolve(), log: () => undefined,
  };
  const sandbox = new TaskSandbox({ rootPath: root, taskId: OPERATION, docker: fake.docker, image: IMAGE, log: () => undefined });
  await sandbox.start();
  return startTestServicesRun(config, { dependencies: planned(options.initFiles), hasDevcontainer: false, operationId: OPERATION, rootPath: root, repositoryPaths: [join(root, "app")], sandbox });
}

const entry = (over: Partial<CheckEntry> = {}): CheckEntry => ({ id: "readiness:0", label: "pytest -q", source: "project", before: "unknown", after: "not_run", class: "not_rerun", output: "Rovara did not run this check.", durationMs: 0, ...over });
const stub = { runProjectCommand: () => Promise.reject(new Error("no")), runAgentCommand: () => Promise.reject(new Error("no")) };

describe("a round that could not open marks the unrun checks with what could not start", () => {
  it("a sealed round that refuses to open leaves the unrun checks marked (names and a fixed sentence), and the entries still parse", async () => {
    const run = await start();
    try {
      const runners = run.checkRunners(stub);
      await expect(runners.freshServices?.(new AbortController().signal)).rejects.toThrow(/could not be started/u);
      const marked = runners.markEntries!([entry({ id: "a" }), entry({ id: "b", after: "passed", class: "passing", exitCode: 0 })]);
      expect(marked[0]!.servicesNotStarted).toEqual({ names: ["Postgres"], reason: "The test services could not be started" });
      expect(marked[1]).not.toHaveProperty("servicesNotStarted");
      for (const item of marked) expect(CheckEntrySchema.safeParse(item).success).toBe(true);
    } finally {
      await run.dispose();
    }
  });

  it("a round stopped by the signal is a stop, not a service that could not start: nothing is marked", async () => {
    const run = await start();
    try {
      const runners = run.checkRunners(stub);
      const stopped = new AbortController();
      stopped.abort();
      await runners.freshServices?.(stopped.signal).catch(() => undefined);
      expect(runners.markEntries!([entry()])[0]).not.toHaveProperty("servicesNotStarted");
    } finally {
      await run.dispose();
    }
  });

  // A helper that holds init SQL from the candidate tree runs it as it starts and exits on an error in it: the change may have broken it, so a round whose helper did not become healthy then keeps the old reading (a stop).
  it("a helper with the project's init SQL that does not become healthy is not marked; the same helper without init SQL is", async () => {
    for (const [initFiles, marked] of [[["app/db/init.sql"], false], [undefined, true]] as const) {
      let exits = false;
      const run = await start({ ...(initFiles === undefined ? {} : { initFiles: [...initFiles] }), helpersExit: () => exits });
      try {
        exits = true;
        const runners = run.checkRunners(stub);
        await expect(runners.freshServices?.(new AbortController().signal)).rejects.toThrow(/did not become healthy/u);
        expect(runners.markEntries!([entry()])[0]!.servicesNotStarted !== undefined).toBe(marked);
      } finally {
        await run.dispose();
      }
    }
  });

  it("only unrun entries are marked, and nothing is marked when nothing was skipped", () => {
    const skipped = { names: ["Postgres", "Postgres"], reason: "The test services could not be started" };
    const marked = withRoundNotOpened([entry(), entry({ after: "failed", class: "failing_no_before", exitCode: 1 })], skipped);
    expect(marked.map((item) => item.servicesNotStarted !== undefined)).toEqual([true, false]);
    expect(marked[0]!.servicesNotStarted!.names).toEqual(["Postgres"]);
    const plain = [entry()];
    expect(withRoundNotOpened(plain, undefined)).toBe(plain);
  });
});

describe("the broker reads the unrun, marked checks as 'couldn't run' with the reason, and the step goes on", () => {
  const check = { id: "readiness:0", command: { executable: "pytest", args: ["-q"], cwd: "service" } };
  const SKIPPED = { names: ["Postgres"], reason: "The test services could not be started" };

  it("an unrun check with the worker's mark is a failed-and-broken result with the reason (cleared by the plan's rule, so no stop)", () => {
    const [result] = verificationResultsOf([check], [entry({ servicesNotStarted: SKIPPED })]);
    expect(result).toMatchObject({ checkId: "readiness:0", status: "FAILED", broken: true, reason: "needs Postgres, which Rovara couldn't start: The test services could not be started" });
  });

  it("an unrun check with no mark stays unknown (it stops the step, as before)", () => {
    expect(verificationResultsOf([check], [entry()])[0]).toMatchObject({ status: "UNKNOWN" });
  });

  it("the report is only unstarted services when every entry is unrun and marked", () => {
    expect(reportsOnlyUnstartedServices([entry({ servicesNotStarted: SKIPPED }), entry({ id: "b", servicesNotStarted: SKIPPED })])).toBe(true);
    expect(reportsOnlyUnstartedServices([entry({ servicesNotStarted: SKIPPED }), entry({ id: "b" })])).toBe(false);
    expect(reportsOnlyUnstartedServices([entry({ servicesNotStarted: SKIPPED, after: "failed", class: "failing_no_before" })])).toBe(false);
    expect(reportsOnlyUnstartedServices([])).toBe(false);
  });
});

describe("the build step with a report whose every check is unrun and marked (recordBuilt)", () => {
  const command = { cwd: "repo/demo", executable: "pytest", args: ["-q"], timeoutSeconds: 60 };
  const SKIPPED = { names: ["Postgres"], reason: "The test services could not be started" };
  async function built(checks: CheckEntry[]) {
    const h = createHarness(); await h.registerProject();
    const begun = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a column", workflow: true, workflowPath: "QUICK" });
    const task = (await readTask(h.deps, begun.task.taskId))!;
    const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
    const revision = task.workflow!.revision + 1;
    task.workflow = { ...task.workflow!, revision, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
      checkPolicy: { required: [{ id: "required-1", label: "Tests", command }], optional: [], proposed: [], selectedOptionalIds: [] } } as never;
    await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
    const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
    const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: revision,
      companyId: h.deps.companyId, workspaceId: task.workspaceId, dispatch: { kind: "task", projectRevision: 1, payload: { readiness: [command] } } } as unknown as OperationRecord;
    const report = { status: "not_verified", notVerifiedReason: "error", source: "project", preambleVersion: "v1", preambleSha256: "a".repeat(64), extraTry: "not_needed", agentClaim: "none", checks };
    await recordBuilt(h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "built", result: { checks: report, workflowCandidateRepositories: candidate.repositories, workflowCheckCandidateRepositories: candidate.repositories } } } as never);
    return (await readTask(h.deps, task.taskId))!.workflow!;
  }

  it("goes on, each check reading couldn't run with the reason; the same report without the mark stops the step as a runner failure", async () => {
    const marked = await built([entry({ servicesNotStarted: SKIPPED })]);
    expect(marked.blockReason).not.toBe(WORKFLOW_BLOCK_REASONS.checkRunnerFailed);
    expect(marked.verification).toMatchObject({ results: [{ checkId: "required-1", status: "FAILED", broken: true, reason: "needs Postgres, which Rovara couldn't start: The test services could not be started" }] });
    const unmarked = await built([entry()]);
    expect(unmarked).toMatchObject({ state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.checkRunnerFailed });
  });
});
