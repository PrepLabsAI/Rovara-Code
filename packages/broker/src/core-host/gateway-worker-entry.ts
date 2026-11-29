// #1690: the install gateway's worker entrance. A worker's model call streams for minutes, and the HTTP API that `CoreModelGatewayHost` names (the gateway's address for the
// broker's own calls, from outside the VPC) ends any call after 30 seconds. The gateway's internal load balancer has no such limit, but its certificate comes from the install's
// own certificate authority (infra/lib/model-gateway.ts GatewayTlsCertFn), which no public trust store knows.
//
// So the broker answers a worker's model-access request with the entrance and the authority, read from the two SSM parameters the gateway stack writes
// (contracts modelGatewayWorkerEntryParameterName, modelGatewayCaCertParameterName). The worker trusts that authority for that one origin and nothing else (model-runtime
// pinned-origin-fetch.ts). The broker's own calls keep `CoreModelGatewayHost`. An entrance that is missing, unreadable, malformed, or for another gateway than the one the
// broker is set up with leaves workers on `CoreModelGatewayHost`, as before: a fault here never stops a task, it only keeps the old address.
import { X509Certificate } from "node:crypto";
import { modelGatewayCaCertParameterName, modelGatewayWorkerEntryParameterName } from "@agentx/contracts";

/** What a worker is told: the internal origin, and the PEM of the authority that issued its certificate. */
export interface GatewayWorkerEntry { baseUrl: string; caCertificate: string }
/** Reads SSM parameters by name at once: a name that does not exist is absent from the map. Throws when SSM cannot be read. */
export type GatewayParameterReader = (names: readonly string[]) => Promise<ReadonlyMap<string, string>>;

/** A PEM certificate is about 600 bytes; anything far longer is no certificate of this gateway's. */
export const CA_CERTIFICATE_MAX_LENGTH = 8_192;
/** How long an answer (an entrance or none) is kept before SSM is read again. */
export const WORKER_ENTRY_TTL_MS = 5 * 60_000;
/** After a failed read, how soon SSM is read again (meanwhile the last entrance read, if any, is kept). */
export const WORKER_ENTRY_RETRY_MS = 60_000;
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,19}$/u;
const PEM_BEGIN = "-----BEGIN CERTIFICATE-----";

const exactOrigin = (text: string): URL | undefined => {
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  const plain = url.username === "" && url.password === "" && url.search === "" && url.hash === "" && (text === url.origin || text === `${url.origin}/`);
  return url.protocol === "https:" && plain ? url : undefined;
};

/** The authority's PEM when it is exactly one CA certificate valid at `now`; undefined otherwise. */
function authority(text: string | undefined, now: number): string | undefined {
  if (text === undefined || text.length > CA_CERTIFICATE_MAX_LENGTH || !text.startsWith(PEM_BEGIN) || text.split(PEM_BEGIN).length !== 2) return undefined;
  let certificate: X509Certificate;
  try { certificate = new X509Certificate(text); } catch { return undefined; }
  const valid = Date.parse(certificate.validFrom) <= now && now < Date.parse(certificate.validTo);
  return certificate.ca && valid ? text : undefined;
}

/**
 * The entrance from the two stored values, or undefined. The entrance must name the gateway the broker is set up with (`gatewayHost` is `gatewayUrl`'s host), its URL must be
 * exactly an https origin other than `gatewayUrl`'s, and the authority exactly one CA certificate that is valid now.
 */
export function parseGatewayWorkerEntry(entryText: string | undefined, caText: string | undefined, gatewayUrl: string, now: number): GatewayWorkerEntry | undefined {
  if (entryText === undefined) return undefined;
  let entry: unknown;
  try { entry = JSON.parse(entryText); } catch { return undefined; }
  const { gatewayHost, url } = (entry !== null && typeof entry === "object" ? entry : {}) as { gatewayHost?: unknown; url?: unknown };
  const gateway = exactOrigin(gatewayUrl);
  const internal = typeof url === "string" ? exactOrigin(url) : undefined;
  if (gateway === undefined || internal === undefined || gatewayHost !== gateway.host || internal.origin === gateway.origin) return undefined;
  const caCertificate = authority(caText, now);
  return caCertificate === undefined ? undefined : { baseUrl: internal.origin, caCertificate };
}

/** One source per reader, environment and gateway, so the runtimes the broker builds per company share one cached read. */
const sources = new WeakMap<GatewayParameterReader, Map<string, () => Promise<GatewayWorkerEntry | undefined>>>();

/**
 * The entrance for a named environment's broker, read when a worker asks for model access and kept for WORKER_ENTRY_TTL_MS. Undefined for an install with no environment name
 * (the legacy install has no install gateway). Never throws: a failed read keeps the last entrance read (or none) and is tried again after WORKER_ENTRY_RETRY_MS.
 */
export function gatewayWorkerEntrySource(input: { environment: string | undefined; gatewayUrl: string; read: GatewayParameterReader; now?: () => number }): (() => Promise<GatewayWorkerEntry | undefined>) | undefined {
  const environment = input.environment;
  if (environment === undefined || !ENVIRONMENT.test(environment)) return undefined;
  const key = `${environment}\n${input.gatewayUrl}`;
  const ofReader = sources.get(input.read) ?? new Map<string, () => Promise<GatewayWorkerEntry | undefined>>();
  sources.set(input.read, ofReader);
  const existing = ofReader.get(key);
  if (existing !== undefined) return existing;
  const now = input.now ?? Date.now;
  const names = [modelGatewayWorkerEntryParameterName(environment), modelGatewayCaCertParameterName(environment)] as const;
  let kept: { until: number; entry: GatewayWorkerEntry | undefined } | undefined;
  let pending: Promise<GatewayWorkerEntry | undefined> | undefined;
  const read = async (): Promise<GatewayWorkerEntry | undefined> => {
    const at = now();
    try {
      const values = await input.read(names);
      const entry = parseGatewayWorkerEntry(values.get(names[0]), values.get(names[1]), input.gatewayUrl, at);
      kept = { until: at + WORKER_ENTRY_TTL_MS, entry };
    } catch {
      kept = { until: at + WORKER_ENTRY_RETRY_MS, entry: kept?.entry };
    }
    return kept.entry;
  };
  const source = async (): Promise<GatewayWorkerEntry | undefined> => {
    if (kept !== undefined && now() < kept.until) return kept.entry;
    pending ??= read().finally(() => { pending = undefined; });
    return pending;
  };
  ofReader.set(key, source);
  return source;
}
