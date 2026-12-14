// EMULATOR INTEGRATION 1213 (beta smoke, fx-aws-small): an AWS project's Setup page never said whether Rovara local AWS is available. The project's test environment answer now carries `localAws`: whether this install can start
// the emulator, the engine release when the catalog says which one, the AWS services the project's own files showed (the profile Get ready saved) that it serves, and the one line the page shows.
import { describe, expect, it } from "vitest";
import { UnitProfileSchema, hostedStarterEntries, type OrgId, type ProjectProfile } from "@agentx/contracts";
import { DEPENDENCY_DETECTOR_NAMES, readUnitServices, runDetectors, type RepositoryReader } from "@agentx/environment";
import { hostedServiceCatalog } from "../../packages/broker/src/aws/hosted-test-services.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { localAwsViewOf, testEnvironmentView } from "../../packages/broker/src/core/test-env/local-view.js";
import { BENCH_ORG, bench } from "../support/test-env-bench.js";

const ORG: OrgId = BENCH_ORG;
const PROJECT = "service";
const EMULATOR_DIGEST = "e".repeat(64);
const ON = { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "1" };
const readerOf = (files: Record<string, string>): RepositoryReader => ({ paths: Object.keys(files), read: async (path) => files[path] });
const servicesOf = async (files: Record<string, string>) => (await readUnitServices(readerOf(files), await runDetectors(readerOf(files), ".", { only: [...DEPENDENCY_DETECTOR_NAMES] })))!;
const AWS_FILES = { "app/store.py": 'import boto3\ns3 = boto3.client("s3")\ntable = boto3.resource("dynamodb")\nqueue = boto3.client("sqs")\n', "requirements.txt": "boto3\n" };
const NO_AWS_FILES = { "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" };

async function world(options: { env?: NodeJS.ProcessEnv; catalog?: boolean; files?: Record<string, string> } = {}) {
  const catalog = options.catalog === false ? undefined : await hostedServiceCatalog({}, hostedStarterEntries(EMULATOR_DIGEST))!();
  const h = await bench({ project: PROJECT, env: options.env ?? ON, ...(catalog === undefined ? {} : { serviceCatalog: async () => catalog }) });
  if (options.files !== undefined) {
    const profile: ProjectProfile = { projectId: PROJECT, version: 1, updatedAt: "2026-12-13T10:00:00Z", units: [UnitProfileSchema.parse({ path: ".", language: ["javascript"], services: await servicesOf(options.files) })] };
    expect(await writeProjectProfile(h.store, ORG, PROJECT, profile, undefined)).toBe(true);
  }
  return h;
}

describe("the Setup page's local AWS line", () => {
  it("an AWS project on an install that can start the emulator: available, with the services the project's files showed", async () => {
    const h = await world({ files: AWS_FILES });
    const view = await localAwsViewOf(h.deps, ORG, PROJECT);
    expect(view.state).toBe("available");
    expect([...view.services].sort()).toEqual(["dynamodb", "s3", "sqs"]);
    expect(view.notServed).toEqual([]);
    expect(view.words).toContain("Rovara local AWS");
    expect(view.words).toContain("is available");
    expect(view.words).toContain("no AWS account");
    for (const name of ["S3", "DynamoDB", "SQS"]) expect(view.words).toContain(name);
    // It is on the answer the Setup page reads.
    expect((await testEnvironmentView(h.deps, ORG, PROJECT)).localAws).toEqual(view);
  });

  it("a project with no AWS services: available, and the line says the files show none", async () => {
    const h = await world({ files: NO_AWS_FILES });
    const view = await localAwsViewOf(h.deps, ORG, PROJECT);
    expect(view).toMatchObject({ state: "available", services: [], notServed: [] });
    expect(view.words).toContain("show no AWS services");
  });

  it("a project whose Get ready has not read its files yet: available, no services named", async () => {
    const h = await world();
    expect((await localAwsViewOf(h.deps, ORG, PROJECT))).toMatchObject({ state: "available", services: [] });
  });

  it("not available, in fixed words: test services switched off, an install whose workers cannot run them, or no emulator in the service list", async () => {
    const off = await world({ env: { ROVARA_TEST_ENVIRONMENT: "1", ROVARA_TEST_SERVICES: "0" }, files: AWS_FILES });
    expect(await localAwsViewOf(off.deps, ORG, PROJECT)).toMatchObject({ state: "not_available", services: [], words: "Rovara local AWS is not available: test services are switched off on this install." });
    const workers = await world({ env: { ...ON, ROVARA_TEST_SERVICES_UNAVAILABLE: "workers" }, files: AWS_FILES });
    const unavailable = await localAwsViewOf(workers.deps, ORG, PROJECT);
    expect(unavailable.state).toBe("not_available");
    expect(unavailable.words).toBe("Rovara local AWS is not available here: this install's workers cannot start them yet.");
    const noCatalog = await world({ catalog: false, files: AWS_FILES });
    expect(await localAwsViewOf(noCatalog.deps, ORG, PROJECT)).toMatchObject({ state: "not_available", words: "Rovara local AWS is not available: this install's service list does not carry it." });
    // The services the project needs are still named, so the page can say what is missing.
    expect([...(await localAwsViewOf(noCatalog.deps, ORG, PROJECT)).notServed].sort()).toEqual(["dynamodb", "s3", "sqs"]);
  });
});
