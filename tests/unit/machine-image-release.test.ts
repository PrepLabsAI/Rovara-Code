// MACHINE-IMAGE release step (scripts/release-machine-image.ts): what a person relies on is that a release never fails (or waits) because of it, that an unchanged release (or a rollback) reuses
// its AMI, that a bake started by one release is pinned by the next, and that only a finished, checked AMI of this pipeline is ever pinned, and only over a pin this pipeline wrote.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MACHINE_IMAGE_KEY_TAG, MACHINE_IMAGE_PENDING_SETTING, MACHINE_IMAGE_PIN_SETTING, MACHINE_IMAGE_PINNED_TAG, machineImageKey,
} from "../../packages/contracts/src/machine-image.js";
import { ensureMachineImage, releaseMachineImageStep, type MachineImageDeps, type MachineImageInputs } from "../../scripts/release-machine-image.js";

const worker = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${"a".repeat(64)}`;
const inputs: MachineImageInputs = {
  region: "us-east-1", settingsPrefix: "/agentx/production/", workerImage: worker, executorImage: "none",
  verifierImage: `node@sha256:${"b".repeat(64)}`,
};
const PIPELINE = "arn:aws:imagebuilder:us-east-1:111122223333:image-pipeline/agentx-production-worker-machine-image";
const build = (n: number) => `arn:aws:imagebuilder:us-east-1:111122223333:image/agentx-production-worker-machine-image/1.0.5/${n}`;
const key = machineImageKey({ ...inputs, recipeVersion: "1.0.5" });
const earlierKey = "0".repeat(32);
const NEW = "ami-0123456789abcdef0";
const OLD = "ami-0aaaaaaaaaaaaaaaa";
const OTHER = "ami-0bbbbbbbbbbbbbbbb";

interface Ami { arch: string; state: string; tags: Record<string, string> }
interface Scenario {
  stack?: "missing" | "denied" | "ok";
  pin?: string;
  pending?: { key: string; build: string };
  builds?: Record<string, { status: string; reason?: string; ami?: string }>;
  amis?: Record<string, Partial<Ami>>;
}

function harness(scenario: Scenario = {}) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const settings = new Map<string, string>();
  if (scenario.pin !== undefined) settings.set(MACHINE_IMAGE_PIN_SETTING, scenario.pin);
  if (scenario.pending !== undefined) settings.set(MACHINE_IMAGE_PENDING_SETTING, `${scenario.pending.key} ${scenario.pending.build}`);
  const amis = new Map<string, Ami>(Object.entries(scenario.amis ?? {}).map(([id, ami]) => [id, { arch: "x86_64", state: "available", tags: { "rovara:purpose": "machine-image" }, ...ami }]));
  const arg = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1]!;
  const aws = (args: readonly string[]) => {
    calls.push([...args]);
    const line = args.slice(0, 2).join(" ");
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    if (line === "cloudformation describe-stacks") {
      if (scenario.stack === "missing") return { status: 255, stdout: "", stderr: "Stack with id AgentXMachineImage does not exist" };
      if (scenario.stack === "denied") return { status: 255, stdout: "", stderr: "AccessDeniedException" };
      return ok(JSON.stringify({ Outputs: [{ OutputKey: "MachineImagePipelineArn", OutputValue: PIPELINE }, { OutputKey: "MachineImageRecipeVersion", OutputValue: "1.0.5" }] }));
    }
    if (line === "ssm get-parameter") {
      const value = settings.get(arg(args, "--name").replace("/agentx/production/", ""));
      return value === undefined ? { status: 254, stdout: "", stderr: "ParameterNotFound" } : ok(value);
    }
    if (line === "ssm put-parameter") { settings.set(arg(args, "--name").replace("/agentx/production/", ""), arg(args, "--value")); return ok(""); }
    if (line === "ec2 describe-images" && args.includes("--filters")) {
      const wanted = args.find((a) => a.startsWith(`Name=tag:${MACHINE_IMAGE_KEY_TAG},Values=`))!.split("Values=")[1];
      const found = [...amis].filter(([, ami]) => ami.tags[MACHINE_IMAGE_KEY_TAG] === wanted && ami.state === "available").map(([id]) => id);
      return ok(found[0] ?? "None");
    }
    if (line === "ec2 describe-images") {
      const ami = amis.get(arg(args, "--image-ids"));
      if (args.some((a) => a.includes("Tags[?"))) return ok(ami?.tags["rovara:purpose"] ?? "None");
      return ok(JSON.stringify(ami === undefined ? null : { arch: ami.arch, state: ami.state }));
    }
    if (line === "ec2 create-tags" || line === "ec2 delete-tags") {
      const ami = amis.get(arg(args, "--resources"));
      const [tagKey, tagValue] = arg(args, "--tags").replace("Key=", "").split(",Value=");
      if (ami !== undefined && line === "ec2 create-tags") ami.tags[tagKey!] = tagValue!;
      if (ami !== undefined && line === "ec2 delete-tags") delete ami.tags[tagKey!];
      return ok("");
    }
    if (line === "imagebuilder start-image-pipeline-execution") return ok(build(2));
    if (line === "imagebuilder get-image") {
      const view = scenario.builds?.[arg(args, "--image-build-version-arn")] ?? { status: "BUILDING" };
      return ok(JSON.stringify({ status: view.status, reason: view.reason ?? null, ami: view.ami ?? null }));
    }
    return ok("");
  };
  const deps: MachineImageDeps = { runner: { aws: (args) => aws(args) }, log: (line) => logs.push(line) };
  const used = (prefix: string) => calls.filter((c) => c.slice(0, 2).join(" ") === prefix);
  return { deps, calls, logs, settings, amis, used };
}

describe("ensureMachineImage", () => {
  it("does nothing where the pipeline stack is not deployed (the stock image path)", async () => {
    const h = harness({ stack: "missing" });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "no-pipeline" });
    expect(h.calls.filter((c) => c[0] === "ssm" || c[0] === "imagebuilder" || c[1] === "create-tags")).toEqual([]);
  });

  it("starts the bake and returns at once: it never waits for one, never polls, and pins nothing yet", async () => {
    const h = harness();
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "started", build: build(2) });
    expect(h.used("imagebuilder get-image")).toHaveLength(0);
    expect(h.settings.get(MACHINE_IMAGE_PENDING_SETTING)).toBe(`${key} ${build(2)}`);
    expect(h.settings.has(MACHINE_IMAGE_PIN_SETTING)).toBe(false);
  });

  it("the next release tags and pins the AMI the earlier release started (one release behind), then starts its own bake", async () => {
    const h = harness({
      pending: { key: earlierKey, build: build(1) },
      builds: { [build(1)]: { status: "AVAILABLE", ami: NEW } },
      amis: { [NEW]: {}, [OLD]: { tags: { "rovara:purpose": "machine-image", [MACHINE_IMAGE_PINNED_TAG]: "true" } } }, pin: OLD,
    });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "started", build: build(2) });
    expect(h.amis.get(NEW)!.tags).toMatchObject({ [MACHINE_IMAGE_KEY_TAG]: earlierKey, [MACHINE_IMAGE_PINNED_TAG]: "true" });
    expect(h.amis.get(OLD)!.tags[MACHINE_IMAGE_PINNED_TAG]).toBeUndefined();
    expect(h.settings.get(MACHINE_IMAGE_PIN_SETTING)).toBe(NEW);
    expect(h.settings.get(MACHINE_IMAGE_PENDING_SETTING)).toBe(`${key} ${build(2)}`);
    // Checked before it is tagged, tagged before it is pinned.
    const order = h.calls.map((c) => c.slice(0, 2).join(" "));
    expect(order.indexOf("ec2 describe-images")).toBeLessThan(order.indexOf("ec2 create-tags"));
    expect(order.indexOf("ec2 create-tags")).toBeLessThan(order.lastIndexOf("ssm put-parameter"));
  });

  it("pins the finished bake of the same images and starts nothing more (the release that was re-run)", async () => {
    const h = harness({ pending: { key, build: build(1) }, builds: { [build(1)]: { status: "AVAILABLE", ami: NEW } }, amis: { [NEW]: {} } });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "baked", ami: NEW });
    expect(h.settings.get(MACHINE_IMAGE_PIN_SETTING)).toBe(NEW);
    expect(h.used("imagebuilder start-image-pipeline-execution")).toHaveLength(0);
    expect(h.settings.get(MACHINE_IMAGE_PENDING_SETTING)).toBe("none");
  });

  it("starts nothing while the earlier bake is still running", async () => {
    const h = harness({ pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status: "TESTING" } } });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "baking", build: build(1) });
    expect(h.used("imagebuilder start-image-pipeline-execution")).toHaveLength(0);
    expect(h.settings.has(MACHINE_IMAGE_PIN_SETTING)).toBe(false);
  });

  it.each(["FAILED", "CANCELLED", "DELETED", "DEPRECATED", "DISABLED"])("a bake that ended as %s is reported, never pinned, and the release starts a fresh bake", async (status) => {
    const h = harness({ pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status, reason: "the test phase failed: not in the seed" } } });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "started", build: build(2) });
    expect(h.logs.join("\n")).toContain("MACHINE-IMAGE-NOT-BAKED");
    expect(h.settings.has(MACHINE_IMAGE_PIN_SETTING)).toBe(false);
  });

  it("reuses the AMI already baked for the same images and bakes nothing (an unchanged release, or a rollback to an earlier one)", async () => {
    const h = harness({ amis: { [OLD]: { tags: { "rovara:purpose": "machine-image", [MACHINE_IMAGE_KEY_TAG]: key } } } });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "reused", ami: OLD });
    expect(h.used("imagebuilder start-image-pipeline-execution")).toHaveLength(0);
    expect(h.settings.get(MACHINE_IMAGE_PIN_SETTING)).toBe(OLD);
    expect(h.amis.get(OLD)!.tags[MACHINE_IMAGE_PINNED_TAG]).toBe("true");
  });

  it("looks for another AMI when any of the images or the recipe changes", () => {
    const base = { ...inputs, recipeVersion: "1.0.5" };
    const keys = new Set([
      machineImageKey(base),
      machineImageKey({ ...base, workerImage: worker.replace("a".repeat(64), "c".repeat(64)) }),
      machineImageKey({ ...base, executorImage: `111122223333.dkr.ecr.us-east-1.amazonaws.com/e@sha256:${"d".repeat(64)}` }),
      machineImageKey({ ...base, verifierImage: `node@sha256:${"e".repeat(64)}` }),
      machineImageKey({ ...base, recipeVersion: "1.0.6" }),
    ]);
    expect(keys.size).toBe(5);
    expect(machineImageKey({ ...base, executorImage: undefined })).toBe(machineImageKey({ ...base, executorImage: "none" }));
  });

  it("leaves a pin it did not write alone (AUTOREQUALIFY's runner AMI, or a stock image) and bakes nothing: one writer of the pin", async () => {
    for (const foreign of [{ pin: OTHER, amis: { [OTHER]: { tags: {} } } }, { pin: "ami-0ccccccccccccccc0", amis: {} }, { pin: "not-an-ami", amis: {} }]) {
      const h = harness(foreign);
      const result = await ensureMachineImage(h.deps, inputs);
      expect(result.status).toBe("not-baked");
      expect((result as { reason: string }).reason).toContain("was not written by this pipeline");
      expect(h.used("imagebuilder start-image-pipeline-execution")).toHaveLength(0);
      expect(h.used("ssm put-parameter")).toHaveLength(0);
    }
  });

  it.each([
    ["the AMI is not x86_64", { pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status: "AVAILABLE", ami: NEW } }, amis: { [NEW]: { arch: "arm64" } } }, "not an available x86_64"],
    ["the stack cannot be read", { stack: "denied" as const }, "cannot read"],
    ["the build has no AMI", { pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status: "AVAILABLE" } } }, "published no AMI"],
  ] as Array<[string, Scenario, string]>)("never fails the release and pins nothing when %s", async (_name, scenario, reason) => {
    const h = harness(scenario);
    const result = await ensureMachineImage(h.deps, inputs);
    expect(result.status).toBe("not-baked");
    expect((result as { reason: string }).reason).toContain(reason);
    expect(h.settings.has(MACHINE_IMAGE_PIN_SETTING)).toBe(false);
    expect(h.logs.join("\n")).toContain("MACHINE-IMAGE-NOT-BAKED");
  });

  it.each([
    ["the build cannot be read (deleted by hand)", { pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status: undefined as never } } }, "has no status"],
    ["the finished AMI is not usable", { pending: { key: earlierKey, build: build(1) }, builds: { [build(1)]: { status: "AVAILABLE", ami: NEW } }, amis: { [NEW]: { arch: "arm64" } } }, "not an available x86_64"],
  ] as Array<[string, Scenario, string]>)("clears a recorded bake that can never settle when %s, so the next release starts a new one", async (_name, scenario, reason) => {
    const h = harness(scenario);
    const first = await ensureMachineImage(h.deps, inputs);
    expect(first.status).toBe("not-baked");
    expect((first as { reason: string }).reason).toContain(reason);
    expect(h.settings.get(MACHINE_IMAGE_PENDING_SETTING)).toBe("none");
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "started", build: build(2) });
  });

  it("never reports an error to the release even when an AWS call throws", async () => {
    const h = harness();
    h.deps.runner = { aws: () => { throw new Error("aws exited with status 254"); } };
    expect((await ensureMachineImage(h.deps, inputs)).status).toBe("not-baked");
  });
});

describe("releaseMachineImageStep (what release-production.ts calls)", () => {
  const bootScript = readFileSync(new URL("../../packages/worker/ec2/boot.sh", import.meta.url), "utf8");
  const step = (h: ReturnType<typeof harness>, overrides: Partial<Parameters<typeof releaseMachineImageStep>[0]> = {}) => releaseMachineImageStep({
    runner: h.deps.runner, region: "us-east-1", workerImage: worker, readExecutorImage: () => undefined, readBootScript: () => bootScript, log: h.deps.log, ...overrides,
  });

  it("runs the step with the reads it was given", async () => {
    const h = harness();
    expect((await step(h)).status).toBe("started");
  });

  it("a throw while reading the runtime stack (describeStack) only logs MACHINE-IMAGE-NOT-BAKED: the release goes on to the control plane", async () => {
    const h = harness();
    const result = await step(h, { readExecutorImage: () => { throw new Error("describe-stacks failed: Throttling"); } });
    expect(result).toEqual({ status: "not-baked", reason: "describe-stacks failed: Throttling" });
    expect(h.logs.join("\n")).toContain("MACHINE-IMAGE-NOT-BAKED: describe-stacks failed: Throttling");
    expect(h.calls).toEqual([]);
  });

  it("a boot.sh whose verifier pin changed shape only logs it too", async () => {
    const h = harness();
    expect((await step(h, { readBootScript: () => "readonly CONTAINED_IMAGE=node:latest\n" })).status).toBe("not-baked");
    expect(h.logs.join("\n")).toContain("MACHINE-IMAGE-NOT-BAKED");
  });

  it("is called from release-production.ts in one promise chain that covers the import, every read and the step, and its catch only logs", () => {
    const source = readFileSync(new URL("../../scripts/release-production.ts", import.meta.url), "utf8");
    const at = source.indexOf('await import("./release-machine-image.js")');
    expect(at).toBeGreaterThan(0);
    const chain = source.slice(at, source.indexOf("// The control plane goes last.", at));
    expect(chain).toContain(".then(({ releaseMachineImageStep }) => releaseMachineImageStep({");
    expect(chain).toContain("describeStack(runner, options.region, RUNTIME_STACK)");
    expect(chain).toContain('readFileSync(resolve("packages/worker/ec2/boot.sh")');
    expect(chain).toMatch(/\.catch\(\(error: unknown\) => process\.stdout\.write\(`\\nMACHINE-IMAGE-NOT-BAKED: /u);
    expect(chain).not.toMatch(/throw /u);
    // Nothing of the step runs before the chain: no describeStack or boot.sh read for it above.
    // INFRA-BETA-1130: the release's own executor build (releaseExecutorImage) reads the parameter from the runtime description it already holds, and the runtime deploy passes it; neither is this
    // step's read. What must not happen above the chain is the step's own reads: the verifier pin or a fresh describe-stacks of the executor parameter.
    expect(source.slice(0, at)).not.toMatch(/verifierImageOf\(|readExecutorImage|describeStack\([^)]*\), "ExecutorImageUri"/u);
  });
});
