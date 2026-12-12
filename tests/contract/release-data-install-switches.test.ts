// The flag audit (2026-12-10): the control plane's operator switches ride the release with one value on both environments, the hosts are compared as set or not set, and the emergency stop is never written.
import { describe, expect, it } from "vitest";
import { INSTALL_ROWS } from "../../packages/contracts/src/settings/install-rows.js";
import { CONTROL_PLANE_IDENTITY_PARAMETERS, CONTROL_PLANE_RELEASE_PARAMETERS, OPENROUTER_SECRET_PARAMETER, RELEASE_ENVIRONMENTS, parameterWasNowLines, runtimeParameterArguments, runtimeParameterWasNowLines } from "../../scripts/release-data/control-plane.js";
import { diffReleaseData, releaseDataFor } from "../../scripts/release-data/parity.js";

const rows = INSTALL_ROWS as unknown as readonly { readonly type: { kind: string; values?: readonly string[] }; readonly install: { part?: string; parameter?: string } }[];
const row = (name: string) => rows.find((r) => r.install.part === "control-plane" && r.install.parameter === name);

describe("install switches in release data", () => {
  it("every switch is a control plane install row, and a choice row gets one of its own values", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      for (const [name, value] of Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env])) {
        const found = row(name);
        expect(found, name).toBeDefined();
        if (found!.type.kind === "choice") expect(found!.type.values, name).toContain(value);
      }
    }
  });

  it("beta and production carry the same value for every switch that is not an identity host", () => {
    for (const [name, value] of Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS.beta)) {
      if (CONTROL_PLANE_IDENTITY_PARAMETERS.has(name)) continue;
      expect(CONTROL_PLANE_RELEASE_PARAMETERS.production[name], name).toBe(value);
    }
  });

  it("WorkflowDependenciesEnabled ships on in both (production's value), and SDK tracing is on in both", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].WorkflowDependenciesEnabled).toBe("true");
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].BrokerSdkTracing).toBe("true");
    }
  });

  it("never writes the operator's emergency stop, and writes an empty value only for the install-wide OpenRouter secret", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS[env])).not.toContain("CoreCompanyEmergencyStop");
      for (const [name, value] of Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env])) if (name !== OPENROUTER_SECRET_PARAMETER) expect(value, name).not.toBe("");
    }
  });

  // PROD-CHECKLIST F4 (owner 2026-12-12): production's install-wide OpenRouter secret was set by hand, beta holds none; the release clears it on the control plane and the runtime, and says so as set or not set, never the ARN.
  it("the install-wide OpenRouter secret is empty on the control plane and the runtime in both environments, and its was/now line never prints the ARN", () => {
    const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:agentx/production/openrouter-AbCdEf";
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env][OPENROUTER_SECRET_PARAMETER]).toBe("");
      const lines = parameterWasNowLines(env, (name) => (name === OPENROUTER_SECRET_PARAMETER ? arn : CONTROL_PLANE_RELEASE_PARAMETERS[env][name]));
      expect(lines).toContain("  OpenRouterSecretArn: was (set), now (not set)");
      expect(lines.join("\n")).not.toContain("123456789012");
      expect(parameterWasNowLines(env, (name) => (name === OPENROUTER_SECRET_PARAMETER ? "" : CONTROL_PLANE_RELEASE_PARAMETERS[env][name]))).toContain("  OpenRouterSecretArn: same (not set)");
    }
    expect(runtimeParameterArguments("AgentXProductionRuntime")).toEqual(["--parameters", "AgentXProductionRuntime:OpenRouterSecretArn="]);
    expect(runtimeParameterWasNowLines(() => arn)).toEqual(["  OpenRouterSecretArn: was (set), now (not set)"]);
    expect(runtimeParameterWasNowLines(() => undefined)).toEqual(["  OpenRouterSecretArn: same (not set)"]);
  });

  it("the hosts differ by environment but parity sees them only as set", () => {
    expect(CONTROL_PLANE_RELEASE_PARAMETERS.beta.CoreModelGatewayHost).not.toBe(CONTROL_PLANE_RELEASE_PARAMETERS.production.CoreModelGatewayHost);
    const beta = releaseDataFor("beta");
    const production = releaseDataFor("production");
    expect(beta["controlPlane.parameter.CoreModelGatewayHost"]).toBe("(set)");
    expect(diffReleaseData(beta, production).map((d) => d.key).filter((k) => k.startsWith("controlPlane.parameter."))).toEqual([]);
  });
});
