// Release data for the control plane (plan section 12, M5a; decision D16): what each environment's release passes to `cdk deploy AgentXControlPlane`, written once, as data, so it rides the release
// and the parity check (parity.ts) can diff beta against production. Imports only the register (a leaf module with no imports of its own): scripts/release-production.ts loads before the build, and
// tests/contract/release-data-verification-results.test.ts keeps the names below in step with infra/lib/verification-results.ts and packages/contracts (TestServiceImages).
import { installDefaultModel } from "./model-register.js";
import { assertSignInConfirmed, liveParameters, planRelease, typedParametersFromEnvironment, withoutParameters } from "./settings.js";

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
 * agentxReleaseEnvironment names the environment (infra/lib/release-environment.ts): the model register acts only where a Rovara release says so, never on a self-hosted install.
 * agentxVerificationResults=1 on beta only: known-failing and verification results (ROVARA_VERIFICATION_RESULTS) have never run on a hosted environment (plan 6.1, M6a); beta first, production on the owner's go.
 */
export const CONTROL_PLANE_RELEASE_CONTEXT: Readonly<Record<ReleaseEnvironment, Readonly<Record<string, string>>>> = Object.freeze({
  beta: Object.freeze({ agentxReleaseEnvironment: "beta", agentxVerificationResults: "1" }),
  production: Object.freeze({ agentxReleaseEnvironment: "production" }),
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

/**
 * One line for EVERY install parameter this release sets, "was" the deployed stack's value and "now" the release's, or "same" when the stack already holds it, so the whole picture (CoreAgentModel Haiku to Sonnet,
 * TestServiceImages none to mirrored) is in front of the approver before the gate. `deployed` reads the live stack (undefined: the stack, or the parameter, is not there).
 */
export function parameterWasNowLines(env: ReleaseEnvironment, deployed: (name: string) => string | undefined): string[] {
  return Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env]).sort(([a], [b]) => a.localeCompare(b)).map(([name, now]) => {
    const was = deployed(name);
    return was === now ? `  ${name}: same (${now})` : `  ${name}: was ${was === undefined || was === "" ? "(not set)" : was}, now ${now}`;
  });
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
