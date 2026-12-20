// PC2 (shared package cache, S3 per project): the broker side of the worker's `package-cache` callback (contracts `package-cache.ts` says what each stage is for). The worker holds no AWS credential; this answers signed
// addresses for ONE object at a time, and only of the operation's OWN company and project:
//   - the company is the operation record's (the callback layer read it from this company's own store and refused another's); the project is read from the store (the preparation's workspace, or the task the workspace's pointer names),
//     never from the body. The object key is made HERE from both (hashed, `v1/o<org>/p<project>/<ecosystem>/<key>.tar.gz`), so no body can name another company's or project's object;
//   - an entry counts only once this broker has RECORDED it for the project (`PKGCACHE#<ecosystem>#<key>` under the project's partition, READY, with the SHA-256 and length it read back from the object): a download address is
//     answered only for a recorded entry, with that SHA-256, which the worker checks before it unpacks a byte;
//   - only the live Get ready run (a task operation in SETUP_AGENT mode) may upload; any live preparation or task operation of the workspace may download; an ended operation gets nothing;
//   - the upload address signs the length and the SHA-256, so S3 refuses any other bytes; `finalize` reads the object back and drops it (with its record) when it is not what was announced.
// Caps: one entry at most PACKAGE_CACHE_ENTRY_MAX_BYTES; a project keeps at most PACKAGE_CACHE_PROJECT_MAX_BYTES, the oldest entries going first. S3 expires every object 30 days after it was written (the bucket's lifecycle rule), and a
// recorded entry older than PACKAGE_CACHE_REFRESH_DAYS may be uploaded again by Get ready, which renews it. A record whose object is gone is dropped when a download says so (`missing`), after the broker looked for itself.
import { createHash } from "node:crypto";
import {
  PACKAGE_CACHE_ENTRY_MAX_BYTES, PACKAGE_CACHE_PROJECT_MAX_BYTES, PackageCacheRequestSchema, agentXError, projectPk, queryAll, when,
  type DocumentStore, type PackageCacheDownloadAnswer, type PackageCacheUploadAnswer, type ShareablePackageEcosystem, type StoredDocument,
} from "@agentx/contracts";
import { isLiveOperation } from "../e2e/uploads-chunks.js";

/** The object store seam: the package cache bucket, as the broker's own identity reaches it (aws/package-cache-objects.ts). */
export interface PackageCacheObjects {
  /** A PUT address for `key` that S3 accepts only with exactly `bytes` bytes whose SHA-256 is `sha256` (hex), and the headers to send with it. */
  presignPut(key: string, bytes: number, sha256: string, expiresInSeconds: number): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, expiresInSeconds: number): Promise<string>;
  /** The stored object's length and SHA-256 (hex; undefined when S3 holds no checksum for it), or undefined when there is no object. */
  head(key: string): Promise<{ bytes: number; sha256: string | undefined } | undefined>;
  delete(key: string): Promise<void>;
}

export interface PackageCacheCallbackDeps {
  store: Pick<DocumentStore, "get" | "put" | "update" | "delete" | "query">;
  objects: PackageCacheObjects;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/** What the handler reads of the operation the capability belongs to. */
export interface PackageCacheOperation { id: string; companyId: string; workspaceId: string; kind: string; status: string; workflowMode?: string | undefined }

export const PACKAGE_CACHE_ROW_PREFIX = "PKGCACHE#";
export const PACKAGE_CACHE_OBJECT_PREFIX = "v1/";
/** How long a signed address lives (an upload of up to 2 GiB starts within it; a started transfer is not cut off when it ends). */
export const PACKAGE_CACHE_URL_SECONDS = 15 * 60;
/** A recorded entry older than this may be uploaded again (S3 expires objects 30 days after they were written, and counts from the write, not the last read). */
export const PACKAGE_CACHE_REFRESH_DAYS = 20;
export const PACKAGE_CACHE_NOT_AVAILABLE = "the package cache is not available to this run";
const ENTITY = "PACKAGE_CACHE_ENTRY";
const LIST_MAX = 1_000;

const hash16 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/** The object's key: under the version prefix, the company's and the project's hashed ids, the stack and the store's key. Made only here, from the operation's own company and project. */
export function packageCacheObjectKey(companyId: string, project: string, ecosystem: ShareablePackageEcosystem, key: string): string {
  return `${packageCacheProjectPrefix(companyId, project)}${ecosystem}/${key}.tar.gz`;
}

/** The folder of one company's project in the bucket (every object of the project lies under it; erase.ts removes it with the project). */
export function packageCacheProjectPrefix(companyId: string, project: string): string {
  return `${PACKAGE_CACHE_OBJECT_PREFIX}o${hash16(companyId)}/p${hash16(project)}/`;
}

const rowKey = (companyId: string, project: string, ecosystem: string, key: string) => ({ pk: projectPk(companyId, project), sk: `${PACKAGE_CACHE_ROW_PREFIX}${ecosystem}#${key}` });

interface EntryRow { status: "PENDING" | "READY"; companyId: string; project: string; ecosystem: string; key: string; objectKey: string; sha256: string; bytes: number; createdAt: number; operationId: string }

/** The row as an entry of THIS company's and project's key, else undefined (a row that is not exactly what its key says is never believed). */
function entryOf(item: StoredDocument | undefined, companyId: string, project: string): EntryRow | undefined {
  if (item === undefined || item["entityType"] !== ENTITY) return undefined;
  const row = item as unknown as EntryRow & { sk: string };
  const ok = (row.status === "PENDING" || row.status === "READY") && row.companyId === companyId && row.project === project && typeof row.ecosystem === "string" && typeof row.key === "string"
    && /^[a-f0-9]{64}$/u.test(row.sha256) && Number.isSafeInteger(row.bytes) && row.bytes > 0 && Number.isSafeInteger(row.createdAt) && typeof row.operationId === "string"
    && row.sk === `${PACKAGE_CACHE_ROW_PREFIX}${row.ecosystem}#${row.key}` && row.objectKey === packageCacheObjectKey(companyId, project, row.ecosystem as ShareablePackageEcosystem, row.key);
  return ok ? row : undefined;
}

const notAvailable = () => agentXError("NOT_FOUND", PACKAGE_CACHE_NOT_AVAILABLE);
/** Only the live Get ready run writes to the cache. */
const isGetReady = (operation: PackageCacheOperation): boolean => operation.kind === "task" && operation.workflowMode === "SETUP_AGENT";

/**
 * One request of the `package-cache` callback for `operation`, whose project `projectOf` reads from the store (undefined: not available). Every refusal that could tell what another company or project holds is the same "not available".
 */
export async function handlePackageCacheCallback(deps: PackageCacheCallbackDeps, operation: PackageCacheOperation, projectOf: () => Promise<string | undefined>, rawBody: unknown): Promise<Record<string, unknown>> {
  const parsed = PackageCacheRequestSchema.safeParse(rawBody);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the package cache request is not valid");
  if (!isLiveOperation(operation.status) || (operation.kind !== "task" && operation.kind !== "prepare")) throw agentXError("CALLBACK_FORBIDDEN", "the package cache takes requests only from a live preparation or task");
  const body = parsed.data;
  if ((body.stage === "upload-url" || body.stage === "finalize") && !isGetReady(operation)) throw agentXError("CALLBACK_FORBIDDEN", "only Get ready saves packages to the cache");
  const project = await projectOf().catch(() => undefined);
  if (project === undefined || project === "") throw notAvailable();
  const scope = { companyId: operation.companyId, project };
  if (body.stage === "download-urls") return downloadUrls(deps, scope, body.entries, isGetReady(operation));
  if (body.stage === "missing") return { dropped: await dropIfMissing(deps, scope, body.ecosystem, body.key) };
  if (body.stage === "upload-url") return uploadUrl(deps, scope, operation, body);
  return { kept: await finalize(deps, scope, operation, body.ecosystem, body.key) };
}

type Scope = { companyId: string; project: string };

async function uploadUrl(deps: PackageCacheCallbackDeps, scope: Scope, operation: PackageCacheOperation, body: { ecosystem: ShareablePackageEcosystem; key: string; bytes: number; sha256: string }): Promise<PackageCacheUploadAnswer> {
  const key = rowKey(scope.companyId, scope.project, body.ecosystem, body.key);
  const now = deps.now();
  const existing = entryOf(await deps.store.get(key), scope.companyId, scope.project);
  // A fresh recorded copy needs nothing: the entry's key is the content hash, so it is the same data.
  if (existing?.status === "READY" && now - existing.createdAt < PACKAGE_CACHE_REFRESH_DAYS * 86_400_000) return { present: true };
  if (body.bytes > PACKAGE_CACHE_ENTRY_MAX_BYTES || body.bytes > PACKAGE_CACHE_PROJECT_MAX_BYTES) throw agentXError("CONFIG_INVALID", "that entry is too large for the package cache");
  const objectKey = packageCacheObjectKey(scope.companyId, scope.project, body.ecosystem, body.key);
  const row: EntryRow = { status: "PENDING", ...scope, ecosystem: body.ecosystem, key: body.key, objectKey, sha256: body.sha256, bytes: body.bytes, createdAt: existing?.createdAt ?? now, operationId: operation.id };
  // A READY row stays READY until the new object is read back (an old copy keeps serving); only its upload fields change.
  if (existing?.status === "READY") {
    await deps.store.put({ item: { ...key, entityType: ENTITY, ...existing, pending: { sha256: body.sha256, bytes: body.bytes, operationId: operation.id } } });
  } else {
    await deps.store.put({ item: { ...key, entityType: ENTITY, ...row } });
  }
  const signed = await deps.objects.presignPut(objectKey, body.bytes, body.sha256, PACKAGE_CACHE_URL_SECONDS).catch(() => { throw notAvailable(); });
  return { present: false, url: signed.url, headers: signed.headers, expiresAt: new Date(now + PACKAGE_CACHE_URL_SECONDS * 1000).toISOString() };
}

/** What the upload announced: a PENDING row's own fields, or a READY row's `pending` refresh. Only for THIS operation. */
function announcedBy(item: StoredDocument | undefined, entry: EntryRow, operationId: string): { sha256: string; bytes: number } | undefined {
  if (entry.status === "PENDING") return entry.operationId === operationId ? { sha256: entry.sha256, bytes: entry.bytes } : undefined;
  const pending = (item as Record<string, unknown> | undefined)?.["pending"] as { sha256?: unknown; bytes?: unknown; operationId?: unknown } | undefined;
  return pending !== undefined && pending.operationId === operationId && typeof pending.sha256 === "string" && /^[a-f0-9]{64}$/u.test(pending.sha256) && typeof pending.bytes === "number" ? { sha256: pending.sha256, bytes: pending.bytes } : undefined;
}

async function finalize(deps: PackageCacheCallbackDeps, scope: Scope, operation: PackageCacheOperation, ecosystem: ShareablePackageEcosystem, keyText: string): Promise<boolean> {
  const key = rowKey(scope.companyId, scope.project, ecosystem, keyText);
  const item = await deps.store.get(key);
  const entry = entryOf(item, scope.companyId, scope.project);
  const announced = entry === undefined ? undefined : announcedBy(item, entry, operation.id);
  if (entry === undefined || announced === undefined) throw notAvailable();
  const found = await deps.objects.head(entry.objectKey).catch(() => undefined);
  if (found === undefined || found.bytes !== announced.bytes || found.sha256 !== announced.sha256) {
    // Not the bytes that were announced (or no object): the object goes, and so does a record that never held a good copy. A READY record whose refresh failed keeps its old copy only if the object still is that copy.
    await deps.objects.delete(entry.objectKey).catch(() => undefined);
    await deps.store.delete({ key }).catch(() => undefined);
    deps.log?.({ event: "package_cache.finalize_refused", ecosystem });
    return false;
  }
  const now = deps.now();
  const ready: EntryRow = { ...entry, status: "READY", sha256: announced.sha256, bytes: announced.bytes, createdAt: now, operationId: operation.id };
  await deps.store.put({ item: { ...key, entityType: ENTITY, ...ready } });
  await evictOverCap(deps, scope, keyText).catch(() => undefined);
  return true;
}

/** Drops the oldest READY entries (object first, then record) until the project is within its cap; the entry just kept is never dropped. */
async function evictOverCap(deps: PackageCacheCallbackDeps, scope: Scope, keep: string): Promise<void> {
  const rows = (await queryAll(deps.store, { pk: projectPk(scope.companyId, scope.project), sk: { op: "beginsWith", prefix: PACKAGE_CACHE_ROW_PREFIX }, limit: LIST_MAX }))
    .flatMap((item) => { const entry = entryOf(item, scope.companyId, scope.project); return entry?.status === "READY" ? [entry] : []; })
    .sort((a, b) => a.createdAt - b.createdAt);
  let total = rows.reduce((sum, row) => sum + row.bytes, 0);
  for (const row of rows) {
    if (total <= PACKAGE_CACHE_PROJECT_MAX_BYTES) break;
    if (row.key === keep) continue;
    await deps.objects.delete(row.objectKey);
    await deps.store.delete({ key: rowKey(scope.companyId, scope.project, row.ecosystem, row.key), condition: when.eq("createdAt", row.createdAt) });
    total -= row.bytes;
  }
}

/**
 * The addresses of the entries this project recorded. For Get ready, an entry due for renewal is left out (Get ready then makes it again and uploads it, which renews the object S3 would expire), so what Get ready is answered is exactly
 * what it need not save.
 */
async function downloadUrls(deps: PackageCacheCallbackDeps, scope: Scope, entries: ReadonlyArray<{ ecosystem: ShareablePackageEcosystem; key: string }>, getReady: boolean): Promise<PackageCacheDownloadAnswer> {
  const now = deps.now();
  const answered: PackageCacheDownloadAnswer["entries"] = [];
  for (const wanted of entries) {
    const entry = entryOf(await deps.store.get(rowKey(scope.companyId, scope.project, wanted.ecosystem, wanted.key)), scope.companyId, scope.project);
    if (entry?.status !== "READY" || entry.ecosystem !== wanted.ecosystem || entry.key !== wanted.key) continue;
    if (getReady && now - entry.createdAt >= PACKAGE_CACHE_REFRESH_DAYS * 86_400_000) continue;
    // A key this project never recorded is simply not answered (a miss), so nothing says whether another project holds it.
    const url = await deps.objects.presignGet(entry.objectKey, PACKAGE_CACHE_URL_SECONDS).catch(() => undefined);
    if (url === undefined) continue;
    answered.push({ ecosystem: wanted.ecosystem, key: wanted.key, url, sha256: entry.sha256, bytes: entry.bytes, expiresAt: new Date(now + PACKAGE_CACHE_URL_SECONDS * 1000).toISOString() });
  }
  return { entries: answered };
}

/** A download found no object: the broker looks for itself, and only when the object really is gone is the record dropped. */
async function dropIfMissing(deps: PackageCacheCallbackDeps, scope: Scope, ecosystem: ShareablePackageEcosystem, keyText: string): Promise<boolean> {
  const key = rowKey(scope.companyId, scope.project, ecosystem, keyText);
  const entry = entryOf(await deps.store.get(key), scope.companyId, scope.project);
  if (entry === undefined) return false;
  const found = await deps.objects.head(entry.objectKey).catch(() => "unknown" as const);
  if (found !== undefined) return false;
  await deps.store.delete({ key, condition: when.eq("createdAt", entry.createdAt) }).catch(() => undefined);
  return true;
}
