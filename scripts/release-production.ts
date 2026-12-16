import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
// Nothing from packages/ is imported at the top of this file: the release builds run `npm ci` and then this script on a fresh checkout, with no `dist/` anywhere, and contracts source reaches
// workspace packages through their built `dist/` (F3 cut 1). The two contracts constants it needs, and the public API URL names and guards (loadPublicApiUrlContracts), are loaded after the build step below.
import {
  Runner,
  IMAGE_PLATFORM,
  assertDigestImage,
  buildAndPushImage,
  buildAndPushWorker,
  describeStack,
  ensureRepository,
  optionalControlPlaneParameters,
  parseReleaseArgs,
  profileArgs,
  runTests,
  smokeTestExecutor,
  stackExists,
  stackOutput,
  stackParameter,
  verifyRepositoryImage,
  type ReleaseManifest,
  type ReleaseOptions,
  type StackDescription,
} from "./release-common.js";
import { assertVcpuQuotaCoversCap, deployBehindProtectedGate } from "./release-protected-gate.js";

// Set by releaseProduction once the build has run (see the comment at the top of this file); deployControlPlane runs only after that.
let CONTROL_PLANE_FOUNDATION_PARAMETERS: readonly string[] = [];
// CODE-PUBLIC-URL: the address stack's names and the PublicApiUrl guards, from packages/contracts. Not imported at the top (see the comment at the top of this file): loadPublicApiUrlContracts sets them once
// the build has run, before readPublicApiInputs, plannedPublicApiUrl or deployControlPlane use any of them. contracts/src/api-address.ts and public-api-url.ts import only zod, never a package's dist/.
const NOT_LOADED = "loadPublicApiUrlContracts must run (after the build) before the public API URL is planned";
let LEGACY_ADDRESS_STACK_NAME = "";
let PUBLIC_API_ORIGIN_OUTPUT = "";
let PUBLIC_API_URL_PARAMETER = "";
let publicApiUrlChangeWarning: (current: string | undefined, proposed: string | undefined) => string | undefined = () => { throw new Error(NOT_LOADED); };
let resolvePublicApiUrl: (input: { addressOrigin: string | undefined; proposed?: string | undefined; required?: boolean }) => string | undefined = () => { throw new Error(NOT_LOADED); };

// The release data (scripts/release-data/control-plane.ts) reaches packages/contracts through the model register (a leaf module with no imports), so, like the contracts above, it is loaded after the build.
/** What scripts/release-data/settings.ts plans for the whole release (see ReleasePlan there). */
interface SettingsPlanApi { controlPlaneArguments: string[]; orchestratorArguments: string[]; suppliedNames: readonly string[]; signInChanges: readonly string[]; report: string }
interface ReleaseDataApi {
  releaseEnvironmentFor(account: string, betaAccount: string | undefined): "beta" | "production";
  controlPlaneContextArguments(env: "beta" | "production"): string[];
  controlPlaneParameterArguments(env: "beta" | "production", stack: string): string[];
  parameterWasNowLines(env: "beta" | "production", deployed: (name: string) => string | undefined): string[];
  CONTROL_PLANE_RELEASE_PARAMETERS: Readonly<Record<"beta" | "production", Readonly<Record<string, string>>>>;
  MACHINE_INSTALL_VCPU: Readonly<Record<"beta" | "production", number>>;
  foundationOpenPhaseProblem(env: "beta" | "production", recorded: string | undefined): string | undefined;
  runtimeParameterArguments(stack: string): string[];
  releasesExecutorImage(env: "beta" | "production"): boolean;
  runtimeParameterWasNowLines(deployed: (name: string) => string | undefined): string[];
  releaseSettingsPlan(input: {
    env: "beta" | "production"; controlPlaneStack: string; orchestratorStack: string; controlPlane: StackDescription | undefined; orchestrator: StackDescription | undefined;
    environment: NodeJS.ProcessEnv; nowMs: number;
  }): SettingsPlanApi;
  assertSignInConfirmed(plan: SettingsPlanApi, confirmed: boolean): void;
  withoutParameters(args: readonly string[], stack: string, names: readonly string[]): string[];
}
let releaseData: ReleaseDataApi | undefined;
const loadedReleaseData = (): ReleaseDataApi => {
  if (releaseData === undefined) throw new Error(NOT_LOADED);
  return releaseData;
};

/** Loads the public API URL names and guards, and the release data. Idempotent; releaseProduction calls it right after `npm run build`, a test calls it before `plannedPublicApiUrl`. */
export async function loadPublicApiUrlContracts(): Promise<void> {
  releaseData = await import("./release-data/control-plane.js");
  ({ LEGACY_ADDRESS_STACK_NAME, PUBLIC_API_ORIGIN_OUTPUT } = await import("../packages/contracts/src/api-address.js"));
  ({ PUBLIC_API_URL_PARAMETER, publicApiUrlChangeWarning, resolvePublicApiUrl } = await import("../packages/contracts/src/public-api-url.js"));
}
const DEFAULT_REPOSITORY = "agentx-worker-production";
const CONTROL_PLANE_STACK = "AgentXControlPlane";
const FOUNDATION_STACK = "AgentXProductionFoundation";
// The runtime stack holds the EC2 worker settings.
const RUNTIME_STACK = "AgentXProductionRuntime";
export const SLACK_ORCHESTRATOR_STACK = "AgentXSlackOrchestrator";
export const SLACK_ORCHESTRATOR_REPOSITORY = "agentx-slack-orchestrator";
// #1277: the firewall setting the live foundation was deployed with (infra/lib/agent-dns-firewall.ts; tests/contract/release-dns-firewall.test.ts keeps the names in step). Not
// imported from infra: this script loads before the build.
const DNS_FIREWALL_CONTEXT_KEY = "agentxDnsFirewall";
// What the sign-in page calls the environment (infra/lib/signin-env-label.ts SIGNIN_ENV_LABEL_CONTEXT_KEY; tests/contract/signin-environment-label.test.ts keeps the names in step). The legacy
// deployment is "production" to the API in every account, so the beta release names itself here; production's release passes nothing.
export const SIGNIN_ENV_LABEL_CONTEXT_KEY = "agentxSigninEnvLabel";
const EGRESS_ALLOW_DOMAINS_CONTEXT_KEY = "agentxEgressAllowDomains";
const DNS_FIREWALL_MODE_OUTPUT = "DnsFirewallMode";
const EGRESS_ALLOW_DOMAINS_OUTPUT = "EgressAllowDomains";
// INFRA-BETA-1130: the legacy install's recorded open phase (infra/lib/open-phase-resolver.ts; tests/contract/release-open-phase.test.ts keeps the names in step), replayed the same way.
const OPEN_PHASE_CONTEXT_KEY = "agentxOpenPhase";
const OPEN_PHASE_OUTPUT = "OpenPhase";
// CODE-PUBLIC-URL: --require-public-api-address refuses a release that has no address stack to take the permanent address from; --confirm-public-api-url-change names the issuer change a first or changed address is.
const PRODUCTION_FLAGS = ["--reuse-unchanged-worker", "--require-existing-foundation", "--create-slack-orchestrator", "--require-public-api-address", "--confirm-public-api-url-change", "--confirm-sign-in-change"];
// CANARY-SESSION (arch ruling 2026-11-25): the beta canary's session function is placed by hand, in beta only. Not imported from packages/ or infra (this script loads before the build):
// tests/contract/canary-session-production.test.ts keeps these in step with packages/contracts/src/canary-session-placement.ts and infra/lib/release-pipeline.ts (the beta project's BETA_RELEASE_ROLE_ARN variable).
const CANARY_PLACEMENT_PREFIX = "CanarySession";
const CANARY_PLACEMENT_ENVIRONMENT_PARAMETER = "CanarySessionPlacementEnvironment";
// The beta release project (and only it) has this variable: the beta release role's ARN, built from the pipeline stack's BetaAccountId parameter. The beta ACCOUNT is read from it; no account id is written in any file.
const BETA_RELEASE_ROLE_VARIABLE = "BETA_RELEASE_ROLE_ARN";
const RELEASE_TAG_PATTERN = /^release-\d{8}T\d{6}Z-([a-f0-9]{7,40})$/;

// Every path that environments/base/Dockerfile copies into the worker image, plus the build files.
export const WORKER_IMAGE_INPUTS = [
  "environments/base/Dockerfile",
  "environments/base/mise.toml",
  "environments/base/poetry-requirements.txt",
  "environments/base/rovara-ruby",
  ".dockerignore",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "packages/code-api",
  "packages/gateway-client",
  "packages/contracts",
  "packages/environment",
  "packages/model-runtime",
  "packages/verifier",
  "upstream/e2e-0.20.0.tgz",
  "packages/stacks",
  "packages/worker",
  "packages/cli/package.json",
  "packages/orchestrator/package.json",
  "packages/broker/package.json",
  "packages/gateway/package.json",
  "packages/model-gateway/package.json",
  "packages/mcp/package.json",
  "packages/slack-service/package.json",
  "packages/aws-adapters/package.json",
  "packages/testing/package.json",
  "infra/package.json",
] as const;

// Every path that environments/e2e-executor/Dockerfile copies into the browser executor image, plus the build files.
export const EXECUTOR_IMAGE_INPUTS = [
  "environments/e2e-executor/Dockerfile",
  ".dockerignore",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "packages/code-api",
  "packages/contracts",
  "packages/verifier",
  "upstream/e2e-0.20.0.tgz",
  "environments/e2e-executor/firebase-tools/package.json",
  "environments/e2e-executor/firebase-tools/package-lock.json",
  "packages/model-runtime/package.json",
  "packages/environment/package.json",
  "packages/gateway/package.json",
  "packages/mcp/package.json",
  "packages/worker/package.json",
  "packages/cli/package.json",
  "packages/orchestrator/package.json",
  "packages/broker/package.json",
  "packages/aws-adapters/package.json",
  "packages/testing/package.json",
  "packages/slack-service/package.json",
  "infra/package.json",
] as const;

// Every path that environments/slack/Dockerfile copies into the Slack orchestrator image, plus the build files.
export const SLACK_ORCHESTRATOR_IMAGE_INPUTS = [
  "environments/slack/Dockerfile",
  ".dockerignore",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "packages/code-api",
  "packages/gateway-client",
  "packages/contracts",
  "packages/environment/package.json",
  "packages/model-runtime",
  "packages/verifier/package.json",
  "upstream/e2e-0.20.0.tgz",
  "packages/orchestrator",
  "packages/slack-service",
  "packages/cli/package.json",
  "packages/worker/package.json",
  "packages/broker/package.json",
  "packages/gateway/package.json",
  "packages/model-gateway/package.json",
  "packages/mcp/package.json",
  "packages/aws-adapters/package.json",
  "packages/testing/package.json",
  "packages/stacks/package.json",
  "infra/package.json",
] as const;

export interface ProductionReleaseOptions extends ReleaseOptions {
  reuseUnchangedWorker: boolean;
  requireExistingFoundation: boolean;
  createSlackOrchestrator: boolean;
  /** CODE-PUBLIC-URL: this install is declared to have an address stack (AgentXApiAddress); a release without one is refused. */
  requirePublicApiAddress: boolean;
  /** CODE-PUBLIC-URL: the operator confirms that a first or changed PublicApiUrl is an issuer change (Cloud's CodeUrl moves in the same window). */
  confirmPublicApiUrlChange: boolean;
  /** M5b: the operator has read the was/now lines and confirms that a sign-in setting differing from the live stack (a pool, an audience, an admin claim, a Slack team, a client, a method on or off) is meant. */
  confirmSignInChange: boolean;
}

export interface ProductionReleaseManifest extends ReleaseManifest {
  deploymentMode: "ec2-ebs";
  modelProvider: string;
  modelId: string;
  slackOrchestratorImage?: string;
}

interface DeployedImage {
  label: string;
  stack: string;
  parameter: string;
  repository: string;
  repositoryUri: string;
  inputs: readonly string[];
}

export function parseProductionReleaseArgs(
  argv: readonly string[],
  environment = process.env,
): ProductionReleaseOptions {
  const options = parseReleaseArgs(argv, environment, PRODUCTION_FLAGS);
  return {
    ...options,
    ...(argv.includes("--repository") ? {} : { repository: DEFAULT_REPOSITORY }),
    reuseUnchangedWorker: argv.includes("--reuse-unchanged-worker"),
    requireExistingFoundation: argv.includes("--require-existing-foundation"),
    createSlackOrchestrator: argv.includes("--create-slack-orchestrator"),
    requirePublicApiAddress: argv.includes("--require-public-api-address"),
    confirmPublicApiUrlChange: argv.includes("--confirm-public-api-url-change"),
    confirmSignInChange: argv.includes("--confirm-sign-in-change"),
  };
}

function describeIfExists(runner: Runner, region: string, stack: string): StackDescription | undefined {
  return stackExists(runner, region, stack) ? describeStack(runner, region, stack) : undefined;
}

/** CODE-PUBLIC-URL: what plannedPublicApiUrl needs, read once from AWS (read-only) before anything is deployed. */
function readPublicApiInputs(runner: Runner, options: ProductionReleaseOptions): Parameters<typeof plannedPublicApiUrl>[0] {
  return {
    address: describeIfExists(runner, options.region, LEGACY_ADDRESS_STACK_NAME),
    controlPlane: describeIfExists(runner, options.region, CONTROL_PLANE_STACK),
    foundation: describeIfExists(runner, options.region, FOUNDATION_STACK),
    proposed: process.env.AGENTX_PUBLIC_API_URL,
    required: options.requirePublicApiAddress,
    confirmChange: options.confirmPublicApiUrlChange,
  };
}

/** The control plane deploy's `--parameters` for PublicApiUrl: none while the release sends nothing. */
function publicApiUrlArguments(publicApiUrl: string | undefined): string[] {
  return publicApiUrl === undefined ? [] : ["--parameters", `${CONTROL_PLANE_STACK}:${PUBLIC_API_URL_PARAMETER}=${publicApiUrl}`];
}

/** Where the Slack orchestrator reaches the control plane: the permanent address where the install has one (its host is on the firewall's list, checked by plannedPublicApiUrl), else the API's own host. */
function orchestratorControlPlaneUrl(publicApiUrl: string | undefined, apiEndpoint: () => string): string {
  return publicApiUrl === undefined || publicApiUrl === "" ? apiEndpoint() : publicApiUrl;
}

function assertChangeConfirmed(controlPlane: StackDescription | undefined, value: string, confirmed: boolean): void {
  if (controlPlane === undefined) return;
  const warning = publicApiUrlChangeWarning(stackParameter(controlPlane, PUBLIC_API_URL_PARAMETER) ?? "", value);
  if (warning !== undefined && !confirmed) throw new Error(`${warning}; nothing was changed. Pass --confirm-public-api-url-change once Cloud's CodeUrl is ready to move`);
}

function assertFirewallAllows(foundation: StackDescription | undefined, value: string): void {
  if (foundation === undefined || value === "" || foundation.Outputs?.some((output) => output.OutputKey === "ProjectAllowListId") !== true) return;
  const onFirewall = stackParameter(foundation, PUBLIC_API_URL_PARAMETER) ?? "";
  if (onFirewall === value) return;
  throw new Error(`${FOUNDATION_STACK}'s DNS firewall allows ${onFirewall === "" ? "no public API host" : onFirewall} but this release's PublicApiUrl is ${value}: workers and the Slack orchestrator could not reach the control plane. Deploy the foundation with ${PUBLIC_API_URL_PARAMETER}=${value} first`);
}

/**
 * CODE-PUBLIC-URL (DEC 254zzz505, rev 9.2): the PublicApiUrl this release sends to the control plane (and expects of the foundation's DNS firewall), or undefined to send nothing (an install
 * with no address stack, which keeps its raw API host: no behaviour change). Where the address stack exists its PublicApiOrigin output is the only value a create or an update may carry:
 * an empty output, or an `AGENTX_PUBLIC_API_URL` that is empty or differs from it, is refused (a rebuilt control plane would otherwise get the empty default and fall back to the raw host).
 * A first or changed value on a running control plane is an issuer change and needs the explicit confirm. Where the foundation has the DNS firewall, its PublicApiUrl must already be the same
 * value: production runs it in `block`, and without the host on its allow list every worker callback and every Slack orchestrator call would be refused.
 */
export function plannedPublicApiUrl(input: {
  address: StackDescription | undefined;
  controlPlane: StackDescription | undefined;
  foundation: StackDescription | undefined;
  proposed: string | undefined;
  required: boolean;
  confirmChange: boolean;
}): string | undefined {
  const origin = input.address === undefined ? undefined : input.address.Outputs?.find((output) => output.OutputKey === PUBLIC_API_ORIGIN_OUTPUT)?.OutputValue ?? "";
  const value = resolvePublicApiUrl({ addressOrigin: origin, proposed: input.proposed, required: input.required });
  if (value === undefined) return undefined;
  assertChangeConfirmed(input.controlPlane, value, input.confirmChange);
  assertFirewallAllows(input.foundation, value);
  return value;
}

/** The beta account the release already knows: the account of the beta release role's ARN, which only the beta release project is given (infra/lib/release-pipeline.ts); undefined everywhere else. */
export function betaAccountFromEnvironment(environment: NodeJS.ProcessEnv): string | undefined {
  return /^arn:aws:iam::([0-9]{12}):role\/[A-Za-z0-9+=,.@_-]{1,64}$/u.exec(environment[BETA_RELEASE_ROLE_VARIABLE] ?? "")?.[1];
}

/**
 * The beta account the release data is decided against: the beta release role's account (the beta project), else the BETA_ACCOUNT_ID the production release project is given. Undefined when neither is set to a valid
 * value: the release then cannot tell beta from production, and `assertReleaseEnvironmentKnown` refuses (the release data, the install parameters and the model default, must never be chosen by a fallback to production).
 */
export function knownBetaAccount(environment: NodeJS.ProcessEnv): string | undefined {
  return betaAccountFromEnvironment(environment) ?? /^([0-9]{12})$/u.exec(environment.BETA_ACCOUNT_ID ?? "")?.[1];
}

/**
 * Refuses, before anything is built, pushed or deployed, a release that cannot tell which environment it is (no beta account is known: BETA_RELEASE_ROLE_ARN in the beta project, BETA_ACCOUNT_ID in the production project),
 * and a release whose BETA_ACCOUNT_ID is the very account it runs in: only the production release project holds that variable, and it never runs in the beta account (it would read as beta and write beta's install parameters).
 */
export function assertReleaseEnvironmentKnown(environment: NodeJS.ProcessEnv, account: string): void {
  if (knownBetaAccount(environment) === undefined) {
    throw new Error("this release cannot tell beta from production: neither BETA_RELEASE_ROLE_ARN (the beta release project) nor BETA_ACCOUNT_ID (a 12-digit account id, the production release project) is set. The install parameters and the model default depend on it, so nothing was changed. For a production release run by hand, set BETA_ACCOUNT_ID to the beta account id.");
  }
  if (environment.BETA_ACCOUNT_ID === account) {
    throw new Error("BETA_ACCOUNT_ID is the account this release runs in: the production release never runs in the beta account (the beta release holds BETA_RELEASE_ROLE_ARN instead), so nothing was changed.");
  }
}

/**
 * CANARY-SESSION, the production lock (arch ruling 2026-11-25 condition 2; THE SECOND LOCK, the first being the template's condition): refuses, before anything is built or deployed, (1) a release whose
 * own parameter set names a CanarySession* parameter (a release never places the function: a hand change set does, in beta), and (2) any release that does not run IN the beta account when the live
 * control plane holds a non-empty CanarySession* parameter. "In the beta account" is decided by the caller identity's ACCOUNT against the beta account the release already knows
 * (`betaAccountFromEnvironment`), never by a profile name: a local profile called anything, pointing at production, gets no exemption. `cdk deploy` keeps the deployed value of every parameter it is
 * not given, so without (2) a production stack that ever got the value would keep the function through every release. The handler's checks are a consistency check plus data checks, not a lock.
 */
export function assertNoCanaryPlacement(input: { account: string; betaAccount: string | undefined; controlPlane: StackDescription | undefined; planned: readonly string[] }): void {
  const planned = input.planned.filter((argument) => argument.includes(`:${CANARY_PLACEMENT_PREFIX}`));
  if (planned.length > 0) throw new Error(`this release's parameters name ${CANARY_PLACEMENT_PREFIX}* (${planned.map((argument) => argument.slice(argument.indexOf(":") + 1, argument.indexOf("="))).join(", ")}): a release never places the canary session function, only a hand change set in beta does; nothing was changed`);
  if ((input.betaAccount !== undefined && input.account === input.betaAccount) || input.controlPlane === undefined) return;
  const placed = (input.controlPlane.Parameters ?? []).filter((parameter) => (parameter.ParameterKey ?? "").startsWith(CANARY_PLACEMENT_PREFIX) && (parameter.ParameterValue ?? "") !== "");
  if (placed.length > 0) {
    throw new Error(`${CONTROL_PLANE_STACK} holds ${placed.map((parameter) => parameter.ParameterKey).join(", ")}, but the canary session function exists only in beta and this release is not running in the beta account (${CANARY_PLACEMENT_ENVIRONMENT_PARAMETER} must be empty here); nothing was changed`);
  }
}

export function releaseRevisionFromTags(tags: readonly string[]): string | undefined {
  for (const tag of tags) {
    const revision = RELEASE_TAG_PATTERN.exec(tag)?.[1];
    if (revision) return revision;
  }
  return undefined;
}

export function reusableWorkerImage(
  runner: Runner,
  options: ReleaseOptions,
  repositoryUri: string,
): string | undefined {
  return reusableImage(runner, options, {
    label: "worker",
    stack: RUNTIME_STACK,
    parameter: "WorkerImageUri",
    repository: options.repository,
    repositoryUri,
    inputs: WORKER_IMAGE_INPUTS,
  });
}

/**
 * The platform the registry holds for a digest in a private ECR repository ("linux/amd64"), or undefined when it cannot be read or is not one plain image (an index lists several).
 * Reads the image manifest, then the config blob it names, which carries `os` and `architecture`.
 */
export function deployedImagePlatform(runner: Runner, options: ReleaseOptions, repository: string, digest: string): string | undefined {
  const manifest = runner.aws([
    "ecr", "batch-get-image", "--region", options.region, "--repository-name", repository, "--image-ids", `imageDigest=${digest}`,
    "--accepted-media-types", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json",
    "--query", "images[0].imageManifest", "--output", "text",
  ], true);
  if (manifest.status !== 0) return undefined;
  let configDigest: unknown;
  try { configDigest = (JSON.parse(manifest.stdout) as { config?: { digest?: unknown } }).config?.digest; } catch { return undefined; }
  if (typeof configDigest !== "string") return undefined;
  const url = runner.aws(["ecr", "get-download-url-for-layer", "--region", options.region, "--repository-name", repository, "--layer-digest", configDigest, "--query", "downloadUrl", "--output", "text"], true);
  if (url.status !== 0 || url.stdout.trim() === "") return undefined;
  const config = runner.capture("curl", ["-fsSL", url.stdout.trim()], true);
  if (config.status !== 0) return undefined;
  try {
    const { os, architecture } = JSON.parse(config.stdout) as { os?: unknown; architecture?: unknown };
    return typeof os === "string" && typeof architecture === "string" ? `${os}/${architecture}` : undefined;
  } catch { return undefined; }
}

export function reusableImage(runner: Runner, options: ReleaseOptions, image: DeployedImage): string | undefined {
  const build = (reason: string): undefined => {
    process.stdout.write(`\nBuilding a new ${image.label} image: ${reason}.\n`);
    return undefined;
  };
  if (!stackExists(runner, options.region, image.stack)) {
    return build(`${image.stack} is not deployed`);
  }
  const deployedImage = stackParameter(describeStack(runner, options.region, image.stack), image.parameter);
  if (!deployedImage?.startsWith(`${image.repositoryUri}@sha256:`)) {
    return build(`the deployed image ${deployedImage ?? "(none)"} is not in ${image.repositoryUri}`);
  }
  const digest = deployedImage.slice(deployedImage.indexOf("@") + 1);
  const described = runner.aws([
    "ecr",
    "describe-images",
    "--region",
    options.region,
    "--repository-name",
    image.repository,
    "--image-ids",
    `imageDigest=${digest}`,
    "--query",
    "imageDetails[0].imageTags",
    "--output",
    "json",
  ], true);
  if (described.status !== 0) {
    return build(`ECR could not describe the deployed image ${digest}`);
  }
  const revision = releaseRevisionFromTags((JSON.parse(described.stdout) as string[] | null) ?? []);
  if (!revision) {
    return build(`the deployed image ${digest} has no release-<time>-<commit> tag`);
  }
  if (runner.capture("git", ["cat-file", "-e", `${revision}^{commit}`], true).status !== 0) {
    return build(`the deployed commit ${revision} is not in this checkout's history`);
  }
  const diff = runner.capture("git", ["diff", "--quiet", revision, "HEAD", "--", ...image.inputs], true);
  if (diff.status === 1) return build(`${image.label} image inputs changed since ${revision}`);
  if (diff.status !== 0) return build(`git could not compare ${revision} with HEAD`);
  // The inputs are unchanged, but the deployed bytes must also be what this release runs: an image built for another platform (the last arm64 release, a rollback) is rebuilt, never reused.
  const platform = deployedImagePlatform(runner, options, image.repository, digest);
  if (platform !== IMAGE_PLATFORM) return build(`the deployed ${image.label} image is ${platform ?? "of a platform the registry did not say"}, not ${IMAGE_PLATFORM}`);
  process.stdout.write(
    `\nReusing deployed ${image.label} image ${deployedImage}: no ${image.label} image inputs changed since ${revision}.\n`,
  );
  return deployedImage;
}

/**
 * INFRA-BETA-1130: the browser executor image of an install that has one. Until now no release built it: beta's ExecutorImageUri was pushed by hand once (an arm64-only index), so its
 * x86 workers could not pull it ("optional executor image unavailable") and the machine image bake refused it. An install whose ExecutorImageUri is absent gets nothing; one that says `none` gets nothing
 * unless the release data says its environment publishes the executor (`publishWhenNone`: beta and production both, EXECUTOR_IMAGE_RELEASE, so production matches beta); any other install gets the executor built for IMAGE_PLATFORM from this commit, smoke-tested and pushed like the worker (buildAndPushImage refuses another platform
 * before anything is pushed), or the deployed one reused when its inputs are unchanged AND the registry says it is IMAGE_PLATFORM (an arm-only index is never reused). Any failure of that
 * (the smoke included) never fails the release: it prints EXECUTOR-NOT-UPDATED and returns undefined, so the deployed value stays.
 */
export async function releaseExecutorImage(
  runner: Runner,
  options: ReleaseOptions & { reuseUnchangedWorker: boolean },
  repositoryUri: string,
  revision: string,
  runtime: StackDescription | undefined,
  /** Release data (`EXECUTOR_IMAGE_RELEASE`): this environment's release builds the executor even where the deployed ExecutorImageUri is still `none` (production's first). Never for a stack without the parameter. */
  publishWhenNone = false,
): Promise<string | undefined> {
  const deployed = runtime === undefined ? undefined : stackParameter(runtime, "ExecutorImageUri");
  if (deployed === undefined || (!publishWhenNone && (deployed === "" || deployed === "none"))) return undefined;
  // The executor is optional for a release (an install without one runs, and the machine image step is the same): a build or smoke failure must not stop every release, as #1775's
  // unproven smoke did. Nothing is pushed on a failed smoke (buildAndPushImage smokes before it pushes), the runtime keeps `deployed`, and the log says so unmistakably.
  try { return await buildOrReuseExecutorImage(runner, options, repositoryUri, revision); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const banner = "!".repeat(100);
    process.stdout.write(`\n${banner}\nEXECUTOR-NOT-UPDATED: ${reason.split("\n")[0]}\n`
      + `The runtime keeps its deployed executor, ${deployed}; no new executor image was deployed by this release. If that image is not a single linux/amd64 image (beta's hand-pushed one is arm64-only), x86 workers cannot pull it and browser and web-API checks stay unavailable until a release builds the executor.\n${banner}\n`);
    return undefined;
  }
}

async function buildOrReuseExecutorImage(runner: Runner, options: ReleaseOptions & { reuseUnchangedWorker: boolean }, repositoryUri: string, revision: string): Promise<string> {
  const image = (options.reuseUnchangedWorker
    ? reusableImage(runner, options, { label: "executor", stack: RUNTIME_STACK, parameter: "ExecutorImageUri", repository: options.repository, repositoryUri, inputs: EXECUTOR_IMAGE_INPUTS })
    : undefined)
    ?? await buildAndPushImage(runner, options, {
      repository: options.repository,
      repositoryUri,
      dockerfile: "environments/e2e-executor/Dockerfile",
      localName: "agentx-executor",
      // The release host's kernel may not report Seccomp_filters (CodeBuild, Linux before 5.9): the smoke then says what it could not verify instead of failing every release.
      smokeTest: (smokeRunner, built) => smokeTestExecutor(smokeRunner, built, { kernelMayLackFilterCount: true }),
    }, revision);
  assertDigestImage(image, repositoryUri);
  verifyRepositoryImage(runner, options, image);
  return image;
}

/**
 * The was / now line for the runtime's browser executor image, printed with the runtime's other install parameters before its deploy (production's first release with EXECUTOR_IMAGE_RELEASE moves it from `none`
 * to the image this release built). The image URIs are the ones the release log already prints when it builds or reuses an image.
 */
export function executorImageWasNowLine(deployed: string | undefined, released: string | undefined): string {
  const was = deployed === undefined || deployed === "" ? "not set" : deployed;
  if (released === undefined || released === deployed) return `  ExecutorImageUri: same (${was})`;
  return `  ExecutorImageUri: was ${was}, now ${released}`;
}

/** The runtime deploy's executor parameter: only when this release built or reused one (absent, `cdk deploy` keeps the deployed value). */
function executorImageArguments(executorImage: string | undefined): string[] {
  return executorImage === undefined ? [] : ["--parameters", `${RUNTIME_STACK}:ExecutorImageUri=${executorImage}`];
}

export async function releaseProduction(
  options: ProductionReleaseOptions,
): Promise<ProductionReleaseManifest | undefined> {
  if (options.dryRun) {
    process.stdout.write([
      "AgentX production release plan:",
      "1. Verify the working tree and run typecheck, lint and tests.",
      "2. Apply bounded retention and immutable tags to the production ECR repository.",
      options.reuseUnchangedWorker
        ? "3. Reuse the deployed worker digest when no worker image input changed; otherwise build, smoke-test and push a linux/amd64 worker."
        : "3. Build, smoke-test and push a linux/amd64 worker by immutable digest.",
      "3b. Where the release data says the environment has a browser executor image (beta and production both do; EXECUTOR_IMAGE_RELEASE) or the runtime already has one (ExecutorImageUri not none), reuse it when its inputs are unchanged and it is linux/amd64; otherwise build, smoke-test and push a linux/amd64 executor.",
      options.requireExistingFoundation
        ? "4. Refuse to continue unless the protected VPC/EBS capacity foundation already exists."
        : "4. Create the protected VPC/EBS capacity foundation only when it does not exist.",
      "5. Refuse foundation drift on routine releases; publish the EC2 worker image and model settings to SSM.",
      "5b. Where AgentXApiAddress exists, refuse an empty or different PublicApiUrl, and a foundation firewall that does not allow its host.",
      "5c. Deploy AgentXMachineImage (created by the first release, the same in every environment), pin the machine image holding these images (or the one an earlier release baked) and start the bake for these images without waiting; a failure only warns.",
      "6. Update the control plane after the worker settings.",
      "6a. Right after the control plane deploy, invoke the automatic renewal's daily `due` check once (it renews the browser and API test machine when the images changed or a registration is near its end); a failure, or a renewal not installed, only warns.",
      options.createSlackOrchestrator
        ? "7. Build or reuse the Slack orchestrator image and create or update AgentXSlackOrchestrator."
        : "7. If AgentXSlackOrchestrator exists, build or reuse its image and update it; otherwise skip it.",
      "8. Do not register, prepare, rewrite, stop, or migrate any workspace.",
      "",
    ].join("\n"));
    return undefined;
  }

  const runner = new Runner(options);
  const revision = runner.capture("git", ["rev-parse", "HEAD"]).stdout.trim();
  if (!options.allowDirty) {
    const dirty = runner.capture("git", ["status", "--porcelain"]).stdout.trim();
    if (dirty) throw new Error("working tree is dirty; commit changes or pass --allow-dirty explicitly");
  }
  if (!options.skipChecks) {
    runner.run("npm", ["run", "typecheck"]);
    runner.run("npm", ["run", "lint"]);
    runTests(runner);
  }

  const identity = JSON.parse(
    runner.aws(["sts", "get-caller-identity", "--output", "json"]).stdout,
  ) as { Account?: string };
  if (!identity.Account) throw new Error("AWS did not return an account ID");
  // The release data depends on knowing beta from production: refused before anything is built, pushed or deployed when no beta account is known (no fallback to production).
  assertReleaseEnvironmentKnown(process.env, identity.Account);
  // CANARY-SESSION: decided before anything is built, pushed or deployed, so a refusal leaves AWS as it was.
  assertNoCanaryPlacement({ account: identity.Account, betaAccount: betaAccountFromEnvironment(process.env), controlPlane: describeIfExists(runner, options.region, CONTROL_PLANE_STACK), planned: optionalControlPlaneParameters() });
  const repositoryUri = `${identity.Account}.dkr.ecr.${options.region}.amazonaws.com/${options.repository}`;
  ensureRepository(runner, options);

  const workerImage = options.workerImage
    ?? (options.reuseUnchangedWorker ? reusableWorkerImage(runner, options, repositoryUri) : undefined)
    ?? await buildAndPushWorker(runner, options, repositoryUri, revision);
  assertDigestImage(workerImage, repositoryUri);
  verifyRepositoryImage(runner, options, workerImage);

  runner.run("npm", ["run", "build"]);
  const { AGENTX_PROTOCOL_VERSION } = await import("../packages/contracts/src/protocol.js");
  ({ CONTROL_PLANE_FOUNDATION_PARAMETERS } = await import("../packages/contracts/src/session.js"));
  await loadPublicApiUrlContracts();
  if (!stackExists(runner, options.region, CONTROL_PLANE_STACK)) {
    throw new Error("AgentXControlPlane must exist before the worker settings are released");
  }
  const existingSettings = stackExists(runner, options.region, RUNTIME_STACK)
    ? describeStack(runner, options.region, RUNTIME_STACK)
    : undefined;
  // After the build: the executor's smoke test runs the verifier's built output.
  const executorImage = await releaseExecutorImage(runner, options, repositoryUri, revision, existingSettings,
    loadedReleaseData().releasesExecutorImage(loadedReleaseData().releaseEnvironmentFor(identity.Account, knownBetaAccount(process.env))));
  const modelProvider = process.env.AGENTX_MODEL_PROVIDER
    ?? (existingSettings ? stackParameter(existingSettings, "ModelProvider") : undefined);
  const modelId = process.env.AGENTX_MODEL_ID
    ?? (existingSettings ? stackParameter(existingSettings, "ModelId") : undefined);
  if (!modelProvider || !modelId) {
    throw new Error("AGENTX_MODEL_PROVIDER and AGENTX_MODEL_ID are required for the first production release");
  }

  // CODE-PUBLIC-URL: decided before anything is deployed, so a refusal leaves AWS as it was.
  const publicApiUrl = plannedPublicApiUrl(readPublicApiInputs(runner, options));
  // B1: a release that switches the install to mirrored test-service images refuses, before anything is deployed, while the starter copies are not in this account's registry.
  await assertTestServiceMirror(runner, options, identity.Account, describeIfExists(runner, options.region, CONTROL_PLANE_STACK));
  // M5b: every setting this release would change, as one was/now report for both stacks, before anything is deployed; a sign-in difference stops here unless confirmed.
  const settings = planReleaseSettings(runner, options, identity.Account);

  let firewallContext: string[] = [];
  if (!stackExists(runner, options.region, FOUNDATION_STACK)) {
    if (options.requireExistingFoundation) {
      throw new Error(`${FOUNDATION_STACK} does not exist; create it with a reviewed manual release first`);
    }
    deployFoundation(runner, options);
  } else {
    firewallContext = foundationFirewallContext(describeStack(runner, options.region, FOUNDATION_STACK));
    assertFoundationHasNoPendingChanges(runner, options, firewallContext);
  }
  const foundation = describeStack(runner, options.region, FOUNDATION_STACK);
  assertReleaseMatchesFoundationAndQuota(runner, options, identity.Account, foundation);

  // F4 (owner 2026-12-12): the install-wide OpenRouter secret is cleared on the runtime stack too; was/now printed before the deploy, like the control plane's.
  const runtimeData = loadedReleaseData();
  const deployedSetting = (name: string): string | undefined => (existingSettings === undefined ? undefined : stackParameter(existingSettings, name));
  process.stdout.write(`\nInstall parameters this release sets on ${RUNTIME_STACK}:\n${[...runtimeData.runtimeParameterWasNowLines(deployedSetting), executorImageWasNowLine(deployedSetting("ExecutorImageUri"), executorImage)].join("\n")}\n`);
  deployBehindProtectedGate({ runner, region: options.region, stack: RUNTIME_STACK, part: "runtime", outputsFile: "cdk.out/agentx-production-runtime-outputs.json", deployArguments: [
    "cdk",
    "deploy",
    RUNTIME_STACK,
    "--exclusively",
    "--app",
    "node infra/dist/bin/agentx.js",
    "--require-approval",
    "never",
    "-c",
    "agentxDeploymentMode=ec2-ebs",
    "-c",
    `agentxRegion=${options.region}`,
    ...firewallContext,
    ...profileArgs(options.profile),
    "--parameters",
    `${RUNTIME_STACK}:WorkerImageUri=${workerImage}`,
    ...executorImageArguments(executorImage),
    ...runtimeData.runtimeParameterArguments(RUNTIME_STACK),
    "--parameters",
    `${RUNTIME_STACK}:ModelProvider=${modelProvider}`,
    "--parameters",
    `${RUNTIME_STACK}:ModelId=${modelId}`,
  ] });

  // MACHINE-IMAGE (owner pick 10, PROD-CHECKLIST F3): the pipeline's own stack is part of every release, beta and production alike (never fails the release).
  deployMachineImageStack(runner, options, foundation);
  // MACHINE-IMAGE: starts the bake of the AMI holding these images and pins the one an earlier release started. It never fails the release: the import and every read are inside this promise
  // chain, and a throw anywhere only logs MACHINE-IMAGE-NOT-BAKED (the literal is repeated here because the import that holds the constant is itself inside the chain).
  await import("./release-machine-image.js")
    .then(({ releaseMachineImageStep }) => releaseMachineImageStep({
      runner,
      region: options.region,
      workerImage,
      readExecutorImage: () => stackParameter(describeStack(runner, options.region, RUNTIME_STACK), "ExecutorImageUri"),
      readBootScript: () => readFileSync(resolve("packages/worker/ec2/boot.sh"), "utf8"),
      log: (line) => process.stdout.write(`\n${line}\n`),
    }))
    .catch((error: unknown) => process.stdout.write(`\nMACHINE-IMAGE-NOT-BAKED: ${error instanceof Error ? error.message : String(error)}\n`));

  // The control plane goes last. The worker parses invocations strictly, so a broker that sends a
  // field an older worker image does not know about fails the task. Publishing the image first
  // means every worker booted after this point is the tolerant side of the window; a worker
  // already running keeps its image until the idle reaper stops it.
  deployControlPlane(runner, options, foundation, firewallContext, publicApiUrl, identity.Account, settings);
  // AUTOREQUALIFY: the images the browser and API test machine was qualified on may just have changed; start the same `due` check the daily schedule runs, so this release renews at once. Never fails the release.
  // After the control plane deploy, never before it: a renewal started earlier would run on while that deploy replaces the renewal Lambda's code and state machine under it (a run whose state the
  // new code cannot read strands its runner and its lock), and it would launch from the pin before the machine image step moved it. The literal is repeated for the catch because the import that holds the constant is itself inside the chain.
  await import("./release-requalify.js")
    .then(({ releaseRequalifyDueStep }) => releaseRequalifyDueStep({ runner, region: options.region, resourcePrefix: "agentx-production", log: (line) => process.stdout.write(`\n${line}\n`) }))
    .catch((error: unknown) => process.stdout.write(`\nREQUALIFY-NOT-STARTED: ${error instanceof Error ? error.message : String(error)}\n`));
  const slackOrchestratorImage = await releaseSlackOrchestrator(runner, options, identity.Account, revision, foundation, firewallContext, publicApiUrl, settings);

  const manifest: ProductionReleaseManifest = {
    releasedAt: new Date().toISOString(),
    gitRevision: revision,
    workerImage,
    controlPlaneUrl: stackOutput(describeStack(runner, options.region, CONTROL_PLANE_STACK), "ApiEndpoint"),
    protocolVersion: AGENTX_PROTOCOL_VERSION,
    region: options.region,
    accountId: identity.Account,
    deploymentMode: "ec2-ebs",
    modelProvider,
    modelId,
    ...(slackOrchestratorImage === undefined ? {} : { slackOrchestratorImage }),
  };
  mkdirSync(resolve("cdk.out"), { recursive: true });
  writeFileSync(
    resolve("cdk.out/agentx-production-release.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  );
  process.stdout.write(`\nAgentX production release complete:\n${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function releaseSlackOrchestrator(
  runner: Runner,
  options: ProductionReleaseOptions,
  accountId: string,
  revision: string,
  foundation: StackDescription,
  firewallContext: readonly string[],
  publicApiUrl: string | undefined,
  settings: SettingsPlanApi,
): Promise<string | undefined> {
  const exists = stackExists(runner, options.region, SLACK_ORCHESTRATOR_STACK);
  if (!exists && !options.createSlackOrchestrator) {
    process.stdout.write(
      `\nSkipping ${SLACK_ORCHESTRATOR_STACK}: it does not exist. Create it once with --create-slack-orchestrator.\n`,
    );
    return undefined;
  }
  const imageOptions: ReleaseOptions = { ...options, repository: SLACK_ORCHESTRATOR_REPOSITORY };
  const repositoryUri = `${accountId}.dkr.ecr.${options.region}.amazonaws.com/${SLACK_ORCHESTRATOR_REPOSITORY}`;
  ensureRepository(runner, imageOptions);
  const image = (options.reuseUnchangedWorker
    ? reusableImage(runner, imageOptions, {
        label: "Slack orchestrator",
        stack: SLACK_ORCHESTRATOR_STACK,
        parameter: "OrchestratorImageUri",
        repository: SLACK_ORCHESTRATOR_REPOSITORY,
        repositoryUri,
        inputs: SLACK_ORCHESTRATOR_IMAGE_INPUTS,
      })
    : undefined)
    ?? await buildAndPushImage(runner, imageOptions, {
      repository: SLACK_ORCHESTRATOR_REPOSITORY,
      repositoryUri,
      dockerfile: "environments/slack/Dockerfile",
      localName: "agentx-slack-orchestrator",
      smokeTest: smokeTestSlackOrchestrator,
    }, revision);
  assertDigestImage(image, repositoryUri);
  verifyRepositoryImage(runner, imageOptions, image);

  const controlPlane = describeStack(runner, options.region, CONTROL_PLANE_STACK);
  const parameter = (name: string, value: string) => ["--parameters", `${SLACK_ORCHESTRATOR_STACK}:${name}=${value}`];
  deployBehindProtectedGate({ runner, region: options.region, stack: SLACK_ORCHESTRATOR_STACK, part: "slackOrchestrator", outputsFile: "cdk.out/agentx-slack-orchestrator-outputs.json", deployArguments: [
    "cdk",
    "deploy",
    SLACK_ORCHESTRATOR_STACK,
    "--exclusively",
    "--app",
    "node infra/dist/bin/agentx.js",
    "--require-approval",
    "never",
    "-c",
    "agentxDeploymentMode=ec2-ebs",
    "-c",
    `agentxRegion=${options.region}`,
    ...firewallContext,
    ...profileArgs(options.profile),
    ...parameter("OrchestratorImageUri", image),
    ...parameter("OrchestratorImageRepositoryName", "agentx-slack-orchestrator"),
    ...parameter("TaskRoleArn", stackOutput(controlPlane, "SlackOrchestratorTaskRoleArn")),
    ...parameter("ControlPlaneUrl", orchestratorControlPlaneUrl(publicApiUrl, () => stackOutput(controlPlane, "ApiEndpoint"))),
    ...parameter("SlackRequestQueueUrl", stackOutput(controlPlane, "SlackRequestQueueUrl")),
    ...parameter("SlackThreadsTableName", stackOutput(controlPlane, "SlackThreadsTableName")),
    ...parameter("TurnRecordsTableName", stackOutput(controlPlane, "TurnRecordsTableName")),
    ...parameter("ThreadSessionBucketName", stackOutput(controlPlane, "SlackThreadSessionBucketName")),
    ...parameter("SlackSecretArn", stackOutput(controlPlane, "SlackSecretArn")),
    // #1131: the Slack service's alarms (FR-045) notify the control plane's alert topic.
    ...parameter("OperatorAlertsTopicArn", stackOutput(controlPlane, "OperatorAlertsTopicArn")),
    // Spec 062 Phase 7d: the channel API's queues and the built-in Slack adapter's commands, once the control plane has them.
    // #1171: and Slack company mode's inputs (the State table and the install's team), which the control plane outputs; the two switches keep their previous values.
    ...["ChannelRequestQueueUrl", "ChannelEventQueueUrl", "SlackAdapterCommandsUrl", "SlackAdapterSecretName", "SlackCompanyStateTableName", "SlackCompanyTeamId"].flatMap((name) => {
      const value = controlPlane.Outputs?.find((output) => output.OutputKey === name)?.OutputValue;
      return value ? parameter(name, value) : [];
    }),
    ...parameter("VpcId", stackOutput(foundation, "VpcId")),
    ...parameter("PrivateSubnetIds", stackOutput(foundation, "PrivateSubnetIds")),
    ...settings.orchestratorArguments,
  ] });
  return image;
}

async function smokeTestSlackOrchestrator(runner: Runner, image: string): Promise<void> {
  const script = [
    "await import('@agentx/orchestrator/orchestrator');",
    "await import('@agentx/orchestrator/control-plane-api');",
    "await import('/opt/agentx/packages/slack-service/dist/consumer.js');",
    "console.log('slack orchestrator modules ok');",
  ].join(" ");
  const result = runner.capture("docker", ["run", "--rm", image, "node", "--input-type=module", "-e", script], true);
  if (result.status !== 0 || !result.stdout.includes("slack orchestrator modules ok")) {
    process.stderr.write(result.stderr);
    throw new Error("Slack orchestrator image smoke test failed");
  }
}

function deployFoundation(runner: Runner, options: ReleaseOptions): void {
  runner.run("npx", [
    "cdk",
    "deploy",
    FOUNDATION_STACK,
    "--exclusively",
    "--app",
    "node infra/dist/bin/agentx.js",
    "--require-approval",
    "never",
    "-c",
    "agentxDeploymentMode=ec2-ebs",
    "-c",
    `agentxRegion=${options.region}`,
    ...profileArgs(options.profile),
    "--outputs-file",
    "cdk.out/agentx-production-foundation-outputs.json",
  ]);
}

/**
 * #1277: the CDK context that synthesizes the live foundation's DNS firewall, read from the outputs it was deployed with. A foundation with no firewall gives none (the legacy
 * default, off). A foundation that has a firewall but no recorded mode (deployed before #1277) is refused: guessing watch or block could switch the live last rule.
 */
export function foundationFirewallContext(foundation: StackDescription): string[] {
  const output = (key: string) => foundation.Outputs?.find((entry) => entry.OutputKey === key)?.OutputValue;
  const mode = output(DNS_FIREWALL_MODE_OUTPUT);
  if (mode === undefined) {
    if (output("ProjectAllowListId") !== undefined) {
      throw new Error(
        `${FOUNDATION_STACK} has a DNS firewall but does not record its mode; deploy it once with the -c ${DNS_FIREWALL_CONTEXT_KEY} and -c ${EGRESS_ALLOW_DOMAINS_CONTEXT_KEY} it was deployed with, so releases keep it`,
      );
    }
    return [];
  }
  if (mode !== "off" && mode !== "watch" && mode !== "block") throw new Error(`${FOUNDATION_STACK} output ${DNS_FIREWALL_MODE_OUTPUT} must be off, watch or block`);
  const domains = output(EGRESS_ALLOW_DOMAINS_OUTPUT);
  const openPhase = output(OPEN_PHASE_OUTPUT);
  if (openPhase !== undefined && openPhase !== "enabled") throw new Error(`${FOUNDATION_STACK} output ${OPEN_PHASE_OUTPUT} must be enabled or absent`);
  return [
    "-c", `${DNS_FIREWALL_CONTEXT_KEY}=${mode}`,
    ...(domains ? ["-c", `${EGRESS_ALLOW_DOMAINS_CONTEXT_KEY}=${domains}`] : []),
    ...(openPhase === undefined ? [] : ["-c", `${OPEN_PHASE_CONTEXT_KEY}=${openPhase}`]),
  ];
}

function assertFoundationHasNoPendingChanges(runner: Runner, options: ReleaseOptions, firewallContext: readonly string[]): void {
  const result = runner.capture("npx", [
    "cdk",
    "diff",
    FOUNDATION_STACK,
    "--app",
    "node infra/dist/bin/agentx.js",
    "--fail",
    "-c",
    "agentxDeploymentMode=ec2-ebs",
    "-c",
    `agentxRegion=${options.region}`,
    ...firewallContext,
    ...profileArgs(options.profile),
  ], true);
  if (result.status !== 0) {
    process.stderr.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error(
      "production foundation drift detected; review and deploy it separately before releasing application code",
    );
  }
}

/** The page label of the account this release runs in: "beta" in the beta account the release already knows (by account, as the canary lock does, never by profile name), nothing anywhere else. */
export function signInEnvLabelContext(account: string, betaAccount: string | undefined): readonly string[] {
  return betaAccount !== undefined && account === betaAccount ? ["-c", `${SIGNIN_ENV_LABEL_CONTEXT_KEY}=beta`] : [];
}

/**
 * B1 (owner 2026-12-12): production's five test-service ECR repositories exist but were empty, and this release switches TestServiceImages to mirrored. When the release sets mirrored and the live control plane does not
 * hold it yet, the five copies must already be in this account's registry (the same check as `scripts/test-services-mirror.ts --verify`, through the AWS CLI); otherwise the release stops with the missing ones named.
 * A control plane that already runs mirrored is left alone (beta). The mirror's environment name is `production` in both accounts: the legacy install's repositories (infra/lib/ec2-workers.ts).
 */
export async function assertTestServiceMirror(runner: Runner, options: ProductionReleaseOptions, accountId: string, controlPlane: StackDescription | undefined): Promise<void> {
  const data = loadedReleaseData();
  const wanted = data.CONTROL_PLANE_RELEASE_PARAMETERS[data.releaseEnvironmentFor(accountId, knownBetaAccount(process.env))].TestServiceImages;
  if (wanted !== "mirrored" || (controlPlane !== undefined && stackParameter(controlPlane, "TestServiceImages") === "mirrored")) return;
  const { assertMirrorPresent, ecrMirrorRegistry } = await import("./test-services-mirror.js");
  assertMirrorPresent(`${accountId}.dkr.ecr.${options.region}.amazonaws.com`, "production", ecrMirrorRegistry((args) => {
    const result = runner.aws([...args, "--region", options.region], true);
    if (result.status !== 0) throw new Error("not readable");
    return result.stdout;
  }));
}

/** The release's settings plan, printed as one report before any deploy (control plane and Slack orchestrator), and refused for a sign-in difference the operator did not confirm. */
export function planReleaseSettings(runner: Runner, options: ProductionReleaseOptions, accountId: string): SettingsPlanApi {
  const data = loadedReleaseData();
  const plan = data.releaseSettingsPlan({
    env: data.releaseEnvironmentFor(accountId, knownBetaAccount(process.env)), controlPlaneStack: CONTROL_PLANE_STACK, orchestratorStack: SLACK_ORCHESTRATOR_STACK,
    controlPlane: describeIfExists(runner, options.region, CONTROL_PLANE_STACK), orchestrator: describeIfExists(runner, options.region, SLACK_ORCHESTRATOR_STACK), environment: process.env, nowMs: Date.now(),
  });
  process.stdout.write(`\n${plan.report}`);
  data.assertSignInConfirmed(plan, options.confirmSignInChange);
  return plan;
}

/**
 * Owner 2026-12-13: sandbox egress is the same on beta and production (the gateway). The open phase is the foundation's, which this release never deploys, so a foundation that does not record it refuses the release
 * (release data names the value; the message says which hand deploy comes first). And the install vCPU cap the release sets must fit the account's EC2 quota (read-only).
 */
function assertReleaseMatchesFoundationAndQuota(runner: Runner, options: ReleaseOptions, accountId: string, foundation: StackDescription): void {
  const data = loadedReleaseData();
  const environment = data.releaseEnvironmentFor(accountId, knownBetaAccount(process.env));
  const problem = data.foundationOpenPhaseProblem(environment, foundation.Outputs?.find((entry) => entry.OutputKey === OPEN_PHASE_OUTPUT)?.OutputValue);
  if (problem !== undefined) throw new Error(problem);
  assertVcpuQuotaCoversCap(runner, options.region, data.MACHINE_INSTALL_VCPU[environment]);
}

function deployControlPlane(runner: Runner, options: ReleaseOptions, foundation: StackDescription, firewallContext: readonly string[], publicApiUrl: string | undefined, accountId: string, settings: SettingsPlanApi): void {
  // The release data (scripts/release-data/control-plane.ts): the parameters and context this environment's release carries, TestServiceImages=mirrored on both.
  const data = loadedReleaseData();
  const environment = data.releaseEnvironmentFor(accountId, knownBetaAccount(process.env));
  // Every install parameter this release sets, as "was", "now" or "same", printed before anything is deployed (the same lines, from the same function, as the pipeline's read-only report action put in the approval summary: scripts/release-was-now.ts).
  const deployed = describeIfExists(runner, options.region, CONTROL_PLANE_STACK);
  const lines = data.parameterWasNowLines(environment, (name) => (deployed === undefined ? undefined : stackParameter(deployed, name)));
  process.stdout.write(`\nInstall parameters this release sets on ${CONTROL_PLANE_STACK} (${environment}):\n${lines.join("\n")}\n`);
  deployBehindProtectedGate({ runner, region: options.region, stack: CONTROL_PLANE_STACK, part: "controlPlane", outputsFile: "cdk.out/agentx-control-plane-outputs.json", deployArguments: [
    "cdk",
    "deploy",
    CONTROL_PLANE_STACK,
    "--exclusively",
    "--app",
    "node infra/dist/bin/agentx.js",
    "--require-approval",
    "never",
    "-c",
    "agentxDeploymentMode=ec2-ebs",
    "-c",
    `agentxRegion=${options.region}`,
    ...firewallContext,
    ...signInEnvLabelContext(accountId, betaAccountFromEnvironment(process.env)),
    ...data.controlPlaneContextArguments(environment),
    ...profileArgs(options.profile),
    ...data.withoutParameters(optionalControlPlaneParameters(), CONTROL_PLANE_STACK, settings.suppliedNames),
    ...data.controlPlaneParameterArguments(environment, CONTROL_PLANE_STACK),
    ...settings.controlPlaneArguments,
    ...publicApiUrlArguments(publicApiUrl),
    ...CONTROL_PLANE_FOUNDATION_PARAMETERS.flatMap((name) => ["--parameters", `${CONTROL_PLANE_STACK}:${name}=${stackOutput(foundation, name)}`]),
  ] });
}

const MACHINE_IMAGE_STACK_NAME = "AgentXMachineImage";
/** The literal release-machine-image.ts logs when no image was baked (repeated here: that module is imported only inside the never-fail chain). */
const MACHINE_IMAGE_NOT_BAKED_LINE = "MACHINE-IMAGE-NOT-BAKED";

/**
 * MACHINE-IMAGE: creates or updates the worker machine image pipeline (infra/lib/machine-image.ts) with the foundation's VPC and first private subnet, the one place it is deployed: no hand step, the same
 * command on every environment. An unchanged stack is a no-op. The bake itself starts in the next step and is pinned by a later release.
 */
export function machineImageDeployArguments(region: string, profile: string | undefined, foundation: StackDescription): string[] {
  const subnet = stackOutput(foundation, "PrivateSubnetIds").split(",")[0]?.trim() ?? "";
  return [
    "cdk", "deploy", MACHINE_IMAGE_STACK_NAME, "--exclusively", "--app", "node infra/dist/bin/agentx.js", "--require-approval", "never",
    "-c", "agentxDeploymentMode=ec2-ebs", "-c", `agentxRegion=${region}`,
    ...profileArgs(profile),
    "--parameters", `${MACHINE_IMAGE_STACK_NAME}:VpcId=${stackOutput(foundation, "VpcId")}`,
    "--parameters", `${MACHINE_IMAGE_STACK_NAME}:PrivateSubnetId=${subnet}`,
    "--outputs-file", "cdk.out/agentx-machine-image-outputs.json",
  ];
}

/** Like the bake step after it, this never fails the release: a failure only logs the same line, and the workers boot from the stock image as before. */
function deployMachineImageStack(runner: Runner, options: ReleaseOptions, foundation: StackDescription): void {
  try { runner.run("npx", machineImageDeployArguments(options.region, options.profile, foundation)); }
  catch (error) { process.stdout.write(`\n${MACHINE_IMAGE_NOT_BAKED_LINE}: the ${MACHINE_IMAGE_STACK_NAME} stack could not be deployed: ${error instanceof Error ? error.message : String(error)}\n`); }
}

function usage(): string {
  return `Usage: npm run release:prod -- [options]\n\n` +
    `Options:\n` +
    `  --region <region>          AWS region (default: us-east-1)\n` +
    `  --profile <profile>        AWS CLI/CDK profile\n` +
    `  --repository <name>        ECR repository (default: agentx-worker-production)\n` +
    `  --worker-image <digest>    Deploy an already-published image from that repository\n` +
    `  --reuse-unchanged-worker   Reuse the deployed worker and Slack orchestrator images when their inputs are unchanged\n` +
    `  --require-existing-foundation  Fail instead of creating the production foundation\n` +
    `  --create-slack-orchestrator    Create AgentXSlackOrchestrator if it does not exist (first release only)\n` +
    `  --require-public-api-address   Refuse unless AgentXApiAddress exists: its PublicApiOrigin is the only PublicApiUrl a release may carry (AGENTX_PUBLIC_API_URL, if set, must equal it)\n` +
    `  --confirm-public-api-url-change  Confirm that a first or changed PublicApiUrl changes the token issuer (Cloud's CodeUrl moves in the same window)\n` +
    `  --confirm-sign-in-change   Confirm that a sign-in setting differing from the live stack (see the was/now report) is meant; without it such a difference stops the release before anything is deployed\n` +
    `  --allow-dirty              Explicitly allow releasing an uncommitted checkout\n` +
    `  --skip-checks              Skip typecheck, lint, and tests\n` +
    `  --dry-run                  Print the release stages without changing AWS\n` +
    `  --help                     Show this help\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--help")) {
    process.stdout.write(usage());
  } else {
    releaseProduction(parseProductionReleaseArgs(process.argv.slice(2))).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`AgentX production release failed: ${message}\n`);
      process.exitCode = 1;
    });
  }
}
