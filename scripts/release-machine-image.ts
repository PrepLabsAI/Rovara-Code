import {
  MACHINE_IMAGE_KEY_TAG,
  MACHINE_IMAGE_NOT_BAKED,
  MACHINE_IMAGE_PENDING_SETTING,
  MACHINE_IMAGE_PIN_SETTING,
  MACHINE_IMAGE_PINNED_TAG,
  MACHINE_IMAGE_PURPOSE_TAG,
  MACHINE_IMAGE_STACK,
  machineImageKey,
  verifierImageOf,
} from "../packages/contracts/src/machine-image.js";

// MACHINE-IMAGE release step. A bake takes 20-45 minutes and a production release takes about 15, so the release never waits for one: it starts the bake, records it in a setting, and a LATER
// release tags and pins the finished AMI (the pin is therefore one release behind; the boot pulls the few layers that differ). An AMI already baked for exactly this release's images (an
// unchanged release, or a rollback) is pinned at once. The step NEVER fails a release: a worker without a pinned image boots from the stock image and pulls, as before.
//
// One writer of the pin (docs/architecture/machine-image-pin.md): this step writes it only while it is empty or names an AMI this pipeline made. A pin written by anything else (AUTOREQUALIFY's
// runner AMI) is left alone, and nothing is baked.

export { MACHINE_IMAGE_PIN_SETTING };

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
  log: (line: string) => void;
}

export type MachineImageResult =
  | { status: "no-pipeline" }
  | { status: "reused" | "baked"; ami: string }
  /** A bake is running (started now, or by an earlier release and not finished): nothing was pinned from it yet. */
  | { status: "started" | "baking"; build: string }
  | { status: "not-baked"; reason: string };

interface StackView { Outputs?: Array<{ OutputKey?: string; OutputValue?: string }> }
interface Pending { key: string; build: string }

/** Image Builder's states while an image is still being made; every state that is neither these nor AVAILABLE ends the build (FAILED, CANCELLED, DELETED, DEPRECATED, DISABLED, ...). */
const IN_PROGRESS = new Set(["PENDING", "CREATING", "BUILDING", "TESTING", "DISTRIBUTING", "INTEGRATING"]);
const AMI_ID = /^ami-[0-9a-f]{8}([0-9a-f]{9})?$/;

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

/** A setting's value, or undefined when it does not exist. */
function readSetting(deps: MachineImageDeps, inputs: MachineImageInputs, name: string): string | undefined {
  const result = deps.runner.aws(["ssm", "get-parameter", "--region", inputs.region, "--name", `${inputs.settingsPrefix}${name}`, "--query", "Parameter.Value", "--output", "text"], true);
  if (result.status === 0) return result.stdout.trim();
  if (result.stderr.includes("ParameterNotFound")) return undefined;
  throw new Error(`cannot read ${name}: ${result.stderr.trim().slice(0, 200)}`);
}

function writeSetting(deps: MachineImageDeps, inputs: MachineImageInputs, name: string, value: string): void {
  deps.runner.aws(["ssm", "put-parameter", "--region", inputs.region, "--name", `${inputs.settingsPrefix}${name}`, "--type", "String", "--overwrite", "--value", value]);
}

function readPending(deps: MachineImageDeps, inputs: MachineImageInputs): Pending | undefined {
  const value = readSetting(deps, inputs, MACHINE_IMAGE_PENDING_SETTING) ?? "none";
  const match = /^([0-9a-f]{32}) (arn:\S+)$/.exec(value);
  return match === null ? undefined : { key: match[1]!, build: match[2]! };
}

/** Is the pin free for this step: empty, or an AMI of this account that this pipeline made? Returns the current pin when it is ours. */
function pinHeldByUs(deps: MachineImageDeps, inputs: MachineImageInputs): { free: true; current: string | undefined } | { free: false; current: string } {
  const current = readSetting(deps, inputs, MACHINE_IMAGE_PIN_SETTING);
  if (current === undefined || current === "") return { free: true, current: undefined };
  if (!AMI_ID.test(current)) return { free: false, current };
  const tags = deps.runner.aws(["ec2", "describe-images", "--region", inputs.region, "--owners", "self", "--image-ids", current, "--query", `Images[0].Tags[?Key=='${MACHINE_IMAGE_PURPOSE_TAG.key}'].Value | [0]`, "--output", "text"], true);
  return tags.status === 0 && tags.stdout.trim() === MACHINE_IMAGE_PURPOSE_TAG.value ? { free: true, current } : { free: false, current };
}

/** The newest available AMI of this account tagged with the key, if any. */
function findImage(deps: MachineImageDeps, region: string, key: string): string | undefined {
  const result = deps.runner.aws([
    "ec2", "describe-images", "--region", region, "--owners", "self",
    "--filters", `Name=tag:${MACHINE_IMAGE_KEY_TAG},Values=${key}`, "Name=state,Values=available",
    "--query", "sort_by(Images,&CreationDate)[-1].ImageId", "--output", "text",
  ]);
  const id = result.stdout.trim();
  return AMI_ID.test(id) ? id : undefined;
}

type BuildView = { state: "available"; ami: string } | { state: "running"; status: string } | { state: "ended"; reason: string };

function readBuild(deps: MachineImageDeps, region: string, build: string): BuildView {
  const view = JSON.parse(deps.runner.aws([
    "imagebuilder", "get-image", "--region", region, "--image-build-version-arn", build,
    "--query", "{status: image.state.status, reason: image.state.reason, ami: image.outputResources.amis[0].image}", "--output", "json",
  ]).stdout) as { status?: string; reason?: string | null; ami?: string | null };
  if (view.status === undefined) throw new Error("the image build has no status");
  if (view.status === "AVAILABLE") {
    if (typeof view.ami !== "string") throw new Error("the image build published no AMI");
    return { state: "available", ami: view.ami };
  }
  if (IN_PROGRESS.has(view.status)) return { state: "running", status: view.status };
  return { state: "ended", reason: `the image build ${view.status.toLowerCase()}: ${(view.reason ?? "no reason given").slice(0, 200)}` };
}

/** What the release asserts about an AMI before it is tagged or pinned. */
function assertUsable(deps: MachineImageDeps, region: string, ami: string): void {
  const image = JSON.parse(deps.runner.aws(["ec2", "describe-images", "--region", region, "--owners", "self", "--image-ids", ami, "--query", "Images[0].{arch: Architecture, state: State}", "--output", "json"]).stdout) as { arch?: string; state?: string } | null;
  if (image?.arch !== "x86_64" || image.state !== "available") throw new Error(`${ami} is not an available x86_64 image of this account`);
}

function tag(deps: MachineImageDeps, region: string, ami: string, key: string, value: string): void {
  deps.runner.aws(["ec2", "create-tags", "--region", region, "--resources", ami, "--tags", `Key=${key},Value=${value}`]);
}

/** Pins the AMI (idempotent): new tag first, then the pin, then the tag comes off the AMI it replaces, so a failure half way only keeps one AMI more from the lifecycle policy. */
function pin(deps: MachineImageDeps, inputs: MachineImageInputs, ami: string, previous: string | undefined): void {
  tag(deps, inputs.region, ami, MACHINE_IMAGE_PINNED_TAG, "true");
  writeSetting(deps, inputs, MACHINE_IMAGE_PIN_SETTING, ami);
  if (previous !== undefined && previous !== ami && AMI_ID.test(previous)) {
    deps.runner.aws(["ec2", "delete-tags", "--region", inputs.region, "--resources", previous, "--tags", `Key=${MACHINE_IMAGE_PINNED_TAG}`], true);
  }
}

/** Settles the bake an earlier release started. Returns the AMI when it finished (already tagged with the key of the images it holds), or what is still going on. */
function settlePending(deps: MachineImageDeps, inputs: MachineImageInputs, pending: Pending): { finished: string } | { running: Pending } | { ended: string } {
  const view = readSettledBuild(deps, inputs, pending);
  if (view.state === "running") return { running: pending };
  if (view.state === "ended") {
    writeSetting(deps, inputs, MACHINE_IMAGE_PENDING_SETTING, "none");
    return { ended: view.reason };
  }
  tag(deps, inputs.region, view.ami, MACHINE_IMAGE_KEY_TAG, pending.key);
  writeSetting(deps, inputs, MACHINE_IMAGE_PENDING_SETTING, "none");
  return { finished: view.ami };
}

/**
 * The recorded bake's state, with the AMI checked when it finished. A bake that cannot be read (its build was deleted by hand) or whose AMI is not usable can never settle, so the record is cleared and the error goes on:
 * this release logs it and the next one starts a new bake instead of standing down for ever.
 */
function readSettledBuild(deps: MachineImageDeps, inputs: MachineImageInputs, pending: Pending): BuildView {
  try {
    const view = readBuild(deps, inputs.region, pending.build);
    if (view.state === "available") assertUsable(deps, inputs.region, view.ami);
    return view;
  } catch (error) {
    writeSetting(deps, inputs, MACHINE_IMAGE_PENDING_SETTING, "none");
    throw error;
  }
}

/** The pipeline stack's two outputs, or undefined when the stack is not deployed. */
function readPipeline(deps: MachineImageDeps, region: string): { pipelineArn: string; recipeVersion: string } | undefined {
  const stack = readStack(deps, region);
  if (stack === undefined) return undefined;
  const pipelineArn = output(stack, "MachineImagePipelineArn");
  const recipeVersion = output(stack, "MachineImageRecipeVersion");
  if (pipelineArn === undefined || recipeVersion === undefined) throw new Error(`${MACHINE_IMAGE_STACK} has no pipeline output`);
  return { pipelineArn, recipeVersion };
}

/** The bake an earlier release started: tag it (with the key of the images it holds), so a rollback to that release finds it. Returns the AMI it finished, or the result when one is still running. */
function settleEarlierBake(deps: MachineImageDeps, inputs: MachineImageInputs): { finished: string | undefined } | { running: MachineImageResult } {
  const pending = readPending(deps, inputs);
  if (pending === undefined) return { finished: undefined };
  const settled = settlePending(deps, inputs, pending);
  if ("running" in settled) {
    deps.log(`a machine image bake is still running (${pending.build}); nothing more is started`);
    return { running: { status: "baking", build: pending.build } };
  }
  if ("ended" in settled) deps.log(`${MACHINE_IMAGE_NOT_BAKED}: the earlier bake ended: ${settled.ended}`);
  return { finished: "finished" in settled ? settled.finished : undefined };
}

/** Starts the bake for these images and records it; a later release pins it. */
function startBake(deps: MachineImageDeps, inputs: MachineImageInputs, pipelineArn: string, key: string): MachineImageResult {
  const started = deps.runner.aws(["imagebuilder", "start-image-pipeline-execution", "--region", inputs.region, "--image-pipeline-arn", pipelineArn, "--query", "imageBuildVersionArn", "--output", "text"]).stdout.trim();
  if (!started.startsWith("arn:")) throw new Error("the image pipeline did not start");
  writeSetting(deps, inputs, MACHINE_IMAGE_PENDING_SETTING, `${key} ${started}`);
  deps.log(`baking the machine image for this release: ${started} (a later release pins it)`);
  return { status: "started", build: started };
}

function runStep(deps: MachineImageDeps, inputs: MachineImageInputs): MachineImageResult {
  const pipeline = readPipeline(deps, inputs.region);
  if (pipeline === undefined) {
    deps.log(`${MACHINE_IMAGE_STACK} is not deployed: workers boot from the stock image and pull the worker images`);
    return { status: "no-pipeline" };
  }
  const held = pinHeldByUs(deps, inputs);
  if (!held.free) {
    throw new Error(`the worker image pin ${held.current} was not written by this pipeline (AUTOREQUALIFY?); the release leaves it alone and bakes nothing. Delete the setting ${MACHINE_IMAGE_PIN_SETTING} to hand the pin to the machine image`);
  }
  const key = machineImageKey({ workerImage: inputs.workerImage, executorImage: inputs.executorImage, verifierImage: inputs.verifierImage, recipeVersion: pipeline.recipeVersion });
  // 1. The bake an earlier release started.
  const earlier = settleEarlierBake(deps, inputs);
  if ("running" in earlier) return earlier.running;
  const { finished } = earlier;
  // 2. An AMI baked for exactly these images (an unchanged release, a rollback, or the bake just settled): pin it.
  const existing = findImage(deps, inputs.region, key);
  if (existing !== undefined) {
    pin(deps, inputs, existing, held.current);
    deps.log(`machine image ${existing} already holds these images; pinned`);
    return { status: existing === finished ? "baked" : "reused", ami: existing };
  }
  // 3. The earlier release's AMI is newer than the pin: it holds the previous images, so only the layers that changed are pulled.
  if (finished !== undefined) {
    pin(deps, inputs, finished, held.current);
    deps.log(`machine image ${finished} (the earlier release's images) baked and pinned`);
  }
  // 4. Start the bake for these images and return.
  return startBake(deps, inputs, pipeline.pipelineArn, key);
}

export async function ensureMachineImage(deps: MachineImageDeps, inputs: MachineImageInputs): Promise<MachineImageResult> {
  try {
    return runStep(deps, inputs);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // The pin stays as it was; a worker on another image pulls the layers it lacks.
    deps.log(`${MACHINE_IMAGE_NOT_BAKED}: ${reason}`);
    return { status: "not-baked", reason };
  }
}

export interface MachineImageStepInputs {
  runner: MachineImageAws;
  region: string;
  workerImage: string;
  /** Reads are thunks: any of them may throw, and a throw only ends the step (never the release). */
  readExecutorImage: () => string | undefined;
  readBootScript: () => string;
  log: (line: string) => void;
}

/** What release-production.ts calls: every read of the step (stack parameters, boot.sh) happens inside the never-fail block. */
export async function releaseMachineImageStep(step: MachineImageStepInputs): Promise<MachineImageResult> {
  try {
    return await ensureMachineImage({ runner: step.runner, log: step.log }, {
      region: step.region,
      settingsPrefix: "/agentx/production/",
      workerImage: step.workerImage,
      executorImage: step.readExecutorImage(),
      verifierImage: verifierImageOf(step.readBootScript()),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    step.log(`${MACHINE_IMAGE_NOT_BAKED}: ${reason}`);
    return { status: "not-baked", reason };
  }
}
