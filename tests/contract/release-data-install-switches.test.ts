// The flag audit (2026-12-10): the control plane's operator switches ride the release with one value on both environments, the hosts are compared as set or not set, and the emergency stop is never written.
import { describe, expect, it } from "vitest";
import { INSTALL_ROWS } from "../../packages/contracts/src/settings/install-rows.js";
import { CONTROL_PLANE_IDENTITY_PARAMETERS, CONTROL_PLANE_RELEASE_PARAMETERS, RELEASE_ENVIRONMENTS } from "../../scripts/release-data/control-plane.js";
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

  it("never writes the operator's emergency stop, and never writes an empty value", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(Object.keys(CONTROL_PLANE_RELEASE_PARAMETERS[env])).not.toContain("CoreCompanyEmergencyStop");
      for (const [name, value] of Object.entries(CONTROL_PLANE_RELEASE_PARAMETERS[env])) expect(value, name).not.toBe("");
    }
  });

  it("the hosts differ by environment but parity sees them only as set", () => {
    expect(CONTROL_PLANE_RELEASE_PARAMETERS.beta.CoreModelGatewayHost).not.toBe(CONTROL_PLANE_RELEASE_PARAMETERS.production.CoreModelGatewayHost);
    const beta = releaseDataFor("beta");
    const production = releaseDataFor("production");
    expect(beta["controlPlane.parameter.CoreModelGatewayHost"]).toBe("(set)");
    expect(diffReleaseData(beta, production).map((d) => d.key).filter((k) => k.startsWith("controlPlane.parameter."))).toEqual([]);
  });
});
