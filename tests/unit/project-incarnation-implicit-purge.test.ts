// Retirement's catalogue fence. #1650: the built-in company's unscoped `PROJECT_CATALOG` witness is gone, so only the company's own catalogue row is fenced.
import { expect, it } from "vitest";
import { orgProjectCatalogKey, projectMetaKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { retireProjectIncarnation } from "../../packages/broker/src/core/project-incarnation.js";

const companyId = "org_aaaaaaaaaaaaaaaaaaaa", project = "web", key = projectMetaKey(companyId, project), catalogKey = orgProjectCatalogKey(companyId, project);

it.each(["absent", "unstamped"])("retirement fences its catalogue snapshot when initialization races a stamp (%s)", async shape => {
  const store = new MemoryDocumentStore();
  if (shape === "unstamped") await store.put({ item: { ...catalogKey, entityType: "PROJECT_CATALOG", name: project, latestRevision: 1 } });
  const transact = store.transact.bind(store);
  store.transact = async items => {
    await store.put({ item: { ...catalogKey, entityType: "PROJECT_CATALOG", name: project, latestRevision: 1, incarnationRevision: 7 } });
    return transact(items);
  };
  await expect(retireProjectIncarnation(store, companyId, project)).rejects.toMatchObject({ code: "PROJECT_REVISION_MISMATCH" });
  expect(await store.get(key)).toBeUndefined();
  expect(await store.get(catalogKey)).toMatchObject({ incarnationRevision: 7 });
});
