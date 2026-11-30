import { createHash } from "node:crypto";

// MACHINE-IMAGE: what the baked worker machine image, boot.sh and the release step agree on. No imports besides node:crypto, so the release script can load it before the build.

/** Where the image holds Docker's store with the worker, executor and verifier images (packages/worker/ec2/machine-image.sh writes it, boot.sh's seed_docker_store reads it). */
export const MACHINE_IMAGE_SEED_DIR = "/opt/rovara/docker-seed";
/** The AMI tag that says which images (and which recipe) an AMI was baked for. */
export const MACHINE_IMAGE_KEY_TAG = "rovara:image-key";
/** The stack the pipeline lives in (infra/lib/machine-image.ts); the release step does nothing when it does not exist. */
export const MACHINE_IMAGE_STACK = "AgentXMachineImage";
/** What the release prints when no image was baked: the machine boots from the stock image and pulls, exactly as before. */
export const MACHINE_IMAGE_NOT_BAKED = "MACHINE-IMAGE-NOT-BAKED";

/** The verifier image ref boot.sh pulls at every boot, read from boot.sh itself: the one place it is written. */
export function verifierImageOf(bootScript: string): string {
  const ref = /^readonly CONTAINED_IMAGE=(\S+)$/m.exec(bootScript)?.[1];
  if (ref === undefined || !/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(ref)) throw new Error("boot.sh has no pinned CONTAINED_IMAGE");
  return ref;
}

/** The key of one AMI: the exact images it holds and the recipe version that baked them. The same inputs give the same key, so an unchanged release (or a rollback) finds its AMI. */
export function machineImageKey(inputs: { workerImage: string; executorImage: string | undefined; verifierImage: string; recipeVersion: string }): string {
  const parts = [inputs.workerImage, inputs.executorImage === undefined || inputs.executorImage === "" ? "none" : inputs.executorImage, inputs.verifierImage, inputs.recipeVersion];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}
