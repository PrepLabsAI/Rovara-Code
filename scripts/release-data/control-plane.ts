// Release data for the control plane (plan section 12, M5a; decision D16): what each environment's release passes to `cdk deploy AgentXControlPlane`, written once, as data, so it rides the release
// and the parity check (parity.ts) can diff beta against production. Imports only the register (a leaf module with no imports of its own): scripts/release-production.ts loads before the build, and
// tests/contract/release-data-verification-results.test.ts keeps the names below in step with infra/lib/verification-results.ts and packages/contracts (TestServiceImages).
import { installDefaultModel } from "./model-register.js";
import { assertSignInConfirmed, liveParameters, planRelease, typedParametersFromEnvironment, withoutParameters } from "./settings.js";

export type ReleaseEnvironment = "beta" | "production";
export const RELEASE_ENVIRONMENTS: readonly ReleaseEnvironment[] = ["beta", "production"];

/** The install-wide OpenRouter secret (a Secrets Manager ARN, which carries the account id): empty on every stack the release deploys, in both environments. Shown as set or not set, never as text. */
export const OPENROUTER_SECRET_PARAMETER = "OpenRouterSecretArn";
const RUNTIME_RELEASE_PARAMETERS: Readonly<Record<string, string>> = Object.freeze({ [OPENROUTER_SECRET_PARAMETER]: "" });

/**
 * The flag audit (2026-12-10): the control plane's operator switches and limits that no release wrote. Each kept whatever `agentx config set` or a hand change set last, so the two environments drifted
 * (WorkflowDependenciesEnabled was off on beta and on in production; BrokerSdkTracing on in beta only). The release now writes ONE value on both. The Slack and sign-in switches are M5b's
 * (scripts/release-data/settings), not here. Left out on purpose:
 *  - CoreCompanyEmergencyStop: the operator's emergency stop. A release must never turn it off behind the operator's back.
 *  - parameters whose value is empty today (CorePolicyHook, CoreLearningModel, CoreAttentionEmailSender, PublicApiUrl): an empty value is "not set", which the stack's previous value already says.
 *  - secret ARNs, network ids and image digests: they name the account's own resources (identity), and the release already derives the ones it needs from stack outputs.
 * Values: what both environments run today, except WorkflowDependenciesEnabled (production's `true`: new behaviour ships on, and beta must run what production runs) and BrokerSdkTracing (off on both,
 * owner 2026-12-25: measured on beta, it adds about a tenth to the Tasks list's time; an operator turns it on while investigating, and the next release turns it off again).
 * OpenRouterSecretArn is the one empty value written on purpose (PROD-CHECKLIST F4, owner 2026-12-12): no worker uses an install-wide OpenRouter key, and beta holds none, so production's was set by hand and the
 * release now clears it. Company keys are not this: they live in the model gateway's own key store.
 */
function installSwitches(): Readonly<Record<string, string>> {
  return {
    BrokerMemoryMb: "1769",
    BrokerSdkTracing: "false",
    CoreAnswersModel: "claude-haiku-4-5",
    CoreAttentionEmail: "off",
    CoreLessons: "on",
    CoreSystemRuns: "on",
    CoreTaskSafetyCapUsd: "50",
    McpConfirmElicitation: "enabled",
    [OPENROUTER_SECRET_PARAMETER]: "",
    PublicRuns: "off",
    RovaraPublicSignup: "off",
    SavedEnvironments: "0",
    TaskPeopleChangesEnabled: "true",
    TestServices: "1",
    WorkerSandboxEgress: "gateway",
    WorkflowDependenciesEnabled: "true",
  };
}

/**
 * The two hosts an environment's control plane names itself by (the web app for attention emails, the model gateway for the core engine). They differ by construction, so the parity check compares
 * them as set or not set (CONTROL_PLANE_IDENTITY_PARAMETERS), never as text. Written here so a hand change cannot point one environment at the other's host.
 */
const INSTALL_HOSTS: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ CoreAttentionEmailHost: "app.beta.rovara.dev", CoreModelGatewayHost: "gateway.beta.rovara.dev" }),
  production: Object.freeze({ CoreAttentionEmailHost: "app.rovara.dev", CoreModelGatewayHost: "gateway.rovara.dev" }),
});

/** Control plane parameters that name the environment itself: parity says whether each is set, not what it is. */
export const CONTROL_PLANE_IDENTITY_PARAMETERS: ReadonlySet<string> = new Set(Object.keys(INSTALL_HOSTS.beta));

/** A control plane parameter as the parity check sees it: an identity host as set or not set, anything else as its value. */
export function parityParameterValue(name: string, value: string): string {
  if (!CONTROL_PLANE_IDENTITY_PARAMETERS.has(name)) return value;
  return value === "" ? "(not set)" : "(set)";
}

/**
 * Stack parameters the release sets on every deploy (`--parameters AgentXControlPlane:<name>=<value>`), instead of keeping whatever a hand change left in the stack.
 * TestServiceImages=mirrored on BOTH environments: Code's workers run test services only when the install's five starter image copies are in its ECR repositories
 * (scripts/test-services-mirror.ts --verify). The code default stays `none` (contracts broker-environment.ts). Beta was `mirrored` by hand and production `none`, so a database app could pass on one and
 * fail on the other (plan D16). BEFORE a production release first carries this, run the mirror's --verify against production's registry: a release that says `mirrored` where the copies are missing leaves test services failing at boot.
 * CoreAgentModel is the install default model (ROVARA_CORE_AGENT_MODEL), written from the model register's `build` default on every release, so the hand-set value (production's was set by hand to Haiku 5.5) is
 * overwritten, and the register's own rules refuse an unqualified model as the default (the broker also replaces a hand-set one: packages/broker/src/aws/install-default-model.ts).
 */
export const CONTROL_PLANE_RELEASE_PARAMETERS: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ CoreAgentModel: installDefaultModel(), TestServiceImages: "mirrored", ...installSwitches(), ...INSTALL_HOSTS.beta }),
  production: Object.freeze({ CoreAgentModel: installDefaultModel(), TestServiceImages: "mirrored", ...installSwitches(), ...INSTALL_HOSTS.production }),
});

/**
 * The effective sandbox egress (owner 2026-12-13: production behaves exactly like beta, sandbox egress included). Task sandboxes and dev containers go through the egress gateway on BOTH environments.
 * Two things set it, and the parity check compares the EFFECTIVE value, not the table row alone:
 *  - the control plane parameter WorkerSandboxEgress (release data above: `gateway` on both);
 *  - the live foundation's recorded open phase (infra/lib/open-phase-resolver.ts), which overrides the parameter to `gateway` whatever it holds (infra/lib/control-plane.ts workerSandboxEgressValue).
 * The open phase itself (the open-phase resolver, with the DNS firewall it needs) is a foundation deploy the release never makes, so release data states the value each foundation must carry, the same on both,
 * and the release refuses to run against a foundation that records something else (foundationOpenPhaseProblem), which puts the foundation deploy before the release.
 */
export const FOUNDATION_RELEASE_OPEN_PHASE: Readonly<Record<ReleaseEnvironment, "enabled" | undefined>> = Object.freeze({ beta: "enabled", production: "enabled" });

/** The sandbox egress an environment ends up with: the foundation's open phase wins over the parameter, as the control plane stack does. */
export function effectiveWorkerSandboxEgress(env: ReleaseEnvironment): string {
  return FOUNDATION_RELEASE_OPEN_PHASE[env] === "enabled" ? "gateway" : (CONTROL_PLANE_RELEASE_PARAMETERS[env].WorkerSandboxEgress ?? "bridge");
}

/** Why the live foundation does not match release data (its recorded OpenPhase output is `recorded`, undefined when absent), or undefined when it does. */
export function foundationOpenPhaseProblem(env: ReleaseEnvironment, recorded: string | undefined): string | undefined {
  const wanted = FOUNDATION_RELEASE_OPEN_PHASE[env];
  if (recorded === wanted) return undefined;
  return `the ${env} foundation records OpenPhase=${recorded ?? "(none)"}, but release data says ${wanted ?? "(none)"} on both environments. Deploy the foundation first with -c agentxOpenPhase=enabled (and the -c agentxDnsFirewall and -c agentxEgressAllowDomains it already carries), then run the release again`;
}

/**
 * The install vCPU cap each environment's release sets (PLATFORM-SAFETY, finding 7; context agentxMachineInstallVcpu, infra/lib/machine-capacity.ts). Both accounts' running-vCPU quota is 256 (beta's was raised 2026-12-13; the release reads the live quota and refuses a cap above it,
 * scripts/release-protected-gate.ts assertVcpuQuotaCoversCap), and the cap leaves 16 vCPUs of headroom for the qualification machine, a manual launch and a replacement booting beside a stopping one: 240 on both, one number. The default per company (20 machines
 * of 2 vCPUs = 40) fits well inside it (tests/contract/machine-capacity-release.test.ts). The operator's row `SETTINGS/MACHINE_CAPACITY.installVcpu`, when someone writes one, still overrides it; no release removes or writes it.
 */
export const MACHINE_INSTALL_VCPU: Readonly<Record<ReleaseEnvironment, number>> = Object.freeze({ beta: 240, production: 240 });
/** The running-vCPU quota the release assumes in each account; the cap above must stay below it. */
export const ASSUMED_VCPU_QUOTA = 256;

/**
 * The beta test company (RovaraBeta) and the lowered bound of 2 for it: the exact form `beta:<company id>:<n>` that infra/lib/parked-volumes-test-bound.ts accepts only in a beta release.
 * NOT PASSED TODAY (owner 2026-12-23): the setting is off in beta's release data until parked volume resume is fixed. To switch it back on for the re-proof, add `agentxParkedVolumesTestBound: BETA_PARKED_VOLUMES_TEST_BOUND` to beta below and restore its one parity allow-list row.
 */
export const BETA_PARKED_VOLUMES_TEST_BOUND = "beta:org_88isms2r7kmihd3t3beq:2";

/**
 * CDK context the release passes (`-c <key>=<value>`) beyond the ones scripts/release-production.ts already derives (the firewall, the open phase, the sign-in label).
 * agentxReleaseEnvironment names the environment (infra/lib/release-environment.ts): the model register acts only where a Rovara release says so, never on a self-hosted install.
 * agentxVerificationResults=1 on both: known-failing and verification results (ROVARA_VERIFICATION_RESULTS) ran on beta first (plan 6.1, M6a); production follows by the owner's go of 2026-12-12 (PROD-CHECKLIST P7),
 * on the condition that beta's known-failing matrix cell proves it before the release.
 * AUTOREQUALIFY (owner 2026-12-13, the same on both): the machine that renews the browser and API test machine by itself (`agentx:autoRequalify`), its daily check (`agentx:autoRequalifySchedule`, 06:00 UTC) and the
 * runner's transport (`agentx:e2eQualificationTransport`), with the worker AMI pin left to the machine image step (`agentx:autoRequalifyPin=machine-image`, docs/architecture/machine-image-pin.md). A
 * `web/API` registration therefore no longer expires after seven days or on an image change without a renewal. Rollout: docs/architecture/automatic-requalify-rollout.md.
 */
const AUTO_REQUALIFY_CONTEXT = Object.freeze({
  "agentx:autoRequalify": "enabled", "agentx:autoRequalifyPin": "machine-image", "agentx:autoRequalifySchedule": "enabled", "agentx:e2eQualificationTransport": "enabled",
});
export const CONTROL_PLANE_RELEASE_CONTEXT: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ agentxReleaseEnvironment: "beta", agentxVerificationResults: "1", agentxMachineInstallVcpu: String(MACHINE_INSTALL_VCPU.beta), ...AUTO_REQUALIFY_CONTEXT }),
  production: Object.freeze({ agentxReleaseEnvironment: "production", agentxVerificationResults: "1", agentxMachineInstallVcpu: String(MACHINE_INSTALL_VCPU.production), ...AUTO_REQUALIFY_CONTEXT }),
});

/**
 * Beta in the beta account the release knows (by account, as the canary lock and the sign-in label do, never by profile name); production in any other account. With no beta account known it refuses: a missing beta
 * account must never fall back to production, which would write production's install parameters into a beta stack (or the reverse).
 */
export function releaseEnvironmentFor(account: string, betaAccount: string | undefined): ReleaseEnvironment {
  if (betaAccount === undefined) throw new Error("the release cannot tell beta from production: no beta account is known (BETA_RELEASE_ROLE_ARN or BETA_ACCOUNT_ID)");
  return account === betaAccount ? "beta" : "production";
}

/** The `--parameters` arguments for the control plane deploy of `stack`, in a fixed order. */
export function controlPlaneParameterArguments(env: ReleaseEnvironment, stack: string): string[] {
  return Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env]).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, value]) => ["--parameters", `${stack}:${name}=${value}`]);
}

/** A value as a was/now line shows it: empty is "(not set)", and the OpenRouter secret's ARN (it carries the account id; the release log is public CI output) is only "(set)". */
function shownValue(name: string, value: string | undefined): string {
  if (value === undefined || value === "") return "(not set)";
  return name === OPENROUTER_SECRET_PARAMETER ? "(set)" : value;
}

function wasNowOf(parameters: Readonly<Record<string, string>>, deployed: (name: string) => string | undefined): string[] {
  return Object.entries(parameters).sort(([a], [b]) => a.localeCompare(b)).map(([name, now]) => {
    const was = deployed(name);
    return (was ?? "") === now ? `  ${name}: same (${now === "" ? "not set" : shownValue(name, now)})` : `  ${name}: was ${shownValue(name, was)}, now ${shownValue(name, now)}`;
  });
}

/**
 * One line for EVERY install parameter this release sets, "was" the deployed stack's value and "now" the release's, or "same" when the stack already holds it, so the whole picture (CoreAgentModel Haiku to Sonnet,
 * TestServiceImages none to mirrored) is in front of the approver before the gate. `deployed` reads the live stack (undefined: the stack, or the parameter, is not there).
 */
export function parameterWasNowLines(env: ReleaseEnvironment, deployed: (name: string) => string | undefined): string[] {
  return wasNowOf(CONTROL_PLANE_RELEASE_PARAMETERS[env], deployed);
}

/**
 * The browser executor image (the page checks, screenshots and browser evidence that run in it). `publish` on BOTH environments: the release builds it for linux/amd64, smoke-tests it and passes it as the runtime
 * stack's ExecutorImageUri, so every worker boots with EXECUTOR_IMAGE and lists its browser features. Before this, only an install whose ExecutorImageUri was already set by hand (beta) got one; production's stayed
 * `none`, so its workers listed no browser checks at all. The image is the same code on both; what a release cannot do is qualify the runtime row that lets a plan use it (PROD-CHECKLIST P16, P17).
 * The value is a switch, not an image digest: the digest is chosen per release (scripts/release-production.ts, releaseExecutorImage).
 */
export const EXECUTOR_IMAGE_RELEASE: Readonly<Record<ReleaseEnvironment, "publish">> = Object.freeze({ beta: "publish", production: "publish" });

/** Whether this environment's release builds the executor image even when the deployed runtime stack still says `none`. */
export function releasesExecutorImage(env: ReleaseEnvironment): boolean {
  return EXECUTOR_IMAGE_RELEASE[env] === "publish";
}

/** The runtime stack's parameters this release sets (`--parameters AgentXProductionRuntime:<name>=<value>`): the one empty OpenRouter secret, the same in both environments. */
export function runtimeParameterArguments(stack: string): string[] {
  return Object.entries(RUNTIME_RELEASE_PARAMETERS).flatMap(([name, value]) => ["--parameters", `${stack}:${name}=${value}`]);
}

/** The same was/now lines for the runtime stack's parameters. */
export function runtimeParameterWasNowLines(deployed: (name: string) => string | undefined): string[] {
  return wasNowOf(RUNTIME_RELEASE_PARAMETERS, deployed);
}

/** An image as the approval summary shows it: the repository and the first 12 digits of the digest, never the registry host (it carries the account id). `none` and an empty value say what they are. */
export function imageLabel(uri: string | undefined): string {
  if (uri === undefined || uri === "") return "not set";
  if (uri === "none") return "none";
  const match = /^[^/]+\/(?<repository>[^@]+)@sha256:(?<digest>[0-9a-f]{12})/u.exec(uri);
  return match?.groups === undefined ? "(an image)" : `${match.groups.repository}@sha256:${match.groups.digest}`;
}

const BUILT_BY_RELEASE = "built or reused by this release";

/**
 * The runtime stack's install parameters for the approval summary, read before anything is built: the OpenRouter secret as set or not set (runtimeParameterWasNowLines), and the two images. The release builds or reuses the
 * worker image on every run, and the browser executor image wherever the runtime has one or the release data says the environment publishes one (releasesExecutorImage), so for those the "now" is what the release will
 * choose (its digest is not known until it builds), and the "was" is what the stack holds. `deployed` reads the live runtime stack (undefined: the stack, or the parameter, is not there).
 */
export function runtimeApprovalLines(env: ReleaseEnvironment, deployed: (name: string) => string | undefined): string[] {
  const executor = deployed("ExecutorImageUri");
  const executorMoves = executor !== undefined && ((executor !== "" && executor !== "none") || releasesExecutorImage(env));
  return [
    ...runtimeParameterWasNowLines(deployed),
    `  WorkerImageUri: was ${imageLabel(deployed("WorkerImageUri"))}, now ${BUILT_BY_RELEASE}`,
    executorMoves ? `  ExecutorImageUri: was ${imageLabel(executor)}, now ${BUILT_BY_RELEASE}` : `  ExecutorImageUri: same (${imageLabel(executor)})`,
  ];
}

/** The `-c` arguments for the control plane deploy, in a fixed order. */
export function controlPlaneContextArguments(env: ReleaseEnvironment): string[] {
  return Object.entries(CONTROL_PLANE_RELEASE_CONTEXT[env]).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/**
 * M5b: Slack, sign-in and Linear settings (scripts/release-data/settings/<env>.json), planned once for the whole release before anything is deployed: the arguments for the control plane and the Slack orchestrator
 * (settings, the ids that change, the sign-in cutoffs), the settings was/now report (the install parameters are reported by parameterWasNowLines, the one source for them), and the sign-in changes that stop the release until `--confirm-sign-in-change`.
 */
export function releaseSettingsPlan(input: {
  env: ReleaseEnvironment; controlPlaneStack: string; orchestratorStack: string;
  controlPlane: Parameters<typeof liveParameters>[0]; orchestrator: Parameters<typeof liveParameters>[0];
  environment: Readonly<Record<string, string | undefined>>; nowMs: number;
}): ReturnType<typeof planRelease> {
  return planRelease({
    env: input.env, controlPlaneStack: input.controlPlaneStack, orchestratorStack: input.orchestratorStack, controlPlane: liveParameters(input.controlPlane), orchestrator: liveParameters(input.orchestrator),
    typed: typedParametersFromEnvironment(input.environment), nowMs: input.nowMs,
  });
}

export { assertSignInConfirmed, withoutParameters };
