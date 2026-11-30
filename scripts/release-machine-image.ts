import {
  MACHINE_IMAGE_KEY_TAG,
  MACHINE_IMAGE_NOT_BAKED,
  MACHINE_IMAGE_STACK,
  machineImageKey,
} from "../packages/contracts/src/machine-image.js";

// MACHINE-IMAGE release step: make sure an AMI holding this release's images exists, and pin it for the session provisioner. Called by release-production.ts after the runtime stack
// (which publishes the image settings the bake reads) and before the control plane. It NEVER fails a release: a worker without a pinned image boots from the stock image and pulls, as before.

/** The pin the session provisioner reads before every launch and the reconciler recycles idle workers by (contracts qualification-launch.ts QUALIFIED_AMI_SETTING_NAME). */
export const MACHINE_IMAGE_PIN_SETTING = "worker-qualified-ami-x86";
/** Longest a bake may take before the release stops waiting (the build is 60 minutes at most; the pipeline keeps going on its own). */
export const BAKE_WAIT_MS = 45 * 60_000;
export const BAKE_POLL_MS = 30_000;

export interface MachineImageAws {
  aws(args: readonly string[], allowFailure?: boolean): { status: number; stdout: string; stderr: string };
}

export interface MachineImageInputs {
  region: string;
  /** The worker setting prefix of the environment, `/agentx/production/` for the legacy install. */
  settingsPrefix: string;
  workerImage: string;
  executorImage: string | undefined;
  verifierImage: string;
}

export interface MachineImageDeps {
  runner: MachineImageAws;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export type MachineImageResult =
  | { status: "no-pipeline" }
  | { status: "reused" | "baked"; ami: string }
  | { status: "not-baked"; reason: string };

interface StackView { Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> }

function output(stack: StackView, key: string): string | undefined {
  return stack.Outputs?.find((entry) => entry.OutputKey === key)?.OutputValue;
}

/** The pipeline stack, or undefined when it is not deployed. Any other failure is thrown (and ends as "not baked"). */
function readStack(deps: MachineImageDeps, region: string): StackView | undefined {
  const result = deps.runner.aws(["cloudformation", "describe-stacks", "--region", region, "--stack-name", MACHINE_IMAGE_STACK, "--query", "Stacks[0]", "--output", "json"], true);
  if (result.status === 0) return JSON.parse(result.stdout) as StackView;
  if (result.stderr.includes("does not exist")) return undefined;
  throw new Error(`cannot read the ${MACHINE_IMAGE_STACK} stack: ${result.stderr.trim().slice(0, 200)}`);
}

/** The newest available AMI of this account tagged with the key, if any. */
function findImage(deps: MachineImageDeps, region: string, key: string): string | undefined {
  const result = deps.runner.aws([
    "ec2", "describe-images", "--region", region, "--owners", "self",
    "--filters", `Name=tag:${MACHINE_IMAGE_KEY_TAG},Values=${key}`, "Name=state,Values=available",
    "--query", "sort_by(Images,&CreationDate)[-1].ImageId", "--output", "text",
  ]);
  const id = result.stdout.trim();
  return /^ami-[0-9a-f]{8}([0-9a-f]{9})?$/.test(id) ? id : undefined;
}

/** Starts the pipeline and waits for its image; returns the AMI id the build published. */
async function bake(deps: MachineImageDeps, region: string, pipelineArn: string): Promise<string> {
  const started = deps.runner.aws(["imagebuilder", "start-image-pipeline-execution", "--region", region, "--image-pipeline-arn", pipelineArn, "--query", "imageBuildVersionArn", "--output", "text"]).stdout.trim();
  if (!started.startsWith("arn:")) throw new Error("the image pipeline did not start");
  deps.log(`baking the machine image: ${started}`);
  const deadline = deps.now() + BAKE_WAIT_MS;
  for (;;) {
    const view = JSON.parse(deps.runner.aws([
      "imagebuilder", "get-image", "--region", region, "--image-build-version-arn", started,
      "--query", "{status: image.state.status, reason: image.state.reason, ami: image.outputResources.amis[0].image}", "--output", "json",
    ]).stdout) as { status?: string; reason?: string | null; ami?: string | null };
    if (view.status === "AVAILABLE") {
      if (typeof view.ami !== "string") throw new Error("the image build published no AMI");
      return view.ami;
    }
    if (view.status === "FAILED" || view.status === "CANCELLED" || view.status === "DELETED") throw new Error(`the image build ${view.status.toLowerCase()}: ${(view.reason ?? "no reason given").slice(0, 200)}`);
    if (deps.now() >= deadline) throw new Error(`the image build is still ${view.status ?? "running"} after ${BAKE_WAIT_MS / 60_000} minutes`);
    await deps.sleep(BAKE_POLL_MS);
  }
}

/** What the release asserts about an AMI before it is pinned. */
function assertUsable(deps: MachineImageDeps, region: string, ami: string): void {
  const image = JSON.parse(deps.runner.aws(["ec2", "describe-images", "--region", region, "--owners", "self", "--image-ids", ami, "--query", "Images[0].{arch: Architecture, state: State}", "--output", "json"]).stdout) as { arch?: string; state?: string } | null;
  if (image?.arch !== "x86_64" || image.state !== "available") throw new Error(`${ami} is not an available x86_64 image of this account`);
}

/** Pins the AMI (idempotent): the session provisioner launches it, the reconciler recycles idle workers still on another image. */
function pin(deps: MachineImageDeps, inputs: MachineImageInputs, ami: string): void {
  deps.runner.aws(["ssm", "put-parameter", "--region", inputs.region, "--name", `${inputs.settingsPrefix}${MACHINE_IMAGE_PIN_SETTING}`, "--type", "String", "--overwrite", "--value", ami]);
}

export async function ensureMachineImage(deps: MachineImageDeps, inputs: MachineImageInputs): Promise<MachineImageResult> {
  try {
    const stack = readStack(deps, inputs.region);
    if (stack === undefined) {
      deps.log(`${MACHINE_IMAGE_STACK} is not deployed: workers boot from the stock image and pull the worker images`);
      return { status: "no-pipeline" };
    }
    const pipelineArn = output(stack, "MachineImagePipelineArn");
    const recipeVersion = output(stack, "MachineImageRecipeVersion");
    if (pipelineArn === undefined || recipeVersion === undefined) throw new Error(`${MACHINE_IMAGE_STACK} has no pipeline output`);
    const key = machineImageKey({ workerImage: inputs.workerImage, executorImage: inputs.executorImage, verifierImage: inputs.verifierImage, recipeVersion });
    const existing = findImage(deps, inputs.region, key);
    if (existing !== undefined) {
      pin(deps, inputs, existing);
      deps.log(`machine image ${existing} already holds these images; pinned`);
      return { status: "reused", ami: existing };
    }
    const ami = await bake(deps, inputs.region, pipelineArn);
    assertUsable(deps, inputs.region, ami);
    deps.runner.aws(["ec2", "create-tags", "--region", inputs.region, "--resources", ami, "--tags", `Key=${MACHINE_IMAGE_KEY_TAG},Value=${key}`]);
    pin(deps, inputs, ami);
    deps.log(`machine image ${ami} baked and pinned`);
    return { status: "baked", ami };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The pin stays as it was; a worker on another image pulls the layers it lacks.
    deps.log(`${MACHINE_IMAGE_NOT_BAKED}: ${reason}`);
    return { status: "not-baked", reason };
  }
}
