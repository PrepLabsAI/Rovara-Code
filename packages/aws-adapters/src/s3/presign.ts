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
  return presignedObjectUrl({ ...input, method: "GET", query: [
    ...(input.responseContentDisposition === undefined ? [] : [["response-content-disposition", input.responseContentDisposition] as [string, string]]),
    ...(input.responseContentType === undefined ? [] : [["response-content-type", input.responseContentType] as [string, string]]),
  ] });
}

/**
 * PC2: the signed address for a PUT of `key` that S3 accepts only with exactly these bytes: the length and the SHA-256 (base64, `x-amz-checksum-sha256`) are SIGNED headers, so a sender must send both as given, and S3 checks the body
 * against the checksum before it keeps the object (a body of other bytes is refused, BadDigest). The caller sends the returned `headers` with the PUT. Pure, like `presignedGetUrl`.
 */
export function presignedPutUrl(input: { bucket: string; key: string; region: string; credentials: Credentials; expiresIn: number; at: Date; contentLength: number; checksumSha256Base64: string; host?: string | undefined }): { url: string; headers: Record<string, string> } {
  if (!Number.isSafeInteger(input.contentLength) || input.contentLength < 0) throw new Error("a signed upload names its length");
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(input.checksumSha256Base64)) throw new Error("a signed upload names its SHA-256 in base64");
  const headers = { "content-length": String(input.contentLength), "x-amz-checksum-sha256": input.checksumSha256Base64 };
  return { url: presignedObjectUrl({ ...input, method: "PUT", query: [], headers }), headers };
}

/** SigV4 query-string signing of one object request: the method, the extra query parameters and the extra signed headers (lower-case names) besides `host`. */
function presignedObjectUrl(input: { method: "GET" | "PUT"; bucket: string; key: string; region: string; credentials: Credentials; expiresIn: number; at: Date; query: ReadonlyArray<[string, string]>; headers?: Readonly<Record<string, string>>; host?: string | undefined }): string {
  const date = stamp(input.at);
  const day = date.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const host = input.host ?? `${input.bucket}.s3.${input.region}.amazonaws.com`;
  const extra = Object.entries(input.headers ?? {}).map(([name, value]): [string, string] => [name.toLowerCase(), value.trim()]);
  const signed: Array<[string, string]> = [["host", host] as [string, string], ...extra].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const signedNames = signed.map(([name]) => name).join(";");
  const query: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"], ["X-Amz-Credential", `${input.credentials.accessKeyId}/${scope}`], ["X-Amz-Date", date], ["X-Amz-Expires", String(input.expiresIn)], ["X-Amz-SignedHeaders", signedNames],
    ...(input.credentials.sessionToken === undefined || input.credentials.sessionToken === "" ? [] : [["X-Amz-Security-Token", input.credentials.sessionToken] as [string, string]]),
    ...input.query,
  ];
  const canonicalQuery = query.map(([name, value]) => [encode(name), encode(value)] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, value]) => `${name}=${value}`).join("&");
  const canonicalRequest = [input.method, pathOf(input.key), canonicalQuery, signed.map(([name, value]) => `${name}:${value}\n`).join(""), signedNames, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", date, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, day), input.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign, "utf8").digest("hex");
  return `https://${host}${pathOf(input.key)}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** PC2: the credentials and region a real `S3Client` signs with (`client.config`), for a caller that signs its own requests (`presignedPutUrl`). Throws when the client has neither. */
export async function signingContextOf(client: unknown): Promise<{ credentials: Credentials; region: string }> {
  const config = (client as ConfiguredClient).config;
  if (config?.credentials === undefined || config.region === undefined) throw new Error("this client cannot sign a link");
  const [credentials, region] = await Promise.all([config.credentials(), config.region()]);
  return { credentials, region };
}

/** The `presign` option of `S3ObjectStorage` / `s3ObjectStoragePlugin`: signs with the client's own credentials and region. Throws (so the caller says it could not sign) when the client has neither. */
export const s3PresignGet: S3PresignFunction = async (client, command, options) => {
  const config = (client as unknown as ConfiguredClient).config;
  const { Bucket, Key, ResponseContentType, ResponseContentDisposition } = command.input;
  if (config?.credentials === undefined || config.region === undefined || typeof Bucket !== "string" || typeof Key !== "string") throw new Error("this client cannot sign a read link");
  const [credentials, region] = await Promise.all([config.credentials(), config.region()]);
  return presignedGetUrl({ bucket: Bucket, key: Key, region, credentials, expiresIn: options.expiresIn, at: new Date(), responseContentType: ResponseContentType, responseContentDisposition: ResponseContentDisposition });
};
