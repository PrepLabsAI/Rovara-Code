import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CfnOutput,
  CfnParameter,
  type App,
  Stack,
  type StackProps,
  aws_ec2 as ec2,
  aws_iam as iam,
  aws_imagebuilder as imagebuilder,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { MACHINE_IMAGE_STACK, WORKER_SETTING_PARAMETERS, verifierImageOf } from "@agentx/contracts";
import { type AgentXNaming, legacyNaming } from "./naming.js";
import { AGENTX_PRODUCTION_WORKER_REPOSITORY } from "./release-pipeline.js";

/**
 * MACHINE-IMAGE: the pre-built machine image of every release. EC2 Image Builder boots the stock Amazon Linux 2023 x86 image, installs Docker, pulls the worker, executor and verifier
 * images into a Docker data root (`/opt/rovara/docker-seed`, see infra/machine-image.sh), proves the result on a second machine booted from it, and publishes an AMI.
 * The release step (scripts/release/machine-image.ts) starts the pipeline and pins the AMI through the setting the session provisioner already reads (`worker-qualified-ami-x86`);
 * boot.sh copies the seed into each new workspace volume. The stock image stays the fallback: without a pin, or without the seed, a worker boots exactly as it did.
 *
 * One component, static: the image refs are read from the runtime stack's settings when the build runs, so a release changes no CloudFormation here. Only the bake script's text changes the
 * component (and so its version). The stack is optional and deployed by hand (-c agentxMachineImage=enabled), like the installer and beta-access stacks.
 */
export const MACHINE_IMAGE_CONTEXT_KEY = "agentxMachineImage";
export const MACHINE_IMAGE_INSTANCE_TYPE = "m6i.large";
/** Root volume of the baked image: the OS, Docker and the seed. The launch template still launches 30 GiB. */
export const MACHINE_IMAGE_ROOT_GIB = 20;
/** The build and the test machine's boot: image pulls of a few GB, the snapshot, then the test instance. */
export const MACHINE_IMAGE_BUILD_TIMEOUT_MINUTES = 60;
export const MACHINE_IMAGE_STACK_OUTPUTS = { pipelineArn: "MachineImagePipelineArn", recipeVersion: "MachineImageRecipeVersion" } as const;
export { MACHINE_IMAGE_STACK };
/** The Image Builder managed image (Amazon Linux 2023, x86_64), newest version: the same family the launch template's public parameter names. */
export const MACHINE_IMAGE_PARENT = (region: string, partition: string): string => `arn:${partition}:imagebuilder:${region}:aws:image/amazon-linux-2023-x86/x.x.x`;

const bakeScript = (): string => readFileSync(resolve(process.cwd(), "infra/machine-image.sh"), "utf8");
const bootScript = (): string => readFileSync(resolve(process.cwd(), "packages/worker/ec2/boot.sh"), "utf8");

/** One Image Builder phase: the script is written to a file and run with the same arguments in the build and the test phase. */
function phase(name: "build" | "test", command: "bake" | "verify", script: string, args: string): string {
  const body = script.split("\n").map((line) => (line === "" ? "" : `              ${line}`)).join("\n");
  return [
    `  - name: ${name}`,
    "    steps:",
    `      - name: ${command}`,
    "        action: ExecuteBash",
    "        inputs:",
    "          commands:",
    "            - |",
    "              cat >/usr/local/libexec/rovara-machine-image <<'ROVARA_MACHINE_IMAGE'",
    body.trimEnd(),
    "              ROVARA_MACHINE_IMAGE",
    "              chmod 0700 /usr/local/libexec/rovara-machine-image",
    `              /usr/local/libexec/rovara-machine-image ${command} ${args}`,
  ].join("\n");
}

/** The component document: schema 1.0, a build phase (bake) and a test phase (verify, on a second machine booted from the new image). */
export function machineImageComponentDocument(args: { region: string; settingsPrefix: string; verifierImage: string }): string {
  const script = bakeScript();
  const argument = `${args.region} ${args.settingsPrefix} ${args.verifierImage}`;
  return [
    "name: RovaraWorkerMachineImage",
    "description: Docker and the worker, executor and verifier images, ready for a new workspace volume",
    "schemaVersion: 1.0",
    "phases:",
    phase("build", "bake", script, argument),
    phase("test", "verify", script, argument),
    "",
  ].join("\n");
}

/** A numeric semantic version that changes with the content: Image Builder versions are immutable, so new content is a new version. */
export function contentVersion(content: string): string {
  return `1.0.${parseInt(createHash("sha256").update(content).digest("hex").slice(0, 6), 16)}`;
}

export interface MachineImageStackProps extends StackProps {
  naming?: AgentXNaming;
}

export class MachineImageStack extends Stack {
  constructor(scope: Construct, id: string, props: MachineImageStackProps = {}) {
    super(scope, id, props);
    const naming = props.naming ?? legacyNaming();
    const prefix = naming.resourcePrefix;
    const vpcId = new CfnParameter(this, "VpcId", { type: "AWS::EC2::VPC::Id", description: "The foundation's VPC (its VpcId output): the build runs where workers run, behind the same DNS firewall" });
    const subnetId = new CfnParameter(this, "PrivateSubnetId", { type: "AWS::EC2::Subnet::Id", description: "One of the foundation's private subnets (PrivateSubnetIds output)" });
    const settingsPrefix = naming.ec2.workerSettingsPrefix;
    const tags = { Application: "AgentX", Environment: naming.environmentTagValue, "rovara:purpose": "machine-image" };

    const role = new iam.Role(this, "BuildRole", {
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": this.account } } }),
      description: `Image Builder build and test machines of the ${naming.environmentTagValue} worker machine image`,
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore"),
        iam.ManagedPolicy.fromAwsManagedPolicyName("EC2InstanceProfileForImageBuilder"),
      ],
    });
    // Read the two image settings and pull the images the workers pull: nothing else, and no write.
    role.addToPolicy(new iam.PolicyStatement({
      sid: "ReadImageSettings",
      actions: ["ssm:GetParameter"],
      resources: [WORKER_SETTING_PARAMETERS.workerImage, WORKER_SETTING_PARAMETERS.executorImage].map((name) => `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${settingsPrefix}${name}`),
    }));
    role.addToPolicy(new iam.PolicyStatement({ sid: "EcrLogin", actions: ["ecr:GetAuthorizationToken"], resources: ["*"] }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: "PullWorkerImages",
      actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      resources: [`arn:${this.partition}:ecr:${this.region}:${this.account}:repository/${naming.env === undefined ? AGENTX_PRODUCTION_WORKER_REPOSITORY : `${naming.pullThroughPrefix}/*`}`],
    }));
    const profile = new iam.CfnInstanceProfile(this, "BuildProfile", { roles: [role.roleName] });

    // The same egress a worker has (HTTPS only).
    const securityGroup = new ec2.CfnSecurityGroup(this, "BuildSecurityGroup", {
      groupDescription: "Machine image build and test machines: HTTPS egress only, no ingress",
      vpcId: vpcId.valueAsString,
      securityGroupEgress: [{ ipProtocol: "tcp", fromPort: 443, toPort: 443, cidrIp: "0.0.0.0/0", description: "HTTPS to ECR, package repositories, image registries and AWS APIs" }],
      tags: [{ key: "Name", value: `${prefix}-machine-image-build` }, ...Object.entries(tags).map(([key, value]) => ({ key, value }))],
    });

    const document = machineImageComponentDocument({ region: this.region, settingsPrefix, verifierImage: verifierImageOf(bootScript()) });
    const version = contentVersion(document);
    const component = new imagebuilder.CfnComponent(this, "Component", {
      name: `${prefix}-worker-machine-image`,
      version,
      platform: "Linux",
      data: document,
      description: "Bake and verify the worker machine image",
      tags,
    });
    const recipeName = `${prefix}-worker-machine-image`;
    const recipe = new imagebuilder.CfnImageRecipe(this, "Recipe", {
      name: recipeName,
      version,
      parentImage: MACHINE_IMAGE_PARENT(this.region, this.partition),
      components: [{ componentArn: component.attrArn }],
      blockDeviceMappings: [{ deviceName: "/dev/xvda", ebs: { volumeSize: MACHINE_IMAGE_ROOT_GIB, volumeType: "gp3", deleteOnTermination: true, encrypted: false } }],
      tags,
    });
    const infrastructure = new imagebuilder.CfnInfrastructureConfiguration(this, "Infrastructure", {
      name: `${prefix}-worker-machine-image`,
      instanceProfileName: profile.ref,
      instanceTypes: [MACHINE_IMAGE_INSTANCE_TYPE],
      subnetId: subnetId.valueAsString,
      securityGroupIds: [securityGroup.attrGroupId],
      terminateInstanceOnFailure: true,
      instanceMetadataOptions: { httpTokens: "required", httpPutResponseHopLimit: 2 },
      resourceTags: tags,
      tags,
    });
    const distribution = new imagebuilder.CfnDistributionConfiguration(this, "Distribution", {
      name: `${prefix}-worker-machine-image`,
      distributions: [{ region: this.region, amiDistributionConfiguration: { name: `${prefix}-worker-{{ imagebuilder:buildDate }}`, amiTags: tags } }],
      tags,
    });
    const pipeline = new imagebuilder.CfnImagePipeline(this, "Pipeline", {
      name: `${prefix}-worker-machine-image`,
      imageRecipeArn: recipe.attrArn,
      infrastructureConfigurationArn: infrastructure.attrArn,
      distributionConfigurationArn: distribution.attrArn,
      imageTestsConfiguration: { imageTestsEnabled: true, timeoutMinutes: MACHINE_IMAGE_BUILD_TIMEOUT_MINUTES },
      status: "ENABLED",
      tags,
    });

    new CfnOutput(this, MACHINE_IMAGE_STACK_OUTPUTS.pipelineArn, { value: pipeline.attrArn });
    new CfnOutput(this, MACHINE_IMAGE_STACK_OUTPUTS.recipeVersion, { value: version });
  }
}

/** The stack selector (like agentxInstaller): present only for the legacy install, and only when asked for. */
export function maybeMachineImageStack(app: App, naming: AgentXNaming, deploymentRegion: string | undefined): MachineImageStack | undefined {
  if (naming.env !== undefined || app.node.tryGetContext(MACHINE_IMAGE_CONTEXT_KEY) !== "enabled") return undefined;
  return new MachineImageStack(app, "AgentXMachineImage", {
    description: "AgentX pre-built worker machine image (EC2 Image Builder)",
    env: { region: deploymentRegion ?? "us-east-1" },
    terminationProtection: true,
    naming,
  });
}
