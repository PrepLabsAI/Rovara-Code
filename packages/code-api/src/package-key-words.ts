// The words and the pending line of a repository that waits for a package token (PACKAGE-KEY-WIRING). One table: the worker, the broker and a client say the same thing, and a name that does not fit is left out so the
// words are never longer than a broker one release older accepts. Browser-safe: it imports only zod.
import { z } from "zod";

/** A package token a repository needs and the company has not given (`missing`), the registry did not accept (`refused`), or a stored token that Rovara could not use here (`unused`). Fixed words: the registry's name and scope names are the only variable parts (PACKAGE-KEY-WIRING). */
export const SESSION_PACKAGE_KEY_DETAILS = ["missing", "refused", "unused"] as const;
export type SessionPackageKeyDetail = (typeof SESSION_PACKAGE_KEY_DETAILS)[number];
/** The words of a package-token ask are at most this long: a broker one release older refuses a longer `why`, and a refused row is a repository that reads "could not record". */
export const PACKAGE_KEY_WORDS_MAX = 300;
const SCOPES_NAMED = 2;
const SCOPE_NAMED_MAX = 24;
const REGISTRY_NAMED_MAX = 63;
const GITHUB_PACKAGES = "npm.pkg.github.com";
const NPMJS = "registry.npmjs.org";
const GENERIC_REGISTRY = "a private registry";
const SCOPE_NAME = /^@[a-z0-9][a-z0-9._-]{0,63}$/u;
const HOST_NAME = /^[a-z0-9][a-z0-9.-]*$/u;
/** The registry's plain name for the words; any other host is named as it is, unless it is too long or not a host name (then it is "a private registry"). */
export const packageRegistryName = (host: string | undefined): string => (host === GITHUB_PACKAGES ? "GitHub Packages" : host === NPMJS ? "npmjs.com" : host !== undefined && host.length <= REGISTRY_NAMED_MAX && HOST_NAME.test(host) ? host : GENERIC_REGISTRY);
/** Whether the Cloud page may offer its token form for this host (the registries Rovara stores a token for: GitHub Packages and npmjs.com). */
export const storesPackageToken = (host: string | undefined): boolean => host === GITHUB_PACKAGES || host === NPMJS;
function scopesNamed(scopes: readonly string[]): string {
  const valid = scopes.filter((scope) => SCOPE_NAME.test(scope));
  const short = valid.filter((scope) => scope.length <= SCOPE_NAMED_MAX).slice(0, SCOPES_NAMED);
  return short.length === 0 ? "private packages" : `${short.join(", ")}${valid.length > short.length ? ` and ${valid.length - short.length} more` : ""}`;
}
function packageKeySentence(detail: SessionPackageKeyDetail, named: string, registry: string): string {
  // Never "token:" (the redactor reads "token: <word>" as a credential and the broker would refuse the whole row): the registry follows "for".
  if (detail === "refused") return `The package token for ${named} (${registry}) was not accepted: it may be wrong, expired or too narrow, or the package may not exist. Check it at Admin, Connections, Private packages. Read and edit only until then.`;
  if (detail === "unused") return `Read and edit only: Rovara could not use the stored package token for ${named} (${registry}) on this repository, so it was not installed or tested. Contact us if this looks wrong.`;
  return `Read and edit only: needs a package token for ${named} (${registry}). Add one at Admin, Connections, Private packages.`;
}
/** The ONE words table of a package-token ask. At most `PACKAGE_KEY_WORDS_MAX` characters whatever the host and scopes are: a name that does not fit is left out ("private packages", "a private registry"). */
export function packageKeyWords(detail: SessionPackageKeyDetail, registry: string, scopes: readonly string[]): string {
  const full = packageKeySentence(detail, scopesNamed(scopes), registry);
  return full.length <= PACKAGE_KEY_WORDS_MAX ? full : packageKeySentence(detail, scopesNamed([]), GENERIC_REGISTRY);
}

/** A repository waiting for something only a person gives, shown beside its state (a repository read, the run's read): `package_token` is a registry token the company has not stored. `skipped`: the person chose to go on without it (persisted: a reload keeps it). `words` are Code's. */
export const PENDING_KINDS = ["package_token"] as const;
export const PendingSchema = z.object({
  kind: z.enum(PENDING_KINDS).catch("package_token"), host: z.string().max(300).optional().catch(undefined), scopes: z.array(z.string().max(100)).max(8).default([]).catch([]),
  detail: z.enum(SESSION_PACKAGE_KEY_DETAILS).optional().catch(undefined), skipped: z.boolean().default(false).catch(false), words: z.string(),
}).passthrough();
export type Pending = z.infer<typeof PendingSchema>;
/** The pending line of a repository that waits for a package token: "Pending: package token (GitHub Packages)". */
export const pendingTokenWords = (host: string | undefined): string => `Pending: package token (${packageRegistryName(host)})`;

