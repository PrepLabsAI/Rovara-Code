// AUTO-SERVICES, the starting half: a task's checks get the project's databases and AWS services from what its own files say (the profile, or a read at the start for a task with no setup), with no approval step, pinned from the
// signed catalog exactly as an approved environment's are, and a migration command that runs after the services are up.
import { describe, expect, it } from "vitest";
import { UnitProfileSchema, projectPk, type OrgId, type ProjectCommand, type ProjectProfile, type UnitServices } from "@agentx/contracts";
import { DEPENDENCY_DETECTOR_NAMES, readUnitServices, runDetectors, type RepositoryReader } from "@agentx/environment";
import { emptyDetection } from "@agentx/environment/env-detect/types";
import { createTaskTestEnvironment } from "../../packages/broker/src/core/test-env/seam.js";
import { readAutoServices, type DetectAtStart } from "../../packages/broker/src/core/test-env/auto-services.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { pinnedCatalog, verifiedCatalog } from "../support/catalog-pinning.js";
import { BENCH_ORG, bench } from "../support/test-env-bench.js";
import { projectStore } from "../support/test-env-world.js";

const ORG: OrgId = BENCH_ORG;
const PROJECT = "service";
const ON = { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "1" };
const readiness: ProjectCommand[] = [{ cwd: "service", executable: "pytest", args: ["-q"], timeoutSeconds: 600 }];
const DEFINITION = { repositories: [{ name: "service", url: "https://example.test/service.git", path: "service", defaultBranch: "main" }] };

const readerOf = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: async (path) => files[path] });
const servicesOf = async (files: Record<string, string>): Promise<UnitServices> => {
  const reader = readerOf(files);
  return readUnitServices(reader, await runDetectors(reader, ".", { only: [...DEPENDENCY_DETECTOR_NAMES] }))!;
};
const DB_FILES = { "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n", ".env.example": "DATABASE_URL=postgresql://app:app@localhost:5432/app\n", "alembic.ini": "[alembic]\n", "requirements.txt": "pytest\nalembic\npsycopg2-binary\n" };
const NO_DB_FILES = { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" };

async function world(options: { env?: NodeJS.ProcessEnv; catalog?: boolean; profile?: UnitServices | "none"; detect?: DetectAtStart; devcontainer?: boolean } = {}) {
  const catalog = options.catalog === false ? undefined : verifiedCatalog(pinnedCatalog());
  const h = await bench({ project: PROJECT, env: options.env ?? ON, ...(catalog === undefined ? {} : { serviceCatalog: async () => catalog }), ...(options.devcontainer === undefined ? {} : { devcontainer: options.devcontainer }) });
  if (options.profile !== undefined && options.profile !== "none") {
    const profile: ProjectProfile = { projectId: PROJECT, version: 1, updatedAt: "2026-12-12T10:00:00Z", units: [UnitProfileSchema.parse({ path: ".", language: ["python"], services: options.profile })] };
    expect(await writeProjectProfile(h.store, ORG, PROJECT, profile, undefined)).toBe(true);
  }
  const seam = createTaskTestEnvironment(h.deps, { orgId: ORG, ...(options.detect === undefined ? {} : { detectAtStart: options.detect }) });
  const start = await seam.forStart({ project: PROJECT, taskId: "t1", definition: DEFINITION });
  if (start.extra !== undefined) await h.store.transact(start.extra);
  return { h, seam, start, plan: async (mode: "IMPLEMENT" | "CHECKS" = "CHECKS") => (await seam.stepPlan({ project: PROJECT, taskId: "t1", mode, ...(mode === "CHECKS" ? { readiness } : {}) }))?.plan };
}

describe("a compose-with-postgres project", () => {
  it("its profile carries postgres, and its checks start it with DATABASE_URL pointed at the started service, no person step", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES) });
    expect(w.start.extra).toHaveLength(1);
    const plan = (await w.plan())!;
    const postgres = plan.dependencies!.find((dependency) => dependency.family === "postgres")!;
    expect(postgres).toMatchObject({ backing: "local", reset: "fresh_per_round" });
    // Pinned from the signed catalog by digest, as an approved environment's dependency is.
    expect(postgres.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(postgres.connect.map((entry) => entry.name)).toContain("DATABASE_URL");
    // The plan holds a TEMPLATE; the generated password never rides in it, and the worker registers it for redaction.
    const url = postgres.connect.find((entry) => entry.name === "DATABASE_URL")!.template;
    expect(url).toContain("{password}");
    expect(JSON.stringify(plan)).not.toMatch(/app:app/u);
    // The run's own commands are its checks, run in full, with no narrowing.
    expect(plan.selection.method).toBe("full");
    expect(plan.checks).toEqual([{ id: "check-1", kind: "other" }]);
  });

  it("the migration command runs as the database's seed, after the service starts and before the checks, in the unit's own folder", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES) });
    const postgres = (await w.plan())!.dependencies!.find((dependency) => dependency.family === "postgres")!;
    expect(postgres.seeds).toEqual([{ command: { cwd: "service", executable: ".venv/bin/alembic", args: ["upgrade", "head"], timeoutSeconds: 600 } }]);    // Owner decision 2026-12-13: no approval for it, but it is recorded with the task so what ran before the checks is visible.
    expect((await readAutoServices(w.h.deps, ORG, PROJECT, "t1"))?.migrate).toEqual({ cwd: "service", line: ".venv/bin/alembic upgrade head", file: "service/alembic.ini" });
  });

  it("a coding step gets the same services, so the agent can run the tests while it works, but not the migration command", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES) });
    const dependencies = (await w.plan("IMPLEMENT"))?.dependencies;
    expect(dependencies?.map((dependency) => dependency.family)).toEqual(["postgres"]);
    // The derived migration runs only in a sealed round: the coding step's working sandbox (the agent's, with its network) never runs it.
    expect(dependencies?.flatMap((dependency) => dependency.seeds)).toEqual([]);
  });
});

describe("a project that needs no database", () => {
  it("keeps nothing, and its checks go out exactly as they did", async () => {
    const w = await world({ profile: await servicesOf(NO_DB_FILES) });
    expect(w.start.extra).toBeUndefined();
    expect(await w.plan()).toBeUndefined();
    expect(await w.plan("IMPLEMENT")).toBeUndefined();
  });
});

describe("a task that starts without setup", () => {
  it("reads the repository's files at the start when the profile has no read of them, and starts what they name", async () => {
    let asked = 0;
    const detect: DetectAtStart = async () => { asked += 1; return [{ path: "service", services: await servicesOf(DB_FILES) }]; };
    const w = await world({ profile: "none", detect });
    expect(asked).toBe(1);
    expect((await readAutoServices(w.h.deps, ORG, PROJECT, "t1"))?.source).toBe("checkout");
    expect((await w.plan())?.dependencies?.map((dependency) => dependency.family)).toEqual(["postgres"]);
  });

  it("does not read the repository again when the profile already has the read (even one that found nothing)", async () => {
    let asked = 0;
    const detect: DetectAtStart = async () => { asked += 1; return []; };
    await world({ profile: await servicesOf(NO_DB_FILES), detect });
    expect(asked).toBe(0);
  });

  it("a host that cannot be read leaves the task as it was", async () => {
    const w = await world({ profile: "none", detect: async () => [] });
    expect(w.start.extra).toBeUndefined();
    expect(await w.plan()).toBeUndefined();
  });
});

describe("the AWS emulator starts by itself too", () => {
  it("a project that uses S3 and DynamoDB gets Rovara local AWS, one helper for both, pinned from the catalog", async () => {
    const w = await world({ profile: await servicesOf({ "app/store.py": 'import boto3\ns3 = boto3.client("s3")\ntable = boto3.resource("dynamodb")\n', "requirements.txt": "boto3\n" }) });
    const plan = (await w.plan())!;
    expect(plan.dependencies?.map((dependency) => dependency.family).sort()).toEqual(["aws:dynamodb", "aws:s3"]);
    expect(new Set(plan.dependencies!.map((dependency) => dependency.backing))).toEqual(new Set(["emulated"]));
    expect(new Set(plan.dependencies!.map((dependency) => dependency.digest)).size).toBe(1);
  });
});

describe("what stays the person's", () => {
  it("nothing is derived when test services are off, or the host cannot run them", async () => {
    const files = await servicesOf(DB_FILES);
    expect((await world({ profile: files, env: { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "0" } })).start.extra).toBeUndefined();
    expect((await world({ profile: files, env: { ...ON, ROVARA_TEST_SERVICES_UNAVAILABLE: "workers" } })).start.extra).toBeUndefined();
  });

  it("without a signed catalog the services cannot be pinned: the step goes out as it would have, and the record says so", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES), catalog: false });
    expect(await w.plan()).toBeUndefined();
    expect((await readAutoServices(w.h.deps, ORG, PROJECT, "t1"))?.notes.join(" ")).toMatch(/image list could not be read/u);
  });

  it("a dev container is not combined with test services: the step goes out as it would have", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES), devcontainer: true });
    expect(await w.plan()).toBeUndefined();
  });

  it("a service only a driver names is not started on that alone, and the profile's note says so", async () => {
    const services = readUnitServices(readerOf({}), { ...emptyDetection(), dependencies: [{ family: "postgres", kind: "database", evidence: [{ path: "requirements.txt", line: 2 }], strength: "mentioned", hints: {} }] })!;
    const w = await world({ profile: services });
    expect(await w.plan()).toBeUndefined();
    expect(services.notes.join(" ")).toMatch(/does not start it/u);
  });

  it("a fake is never made here: it needs an approved fixture set, which only an approved environment names", async () => {
    const w = await world({ profile: await servicesOf({ "app/client.py": 'import requests\nrequests.get("https://api.partner-example.com/v1/items")\n', ".env.example": "PARTNER_URL=https://api.partner-example.com\n" }) });
    expect(((await w.plan())?.dependencies ?? []).some((dependency) => dependency.backing === "fake")).toBe(false);
  });
});

describe("the profile's own shape", () => {
  it("a profile written before services existed still reads, with no services", () => {
    expect(UnitProfileSchema.parse({ path: ".", language: [] }).services).toBeUndefined();
  });
  it("is stored under the project, per task", async () => {
    const w = await world({ profile: await servicesOf(DB_FILES) });
    expect(await w.h.store.get({ pk: projectPk(ORG, PROJECT), sk: "TESTENV#AUTO#t1" })).toMatchObject({ entityType: "TEST_ENV_AUTO", source: "profile" });
  });
});
void projectStore;
