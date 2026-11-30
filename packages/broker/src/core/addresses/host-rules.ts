// What a project's allowed address may be (NETWORK-B): the ONE function every door calls (the person's route, the approval gate's Allow, any later reader). An address is an exact host name, or `*.` and a base name
// (every name UNDER the base, any depth, never the base itself: the DNS firewall's reading). Asks never produce a pattern: a setup run only ever reports real names; a pattern is typed by a person.
//
// Order of the checks (each gives fixed words, never the repository's or the person's text):
//  1. form: ASCII letters, digits, dots and hyphens as given (Unicode is refused; punycode `xn--` is accepted as sent and flagged "international"), and `*` only as the whole first label (`*.`), once;
//  2. the fixed never-allowed kinds (`refuseSetupHost`: IP numbers, private names, paste sites, tunnels, open storage, ...), on the exact host or the wildcard's base, with the project's production deny list;
//  3. AI model hosts (the model catalog, plus the cloud providers' model endpoints): ALWAYS applied, not an optional input; a wildcard that would cover one is refused;
//  4. the project's production deny list resolved by the caller (a wildcard that would cover a listed host is refused);
//  5. the Public Suffix List (`isAllowedDomain`): not `co.uk`, not `*.com`, not `*.co.uk`, and for a wildcard `x.<base>` is not a suffix either (PSL private entries included), and NO list entry (ICANN or PRIVATE)
//     equals the base or ends with `.<base>` (`*.railway.app` is refused because `up.railway.app` is a suffix); the list is the vendored, versioned one in the contracts package, never fetched at run time;
//  6. shared hosts: an S3 name in any form (path style or bucket), a bare cloud-provider apex (`amazonaws.com`); for a wildcard the base may not be equal to, an ancestor of, or under a provider apex or any suffix of the
//     never-allowed lists (`*.amazonaws.com`, `*.s3.us-east-1.amazonaws.com`, `*.windows.net`, `*.github.io`).
// "At least two labels below the public suffix" is read as: the base is the registrable domain (public suffix plus one label) or deeper, so `*.example.com` is accepted and `*.co.uk` is not.
import { builtinModelHostLists, getPublicSuffixRules, isAllowedDomain, isSandboxS3Name, isTestAccountModelHost, prodDenyMatchesHost, type TestEnvProdDeny } from "@agentx/contracts";
import { PROJECT_ADDRESSES_WORDS } from "@preplabsai/rovara-code-api";
import { NEVER_ALLOWED_SUFFIXES, SETUP_HOST_REFUSAL_WORDS, isInternationalName, refuseSetupHost } from "../environment/host-refusal.js";

/** Cloud providers' shared name spaces: anyone with an account makes names under them. A wildcard over one, or under one, is always refused; the bare apex is refused as an exact host too. */
export const PROVIDER_APEXES: readonly string[] = [
  "amazonaws.com", "amazonaws.com.cn", "api.aws", "on.aws", "cloudfront.net", "windows.net", "azurewebsites.net", "azurecontainerapps.io", "cloudapp.net", "googleapis.com", "googleusercontent.com", "cloudfunctions.net",
  "appspot.com", "run.app", "githubusercontent.com", "github.io", "herokuapp.com", "vercel.app", "netlify.app", "pages.dev", "workers.dev",
  // Round 3: more names anyone can sign up for (a site, an app or a service endpoint of their own).
  "wordpress.com", "sagemaker.aws", "awsapprunner.com", "amplifyapp.com", "elasticbeanstalk.com", "railway.app", "fastly.net", "amazoncognito.com",
];

/** A cloud provider's service endpoints: every `<service>.<region>.amazonaws.com` host answers for ANY account (the credential, not the name, picks the account), so an exact one is refused too. */
const AWS_SERVICE_SUFFIXES: readonly string[] = ["amazonaws.com", "amazonaws.com.cn", "api.aws", "on.aws", "sagemaker.aws", "awsapprunner.com", "amplifyapp.com", "elasticbeanstalk.com"];
/** The only exact hosts under those suffixes that may be allowed: a package or image registry the build pulls from (CodeArtifact, ECR). */
const AWS_REGISTRY_HOSTS: readonly RegExp[] = [
  /^[a-z0-9-]+\.d\.codeartifact\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/u,
  /^\d{12}\.dkr\.ecr(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/u,
  /^api\.ecr(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/u,
];

/**
 * AI model API hosts the model catalog does not list yet (the catalog has the biggest vendors). ONE list, exact host names, lower case. A host on it is refused as an exact address, and so is a wildcard over any
 * ancestor of it (`*.deepseek.com`). To extend: add the vendor's API host here (one name per entry, in the group it belongs to) and add it to the `model_host` probes in tests/unit/project-addresses-rules.test.ts.
 * A vendor that is added to the model catalog needs no entry here: the catalog is read first.
 */
export const EXTRA_MODEL_API_HOSTS: readonly string[] = [
  // frontier and open-weight model makers
  "api.deepseek.com", "api.x.ai", "api.moonshot.ai", "api.moonshot.cn", "api.minimax.io", "api.minimaxi.com", "api.z.ai", "open.bigmodel.cn", "dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com",
  "ark.cn-beijing.volces.com", "api.ai21.com", "api.reka.ai", "api.upstage.ai", "api.inceptionlabs.ai", "api.llama.com", "api.llama-api.com",
  // hosted inference and routers
  "api.perplexity.ai", "api.fireworks.ai", "api.cerebras.ai", "api.sambanova.ai", "api.deepinfra.com", "api.hyperbolic.xyz", "api.novita.ai", "api.studio.nebius.ai", "api.nebius.com", "api.siliconflow.cn", "api.siliconflow.com",
  "integrate.api.nvidia.com", "api.replicate.com", "api-inference.huggingface.co", "router.huggingface.co", "api.friendli.ai", "api.venice.ai", "api.anyscale.com", "inference.baseten.co", "api.lambda.ai", "api.openpipe.ai",
  // embeddings, image and developer-assistant model APIs
  "api.voyageai.com", "api.jina.ai", "api.stability.ai", "api.githubcopilot.com", "models.github.ai", "api.individual.githubcopilot.com",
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
  if (isTestAccountModelHost(base) || PROVIDER_MODEL_NAMES.some((shape) => shape.test(base)) || EXTRA_MODEL_API_HOSTS.includes(base)) return true;
  if (!wildcard) return false;
  const lists = builtinModelHostLists();
  return EXTRA_MODEL_API_HOSTS.some((host) => host.endsWith(`.${base}`)) || lists.hosts.some((host) => host.endsWith(`.${base}`)) || lists.suffixes.some((suffix) => suffix.endsWith(`.${base}`)) || isTestAccountModelHost(`x.${base}`);
}

function prodDenyCovered(deny: TestEnvProdDeny | undefined, base: string, wildcard: boolean): boolean {
  if (deny === undefined) return false;
  if (!wildcard) return prodDenyMatchesHost(deny, base);
  // A wildcard covers every name under the base: refuse when a listed host (or listed pattern) sits under the base, or when a name under the base matches the list.
  return prodDenyMatchesHost(deny, base) || prodDenyMatchesHost(deny, `x.${base}`) || deny.hosts.some((entry) => { const e = entry.trim().toLowerCase().replace(/\.+$/u, ""); return e === base || e.endsWith(`.${base}`); });
}

/** Every name that has a Public Suffix List rule at it or below it (both sections), without the rule's `*.` or `!`: a wildcard over one of these would cover a public suffix, so every tenant of it. Built once, from the vendored list. */
let suffixAncestors: ReadonlySet<string> | undefined;
function hasPublicSuffixBelow(base: string): boolean {
  if (suffixAncestors === undefined) {
    const names = new Set<string>();
    for (const rule of getPublicSuffixRules()) {
      if (rule.startsWith("!")) continue;
      const labels = (rule.startsWith("*.") ? rule.slice(2) : rule).split(".");
      for (let start = 0; start < labels.length; start += 1) names.add(labels.slice(start).join("."));
    }
    suffixAncestors = names;
  }
  return suffixAncestors.has(base);
}

function sharedProviderWords(base: string, wildcard: boolean): string | undefined {
  if (!wildcard) {
    if (PROVIDER_APEXES.includes(base)) return PROJECT_ADDRESSES_WORDS.provider;
    if (isSandboxS3Name(base)) return PROJECT_ADDRESSES_WORDS.sharedHost;
    return AWS_SERVICE_SUFFIXES.some((suffix) => base.endsWith(`.${suffix}`)) && !AWS_REGISTRY_HOSTS.some((shape) => shape.test(base)) ? PROJECT_ADDRESSES_WORDS.provider : undefined;
  }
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
  // Round 3 (review R1): matching covers every depth, so a wildcard over a base with a public suffix anywhere beneath it (`*.railway.app` over `up.railway.app`) would cover that suffix's every tenant.
  if (wildcard && hasPublicSuffixBelow(base)) return no(PROJECT_ADDRESSES_WORDS.publicSuffix);
  return { ok: true, host, pattern: wildcard, international: isInternationalName(base) };
}
