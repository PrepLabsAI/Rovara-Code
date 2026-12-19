// PC2 (rule D proof): the control plane gains exactly the shared package cache (infra/lib/package-cache.ts), in both layouts:
//   - PackageCache: one AWS::S3::Bucket (private, SSE-S3, unversioned, retained, `v1/` expiring after 30 days, half-done uploads aborted after a day);
//   - its AWS::S3::BucketPolicy: the broker role alone on `v1/*` (get, put, delete) and listing within `v1/`, plus the TLS deny;
//   - the bucket's name in the broker's packed names (`pc=`), which changes the names parameter's value and so its revision (the broker's AGENTX_NAMES_REVISION).
// Each digest test that pins the rest of a control plane asserts the bucket here (tests/contract/package-cache-infrastructure.test.ts asserts every property), then takes it out and puts the packed names and their revision back as they were
// (withoutPackageCache), so the pins it holds stay the ones recorded before this change.
import { expect } from "vitest";
import { BROKER_NAMES_PARAMETER_VARIABLE } from "@agentx/contracts";
import { brokerNamesRevision } from "../../infra/lib/broker-names.js";

type Resource = { Type: string; Properties: Record<string, unknown> };
type Template = { Resources: Record<string, Resource> };

const REVISION_PREFIX = /^v1:([0-9a-f]{64}):/u;

export function withoutPackageCache<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const buckets = Object.keys(resources).filter((id) => /^PackageCache[0-9A-F]{8}$/u.test(id) && resources[id]!.Type === "AWS::S3::Bucket");
  expect(buckets).toHaveLength(1);
  const bucketId = buckets[0]!;
  const policies = Object.keys(resources).filter((id) => resources[id]!.Type === "AWS::S3::BucketPolicy" && JSON.stringify(resources[id]!.Properties["Bucket"]) === JSON.stringify({ Ref: bucketId }));
  expect(policies).toHaveLength(1);
  delete resources[bucketId];
  delete resources[policies[0]!];

  // The packed names: the `pc=` piece out, and the revision the remaining list would have had, everywhere the old one stood.
  const parameter = resources["BrokerNamesParameter"];
  if (parameter === undefined) return input;
  const join = (parameter.Properties["Value"] as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
  const parts = join[1];
  const at = parts.findIndex((part, index) => typeof part === "string" && /(?:^|,|:)pc=$/u.test(part) && JSON.stringify(parts[index + 1]) === JSON.stringify({ Ref: bucketId }));
  expect(at).toBeGreaterThanOrEqual(0);
  const piece = parts[at] as string;
  const kept = piece.replace(/,?pc=$/u, "");
  const rest = [...parts.slice(0, at), ...(kept === "" ? [] : [kept]), ...parts.slice(at + 2)];
  // Adjacent literals merge, as CloudFormation's own join of them would.
  const merged = rest.reduce<unknown[]>((list, part) => {
    const last = list[list.length - 1];
    if (typeof part === "string" && typeof last === "string") list[list.length - 1] = last + part; else list.push(part);
    return list;
  }, []);
  const first = merged[0] as string;
  const found = REVISION_PREFIX.exec(first);
  // A template whose revision a normalizer already replaced: only the piece comes out.
  if (found === null) { join[1] = merged; return input; }
  const oldRevision = found[1]!;
  const bare = [first.replace(REVISION_PREFIX, ""), ...merged.slice(1)].filter((part) => part !== "");
  const newRevision = brokerNamesRevision({ "Fn::Join": ["", bare] });
  join[1] = [first.replace(oldRevision, newRevision), ...merged.slice(1)];
  expect(JSON.stringify(input)).toContain(BROKER_NAMES_PARAMETER_VARIABLE);
  return JSON.parse(JSON.stringify(input).replaceAll(oldRevision, newRevision)) as T;
}
