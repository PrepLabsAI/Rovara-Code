// PC2 review F1: a project's removal takes its shared package cache with it. Code has no project-removal flow of its own: Cloud's project erase walk calls this, as it calls `deleteProjectSecrets` and `deleteProjectWiki`, so a project
// made again under the same name starts with no saved entries, and a removed project's packages do not wait for the bucket's 30-day expiry.
// Order: the OBJECTS first (every object under the project's folder, `v1/o<org>/p<project>/`, recorded or not: an upload that was never finalized included), then every `PKGCACHE#` row of the project's partition (a row that does not
// read included). A failure throws, and leaves the rows, so the walk simply calls again; a row whose object is gone is only a miss meanwhile. Safe to repeat. Keys and counts only; no object is read.
import { projectPk, type DocumentStore, type OrgId } from "@agentx/contracts";
import { PACKAGE_CACHE_ROW_PREFIX, packageCacheProjectPrefix } from "./callback.js";

/** The bucket side of an erase (aws/package-cache-objects.ts): removes every object under `prefix` and returns how many. */
export interface PackageCachePurge {
  deletePrefix(prefix: string): Promise<number>;
}

export interface ProjectPackageCacheErasure { rows: number; objects: number }

/**
 * Removes one project's package cache: its objects, then its records. `objects` undefined: the install has no package cache bucket (only rows, if any, are removed).
 */
export async function deleteProjectPackageCache(
  deps: { store: Pick<DocumentStore, "query" | "delete">; companyId: OrgId; objects: PackageCachePurge | undefined },
  project: string,
): Promise<ProjectPackageCacheErasure> {
  if (project === "") throw new Error("a project's package cache is erased by its name");
  const objects = deps.objects === undefined ? 0 : await deps.objects.deletePrefix(packageCacheProjectPrefix(deps.companyId, project));
  const pk = projectPk(deps.companyId, project);
  let rows = 0;
  let cursor: string | undefined;
  do {
    const page = await deps.store.query({ pk, sk: { op: "beginsWith", prefix: PACKAGE_CACHE_ROW_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      await deps.store.delete({ key: item });
      rows += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return { rows, objects };
}
