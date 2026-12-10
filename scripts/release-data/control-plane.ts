// Release data for the control plane (plan section 12, M5a; decision D16): what each environment's release passes to `cdk deploy AgentXControlPlane`, written once, as data, so it rides the release
// and the parity check (parity.ts) can diff beta against production. Imports only the register (a leaf module with no imports of its own): scripts/release-production.ts loads before the build, and
// tests/contract/release-data-verification-results.test.ts keeps the names below in step with infra/lib/verification-results.ts and packages/contracts (TestServiceImages).
import { installDefaultModel } from "./model-register.js";
import { controlPlaneSettingsParameters, liveParameters, planControlPlaneSettings, planOrchestratorSettings, withoutSuppliedParameters } from "./settings.js";

export type ReleaseEnvironment = "beta" | "production";
export const RELEASE_ENVIRONMENTS: readonly ReleaseEnvironment[] = ["beta", "production"];

/**
 * Stack parameters the release sets on every deploy (`--parameters AgentXControlPlane:<name>=<value>`), instead of keeping whatever a hand change left in the stack.
 * TestServiceImages=mirrored on BOTH environments: Code's workers run test services only when the install's five starter image copies are in its ECR repositories
 * (scripts/test-services-mirror.ts --verify). The code default stays `none` (contracts broker-environment.ts). Beta was `mirrored` by hand and production `none`, so a database app could pass on one and
 * fail on the other (plan D16). BEFORE a production release first carries this, run the mirror's --verify against production's registry: a release that says `mirrored` where the copies are missing leaves test services failing at boot.
 * CoreAgentModel is the install default model (ROVARA_CORE_AGENT_MODEL), written from the model register's `build` default on every release, so the hand-set value (production's was set by hand to Haiku 5.5) is
 * overwritten, and the register's own rules refuse an unqualified model as the default (the broker also replaces a hand-set one: packages/broker/src/aws/install-default-model.ts).
 */
export const CONTROL_PLANE_RELEASE_PARAMETERS: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ CoreAgentModel: installDefaultModel("beta"), TestServiceImages: "mirrored" }),
  production: Object.freeze({ CoreAgentModel: installDefaultModel("production"), TestServiceImages: "mirrored" }),
});

/**
 * CDK context the release passes (`-c <key>=<value>`) beyond the ones scripts/release-production.ts already derives (the firewall, the open phase, the sign-in label).
 * agentxVerificationResults=1 on beta only: known-failing and verification results (ROVARA_VERIFICATION_RESULTS) have never run on a hosted environment (plan 6.1, M6a); beta first, production on the owner's go.
 */
export const CONTROL_PLANE_RELEASE_CONTEXT: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ agentxVerificationResults: "1" }),
  production: Object.freeze({}),
});

/** Beta in the beta account the release already knows (by account, as the canary lock and the sign-in label do, never by profile name); production everywhere else. */
export function releaseEnvironmentFor(account: string, betaAccount: string | undefined): ReleaseEnvironment {
  return betaAccount !== undefined && account === betaAccount ? "beta" : "production";
}

/** The `--parameters` arguments for the control plane deploy of `stack`, in a fixed order. */
export function controlPlaneParameterArguments(env: ReleaseEnvironment, stack: string): string[] {
  return Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env]).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, value]) => ["--parameters", `${stack}:${name}=${value}`]);
}

/** The `-c` arguments for the control plane deploy, in a fixed order. */
export function controlPlaneContextArguments(env: ReleaseEnvironment): string[] {
  return Object.entries(CONTROL_PLANE_RELEASE_CONTEXT[env]).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
}

/**
 * M5b: Slack, sign-in and Linear settings (scripts/release-data/settings/<env>.json). The control plane's share of them is written on every deploy, next to the parameters above, with the sign-in cutoff
 * (FR-045) set for a method this release turns on; `report` is the was/now text for the install parameters above and these, which the release prints before it deploys.
 */
export function controlPlaneSettingsPlan(env: ReleaseEnvironment, stack: string, live: ReturnType<typeof liveParameters>, nowMs: number): ReturnType<typeof planControlPlaneSettings> {
  return planControlPlaneSettings({ env, stack, live, nowMs, install: CONTROL_PLANE_RELEASE_PARAMETERS[env] });
}

/** The Slack orchestrator deploy's share: its model, classifier and alarm settings, with the was/now text. */
export function orchestratorSettingsPlan(env: ReleaseEnvironment, stack: string, live: ReturnType<typeof liveParameters>): ReturnType<typeof planOrchestratorSettings> {
  return planOrchestratorSettings({ env, stack, live });
}

/** The environment-typed parameters (scripts/release-common.ts) without the ones release data now writes; a typed value that disagrees with release data is refused. */
export function environmentParametersWithoutSettings(args: readonly string[], env: ReleaseEnvironment, stack: string): string[] {
  return withoutSuppliedParameters(args, stack, controlPlaneSettingsParameters(env));
}

export { liveParameters };
