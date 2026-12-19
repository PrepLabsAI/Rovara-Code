// PC2: the package cache bucket as the broker's own identity reaches it (the bucket policy lets the broker role alone read and write `v1/*`; infra/lib/package-cache.ts). Signed addresses are made with the client's own credentials,
// so an address can do no more than the broker role may, for one key, for a few minutes. Errors never carry S3's words (they can name the bucket or a key).
import { DeleteObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { presignedGetUrl, presignedPutUrl, signingContextOf } from "@rovara/aws-adapters/s3";
import type { PackageCacheObjects } from "../core/package-cache/callback.js";

/** The bucket's name variable (contracts BROKER_NAMES `packageCacheBucket`). */
export const PACKAGE_CACHE_BUCKET_VARIABLE = "PACKAGE_CACHE_BUCKET_NAME";

const hexOfBase64 = (value: string | undefined): string | undefined => (value === undefined || !/^[A-Za-z0-9+/]{43}=$/u.test(value) ? undefined : Buffer.from(value, "base64").toString("hex"));

/** The bucket port, or undefined when the install has no package cache bucket (the callback is then not served). */
export function packageCacheObjectsFrom(env: Readonly<Record<string, string | undefined>>, client: Pick<S3Client, "send"> & { config?: unknown }, now: () => Date = () => new Date()): PackageCacheObjects | undefined {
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
  };
}
