// TE-H1 on a hosted company: the keeper's handle to the browser-evidence upload's hand-off object. It reads and drops only `browser-evidence/<workspace>/<operation>/<sha256>` of a workspace THIS company's own store holds.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createCompanyBrowserUploadObjects } from "../../packages/broker/src/core-host/company-browser-upload-objects.js";

const A: OrgId = "org_aaaaaaaaaaaaaaaaaaaa";
const B: OrgId = "org_bbbbbbbbbbbbbbbbbbbb";
const bytes = new Uint8Array([1, 2, 3]);

async function world() {
  const store = new MemoryDocumentStore();
  const shared = createDocumentObjectStorage(store, { companyId: A });
  const wsA = randomUUID(), wsB = randomUUID(), op = randomUUID(), digest = "d".repeat(64);
  await store.put({ item: { ...workspaceKey(A, wsA), entityType: "WORKSPACE", id: wsA, companyId: A, orgId: A } });
  await store.put({ item: { ...workspaceKey(B, wsB), entityType: "WORKSPACE", id: wsB, companyId: B, orgId: B } });
  const refused: string[] = [];
  const forA = createCompanyBrowserUploadObjects({ blobs: shared, store, companyId: A, refused: (reason) => refused.push(reason) });
  const key = (workspace: string, operation = op, sha = digest) => `browser-evidence/${workspace}/${operation}/${sha}`;
  const meta = { contentType: "application/octet-stream", metadata: {}, retention: "evidence-short" };
  return { shared, forA, key, wsA, wsB, op, meta, refused };
}

describe("the keeper's handle to a browser evidence upload on a hosted company", () => {
  it("reads, stats and drops an upload of the company's own workspace", async () => {
    const w = await world();
    await w.shared.put(w.key(w.wsA), bytes, w.meta);
    expect(await w.forA.get(w.key(w.wsA), 100)).toEqual(bytes);
    expect(await w.forA.stat(w.key(w.wsA))).toMatchObject({ bytes: 3 });
    await w.forA.delete(w.key(w.wsA));
    expect(await w.shared.get(w.key(w.wsA), 100)).toBeUndefined();
  });

  it("answers nothing for another company's workspace, an unknown one, and any other shape of key, and never writes", async () => {
    const w = await world();
    await w.shared.put(w.key(w.wsB), bytes, w.meta);
    expect(await w.forA.get(w.key(w.wsB), 100)).toBeUndefined();
    expect(await w.forA.stat(w.key(w.wsB))).toBeUndefined();
    await expect(w.forA.delete(w.key(w.wsB))).rejects.toThrow();
    expect(await w.shared.get(w.key(w.wsB), 100)).toEqual(bytes);
    expect(await w.forA.get(w.key(randomUUID()), 100)).toBeUndefined();
    for (const other of [`private/owner/${w.wsA}/evidence/task/${"d".repeat(64)}`, `browser-evidence-staging/${w.wsA}/${w.op}/x/0.chunk`, `browser-evidence/${w.wsA}/${w.op}/short`,
      `browser-evidence/${w.wsA}/${w.op}/${"d".repeat(64)}/extra`, `browser-evidence/../${w.wsA}/${w.op}/${"d".repeat(64)}`, `browser-evidence/${w.wsA}/not-a-uuid/${"d".repeat(64)}`]) {
      expect(await w.forA.get(other, 100)).toBeUndefined();
      await expect(w.forA.delete(other)).rejects.toThrow();
    }
    await expect(w.forA.put(w.key(w.wsA), bytes, w.meta)).rejects.toThrow();
    await expect(w.forA.deletePrefix("browser-evidence/")).rejects.toThrow();
    expect(await w.forA.get(w.key(w.wsA), 0)).toBeUndefined();
    expect(w.refused).toContain("workspace_not_company");
    expect(w.refused).toContain("not_browser_upload_key");
  });
});
