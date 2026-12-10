// TE-H1 browser evidence on a hosted company: the objects a run's `browser-evidence` upload leaves for the keeper (`browser-evidence/<workspace>/<operation>/<sha256>`, core/proof/browser-evidence-upload.ts).
// The upload callback writes them through the callback layer's own handle; the keeper reads them back (and drops them) through THIS one, which holds every access to what the evidence store (company-evidence-blobs.ts) would refuse
// because the key is not under `private/<owner>/<workspace>/evidence...`:
//   get, delete   only a key of exactly the form above whose workspace is one THIS company's own store holds (a workspace of another company, a legacy one, a malformed id or a key of any other shape: not there / refused in fixed words);
//   stat          the same keys, otherwise "not there";
//   put, deletePrefix   not offered (the upload callback writes with its own handle, and the keeper only reads and drops).
// Fails closed everywhere, and nothing here names a key, a company or a cause in what it says.
import { BROWSER_EVIDENCE_UPLOAD_MAX_BYTES, ObjectKeyError, type DocumentStore, type ObjectStat, type ObjectStorage, type OrgId } from "@agentx/contracts";
import { locateWorkspace } from "../core/task-flow/workspace-location.js";

export const BROWSER_UPLOAD_STORE_REFUSAL = "this browser evidence object is not one of this company's own";

/** `browser-evidence/<workspace uuid>/<operation uuid>/<sha256>`: exactly what the upload callback names (UUIDs from the broker's own ids, a content address). */
const UPLOAD_KEY = /^browser-evidence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-f0-9]{64}$/u;

export interface CompanyBrowserUploadObjectsOptions {
  /** The registry's shared `object-storage` point (every company's objects in one bucket); never used as it is. */
  blobs: ObjectStorage;
  /** The company's own store: where the workspace record that binds a key to this company is read. */
  store: Pick<DocumentStore, "get">;
  companyId: OrgId;
  /** Told, best effort, why an access gave nothing. Fixed words only; a fault in it never reaches the caller. */
  refused?: (reason: "not_browser_upload_key" | "workspace_not_company" | "storage_unavailable") => void;
}

export function createCompanyBrowserUploadObjects(options: CompanyBrowserUploadObjectsOptions): ObjectStorage {
  const { blobs, store, companyId } = options;
  const note = (reason: "not_browser_upload_key" | "workspace_not_company" | "storage_unavailable"): void => { try { options.refused?.(reason); } catch { /* a log never changes an answer */ } };
  /** True only for an upload key of a workspace THIS company's own store holds. */
  const held = async (key: string): Promise<boolean> => {
    const match = typeof key === "string" ? UPLOAD_KEY.exec(key) : null;
    if (match === null) { note("not_browser_upload_key"); return false; }
    const workspaceId = match[1]!;
    try {
      const located = await locateWorkspace({ store, companyId }, workspaceId);
      if (located === undefined || located.workspace["id"] !== workspaceId) { note("workspace_not_company"); return false; }
      return true;
    } catch { note("storage_unavailable"); return false; }
  };
  return {
    async put(): Promise<void> { throw new ObjectKeyError(BROWSER_UPLOAD_STORE_REFUSAL); },
    async get(key: string, maxBytes: number): Promise<Uint8Array | undefined> {
      if (!await held(key) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return undefined;
      try { return await blobs.get(key, Math.min(maxBytes, BROWSER_EVIDENCE_UPLOAD_MAX_BYTES + 1)); } catch { note("storage_unavailable"); return undefined; }
    },
    async stat(key: string): Promise<ObjectStat | undefined> {
      if (!await held(key)) return undefined;
      try { return await blobs.stat(key); } catch { return undefined; }
    },
    async delete(key: string): Promise<void> {
      if (!await held(key)) throw new ObjectKeyError(BROWSER_UPLOAD_STORE_REFUSAL);
      await blobs.delete(key);
    },
    async deletePrefix(): Promise<boolean> { throw new ObjectKeyError(BROWSER_UPLOAD_STORE_REFUSAL); },
  };
}
