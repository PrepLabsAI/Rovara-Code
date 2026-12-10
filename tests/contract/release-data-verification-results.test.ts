// M6a (plan 6.1) and D16: the release data reaches the stack. ROVARA_VERIFICATION_RESULTS is on for beta through infra (the release's context), production's template is unchanged, and
// TestServiceImages=mirrored rides the release for BOTH environments as an explicit parameter instead of a hand edit.
import { readFileSync } from "node:fs";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CONTEXT_ENV } from "aws-cdk-lib/cx-api";
import { beforeAll, describe, expect, it } from "vitest";
import { RELEASE_MODEL_REGISTER, TEST_SERVICE_IMAGES_PARAMETER_VALUES, isCoreAgentModelId } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { VERIFICATION_RESULTS_CONTEXT_KEY, VERIFICATION_RESULTS_VARIABLE, verificationResultsFromContext } from "../../infra/lib/verification-results.js";
import { CONTROL_PLANE_RELEASE_CONTEXT, CONTROL_PLANE_RELEASE_PARAMETERS, RELEASE_ENVIRONMENTS, controlPlaneContextArguments, controlPlaneParameterArguments, releaseEnvironmentFor } from "../../scripts/release-data/control-plane.js";
import { verificationResultsEnabled } from "../../packages/broker/src/core/test-env/known-failing.js";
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

  it("without the context no function carries it: production's template is the one it was", () => {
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
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].CoreAgentModel).toBe(RELEASE_MODEL_REGISTER.defaults[env].build);
      expect(isCoreAgentModelId(CONTROL_PLANE_RELEASE_PARAMETERS[env].CoreAgentModel!)).toBe(true);
    }
  });

  it("every parameter the release sets is one the stack declares", () => {
    const declared = Object.keys((controlPlane({}) as unknown as { Parameters: Record<string, unknown> }).Parameters);
    for (const env of RELEASE_ENVIRONMENTS) for (const name of Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS[env])) expect(declared).toContain(name);
  });

  it("the verification results context is beta's alone, and its key is the infra's", () => {
    expect(CONTROL_PLANE_RELEASE_CONTEXT.beta).toEqual({ [VERIFICATION_RESULTS_CONTEXT_KEY]: "1" });
    expect(CONTROL_PLANE_RELEASE_CONTEXT.production).toEqual({});
    expect(controlPlaneContextArguments("beta")).toEqual(["-c", `${VERIFICATION_RESULTS_CONTEXT_KEY}=1`]);
    expect(controlPlaneContextArguments("production")).toEqual([]);
  });

  it("decides the environment by account, never by profile name: beta only in the beta account", () => {
    expect(releaseEnvironmentFor("111111111111", "111111111111")).toBe("beta");
    expect(releaseEnvironmentFor("222222222222", "111111111111")).toBe("production");
    expect(releaseEnvironmentFor("111111111111", undefined)).toBe("production");
  });

  it("the production release script puts both into the control plane deploy", () => {
    const source = readFileSync("scripts/release-production.ts", "utf8");
    const deploy = source.slice(source.indexOf("function deployControlPlane("));
    const body = deploy.slice(0, deploy.indexOf("\n}\n"));
    expect(body).toContain("...data.controlPlaneContextArguments(environment),");
    expect(body).toContain("...data.controlPlaneParameterArguments(environment, CONTROL_PLANE_STACK),");
    expect(body).toContain("const environment = data.releaseEnvironmentFor(accountId, betaAccountFromEnvironment(process.env));");
    // Loaded after the build, never at the top (tests/contract/release-fresh-checkout.test.ts keeps the static closure free of packages/).
    expect(source).toContain('releaseData = await import("./release-data/control-plane.js");');
    expect(source).not.toMatch(/^import .* from "\.\/release-data\//mu);
  });
});
