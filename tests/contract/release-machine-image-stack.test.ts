// MACHINE-IMAGE (owner pick 10, PROD-CHECKLIST F3): the release deploys the worker machine image pipeline's stack itself, the same command on beta and production, from the foundation's outputs, so no
// environment waits for a hand deploy. The stack is in the legacy install's app with no switch (tests/contract/machine-image-infrastructure.test.ts).
import { describe, expect, it } from "vitest";
import { machineImageDeployArguments } from "../../scripts/release-production.js";
import type { StackDescription } from "../../scripts/release-common.js";

const foundation = (outputs: Record<string, string>): StackDescription => ({ Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) });

describe("the release's machine image deploy", () => {
  it("names the one stack, deploys only it, and hands it the foundation's VPC and first private subnet", () => {
    const args = machineImageDeployArguments("us-east-1", undefined, foundation({ VpcId: "vpc-0abc", PrivateSubnetIds: "subnet-0111, subnet-0222" }));
    expect(args.slice(0, 5)).toEqual(["cdk", "deploy", "AgentXMachineImage", "--exclusively", "--app"]);
    expect(args).toContain("AgentXMachineImage:VpcId=vpc-0abc");
    expect(args).toContain("AgentXMachineImage:PrivateSubnetId=subnet-0111");
    expect(args.join(" ")).not.toContain("subnet-0222");
    // No switch in the command: the stack is in the app for every environment.
    expect(args.join(" ")).not.toContain("agentxMachineImage");
  });

  it("is the same command for beta and production (only the profile differs, when one is given)", () => {
    const plain = machineImageDeployArguments("us-west-2", undefined, foundation({ VpcId: "vpc-1", PrivateSubnetIds: "subnet-1" }));
    const profiled = machineImageDeployArguments("us-west-2", "some-profile", foundation({ VpcId: "vpc-1", PrivateSubnetIds: "subnet-1" }));
    expect(profiled.filter((argument) => !["--profile", "some-profile"].includes(argument))).toEqual(plain);
  });

  it("refuses a foundation with no private subnet (the release logs it and boots stock, as before)", () => {
    expect(() => machineImageDeployArguments("us-east-1", undefined, foundation({ VpcId: "vpc-1", PrivateSubnetIds: "" }))).toThrow("PrivateSubnetIds is missing");
  });
});
