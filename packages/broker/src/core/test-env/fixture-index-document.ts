// The fixture store's index over the install's document store (on a hosted install: the control-plane state table). One row per (org, project, digest) under the project's own partition, the key every other
// per-project record of the test environment uses (`projectPk(orgId, project)`), so two orgs, or two projects, never share a row:
//   pk  ORG#<org>#PROJECT#<project>      sk  FIXTURE#<digest>
// The spec slice an approval pins (`mockSpecSliceKey`) is its own row under its own partition, as the store's contract says.
// Writes are conditional: a new row only if absent (`putIfAbsent`), a change only if the row's `version` is the one read (`replace`). A row that does not read back as a fixture record of the key it sits under is "none",
// never trusted. No row expires: a fake is kept until it is withdrawn.
import { projectPk, queryAll, when, mockSpecSliceDigest, type DocumentStore, type MockSpecSlice, type OrgId, type StoredDocument } from "@agentx/contracts";
import { fixtureStoreId, type FixtureIndexPort, type FixtureRecord } from "./fixture-store.js";

export const FIXTURE_ROW_PREFIX = "FIXTURE#";
const LIST_MAX = 500;
const STATUSES: ReadonlySet<string> = new Set(["pending", "approved", "rejected", "withdrawn"]);
const ORIGINS: ReadonlySet<string> = new Set(["recorded", "written", "imported"]);
const RECORDED_FROM: ReadonlySet<string> = new Set(["synthetic", "test_account", "written"]);
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const keyOf = (orgId: string, project: string, digest: string) => ({ pk: projectPk(orgId as OrgId, project), sk: `${FIXTURE_ROW_PREFIX}${digest}` });

/** The row as a stored document, or the record when a document reads back as exactly one. */
const documentOf = (record: FixtureRecord): StoredDocument => ({ ...JSON.parse(JSON.stringify(record)) as Record<string, never>, ...keyOf(record.orgId, record.project, record.digest), entityType: "FIXTURE_RECORD" });

function recordOf(item: StoredDocument | undefined, orgId: string, project: string, digest?: string): FixtureRecord | undefined {
  if (item === undefined || item["entityType"] !== "FIXTURE_RECORD") return undefined;
  const { pk: _pk, sk: _sk, entityType: _entityType, ...rest } = item;
  void _pk; void _sk; void _entityType;
  const row = rest as unknown as FixtureRecord;
  const ok = text(row.storeId) && text(row.orgId) && text(row.project) && text(row.digest) && text(row.dependencyId) && text(row.family) && text(row.protocol) && ORIGINS.has(row.origin) && RECORDED_FROM.has(row.recordedFrom)
    && STATUSES.has(row.status) && count(row.revision) && count(row.entries) && count(row.faults) && count(row.bytes) && count(row.version) && row.version >= 1 && typeof row.scanClean === "boolean" && typeof row.firstFromTestAccount === "boolean"
    && text(row.submittedBy) && text(row.submittedAt);
  // The row must be the one its key says: another org's or project's row, or one with a store id that is not its own, is not found.
  if (!ok || row.orgId !== orgId || row.project !== project || (digest !== undefined && row.digest !== digest) || row.storeId !== fixtureStoreId(orgId, project, row.digest) || item.sk !== `${FIXTURE_ROW_PREFIX}${row.digest}`) return undefined;
  return row;
}

export function documentFixtureIndex(store: Pick<DocumentStore, "get" | "put" | "query">): FixtureIndexPort {
  return {
    async get(orgId, project, digest) {
      return recordOf(await store.get(keyOf(orgId, project, digest)), orgId, project, digest);
    },
    async putIfAbsent(record) {
      return (await store.put({ item: documentOf(record), condition: when.absent() })).applied;
    },
    async replace(record, expectedVersion) {
      return (await store.put({ item: documentOf(record), condition: when.and(when.exists("pk"), when.eq("version", expectedVersion), when.eq("orgId", record.orgId), when.eq("project", record.project)) })).applied;
    },
    async listByDependency(orgId, project, dependencyId) {
      const items = await queryAll(store, { pk: projectPk(orgId as OrgId, project), sk: { op: "beginsWith", prefix: FIXTURE_ROW_PREFIX }, filter: when.eq("dependencyId", dependencyId), limit: LIST_MAX });
      return items.slice(0, LIST_MAX).flatMap((item) => { const row = recordOf(item, orgId, project); return row === undefined || row.dependencyId !== dependencyId ? [] : [row]; });
    },
    async putMockSpecSlice(key, digest, slice) {
      const row = { pk: key, sk: "SLICE", entityType: "MOCK_SPEC_SLICE", digest, slice } as unknown as StoredDocument;
      if ((await store.put({ item: row, condition: when.absent() })).applied) return true;
      const existing = await store.get({ pk: key, sk: "SLICE" });
      return existing !== undefined && existing["digest"] === digest && mockSpecSliceDigest(existing["slice"] as unknown as MockSpecSlice) === digest;
    },
    async getMockSpecSlice(key) {
      const found = await store.get({ pk: key, sk: "SLICE" });
      if (found === undefined || found["entityType"] !== "MOCK_SPEC_SLICE" || typeof found["digest"] !== "string") return undefined;
      return { digest: found["digest"], slice: found["slice"] as unknown as MockSpecSlice };
    },
  };
}
