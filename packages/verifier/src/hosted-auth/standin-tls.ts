import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

// Node built-ins only. A per-run certificate authority for the few server SDKs that build a fixed `https://<name>` address: the stand-in answers that name with a leaf this authority signed, and the app
// is told to trust this authority and no other addition (`NODE_EXTRA_CA_CERTS`). The authority's private key lives only in this function: it signs the one leaf and is dropped, so nothing outside the
// run can ever be given a certificate by it, and it is never written to disk.

const HOSTNAME = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
export const STANDIN_TLS_MAX_HOSTNAMES = 16;
const HOUR_MS = 3_600_000;

const lengthOf = (length: number): Buffer => {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = []; for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const der = (tag: number, ...parts: Buffer[]): Buffer => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), lengthOf(body.length), body]); };
const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const oid = (...bytes: number[]): Buffer => der(0x06, Buffer.from(bytes));
const integer = (value: Buffer): Buffer => der(0x02, value[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
const utf8 = (value: string): Buffer => der(0x0c, Buffer.from(value, "utf8"));
const bool = (value: boolean): Buffer => der(0x01, Buffer.from([value ? 0xff : 0]));
const octets = (value: Buffer): Buffer => der(0x04, value);
const time = (at: Date): Buffer => {
  const p = (value: number, width = 2) => String(value).padStart(width, "0");
  const year = at.getUTCFullYear();
  const rest = `${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}Z`;
  return year < 2050 ? der(0x17, Buffer.from(`${p(year % 100)}${rest}`)) : der(0x18, Buffer.from(`${p(year, 4)}${rest}`));
};
const ECDSA_SHA256 = sequence(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
const name = (common: string): Buffer => sequence(der(0x31, sequence(oid(0x55, 0x04, 0x03), utf8(common))));
const extension = (id: number, critical: boolean, value: Buffer): Buffer => sequence(oid(0x55, 0x1d, id), ...(critical ? [bool(true)] : []), octets(value));

const pem = (label: string, body: Buffer): string => `-----BEGIN ${label}-----\n${body.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;

function certificate(input: { serial: Buffer; issuer: string; subject: string; notBefore: Date; notAfter: Date; subjectKey: KeyObject; signingKey: KeyObject; extensions: Buffer[] }): Buffer {
  const tbs = sequence(
    der(0xa0, integer(Buffer.from([2]))), integer(input.serial), ECDSA_SHA256, name(input.issuer), sequence(time(input.notBefore), time(input.notAfter)), name(input.subject),
    input.subjectKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(...input.extensions)));
  const signature = sign("sha256", tbs, { key: input.signingKey, dsaEncoding: "der" });
  return sequence(tbs, ECDSA_SHA256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
}
const serialNumber = (): Buffer => { const bytes = randomBytes(16); bytes[0] = (bytes[0]! & 0x7f) | 0x40; return bytes; };

export type StandInTls = Readonly<{
  /** The authority's certificate: public, mounted into the app container (`NODE_EXTRA_CA_CERTS`) and trusted by the executor's browser bridge. */
  caCertificatePem: string;
  /** The leaf the stand-in serves for every named host: certificate and private key. The key goes only into the stand-in's container. */
  leafCertificatePem: string;
  leafKeyPem: string;
  hostnames: readonly string[];
}>;

/** Makes the run's authority and one leaf naming `hostnames`, valid from an hour ago (clock skew) to `validForMs` ahead. Refuses a name that is not a plain DNS name. */
export function mintStandInTls(input: { hostnames: readonly string[]; now?: Date; validForMs?: number }): StandInTls {
  const hostnames = [...new Set(input.hostnames.map((host) => host.toLowerCase()))];
  if (hostnames.length === 0 || hostnames.length > STANDIN_TLS_MAX_HOSTNAMES || hostnames.some((host) => !HOSTNAME.test(host))) throw new Error("the stand-in certificate needs one to sixteen plain DNS names");
  const now = input.now ?? new Date();
  const notBefore = new Date(now.getTime() - HOUR_MS); const notAfter = new Date(now.getTime() + (input.validForMs ?? 24 * HOUR_MS));
  const ca = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const leaf = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const caName = "Rovara run stand-in CA";
  const caDer = certificate({ serial: serialNumber(), issuer: caName, subject: caName, notBefore, notAfter, subjectKey: ca.publicKey, signingKey: ca.privateKey,
    extensions: [extension(0x13, true, sequence(bool(true))), extension(0x0f, true, der(0x03, Buffer.from([1, 0x06])))] });
  const leafDer = certificate({ serial: serialNumber(), issuer: caName, subject: hostnames[0]!, notBefore, notAfter, subjectKey: leaf.publicKey, signingKey: ca.privateKey,
    extensions: [extension(0x13, true, sequence()), extension(0x0f, true, der(0x03, Buffer.from([7, 0x80]))), extension(0x25, false, sequence(oid(0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01))),
      extension(0x11, false, sequence(...hostnames.map((host) => der(0x82, Buffer.from(host, "ascii")))))] });
  return { caCertificatePem: pem("CERTIFICATE", caDer), leafCertificatePem: pem("CERTIFICATE", leafDer), leafKeyPem: leaf.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), hostnames };
}
