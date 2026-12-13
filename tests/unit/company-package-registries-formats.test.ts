// PRIVATE-REGISTRIES (owner 2026-12-12): the company's package token for MAVEN and PYTHON registries, through the same route as npm (`/v1/app/company/package-registries`): GitHub Packages' Maven host, and a Maven or Python registry
// the company runs itself (a "custom" host). Every token is a FAKE built at run time; GitHub is a fake probe; the secret store is a fake that checks the real adapter's name rule.
// What these cases prove: a token is stored (in the secret, by the right name), refused (by format), and never appears in a row, an audit event or an answer; a custom address is held to one exact public https host;
// scopes are held to the registry's format; the exchange hands the saved token (and user name) to the install step only for its own company and format; a worker without the formats step is never sent the entry.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  COMPANY_REGISTRY_WORDS, CUSTOM_REGISTRIES_MAX, PREPARE_COMPANY_FORMATS_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_REGISTRIES_FEATURE, companyRegistryNames, companyRegistrySecretName, parseCustomRegistryUrl, prepareRegistriesOfCompany, registryKeyOf,
  type AuditEvent, type OrgId, type OrgRole,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { routeHostedPackageRegistries } from "../../packages/broker/src/core-host/package-registries-routes.js";
import { admitSecretName, type ConnectionSecrets } from "../../packages/broker/src/connections/org-secrets.js";
import type { RegistrySecretStore } from "../../packages/broker/src/core/project-registries/company-registry-control.js";
import { companyRegistryEntries, companyRegistryKey, companyRegistryStore } from "../../packages/broker/src/core/project-registries/company-registry-store.js";
import { registriesForPrepare, REGISTRY_FEATURE_MISSING } from "../../packages/broker/src/core/project-registries/prepare.js";
import { companyRegistryCredential } from "../../packages/broker/src/core/project-registries/mint.js";
import { checkRegistryToken, type GithubScopeAnswer } from "../../packages/broker/src/core/project-registries/token-check.js";
import { COMPANY_A, COMPANY_B } from "../support/wiki-build-fixtures.js";

const ENV = "staging";
const PERSON = "p1".repeat(32);
const T0 = Date.parse("2026-12-12T12:00:00.000Z");
const fake = (tag: string): string => ["tok", "-", tag.padEnd(30, "x")].join("");
const fakeGithub = (tag: string): string => ["ghp", "_", tag.padEnd(36, "x")].join("");
const MAVEN_TOKEN = fake("MavenCanary");
const PYPI_TOKEN = fake("PyPiCanary");
const GH_TOKEN = fakeGithub("GhMavenCanary");
type Body = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a JSON answer is read field by field

/** A company secret store with the real adapter's name rule (`pkgreg_[a-z0-9]{1,32}`), versions, and a record of every call. */
function fakeSecrets() {
  const held = new Map<string, string[]>();
  const calls: Array<{ op: string; name: string }> = [];
  const store: ConnectionSecrets & RegistrySecretStore = {
    async read(company, name, versionId) {
      admitSecretName(ENV, company, name);
      const versions = held.get(name);
      if (versionId === undefined) return versions?.at(-1);
      const index = /^v(\d+)$/u.exec(versionId);
      return index === null ? undefined : versions?.[Number(index[1]) - 1];
    },
    async put(company, name, value) { admitSecretName(ENV, company, name); const versions = held.get(name) ?? []; versions.push(value); held.set(name, versions); return `v${versions.length}`; },
    async putRegistryToken(company, name, value) {
      admitSecretName(ENV, company, name);
      if (!/\/org-connectors\/[^/]+\/pkgreg_[a-z0-9]{1,32}$/u.test(name)) throw new Error("that secret is not a company package token");
      calls.push({ op: "put", name });
      const existed = held.has(name);
      const versions = held.get(name) ?? []; versions.push(value); held.set(name, versions);
      return { versionId: `v${versions.length}`, created: !existed, restored: false };
    },
    async scheduleDelete(company, name) { admitSecretName(ENV, company, name); calls.push({ op: "scheduleDelete", name }); },
  };
  return { store, held, calls };
}

function world(options: { probe?: (token: string) => Promise<GithubScopeAnswer> } = {}) {
  const store = new MemoryDocumentStore();
  const clock = T0;
  const secrets = fakeSecrets();
  const audited: AuditEvent[] = [];
  const probe = vi.fn(options.probe ?? (async () => ({ status: 200, scopes: "read:packages" })));
  const audit = { record: async (event: AuditEvent) => { audited.push(event); } };
  const call = async (method: string, input: { body?: unknown; role?: OrgRole; company?: OrgId } = {}) => {
    const company = input.company ?? COMPANY_A;
    const answer = await routeHostedPackageRegistries({
      request: { method, path: "/v1/app/company/package-registries", headers: {}, body: input.body === undefined ? "" : JSON.stringify(input.body) },
      path: "/v1/app/company/package-registries",
      principal: { companyId: company, personId: PERSON, displayName: "x", roles: [], provider: "test" }, role: input.role ?? "owner", companyId: company,
      flow: { store }, wiring: { env: ENV, secrets: secrets.store, probe }, audit, now: () => clock,
    });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Body, text: answer.body };
  };
  const put = (body: Record<string, unknown>, who: { company?: OrgId; role?: OrgRole } = {}) => call("PUT", { body: { requestId: randomUUID(), expectedRevision: 0, ...body }, ...who });
  const del = (body: Record<string, unknown>) => call("DELETE", { body: { requestId: randomUUID(), expectedRevision: 1, ...body } });
  return { store, secrets, audited, probe, call, put, del, now: () => clock };
}
const messageOf = (answer: { body: Body }): string => (answer.body["error"] as { message: string }).message;

const NEXUS = "https://nexus.acme-corp.dev/repository/maven-releases";
const ART = "https://artifactory.acme-corp.dev/artifactory/api/pypi/pypi-local/simple";
const mavenBody = (extra: Record<string, unknown> = {}) => ({ host: "nexus.acme-corp.dev", format: "maven", url: NEXUS, scopes: ["com.acme"], token: MAVEN_TOKEN, ...extra });
const pypiBody = (extra: Record<string, unknown> = {}) => ({ host: "artifactory.acme-corp.dev", format: "pypi", url: ART, scopes: ["acme-core"], token: PYPI_TOKEN, username: "svc-rovara", ...extra });
const ghMavenBody = (extra: Record<string, unknown> = {}) => ({ host: "maven.pkg.github.com", url: "https://maven.pkg.github.com/acme/libs", scopes: ["com.acme"], token: GH_TOKEN, username: "acme-bot", ...extra });

describe("GitHub Packages' Maven registry (a fixed host)", () => {
  it("is saved with a classic token checked with GitHub (read:packages only), by its own secret name, with the user name kept in the secret and no token in the row, the audit or the answer", async () => {
    const w = world();
    const saved = await w.put(ghMavenBody());
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ host: "maven.pkg.github.com", format: "maven", state: "set", revision: 1, scopes: ["com.acme"], url: "https://maven.pkg.github.com/acme/libs" });
    expect(w.probe).toHaveBeenCalledTimes(1);
    const name = companyRegistrySecretName(ENV, COMPANY_A, "maven.pkg.github.com")!;
    expect(name.endsWith("/pkgreg_ghmvn")).toBe(true);
    expect(JSON.parse(w.secrets.held.get(name)![0]!)).toEqual({ token: GH_TOKEN, username: "acme-bot" });
    const row = JSON.stringify(await w.store.get(companyRegistryKey(COMPANY_A, { host: "maven.pkg.github.com", format: "maven" })));
    for (const place of [row, JSON.stringify(w.audited), saved.text]) { expect(place).not.toContain(GH_TOKEN); expect(place).not.toContain("acme-bot"); }
    expect(w.audited[0]!.details).toMatchObject({ host: "maven.pkg.github.com", format: "maven", scopes: ["com.acme"] });
  });

  it("is refused without a user name, with a fine-grained token, with a token that can write packages, and with an address that is not <owner>/<repository>; nothing is stored", async () => {
    const w = world({ probe: async (token) => ({ status: 200, scopes: token.includes("Broad") ? "read:packages,write:packages" : "read:packages" }) });
    const withoutName: Record<string, unknown> = ghMavenBody();
    delete withoutName["username"];
    expect(messageOf(await w.put(withoutName))).toBe(COMPANY_REGISTRY_WORDS.usernameRequired);
    expect(messageOf(await w.put(ghMavenBody({ token: `github_pat_${"a".repeat(40)}` })))).toBe(COMPANY_REGISTRY_WORDS.tokenFineGrained);
    expect(messageOf(await w.put(ghMavenBody({ token: fakeGithub("BroadScopes") })))).toBe(COMPANY_REGISTRY_WORDS.scopesTooBroad);
    expect(messageOf(await w.put(ghMavenBody({ url: "https://maven.pkg.github.com/" })))).toBe(COMPANY_REGISTRY_WORDS.urlGithubMaven);
    expect(messageOf(await w.put(ghMavenBody({ url: "https://maven.pkg.github.com/acme/libs/extra" })))).toBe(COMPANY_REGISTRY_WORDS.urlGithubMaven);
    expect(messageOf(await w.put(ghMavenBody({ url: "https://evil.attacker.dev/acme/libs" })))).toBe(COMPANY_REGISTRY_WORDS.urlInvalid);
    expect(messageOf(await w.put(ghMavenBody({ format: "pypi" })))).toBe(COMPANY_REGISTRY_WORDS.formatMismatch);
    expect(w.secrets.calls).toEqual([]);
    expect(w.audited.filter((event) => !event.action.endsWith("token_refused"))).toEqual([]);
  });
});

describe("a Maven or Python registry the company runs itself (a custom host)", () => {
  it("is saved with a token of plain characters and no call to the registry; Maven by groupId prefix, Python by normalized package name; each under its own secret and row", async () => {
    const w = world();
    const maven = await w.put(mavenBody());
    const pypi = await w.put(pypiBody({ scopes: ["Acme_Core", "acme.utils"] }));
    expect(maven.status).toBe(200);
    expect(pypi.status).toBe(200);
    expect(w.probe).not.toHaveBeenCalled();
    expect(pypi.body["scopes"]).toEqual(["acme-core", "acme-utils"]);
    expect(maven.body).toMatchObject({ host: "nexus.acme-corp.dev", format: "maven", url: NEXUS, needsAllow: true });
    const mavenName = companyRegistrySecretName(ENV, COMPANY_A, "nexus.acme-corp.dev", "maven")!;
    const pypiName = companyRegistrySecretName(ENV, COMPANY_A, "artifactory.acme-corp.dev", "pypi")!;
    expect(mavenName).toMatch(/\/pkgreg_cm[0-9a-f]{16}$/u);
    expect(pypiName).toMatch(/\/pkgreg_cp[0-9a-f]{16}$/u);
    expect(w.secrets.held.get(mavenName)![0]).toBe(MAVEN_TOKEN);
    expect(JSON.parse(w.secrets.held.get(pypiName)![0]!)).toEqual({ token: PYPI_TOKEN, username: "svc-rovara" });
    for (const [token, text] of [[MAVEN_TOKEN, maven.text], [PYPI_TOKEN, pypi.text]] as const) {
      expect(text).not.toContain(token);
      expect(JSON.stringify(w.audited)).not.toContain(token);
    }
    expect(JSON.stringify(await w.store.query({ pk: companyRegistryKey(COMPANY_A, { host: "nexus.acme-corp.dev", format: "maven" }).pk }))).not.toMatch(/tok-|svc-rovara/u);
    const view = await w.call("GET");
    expect((view.body["registries"] as Body[]).filter((line) => line["state"] === "set").map((line): unknown[] => [line["host"], line["format"]])).toEqual([["nexus.acme-corp.dev", "maven"], ["artifactory.acme-corp.dev", "pypi"]]);
  });

  it("holds the address to one exact, public, https host", () => {
    const refused: Array<[string, string]> = [
      ["http://nexus.acme-corp.dev/repo", "not_https"], ["ftp://nexus.acme-corp.dev/repo", "not_https"],
      ["https://10.0.0.5/repo", "not_a_host"], ["https://127.0.0.1/repo", "not_a_host"], ["https://[::1]/repo", "not_a_host"], ["https://2130706433/repo", "not_a_host"], ["https://0x7f.1/repo", "not_a_host"],
      ["https://*.acme-corp.dev/repo", "not_a_host"], ["https://nexus/repo", "not_a_host"], ["https://nexus.acme-corp.dev:8443/repo", "not_a_host"],
      ["https://user:pw@nexus.acme-corp.dev/repo", "not_a_host"], ["https://nexus.acme-corp.dev/repo?x=1", "not_a_host"], ["https://nexus.acme-corp.dev/repo#x", "not_a_host"],
      ["https://nexus.corp.internal/repo", "internal"], ["https://nexus.acme.local/repo", "internal"], ["https://localhost/repo", "not_a_host"], ["https://nexus.localhost/repo", "internal"], ["https://registry.lan/repo", "internal"],
      ["https://pypi.org/simple", "public"], ["https://upload.pypi.org/legacy", "public"], ["https://repo1.maven.org/maven2", "public"], ["https://registry.npmjs.org/", "public"],
      ["https://nexus.acme-corp.dev/a//b", "path"], ["https://nexus.acme-corp.dev/a b", "not_a_host"], ["https://nexus.acme-corp.dev/a\\b", "not_a_host"],
    ];
    for (const [url, reason] of refused) expect(parseCustomRegistryUrl(url), url).toEqual({ ok: false, reason });
    expect(parseCustomRegistryUrl("https://Nexus.Acme-Corp.dev/repository/maven-releases/")).toEqual({ ok: true, host: "nexus.acme-corp.dev", url: NEXUS });
    // Dot segments are resolved by the address parser before any rule reads the path, so none is ever kept.
    expect(parseCustomRegistryUrl("https://nexus.acme-corp.dev/a/../b")).toMatchObject({ ok: true, url: "https://nexus.acme-corp.dev/b" });
    expect(parseCustomRegistryUrl("https://acme.jfrog.io/artifactory/api/pypi/py/simple")).toMatchObject({ ok: true, host: "acme.jfrog.io" });
  });

  it("is refused through the route for each bad address, a host that is not the address's, a missing address or format, and a custom npm registry; nothing is stored", async () => {
    const w = world();
    const words = COMPANY_REGISTRY_WORDS;
    expect(messageOf(await w.put(mavenBody({ url: "http://nexus.acme-corp.dev/r" })))).toBe(words.urlInvalid);
    expect(messageOf(await w.put(mavenBody({ host: "10.0.0.5", url: "https://10.0.0.5/r" })))).toBe(words.hostUnsupported);
    expect(messageOf(await w.put(mavenBody({ host: "pypi.org", format: "pypi", url: "https://pypi.org/simple", scopes: ["acme-core"] })))).toBe(words.urlPublic);
    expect(messageOf(await w.put(mavenBody({ host: "nexus.acme.local", url: "https://nexus.acme.local/r" })))).toBe(words.urlInternal);
    expect(messageOf(await w.put(mavenBody({ url: "https://other.acme-corp.dev/r" })))).toBe(words.urlInvalid);
    const noUrl: Record<string, unknown> = mavenBody();
    delete noUrl["url"];
    expect(messageOf(await w.put(noUrl))).toBe(words.urlRequired);
    const noFormat: Record<string, unknown> = mavenBody();
    delete noFormat["format"];
    expect(messageOf(await w.put(noFormat))).toBe(words.hostUnsupported);
    expect(messageOf(await w.put(mavenBody({ format: "npm" })))).toBe(words.hostUnsupported);
    expect(messageOf(await w.put({ host: "registry.npmjs.org", url: "https://registry.npmjs.org/", scopes: ["@acme"], token: `npm_${"a".repeat(36)}` }))).toBe(words.bodyInvalid);
    expect(w.secrets.calls).toEqual([]);
    expect(w.audited).toEqual([]);
  });

  it("holds the scopes to the registry's format (a groupId prefix for Maven, a package name for Python, an npm scope only for npm) and refuses a repeat", async () => {
    const w = world();
    const words = COMPANY_REGISTRY_WORDS;
    for (const scopes of [["@acme"], ["com..acme"], ["com.acme/x"], ["com acme"], [".acme"]]) expect(messageOf(await w.put(mavenBody({ scopes }))), scopes.join()).toBe(words.scopesMaven);
    for (const scopes of [["@acme"], ["acme core"], ["acme/core"], ["-acme"]]) expect(messageOf(await w.put(pypiBody({ scopes }))), scopes.join()).toBe(words.scopesPypi);
    expect(messageOf(await w.put(pypiBody({ scopes: ["acme-core", "Acme_Core"] })))).toBe(words.scopesPypi);
    expect(messageOf(await w.put({ host: "npm.pkg.github.com", scopes: ["com.acme"], token: fakeGithub("Npm") }))).toBe(words.scopesNpm);
    expect(w.secrets.calls).toEqual([]);
  });

  it("refuses a token with characters a config file cannot carry without quoting, a too short one, and a GitHub-shaped one needs no GitHub call; the refusal stores nothing and says no value", async () => {
    const w = world();
    for (const token of [`${MAVEN_TOKEN}!`, `${MAVEN_TOKEN} x`, `${MAVEN_TOKEN}"`, `${MAVEN_TOKEN}$HOME`, `${MAVEN_TOKEN}\n`]) {
      const answer = await w.put(mavenBody({ token }));
      expect(answer.status).toBe(400);
      expect(messageOf(answer)).toBe(COMPANY_REGISTRY_WORDS.tokenCharacters);
      expect(answer.text).not.toContain(MAVEN_TOKEN);
    }
    expect((await w.put(mavenBody({ token: "short" }))).status).toBe(400);
    expect(w.probe).not.toHaveBeenCalled();
    expect(w.secrets.calls).toEqual([]);
    await expect(checkRegistryToken({ host: "nexus.acme-corp.dev", token: MAVEN_TOKEN, probe: w.probe })).resolves.toEqual({ ok: true });
  });

  it("takes at most CUSTOM_REGISTRIES_MAX of them; a registry already saved may be replaced and one being removed still counts", async () => {
    const w = world();
    for (let index = 0; index < CUSTOM_REGISTRIES_MAX; index += 1) expect((await w.put(mavenBody({ host: `nexus${String(index)}.acme-corp.dev`, url: `https://nexus${String(index)}.acme-corp.dev/r` }))).status).toBe(200);
    expect(messageOf(await w.put(mavenBody({ host: "nexus9.acme-corp.dev", url: "https://nexus9.acme-corp.dev/r" })))).toBe(COMPANY_REGISTRY_WORDS.tooManyCustom);
    expect((await w.put(mavenBody({ host: "nexus0.acme-corp.dev", url: "https://nexus0.acme-corp.dev/r", expectedRevision: 1 }))).status).toBe(200);
    expect((await w.del({ host: "nexus1.acme-corp.dev", format: "maven" })).status).toBe(200);
    expect(messageOf(await w.put(mavenBody({ host: "nexus9.acme-corp.dev", url: "https://nexus9.acme-corp.dev/r" })))).toBe(COMPANY_REGISTRY_WORDS.tooManyCustom);
  });

  it("keeps a Maven and a Python registry of one host apart (two secrets, two rows) and deletes each by its format; the other's token is untouched", async () => {
    const w = world();
    expect((await w.put(mavenBody({ host: "art.acme-corp.dev", url: "https://art.acme-corp.dev/maven" }))).status).toBe(200);
    expect((await w.put(pypiBody({ host: "art.acme-corp.dev", url: "https://art.acme-corp.dev/pypi/simple" }))).status).toBe(200);
    expect(w.secrets.held.size).toBe(2);
    expect(registryKeyOf("art.acme-corp.dev", "maven")).not.toBe(registryKeyOf("art.acme-corp.dev", "pypi"));
    const removed = await w.del({ host: "art.acme-corp.dev", format: "pypi" });
    expect(removed.body).toMatchObject({ format: "pypi", state: "being_removed" });
    const lines = (await w.call("GET")).body["registries"] as Body[];
    expect(lines.find((line) => line["host"] === "art.acme-corp.dev" && line["format"] === "maven")!["state"]).toBe("set");
    // A delete with no format names no custom registry.
    expect((await w.del({ host: "art.acme-corp.dev" })).status).toBe(400);
  });
});

describe("the exchange and the prepare payload for Maven and Python", () => {
  it("lists them as entries (host, format, address, scopes), offers one registry per scope by a stable name, and hands the saved token and user name to the install step for its own company only", async () => {
    const w = world();
    await w.put(mavenBody({ scopes: ["com.acme", "org.acme"] }));
    await w.put(pypiBody());
    await w.put(ghMavenBody());
    const entries = await companyRegistryEntries(w.store, w.now)(COMPANY_A);
    expect(entries).toEqual(expect.arrayContaining([
      { host: "maven.pkg.github.com", format: "maven", url: "https://maven.pkg.github.com/acme/libs", scopes: ["com.acme"] },
      { host: "nexus.acme-corp.dev", format: "maven", url: NEXUS, scopes: ["com.acme", "org.acme"] },
      { host: "artifactory.acme-corp.dev", format: "pypi", url: ART, scopes: ["acme-core"] },
    ]));
    expect(await companyRegistryEntries(w.store, w.now)(COMPANY_B)).toEqual([]);
    const names = companyRegistryNames(entries);
    expect(names.map((item) => item.name)).toEqual(expect.arrayContaining(["ghmvn-1", `${registryKeyOf("nexus.acme-corp.dev", "maven")!}-1`, `${registryKeyOf("nexus.acme-corp.dev", "maven")!}-2`]));
    expect(prepareRegistriesOfCompany(entries).find((registry) => registry.scope === "acme-core")).toEqual({ name: `${registryKeyOf("artifactory.acme-corp.dev", "pypi")!}-1`, kind: "pypi", format: "pypi", url: ART, scope: "acme-core" });

    const company = companyRegistryStore({ env: ENV, store: w.store, secrets: w.secrets.store, now: w.now });
    expect(await companyRegistryCredential(company, COMPANY_A, "artifactory.acme-corp.dev", "r", "pypi")).toEqual({ token: PYPI_TOKEN, username: "svc-rovara" });
    expect(await companyRegistryCredential(company, COMPANY_A, "nexus.acme-corp.dev", "r", "maven")).toEqual({ token: MAVEN_TOKEN });
    // The same host under the other format, another company, an unsaved host: no token, one fixed sentence that names the registry and not the host.
    for (const ask of [() => companyRegistryCredential(company, COMPANY_A, "nexus.acme-corp.dev", "r", "pypi"), () => companyRegistryCredential(company, COMPANY_B, "nexus.acme-corp.dev", "r", "maven"), () => companyRegistryCredential(company, COMPANY_A, "nexus.other.example", "r", "maven"), () => companyRegistryCredential(company, COMPANY_A, "nexus.acme-corp.dev", "r")]) {
      await expect(ask()).rejects.toThrow(/could not get a token for the package registry "r"/u);
    }
  });

  it("is never sent to a worker that lacks the formats step: a strict preparation is refused with the feature sentence, a task's own start leaves the Maven and Python entries out and keeps npm", async () => {
    const entries = [{ host: "npm.pkg.github.com", scopes: ["@acme"] }, { host: "nexus.acme-corp.dev", format: "maven" as const, url: NEXUS, scopes: ["com.acme"] }];
    const install = { company: { entries: async () => entries, token: async () => undefined } };
    const project = { registries: [], network: { allowedDomains: [] } };
    const base = { project, companyId: COMPANY_A, install };
    const oldWorker = [PREPARE_REGISTRIES_FEATURE, PREPARE_COMPANY_REGISTRIES_FEATURE];
    const newWorker = [...oldWorker, PREPARE_COMPANY_FORMATS_FEATURE];
    expect(await registriesForPrepare({ ...base, features: oldWorker })).toBe(REGISTRY_FEATURE_MISSING);
    const dropped = vi.fn();
    const best = await registriesForPrepare({ ...base, features: oldWorker, bestEffort: true, onCompanyDropped: dropped });
    expect(typeof best).toBe("object");
    expect((best as { registries?: Array<{ format: string }> }).registries?.map((registry) => registry.format)).toEqual(["npm"]);
    expect(dropped).toHaveBeenCalledWith("worker_feature_missing");
    const both = await registriesForPrepare({ ...base, features: newWorker });
    expect((both as { registries: Array<{ format: string }> }).registries.map((registry) => registry.format).sort()).toEqual(["maven", "npm"]);
    // A worker with neither feature is refused for the npm entry as before.
    expect(await registriesForPrepare({ ...base, features: [PREPARE_REGISTRIES_FEATURE] })).toBe(REGISTRY_FEATURE_MISSING);
  });
});
