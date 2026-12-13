// PLATFORM-SAFETY finding 7: the install vCPU cap is set by the release per environment, the operator's row still overrides it, and an alarm watches the machine line.
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { MACHINE_INSTALL_VCPU_CONTEXT_KEY, MACHINE_INSTALL_VCPU_VARIABLE, machineInstallVcpuFromContext } from "../../infra/lib/machine-capacity.js";
import { MACHINE_VCPUS } from "../../packages/broker/src/core/machine-queue/ledger.js";
import { DEFAULT_COMPANY_MACHINES, hostedMachineCapacity, releaseInstallVcpu } from "../../packages/broker/src/core-host/machine-capacity.js";
import { emitCapacityMetric } from "../../packages/broker/src/aws/capacity-metrics.js";
import { HEALTH_ALARM_SUFFIXES } from "../../packages/contracts/src/admin.js";
import { ASSUMED_VCPU_QUOTA, CONTROL_PLANE_RELEASE_CONTEXT, MACHINE_INSTALL_VCPU, controlPlaneContextArguments } from "../../scripts/release-data/control-plane.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

describe("release data sets the install cap", () => {
  it("is 240 on beta and production, inside the 256 quota, and a company's default fits inside it", () => {
    expect(MACHINE_INSTALL_VCPU).toEqual({ beta: 240, production: 240 });
    for (const env of ["beta", "production"] as const) {
      expect(MACHINE_INSTALL_VCPU[env]).toBeLessThan(ASSUMED_VCPU_QUOTA);
      expect(ASSUMED_VCPU_QUOTA - MACHINE_INSTALL_VCPU[env]).toBeGreaterThanOrEqual(16);
      expect(DEFAULT_COMPANY_MACHINES * MACHINE_VCPUS).toBeLessThanOrEqual(MACHINE_INSTALL_VCPU[env]);
      expect(CONTROL_PLANE_RELEASE_CONTEXT[env][MACHINE_INSTALL_VCPU_CONTEXT_KEY]).toBe(String(MACHINE_INSTALL_VCPU[env]));
      expect(controlPlaneContextArguments(env)).toContain(`${MACHINE_INSTALL_VCPU_CONTEXT_KEY}=${String(MACHINE_INSTALL_VCPU[env])}`);
    }
  });

  it("the context is a whole number of vCPUs, or it is refused", () => {
    expect(machineInstallVcpuFromContext(undefined)).toBeUndefined();
    expect(machineInstallVcpuFromContext("240")).toBe(240);
    for (const bad of ["0", "-1", "2.5", "abc", "", "100001"]) expect(() => machineInstallVcpuFromContext(bad), bad).toThrow(/whole number/u);
  });
});

describe("the stack carries it", () => {
  const withCap = Template.fromStack(buildAgentXApp({ agentxDeploymentMode: "ec2-ebs", agentxRegion: "us-east-1", [MACHINE_INSTALL_VCPU_CONTEXT_KEY]: "240" }).node.findChild("AgentXControlPlane") as never);
  const without = Template.fromStack(buildAgentXApp({ agentxDeploymentMode: "ec2-ebs", agentxRegion: "us-east-1" }).node.findChild("AgentXControlPlane") as never);
  const withVariable = (template: Template) => Object.values(template.findResources("AWS::Lambda::Function")).filter((fn) => (fn as { Properties: { Environment?: { Variables?: Record<string, unknown> } } }).Properties.Environment?.Variables?.[MACHINE_INSTALL_VCPU_VARIABLE] !== undefined).length;

  it("puts the variable on the broker and the dispatcher, and nowhere without the context (a self-hosted template is unchanged)", () => {
    expect(withVariable(withCap)).toBe(2);
    expect(withVariable(without)).toBe(0);
  });

  it("alarms when the oldest run waited over 30 minutes and on any quota or capacity refusal, both on the health route's list", () => {
    withCap.hasResourceProperties("AWS::CloudWatch::Alarm", { MetricName: "MachineQueueOldestWaitSeconds", Statistic: "Maximum", Threshold: 1800, ComparisonOperator: "GreaterThanThreshold" });
    withCap.hasResourceProperties("AWS::CloudWatch::Alarm", { MetricName: "MachineStartShortage", Statistic: "Sum", Threshold: 1, ComparisonOperator: "GreaterThanOrEqualToThreshold" });
    expect(HEALTH_ALARM_SUFFIXES).toEqual(expect.arrayContaining(["MachineQueueWait", "MachineStartShortage"]));
  });
});

describe("the broker reads it, and the operator's row overrides it", () => {
  const read = (row: Record<string, unknown> | undefined, env: Record<string, string | undefined>) => hostedMachineCapacity({ get: async () => row as never }, undefined, env).limits();

  it("uses the release's cap when there is no row, and the row when there is one", async () => {
    expect(await read(undefined, {})).toEqual({ company: 20 });
    expect(await read(undefined, { [MACHINE_INSTALL_VCPU_VARIABLE]: "240" })).toEqual({ company: 20, installVcpu: 240 });
    expect(await read({ drain: true }, { [MACHINE_INSTALL_VCPU_VARIABLE]: "240" })).toEqual({ company: 20, installVcpu: 240, drain: true });
    expect(await read({ installVcpu: 64 }, { [MACHINE_INSTALL_VCPU_VARIABLE]: "240" })).toEqual({ company: 20, installVcpu: 64 });
  });

  it("a release value it cannot read stops everything rather than granting", async () => {
    expect(() => releaseInstallVcpu({ [MACHINE_INSTALL_VCPU_VARIABLE]: "lots" })).toThrow(/not readable/u);
    await expect(read(undefined, { [MACHINE_INSTALL_VCPU_VARIABLE]: "0" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("tells the metric the waiting count and the oldest wait, as embedded metric lines with no names in them", () => {
    const lines: string[] = [];
    emitCapacityMetric("MachineQueueOldestWaitSeconds", 1900, "Seconds", (line) => lines.push(line), "AgentX");
    emitCapacityMetric("MachineStartShortage", -1, "Count", (line) => lines.push(line), "AgentX");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as { _aws: { CloudWatchMetrics: Array<{ Namespace: string; Metrics: Array<{ Name: string; Unit: string }> }> }; MachineQueueOldestWaitSeconds: number };
    expect(entry.MachineQueueOldestWaitSeconds).toBe(1900);
    expect(entry._aws.CloudWatchMetrics[0]).toMatchObject({ Namespace: "AgentX", Metrics: [{ Name: "MachineQueueOldestWaitSeconds", Unit: "Seconds" }] });
  });
});
