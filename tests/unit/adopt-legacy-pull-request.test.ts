// W-BRANCH: a pull request an earlier version opened is adopted only when a successful publication of the same workspace STORED its head branch. The operation is found by that stored branch (the branch no longer holds the
// operation's id), and the branch may be the new `rovara/<short-name>-<hex>` or the legacy `agentx/<uuid>` a task in flight was stored with.
import { describe, expect, it } from "vitest";
import { adoptLegacyPullRequest } from "../../packages/broker/src/aws/broker-primitives.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const WORKSPACE = "8d0f6f6e-9e0a-4a53-8f7a-111111111111";
const URL_ = "https://github.com/acme/web";
const NEW_BRANCH = "rovara/add-csv-export-a1b2c3";
const OLD_BRANCH = "agentx/0b7f8a52-6a4c-4c1e-9d0e-0f2a6f1e9c11";

const publication = (headBranch: string, over: Record<string, unknown> = {}) => ({ repository: "web", repositoryUrl: URL_, headBranch, baseBranch: "main", title: "t", body: "b", draft: true, ...over });
function world(rows: Array<{ id: string; kind?: string; status?: string; publication?: Record<string, unknown> }>) {
  const db = new FakeDynamoDb();
  for (const row of rows) db.set({ pk: `WORKSPACE#${WORKSPACE}`, sk: `OPERATION#${row.id}`, entityType: "OPERATION", id: row.id, workspaceId: WORKSPACE, kind: row.kind ?? "publish", status: row.status ?? "SUCCEEDED", ...(row.publication === undefined ? {} : { publication: row.publication }) });
  return { dependencies: { documentClient: db, tableName: "state" } as never, db };
}
const remote = (headBranch: string, over: Record<string, unknown> = {}) => ({ number: 42, url: "https://github.com/acme/web/pull/42", state: "open", headBranch, baseBranch: "main", headCommit: "a".repeat(40), title: "t", body: "b", ...over }) as never;

describe("adopting a pull request an earlier version opened", () => {
  it("finds the publication by the branch it stored, for the new name", async () => {
    const w = world([{ id: "op-other", publication: publication("rovara/other-title-ffffff") }, { id: "op-1", publication: publication(NEW_BRANCH) }]);
    const record = await adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(NEW_BRANCH));
    expect(record).toMatchObject({ createdByOperationId: "op-1", headBranch: NEW_BRANCH, number: 42 });
  });

  it("a failed publication that stored the same branch never shadows the successful one", async () => {
    const w = world([{ id: "op-0", status: "FAILED", publication: publication(NEW_BRANCH) }, { id: "op-1", publication: publication(NEW_BRANCH) }, { id: "op-2", status: "INTERRUPTED", publication: publication(NEW_BRANCH) }]);
    expect(await adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(NEW_BRANCH))).toMatchObject({ createdByOperationId: "op-1" });
  });

  it("and for the legacy name a task in flight was stored with", async () => {
    const w = world([{ id: "op-1", publication: publication(OLD_BRANCH) }]);
    expect(await adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(OLD_BRANCH))).toMatchObject({ createdByOperationId: "op-1", headBranch: OLD_BRANCH });
  });

  it("refuses a branch no publication of this workspace stored, whatever its shape (the id is not read out of the name any more)", async () => {
    const w = world([{ id: "0b7f8a52-6a4c-4c1e-9d0e-0f2a6f1e9c11", publication: publication("rovara/something-else-000000") }]);
    // A legacy branch whose uuid IS an operation of this workspace, but which stored another branch: not backed.
    await expect(adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(OLD_BRANCH))).rejects.toThrow(/not backed by a successful/);
    await expect(adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(NEW_BRANCH))).rejects.toThrow(/not backed by a successful/);
  });

  it("refuses a branch that is not a working branch at all, and a publication that did not succeed, or is for another repository, or another base", async () => {
    const w = world([{ id: "op-1", publication: publication(NEW_BRANCH) }]);
    for (const branch of ["main", "feature/x", "rovara/../x", "rovara/%2e%2e"]) await expect(adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(branch))).rejects.toThrow(/not owned by this AgentX workspace/);
    const failed = world([{ id: "op-1", status: "FAILED", publication: publication(NEW_BRANCH) }]);
    await expect(adoptLegacyPullRequest(failed.dependencies, WORKSPACE, "web", URL_, remote(NEW_BRANCH))).rejects.toThrow(/not backed by a successful/);
    await expect(adoptLegacyPullRequest(w.dependencies, WORKSPACE, "api", URL_, remote(NEW_BRANCH))).rejects.toThrow(/not backed by a successful/);
    await expect(adoptLegacyPullRequest(w.dependencies, WORKSPACE, "web", URL_, remote(NEW_BRANCH, { baseBranch: "develop" }))).rejects.toThrow(/not backed by a successful/);
  });

  it("never reads another workspace's operations", async () => {
    const w = world([{ id: "op-1", publication: publication(NEW_BRANCH) }]);
    await expect(adoptLegacyPullRequest(w.dependencies, "9e1f7f7f-0000-4000-8000-222222222222", "web", URL_, remote(NEW_BRANCH))).rejects.toThrow(/not backed by a successful/);
  });
});
