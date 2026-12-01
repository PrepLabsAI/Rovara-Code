import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CfnOutput, type Stack } from "aws-cdk-lib";

/**
 * What the single release pipeline records on the gateway stack it deploys (#1478 phase 2: the gateway is deployed from Code's commit, by Code's CDK app). The pipeline passes
 * `-c rovaraCodeSha=<the 40-hex Code commit the gateway image was built from>`; then, inside the same change set, the gateway carries:
 *  - the output `DeployedCodeSha`: the Code commit this stack was last deployed from. It adds no resource row, rolls back with the stack, and so cannot name a newer Code than the one
 *    live. The release pipeline's rollback and its floors read it to name the gateway by its Code commit. (The older `DeployedCloudSha` output, written while Cloud deployed the
 *    gateway, is not written any more: the Cloud sha is read from Cloud's web stack only.)
 *  - the output `GatewayClientVersion`: the version of packages/gateway-client in the tree being synthesized, the same tree the gateway image is built from. The settings service's
 *    release (Cloud) reads it from the target account and stops when it was built with a newer gateway-client ("ship the Code release first"; the judgement is the package's own
 *    release-guard module). It is written exactly when DeployedCodeSha is, so it too names only what is live and rolls back with the stack.
 *  - `ServiceArn` (the Fargate service), which the pipeline's settled gate reads to find the ECS service without a stack-resource listing.
 * Without the context neither output exists: a hand deploy, and every template pinned by a test, is byte for byte what it was.
 */
export const CODE_SHA_CONTEXT_KEY = "rovaraCodeSha";
export const DEPLOYED_CODE_SHA_OUTPUT = "DeployedCodeSha";
export const GATEWAY_SERVICE_ARN_OUTPUT = "ServiceArn";
/** Spelled out here (infra does not import the package); packages/gateway-client/src/release-guard.ts holds the same name and a test keeps the two equal. */
export const GATEWAY_CLIENT_VERSION_OUTPUT = "GatewayClientVersion";
const GATEWAY_CLIENT_MANIFEST = "packages/gateway-client/package.json";

/** The gateway-client version of the tree being synthesized (the working directory is that tree's root, as for every other file infra reads). */
export function gatewayClientVersion(): string {
  const version = (JSON.parse(readFileSync(resolve(process.cwd(), GATEWAY_CLIENT_MANIFEST), "utf8")) as { version?: unknown }).version;
  if (typeof version !== "string" || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version)) throw new Error(`${GATEWAY_CLIENT_MANIFEST} has no x.y.z version`);
  return version;
}

/** The sha named by the context: undefined when absent; a malformed value stops the synth (an output that names no commit would be worse than none). */
export function codeShaContext(stack: Stack): string | undefined {
  const value = stack.node.tryGetContext(CODE_SHA_CONTEXT_KEY) as unknown;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/u.test(value)) throw new Error(`${CODE_SHA_CONTEXT_KEY} must be a 40-character lowercase hex commit sha`);
  return value;
}

/** Adds the DeployedCodeSha output when the pipeline named the commit. Returns whether it did. */
export function addDeployedCodeSha(stack: Stack): boolean {
  const sha = codeShaContext(stack);
  if (sha === undefined) return false;
  new CfnOutput(stack, DEPLOYED_CODE_SHA_OUTPUT, { value: sha, description: "The Code commit this stack was deployed from (written by the release pipeline; read by its rollback floors)" });
  new CfnOutput(stack, GATEWAY_CLIENT_VERSION_OUTPUT, { value: gatewayClientVersion(), description: "The gateway-client package version this stack's image holds (read by the settings service's release: ship the Code release first)" });
  return true;
}
