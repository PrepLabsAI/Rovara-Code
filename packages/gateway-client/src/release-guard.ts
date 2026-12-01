// The release guard's judgement, kept with the package so the two sides that use it read one copy. The model gateway stack records the package version it was
// deployed with as the output GATEWAY_CLIENT_VERSION_OUTPUT (written from the same tree its image is built from); a settings-service release (Cloud) holds the
// version it was built with. The settings service writes sealed product keys and signs calls in the format its package version defines, and only the gateway of
// that version or a later one reads them, so a release must not go to an environment whose gateway runs an older version. No I/O: the caller reads the two versions.

/** The gateway stack's output that names the package version its image holds (beside DeployedCodeSha). */
export const GATEWAY_CLIENT_VERSION_OUTPUT = "GatewayClientVersion";

const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

function parts(version: string): number[] | null {
  const found = VERSION.exec(version);
  return found === null ? null : [Number(found[1]), Number(found[2]), Number(found[3])];
}

/** Negative, zero or positive as `a` is below, equal to or above `b`; undefined when either is not an x.y.z version. */
export function compareGatewayClientVersions(a: string, b: string): number | undefined {
  const left = parts(a);
  const right = parts(b);
  if (left === null || right === null) return undefined;
  return left[0]! - right[0]! || left[1]! - right[1]! || left[2]! - right[2]!;
}

export interface LiveGatewayClientFacts {
  /** The environment the release goes to, for the message (beta, production). */
  env: string;
  /** The package version the release was built with. */
  built: string;
  /** The gateway stack's output value; undefined when the gateway was deployed before the output existed (or there is no output). */
  live: string | undefined;
}

/** Null when the release may go on; otherwise the reason it must stop, which starts with the instruction. */
export function judgeLiveGatewayClient(facts: LiveGatewayClientFacts): string | null {
  const { env, built, live } = facts;
  if (parts(built) === null) return `this build holds gateway-client "${built}", which is not an x.y.z version: it cannot be compared with the ${env} gateway`;
  if (live === undefined) return `ship the Code release first: the ${env} gateway does not say which gateway-client it runs (it was deployed before the version was recorded), and this build holds ${built}`;
  const order = compareGatewayClientVersions(live, built);
  if (order === undefined) return `the ${env} gateway reports gateway-client "${live}", which is not an x.y.z version: it cannot be compared with ${built}`;
  if (order < 0) return `ship the Code release first: the ${env} gateway runs gateway-client ${live}, and this build holds ${built}`;
  return null;
}
