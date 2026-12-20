// PC2 (shared package cache, S3 per project): the control-plane stack's one new bucket. Kept out of control-plane.ts (its complexity ratchet).
//  - The bucket holds the trusted dependency store's SHAREABLE entries (npm, yarn1, pip, composer, go, cargo, maven), one object per entry, under `v1/o<org>/p<project>/<ecosystem>/<key>.tar.gz` (the broker makes every key:
//    packages/broker/src/core/package-cache/callback.ts). A worker never holds an AWS credential for it: the broker answers short-lived signed addresses, for one object of the operation's own company and project.
//  - Who may touch it: the BROKER ROLE alone, through the bucket's own policy (the broker's inline policy is at IAM's size limit, so same-account grants go on the resource, as for the artifacts bucket). No identity statement anywhere
//    names it, and the worker instance role, the launch template, the foundation stack, the access stack, the permission boundary (which already allows `s3:*`) and the DNS firewall (which already allows `*.s3.<region>.amazonaws.com`)
//    are unchanged. tests/contract/package-cache-infrastructure.test.ts pins all of it.
//  - Private, SSE-S3, TLS only, unversioned (expiry deletes), retained (CloudFormation cannot delete a full bucket, and the team keeps buckets anyway). Objects under `v1/` expire 30 days after they were written (Get ready writes an
//    entry again when its record is older than 20 days); an upload left half-done is aborted after a day.
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { aws_iam as iam, aws_s3 as s3 } from "aws-cdk-lib";
import type { aws_lambda as lambda } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { addBrokerName } from "./broker-names.js";
import type { AgentXNaming } from "./naming.js";

/** The one prefix the broker reads and writes, and the days an object lives there. */
export const PACKAGE_CACHE_PREFIX = "v1/";
export const PACKAGE_CACHE_EXPIRY_DAYS = 30;
/** The bucket policy statement's Sids (the contract test reads them). */
export const PACKAGE_CACHE_OBJECTS_SID = "BrokerPackageCacheObjects";
export const PACKAGE_CACHE_LIST_SID = "BrokerPackageCacheList";

/** The bucket and its policy, and the bucket's name in the broker's packed names. In both the legacy and the named template. */
export function addPackageCache(scope: Construct, props: { naming: AgentXNaming; broker: lambda.Function }): s3.Bucket {
  const bucket = new s3.Bucket(scope, "PackageCache", {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    encryption: s3.BucketEncryption.S3_MANAGED,
    enforceSSL: true,
    versioned: false,
    lifecycleRules: [
      { id: "ExpirePackageCacheEntries", prefix: PACKAGE_CACHE_PREFIX, expiration: Duration.days(PACKAGE_CACHE_EXPIRY_DAYS) },
      { id: "AbortPackageCacheUploads", abortIncompleteMultipartUploadAfter: Duration.days(1) },
    ],
    removalPolicy: RemovalPolicy.RETAIN,
  });
  const broker = new iam.ArnPrincipal(props.broker.role!.roleArn);
  bucket.addToResourcePolicy(new iam.PolicyStatement({
    sid: PACKAGE_CACHE_OBJECTS_SID, principals: [broker], actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], resources: [bucket.arnForObjects(`${PACKAGE_CACHE_PREFIX}*`)],
  }));
  // Listing within `v1/` only (the plan's statement); the broker never lists, and reads a HEAD that S3 refuses as an absent object either way (aws/package-cache-objects.ts).
  bucket.addToResourcePolicy(new iam.PolicyStatement({
    sid: PACKAGE_CACHE_LIST_SID, principals: [broker], actions: ["s3:ListBucket"], resources: [bucket.bucketArn], conditions: { StringLike: { "s3:prefix": [`${PACKAGE_CACHE_PREFIX}*`] } },
  }));
  addBrokerName(props.broker, props.naming, "packageCacheBucket", bucket.bucketName, bucket.bucketName);
  return bucket;
}
