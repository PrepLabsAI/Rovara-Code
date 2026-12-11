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
import { MACHINE_IMAGE_PINNED_TAG, MACHINE_IMAGE_PURPOSE_TAG, MACHINE_IMAGE_RETAIN_COUNT, MACHINE_IMAGE_STACK, WORKER_SETTING_PARAMETERS, verifierImageOf } from "@agentx/contracts";
import { applyLegacyRuntimeBoundary } from "./legacy-runtime-boundary.js";
import { type AgentXNaming, legacyNaming } from "./naming.js";
import { AGENTX_PRODUCTION_WORKER_REPOSITORY } from "./release-pipeline.js";

/**
 * MACHINE-IMAGE: the pre-built machine image of every release. EC2 Image Builder boots the stock Amazon Linux 2023 x86 image, installs Docker, pulls the worker, executor and verifier
 * images into a Docker data root (`/opt/rovara/docker-seed`, see infra/machine-image.sh), proves the result on a second machine booted from it, and publishes an AMI.
 * The release step (scripts/release-machine-image.ts) starts the pipeline and pins the AMI through the setting the session provisioner already reads (`worker-qualified-ami-x86`);
 * boot.sh copies the seed into each new workspace volume. The stock image stays the fallback: without a pin, or without the seed, a worker boots exactly as it did.
 *
 * One component, static: the image refs are read from the runtime stack's settings when the build runs, so a release changes no CloudFormation here. Only the bake script's text changes the
 * component (and so its version). The release deploys the stack in every environment before it starts the bake (see machineImageStack below).
 */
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

const SCRIPT_PATH = "/usr/local/libexec/rovara-machine-image";

/**
 * The component document: schema 1.0, a build phase that writes the script and bakes, and a test phase that runs `verify` from the script the build phase left in the image. The test phase
 * runs on a second machine booted from the new AMI, so the file is there (it is also what boot.sh calls at every boot); the script text is therefore in the document once, which keeps it
 * well under Image Builder's 16000-character limit for an inline component.
 */
export function machineImageComponentDocument(args: { region: string; settingsPrefix: string; verifierImage: string }): string {
  const script = bakeScript();
  const argument = `${args.region} ${args.settingsPrefix} ${args.verifierImage}`;
  const body = script.split("\n").map((line) => (line === "" ? "" : `              ${line}`)).join("\n");
  return [
    "name: RovaraWorkerMachineImage",
    "description: Docker and the worker, executor and verifier images, ready for a new workspace volume",
    "schemaVersion: 1.0",
    "phases:",
    "  - name: build",
    "    steps:",
    "      - name: bake",
    "        action: ExecuteBash",
    "        inputs:",
    "          commands:",
    "            - |",
    `              cat >${SCRIPT_PATH} <<'ROVARA_MACHINE_IMAGE'`,
    body.trimEnd(),
    "              ROVARA_MACHINE_IMAGE",
    `              chmod 0700 ${SCRIPT_PATH}`,
    `              ${SCRIPT_PATH} bake ${argument}`,
    "  - name: test",
    "    steps:",
    "      - name: verify",
    "        action: ExecuteBash",
    "        inputs:",
    "          commands:",
    `            - ${SCRIPT_PATH} verify ${argument}`,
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
    const tags = { Application: "AgentX", Environment: naming.environmentTagValue, [MACHINE_IMAGE_PURPOSE_TAG.key]: MACHINE_IMAGE_PURPOSE_TAG.value };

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
      blockDeviceMappings: [{ deviceName: "/dev/xvda", ebs: { volumeSize: MACHINE_IMAGE_ROOT_GIB, volumeType: "gp3", deleteOnTermination: true } }],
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
      // The L1 types amiDistributionConfiguration as plain JSON (`any`), so CDK passes its keys through unchanged: they must be CloudFormation's own names (Name, AmiTags). Lower-case keys fail
      // CloudFormation's validation, and without AmiTags the AMI would lack rovara:purpose, so the release step would never pin it (beta cdk diff, INFRA-BETA-1130).
      distributions: [{ region: this.region, amiDistributionConfiguration: { Name: `${prefix}-worker-{{ imagebuilder:buildDate }}`, AmiTags: tags } }],
      tags,
    });
    const pipeline = new imagebuilder.CfnImagePipeline(this, "Pipeline", {
      name: `${prefix}-worker-machine-image`,
      imageRecipeArn: recipe.attrArn,
      infrastructureConfigurationArn: infrastructure.attrArn,
      distributionConfigurationArn: distribution.attrArn,
      imageTestsConfiguration: { imageTestsEnabled: true, timeoutMinutes: MACHINE_IMAGE_BUILD_TIMEOUT_MINUTES },
      status: "ENABLED",
      imageTags: tags,
      tags,
    });

    // Retention: Image Builder keeps the newest MACHINE_IMAGE_RETAIN_COUNT images of each recipe version (COUNT counts per recipe version: a recipe change starts a new group, and an older group keeps up to that many until it is removed) and deletes older ones with their AMIs and snapshots, except an AMI the release has
    // tagged as the pin now (so a rollback pin on an old AMI is never deleted from under the launches). Its own role, so the release role never needs a delete right.
    const lifecycleRole = new iam.Role(this, "LifecycleRole", {
      assumedBy: new iam.ServicePrincipal("imagebuilder.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": this.account } } }),
      description: `Image Builder deletes old ${naming.environmentTagValue} worker machine images`,
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/EC2ImageBuilderLifecycleExecutionPolicy")],
    });
    new imagebuilder.CfnLifecyclePolicy(this, "Retention", {
      name: `${prefix}-worker-machine-image-retention`,
      description: `Keep the newest ${MACHINE_IMAGE_RETAIN_COUNT} worker machine images and the pinned one`,
      executionRole: lifecycleRole.roleArn,
      resourceType: "AMI_IMAGE",
      // tagMap selects on ANY of its tags (OR), so it names only the purpose tag this stack puts on its own images: it never reaches another Image Builder image of the account.
      resourceSelection: { tagMap: { [MACHINE_IMAGE_PURPOSE_TAG.key]: MACHINE_IMAGE_PURPOSE_TAG.value } },
      policyDetails: [{
        action: { type: "DELETE", includeResources: { amis: true, snapshots: true } },
        filter: { type: "COUNT", value: MACHINE_IMAGE_RETAIN_COUNT },
        exclusionRules: { amis: { tagMap: { [MACHINE_IMAGE_PINNED_TAG]: "true" } } },
      }],
      status: "ENABLED",
      tags,
    });

    new CfnOutput(this, MACHINE_IMAGE_STACK_OUTPUTS.pipelineArn, { value: pipeline.attrArn });
    new CfnOutput(this, MACHINE_IMAGE_STACK_OUTPUTS.recipeVersion, { value: version });
  }
}

/**
 * The stack is part of the legacy install's app, the same in every environment that runs it (beta and production): the release deploys it (scripts/release-production.ts, step 5c) before it
 * starts the bake, so no environment waits for a hand deploy and none boots from the stock image while another boots the baked one (owner pick 10, 2026-12-11; PROD-CHECKLIST F3).
 * Named environments have no worker machine image pipeline of their own yet.
 */
export function machineImageStack(app: App, naming: AgentXNaming, deploymentRegion: string | undefined): MachineImageStack | undefined {
  if (naming.env !== undefined) return undefined;
  const stack = new MachineImageStack(app, "AgentXMachineImage", {
    description: "AgentX pre-built worker machine image (EC2 Image Builder)",
    env: { region: deploymentRegion ?? "us-east-1" },
    terminationProtection: true,
    naming,
  });
  // The release deploys this stack every time, so its two roles (the build machines' and the lifecycle's) carry the legacy deny-only runtime boundary like the other legacy roles.
  applyLegacyRuntimeBoundary(stack, naming, "machine-image");
  return stack;
}
