// R3-2: no egress during the signed-in run.
//
// The e2e host already gives the app and the executor a per-run `--internal` network, so the app's own process has nowhere to go (the host counts what it tried: `egressAttempts` of a side). This file is the browser's side of
// the same rule, and a check of what the app is told before it starts:
//   - `createEgressGuard`: the only origin a signed-in browser may load is the app's own. Anything else (a font, an analytics call, a redirect away, the provider of a hosted-auth app) is refused and counted. `data:` and
//     `blob:` and `about:blank` open no connection, so they pass.
//   - `externalEnvNames`: the names of env entries whose value is an address outside the run's network (`SUPABASE_URL=https://abc.supabase.co`). A run whose app would be started with one is "couldn't check" before it starts:
//     a misdetected hosted app must never get the chance to call the customer's real provider.
// Pure: no Node module, no network.

/** The hosts the run's own network serves: the app and the loopback names. A host of the e2e run network is named `app`. */
const INTERNAL_HOSTS: ReadonlySet<string> = new Set(["app", "localhost", "127.0.0.1", "::1", "[::1]"]);

const parse = (url: string): URL | undefined => { try { return new URL(url); } catch { return undefined; } };

export type EgressGuard = Readonly<{
  /** Whether the browser may load this URL. A refusal is counted. */
  allows(url: string): boolean;
  /** Requests refused so far. Counted, never named: a refused URL can hold a token. */
  blocked(): number;
}>;

/** The guard for a run whose app answers at `appOrigin` (its own origin on the run's internal network, or loopback in a test). */
export function createEgressGuard(appOrigin: string | (() => string)): EgressGuard {
  // A function names the origin of the app as it is now: an app started on a port the OS chose has its origin only once it runs.
  const originNow = (): string | undefined => { const origin = parse(typeof appOrigin === "function" ? appOrigin() : appOrigin)?.origin; return origin !== undefined && /^https?:\/\//u.test(origin) ? origin : undefined; };
  if (originNow() === undefined) throw new Error("the signed-in run needs the app's own origin");
  let refused = 0;
  return Object.freeze({
    allows(url: string): boolean {
      const parsed = parse(url);
      const ok = parsed !== undefined && (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.href === "about:blank" || parsed.origin === originNow());
      if (!ok) refused += 1;
      return ok;
    },
    blocked: () => refused,
  });
}

/** Whether an env value names a place outside the run's network: a URL, or a bare host with a port, whose host is not the app or the loopback. */
function namesOutsideHost(value: string, internal: ReadonlySet<string>): boolean {
  const candidates = value.split(/[\s,;]+/u).filter((part) => part.length > 0);
  return candidates.some((part) => {
    const url = parse(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(part) ? part : /^[A-Za-z0-9.-]+:\d{1,5}(?:\/|$)/u.test(part) ? `tcp://${part}` : "");
    if (url === undefined || url.hostname === "") return false;
    const host = url.hostname.startsWith("[") ? url.hostname : url.hostname.toLowerCase();
    return !internal.has(host) && !/^127\.\d+\.\d+\.\d+$/u.test(host);
  });
}

/** The names (never the values) of the entries that point outside the run's network. `serviceHosts` are the run's own services (their names on the internal network). */
export function externalEnvNames(env: Readonly<Record<string, string>>, serviceHosts: readonly string[] = []): string[] {
  const internal = new Set([...INTERNAL_HOSTS, ...serviceHosts.map((host) => host.toLowerCase())]);
  return Object.entries(env).filter(([, value]) => namesOutsideHost(value, internal)).map(([name]) => name).sort();
}
