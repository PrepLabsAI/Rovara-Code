// PC2: the package cache bucket as the broker's own identity reaches it (the bucket policy lets the broker role alone read and write `v1/*`; infra/lib/package-cache.ts). Signed addresses are made with the client's own credentials,
// so an address can do no more than the broker role may, for one key, for a few minutes. Errors never carry S3's words (they can name the bucket or a key).
import { DeleteObjectCommand, DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { presignedGetUrl, presignedPutUrl, signingContextOf } from "@rovara/aws-adapters/s3";
import type { PackageCacheObjects } from "../core/package-cache/callback.js";
import type { PackageCachePurge } from "../core/package-cache/erase.js";

/** The bucket's name variable (contracts BROKER_NAMES `packageCacheBucket`). */
export const PACKAGE_CACHE_BUCKET_VARIABLE = "PACKAGE_CACHE_BUCKET_NAME";

const hexOfBase64 = (value: string | undefined): string | undefined => (value === undefined || !/^[A-Za-z0-9+/]{43}=$/u.test(value) ? undefined : Buffer.from(value, "base64").toString("hex"));

/** The bucket port, or undefined when the install has no package cache bucket (the callback is then not served). */
export function packageCacheObjectsFrom(env: Readonly<Record<string, string | undefined>>, client: Pick<S3Client, "send"> & { config?: unknown }, now: () => Date = () => new Date()): (PackageCacheObjects & PackageCachePurge) | undefined {
  const bucket = env[PACKAGE_CACHE_BUCKET_VARIABLE];
  if (bucket === undefined || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(bucket)) return undefined;
  return {
    async presignPut(key, bytes, sha256, seconds) {
      const signing = await signingContextOf(client);
      return presignedPutUrl({ bucket, key, ...signing, expiresIn: seconds, at: now(), contentLength: bytes, checksumSha256Base64: Buffer.from(sha256, "hex").toString("base64") });
    },
    async presignGet(key, seconds) {
      const signing = await signingContextOf(client);
      return presignedGetUrl({ bucket, key, ...signing, expiresIn: seconds, at: now(), responseContentType: "application/gzip" });
    },
    async head(key) {
      try {
        const answer = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" })) as { ContentLength?: number; ChecksumSHA256?: string };
        return { bytes: answer.ContentLength ?? -1, sha256: hexOfBase64(answer.ChecksumSHA256) };
      } catch (error) {
        const status = (error as { $metadata?: { httpStatusCode?: number }; name?: string }).$metadata?.httpStatusCode;
        // 404 with list rights; 403 where the list statement's prefix condition does not cover a HEAD. Either way the broker cannot read the object, so it counts as absent (a record is dropped, a finalize refused).
        if (status === 404 || status === 403 || (error as { name?: string }).name === "NotFound") return undefined;
        throw new Error("the package cache could not read the object", { cause: error });
      }
    },
    async delete(key) {
      try { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); } catch { throw new Error("the package cache could not delete the object"); }
    },
    // PC2 review F1: a project's erase (core/package-cache/erase.ts). Only a project's folder (`v1/o<16 hex>/p<16 hex>/`) is ever removed this way; the bucket policy lets the broker list and delete within `v1/` alone.
    async deletePrefix(prefix) {
      if (!/^v1\/o[0-9a-f]{16}\/p[0-9a-f]{16}\/$/u.test(prefix)) throw new Error("the package cache removes one project's folder at a time");
      let removed = 0;
      let token: string | undefined;
      try {
        do {
          const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1000, ...(token === undefined ? {} : { ContinuationToken: token }) })) as { Contents?: Array<{ Key?: string }>; IsTruncated?: boolean; NextContinuationToken?: string };
          const keys = (page.Contents ?? []).flatMap((object) => (object.Key === undefined || !object.Key.startsWith(prefix) ? [] : [{ Key: object.Key }]));
          if (keys.length > 0) {
            const answer = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } })) as { Errors?: unknown[] };
            if ((answer.Errors ?? []).length > 0) throw new Error("some objects were not deleted");
            removed += keys.length;
          }
          token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
        } while (token !== undefined);
      } catch { throw new Error("the package cache could not remove the project's objects"); }
      return removed;
    },
  };
}
