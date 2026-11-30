// MACHINE-IMAGE release step (scripts/release-machine-image.ts): what a person relies on is that a release never fails because of it,
// that an unchanged release (or a rollback) reuses its AMI, and that only a finished, checked AMI is ever pinned.
import { describe, expect, it } from "vitest";
import { MACHINE_IMAGE_KEY_TAG, machineImageKey } from "../../packages/contracts/src/machine-image.js";
import { BAKE_WAIT_MS, ensureMachineImage, type MachineImageDeps, type MachineImageInputs } from "../../scripts/release-machine-image.js";

const worker = `111122223333.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${"a".repeat(64)}`;
const inputs: MachineImageInputs = {
  region: "us-east-1", settingsPrefix: "/agentx/production/", workerImage: worker, executorImage: "none",
  verifierImage: `node@sha256:${"b".repeat(64)}`,
};
const PIPELINE = "arn:aws:imagebuilder:us-east-1:111122223333:image-pipeline/agentx-production-worker-machine-image";
const BUILD = "arn:aws:imagebuilder:us-east-1:111122223333:image/agentx-production-worker-machine-image/1.0.5/1";
const key = machineImageKey({ ...inputs, recipeVersion: "1.0.5" });

interface Scenario {
  stack?: "missing" | "denied" | "ok";
  existingAmi?: string;
  builds?: Array<{ status: string; reason?: string; ami?: string }>;
  arch?: string;
}

function harness(scenario: Scenario = {}) {
  const calls: string[][] = [];
  const logs: string[] = [];
  let time = 0;
  const builds = [...(scenario.builds ?? [{ status: "AVAILABLE", ami: "ami-0123456789abcdef0" }])];
  const aws = (args: readonly string[]) => {
    calls.push([...args]);
    const line = args.slice(0, 2).join(" ");
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    if (line === "cloudformation describe-stacks") {
      if (scenario.stack === "missing") return { status: 255, stdout: "", stderr: "Stack with id AgentXMachineImage does not exist" };
      if (scenario.stack === "denied") return { status: 255, stdout: "", stderr: "AccessDeniedException" };
      return ok(JSON.stringify({ Outputs: [{ OutputKey: "MachineImagePipelineArn", OutputValue: PIPELINE }, { OutputKey: "MachineImageRecipeVersion", OutputValue: "1.0.5" }] }));
    }
    if (line === "ec2 describe-images" && args.includes("--filters")) return ok(scenario.existingAmi ?? "None");
    if (line === "ec2 describe-images") return ok(JSON.stringify({ arch: scenario.arch ?? "x86_64", state: "available" }));
    if (line === "imagebuilder start-image-pipeline-execution") return ok(BUILD);
    if (line === "imagebuilder get-image") {
      const next = builds.length > 1 ? builds.shift()! : builds[0]!;
      return ok(JSON.stringify({ status: next.status, reason: next.reason ?? null, ami: next.ami ?? null }));
    }
    return ok("");
  };
  const deps: MachineImageDeps = {
    runner: { aws: (args) => aws(args) },
    sleep: async (ms) => { time += ms; },
    now: () => time,
    log: (line) => logs.push(line),
  };
  const writes = () => calls.filter((c) => c[0] === "ssm" || (c[0] === "ec2" && c[1] === "create-tags") || (c[0] === "imagebuilder" && c[1] === "start-image-pipeline-execution"));
  return { deps, calls, logs, writes };
}

describe("ensureMachineImage", () => {
  it("does nothing where the pipeline stack is not deployed (the stock image path)", async () => {
    const h = harness({ stack: "missing" });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "no-pipeline" });
    expect(h.writes()).toEqual([]);
  });

  it("bakes a new AMI, checks it, tags it with the images' key and pins it", async () => {
    const h = harness({ builds: [{ status: "BUILDING" }, { status: "TESTING" }, { status: "AVAILABLE", ami: "ami-0123456789abcdef0" }] });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "baked", ami: "ami-0123456789abcdef0" });
    const tag = h.calls.find((c) => c[1] === "create-tags")!;
    expect(tag).toContain(`Key=${MACHINE_IMAGE_KEY_TAG},Value=${key}`);
    const pin = h.calls.find((c) => c[0] === "ssm")!;
    expect(pin).toEqual(expect.arrayContaining(["--name", "/agentx/production/worker-qualified-ami-x86", "--value", "ami-0123456789abcdef0", "--overwrite"]));
    // Checked before it is tagged, tagged before it is pinned.
    const order = h.calls.map((c) => c.slice(0, 2).join(" "));
    expect(order.lastIndexOf("ec2 describe-images")).toBeLessThan(order.indexOf("ec2 create-tags"));
    expect(order.indexOf("ec2 create-tags")).toBeLessThan(order.indexOf("ssm put-parameter"));
  });

  it("reuses the AMI already baked for the same images and bakes nothing (an unchanged release, or a rollback to an earlier one)", async () => {
    const h = harness({ existingAmi: "ami-0aaaaaaaaaaaaaaaa" });
    expect(await ensureMachineImage(h.deps, inputs)).toEqual({ status: "reused", ami: "ami-0aaaaaaaaaaaaaaaa" });
    expect(h.calls.some((c) => c[0] === "imagebuilder")).toBe(false);
    expect(h.calls.find((c) => c[0] === "ssm")).toContain("ami-0aaaaaaaaaaaaaaaa");
    const lookup = h.calls.find((c) => c[0] === "ec2" && c.includes("--filters"))!;
    expect(lookup).toContain(`Name=tag:${MACHINE_IMAGE_KEY_TAG},Values=${key}`);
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

  it.each([
    ["the build fails", { builds: [{ status: "FAILED", reason: "the test phase failed: not in the seed" }] }, "failed"],
    ["the build is cancelled", { builds: [{ status: "CANCELLED" }] }, "cancelled"],
    ["the build never finishes", { builds: [{ status: "BUILDING" }] }, "still BUILDING"],
    ["the AMI is not x86_64", { arch: "arm64" }, "not an available x86_64"],
    ["the stack cannot be read", { stack: "denied" as const }, "cannot read"],
  ] as Array<[string, Scenario, string]>)("never fails the release and pins nothing when %s", async (_name, scenario, reason) => {
    const h = harness(scenario);
    const result = await ensureMachineImage(h.deps, inputs);
    expect(result.status).toBe("not-baked");
    expect((result as { reason: string }).reason).toContain(reason);
    expect(h.calls.some((c) => c[0] === "ssm")).toBe(false);
    expect(h.logs.join("\n")).toContain("MACHINE-IMAGE-NOT-BAKED");
  });

  it("stops waiting after the bake limit", async () => {
    const h = harness({ builds: [{ status: "BUILDING" }] });
    await ensureMachineImage(h.deps, inputs);
    expect(h.calls.filter((c) => c[1] === "get-image").length).toBeGreaterThan(10);
    expect(h.calls.filter((c) => c[1] === "get-image").length).toBeLessThanOrEqual(BAKE_WAIT_MS / 30_000 + 2);
  });

  it("never reports an error to the release even when an AWS call throws", async () => {
    const h = harness();
    h.deps.runner = { aws: () => { throw new Error("aws exited with status 254"); } };
    expect((await ensureMachineImage(h.deps, inputs)).status).toBe("not-baked");
  });
});
