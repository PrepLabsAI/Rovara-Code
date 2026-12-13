// A signed read link for ONE object, made here so a deployment needs no extra package: AWS Signature Version 4 in its query-string form (the `X-Amz-*` parameters), for a GET of one key on one bucket.
// `S3ObjectStorage.presignGet` takes this as its `presign` option (`S3PresignFunction`, the shape of `getSignedUrl` from `@aws-sdk/s3-request-presigner`). The credentials and the region are the S3 client's own
// (`client.config.credentials()` and `client.config.region()` of a real `S3Client`), so the link is signed by the same identity that reads the object. A client that has neither (a test stand-in) cannot sign:
// the function throws and the caller answers "could not sign", never a link with a wrong signature.
//
// Only what a read link of this adapter needs: path-style is not used (the bucket is a DNS-safe name, the host is virtual-hosted), the payload is `UNSIGNED-PAYLOAD`, and the only signed header is `host`.
import { createHash, createHmac } from "node:crypto";
import type { S3PresignFunction } from "./index.js";

interface Credentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string | undefined }
interface ConfiguredClient { config?: { credentials?: () => Promise<Credentials>; region?: () => Promise<string> } }

const hmac = (key: Buffer | string, text: string): Buffer => createHmac("sha256", key).update(text, "utf8").digest();
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** RFC 3986 encoding as SigV4 wants it (every byte but the unreserved ones is `%XX`). */
const encode = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const pathOf = (key: string): string => `/${key.split("/").map(encode).join("/")}`;
const stamp = (at: Date): string => at.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}Z$/u, "Z");

/** The signed address for a GET of `key` in `bucket` (virtual-hosted style), valid `expiresIn` seconds from `at`. Pure: the caller supplies the credentials, the region and the time. */
export function presignedGetUrl(input: {
  bucket: string; key: string; region: string; credentials: Credentials; expiresIn: number; at: Date; responseContentType?: string | undefined; responseContentDisposition?: string | undefined;
  /** The host to sign for, when it is not `<bucket>.s3.<region>.amazonaws.com` (only AWS's own worked example uses another). */ host?: string | undefined;
}): string {
  const date = stamp(input.at);
  const day = date.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const host = input.host ?? `${input.bucket}.s3.${input.region}.amazonaws.com`;
  const query: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`], ["X-Amz-Date", date], ["X-Amz-Expires", String(input.expiresIn)], ["X-Amz-SignedHeaders", "host"],
    ...(input.credentials.sessionToken === undefined || input.credentials.sessionToken === "" ? [] : [["X-Amz-Security-Token", input.credentials.sessionToken] as [string, string]]),
    ...(input.responseContentDisposition === undefined ? [] : [["response-content-disposition", input.responseContentDisposition] as [string, string]]),
    ...(input.responseContentType === undefined ? [] : [["response-content-type", input.responseContentType] as [string, string]]),
  ];
  const canonicalQuery = query.map(([name, value]) => [encode(name), encode(value)] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => `${name}=${value}`).join("&");
  const canonicalRequest = ["GET", pathOf(input.key), canonicalQuery, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, day), input.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign, "utf8").digest("hex");
  return `https://${host}${pathOf(input.key)}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** The `presign` option of `S3ObjectStorage` / `s3ObjectStoragePlugin`: signs with the client's own credentials and region. Throws (so the caller says it could not sign) when the client has neither. */
export const s3PresignGet: S3PresignFunction = async (client, command, options) => {
  const config = (client as unknown as ConfiguredClient).config;
  const { Bucket, Key, ResponseContentType, ResponseContentDisposition } = command.input;
  if (config?.credentials === undefined || config.region === undefined || typeof Bucket !== "string" || typeof Key !== "string") throw new Error("this client cannot sign a read link");
  const [credentials, region] = await Promise.all([config.credentials(), config.region()]);
  return presignedGetUrl({ bucket: Bucket, key: Key, region, credentials, expiresIn: options.expiresIn, at: new Date(), responseContentType: ResponseContentType, responseContentDisposition: ResponseContentDisposition });
};
