// GET READY LOCAL AWS (12-13), the broker side: at Get ready start the services plan of each repository whose own files show AWS services is pinned by digest from the install's catalog (hosted: the owner starter list) and kept on the run (only Rovara local AWS, per repository);
// a project that needs none has no plan and its run is exactly what it was. The plan goes on the setup invocation only to a worker that lists the feature (tests/contract/ec2-dispatch.test.ts), and the row keeps the usage record.
import { describe, expect, it } from "vitest";
import { ENVIRONMENT_RUN_TEST_SERVICES_FEATURE, SetupAgentWireSchema, TestServicesUsageRecordSchema, UnitProfileSchema, WORKER_INVOCATION_FEATURES, type OrgId, type ProjectProfile, type UnitServices } from "@agentx/contracts";
import { DEPENDENCY_DETECTOR_NAMES, readUnitServices, runDetectors, type RepositoryReader } from "@agentx/environment";
import { createTaskTestEnvironment } from "../../packages/broker/src/core/test-env/seam.js";
import { hostedServiceCatalog } from "../../packages/broker/src/aws/hosted-test-services.js";
import { HOSTED_AWS_EMULATOR_DIGEST, hostedStarterEntries, ownerCatalogOf, ownerStarterEntries } from "@agentx/contracts";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { readServicesPlan } from "../../packages/worker/src/environment-run-services-port.js";
import { startEnvironmentSession } from "../../packages/broker/src/core/environment/session.js";
import { setupAgentWireOf } from "../../packages/broker/src/core/environment/run-state.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { environmentRepoRowKey } from "../../packages/broker/src/core/environment/keys.js";
import { BENCH_ORG, bench } from "../support/test-env-bench.js";
import { COMMIT_API, ORG, PROJECT, REQUEST, report, world as sessionWorld } from "../support/environment-session-world.js";

const TEST_ORG: OrgId = BENCH_ORG;
const SERVICE = "service";
const ON = { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "1" };
const readerOf = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: async (path) => files[path] });
const servicesOf = async (files: Record<string, string>): Promise<UnitServices> => {
  const reader = readerOf(files);
  return (await readUnitServices(reader, await runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] })))!;
};
const AWS_FILES = { "app/store.py": 'import boto3\ns3 = boto3.client("s3")\ntable = boto3.resource("dynamodb")\n', "requirements.txt": "boto3\n" };
const DB_FILES = { "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n", ".env.example": "DATABASE_URL=postgresql://app:app@localhost:5432/app\n", "alembic.ini": "[alembic]\n", "alembic/env.py": "import os\nurl = os.environ[\"DATABASE_URL\"]\n", "requirements.txt": "pytest\nalembic\npsycopg2-binary\n" };
const NO_FILES = { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" };
const EMULATOR_DIGEST = "e".repeat(64);
const SINGLE = { repositories: [{ name: SERVICE, url: "https://example.test/service.git", path: "service", defaultBranch: "main" }] };
const TWO = { repositories: [{ name: "api", url: "https://example.test/api.git", path: "repo/api" }, { name: "web", url: "https://example.test/web.git", path: "repo/web" }] };

async function seamWorld(options: { env?: NodeJS.ProcessEnv; catalog?: "hosted+emulator" | "databases-only" | "none"; profileUnits?: Array<{ path: string; files: Record<string, string> }>; detect?: () => Promise<Array<{ path: string; services: UnitServices }>>; devcontainer?: boolean } = {}) {
  const catalog = options.catalog === "none" ? undefined : options.catalog === "databases-only" ? ownerCatalogOf(ownerStarterEntries()) : await hostedServiceCatalog({}, hostedStarterEntries(EMULATOR_DIGEST))!();
  const h = await bench({ project: SERVICE, env: options.env ?? ON, ...(catalog === undefined ? {} : { serviceCatalog: async () => catalog }), ...(options.devcontainer === undefined ? {} : { devcontainer: options.devcontainer }) });
  if (options.profileUnits !== undefined) {
    const units = await Promise.all(options.profileUnits.map(async (unit) => UnitProfileSchema.parse({ path: unit.path, language: ["python"], services: await servicesOf(unit.files) })));
    const profile: ProjectProfile = { projectId: SERVICE, version: 1, updatedAt: "2026-12-12T10:00:00Z", units };
    expect(await writeProjectProfile(h.store, TEST_ORG, SERVICE, profile, undefined)).toBe(true);
  }
  const seam = createTaskTestEnvironment(h.deps, { orgId: TEST_ORG, ...(options.detect === undefined ? {} : { detectAtStart: options.detect }) });
  return { h, seam };
}

describe("the services plan pinned at Get ready start", () => {
  it("an AWS project's repository gets Rovara local AWS, pinned from the catalog by digest, for the services its files show; nothing else, and no migration command", async () => {
    const w = await seamWorld({ profileUnits: [{ path: ".", files: { ...AWS_FILES, ...DB_FILES } }] });
    const plan = await w.seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] });
    expect(plan).toHaveLength(1);
    expect(plan![0]!.repo).toBe(SERVICE);
    const dependencies = plan![0]!.dependencies;
    expect(dependencies.map((dependency) => dependency.family).sort()).toEqual(["aws:dynamodb", "aws:s3"]);
    expect(new Set(dependencies.map((dependency) => dependency.backing))).toEqual(new Set(["emulated"]));
    expect(dependencies.every((dependency) => /^[a-f0-9]{64}$/u.test(dependency.digest ?? ""))).toBe(true);
    // The repository also shows postgres and a migration: a Get ready run starts neither.
    expect(dependencies.flatMap((dependency) => dependency.seeds)).toEqual([]);
    expect(JSON.stringify(plan)).not.toMatch(/postgres|alembic/u);
    // What the broker pins is what the worker reads again, strictly (the wire only bounds its shape); a plan that does not read is no plan.
    expect(readServicesPlan(plan)).toEqual(plan);
    expect(readServicesPlan([{ repo: SERVICE, dependencies: [{ id: "aws-s3" }] }])).toBeUndefined();
    expect(readServicesPlan([{ repo: SERVICE, dependencies: dependencies.map((dependency) => ({ ...dependency, surprise: true })) }])).toBeUndefined();
    expect(readServicesPlan(undefined)).toBeUndefined();
  });

  it("with the hosted install's own catalog (the owner starter list compiled into the release) the plan pins HOSTED_AWS_EMULATOR_DIGEST from the install's private registry, never a tag: the same source a task's plan uses", async () => {
    const catalog = await hostedServiceCatalog(ON)!();
    const h = await bench({ project: SERVICE, env: ON, serviceCatalog: async () => catalog });
    const units = [UnitProfileSchema.parse({ path: ".", language: ["python"], services: await servicesOf(AWS_FILES) })];
    expect(await writeProjectProfile(h.store, TEST_ORG, SERVICE, { projectId: SERVICE, version: 1, updatedAt: "2026-12-12T10:00:00Z", units }, undefined)).toBe(true);
    const plan = await createTaskTestEnvironment(h.deps, { orgId: TEST_ORG }).getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] });
    expect(HOSTED_AWS_EMULATOR_DIGEST).toMatch(/^[a-f0-9]{64}$/u);
    const dependencies = plan![0]!.dependencies;
    expect(dependencies.length).toBeGreaterThan(0);
    for (const dependency of dependencies) {
      expect(dependency.digest).toBe(HOSTED_AWS_EMULATOR_DIGEST);
      expect(dependency.repository).toMatch(/^svc\//u);
      expect(JSON.stringify(dependency)).not.toMatch(/:latest|docker\.io|ghcr\.io|public\.ecr\.aws/u);
    }
  });

  it("a project that needs no AWS has no plan: a database-only project, a project with no services, an install with test services off, no catalog, a dev container", async () => {
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: DB_FILES }] })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: NO_FILES }] })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: AWS_FILES }], env: { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "0" } })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: AWS_FILES }], catalog: "none" })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: AWS_FILES }], catalog: "databases-only" })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(await (await seamWorld({ profileUnits: [{ path: ".", files: AWS_FILES }], devcontainer: true })).seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
  });

  it("in a project of two repositories only the one whose files show AWS has an entry, and only a repository the run covers", async () => {
    const w = await seamWorld({ profileUnits: [{ path: "api", files: AWS_FILES }, { path: "web", files: NO_FILES }] });
    expect((await w.seam.getReadyServices!({ project: SERVICE, definition: TWO, repos: ["api", "web"] }))?.map((entry) => entry.repo)).toEqual(["api"]);
    expect(await w.seam.getReadyServices!({ project: SERVICE, definition: TWO, repos: ["web"] })).toBeUndefined();
  });

  it("reads the repository's files now when the profile has no read of them, and not again when it has", async () => {
    let asked = 0;
    const fresh = await seamWorld({ detect: async () => { asked += 1; return [{ path: "service", services: await servicesOf(AWS_FILES) }]; } });
    expect((await fresh.seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] }))?.[0]?.repo).toBe(SERVICE);
    expect(asked).toBe(1);
    let again = 0;
    const known = await seamWorld({ profileUnits: [{ path: ".", files: NO_FILES }], detect: async () => { again += 1; return []; } });
    expect(await known.seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
    expect(again).toBe(0);
  });

  it("never throws: a read that fails is no plan", async () => {
    const w = await seamWorld({ detect: async () => { throw new Error("host down"); } });
    expect(await w.seam.getReadyServices!({ project: SERVICE, definition: SINGLE, repos: [SERVICE] })).toBeUndefined();
  });
});

describe("pressing Get ready", () => {
  const PLAN = [{ repo: "api", dependencies: [{ id: "aws-s3", name: "Rovara local AWS" }] as never }];
  const descriptorOf = async (w: Awaited<ReturnType<typeof sessionWorld>>, taskId: string) => (await w.store.get(taskKey(taskId)))?.["environmentRun"] as { testServices?: unknown; repos: unknown[] };

  it("keeps the plan on the run's descriptor and sends it in the setup wire; a run whose project needs none has no member at all", async () => {
    const w = await sessionWorld();
    const asked: Array<{ repos: readonly string[] }> = [];
    const started = await startEnvironmentSession({ ...w.deps, testServices: async (_project, _definition, repos) => { asked.push({ repos }); return PLAN; } }, PROJECT, { requestId: REQUEST });
    expect(asked).toEqual([{ repos: ["api", "web"] }]);
    const run = await descriptorOf(w, started.started.taskId);
    expect(run.testServices).toEqual(PLAN);
    const wire = setupAgentWireOf({ environmentRun: run } as never);
    expect(wire.environmentRun?.testServices).toEqual(PLAN);
    expect(SetupAgentWireSchema.safeParse(wire).success).toBe(true);
    const none = await sessionWorld();
    const plain = await startEnvironmentSession({ ...none.deps, testServices: async () => undefined }, PROJECT, { requestId: REQUEST });
    const plainRun = await descriptorOf(none, plain.started.taskId);
    expect(plainRun).not.toHaveProperty("testServices");
    expect(setupAgentWireOf({ environmentRun: plainRun } as never).environmentRun).not.toHaveProperty("testServices");
    const without = await sessionWorld();
    const old = await startEnvironmentSession(without.deps, PROJECT, { requestId: REQUEST });
    expect(await descriptorOf(without, old.started.taskId)).toEqual(plainRun);
  });

  it("a plan that cannot be had never fails or delays the start: a throw is no plan", async () => {
    const w = await sessionWorld();
    const started = await startEnvironmentSession({ ...w.deps, testServices: async () => { throw new Error("catalog down"); } }, PROJECT, { requestId: REQUEST });
    expect(started.status).toBe(202);
    expect(await descriptorOf(w, started.started.taskId)).not.toHaveProperty("testServices");
  });

  it("the wire reads the member strictly: a repository and its plan, nothing else", () => {
    const base = { limits: { commands: 40, sameStepTries: 3, wallClockMin: 45, budgetCents: 400, hostAsks: 5 }, environmentRun: { reason: "first", repos: [{ repo: "api", startedFrom: "scan" }] } };
    expect(SetupAgentWireSchema.safeParse({ ...base, environmentRun: { ...base.environmentRun, testServices: [{ repo: "api", dependencies: [{ id: "aws-s3" }] }] } }).success).toBe(true);
    expect(SetupAgentWireSchema.safeParse({ ...base, environmentRun: { ...base.environmentRun, testServices: [{ repo: "api", dependencies: [] }] } }).success).toBe(false);
    expect(SetupAgentWireSchema.safeParse({ ...base, environmentRun: { ...base.environmentRun, testServices: [{ repo: "api", dependencies: [{ id: "x" }], extra: 1 }] } }).success).toBe(false);
    expect(WORKER_INVOCATION_FEATURES).toContain(ENVIRONMENT_RUN_TEST_SERVICES_FEATURE);
  });
});

describe("the row keeps what the services did", () => {
  const USAGE = TestServicesUsageRecordSchema.parse({ schemaVersion: 1, dependencies: [{ id: "aws-s3", started: true, healthy: true, startMs: 900, resetCount: 1 }], unknownCalls: { domains: [], otherCount: 0 } });
  const PLANNED = [{ repo: "api", dependencies: [{ id: "aws-s3", name: "Rovara local AWS" }, { id: "aws-dynamodb", name: "Rovara local AWS" }] as never }];
  const rowOf = async (extra: Record<string, unknown>, plan: typeof PLANNED | null = PLANNED) => {
    const w = await sessionWorld();
    const { started } = await startEnvironmentSession({ ...w.deps, ...(plan === null ? {} : { testServices: async () => plan }) }, PROJECT, { requestId: REQUEST });
    await w.record(started.taskId, report("api", COMMIT_API, extra));
    return (await w.store.get(environmentRepoRowKey({ orgId: ORG, project: PROJECT, taskId: started.taskId }, "api")))?.["row"] as Record<string, unknown>;
  };
  it("stores the usage record as the worker reported it", async () => {
    expect((await rowOf({ testServicesUsage: USAGE }))["testServicesUsage"]).toEqual(USAGE);
  });
  it("a record that does not read is left out and the row is kept; a row with none is the row it was", async () => {
    const bad = await rowOf({ testServicesUsage: { schemaVersion: 1, dependencies: "nope" } });
    expect(bad).not.toHaveProperty("testServicesUsage");
    expect(bad).toMatchObject({ repo: "api", outcome: "ok", verified: true });
    const none = await rowOf({});
    expect(none).not.toHaveProperty("testServicesUsage");
  });
  it("a record is kept only for a repository the run pinned a plan for, naming only that plan's services (a worker cannot claim services the broker never planned)", async () => {
    const unplanned = await rowOf({ testServicesUsage: USAGE }, null);
    expect(unplanned).not.toHaveProperty("testServicesUsage");
    expect(unplanned).toMatchObject({ repo: "api", outcome: "ok", verified: true });
    const otherRepo = await rowOf({ testServicesUsage: USAGE }, [{ repo: "web", dependencies: PLANNED[0]!.dependencies }]);
    expect(otherRepo).not.toHaveProperty("testServicesUsage");
    const forged = TestServicesUsageRecordSchema.parse({ ...USAGE, dependencies: [...USAGE.dependencies, { id: "postgres", started: true, healthy: true, startMs: 10, resetCount: 0 }] });
    expect(await rowOf({ testServicesUsage: forged })).not.toHaveProperty("testServicesUsage");
  });
});
