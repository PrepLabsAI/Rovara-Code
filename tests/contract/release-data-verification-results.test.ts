// M6a (plan 6.1) and D16: the release data reaches the stack. ROVARA_VERIFICATION_RESULTS is on for beta and production through infra (the release's context), a self-hosted template is unchanged, and
// TestServiceImages=mirrored rides the release for BOTH environments as an explicit parameter instead of a hand edit.
import { readFileSync } from "node:fs";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CONTEXT_ENV } from "aws-cdk-lib/cx-api";
import { beforeAll, describe, expect, it } from "vitest";
import { RELEASE_ENVIRONMENT_VARIABLE as CONTRACT_RELEASE_ENVIRONMENT_VARIABLE, RELEASE_MODEL_REGISTER, TEST_SERVICE_IMAGES_PARAMETER_VALUES, isCoreAgentModelId } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { RELEASE_ENVIRONMENT_CONTEXT_KEY, RELEASE_ENVIRONMENT_VARIABLE, releaseEnvironmentFromContext } from "../../infra/lib/release-environment.js";
import { VERIFICATION_RESULTS_CONTEXT_KEY, VERIFICATION_RESULTS_VARIABLE, verificationResultsFromContext } from "../../infra/lib/verification-results.js";
import { CONTROL_PLANE_RELEASE_CONTEXT, CONTROL_PLANE_RELEASE_PARAMETERS, RELEASE_ENVIRONMENTS, controlPlaneContextArguments, controlPlaneParameterArguments, parameterWasNowLines, releaseEnvironmentFor } from "../../scripts/release-data/control-plane.js";
import { assertReleaseEnvironmentKnown, knownBetaAccount } from "../../scripts/release-production.js";
import { verificationResultsEnabled } from "../../packages/broker/src/core/test-env/known-failing.js";
import { packedPiecesOf, removePackedPieces } from "../support/broker-environment-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resources = Record<string, { Type: string; Properties?: { Environment?: { Variables?: Record<string, unknown> } } }>;
const controlPlane = (context: Record<string, unknown>): { Resources: Resources } => {
  const app = buildAgentXApp(context);
  const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === "AgentXControlPlane")!;
  return Template.fromStack(stack).toJSON() as { Resources: Resources };
};
const withVariable = (template: { Resources: Resources }): string[] =>
  Object.entries(template.Resources).filter(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.Environment?.Variables?.[VERIFICATION_RESULTS_VARIABLE] !== undefined).map(([id]) => id.replace(/[0-9A-F]{8}$/u, ""));

describe("the verification results switch through infra", () => {
  let off: { Resources: Resources };
  let on: { Resources: Resources };
  beforeAll(() => {
    off = controlPlane({});
    on = controlPlane({ [VERIFICATION_RESULTS_CONTEXT_KEY]: "1" });
  });

  it("the variable the stack sets is the one the broker reads, and only exactly 1 turns it on", () => {
    expect(verificationResultsEnabled({ [VERIFICATION_RESULTS_VARIABLE]: "1" })).toBe(true);
    expect(verificationResultsEnabled({ [VERIFICATION_RESULTS_VARIABLE]: "true" })).toBe(false);
    expect(readFileSync("packages/broker/src/core/test-env/known-failing.ts", "utf8")).toContain(`env["${VERIFICATION_RESULTS_VARIABLE}"] === "1"`);
  });

  it("without the context no function carries it: a self-hosted template is the one it was", () => {
    expect(withVariable(off)).toEqual([]);
  });

  it("with the context exactly the broker and the dispatcher carry it, set to 1, and nothing else in the template changes", () => {
    const names = withVariable(on);
    expect(names).toHaveLength(2);
    expect(names.some((id) => /^Broker/u.test(id))).toBe(true);
    expect(names.some((id) => /Dispatcher/u.test(id))).toBe(true);
    const stripped = JSON.parse(JSON.stringify(on).replace(new RegExp(`"${VERIFICATION_RESULTS_VARIABLE}":"1",?`, "gu"), "").replace(/,\}/gu, "}")) as unknown;
    expect(stripped).toEqual(off);
  });

  it("reaches the template the way the cdk CLI's -c does (CDK_CONTEXT_JSON)", () => {
    const before = process.env[CONTEXT_ENV];
    process.env[CONTEXT_ENV] = JSON.stringify({ ...(before === undefined ? {} : JSON.parse(before) as Record<string, unknown>), [VERIFICATION_RESULTS_CONTEXT_KEY]: "1" });
    try {
      expect(withVariable(controlPlane({}))).toHaveLength(2);
    } finally {
      if (before === undefined) delete process.env[CONTEXT_ENV]; else process.env[CONTEXT_ENV] = before;
    }
  });

  it("reads 1 and true as on, 0 and absent as off, and refuses anything else", () => {
    expect([verificationResultsFromContext("1"), verificationResultsFromContext(true), verificationResultsFromContext("0"), verificationResultsFromContext(false), verificationResultsFromContext(undefined)]).toEqual([true, true, false, false, false]);
    for (const bad of ["yes", "2", "", 1]) expect(() => verificationResultsFromContext(bad)).toThrow(/must be 1 or 0/u);
  });
});

/**
 * BV9 calibration (infra/lib/vision-cal-secret.ts): the BETA release (alone) also gets one empty secret, its resource policy and the broker's packed setting `vc` naming it; tests/contract/vision-cal-token-infrastructure.test.ts holds the whole
 * of that (and that production gets none). Taken out here so this test keeps proving that the release environment's name is the only other thing the context changes.
 */
function withoutVisionCal(template: { Resources: Resources }): { Resources: Resources } {
  const copy = JSON.parse(JSON.stringify(template)) as { Resources: Resources };
  for (const [id, resource] of Object.entries(copy.Resources)) {
    if (resource.Type === "AWS::SecretsManager::Secret" && JSON.stringify(resource).includes("rovara/vision-cal/")) delete copy.Resources[id];
    else if (resource.Type === "AWS::SecretsManager::ResourcePolicy" && JSON.stringify(resource).includes("VisionCal")) delete copy.Resources[id];
    else if (resource.Properties?.Environment?.Variables?.["AGENTX_SETTINGS"] !== undefined && packedPiecesOf(resource.Properties.Environment.Variables["AGENTX_SETTINGS"]).has("vc")) removePackedPieces(resource.Properties.Environment.Variables, "AGENTX_SETTINGS", ["vc"]);
  }
  return copy;
}

describe("the release environment through infra", () => {
  const withEnvironment = (template: { Resources: Resources }): Array<[string, unknown]> =>
    Object.entries(template.Resources).flatMap(([id, r]) => (r.Type === "AWS::Lambda::Function" && r.Properties?.Environment?.Variables?.[RELEASE_ENVIRONMENT_VARIABLE] !== undefined ? [[id.replace(/[0-9A-F]{8}$/u, ""), r.Properties.Environment.Variables[RELEASE_ENVIRONMENT_VARIABLE]] as [string, unknown]] : []));

  it("the variable the stack sets is the one contracts and the broker read, and the context names only beta or production", () => {
    expect(RELEASE_ENVIRONMENT_VARIABLE).toBe(CONTRACT_RELEASE_ENVIRONMENT_VARIABLE);
    expect([releaseEnvironmentFromContext("beta"), releaseEnvironmentFromContext("production"), releaseEnvironmentFromContext(undefined)]).toEqual(["beta", "production", undefined]);
    for (const bad of ["prod", "", "staging", 1, true]) expect(() => releaseEnvironmentFromContext(bad)).toThrow(/must be beta or production/u);
  });

  it("a self-hosted deploy (no context) carries no variable anywhere: the template is the one it was", () => {
    expect(withEnvironment(controlPlane({}))).toEqual([]);
  });

  it.each([["beta"], ["production"]])("%s: exactly the broker and the dispatcher carry its name, and nothing else changes", (name) => {
    const off = controlPlane({});
    const on = controlPlane({ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: name });
    const found = withEnvironment(on);
    expect(found).toHaveLength(2);
    expect(found.every(([, value]) => value === name)).toBe(true);
    expect(found.some(([id]) => /^Broker/u.test(id))).toBe(true);
    expect(found.some(([id]) => /Dispatcher/u.test(id))).toBe(true);
    const stripped = JSON.parse(JSON.stringify(withoutVisionCal(on)).replace(new RegExp(`"${RELEASE_ENVIRONMENT_VARIABLE}":"${name}",?`, "gu"), "").replace(/,\}/gu, "}")) as unknown;
    expect(stripped).toEqual(off);
  });
});

describe("the release data the control plane deploy carries", () => {
  it("TestServiceImages is mirrored on beta AND production, and is a value the stack accepts", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].TestServiceImages).toBe("mirrored");
      expect(TEST_SERVICE_IMAGES_PARAMETER_VALUES).toContain(CONTROL_PLANE_RELEASE_PARAMETERS[env].TestServiceImages);
      const args = controlPlaneParameterArguments(env, "AgentXControlPlane");
      expect(args).toContain("AgentXControlPlane:CoreAgentModel=claude-sonnet-5-5");
      expect(args).toContain("AgentXControlPlane:TestServiceImages=mirrored");
    }
  });

  it("the install default model is the register's build default on both environments, and a value the stack accepts", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].CoreAgentModel).toBe(RELEASE_MODEL_REGISTER.defaults.build);
      expect(isCoreAgentModelId(CONTROL_PLANE_RELEASE_PARAMETERS[env].CoreAgentModel!)).toBe(true);
    }
  });

  it("every parameter the release sets is one the stack declares", () => {
    const declared = Object.keys((controlPlane({}) as unknown as { Parameters: Record<string, unknown> }).Parameters);
    for (const env of RELEASE_ENVIRONMENTS) for (const name of Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS[env])) expect(declared).toContain(name);
  });

  it("the verification results context is on for beta and production (owner 2026-12-12), and its key is the infra's; each environment names itself", () => {
    // PLATFORM-SAFETY: agentxMachineInstallVcpu rides the same context (the install vCPU cap; tests/contract/machine-capacity-release.test.ts).
    // The automatic renewal's four keys ride the same data (tests/contract/release-requalify.test.ts holds them); only the two this test is about are named here.
    expect(CONTROL_PLANE_RELEASE_CONTEXT.beta).toMatchObject({ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: "beta", [VERIFICATION_RESULTS_CONTEXT_KEY]: "1" });
    expect(CONTROL_PLANE_RELEASE_CONTEXT.production).toMatchObject({ [RELEASE_ENVIRONMENT_CONTEXT_KEY]: "production", [VERIFICATION_RESULTS_CONTEXT_KEY]: "1" });
    expect(controlPlaneContextArguments("beta")).toEqual(expect.arrayContaining(["-c", `${RELEASE_ENVIRONMENT_CONTEXT_KEY}=beta`, "-c", `${VERIFICATION_RESULTS_CONTEXT_KEY}=1`]));
    expect(controlPlaneContextArguments("production")).toEqual(expect.arrayContaining(["-c", `${RELEASE_ENVIRONMENT_CONTEXT_KEY}=production`, "-c", `${VERIFICATION_RESULTS_CONTEXT_KEY}=1`]));
    expect(CONTROL_PLANE_RELEASE_CONTEXT.beta).toMatchObject({ agentxMachineInstallVcpu: "240" });
    expect(CONTROL_PLANE_RELEASE_CONTEXT.production).toMatchObject({ agentxMachineInstallVcpu: "240" });
  });

  it("decides the environment by account, never by profile name: beta only in the beta account", () => {
    expect(releaseEnvironmentFor("111111111111", "111111111111")).toBe("beta");
    expect(releaseEnvironmentFor("222222222222", "111111111111")).toBe("production");
  });

  it("refuses when no beta account is known: no fallback to production", () => {
    expect(() => releaseEnvironmentFor("111111111111", undefined)).toThrow(/cannot tell beta from production/u);
    expect(() => assertReleaseEnvironmentKnown({}, "222222222222")).toThrow(/neither BETA_RELEASE_ROLE_ARN .* nor BETA_ACCOUNT_ID/u);
    expect(() => assertReleaseEnvironmentKnown({ BETA_ACCOUNT_ID: "not-an-account" }, "222222222222")).toThrow(/cannot tell beta from production/u);
    expect(() => assertReleaseEnvironmentKnown({ BETA_RELEASE_ROLE_ARN: "arn:aws:iam::111111111111:role/x" }, "111111111111")).not.toThrow();
    expect(() => assertReleaseEnvironmentKnown({ BETA_ACCOUNT_ID: "111111111111" }, "222222222222")).not.toThrow();
    // The production release project never runs in the beta account: BETA_ACCOUNT_ID equal to the account refuses.
    expect(() => assertReleaseEnvironmentKnown({ BETA_ACCOUNT_ID: "111111111111" }, "111111111111")).toThrow(/runs in/u);
    expect(knownBetaAccount({ BETA_RELEASE_ROLE_ARN: "arn:aws:iam::111111111111:role/x", BETA_ACCOUNT_ID: "222222222222" })).toBe("111111111111");
    expect(knownBetaAccount({ BETA_ACCOUNT_ID: "222222222222" })).toBe("222222222222");
  });

  it("the production release script refuses an unknown environment before it builds, pushes or deploys anything", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const call = source.indexOf("assertReleaseEnvironmentKnown(process.env, identity.Account);");
    expect(call).toBeGreaterThan(0);
    for (const first of ["ensureRepository(runner, options);", "buildAndPushWorker(", 'runner.run("npx", [\n    "cdk",\n    "deploy"']) expect(source.indexOf(first, call), first).toBeGreaterThan(call);
  });

  it("says was, now or same for EVERY install parameter the release sets", () => {
    const count = Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS.production).length;
    const pick = (lines: readonly string[]) => lines.filter((line) => /^ {2}(CoreAgentModel|TestServiceImages):/u.test(line));
    const deployed: Record<string, string> = { CoreAgentModel: "claude-haiku-5-5", TestServiceImages: "none" };
    const lines = parameterWasNowLines("production", (name) => deployed[name] ?? CONTROL_PLANE_RELEASE_PARAMETERS.production[name]);
    expect(lines).toHaveLength(count);
    expect(pick(lines)).toEqual(["  CoreAgentModel: was claude-haiku-5-5, now claude-sonnet-5-5", "  TestServiceImages: was none, now mirrored"]);
    expect(lines.filter((line) => !/^ {2}(CoreAgentModel|TestServiceImages):/u.test(line)).every((line) => line.includes(": same ("))).toBe(true);
    expect(pick(parameterWasNowLines("beta", () => ""))).toEqual(["  CoreAgentModel: was (not set), now claude-sonnet-5-5", "  TestServiceImages: was (not set), now mirrored"]);
    expect(parameterWasNowLines("beta", () => undefined)).toHaveLength(count);
    expect(parameterWasNowLines("beta", (name) => CONTROL_PLANE_RELEASE_PARAMETERS.beta[name]).every((line) => line.includes(": same ("))).toBe(true);
    // The flag audit's one production change: SDK tracing false -> true is printed for the owner to read.
    expect(parameterWasNowLines("production", (name) => (name === "BrokerSdkTracing" ? "false" : CONTROL_PLANE_RELEASE_PARAMETERS.production[name]))).toContain("  BrokerSdkTracing: was false, now true");
  });

  it("the production release script puts both into the control plane deploy and prints the was/now lines before it deploys", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const deploy = source.slice(source.indexOf("function deployControlPlane("));
    const body = deploy.slice(0, deploy.indexOf("\n}\n"));
    expect(body).toContain("...data.controlPlaneContextArguments(environment),");
    expect(body).toContain("...data.controlPlaneParameterArguments(environment, CONTROL_PLANE_STACK),");
    expect(body).toContain("data.parameterWasNowLines(environment,");
    expect(body.indexOf("data.parameterWasNowLines(")).toBeLessThan(body.indexOf("deployBehindProtectedGate("));
    expect(body).toContain('part: "controlPlane"');
    expect(body).toContain("const environment = data.releaseEnvironmentFor(accountId, knownBetaAccount(process.env));");
    // Loaded after the build, never at the top (tests/contract/release-fresh-checkout.test.ts keeps the static closure free of packages/).
    expect(source).toContain('releaseData = await import("./release-data/control-plane.js");');
    expect(source).not.toMatch(/^import .* from "\.\/release-data\//mu);
  });
});
