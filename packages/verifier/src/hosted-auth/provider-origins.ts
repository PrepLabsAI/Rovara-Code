import { HOSTED_PROVIDER_IDS, type HostedProviderId } from "./standin-contract.js";

/**
 * The names of the REAL hosted services, so that one reaching an app, a build or a browser inside the sandbox is recognised and refused. The sandbox has no route to them (the run network is
 * `--internal`); this is the check that turns such an attempt into "couldn't check" instead of a quiet pass. Matching is on the host name only.
 */
export const REAL_PROVIDER_HOSTS: Readonly<Record<HostedProviderId, readonly RegExp[]>> = {
  supabase: [/(^|\.)supabase\.(co|in|net|com|red)$/i],
  firebase: [/(^|\.)(identitytoolkit|securetoken|firestore|firebaseinstallations|firebase)\.googleapis\.com$/i, /(^|\.)firebaseio\.com$/i, /(^|\.)firebaseapp\.com$/i, /(^|\.)web\.app$/i],
  auth0: [/(^|\.)auth0\.com$/i],
  clerk: [/(^|\.)clerk\.accounts\.dev$/i, /(^|\.)clerk\.com$/i, /(^|\.)accounts\.dev$/i],
};

/** The frontend-API host of the publishable key Rovara mints for a Clerk run (lane R3-13). It resolves nowhere; the browser bridge answers it. */
export const CLERK_SANDBOX_FRONTEND_HOST = "clerk.sandbox.test";

/** The provider whose real service answers on `host`, or null. */
export function realProviderOfHost(host: string): HostedProviderId | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  return HOSTED_PROVIDER_IDS.find((id) => REAL_PROVIDER_HOSTS[id].some((pattern) => pattern.test(name))) ?? null;
}

/** The host of a URL-shaped string, or null when it is not one. A bare `host:port` or `host` is not looked at: a value must name a scheme to be an address. */
export function hostOfUrlLike(value: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]+)/i.exec(value.trim());
  if (match === null) return null;
  const authority = match[1]!.slice(match[1]!.lastIndexOf("@") + 1);
  const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.replace(/:\d+$/, "");
  return host === "" ? null : host.toLowerCase();
}

/**
 * A Clerk publishable key is `pk_(live|test)_` plus base64 of `<frontend-api host>$`: the key itself names the real service the SDK will call. One that names any host but the sandbox's is a real
 * instance's key, whatever the variable is called, so it is found here with the other real addresses. Returns the host, or null when the value is not such a key or is the sandbox's own.
 */
export function realClerkHostOfKey(value: string): string | null {
  const match = /^pk_(?:live|test)_([A-Za-z0-9+/_-]{8,}={0,2})$/.exec(value.trim());
  if (match === null) return null;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  if (!decoded.endsWith("$")) return null;
  const host = decoded.slice(0, -1).toLowerCase();
  return host === CLERK_SANDBOX_FRONTEND_HOST || host === "" ? null : host;
}

export type RealProviderRefusal = Readonly<{ name: string; host: string; provider: HostedProviderId }>;

/**
 * The entries of an environment that hold the address of a real hosted service. Both a whole URL and a URL inside a longer value (a connection string, a comma list) are found. Names and hosts only
 * are returned, never the value, because a real URL can carry a key. The run's env is refused whole when this finds anything.
 */
export function findRealProviderAddresses(environment: Readonly<Record<string, string>>): RealProviderRefusal[] {
  const found: RealProviderRefusal[] = [];
  for (const [name, value] of Object.entries(environment)) {
    const keyHost = realClerkHostOfKey(value);
    if (keyHost !== null) found.push({ name, host: keyHost, provider: "clerk" });
    for (const candidate of value.match(/[a-z][a-z0-9+.-]*:\/\/[^\s,;"'<>]+/gi) ?? []) {
      const host = hostOfUrlLike(candidate);
      const provider = host === null ? null : realProviderOfHost(host);
      if (host !== null && provider !== null) found.push({ name, host, provider });
    }
  }
  return found;
}
