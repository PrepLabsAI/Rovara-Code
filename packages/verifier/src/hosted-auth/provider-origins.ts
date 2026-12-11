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

export type RealProviderRefusal = Readonly<{ name: string; host: string; provider: HostedProviderId }>;

/**
 * The entries of an environment that hold the address of a real hosted service. Both a whole URL and a URL inside a longer value (a connection string, a comma list) are found. Names and hosts only
 * are returned, never the value, because a real URL can carry a key. The run's env is refused whole when this finds anything.
 */
export function findRealProviderAddresses(environment: Readonly<Record<string, string>>): RealProviderRefusal[] {
  const found: RealProviderRefusal[] = [];
  for (const [name, value] of Object.entries(environment)) {
    for (const candidate of value.match(/[a-z][a-z0-9+.-]*:\/\/[^\s,;"'<>]+/gi) ?? []) {
      const host = hostOfUrlLike(candidate);
      const provider = host === null ? null : realProviderOfHost(host);
      if (host !== null && provider !== null) found.push({ name, host, provider });
    }
  }
  return found;
}
