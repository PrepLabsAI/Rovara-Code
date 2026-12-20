// PC2 (shared package cache, S3 per project): the worker's `package-cache` callback, one wire for the three things a worker asks the broker for. The worker never holds an AWS credential: the broker answers short-lived signed
// addresses for ONE object of the operation's OWN company and project (the broker reads both from the operation, never from the body), and only:
//   - `upload-url`: the live Get ready run of the workspace, for an entry of a stack whose store entry is shareable (SHAREABLE_PACKAGE_ECOSYSTEMS), within the size caps. The address signs the object's SHA-256 and its length, so S3
//     itself refuses other bytes.
//   - `finalize`: the same run, after its PUT; the broker reads the object back (length and SHA-256) before the entry counts.
//   - `download-urls`: any live operation of the workspace (a task's preparation, a proof round), for the keys it planned; only entries the broker recorded for that project, each with the SHA-256 the worker checks before unpacking.
//   - `missing`: a download that found no object; the broker looks for itself and drops its record when the object is gone.
// Every refusal is one fixed sentence: the callback is never a way to learn what another company or project stored.
import { z } from "zod";

/** The callback action (the capability names it for a preparation and a task operation). */
export const PACKAGE_CACHE_ACTION = "package-cache" as const;

/**
 * The stacks whose store entry may be shared beyond one round (dependency-store.ts `entryScope` gives them no scope): their key is the content of the lockfile, manifests, steering files and pins alone. Everything else (pnpm, uv, Poetry,
 * a pyproject project, Gradle, Bundler: the prefetch runs project code; an entry with private libraries) is never uploaded.
 */
export const SHAREABLE_PACKAGE_ECOSYSTEMS = ["npm", "yarn1", "pip", "composer", "go", "cargo", "maven"] as const;
export type ShareablePackageEcosystem = (typeof SHAREABLE_PACKAGE_ECOSYSTEMS)[number];

/** The largest entry the cache keeps, and the most one project keeps in all (the oldest entries go first). */
export const PACKAGE_CACHE_ENTRY_MAX_BYTES = 2 * 1024 ** 3;
export const PACKAGE_CACHE_PROJECT_MAX_BYTES = 5 * 1024 ** 3;
/** The most keys one `download-urls` request may name (one per repository and stack; a project rarely has more than a handful). */
export const PACKAGE_CACHE_DOWNLOAD_MAX_KEYS = 32;

const Ecosystem = z.enum(SHAREABLE_PACKAGE_ECOSYSTEMS);
/** The store's key: the first 32 hex characters of a SHA-256 (dependency-store.ts `planOf`). */
const Key = z.string().regex(/^[a-f0-9]{32}$/u);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const Entry = z.object({ ecosystem: Ecosystem, key: Key }).strict();

export const PackageCacheRequestSchema = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("upload-url"), ecosystem: Ecosystem, key: Key, bytes: z.number().int().positive().max(PACKAGE_CACHE_ENTRY_MAX_BYTES), sha256: Sha256 }).strict(),
  z.object({ stage: z.literal("finalize"), ecosystem: Ecosystem, key: Key }).strict(),
  z.object({ stage: z.literal("download-urls"), entries: z.array(Entry).min(1).max(PACKAGE_CACHE_DOWNLOAD_MAX_KEYS) }).strict(),
  z.object({ stage: z.literal("missing"), ecosystem: Ecosystem, key: Key }).strict(),
]);
export type PackageCacheRequest = z.infer<typeof PackageCacheRequestSchema>;

const HttpsUrl = z.string().regex(/^https:\/\/\S+$/u).max(8_192);
const Expires = z.string().datetime();

/** `upload-url`: `present` when the project already holds a fresh copy of this entry (nothing to send); otherwise the signed PUT and the headers it must be sent with. */
export const PackageCacheUploadAnswerSchema = z.union([
  z.object({ present: z.literal(true) }).strict(),
  z.object({ present: z.literal(false), url: HttpsUrl, headers: z.record(z.string().regex(/^[a-z0-9-]{1,64}$/u), z.string().max(256)), expiresAt: Expires }).strict(),
]);
export type PackageCacheUploadAnswer = z.infer<typeof PackageCacheUploadAnswerSchema>;

export const PackageCacheFinalizeAnswerSchema = z.object({ kept: z.boolean() }).strict();

export const PackageCacheDownloadAnswerSchema = z.object({
  entries: z.array(z.object({ ecosystem: Ecosystem, key: Key, url: HttpsUrl, sha256: Sha256, bytes: z.number().int().positive().max(PACKAGE_CACHE_ENTRY_MAX_BYTES), expiresAt: Expires }).strict()).max(PACKAGE_CACHE_DOWNLOAD_MAX_KEYS),
}).strict();
export type PackageCacheDownloadAnswer = z.infer<typeof PackageCacheDownloadAnswerSchema>;

export const isShareablePackageEcosystem = (value: string): value is ShareablePackageEcosystem => (SHAREABLE_PACKAGE_ECOSYSTEMS as readonly string[]).includes(value);
