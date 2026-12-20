// PC2 review: the package cache's signed upload address (aws-adapters `presignedPutUrl`) is checked against the AWS SDK's own SigV4 signer, so a PUT S3 accepts is exactly the one the broker meant:
//   - the length and the SHA-256 are SIGNED headers (S3 refuses a PUT that sends other values, and checks the body against the checksum);
//   - the signature is byte for byte the SDK's for the same request, with and without a session token (the broker's Lambda signs with temporary credentials).
import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";
import { describe, expect, it } from "vitest";
import { presignedPutUrl } from "../../packages/aws-adapters/src/s3/presign.js";

const AT = new Date("2026-12-19T12:00:00Z");
const CHECKSUM = Buffer.from("a".repeat(64), "hex").toString("base64");
const KEY = "v1/o0123456789abcdef/p0123456789abcdef/npm/0123456789abcdef0123456789abcdef.tar.gz";

async function sdkSignature(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }, bytes: number): Promise<string> {
  const signer = new SignatureV4({ credentials, region: "us-east-1", service: "s3", sha256: Sha256, uriEscapePath: false, applyChecksum: false });
  const host = "cache-bucket.s3.us-east-1.amazonaws.com";
  const signed = await signer.presign(
    { method: "PUT", protocol: "https:", hostname: host, path: `/${KEY}`, query: {}, headers: { host, "content-length": String(bytes), "x-amz-checksum-sha256": CHECKSUM, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" } },
    { expiresIn: 900, signingDate: AT, unhoistableHeaders: new Set(["x-amz-checksum-sha256", "x-amz-content-sha256"]), unsignableHeaders: new Set(["x-amz-content-sha256"]), signableHeaders: new Set(["content-length", "x-amz-checksum-sha256"]) },
  );
  return String((signed.query as Record<string, string>)["X-Amz-Signature"]);
}

describe("the package cache's signed upload address", () => {
  it.each([
    ["long-term credentials", { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }],
    ["a role's temporary credentials", { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "secret/key+1", sessionToken: "tok/en+1=" }],
  ])("signs the length and the SHA-256, exactly as the AWS SDK does (%s)", async (_label, credentials) => {
    const signed = presignedPutUrl({ bucket: "cache-bucket", key: KEY, region: "us-east-1", credentials, expiresIn: 900, at: AT, contentLength: 1234, checksumSha256Base64: CHECKSUM });
    const url = new URL(signed.url);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host;x-amz-checksum-sha256");
    expect(signed.headers).toEqual({ "content-length": "1234", "x-amz-checksum-sha256": CHECKSUM });
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(await sdkSignature(credentials, 1234));
    // Another length is another signature: the address is good for these bytes only.
    expect(url.searchParams.get("X-Amz-Signature")).not.toBe(await sdkSignature(credentials, 1235));
  });

  it("refuses to sign without a length or a base64 SHA-256", () => {
    const input = { bucket: "cache-bucket", key: KEY, region: "us-east-1", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "s" }, expiresIn: 900, at: AT };
    expect(() => presignedPutUrl({ ...input, contentLength: -1, checksumSha256Base64: CHECKSUM })).toThrow(/length/u);
    expect(() => presignedPutUrl({ ...input, contentLength: 1, checksumSha256Base64: "a".repeat(64) })).toThrow(/SHA-256/u);
  });
});
