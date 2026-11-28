import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { Ec2RuntimeBindingSchema, WorkerInvokeTokenClaimsSchema, WorkspaceSessionSchema } from "../../packages/contracts/src/session.js";
import { WorkspaceDeploymentModeSchema, WorkspaceInstanceSchema } from "../../packages/contracts/src/workspace.js";
import { parseRuntimeBinding } from "../../packages/broker/src/aws/lambda.js";
import { createDispatcherHandler } from "../../packages/broker/src/aws/dispatcher.js";
import { cliRuntimeBinding } from "../../packages/cli/src/admin/register.js";
import { account } from "../support/slack-broker.js";

const binding = {
  deploymentMode: "ec2-ebs" as const,
  launchTemplateId: "lt-0123456789abcdef0",
  subnets: [
    { availabilityZone: "us-east-1a", subnetId: "subnet-0123456789abcdef0" },
    { availabilityZone: "us-east-1b", subnetId: "subnet-0fedcba9876543210" },
  ],
  volumeSizeGiB: 20,
  volumeType: "gp3" as const,
} as const;

const now = new Date().toISOString();
const legacyRuntime = {
  runtimeArn: `arn:aws:retired:us-east-1:${account}:runtime/agentx`,
  endpointQualifier: "DEFAULT",
  runtimeSessionId: randomUUID(),
};
const workspaceBase = {
  id: randomUUID(),
  ownerKey: "a".repeat(64),
  projectName: "payments",
  projectRevision: 1,
  rootPath: "/mnt/workspace",
  status: "READY",
  fence: 1,
  createdAt: now,
  updatedAt: now,
};

describe("the ec2-ebs deployment mode", () => {
  it("is the only mode accepted for new registrations", () => {
    expect(WorkspaceDeploymentModeSchema.options).toEqual(["ec2-ebs"]);
  });

  it("stores an ec2-ebs workspace without any legacy routing", () => {
    const workspace = WorkspaceInstanceSchema.parse({ ...workspaceBase, deploymentMode: "ec2-ebs" });
    expect(workspace).toMatchObject({ deploymentMode: "ec2-ebs" as const, activeOperationId: null, });
    for (const field of ["runtimeArn", "endpointQualifier", "runtimeSessionId"] as const) {
      expect(() => WorkspaceInstanceSchema.parse({
        ...workspaceBase, deploymentMode: "ec2-ebs" as const, [field]: legacyRuntime[field],
      })).toThrow(new RegExp(`ec2-ebs workspaces must not have ${field}`));
    }
    expect(() => WorkspaceInstanceSchema.parse({
      ...workspaceBase,
      deploymentMode: "ec2-ebs" as const,
      capacityProviderArn: `arn:aws:retired:us-east-1:${account}:capacity-provider/agentx`,
    })).toThrow(/must not have capacityProviderArn/);
  });

  it("still requires the legacy routing of a legacy workspace", () => {
    expect(WorkspaceInstanceSchema.parse({ ...workspaceBase, ...legacyRuntime, deploymentMode: "demo-microvm" }))
      .toMatchObject(legacyRuntime);
    for (const field of ["runtimeArn", "endpointQualifier", "runtimeSessionId"] as const) {
      const rest: Partial<typeof legacyRuntime> = { ...legacyRuntime };
      delete rest[field];
      expect(() => WorkspaceInstanceSchema.parse({ ...workspaceBase, ...rest, deploymentMode: "demo-microvm" }))
        .toThrow(new RegExp(`demo-microvm workspaces require ${field}`));
    }
  });
});

describe("the ec2-ebs runtime binding", () => {

  it("refuses legacy fields, a zone with two subnets, and an unsupported volume", () => {
    expect(() => parseRuntimeBinding({ ...binding, runtimeArn: legacyRuntime.runtimeArn })).toThrow(/CONFIG_INVALID/);
    expect(() => parseRuntimeBinding({
      ...binding,
      subnets: [binding.subnets[0], { availabilityZone: "us-east-1a", subnetId: "subnet-0fedcba9876543210" }],
    })).toThrow(/only one subnet/);
    expect(() => parseRuntimeBinding({ ...binding, subnets: [] })).toThrow(/CONFIG_INVALID/);
    expect(() => parseRuntimeBinding({ ...binding, volumeType: "io2" })).toThrow(/volumeType/);
    expect(() => parseRuntimeBinding({ ...binding, volumeSizeGiB: 0 })).toThrow(/volumeSizeGiB/);
    expect(() => Ec2RuntimeBindingSchema.parse({ ...binding, launchTemplateId: "template" })).toThrow(/launch template/);
  });

});

describe("admin project register flags (#84)", () => {
  const defaults = { endpointQualifier: "DEFAULT", volumeSizeGib: "20", volumeType: "gp3" };

  it("keeps each mode to its own flags", () => {
    expect(() => cliRuntimeBinding("ec2-ebs", { ...defaults, launchTemplateId: binding.launchTemplateId })).toThrow(/requires --launch-template-id and --subnets/);
    expect(() => cliRuntimeBinding("ec2-ebs", { ...defaults, launchTemplateId: binding.launchTemplateId, subnets: "us-east-1a", runtimeArn: legacyRuntime.runtimeArn }))
      .toThrow(/no longer supported/);
    expect(() => cliRuntimeBinding("ec2-ebs", { ...defaults, launchTemplateId: binding.launchTemplateId, subnets: "us-east-1a" })).toThrow(/not availabilityZone=subnetId/);
    expect(() => cliRuntimeBinding("ec2-ebs", { ...defaults, volumeSizeGib: "big", launchTemplateId: binding.launchTemplateId, subnets: "us-east-1a=subnet-0123456789abcdef0" }))
      .toThrow(/volumeSizeGiB/);
    expect(() => cliRuntimeBinding("demo-microvm", defaults)).toThrow(/only ec2-ebs/);
    expect(() => cliRuntimeBinding("demo-microvm", { ...defaults, runtimeArn: legacyRuntime.runtimeArn, subnets: "x=y" })).toThrow(/only ec2-ebs/);
  });
});

describe("the SESSION record", () => {
  const workspaceId = randomUUID();
  type Mutable<T> = { -readonly [K in keyof T]: T[K] };
  const ready = {
    workspaceId,
    state: "READY",
    generation: 2,
    volumeId: "vol-0123456789abcdef0",
    availabilityZone: "us-east-1a",
    subnetId: "subnet-0123456789abcdef0",
    instanceId: "i-0123456789abcdef0",
    privateIp: "10.0.12.34",
    launchedAt: now,
    readyAt: now,
    lastActivityAt: now,
    executionArn: `arn:aws:states:us-east-1:${account}:execution:agentx-session-provisioner:ws-${workspaceId}-gen-2`,
  } as const;

  it("parses each state of the session lifecycle", () => {
    expect(WorkspaceSessionSchema.parse(ready)).toEqual(ready);
    expect(WorkspaceSessionSchema.parse({ workspaceId, state: "NONE", generation: 0 })).toMatchObject({ state: "NONE" });
    expect(WorkspaceSessionSchema.parse({
      workspaceId, state: "PROVISIONING", generation: 1, availabilityZone: "us-east-1a", subnetId: ready.subnetId,
    })).toMatchObject({ state: "PROVISIONING" });
    const withoutInstance: Mutable<Partial<typeof ready>> = { ...ready };
    delete withoutInstance.instanceId;
    delete withoutInstance.privateIp;
    expect(WorkspaceSessionSchema.parse({ ...withoutInstance, state: "STOPPED" })).toMatchObject({ state: "STOPPED" });
    expect(WorkspaceSessionSchema.parse({ ...ready, state: "STOPPING" })).toMatchObject({ state: "STOPPING" });
    expect(WorkspaceSessionSchema.parse({ ...withoutInstance, state: "DELETED" })).toMatchObject({ state: "DELETED" });
    for (const state of ["FAILED", "DELETING"] as const) {
      expect(WorkspaceSessionSchema.parse({ ...ready, state })).toMatchObject({ state });
    }
  });

  it("refuses records whose fields contradict their state", () => {
    const withoutIp: Mutable<Partial<typeof ready>> = { ...ready };
    delete withoutIp.privateIp;
    expect(() => WorkspaceSessionSchema.parse(withoutIp)).toThrow(/privateIp is required while READY/);
    expect(() => WorkspaceSessionSchema.parse({ ...ready, state: "STOPPED" })).toThrow(/instanceId must be absent once STOPPED/);
    expect(() => WorkspaceSessionSchema.parse({ workspaceId, state: "NONE", generation: 1 })).toThrow(/generation is 0/);
    expect(() => WorkspaceSessionSchema.parse({ workspaceId, state: "NONE", generation: 0, volumeId: ready.volumeId }))
      .toThrow(/volumeId must be absent/);
    expect(() => WorkspaceSessionSchema.parse({ workspaceId, state: "FAILED", generation: 1, volumeId: ready.volumeId }))
      .toThrow(/availabilityZone is required with a volume/);
    expect(() => WorkspaceSessionSchema.parse({ workspaceId, state: "PROVISIONING", generation: 1 }))
      .toThrow(/availabilityZone is required while provisioning/);
    expect(() => WorkspaceSessionSchema.parse({ ...ready, state: "RUNNING" })).toThrow();
    expect(() => WorkspaceSessionSchema.parse({ ...ready, privateIp: "10.0.12" })).toThrow();
    expect(() => WorkspaceSessionSchema.parse({ ...ready, extra: true })).toThrow();
  });
});

describe("the worker invoke token", () => {
  it("names the workspace, generation, operation and fence, and expires in epoch seconds", () => {
    const claims = {
      workspaceId: randomUUID(),
      generation: 1,
      operationId: randomUUID(),
      fence: 3,
      expiresAt: Math.floor(Date.now() / 1_000) + 60,
    };
    expect(WorkerInvokeTokenClaimsSchema.parse(claims)).toEqual({ ...claims, purpose: "WORKSPACE" });
    expect(() => WorkerInvokeTokenClaimsSchema.parse({ ...claims, generation: 0 })).toThrow();
    expect(() => WorkerInvokeTokenClaimsSchema.parse({ ...claims, expiresAt: new Date().toISOString() })).toThrow();
    expect(() => WorkerInvokeTokenClaimsSchema.parse({ ...claims, runtimeSessionId: randomUUID() })).toThrow();
  });
});

describe("ec2-ebs outbox records", () => {
  const operationId = randomUUID();
  const workspaceId = randomUUID();
  const record = {
    id: randomUUID(),
    entityType: "OUTBOX",
    status: "QUEUED",
    operationId,
    workspaceId,
    deploymentMode: "ec2-ebs" as const,
    invocation: {
      protocolVersion: 1, operationId, workspaceId, kind: "resume", fence: 1, projectRevision: 1,
      callbackCapability: "c".repeat(64), payload: {},
    },
  } as const;

  it("fail without an EC2 delivery adapter", async () => {
    const markDelivered = vi.fn(async () => undefined);
    const handler = createDispatcherHandler({
      markDispatching: vi.fn(async () => true), markDelivered, markFailed: vi.fn(async () => undefined), log: () => undefined,
    });
    const result = await handler({ Records: [{ messageId: "m1", body: JSON.stringify(record) }] });
    expect(markDelivered).not.toHaveBeenCalled();
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m1" }]);
  });

});
