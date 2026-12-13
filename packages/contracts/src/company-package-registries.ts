// The company's package tokens, the WRITE side (PRIVATE-PACKAGES P1b, owner decision 254zzz434; the read side is project-registries.ts and the broker's exchange).
//
//   GET    /v1/app/company/package-registries   any live company member   -> { registries: [one status per supported host] }   (status only: NEVER a value)
//   PUT    /v1/app/company/package-registries   live owner or admin        { requestId, expectedRevision, host, scopes, token, format?, url?, username? } -> the registry's status
//   DELETE /v1/app/company/package-registries   live owner or admin        { requestId, expectedRevision, host, format? }                                -> the registry's status (the secret waits 7 days to be deleted)
//
// PRIVATE-REGISTRIES (owner 2026-12-12): the same route now also holds Maven and Python registries. `scopes` are npm scopes (`@acme`), Maven groupId prefixes (`com.acme`) or Python package names (`acme-core`), by the registry's format. A fixed host
// (GitHub Packages' npm and Maven, npmjs.com) is named by `host`; a Maven or Python registry the company runs itself is named by `host` AND `format`, with its https address in `url`. `username` is the user name a Maven or Python registry takes beside the token
// (GitHub Packages' Maven needs one; a Python index defaults to `__token__`; a Maven registry with none gets the token as a bearer header). Like the token, it is write-only.
//
// No route, command or tool returns the stored token to any caller: the only reader is the install exchange (`/registry-credentials`). The token is in the PUT body only; nothing logs a body.
import { z } from "zod";
import { REGISTRIES_MAX, REGISTRY_FORMATS, REGISTRY_TOKEN_MAX_LENGTH, REGISTRY_TOKEN_MIN_LENGTH, registryScopeSchemaOf, type RegistryFormat } from "./project-registries.js";

export const COMPANY_PACKAGE_REGISTRIES_PATH = "/v1/app/company/package-registries";
/** The audit actions: who, when, host and scopes, never the value. */
export const COMPANY_REGISTRY_AUDIT = { set: "package_registry.token_set", replace: "package_registry.token_replaced", delete: "package_registry.token_deleted", refused: "package_registry.token_refused", restored: "package_registry.secret_restored", adopted: "package_registry.secret_adopted" } as const;
/** How long a deleted token's secret waits before it is gone (the secrets service's recovery window, in days). */
export const COMPANY_REGISTRY_RECOVERY_DAYS = 7;
/** The classic token GitHub Packages' npm registry takes, and the one scope it may hold. */
export const GITHUB_PACKAGES_READ_SCOPE = "read:packages";
/** The only scopes a token may hold BESIDE read:packages (harmless reads: GitHub's docs say read:packages alone installs even a private repository's packages). Anything else is refused. */
export const GITHUB_PACKAGES_ALLOWED_EXTRA_SCOPES = ["read:org", "read:user", "user:email"] as const;

const HostSchema = z.string().min(1).max(253);
const FormatSchema = z.enum(REGISTRY_FORMATS);
const UrlSchema = z.string().min(1).max(512);
/** The user name a registry takes beside the token (plain characters only: it is written into a config file). */
export const REGISTRY_USERNAME = /^[A-Za-z0-9._~@-]{1,128}$/u;
const UsernameSchema = z.string().regex(REGISTRY_USERNAME);
const RequestIdSchema = z.string().uuid();
const RevisionSchema = z.number().int().min(0).max(1_000_000);

export const CompanyRegistryPutBodySchema = z.object({
  requestId: RequestIdSchema,
  expectedRevision: RevisionSchema,
  host: HostSchema,
  /** Checked against the registry's format by the control (`scopesFit`), not here: the format may come from the fixed host. */
  scopes: z.array(z.string().min(1).max(214)).min(1).max(REGISTRIES_MAX).refine((scopes) => new Set(scopes).size === scopes.length),
  token: z.string().min(REGISTRY_TOKEN_MIN_LENGTH).max(REGISTRY_TOKEN_MAX_LENGTH),
  format: FormatSchema.optional(),
  url: UrlSchema.optional(),
  username: UsernameSchema.optional(),
}).strict();
export type CompanyRegistryPutBody = z.infer<typeof CompanyRegistryPutBodySchema>;

export const CompanyRegistryDeleteBodySchema = z.object({ requestId: RequestIdSchema, expectedRevision: RevisionSchema, host: HostSchema, format: FormatSchema.optional() }).strict();

/** Whether every scope fits the registry's format (npm scopes, Maven groupId prefixes, normalized Python names). */
export const scopesFit = (format: RegistryFormat, scopes: readonly string[]): boolean => scopes.every((scope) => registryScopeSchemaOf(format).safeParse(scope).success);
export type CompanyRegistryDeleteBody = z.infer<typeof CompanyRegistryDeleteBodySchema>;

/**
 * One registry's status line. `setAt` and `setBy` (a person's Rovara id) are there when a token is set or being removed. Never a token, a length or a hash of one, and never the user name.
 * `format` is always there; `url` is there for a Maven or Python registry; `needsAllow` is true for a registry run by the company whose host is not on Rovara's built-in list of reachable sites (an install's admin must allow it, or installs from it fail).
 */
export const CompanyRegistryStatusSchema = z.object({
  host: z.string().min(1).max(253),
  format: FormatSchema,
  state: z.enum(["not_set", "set", "being_removed"]),
  revision: RevisionSchema,
  scopes: z.array(z.string().min(1).max(214)),
  url: UrlSchema.optional(),
  needsAllow: z.boolean().optional(),
  setAt: z.string().datetime().optional(),
  setBy: z.string().min(1).max(128).optional(),
  removedAt: z.string().datetime().optional(),
}).strict();
export type CompanyRegistryStatus = z.infer<typeof CompanyRegistryStatusSchema>;
export const CompanyRegistriesViewSchema = z.object({ registries: z.array(CompanyRegistryStatusSchema) }).strict();
export type CompanyRegistriesView = z.infer<typeof CompanyRegistriesViewSchema>;

/** Fixed sentences. None echoes a value a caller sent. */
export const COMPANY_REGISTRY_WORDS = {
  adminOnly: "Only a company owner or admin can change the company's package tokens.",
  bodyInvalid: "Send the registry host, the scopes it serves and the token, as the form does.",
  hostUnsupported: "Rovara can hold a package token for GitHub Packages (npm.pkg.github.com or maven.pkg.github.com), npmjs.com (registry.npmjs.org) or your own Maven or Python registry (give its https address).",
  scopesNpm: "npm scopes start with @ and are lower case, for example @your-org.",
  scopesMaven: "Maven scopes are groupId prefixes, for example com.acme (it serves com.acme and everything under com.acme.).",
  scopesPypi: "Python scopes are package names, for example acme-core. Rovara reads _, - and . as the same character.",
  urlRequired: "Give the registry's address, such as https://nexus.example.com/repository/maven-releases.",
  urlInvalid: "The registry's address must be a public https address of one exact host, such as https://nexus.example.com/repository/maven-releases, with no port, query, user name or IP number.",
  urlPublic: "That is a public registry (Maven Central or pypi.org). It needs no token, and Rovara does not keep a token for it.",
  urlInternal: "That address is a private network name. Rovara's task machines reach public https addresses only.",
  urlGithubMaven: "GitHub Packages' Maven address is https://maven.pkg.github.com/<owner>/<repository>.",
  formatMismatch: "That registry does not take this kind of package.",
  tooManyCustom: "Rovara can hold tokens for up to 4 Maven or Python registries that you run yourself. Remove one first.",
  usernameRequired: "GitHub Packages' Maven registry needs your GitHub user name beside the token.",
  tokenCharacters: "Rovara can use a token made of letters, numbers and . _ ~ + / = - only. Make a new one without other characters.",
  tokenShape: "GitHub Packages needs a classic personal access token (it starts with ghp_).",
  tokenShapeNpm: "npmjs.com needs an npm access token (it starts with npm_). Use a granular access token that can only read your private packages.",
  tokenFineGrained: "GitHub Packages' npm registry needs a classic token, not a fine-grained one.",
  scopesTooBroad: "That token can do more than read packages. Use a classic token with the read:packages scope (read:org, read:user and user:email are also fine and nothing else), made by a machine user that can only read packages.",
  scopesMissing: "That token does not have the read:packages scope. Use a classic token with the read:packages scope (read:org, read:user and user:email are also fine and nothing else).",
  tokenRejected: "GitHub did not accept this token.",
  unchecked: "Rovara could not check this token with GitHub just now, so nothing was saved. Try again.",
  stale: "This setting changed since you loaded it. Reload and try again.",
  beingRemoved: "this connection is being removed; remove it again, then add a new one",
  notSet: "No package token is set for that host.",
  unavailable: "The company's package token settings could not be read or saved just now. Nothing was changed. Try again.",
  auditUnavailable: "That could not be recorded, so nothing was changed. Try again.",
} as const;
