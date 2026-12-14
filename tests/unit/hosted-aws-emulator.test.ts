// Rovara local AWS on Code's AWS deployment: the emulator image as a hosted STARTER image, copied into the install's registry like a database, planned from the hosted catalog for a project that uses S3, DynamoDB or SQS,
// started by the worker from the copy that arrived, and its variables. Plus the checks' half of "never block a step on a service Rovara could not start": a check that fails for want of one reads "couldn't run" with the reason.
// The shipped state PINS the beta-built image's digest (HOSTED_AWS_EMULATOR_DIGEST, 2026-12-13); the tests that need a digest of their own use a test digest through the same functions a release uses.
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AWS_EMULATOR_ENGINE_VERSION, CheckEntrySchema, checkEmulatorEngine, HOSTED_AWS_EMULATOR_DIGEST, OWNER_LIST_CATALOG_ENV, OWNER_LIST_FAMILIES, OWNER_LIST_REGISTRY, OWNER_STARTER_IMAGES, OwnerListEntrySchema, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, ENVIRONMENT_RUN_TEST_SERVICES_FEATURE,
  TestEnvironmentBodySchema, catalogPrepullList, hostedAwsEmulatorImage, hostedStarterEntries, hostedStarterImages, ownerCatalogOf, ownerImageReferences, ownerImageRequest,
  TEST_SERVICES_AUTO_DERIVED_FEATURE, TEST_SERVICES_PLAN_FEATURE, type CheckEntry, type ProjectCommand, type TaskDependencyPlan, type TestEnvTaskPlan,
} from "@agentx/contracts";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { testServicesAlsoApproving } from "../../packages/broker/src/core/test-env/test-services-group.js";
import type { AutoRecord } from "../../packages/broker/src/core/test-env/auto-services.js";
import { featuresForTestPlan, requiredFeaturesForTestPlan, withoutUnsupportedAutoServices } from "../../packages/broker/src/core/test-env/seam.js";
import { checksExcusedBy, startTaskTestServices } from "../../packages/worker/src/test-services-run.js";
import { mirroredStarterEntries, testServiceMirrorRepositories } from "../../packages/contracts/src/test-service-mirror.js";
import { hostedServiceCatalog } from "../../packages/broker/src/aws/hosted-test-services.js";
import { taskDependencyPlansOf } from "../../packages/broker/src/core/test-env/dependency-plan.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { testServicesMirrorOutput } from "../../packages/worker/src/test-services-mirror-cli.js";
import { withDetachedWorking } from "../../packages/worker/src/check-sandbox.js";
import { forgetEmulatorImageCache, startTestServicesRun, testServicesAdvertisedFeatures, type SealedRoundPorts, type TestServicesConfig } from "../../packages/worker/src/test-services-run.js";
import { forgetWorkerStartSweeps } from "../../packages/worker/src/service-runner.js";
import { markServicesNotStarted, withServicesNotStarted } from "../../packages/worker/src/services-not-started.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { fakeServicesDocker } from "../support/fake-services-docker.js";
import { assertMirrorPresent, ecrMirrorRegistry, main as mainMirror, mirrorPlan, verifyMirror } from "../../scripts/test-services-mirror.js";

const DIGEST = "e".repeat(64);
const REGISTRY = "111122223333.dkr.ecr.us-west-2.amazonaws.com";
const WORKER_IMAGE = `${REGISTRY}/w@sha256:${"a".repeat(64)}`;
const OPERATION = "66666666-6666-4666-8666-666666666666";

describe("the emulator is a hosted starter image, and inert until its image has a digest", () => {
  it("ships WITH the beta-built image's digest: the hosted list is the five databases and the emulator, so it is copied, pulled and planned, and an AWS service is offered", () => {
    expect(HOSTED_AWS_EMULATOR_DIGEST).toBe("36fcf79e9ff76935a21716a9f533942f66b248b35d3ff28df3a796404016a84e");
    expect(hostedStarterImages()).toHaveLength(OWNER_STARTER_IMAGES.length + 1);
    expect(hostedStarterEntries().filter((entry) => entry.family === "local-aws")).toEqual([{ reference: `private.rovara.invalid/svc/rovara-local-aws@sha256:${HOSTED_AWS_EMULATOR_DIGEST}`, family: "local-aws", version: AWS_EMULATOR_ENGINE_VERSION }]);
    expect(ownerCatalogOf(hostedStarterEntries())!.entries.some((entry) => entry.backing === "emulated")).toBe(true);
    expect(mirrorPlan(REGISTRY, "staging")).toHaveLength(OWNER_STARTER_IMAGES.length + 1);
  });

  it("the five databases alone (a list made without a digest) hold no emulator: nothing is copied, pulled or planned for it", () => {
    const databases = OWNER_STARTER_IMAGES.map((image) => ({ reference: image.reference, family: image.family, version: image.version }));
    expect(databases.some((entry) => entry.family === "local-aws")).toBe(false);
    expect(ownerCatalogOf(databases)!.entries.some((entry) => entry.backing === "emulated")).toBe(false);
    expect(mirrorPlan(REGISTRY, "staging", undefined, OWNER_STARTER_IMAGES)).toHaveLength(OWNER_STARTER_IMAGES.length);
  });

  it("with a digest it is one more starter: a digest-pinned reference in the install's registry, named like the databases, one amd64 image of the table's engine", () => {
    const image = hostedAwsEmulatorImage(DIGEST)!;
    expect(image).toMatchObject({ family: "local-aws", version: AWS_EMULATOR_ENGINE_VERSION, reference: `private.rovara.invalid/svc/rovara-local-aws@sha256:${DIGEST}` });
    expect(OwnerListEntrySchema.safeParse({ reference: image.reference, family: image.family, version: image.version }).success).toBe(true);
    const starters = hostedStarterImages(DIGEST);
    expect(starters.map((starter) => starter.family)).toEqual(["postgres", "postgres", "mysql", "redis", "mongodb", "local-aws"]);
    const mirror = testServiceMirrorRepositories("beta", starters).at(-1)!;
    expect(mirror).toMatchObject({ repositoryName: "agentx-beta--test-services/rovara-local-aws-1/rovara-local-aws", digest: DIGEST, tag: `${AWS_EMULATOR_ENGINE_VERSION}-${DIGEST.slice(0, 12)}` });
    // The same fixed form the worker's boot stage matches (the name may hold hyphens).
    const copy = mirroredStarterEntries(REGISTRY, "beta", starters).at(-1)!;
    expect(copy).toEqual({ reference: `${REGISTRY}/${mirror.repositoryName}@sha256:${DIGEST}`, family: "local-aws", version: AWS_EMULATOR_ENGINE_VERSION });
    expect(copy.reference).toMatch(new RegExp(String.raw`^${REGISTRY.replaceAll(".", String.raw`\.`)}/agentx-beta--test-services/[a-z0-9]+(-[a-z0-9]+)*-[0-9]{1,3}/[a-z0-9]+(-[a-z0-9]+)*@sha256:[a-f0-9]{64}$`, "u"));
  });

  it("makes the SAME emulated entry from the source reference (the broker's) and from the copy (the worker's); it names the table's engine and the three services Rovara seeds", () => {
    const broker = ownerCatalogOf(hostedStarterEntries(DIGEST))!;
    const worker = ownerCatalogOf(mirroredStarterEntries(REGISTRY, "beta", hostedStarterImages(DIGEST)))!;
    expect(worker.entries).toEqual(broker.entries);
    const entry = broker.entries.find((candidate) => candidate.backing === "emulated")!;
    expect(entry).toMatchObject({ id: "local-aws@1", family: "local-aws", status: "default", ownerApproved: true, image: { repository: "svc/local-aws", digest: DIGEST, platforms: ["linux/amd64"] }, editions: ["public"] });
    expect(entry.emulator?.engineVersion).toBe(AWS_EMULATOR_ENGINE_VERSION);
    expect(entry.emulator?.services.supported).toEqual(expect.arrayContaining(["s3", "dynamodb", "sqs"]));
    expect(checkEmulatorEngine(entry)).toEqual({ ok: true });
    // A pre-pull list the broker can plan from: it holds the emulator, for amd64.
    expect(catalogPrepullList(broker).images.find((image) => image.id === "local-aws@1")).toMatchObject({ repository: "svc/local-aws", digest: DIGEST, platforms: ["linux/amd64"] });
    expect([...ownerImageReferences(mirroredStarterEntries(REGISTRY, "beta", hostedStarterImages(DIGEST))).keys()]).toContain(`svc/local-aws@sha256:${DIGEST}`);
  });

  it("only the starter list can name it: an owner's own approval, or a list entry whose image is not the emulator's, never makes one", () => {
    expect(OWNER_LIST_FAMILIES).toContain("local-aws");
    expect(ownerImageRequest("private.rovara.invalid/svc/rovara-local-aws:1.0.1217")).toEqual({ ok: false, reason: "unsupported_family" });
    expect(ownerImageRequest("docker.io/library/local-aws:1")).toEqual({ ok: false, reason: "unsupported_family" });
    expect(OwnerListEntrySchema.safeParse({ reference: `docker.io/library/postgres@sha256:${DIGEST}`, family: "local-aws", version: "1.0.1217" }).success).toBe(false);
    expect(OwnerListEntrySchema.safeParse({ reference: `private.rovara.invalid/svc/rovara-local-aws@sha256:${DIGEST}`, family: "postgres", version: "16" }).success).toBe(false);
    expect(OwnerListEntrySchema.safeParse({ reference: `private.rovara.invalid/svc/rovara-local-aws:1.0.1217`, family: "local-aws", version: "1.0.1217" }).success).toBe(false);
  });

  it("an engine release past 999 (1.0.1217) is a valid list version; a longer patch, or a long major or minor, is not", () => {
    const entry = (version: string): boolean => OwnerListEntrySchema.safeParse({ reference: `private.rovara.invalid/svc/rovara-local-aws@sha256:${DIGEST}`, family: "local-aws", version }).success;
    expect(entry(AWS_EMULATOR_ENGINE_VERSION)).toBe(true);
    expect(entry("1.0.1217")).toBe(true);
    for (const bad of ["1.0.123456", "1.1217", "1217.0.1", "1.0.1217.1", "1.0.x"]) expect(entry(bad), bad).toBe(false);
  });

  it("the copy script copies and checks it with the databases (one more step), and the release's check names it when its copy is missing", () => {
    const starters = hostedStarterImages(DIGEST);
    const steps = testServiceMirrorRepositories("production", starters).map((mirror) => ({ requested: mirror.starter.requested, source: mirror.starter.reference, target: `${REGISTRY}/${mirror.repositoryName}:${mirror.tag}`, pinned: `${REGISTRY}/${mirror.repositoryName}@sha256:${mirror.digest}`, digest: `sha256:${mirror.digest}` }));
    expect(steps).toHaveLength(6);
    expect(steps.at(-1)).toMatchObject({ requested: `rovara-local-aws:${AWS_EMULATOR_ENGINE_VERSION}`, source: `private.rovara.invalid/svc/rovara-local-aws@sha256:${DIGEST}` });
    const amd64 = `sha256:${"b".repeat(64)}`;
    const index = JSON.stringify({ manifests: [{ digest: amd64, platform: { os: "linux", architecture: "amd64" } }] });
    const registry = (missing: string): ReturnType<typeof ecrMirrorRegistry> => ecrMirrorRegistry((args) => {
      const repository = args[args.indexOf("--repository-name") + 1]!;
      const id = args[args.indexOf("--image-ids") + 1]!;
      if (repository.includes(missing)) throw new Error("ImageNotFoundException");
      if (args[1] === "batch-get-image") return index;
      if (id === `imageDigest=${amd64}`) return `${amd64}\n`;
      const step = steps.find((candidate) => candidate.target.includes(`${repository}:`) && (id.startsWith("imageTag=") ? candidate.target.endsWith(`:${id.slice(9)}`) : candidate.pinned.endsWith(id.slice(12))))!;
      return `${step.digest}\n`;
    });
    expect(verifyMirror(steps, registry("nothing-is-missing")).ok).toBe(true);
    // With the digest pinned, a release refuses until the emulator's copy is made, and says which.
    const missing = verifyMirror(steps, registry("rovara-local-aws"));
    expect(missing.ok).toBe(false);
    expect(missing.lines.filter((line) => line.startsWith("FAIL"))).toHaveLength(1);
    expect(missing.lines.find((line) => line.startsWith("FAIL"))).toContain("rovara-local-aws");
    // The registry above answers for the test digest's copy, so the shipped list's own emulator copy is, to it, missing: the release's check names it.
    expect(() => assertMirrorPresent(REGISTRY, "production", registry("nothing-is-missing"))).toThrow(/FAIL .*rovara-local-aws/u);
  });

  it("the emulator has NO public source: its copy step names none unless the registry it was built in is given, and then it is that registry's repository of the same name and digest", () => {
    const starters = hostedStarterImages(DIGEST);
    const built = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
    const alone = mirrorPlan(REGISTRY, "production", undefined, starters);
    expect(alone.slice(0, -1).every((step) => step.copyable !== false && !step.source.includes("rovara-local-aws"))).toBe(true);
    expect(alone.at(-1)).toMatchObject({ requested: `rovara-local-aws:${AWS_EMULATOR_ENGINE_VERSION}`, copyable: false, source: starters.at(-1)!.reference, target: `${REGISTRY}/agentx-production--test-services/rovara-local-aws-1/rovara-local-aws:${AWS_EMULATOR_ENGINE_VERSION}-${DIGEST.slice(0, 12)}` });
    const copied = mirrorPlan(REGISTRY, "production", built, starters);
    expect(copied.at(-1)).toMatchObject({ source: `${built}/agentx-production--test-services/rovara-local-aws-1/rovara-local-aws@sha256:${DIGEST}`, pinned: `${REGISTRY}/agentx-production--test-services/rovara-local-aws-1/rovara-local-aws@sha256:${DIGEST}` });
    // Never from a public registry, never from itself, never from a non-registry.
    for (const step of copied) expect(step.source).not.toMatch(/ghcr\.io|docker\.io\/rovara/u);
    expect(() => mirrorPlan(REGISTRY, "production", REGISTRY, starters)).toThrow(/another ECR registry/u);
    expect(() => mirrorPlan(REGISTRY, "production", "ghcr.io", starters)).toThrow(/another ECR registry/u);
  });

  it("the copy script can copy and check one starter alone (`--only`), for an image added after the others were copied", () => {
    const quiet = (argv: string[]): number => { const log = console.log; const error = console.error; console.log = () => undefined; console.error = () => undefined; try { return mainMirror(argv); } finally { console.log = log; console.error = error; } };
    expect(quiet(["--registry", REGISTRY, "--env", "beta", "--only", "postgres"])).toBe(0);
    // Alone, the emulator has no public source: the plan names none unless the registry it was built in is given.
    expect(quiet(["--registry", REGISTRY, "--env", "beta", "--only", "rovara-local-aws"])).toBe(0);
    expect(quiet(["--registry", REGISTRY, "--env", "beta", "--only", "rovara-local-aws", "--copy"])).toBe(2);
    expect(quiet(["--registry", REGISTRY, "--env", "beta", "--only", "no-such-image"])).toBe(2);
  });

  it("the worker image's CLI lists it among the copies (refs) and in the owner list of the copies that arrived (list)", () => {
    // The CLI reads the compiled-in list, which now holds the pinned emulator: six, the last one the emulator's copy. They are the ones `mirroredStarterEntries` makes (above).
    const refs = testServicesMirrorOutput(["refs", REGISTRY, "beta"])!.trim().split("\n");
    expect(refs).toHaveLength(OWNER_STARTER_IMAGES.length + 1);
    expect(refs.at(-1)).toBe(`${REGISTRY}/agentx-beta--test-services/rovara-local-aws-1/rovara-local-aws@sha256:${HOSTED_AWS_EMULATOR_DIGEST}`);
  });
});

describe("a hosted worker offers local AWS only when the emulator's copy arrived", () => {
  const environment = (list: unknown): NodeJS.ProcessEnv => ({
    AGENTX_TEST_SERVICES_OWNER_IMAGES: JSON.stringify(list), AGENTX_TEST_SERVICES_RUN_DIR: "/run/agentx-test-services", AGENTX_SANDBOX_IMAGE: WORKER_IMAGE, AGENTX_WORKER_IMAGE: WORKER_IMAGE,
  });
  const arrived = (...families: string[]) => mirroredStarterEntries(REGISTRY, "beta", hostedStarterImages(DIGEST)).filter((entry) => families.includes(entry.family));
  beforeEach(() => forgetEmulatorImageCache());

  it("the databases alone: the plan feature, no AWS feature (as a worker with no emulator image)", () => {
    const features = testServicesAdvertisedFeatures(environment(arrived("postgres", "redis")), { catalog: new URL("file:///nonexistent/catalog.json"), prepull: new URL("file:///nonexistent/prepull.json") });
    expect(features).not.toContain(TEST_SERVICES_AWS_PLAN_FEATURE);
    expect(features).not.toContain(TEST_SERVICES_AWS_ALL_SERVICES_FEATURE);
    // GET READY LOCAL AWS: a worker that cannot start the emulator never says it runs a Get ready test check against it.
    expect(features).not.toContain(ENVIRONMENT_RUN_TEST_SERVICES_FEATURE);
  });

  it("with the emulator in its owner list: both AWS features (the image is the table's engine by construction)", () => {
    const features = testServicesAdvertisedFeatures(environment(arrived("postgres", "local-aws")), { catalog: new URL("file:///nonexistent/catalog.json"), prepull: new URL("file:///nonexistent/prepull.json") });
    expect(features).toEqual(expect.arrayContaining([TEST_SERVICES_AWS_PLAN_FEATURE, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, ENVIRONMENT_RUN_TEST_SERVICES_FEATURE]));
  });

  it("not when root says its image was not pulled, or test services were withheld", () => {
    const shipped = { catalog: new URL("file:///nonexistent/catalog.json"), prepull: new URL("file:///nonexistent/prepull.json") };
    expect(testServicesAdvertisedFeatures({ ...environment(arrived("postgres", "local-aws")), AGENTX_TEST_SERVICES_NOT_PULLED: "svc/local-aws" }, shipped)).not.toContain(TEST_SERVICES_AWS_PLAN_FEATURE);
    expect(testServicesAdvertisedFeatures({ ...environment(arrived("postgres", "local-aws")), AGENTX_TEST_SERVICES_NOT_PULLED: "svc/local-aws" }, shipped)).not.toContain(ENVIRONMENT_RUN_TEST_SERVICES_FEATURE);
    expect(testServicesAdvertisedFeatures({ ...environment(arrived("postgres", "local-aws")), AGENTX_TEST_SERVICES_NOT_PULLED: "all" }, shipped)).toEqual([]);
  });
});

// ---- the broker's plan from the REAL hosted catalog, and the worker's start from the copy

const roots: string[] = [];
beforeEach(() => forgetWorkerStartSweeps());
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}
const cmd = (executable: string, args: string[] = []): ProjectCommand => ({ cwd: "service", executable, args, timeoutSeconds: 600 });
const aws = (service: string, over: Record<string, unknown> = {}) => ({
  id: `aws-${service}`, name: service, kind: service === "s3" ? "object_store" : service === "sqs" ? "queue" : "database", family: `aws:${service}`, found: [{ path: "app/store.py", line: 3 }], usedBy: ["integration"],
  backing: { kind: "emulated", catalogId: "local-aws@1", awsServices: [service], region: "us-east-1" },
  connect: { env: [], hostAliases: [] }, seeds: [], reset: "fresh_per_round", ...over,
});
const body = (dependencies: unknown[]) => TestEnvironmentBodySchema.parse({
  tier: "sandbox", repos: [{ repositoryId: "service", setupCommands: [], checks: [{ id: "unit", label: "Unit tests", command: cmd("pytest", ["-q"]), kind: "test" }] }],
  roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, nightly: { enabled: false, cronUtc: "0 6 * * *", branch: "main" }, services: [],
  data: { seeds: [], generator: "faker_seeded", seed: 1 }, accounts: [], prodDeny: { accountIds: [], hosts: [], arnPrefixes: [] }, capture: { screenshots: "failed", video: false, traces: false }, dependencies,
});

describe("the broker plans S3, DynamoDB and SQS from the hosted catalog", () => {
  it("pins ONE emulator image for all three, by the starter's digest, amd64, with the helper's name on the first", async () => {
    const catalog = (await hostedServiceCatalog({}, hostedStarterEntries(DIGEST))!())!;
    const planned = taskDependencyPlansOf({ body: body([aws("s3", { connect: { env: [], hostAliases: ["aws"] } }), aws("dynamodb"), aws("sqs")]), catalog, edition: "public" });
    if (!planned.ok) throw new Error(planned.reason);
    expect(planned.dependencies.map((plan) => plan.family)).toEqual(["aws:s3", "aws:dynamodb", "aws:sqs"]);
    expect(new Set(planned.dependencies.map((plan) => `${plan.catalogId}|${plan.repository}|${plan.digest}`))).toEqual(new Set([`local-aws@1|svc/local-aws|${DIGEST}`]));
  });

  it("from a list without the emulator (the databases alone) the same plan is refused as 'not available yet'", async () => {
    const catalog = (await hostedServiceCatalog({}, OWNER_STARTER_IMAGES.map((image) => ({ reference: image.reference, family: image.family, version: image.version })))!())!;
    const planned = taskDependencyPlansOf({ body: body([aws("s3", { connect: { env: [], hostAliases: ["aws"] } })]), catalog, edition: "public" });
    expect(planned).toEqual({ ok: false, reason: "not_available_yet" });
  });
});

describe("the worker starts local AWS from the copy that arrived, and the code is pointed at it", () => {
  const entries = mirroredStarterEntries(REGISTRY, "beta", hostedStarterImages(DIGEST));
  async function harness() {
    const fake = fakeServicesDocker();
    const root = await temp("rha-workspace-");
    await mkdir(join(root, "app"));
    const runParent = await temp("rha-runs-");
    const sealed: SealedRoundPorts = {
      withSealedCheckRound(setup, round) {
        return withDetachedWorking(setup.docker, setup.plan, async (start) => {
          await start();
          const runners: CheckRunners = {
            runProjectCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, stdout: "ok", stderr: "" }),
            runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
          };
          return round(runners);
        });
      },
      buildServiceUsageRecord(input) {
        return Promise.resolve({ schemaVersion: 1, dependencies: input.planned.map((id) => ({ id, started: true, healthy: true, startMs: 0, resetCount: input.resetCounts?.get(id) ?? 0 })), unknownCalls: { domains: [], otherCount: 0 } });
      },
    };
    const config: TestServicesConfig = {
      docker: fake.docker, registry: OWNER_LIST_REGISTRY, catalogEnv: OWNER_LIST_CATALOG_ENV, edition: "public", probeImage: WORKER_IMAGE, guardImage: WORKER_IMAGE, maxMemMiB: 3072, runDirectoryParent: runParent,
      catalog: () => Promise.resolve(ownerCatalogOf(entries)!), imageReferences: ownerImageReferences(entries), sealedRound: sealed, sleep: () => Promise.resolve(), log: () => undefined,
    };
    const sandbox = new TaskSandbox({ rootPath: root, taskId: OPERATION, docker: fake.docker, image: WORKER_IMAGE, log: () => undefined });
    await sandbox.start();
    return { fake, root, runParent, config, sandbox };
  }

  it("runs the emulator image BY THE COPY'S REFERENCE, sets the endpoint variables for the planned services, and cleans up", async () => {
    const h = await harness();
    const catalog = (await hostedServiceCatalog({}, hostedStarterEntries(DIGEST))!())!;
    const planned = taskDependencyPlansOf({ body: body([aws("s3", { connect: { env: [], hostAliases: ["aws"] }, seeds: [{ command: cmd("python", ["seed.py"]) }] }), aws("dynamodb"), aws("sqs")]), catalog, edition: "public" });
    if (!planned.ok) throw new Error(planned.reason);
    const run = await startTestServicesRun(h.config, { dependencies: planned.dependencies, hasDevcontainer: false, operationId: OPERATION, rootPath: h.root, repositoryPaths: [join(h.root, "app")], sandbox: h.sandbox });
    try {
      // The helper's container was made from the install's copy, by digest: the image the worker was handed, never a registry name of its own.
      const started = h.fake.calls.find((call) => call.includes("run") && call.some((word) => word.includes("rovara-local-aws")));
      expect(started, "the emulator container was started").toBeDefined();
      expect(started!.filter((word) => word.includes("rovara-local-aws"))).toEqual([`${REGISTRY}/agentx-beta--test-services/rovara-local-aws-1/rovara-local-aws@sha256:${DIGEST}`]);
      // The seed ran in the working sandbox with the run's variables: one endpoint, named for every planned service, the region, and no credential that is real.
      const seeded = h.fake.execs.find((entry) => entry.envFile?.includes("AWS_ENDPOINT_URL=") === true);
      expect(seeded, "the seed ran with the run's variables").toBeDefined();
      const lines = Object.fromEntries(seeded!.envFile!.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      expect(lines["AWS_ENDPOINT_URL"]).toBe("http://aws:4566");
      for (const name of ["AWS_ENDPOINT_URL_S3", "AWS_ENDPOINT_URL_DYNAMODB", "AWS_ENDPOINT_URL_SQS"]) expect(lines[name], name).toBe("http://aws:4566");
      expect(lines["AWS_REGION"]).toBe("us-east-1");
      expect(lines["AWS_DEFAULT_REGION"]).toBe("us-east-1");
      expect(Object.keys(lines).filter((name) => name.startsWith("AWS_ENDPOINT_URL_")).sort()).toEqual(["AWS_ENDPOINT_URL_DYNAMODB", "AWS_ENDPOINT_URL_S3", "AWS_ENDPOINT_URL_SQS"]);
    } finally {
      await run.dispose();
    }
    expect(h.fake.left().containers.filter((name) => name.startsWith("rovara-svc-"))).toEqual([]);
    expect(await readdir(h.runParent)).toEqual([]);
    await writeFile(join(h.root, "app", "done"), "");
  });
});

// ---- checks that need a service Rovara could not start read "couldn't run", with the reason

const entry = (over: Partial<CheckEntry> = {}): CheckEntry => ({ id: "readiness:0", label: "pytest -q", source: "project", before: "unknown", after: "failed", class: "failing_no_before", output: "", durationMs: 10, exitCode: 1, ...over });
const SKIPPED = { names: ["postgres"], reason: "The test database could not be started on this machine." };
const REFUSED = "psycopg2.OperationalError: connection to server at \"127.0.0.1\", port 5432 failed: Connection refused\n";

describe("the worker marks the checks that did not pass when services could not start (and nothing else)", () => {
  it("marks failed, timed-out and unknown checks; a passed or not-run one is untouched; the entry still parses", () => {
    const entries = [entry({ id: "a" }), entry({ id: "b", after: "timed_out" }), entry({ id: "c", after: "unknown" }), entry({ id: "d", after: "passed", class: "passing", exitCode: 0 }), entry({ id: "e", after: "not_run" })];
    const marked = markServicesNotStarted(entries, SKIPPED);
    expect(marked.map((item) => item.servicesNotStarted !== undefined)).toEqual([true, true, true, false, false]);
    expect(marked[0]!.servicesNotStarted).toEqual({ names: ["postgres"], reason: SKIPPED.reason });
    for (const item of marked) expect(CheckEntrySchema.safeParse(item).success).toBe(true);
    expect(markServicesNotStarted(entries, { names: [], reason: "x" })).toEqual(entries);
  });

  it("the runners are untouched while nothing was skipped, and marked (after any fake's own marks) once something was", () => {
    let skipped: typeof SKIPPED | undefined;
    const base = { runProjectCommand: () => Promise.reject(new Error("no")), runAgentCommand: () => Promise.reject(new Error("no")), markEntries: (entries: readonly CheckEntry[]) => entries.map((item) => ({ ...item, madeByRovara: true as const })) } as unknown as CheckRunners;
    const wrapped = withServicesNotStarted(base, () => skipped);
    expect(wrapped.markEntries!([entry()])[0]).toMatchObject({ madeByRovara: true });
    expect(wrapped.markEntries!([entry()])[0]).not.toHaveProperty("servicesNotStarted");
    skipped = SKIPPED;
    expect(wrapped.markEntries!([entry()])[0]).toMatchObject({ madeByRovara: true, servicesNotStarted: SKIPPED });
    const plain = { runProjectCommand: () => Promise.reject(new Error("no")), runAgentCommand: () => Promise.reject(new Error("no")) } as unknown as CheckRunners;
    skipped = undefined;
    expect(Reflect.get(withServicesNotStarted(plain, () => skipped), "markEntries")).toBeUndefined();
  });
});

describe("the broker reads a marked failure that shows a service connection problem as 'couldn't run', with the reason", () => {
  const check = { id: "readiness:0", command: { executable: "pytest", args: ["-q"], cwd: "service" } };
  const stoppedShortOfForTest = (selected: typeof check, item: CheckEntry) => verificationResultsOf([selected], [item])[0]!;
  const marked = (over: Partial<CheckEntry> = {}) => entry({ servicesNotStarted: SKIPPED, ...over });

  it("a check that failed with a refused connection, with no earlier measure, could not run: needs the service, which Rovara could not start, and why", () => {
    const result = stoppedShortOfForTest(check, marked({ output: REFUSED }));
    expect(result.broken).toBe(true);
    expect(result.reason).toBe("needs postgres, which Rovara couldn't start: The test database could not be started on this machine");
  });

  it("AWS: a missing endpoint or credentials error counts the same, and so does a database URL that was never set", () => {
    expect(stoppedShortOfForTest(check, marked({ output: "botocore.exceptions.EndpointConnectionError: Could not connect to the endpoint URL: \"https://s3.us-east-1.amazonaws.com/b\"" })).broken).toBe(true);
    expect(stoppedShortOfForTest(check, marked({ output: "botocore.exceptions.NoCredentialsError: Unable to locate credentials" })).broken).toBe(true);
    expect(stoppedShortOfForTest(check, marked({ output: "KeyError: environment variable DATABASE_URL is not set" })).reason).toMatch(/^needs postgres, which Rovara couldn't start/u);
  });

  it("also when the unchanged code failed the same way (already failing): nothing was measured, so it is not the change's, and not 'already failing' either", () => {
    const result = stoppedShortOfForTest(check, marked({ output: REFUSED, before: "failed", class: "already_failing" }));
    expect(result.broken).toBe(true);
    expect(result.reason).toMatch(/^needs postgres/u);
  });

  it("a real test failure (assertions, no connection problem) stays a failure, whatever was not started", () => {
    const result = stoppedShortOfForTest(check, marked({ output: "FAILED tests/test_add.py::test_add - assert 3 == 4\n1 failed in 0.1s\n" }));
    expect(result.broken).toBeUndefined();
    expect(result.reason).toBeUndefined();
  });

  it("a check that PASSED on the unchanged code and fails now stays the change's failure: it ran there, so what stops it is the change", () => {
    const result = stoppedShortOfForTest(check, marked({ output: REFUSED, before: "passed", class: "regression" }));
    expect(result.broken).toBeUndefined();
    expect(result.reason).toBeUndefined();
  });

  it("the words in the check's own output excuse nothing: with no mark from the worker, a refused connection is an ordinary failure", () => {
    const result = stoppedShortOfForTest(check, entry({ output: `${REFUSED}ROVARA: servicesNotStarted postgres` }));
    expect(result.broken).toBeUndefined();
    expect(result.reason).toBeUndefined();
  });
});


// ---- the never-block mark, per dependency

const postgres = { id: "postgres", name: "postgres", kind: "database", family: "postgres", found: [{ path: "docker-compose.yml", line: 3 }], usedBy: ["integration"], backing: { kind: "local", catalogId: "postgres@16", config: { database: "app", user: "app" } },
  connect: { env: [{ name: "DATABASE_URL", template: "postgres://{user}:{password}@{host}:{port}/{db}" }], hostAliases: ["postgres"] }, seeds: [], reset: "fresh_per_round" };

describe("never-block is a mark of each dependency (the plan's autoDerived says it of all of them)", () => {
  async function mixed(): Promise<{ plan: TestEnvTaskPlan; db: TaskDependencyPlan; emulator: TaskDependencyPlan }> {
    const catalog = (await hostedServiceCatalog({}, hostedStarterEntries(DIGEST))!())!;
    const planned = taskDependencyPlansOf({ body: body([postgres, aws("s3", { connect: { env: [], hostAliases: ["aws"] } })]), catalog, edition: "public" });
    if (!planned.ok) throw new Error(planned.reason);
    const [db, emulator] = planned.dependencies as [TaskDependencyPlan, TaskDependencyPlan];
    const plan = { revision: 1, digest: "a".repeat(64), roundBudgetMin: 30, selection: { method: "full", alwaysRun: [], fullSuiteOn: [] }, checks: [{ id: "unit", kind: "test" }], dependencies: [db, { ...emulator, neverBlock: true }] } as unknown as TestEnvTaskPlan;
    return { plan, db, emulator };
  }

  it("a marked dependency beside the person's own: the worker needs only what the person's need, and one that lacks the rest is sent the person's alone", async () => {
    const { plan } = await mixed();
    expect(featuresForTestPlan(undefined, plan)).toEqual(expect.arrayContaining([TEST_SERVICES_PLAN_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, TEST_SERVICES_AUTO_DERIVED_FEATURE]));
    // Required: the base feature (the database); not the AWS one, not the never-block one.
    const required = requiredFeaturesForTestPlan(plan);
    expect(required).toContain(TEST_SERVICES_PLAN_FEATURE);
    expect(required).not.toContain(TEST_SERVICES_AWS_PLAN_FEATURE);
    expect(required).not.toContain(TEST_SERVICES_AUTO_DERIVED_FEATURE);
    const payload: Record<string, unknown> = { testEnvironment: plan };
    const logs: string[] = [];
    withoutUnsupportedAutoServices("task", payload, [TEST_SERVICES_PLAN_FEATURE], (entry) => logs.push(entry.event));
    expect((payload["testEnvironment"] as TestEnvTaskPlan).dependencies?.map((dependency) => dependency.family)).toEqual(["postgres"]);
    expect(logs).toEqual(["test_services.auto_dropped_unsupported_worker"]);
    const able: Record<string, unknown> = { testEnvironment: plan };
    withoutUnsupportedAutoServices("task", able, [TEST_SERVICES_PLAN_FEATURE, TEST_SERVICES_AWS_PLAN_FEATURE, TEST_SERVICES_AWS_ALL_SERVICES_FEATURE, TEST_SERVICES_AUTO_DERIVED_FEATURE], () => undefined);
    expect(able["testEnvironment"]).toBe(plan);
  });

  it("the plan with no mark on any dependency is exactly as before: everything it needs is required and nothing is dropped", async () => {
    const { plan, db, emulator } = await mixed();
    const plain = { ...plan, dependencies: [db, emulator] } as TestEnvTaskPlan;
    expect(requiredFeaturesForTestPlan(plain)).toEqual(featuresForTestPlan(undefined, plain));
    const payload: Record<string, unknown> = { testEnvironment: plain };
    withoutUnsupportedAutoServices("task", payload, [], () => undefined);
    expect(payload["testEnvironment"]).toBe(plain);
  });

  it("the worker: the marked dependency that cannot start becomes a note; the person's own still fails the step (it is not started here: no configuration, so nothing can start)", async () => {
    const { plan, db, emulator } = await mixed();
    const base = { mode: "CHECKS", sandbox: undefined, devcontainer: false, nightly: false, operationId: OPERATION, rootPath: "/nowhere", repositoryPaths: [], artifactSink: {} as never } as const;
    const notes: Array<{ note: string; names: string[] | undefined }> = [];
    const onAutoServicesSkipped = (note: string, skipped: { names: string[]; reason: string } | undefined) => notes.push({ note, names: skipped?.names });
    // Only marked dependencies: the step goes on without them, with one note, and its failed checks may read "couldn't run".
    expect(await startTaskTestServices({ ...base, plan: { ...plan, dependencies: [{ ...emulator, neverBlock: true }] }, onAutoServicesSkipped })).toBeUndefined();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.names).toEqual(["s3"]);
    // The person's dependency beside it: the marked one is left out with its note, and the person's own start (which cannot here) still fails the step. No check is excused: a connection error could be the person's service's.
    notes.length = 0;
    await expect(startTaskTestServices({ ...base, plan, onAutoServicesSkipped })).rejects.toThrow();
    expect(notes.map((entry) => entry.names)).toEqual([undefined]);
    expect(notes[0]!.note).toMatch(/fails, and the change may be why\.$/u);
    // Nothing marked: nothing is excused.
    notes.length = 0;
    await expect(startTaskTestServices({ ...base, plan: { ...plan, dependencies: [db] }, onAutoServicesSkipped })).rejects.toThrow();
    expect(notes).toEqual([]);
  });
});

describe("a start the project's own files can break never excuses a check", () => {
  it("an init file or a seed (read from the candidate tree) is the change's to answer for; Rovara's own failures, with nothing of the person's beside them, excuse the check", () => {
    expect(checksExcusedBy("A test service's init file is not a plain SQL file inside the workspace", 0)).toBe(false);
    expect(checksExcusedBy("A test service's seeds did not complete", 0)).toBe(false);
    expect(checksExcusedBy("The test services catalog could not be used", 0)).toBe(true);
    expect(checksExcusedBy("The test services catalog could not be used", 1)).toBe(false);
  });
});

// ---- what the task's own record says, for the plan card

describe("the plan card's test_services group, from the task's own record", () => {
  const record = (over: Partial<AutoRecord> = {}): AutoRecord => ({ source: "profile", dependencies: [], notes: [], ...over });
  it("says what is started, what runs before the checks and what was left out, and that there is nothing to approve", async () => {
    const catalog = (await hostedServiceCatalog({}, hostedStarterEntries(DIGEST))!())!;
    const planned = taskDependencyPlansOf({ body: body([aws("s3", { connect: { env: [], hostAliases: ["aws"] } })]), catalog, edition: "public" });
    expect(planned.ok).toBe(true);
    const dependencies = [TestEnvironmentBodySchema.parse(body([postgres, aws("s3", { connect: { env: [], hostAliases: ["aws"] } })])).dependencies![0]!, TestEnvironmentBodySchema.parse(body([aws("s3", { connect: { env: [], hostAliases: ["aws"] } })])).dependencies![0]!];
    const group = testServicesAlsoApproving(record({ dependencies, notes: ["Rovara does not start MongoDB for a project that only names it."], migrate: { cwd: "service", line: ".venv/bin/alembic upgrade head", file: "service/alembic.ini" } }))!;
    expect(group).toMatchObject({ kind: "test_services", after: "Rovara starts these for the checks. Nothing to approve." });
    expect(group.lines).toHaveLength(4);
    expect(group.lines[0]).toMatch(/^postgres: /u);
    expect(group.lines[1]).toBe("s3: Rovara local AWS, a local copy of s3 (no AWS account is used)");
    expect(group.lines[2]).toBe("Runs before the checks, in a sealed round only, in service: .venv/bin/alembic upgrade head (found through service/alembic.ini)");
    expect(group.lines[3]).toBe("Left out: Rovara does not start MongoDB for a project that only names it.");
  });
  it("is within the contract's limits however much the record holds, and absent when there is nothing to say", () => {
    const many = record({ notes: Array.from({ length: 30 }, (_, index) => `note ${String(index)} ${"x".repeat(400)}`) });
    const group = testServicesAlsoApproving(many)!;
    expect(group.lines.length).toBeLessThanOrEqual(8);
    expect(group.lines.every((line) => line.length >= 1 && line.length <= 240)).toBe(true);
    expect(testServicesAlsoApproving(record())).toBeUndefined();
    expect(testServicesAlsoApproving(undefined)).toBeUndefined();
  });
});

// ---- a service that did not start never un-proves a requirement another test proved

describe("another test proved the requirement; my check couldn't run because a service didn't start", () => {
  it("the requirement stays Proven, and the check reads 'couldn't run' with the reason (a note beside it)", () => {
    const reason = "needs postgres, which Rovara couldn't start: The test database could not be started on this machine";
    const row = { claimId: "1", requirement: "Requirement 1", evidence: [{ kind: "check" as const, label: "Unit tests", state: "passed" as const }, { kind: "check" as const, label: "Service tests", state: "not_checked" as const }], result: "proven" as const };
    const record = buildProofSummary({ table: { rows: [row], notTested: [] }, checkResults: [
      { checkId: "unit", label: "Unit tests", status: "PASS" },
      { checkId: "service", label: "Service tests", status: "FAILED", couldNotRun: true, reason },
    ] });
    expect(record.requirements[0]).toMatchObject({ state: "proven" });
    expect(record.checks.map((check) => [check.name, check.result, check.reason])).toEqual([["Unit tests", "pass", undefined], ["Service tests", "could_not_run", reason]]);
  });
  it("a check that RAN and really failed still counts against it", () => {
    const row = { claimId: "1", requirement: "Requirement 1", evidence: [{ kind: "check" as const, label: "Unit tests", state: "passed" as const }, { kind: "check" as const, label: "Service tests", state: "failed" as const }], result: "failed" as const };
    const record = buildProofSummary({ table: { rows: [row], notTested: [] }, checkResults: [
      { checkId: "unit", label: "Unit tests", status: "PASS" },
      { checkId: "service", label: "Service tests", status: "FAILED" },
    ] });
    expect(record.requirements[0]).not.toMatchObject({ state: "proven" });
    expect(record.checks.map((check) => check.result)).toEqual(["pass", "fail"]);
  });
});
