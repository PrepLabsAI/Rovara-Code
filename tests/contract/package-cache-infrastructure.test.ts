// PC2 (shared package cache, S3 per project): the control-plane stack's one new bucket (infra/lib/package-cache.ts), in the named AND the legacy (production) template. Pins exactly the AWS change the owner approves:
//   - one bucket: private, SSE-S3, TLS only, unversioned, retained, `v1/` expiring after 30 days, half-done uploads aborted after a day;
//   - its policy: the broker role alone may get, put and delete `v1/*` and list within `v1/`; the only other statement is the TLS deny;
//   - no identity policy anywhere names the bucket (the worker's role, the broker's own inline policy and every other role are unchanged); the broker learns its name through its packed names.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { BROKER_NAMES } from "@agentx/contracts";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { PACKAGE_CACHE_LIST_SID, PACKAGE_CACHE_OBJECTS_SID } from "../../infra/lib/package-cache.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Json = { Resources: Record<string, { Type: string; Properties: Record<string, unknown>; DeletionPolicy?: string; UpdateReplacePolicy?: string }> };
type Statement = { Sid?: string; Effect: string; Principal?: unknown; Action: string | string[]; Resource: unknown; Condition?: unknown };

const templates = {
  named: Template.fromStack(new ControlPlaneStack(new App(), "PC2NamedControlPlane", { naming: environmentNaming("beta") })).toJSON() as Json,
  legacy: Template.fromStack(new ControlPlaneStack(new App(), "PC2LegacyControlPlane")).toJSON() as Json,
};
const resources = (template: Json, type: string) => Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);

describe.each(Object.entries(templates))("the package cache bucket (%s template)", (_name, template) => {
  const buckets = resources(template, "AWS::S3::Bucket").filter(([id]) => id.startsWith("PackageCache"));
  const bucketId = buckets[0]?.[0] ?? "missing";
  const brokerRoleId = resources(template, "AWS::IAM::Role").find(([id]) => id.startsWith("BrokerServiceRole"))?.[0] ?? "missing";

  it("is one private, encrypted, unversioned, retained bucket whose v1/ objects expire after 30 days", () => {
    expect(buckets).toHaveLength(1);
    const [, bucket] = buckets[0]!;
    expect(bucket.DeletionPolicy).toBe("Retain");
    expect(bucket.UpdateReplacePolicy).toBe("Retain");
    expect(bucket.Properties).toMatchObject({
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
    });
    expect(bucket.Properties).not.toHaveProperty("VersioningConfiguration");
    expect(bucket.Properties["LifecycleConfiguration"]).toEqual({ Rules: [
      { Id: "ExpirePackageCacheEntries", Prefix: "v1/", ExpirationInDays: 30, Status: "Enabled" },
      { Id: "AbortPackageCacheUploads", AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 }, Status: "Enabled" },
    ] });
  });

  it("lets the broker role alone in, to v1/ only, and denies anything not over TLS", () => {
    const policies = resources(template, "AWS::S3::BucketPolicy").filter(([, policy]) => JSON.stringify(policy.Properties["Bucket"]) === JSON.stringify({ Ref: bucketId }));
    expect(policies).toHaveLength(1);
    const statements = (policies[0]![1].Properties["PolicyDocument"] as { Statement: Statement[] }).Statement;
    const bucketArn = { "Fn::GetAtt": [bucketId, "Arn"] };
    const broker = { AWS: { "Fn::GetAtt": [brokerRoleId, "Arn"] } };
    expect(statements).toHaveLength(3);
    expect(statements.find((statement) => statement.Effect === "Deny")).toMatchObject({ Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } }, Principal: { AWS: "*" } });
    expect(statements.find((statement) => statement.Sid === PACKAGE_CACHE_OBJECTS_SID)).toEqual({
      Sid: PACKAGE_CACHE_OBJECTS_SID, Effect: "Allow", Principal: broker, Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource: { "Fn::Join": ["", [bucketArn, "/v1/*"]] },
    });
    expect(statements.find((statement) => statement.Sid === PACKAGE_CACHE_LIST_SID)).toEqual({
      Sid: PACKAGE_CACHE_LIST_SID, Effect: "Allow", Principal: broker, Action: "s3:ListBucket", Resource: bucketArn, Condition: { StringLike: { "s3:prefix": ["v1/*"] } },
    });
  });

  it("is named in no identity policy (the worker's role and the broker's own policy are unchanged)", () => {
    for (const [id, policy] of [...resources(template, "AWS::IAM::Policy"), ...resources(template, "AWS::IAM::ManagedPolicy")]) {
      expect(JSON.stringify(policy.Properties["PolicyDocument"]), id).not.toContain(bucketId);
    }
    for (const [id, role] of resources(template, "AWS::IAM::Role")) expect(JSON.stringify(role.Properties["Policies"] ?? []), id).not.toContain(bucketId);
  });

  it("reaches the broker as a packed name, never a variable of its own", () => {
    const text = JSON.stringify(template);
    expect(text).toContain(`${BROKER_NAMES.packageCacheBucket.code}=`);
    const brokers = resources(template, "AWS::Lambda::Function").filter(([id]) => id.startsWith("Broker") && !id.includes("Slack"));
    for (const [, fn] of brokers) expect(JSON.stringify((fn.Properties["Environment"] as { Variables?: unknown } | undefined)?.Variables ?? {})).not.toContain(BROKER_NAMES.packageCacheBucket.variable);
  });
});
