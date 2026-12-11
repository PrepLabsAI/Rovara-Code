// MACHINE-IMAGE (infra/lib/machine-image.ts): the pipeline that bakes the worker machine image, and the release roles' rights to use it.
import { readFileSync } from "node:fs";
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { parse } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";
import { MACHINE_IMAGE_PENDING_SETTING, MACHINE_IMAGE_PIN_SETTING, MACHINE_IMAGE_PINNED_TAG, MACHINE_IMAGE_RETAIN_COUNT, MACHINE_IMAGE_SEED_DIR, verifierImageOf } from "../../packages/contracts/src/machine-image.js";
import { QUALIFIED_AMI_SETTING_NAME } from "../../packages/contracts/src/qualification-launch.js";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { MACHINE_IMAGE_PARENT, MachineImageStack, contentVersion, machineImageComponentDocument } from "../../infra/lib/machine-image.js";
import { MACHINE_IMAGE_PIPELINE_NAME } from "../../infra/lib/release-pipeline.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = { Sid?: string; Action: string | string[]; Resource: unknown; Effect: string; Condition?: unknown };
const prop = <T = unknown>(resource: Resource, key: string): T => resource.Properties[key] as T;
const bootScript = readFileSync(new URL("../../packages/worker/ec2/boot.sh", import.meta.url), "utf8");
const bakeScript = readFileSync(new URL("../../infra/machine-image.sh", import.meta.url), "utf8");

describe("the machine image pipeline", () => {
  let template: Template;
  let resources: Record<string, Resource>;
  beforeAll(() => {
    const stack = new MachineImageStack(new App(), "AgentXMachineImage", { env: { account: "111122223333", region: "us-east-1" } });
    template = Template.fromStack(stack);
    resources = template.toJSON().Resources as Record<string, Resource>;
  });
  const ofType = (type: string) => Object.values(resources).filter((r) => r.Type === type);

  it("is one manual pipeline: stock Amazon Linux 2023 x86, one component, tests on, no schedule", () => {
    const [pipeline] = ofType("AWS::ImageBuilder::ImagePipeline");
    expect(ofType("AWS::ImageBuilder::ImagePipeline")).toHaveLength(1);
    expect(prop(pipeline!, "Name")).toBe(MACHINE_IMAGE_PIPELINE_NAME);
    expect(prop(pipeline!, "ImageTestsConfiguration")).toMatchObject({ ImageTestsEnabled: true });
    expect(prop(pipeline!, "Schedule")).toBeUndefined();
    const [recipe] = ofType("AWS::ImageBuilder::ImageRecipe");
    expect(JSON.stringify(prop(recipe!, "ParentImage"))).toContain(":imagebuilder:us-east-1:aws:image/amazon-linux-2023-x86/x.x.x");
    expect(MACHINE_IMAGE_PARENT("us-east-1", "aws")).toBe("arn:aws:imagebuilder:us-east-1:aws:image/amazon-linux-2023-x86/x.x.x");
    expect(prop(recipe!, "Components")).toHaveLength(1);
  });

  it("names the AMI and tags it rovara:purpose with CloudFormation's own keys (the L1 passes this JSON through unchanged)", () => {
    const [distribution] = ofType("AWS::ImageBuilder::DistributionConfiguration");
    const [entry] = prop<Array<{ AmiDistributionConfiguration: Record<string, unknown> }>>(distribution!, "Distributions");
    expect(Object.keys(entry!.AmiDistributionConfiguration).sort()).toEqual(["AmiTags", "Name"]);
    expect(entry!.AmiDistributionConfiguration.Name).toContain("{{ imagebuilder:buildDate }}");
    expect(entry!.AmiDistributionConfiguration.AmiTags).toMatchObject({ "rovara:purpose": "machine-image" });
  });

  it("gives the recipe and the component the same content-derived version, and publishes it for the release step", () => {
    const [component] = ofType("AWS::ImageBuilder::Component");
    const [recipe] = ofType("AWS::ImageBuilder::ImageRecipe");
    expect(prop(component!, "Version")).toBe(contentVersion(prop<string>(component!, "Data")));
    expect(prop(recipe!, "Version")).toBe(prop(component!, "Version"));
    expect(prop(component!, "Version")).toMatch(/^1\.0\.\d+$/);
    expect(Object.keys(template.toJSON().Outputs as object)).toEqual(expect.arrayContaining(["MachineImagePipelineArn", "MachineImageRecipeVersion"]));
  });

  it("bakes in the build phase and verifies in the test phase, with the script written once and the one verifier image boot.sh pulls", () => {
    const text = machineImageComponentDocument({ region: "us-east-1", settingsPrefix: "/agentx/production/", verifierImage: verifierImageOf(bootScript) });
    const document = parse(text) as { phases: Array<{ name: string; steps: Array<{ action: string; inputs: { commands: string[] } }> }> };
    expect(document.phases.map((p) => p.name)).toEqual(["build", "test"]);
    const argument = `us-east-1 /agentx/production/ ${verifierImageOf(bootScript)}`;
    expect(document.phases[0]!.steps[0]!.inputs.commands[0]).toContain(bakeScript.trimEnd());
    expect(document.phases[0]!.steps[0]!.inputs.commands[0]).toContain(`/usr/local/libexec/rovara-machine-image bake ${argument}`);
    // The second machine boots from the new image, which holds the script the build phase installed (boot.sh calls the same file): the test phase only runs it.
    expect(document.phases[1]!.steps[0]!.inputs.commands).toEqual([`/usr/local/libexec/rovara-machine-image verify ${argument}`]);
    expect(text.split("ROVARA_MACHINE_IMAGE'").length).toBe(2);
    const [component] = ofType("AWS::ImageBuilder::Component");
    expect(parse(prop<string>(component!, "Data"))).toEqual(document);
  });

  it("keeps the component document well under Image Builder's 16000-character limit for an inline component", () => {
    const [component] = ofType("AWS::ImageBuilder::Component");
    expect(prop<string>(component!, "Data").length).toBeLessThan(12_000);
  });

  it("leaves the root volume's encryption to the account default (not switched off)", () => {
    const [recipe] = ofType("AWS::ImageBuilder::ImageRecipe");
    expect(JSON.stringify(prop(recipe!, "BlockDeviceMappings"))).not.toContain("Encrypted");
  });

  it("keeps the newest three images and the pinned one, with its own role (the release roles get no delete right)", () => {
    expect(MACHINE_IMAGE_RETAIN_COUNT).toBe(3);
    const [policy] = ofType("AWS::ImageBuilder::LifecyclePolicy");
    expect(policy).toBeDefined();
    expect(prop(policy!, "ResourceType")).toBe("AMI_IMAGE");
    expect(prop<{ TagMap: Record<string, string> }>(policy!, "ResourceSelection").TagMap).toEqual({ "rovara:purpose": "machine-image" });
    expect(prop(policy!, "PolicyDetails")).toEqual([{
      Action: { Type: "DELETE", IncludeResources: { Amis: true, Snapshots: true } },
      Filter: { Type: "COUNT", Value: 3 },
      ExclusionRules: { Amis: { TagMap: { [MACHINE_IMAGE_PINNED_TAG]: "true" } } },
    }]);
    const [pipeline] = ofType("AWS::ImageBuilder::ImagePipeline");
    expect(prop(pipeline!, "ImageTags")).toEqual(expect.objectContaining({ "rovara:purpose": "machine-image" }));
    const roles = ofType("AWS::IAM::Role").map((r) => JSON.stringify(r.Properties));
    expect(roles.some((r) => r.includes("imagebuilder.amazonaws.com") && r.includes("service-role/EC2ImageBuilderLifecycleExecutionPolicy"))).toBe(true);
  });

  it("keeps the seed where boot.sh looks for it", () => {
    expect(MACHINE_IMAGE_SEED_DIR).toBe("/opt/rovara/docker-seed");
    expect(bakeScript).toContain(`${MACHINE_IMAGE_SEED_DIR}`);
  });

  it("builds in the worker network with HTTPS egress only and the instance profile below", () => {
    const [group] = ofType("AWS::EC2::SecurityGroup");
    expect(prop(group!, "SecurityGroupEgress")).toEqual([expect.objectContaining({ IpProtocol: "tcp", FromPort: 443, ToPort: 443 })]);
    expect(prop(group!, "SecurityGroupIngress")).toBeUndefined();
    const [infrastructure] = ofType("AWS::ImageBuilder::InfrastructureConfiguration");
    expect(prop(infrastructure!, "InstanceTypes")).toEqual(["m6i.large"]);
    expect(prop(infrastructure!, "TerminateInstanceOnFailure")).toBe(true);
    expect(prop<{ HttpTokens: string }>(infrastructure!, "InstanceMetadataOptions").HttpTokens).toBe("required");
    expect(Object.keys(template.toJSON().Parameters as object)).toEqual(expect.arrayContaining(["VpcId", "PrivateSubnetId"]));
  });

  it("lets the build machines read the two image settings and pull the worker repository, and nothing else of their own", () => {
    const statements = ofType("AWS::IAM::Policy").flatMap((p) => prop<{ Statement: Statement[] }>(p, "PolicyDocument").Statement);
    const actions = statements.flatMap((s) => [s.Action].flat());
    expect(new Set(actions)).toEqual(new Set(["ssm:GetParameter", "ecr:GetAuthorizationToken", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]));
    const ssm = statements.find((s) => s.Action === "ssm:GetParameter")!;
    expect(JSON.stringify(ssm.Resource)).toContain("/agentx/production/worker-image");
    expect(JSON.stringify(ssm.Resource)).toContain("/agentx/production/worker-executor-image");
    expect(JSON.stringify(statements.find((s) => [s.Action].flat().includes("ecr:BatchGetImage"))!.Resource)).toContain("repository/agentx-worker-production");
    expect(statements.every((s) => s.Effect === "Allow")).toBe(true);
  });

  it("is part of the legacy install's app, with no switch (owner pick 10), and not of a named environment's", () => {
    const names = (context: Record<string, unknown>) => buildAgentXApp(context).node.children.filter(Stack.isStack).map((s) => s.stackName);
    expect(names({})).toContain("AgentXMachineImage");
    expect(names({ agentxMachineImage: "enabled" })).toContain("AgentXMachineImage");
    expect(names({ agentxEnv: "staging" })).not.toContain("AgentXMachineImage");
  }, 240_000);
});

describe("the release roles' rights for the machine image", () => {
  it("name the one pipeline, the pin the provisioner reads, and tag only machine image AMIs", () => {
    expect(MACHINE_IMAGE_PIN_SETTING).toBe(QUALIFIED_AMI_SETTING_NAME);
    const app = buildAgentXApp();
    const pipeline = app.node.children.find((c): c is Stack => Stack.isStack(c) && c.stackName === "AgentXReleasePipeline")!;
    const policies = Object.values(Template.fromStack(pipeline).toJSON().Resources as Record<string, Resource>).filter((r) => r.Type === "AWS::IAM::Policy");
    const statements = policies.flatMap((p) => prop<{ Statement: Statement[] }>(p, "PolicyDocument").Statement);
    const byId = (sid: string) => statements.find((s) => s.Sid === sid)!;
    expect(JSON.stringify(byId("StartMachineImageBake").Resource)).toContain(`image-pipeline/${MACHINE_IMAGE_PIPELINE_NAME}`);
    expect(byId("PinMachineImage").Action).toEqual(["ssm:GetParameter", "ssm:PutParameter"]);
    expect(JSON.stringify(byId("PinMachineImage").Resource)).toContain(`parameter/agentx/production/${QUALIFIED_AMI_SETTING_NAME}`);
    expect(JSON.stringify(byId("PinMachineImage").Resource)).toContain(`parameter/agentx/production/${MACHINE_IMAGE_PENDING_SETTING}`);
    expect(byId("TagMachineImages").Action).toEqual(["ec2:CreateTags", "ec2:DeleteTags"]);
    expect(byId("TagMachineImages").Condition).toEqual({
      StringEquals: { "aws:ResourceTag/rovara:purpose": "machine-image" },
      "ForAllValues:StringEquals": { "aws:TagKeys": ["rovara:image-key", "rovara:pinned"] },
      // A DeleteTags with no --tags would pass ForAllValues (an empty key list): the request must name its keys.
      Null: { "aws:TagKeys": "false" },
    });
    expect(JSON.stringify(byId("ReadReleaseStacks").Resource)).toContain("AgentXMachineImage");
  }, 240_000);
});
