import { expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, projectMetaKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { registerProject } from "../../packages/broker/src/core-host/app/projects.js";
import { latestRevisionRowFor } from "../../packages/broker/src/aws/company-layout.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
const companyId = "org_aaaaaaaaaaaaaaaaaaaa", project = "web";
const definition = { name: project, revision: 1, repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }], setup: [], readiness: [], orchestratorInstructions: "Delegate work." };
const setupCheck = { workspaceId: "workspace", revision: 1, startedAt: "2026-11-21T12:00:00.000Z", startedBy: "owner" };
it.each([{ companyId: "org_bbbbbbbbbbbbbbbbbbbb" }, { orgId: "org_bbbbbbbbbbbbbbbbbbbb" }])("registration refuses to recycle a corrupt ownership tombstone's generation (%j)", async drift => {
  const store = new MemoryDocumentStore(), key = projectMetaKey(companyId, project);
  const item = { ...key, entityType: "PROJECT_META", companyId, project, incarnationRevision: 7, status: "deleted", ...drift };
  await store.put({ item });
  await expect(registerProject(store, companyId, definition)).rejects.toThrow();
  expect(await store.get(key)).toEqual(item);
});
it("local revisions never overwrite setup state added concurrently", async () => {
  const store = new MemoryDocumentStore(), key = projectMetaKey(companyId, project);
  await registerProject(store, companyId, definition);
  const original = store.transact.bind(store); let raced = false;
  store.transact = async items => {
    if (!raced) { raced = true; await store.update({ key, ops: [{ op: "set", path: ["setupCheck"], value: setupCheck }] }); }
    return original(items);
  };
  await registerProject(store, companyId, { ...definition, orchestratorInstructions: "Updated." });
  expect(await store.get(key)).toMatchObject({ setupCheck, incarnationRevision: 1 });
});
it("a retained implicit tombstone hides leftover authoritative legacy revisions", async () => {
  const db = new FakeDynamoDb();
  db.set({ pk: "PROJECT#web", sk: "REV#000000000001", entityType: "PROJECT", definition });
  db.set({ ...projectMetaKey(IMPLICIT_COMPANY_ID, project), entityType: "PROJECT_META", companyId: IMPLICIT_COMPANY_ID, project, incarnationRevision: 2, status: "deleted" });
  expect(await latestRevisionRowFor(db, "state", IMPLICIT_COMPANY_ID, project)).toBeUndefined();
});

it("a setup check that raced retirement cannot attach content or start work on the tombstone", async () => {
  const { createHarness } = await import("../support/task-flow-harness.js");
  const { startProjectSetupCheck } = await import("../../packages/broker/src/core/setup-agent/check.js");
  const h = createHarness({ companyId }); await h.registerProject(definition);
  const key = projectMetaKey(companyId, project), meta = { ...key, entityType: "PROJECT_META", companyId, project, incarnationRevision: 1, status: "active" };
  await h.store.put({ item: meta });
  const original = h.store.transact.bind(h.store);
  h.store.transact = async items => {
    await h.store.put({ item: { ...meta, status: "deleted" } });
    return original(items);
  };
  await expect(startProjectSetupCheck(h.deps, { project, requestId: "11111111-2222-4333-8444-555555555555", startedBy: "owner" })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
  expect(await h.store.get(key)).toEqual({ ...meta, status: "deleted" });
});
