// What a project's allowed address may be (NETWORK-B): the ONE function every door calls (the person's route, the approval gate's Allow, any later reader). An address is an exact host name, or `*.` and a base name
// (every name UNDER the base, any depth, never the base itself: the DNS firewall's reading). Asks never produce a pattern: a setup run only ever reports real names; a pattern is typed by a person.
//
// Order of the checks (each gives fixed words, never the repository's or the person's text):
//  1. form: ASCII letters, digits, dots and hyphens as given (Unicode is refused; punycode `xn--` is accepted as sent and flagged "international"), and `*` only as the whole first label (`*.`), once;
//  2. the fixed never-allowed kinds (`refuseSetupHost`: IP numbers, private names, paste sites, tunnels, open storage, ...), on the exact host or the wildcard's base, with the project's production deny list;
//  3. AI model hosts (the model catalog, plus the cloud providers' model endpoints): ALWAYS applied, not an optional input; a wildcard that would cover one is refused;
//  4. the project's production deny list resolved by the caller (a wildcard that would cover a listed host is refused);
//  5. the Public Suffix List (`isAllowedDomain`): not `co.uk`, not `*.com`, not `*.co.uk`, and for a wildcard `x.<base>` is not a suffix either (PSL private entries included);
//  6. shared hosts: an S3 name in any form (path style or bucket), a bare cloud-provider apex (`amazonaws.com`); for a wildcard the base may not be equal to, an ancestor of, or under a provider apex or any suffix of the
//     never-allowed lists (`*.amazonaws.com`, `*.s3.us-east-1.amazonaws.com`, `*.windows.net`, `*.github.io`).
// "At least two labels below the public suffix" is read as: the base is the registrable domain (public suffix plus one label) or deeper, so `*.example.com` is accepted and `*.co.uk` is not.
import { builtinModelHostLists, isAllowedDomain, isSandboxS3Name, isTestAccountModelHost, prodDenyMatchesHost, type TestEnvProdDeny } from "@agentx/contracts";
import { PROJECT_ADDRESSES_WORDS } from "@preplabsai/rovara-code-api";
import { NEVER_ALLOWED_SUFFIXES, SETUP_HOST_REFUSAL_WORDS, isInternationalName, refuseSetupHost } from "../setup-agent/host-refusal.js";

/** Cloud providers' shared name spaces: anyone with an account makes names under them. A wildcard over one, or under one, is always refused; the bare apex is refused as an exact host too. */
export const PROVIDER_APEXES: readonly string[] = [
  "amazonaws.com", "amazonaws.com.cn", "api.aws", "on.aws", "cloudfront.net", "windows.net", "azurewebsites.net", "azurecontainerapps.io", "cloudapp.net", "googleapis.com", "googleusercontent.com", "cloudfunctions.net",
  "appspot.com", "run.app", "githubusercontent.com", "github.io", "herokuapp.com", "vercel.app", "netlify.app", "pages.dev", "workers.dev",
];

/** The cloud providers' own AI model endpoints (the model catalog has the vendors' own hosts): a host of one of these shapes is a model host. */
const PROVIDER_MODEL_NAMES: readonly RegExp[] = [
  /^bedrock[a-z0-9-]*\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/u,
  /^runtime(?:-fips)?\.sagemaker\.[a-z0-9-]+\.(?:amazonaws\.com(?:\.cn)?|api\.aws)$/u,
  /(?:^|\.)aiplatform\.googleapis\.com$/u,
  /^generativelanguage\.googleapis\.com$/u,
];

const FORM_AS_GIVEN = /^[A-Za-z0-9.*-]+$/u;
const underOrEqual = (host: string, suffix: string): boolean => host === suffix || host.endsWith(`.${suffix}`);

export type AddressCheck = { ok: true; host: string; pattern: boolean; international: boolean } | { ok: false; words: string };
const no = (words: string): AddressCheck => ({ ok: false, words });

/** A host as it is stored: trimmed, lower case, one trailing dot dropped. The text is checked for plain ASCII BEFORE this (a Kelvin sign lower-cases to `k`). */
export const normalAddress = (host: string): string => host.trim().toLowerCase().replace(/\.$/u, "");

function modelHostCovered(base: string, wildcard: boolean): boolean {
  if (isTestAccountModelHost(base) || PROVIDER_MODEL_NAMES.some((shape) => shape.test(base))) return true;
  if (!wildcard) return false;
  const lists = builtinModelHostLists();
  return lists.hosts.some((host) => host.endsWith(`.${base}`)) || lists.suffixes.some((suffix) => suffix.endsWith(`.${base}`)) || isTestAccountModelHost(`x.${base}`);
}

function prodDenyCovered(deny: TestEnvProdDeny | undefined, base: string, wildcard: boolean): boolean {
  if (deny === undefined) return false;
  if (!wildcard) return prodDenyMatchesHost(deny, base);
  // A wildcard covers every name under the base: refuse when a listed host (or listed pattern) sits under the base, or when a name under the base matches the list.
  return prodDenyMatchesHost(deny, base) || prodDenyMatchesHost(deny, `x.${base}`) || deny.hosts.some((entry) => { const e = entry.trim().toLowerCase().replace(/\.+$/u, ""); return e === base || e.endsWith(`.${base}`); });
}

function sharedProviderWords(base: string, wildcard: boolean): string | undefined {
  if (!wildcard) return PROVIDER_APEXES.includes(base) ? PROJECT_ADDRESSES_WORDS.provider : isSandboxS3Name(base) ? PROJECT_ADDRESSES_WORDS.sharedHost : undefined;
  const names = [...PROVIDER_APEXES, ...NEVER_ALLOWED_SUFFIXES];
  return names.some((name) => underOrEqual(base, name) || name.endsWith(`.${base}`)) ? PROJECT_ADDRESSES_WORDS.provider : undefined;
}

/**
 * Whether `text` may go on a project's allowed addresses, in fixed words when it may not. `prodDeny` is the project's production deny list, resolved by the caller (the store's `stageAllow` resolves it itself); the AI model
 * hosts and every other fixed rule are applied here whatever the caller passes. Pure: no store, no clock.
 */
export function checkAddress(text: string, prodDeny?: TestEnvProdDeny, sandboxDenied?: readonly string[]): AddressCheck {
  if (typeof text !== "string" || text.trim() === "") return no(SETUP_HOST_REFUSAL_WORDS.not_a_host);
  const given = text.trim();
  if (!FORM_AS_GIVEN.test(given)) return no(PROJECT_ADDRESSES_WORDS.notPlain);
  const host = normalAddress(given);
  const wildcard = host.includes("*");
  if (wildcard && !/^\*\.[^*]+$/u.test(host)) return no(PROJECT_ADDRESSES_WORDS.badPattern);
  const base = wildcard ? host.slice(2) : host;
  const kind = refuseSetupHost(base, prodDeny, sandboxDenied);
  if (kind !== undefined) return no(SETUP_HOST_REFUSAL_WORDS[kind]);
  if (modelHostCovered(base, wildcard)) return no(SETUP_HOST_REFUSAL_WORDS.model_host);
  if (prodDenyCovered(prodDeny, base, wildcard)) return no(SETUP_HOST_REFUSAL_WORDS.production);
  if (!isAllowedDomain(host)) return no(PROJECT_ADDRESSES_WORDS.publicSuffix);
  const shared = sharedProviderWords(base, wildcard);
  if (shared !== undefined) return no(shared);
  return { ok: true, host, pattern: wildcard, international: isInternationalName(base) };
}
