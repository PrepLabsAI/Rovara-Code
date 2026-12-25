// The flag audit (2026-12-10): the control plane's operator switches ride the release with one value on both environments, the hosts are compared as set or not set, and the emergency stop is never written.
import { describe, expect, it } from "vitest";
import { INSTALL_ROWS } from "../../packages/contracts/src/settings/install-rows.js";
import { CONTROL_PLANE_IDENTITY_PARAMETERS, CONTROL_PLANE_RELEASE_PARAMETERS, OPENROUTER_SECRET_PARAMETER, RELEASE_ENVIRONMENTS, imageLabel, parameterWasNowLines, runtimeApprovalLines, runtimeParameterArguments, runtimeParameterWasNowLines } from "../../scripts/release-data/control-plane.js";
import { diffReleaseData, releaseDataFor } from "../../scripts/release-data/parity.js";
import { oneLine, wasNowReport } from "../../scripts/release-was-now.js";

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

  it("WorkflowDependenciesEnabled ships on in both (production's value), and SDK tracing is off in both", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].WorkflowDependenciesEnabled).toBe("true");
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].BrokerSdkTracing).toBe("false");
    }
  });

  it("a release can set the two public-work switches, and they ship off in both environments", () => {
    for (const env of RELEASE_ENVIRONMENTS) {
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].PublicRuns).toBe("off");
      expect(CONTROL_PLANE_RELEASE_PARAMETERS[env].RovaraPublicSignup).toBe("off");
      expect(row("PublicRuns")?.type).toEqual({ kind: "choice", values: ["off", "on"] });
      expect(row("RovaraPublicSignup")?.type).toEqual({ kind: "choice", values: ["off", "on"] });
      expect(releaseDataFor(env)["controlPlane.parameter.PublicRuns"]).toBe("off");
      expect(releaseDataFor(env)["controlPlane.parameter.RovaraPublicSignup"]).toBe("off");
    }
    expect(row("PublicRuns")).toMatchObject({ default: "off" });
    expect(row("RovaraPublicSignup")).toMatchObject({ default: "off" });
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

// The approval summary shows the runtime stack's install parameters too (owner 2026-12-13): the executor image change a release makes was invisible to the approver, who saw only the control plane.
describe("the approval summary's runtime install parameters (scripts/release-was-now.ts)", () => {
  const account = "123456789012";
  const worker = (digit: string) => `${account}.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production@sha256:${digit.repeat(64)}`;
  const executor = (digit: string) => `${account}.dkr.ecr.us-east-1.amazonaws.com/agentx-worker-production-executor@sha256:${digit.repeat(64)}`;
  const arn = `arn:aws:secretsmanager:us-east-1:${account}:secret:agentx/openrouter-AbCdEf`;
  const runtime = (values: Record<string, string>) => (name: string): string | undefined => values[name];

  it("production's first executor: was none, now built or reused by the release", () => {
    expect(runtimeApprovalLines("production", runtime({ WorkerImageUri: worker("a"), ExecutorImageUri: "none", OpenRouterSecretArn: "" }))).toEqual([
      "  OpenRouterSecretArn: same (not set)",
      "  WorkerImageUri: was agentx-worker-production@sha256:aaaaaaaaaaaa, now built or reused by this release",
      "  ExecutorImageUri: was none, now built or reused by this release",
    ]);
  });

  it("an executor the runtime already has is shown by repository and the first digits of its digest, never the registry host (it carries the account id)", () => {
    const lines = runtimeApprovalLines("beta", runtime({ WorkerImageUri: worker("a"), ExecutorImageUri: executor("b"), OpenRouterSecretArn: "" }));
    expect(lines).toContain("  ExecutorImageUri: was agentx-worker-production-executor@sha256:bbbbbbbbbbbb, now built or reused by this release");
    expect(lines.join("\n")).not.toContain(account);
    expect(lines.join("\n")).not.toContain(".amazonaws.com");
    expect(imageLabel(executor("c"))).toBe("agentx-worker-production-executor@sha256:cccccccccccc");
    expect(imageLabel("not an image uri")).toBe("(an image)");
    expect(imageLabel(undefined)).toBe("not set");
    expect(imageLabel("")).toBe("not set");
  });

  it("a runtime stack with no ExecutorImageUri parameter is left alone, and the OpenRouter secret is only ever set or not set", () => {
    const lines = runtimeApprovalLines("production", runtime({ WorkerImageUri: worker("a"), OpenRouterSecretArn: arn }));
    expect(lines).toContain("  ExecutorImageUri: same (not set)");
    expect(lines).toContain("  OpenRouterSecretArn: was (set), now (not set)");
    expect(lines.join("\n")).not.toContain(arn);
    expect(lines.join("\n")).not.toContain("secretsmanager");
  });

  it("the report puts the control plane's lines and the runtime's in one summary, and says which stack could not be read", () => {
    const live = { CoreAgentModel: "x" };
    const full = wasNowReport("production", live, { WorkerImageUri: worker("a"), ExecutorImageUri: "none", OpenRouterSecretArn: "" });
    expect(full.some((line) => line.includes("CoreAgentModel"))).toBe(true);
    expect(full.some((line) => line.includes("ExecutorImageUri: was none"))).toBe(true);
    const runtimeUnreadable = wasNowReport("production", live, undefined);
    expect(runtimeUnreadable.join("\n")).toContain("the live runtime stack could not be read");
    expect(runtimeUnreadable.join("\n")).toContain("CoreAgentModel");
    const controlUnreadable = wasNowReport("production", undefined, { ExecutorImageUri: "none" });
    expect(controlUnreadable.join("\n")).toContain("the live control plane could not be read");
    expect(controlUnreadable.join("\n")).toContain("ExecutorImageUri: was none");
    expect(oneLine(full)).not.toContain("\n");
  });
});
