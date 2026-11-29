// DEC 254zb (TE-C5 part C): the machine size rows map to exactly one EC2 type each, and nothing else can be launched from a stored row.
import { describe, expect, it } from "vitest";
import { MACHINE_LAUNCH_TYPES, MACHINE_LAUNCH_INSTANCE_TYPES, MACHINE_LAUNCH_AMI_PARAMETER, machineLaunchOf } from "../../packages/contracts/src/index.js";
import { AGENTX_PRODUCTION_INSTANCE_TYPE } from "../../infra/lib/production-foundation.js";
import { EC2_WORKER_AMI_PARAMETER } from "../../infra/lib/ec2-workers.js";
import { QUALIFICATION_INSTANCE_TYPE } from "../../packages/contracts/src/qualification-launch.js";

describe("machine size launch table", () => {

  // Review A1 L2: the provisioner's IAM allows only these types, so the launch template's own default must be one of them, or every default launch is refused.
  it("includes the launch template's default type and the qualification type, as the 2 vCPU / 8 GiB row", () => {
    expect(MACHINE_LAUNCH_INSTANCE_TYPES).toContain(AGENTX_PRODUCTION_INSTANCE_TYPE);
    expect(MACHINE_LAUNCH_TYPES["x86_64-2-8"]!.instanceType).toBe(AGENTX_PRODUCTION_INSTANCE_TYPE);
    expect(QUALIFICATION_INSTANCE_TYPE).toBe(AGENTX_PRODUCTION_INSTANCE_TYPE);
  });

  it("names the one public Amazon Linux 2023 x86_64 parameter, the launch template's own", () => {
    expect(MACHINE_LAUNCH_AMI_PARAMETER).toBe("/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64");
    expect(EC2_WORKER_AMI_PARAMETER).toBe(MACHINE_LAUNCH_AMI_PARAMETER);
  });

  it("launches only x86 types (Intel m6i): no row, type or parameter names another chip", () => {
    expect(MACHINE_LAUNCH_INSTANCE_TYPES.every((type) => /^m6i\./.test(type))).toBe(true);
    expect(Object.keys(MACHINE_LAUNCH_TYPES).every((id) => id.startsWith("x86_64-"))).toBe(true);
  });

  it("a listed row resolves to its one instance type; anything else is none, never guessed", () => {
    expect(machineLaunchOf("x86_64-8-32")).toEqual({ instanceType: "m6i.2xlarge" });
    for (const value of [undefined, "x86_64-64-256", "toString", 42]) expect(machineLaunchOf(value)).toBeUndefined();
  });
});
