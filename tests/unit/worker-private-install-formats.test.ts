// PRIVATE-REGISTRIES (owner 2026-12-12): the install step for a company's MAVEN and PYTHON registries, with a fake Docker (private-install-formats.ts, private-install.ts). A canary token (built at run time, never a literal) is PLANTED in every
// case that says "never appears", and each of those cases also shows the token was really in play (the file the container is given), so a test that passes cannot be one that never looked.
// What these cases prove: the config the tools read is written in the token folder for the length of the run and removed (and never written into the repository or the workspace); the token goes to the registry's host alone; a name the registry
// serves is never looked up on a public index (and the reverse): the lock file or requirement lines are checked before any token is fetched, pip downloads the two sets with two commands, and Maven's own record of where each artifact came from is checked after.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { e2eSecretSpellings, prepareRegistriesOfCompany, type CompanyRegistryEntry, type PrepareRegistry, type RegistryCredential } from "../../packages/contracts/src/index.js";
import {
  PUBLIC_PYPI_INDEX, classifyFormatOutput, formatHoldingsOf, formatInstallCommands, inspectMaven, inspectPython, mavenCacheMismatch, mavenRepositoryId, parseRequirements, parseUvLock, pipRequirementFiles, renderMavenSettings, renderNetrc, uvIndexMismatch,
  type FormatHolding,
} from "../../packages/worker/src/private-install-formats.js";
import { PACKAGE_CACHE_DIRECTORY, packageCacheEnvironment } from "../../packages/worker/src/package-cache.js";
import { assertInstallContainerArgs, installContainerArgs, installRepositoryKey, type InstallContainerInput } from "../../packages/worker/src/private-install-container.js";
import { holdingsOf, runPrivateInstallStep, splitRegistries, type PrivateInstallEntry, type PrivateInstallInput, type PrivateInstallOptions } from "../../packages/worker/src/private-install.js";
import { RegistryTokenLeakError } from "../../packages/worker/src/registry-guard.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { PREPARE_COMPANY_FORMATS_FEATURE } from "../../packages/contracts/src/index.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";

const execFileAsync = promisify(execFile);
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const canary = (): string => `tk-${randomBytes(24).toString("base64url")}`;
const EC2 = { AGENTX_RUNTIME: "ec2" } as const;
const NO_SUCH = { exitCode: 1, stdout: "", stderr: "Error: No such object: x" };
const ok = { exitCode: 0, stdout: "", stderr: "" };

const NEXUS_HOST = "nexus.acme-corp.dev";
const NEXUS = `https://${NEXUS_HOST}/repository/maven-releases`;
const ART_HOST = "artifactory.acme-corp.dev";
const ART = `https://${ART_HOST}/artifactory/api/pypi/pypi-local/simple`;
const MAVEN_ENTRY: CompanyRegistryEntry = { host: NEXUS_HOST, format: "maven", url: NEXUS, scopes: ["com.acme"] };
const PYPI_ENTRY: CompanyRegistryEntry = { host: ART_HOST, format: "pypi", url: ART, scopes: ["acme-core", "acme-utils"] };
const mavenRegistries = (): PrepareRegistry[] => prepareRegistriesOfCompany([MAVEN_ENTRY]);
const pypiRegistries = (): PrepareRegistry[] => prepareRegistriesOfCompany([PYPI_ENTRY]);
const holdingOf = (entry: CompanyRegistryEntry): FormatHolding => formatHoldingsOf(prepareRegistriesOfCompany([entry]))[0]!;
const MAVEN = holdingOf(MAVEN_ENTRY);
const PYPI = holdingOf(PYPI_ENTRY);

const POM = (extra = ""): string => `<project><modelVersion>4.0.0</modelVersion><groupId>com.acme.app</groupId><artifactId>app</artifactId><version>1</version>${extra}<dependencies><dependency><groupId>com.acme.libs</groupId><artifactId>core</artifactId><version>1.2.3</version></dependency></dependencies></project>`;
const UV_LOCK = (registryOfAcme: string, registryOfRequests = "https://pypi.org/simple"): string => `version = 1\nrequires-python = ">=3.9"\n\n[[package]]\nname = "acme-core"\nversion = "1.0"\nsource = { registry = "${registryOfAcme}" }\nwheels = [\n    { url = "${ART_HOST}", hash = "sha256:${"a".repeat(64)}" },\n]\n\n[[package]]\nname = "requests"\nversion = "2.0"\nsource = { registry = "${registryOfRequests}" }\n\n[[package]]\nname = "demo"\nversion = "0.1.0"\nsource = { virtual = "." }\n`;
const HASH = `--hash=sha256:${"b".repeat(64)}`;
const REQUIREMENTS = `acme-core==1.0 ${HASH}\nrequests==2.31.0\n# a comment\nidna==3.4 \\\n    ${HASH}\n`;

async function workspace(files: Record<string, string>, repoPath = "repo/api"): Promise<{ root: string; repo: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rovara-formats-")));
  const repo = join(root, repoPath);
  await mkdir(repo, { recursive: true });
  await execFileAsync("git", ["init", "--quiet", "--initial-branch=main", repo], { env: gitEnv });
  for (const [name, text] of Object.entries({ ...(Object.keys(files).length === 0 ? { ".gitkeep": "" } : {}), ...files })) { await mkdir(join(repo, name, ".."), { recursive: true }); await writeFile(join(repo, name), text); }
  await execFileAsync("git", ["-C", repo, "add", "-A"], { env: gitEnv });
  await execFileAsync("git", ["-C", repo, "commit", "--quiet", "-m", "init"], { env: gitEnv });
  return { root, repo };
}

type RunReply = { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean };
interface RunContext { args: string[]; secretsDirectory: string; files: Record<string, string>; command: string[] }
interface Harness { calls: string[][]; runs: RunContext[]; diagnostics: string[]; asked: string[]; secretsRoot: string; run(input?: Omit<Partial<PrivateInstallInput>, "options"> & { options?: Partial<PrivateInstallOptions> }): Promise<{ privateInstall?: PrivateInstallEntry[] }> }

async function harness(root: string, behaviour: { onRun?: (context: RunContext) => Promise<RunReply> | RunReply; credential?: RegistryCredential; tokenError?: boolean } = {}): Promise<Harness> {
  const secretsRoot = await mkdtemp(join(tmpdir(), "rovara-formats-root-"));
  const calls: string[][] = [];
  const runs: RunContext[] = [];
  const diagnostics: string[] = [];
  const asked: string[] = [];
  const docker: DockerCli = {
    async run(args) {
      calls.push([...args]);
      if (args[0] === "ps") return { ...ok };
      if (args[0] === "inspect") return NO_SUCH;
      if (args[0] === "run") {
        const mount = args.find((value) => value.endsWith(":/run/rovara-install:ro"))!;
        const secretsDirectory = mount.slice(0, -":/run/rovara-install:ro".length);
        const files: Record<string, string> = {};
        for (const name of await readdir(secretsDirectory)) files[name] = await readFile(join(secretsDirectory, name), "utf8");
        const context: RunContext = { args: [...args], secretsDirectory, files, command: args.slice(args.indexOf("--") + 1) };
        runs.push(context);
        return { ...(await (behaviour.onRun?.(context) ?? ok)) };
      }
      return ok;
    },
  };
  const credential = behaviour.credential ?? { token: canary() };
  return {
    calls, runs, diagnostics, asked, secretsRoot,
    async run(input = {}) {
      const { options: extra, ...rest } = input;
      const options: PrivateInstallOptions = {
        docker, image: "registry.example/worker@sha256:" + "a".repeat(64), operationId: "op-1", environment: EC2, secretsRoot, assertTmpfs: () => Promise.resolve(), hostCpus: 4, hostMemoryBytes: 8 * 1024 ** 3,
        provider: (name) => { asked.push(name); return behaviour.tokenError === true ? Promise.reject(new Error("no")) : Promise.resolve(credential); }, sleep: () => Promise.resolve(), log: () => undefined, nameServers: [], ...extra,
      };
      return runPrivateInstallStep({ options, readOnly: false, rootPath: root, repositories: [{ name: "api", path: "repo/api" }], registries: mavenRegistries(), hasDevcontainer: false, previous: undefined, onDiagnostic: (message) => { diagnostics.push(message); }, ...rest });
    },
  };
}

async function* walk(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}
async function filesCarrying(root: string, token: string): Promise<string[]> {
  const forms = e2eSecretSpellings(token).filter((form) => form.length >= 6);
  const found: string[] = [];
  for await (const path of walk(root)) { const text = (await readFile(path)).toString("latin1"); if (forms.some((form) => text.includes(form))) found.push(path); }
  return found;
}

describe("what a company's Maven and Python registries are", () => {
  it("holdings are one per (format, host) with every scope, taken from the prepare payload; a project's own CodeArtifact entry and an npm one are not", () => {
    const registries = [...mavenRegistries(), ...pypiRegistries(), ...prepareRegistriesOfCompany([{ host: "npm.pkg.github.com", scopes: ["@acme"] }, { ...MAVEN_ENTRY, scopes: ["org.acme"] }]),
      { name: "internal", kind: "codeartifact" as const, format: "maven" as const, url: "https://acme-123456789012.d.codeartifact.us-west-2.amazonaws.com/maven/shared/" }];
    const holdings = formatHoldingsOf(registries);
    expect(holdings.map((holding) => [holding.id, holding.host, holding.url, [...holding.scopes].sort()])).toEqual([
      [`maven:${NEXUS_HOST}`, NEXUS_HOST, NEXUS, ["com.acme", "org.acme"]],
      [`pypi:${ART_HOST}`, ART_HOST, ART, ["acme-core", "acme-utils"]],
    ]);
    expect(holdingsOf(registries).map((holding) => holding.host)).toEqual(["npm.pkg.github.com"]);
    const split = splitRegistries(registries);
    expect(split.others.map((registry) => registry.name)).toEqual(["internal"]);
    expect(split.company).toHaveLength(registries.length - 1);
  });

  it("the worker lists the formats step (so the broker may send it these entries)", () => {
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PREPARE_COMPANY_FORMATS_FEATURE);
  });
});

describe("Maven: the settings file, the repository's own files and the cache check", () => {
  it("the settings.xml holds ONE server and Rovara's own repository id (never one a pom names), escaped; a registry with no user name gets the token as a bearer header", () => {
    const token = canary();
    const basic = renderMavenSettings({ holding: MAVEN, token, username: "svc&<rovara>" });
    const id = mavenRepositoryId({ holding: MAVEN, token });
    expect(id).toMatch(/^rovara-[0-9a-f]{16}$/u);
    // Keyed with the token: a pom that knows the address alone cannot name it (Maven sends a server's credentials to any repository of that id).
    expect(mavenRepositoryId({ holding: MAVEN, token: canary() })).not.toBe(id);
    expect(id).not.toBe(`rovara-${createHash("sha256").update(MAVEN.url).digest("hex").slice(0, 16)}`);
    expect(basic.match(/<server>/gu)).toHaveLength(1);
    expect(basic).toContain(`<username>svc&amp;&lt;rovara&gt;</username>`);
    expect(basic).toContain(`<password>${token}</password>`);
    expect(basic.match(new RegExp(`<id>${id}</id>`, "gu"))).toHaveLength(3);
    expect(basic).toContain(`<url>${NEXUS}</url>`);
    expect(basic).not.toMatch(/<mirror|<proxy|<localRepository/u);
    const bearer = renderMavenSettings({ holding: MAVEN, token, username: undefined });
    expect(bearer).toContain(`<name>Authorization</name><value>Bearer ${token}</value>`);
    expect(bearer).not.toContain("<username>");
  });

  it("a repository is for the registry when a pom names a groupId its scopes serve (com.acme and under it, never com.acmecorp) or the registry's host; a repository with a build extension or .mvn code files is refused", async () => {
    const tree = async (files: Record<string, string>) => (await workspace(files)).repo;
    expect((await inspectMaven(await tree({ "pom.xml": POM() }), MAVEN)).kind).toBe("job");
    expect((await inspectMaven(await tree({ "pom.xml": "<project><groupId>com.acmecorp</groupId><dependencies><dependency><groupId>com.acmecorp.x</groupId></dependency></dependencies></project>" }), MAVEN)).kind).toBe("none");
    expect((await inspectMaven(await tree({ "pom.xml": `<project><repositories><repository><url>${NEXUS}</url></repository></repositories></project>` }), MAVEN)).kind).toBe("job");
    expect((await inspectMaven(await tree({ "app/pom.xml": POM(), "pom.xml": "<project></project>" }), MAVEN)).kind).toBe("job");
    expect((await inspectMaven(await tree({}), MAVEN)).kind).toBe("none");
    expect((await inspectMaven(await tree({ "pom.xml": POM("<build><plugins><plugin><extensions>false</extensions></plugin></plugins></build>") }), MAVEN)).kind).toBe("job");
    for (const [label, files] of [
      ["a build extension", { "pom.xml": POM("<build><extensions>true</extensions></build>") }],
      [".mvn/extensions.xml", { "pom.xml": POM(), ".mvn/extensions.xml": "<extensions/>" }],
      [".mvn/jvm.config", { "pom.xml": POM(), ".mvn/jvm.config": "-javaagent:/tmp/x.jar" }],
      [".mvn/maven.config", { "pom.xml": POM(), ".mvn/maven.config": "-s /tmp/evil.xml" }],
      ["a build extension in a module", { "pom.xml": POM(), "mod/pom.xml": "<project><build><plugin><extensions>true</extensions></plugin></build></project>" }],
      ["a <build><extensions><extension> entry", { "pom.xml": POM("<build><extensions><extension><groupId>x</groupId><artifactId>y</artifactId><version>1</version></extension></extensions></build>") }],
      ["a plugin's extensions set by a property", { "pom.xml": POM("<properties><e>true</e></properties><build><plugins><plugin><extensions>${e}</extensions></plugin></plugins></build>") }],
    ] as const) {
      expect((await inspectMaven(await tree({ ...files }), MAVEN)).kind, label).toBe("refused");
    }
  });

  it("the cache check: a scoped group that came from another repository (Maven Central), or one outside every scope that came from the company's, is a mismatch; a cache as the scopes say is not", async () => {
    const id = mavenRepositoryId({ holding: MAVEN, token: canary() });
    const registries = [{ scopes: MAVEN.scopes, id }];
    const cache = async (artifacts: Array<[string, string]>): Promise<string> => {
      const root = await mkdtemp(join(tmpdir(), "rovara-m2-"));
      for (const [path, repo] of artifacts) { await mkdir(join(root, path), { recursive: true }); await writeFile(join(root, path, "_remote.repositories"), `#NOTE: internal\n#Sat Dec 12 00:00:00 UTC 2026\nx-1.0.jar>${repo}=\nx-1.0.pom>${repo}=\n`); }
      return root;
    };
    expect(await mavenCacheMismatch(await cache([["com/acme/libs/core/1.2.3", id], ["org/slf4j/slf4j-api/2.0", "central"]]), registries)).toBeUndefined();
    expect(await mavenCacheMismatch(await cache([["com/acme/libs/core/1.2.3", "central"]]), registries)).toBe("com/acme/libs/core/1.2.3");
    expect(await mavenCacheMismatch(await cache([["com/acme/libs/core/1.2.3", id], ["com/acme/libs/core/1.2.3/x", "central"]]), registries)).toBe("com/acme/libs/core/1.2.3/x");
    expect(await mavenCacheMismatch(await cache([["org/slf4j/slf4j-api/2.0", id]]), registries)).toBe("org/slf4j/slf4j-api/2.0");
    // com/acmecorp is not under com.acme.
    expect(await mavenCacheMismatch(await cache([["com/acmecorp/y/1.0", "central"]]), registries)).toBeUndefined();
    expect(await mavenCacheMismatch(await cache([]), registries)).toBeUndefined();
    // Every company registry is checked, not only the job's: another registry's group pulled from Maven Central by this run (a transitive dependency) is a mismatch, also when that registry's token is not in this run.
    const other = { scopes: ["org.other"], id: mavenRepositoryId({ holding: { ...MAVEN, url: "https://nexus.other.dev/r" }, token: canary() }) };
    expect(await mavenCacheMismatch(await cache([["org/other/lib/1.0", "central"]]), [...registries, other])).toBe("org/other/lib/1.0");
    expect(await mavenCacheMismatch(await cache([["org/other/lib/1.0", "central"]]), [...registries, { ...other, id: undefined }])).toBe("org/other/lib/1.0");
    expect(await mavenCacheMismatch(await cache([["org/other/lib/1.0", other.id]]), [...registries, other])).toBeUndefined();
    // A record from a replaced token's id is not this run's: dropped.
    expect(await mavenCacheMismatch(await cache([["com/acme/libs/core/1.2.3", mavenRepositoryId({ holding: MAVEN, token: canary() })]]), registries)).toBe("com/acme/libs/core/1.2.3");
  });
});

describe("Python: the lock file and the requirements are held to the scopes BEFORE any token is fetched", () => {
  it("uv.lock: every scoped name must be locked to the company's index, and nothing else may be (a trailing slash is the same address)", () => {
    expect(uvIndexMismatch(parseUvLock(UV_LOCK(ART)), PYPI)).toBeUndefined();
    expect(uvIndexMismatch(parseUvLock(UV_LOCK(`${ART}/`)), PYPI)).toBeUndefined();
    // Dependency confusion: a scoped name resolved from public PyPI.
    expect(uvIndexMismatch(parseUvLock(UV_LOCK("https://pypi.org/simple")), PYPI)).toBe("acme-core");
    // The reverse: a name that is not the registry's locked to it (the token would go there for a name nobody scoped).
    expect(uvIndexMismatch(parseUvLock(UV_LOCK(ART, ART)), PYPI)).toBe("requests");
    // Another private index for a scoped name is no match either; a local or git source is not the registry.
    expect(uvIndexMismatch(parseUvLock(UV_LOCK("https://other.acme-corp.dev/simple")), PYPI)).toBe("acme-core");
    expect(parseUvLock(UV_LOCK(ART)).map((entry) => entry.name)).toEqual(["acme-core", "requests", "demo"]);
    expect(parseUvLock(UV_LOCK(ART))[2]!.registry).toBeUndefined();
  });

  it("requirements.txt: only name==version lines (hashes and markers allowed); every other line is refused and named; scoped lines need hashes", async () => {
    expect(parseRequirements(REQUIREMENTS)).toEqual({ ok: true, lines: [
      { name: "acme-core", text: `acme-core==1.0 ${HASH}`, hashed: true }, { name: "requests", text: "requests==2.31.0", hashed: false }, { name: "idna", text: `idna==3.4 ${HASH}`, hashed: true },
    ] });
    expect(parseRequirements("Acme_Core==1.0 --hash=sha256:" + "c".repeat(64))).toMatchObject({ ok: true, lines: [{ name: "acme-core" }] });
    for (const [text, key] of [
      ["--extra-index-url https://pypi.org/simple\n", "--extra-index-url"], ["--index-url https://evil.example/simple\n", "--index-url"], ["-r other.txt\n", "-r"], ["-e .\n", "-e"],
      ["acme-core>=1.0\n", "acme-core"], ["acme-core\n", "acme-core"], ["acme-core @ https://evil.example/x.whl\n", "acme-core"], ["--find-links /tmp\n", "--find-links"], ["https://evil.example/x.whl\n", "https:"],
    ] as const) {
      const reading = parseRequirements(text);
      expect(reading.ok, text).toBe(false);
      expect(JSON.stringify(reading)).toContain(key);
    }
    const tree = async (files: Record<string, string>) => (await workspace(files)).repo;
    expect(await inspectPython(await tree({ "requirements.txt": REQUIREMENTS }), PYPI)).toMatchObject({ kind: "job", manager: "pip" });
    expect(await inspectPython(await tree({ "requirements.txt": "acme-core==1.0\nrequests==2.0\n" }), PYPI)).toMatchObject({ kind: "refused", outcome: "refused_requirements", detail: "(acme-core has no --hash)" });
    expect(await inspectPython(await tree({ "requirements.txt": `--extra-index-url ${ART}\nacme-core==1.0\n` }), PYPI)).toMatchObject({ kind: "refused", outcome: "refused_requirements" });
    expect(await inspectPython(await tree({ "requirements.txt": "requests==2.0\n" }), PYPI)).toEqual({ kind: "none" });
    expect(await inspectPython(await tree({ "uv.lock": UV_LOCK(ART), "pyproject.toml": "[project]\nname='demo'\n" }), PYPI)).toMatchObject({ kind: "job", manager: "uv" });
    expect(await inspectPython(await tree({ "uv.lock": UV_LOCK("https://pypi.org/simple") }), PYPI)).toMatchObject({ kind: "refused", outcome: "refused_index_mismatch", detail: "acme-core" });
    expect(await inspectPython(await tree({ "poetry.lock": `[[package]]\nname = "acme-core"\nsource = "${ART_HOST}"\n` }), PYPI)).toMatchObject({ kind: "refused", outcome: "refused_manager_not_in_image" });
    expect(await inspectPython(await tree({ "poetry.lock": "[[package]]\nname = \"requests\"\n" }), PYPI)).toEqual({ kind: "none" });
  });

  it("pip downloads the registry's names from its index ALONE and every other name from pypi.org ALONE, as two commands, wheels only; no command names both indexes", () => {
    const lines = parseRequirements(REQUIREMENTS);
    if (!lines.ok) throw new Error("not read");
    const files = pipRequirementFiles(lines.lines, PYPI);
    expect(files.privateText).toBe(`acme-core==1.0 ${HASH}\n`);
    expect(files.publicText).toBe(`requests==2.31.0\nidna==3.4 ${HASH}\n`);
    expect(files.privateText).not.toContain("requests");
    expect(files.publicText).not.toContain("acme-core");
    const commands = formatInstallCommands({ manager: "pip", key: "k1", cache: "/ws/.agentx-pkgcache/pip", indexUrl: ART, hasPublic: true });
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain(ART);
    expect(commands[1]).toContain(PUBLIC_PYPI_INDEX);
    for (const command of commands) {
      expect(command).toEqual(expect.arrayContaining(["download", "--no-deps", "--only-binary=:all:"]));
      expect(command.filter((word) => word === "--index-url" || word === "--extra-index-url")).toEqual(["--index-url"]);
    }
    expect(commands[0]!.join(" ")).not.toContain("pypi.org");
    expect(commands[1]!.join(" ")).not.toContain(ART_HOST);
    expect(formatInstallCommands({ manager: "pip", key: "k1", cache: "/c", indexUrl: ART })).toHaveLength(1);
  });

  it("the netrc names the registry's host alone, with the user name saved or `__token__`", () => {
    const token = canary();
    expect(renderNetrc({ holding: PYPI, token, username: "svc" })).toBe(`machine ${ART_HOST}\nlogin svc\npassword ${token}\n`);
    expect(renderNetrc({ holding: PYPI, token, username: undefined })).toContain("login __token__");
  });
});

describe("the container is the install container's shape, and what it may do", () => {
  const input = (manager: "maven" | "uv" | "pip", extra: Partial<InstallContainerInput> = {}): InstallContainerInput => ({
    operationId: "op-1", repository: "api", workspace: "ws", image: "img@sha256:" + "a".repeat(64), rootPath: "/mnt/workspace", repositoryDirectory: "/mnt/workspace/repo/api", manager, secretsDirectory: "/run/rovara-install/op-1", hostCpus: 4, hostMemoryBytes: 8 * 1024 ** 3, dns: [],
    ...(manager === "pip" ? { indexUrl: ART, hasPublic: true } : {}), ...extra,
  });
  it("the repository is mounted READ-ONLY, the cache read-write, the token folder read-only; the commands are fixed; an extra flag, another command or a writable repository is refused", () => {
    for (const manager of ["maven", "uv", "pip"] as const) {
      const args = installContainerArgs(input(manager));
      expect(args).toContain("/mnt/workspace/repo/api:/mnt/workspace/repo/api:ro");
      expect(args).toContain(`/mnt/workspace/${PACKAGE_CACHE_DIRECTORY}/${manager}:/mnt/workspace/${PACKAGE_CACHE_DIRECTORY}/${manager}:rw`);
      expect(args).toContain("/run/rovara-install/op-1:/run/rovara-install:ro");
      expect(() => { assertInstallContainerArgs(args, input(manager)); }).not.toThrow();
      expect(() => { assertInstallContainerArgs([...args.slice(0, 1), "--privileged", ...args.slice(1)], input(manager)); }).toThrow();
      expect(() => { assertInstallContainerArgs(args.map((arg) => arg.replace("repo/api:ro", "repo/api:rw")), input(manager)); }).toThrow();
      expect(() => { assertInstallContainerArgs([...args, "--extra-index-url", "https://evil.example/simple"], input(manager)); }).toThrow();
    }
    const key = installRepositoryKey("op-1", "api");
    const maven = installContainerArgs(input("maven"));
    expect(maven.join(" ")).toContain(`--settings /run/rovara-install/${key}.settings.xml`);
    expect(maven).toContain(`MAVEN_OPTS=-Dmaven.repo.local=/mnt/workspace/${PACKAGE_CACHE_DIRECTORY}/maven`);
    const uv = installContainerArgs(input("uv"));
    expect(uv.join(" ")).toContain("sync --frozen --no-build");
    expect(uv).toContain(`NETRC=/run/rovara-install/${key}.netrc`);
    // The second pip command is a different container shape: it asserts against its own command index only.
    const second = installContainerArgs(input("pip", { commandIndex: 1 }));
    expect(second.join(" ")).toContain(PUBLIC_PYPI_INDEX);
    expect(() => { assertInstallContainerArgs(second, input("pip", { commandIndex: 0 })); }).toThrow();
  });

  it("the sandbox is pointed at the cache only for a manager the install filled: uv, pip and Maven variables, nothing for the others", async () => {
    const { root } = await workspace({});
    expect(packageCacheEnvironment(root)).toEqual({});
    await mkdir(join(root, PACKAGE_CACHE_DIRECTORY, "maven"), { recursive: true });
    await mkdir(join(root, PACKAGE_CACHE_DIRECTORY, "pip"), { recursive: true });
    await writeFile(join(root, PACKAGE_CACHE_DIRECTORY, ".rovara-installed"), "installed\n");
    const env = packageCacheEnvironment(root);
    expect(env["MAVEN_OPTS"]).toBe(`-Dmaven.repo.local=${join(root, PACKAGE_CACHE_DIRECTORY, "maven")} -Dmaven.legacyLocalRepo=true`);
    expect(env["PIP_FIND_LINKS"]).toBe(join(root, PACKAGE_CACHE_DIRECTORY, "pip"));
    expect(env["UV_CACHE_DIR"]).toBeUndefined();
  });
});

describe("classifying a run (the scrubbed output; the host must be named for a refusal to be the registry's)", () => {
  it.each([
    [{ exitCode: 0, stdout: "", stderr: "" }, "installed"],
    [{ exitCode: 1, stdout: "", stderr: `Could not transfer artifact com.acme:core from ${NEXUS}: status code: 401, reason phrase: Unauthorized (401)` }, "untested_refused"],
    [{ exitCode: 2, stdout: "", stderr: `error: HTTP status client error (403 Forbidden) for url (${ART}/acme-core/)` }, "untested_refused"],
    [{ exitCode: 1, stdout: "", stderr: `401 Client Error: Unauthorized for url: https://pypi.org/simple/x/` }, "failed_public_registry"],
    [{ exitCode: 1, stdout: "", stderr: `java.net.UnknownHostException: ${NEXUS_HOST}` }, "registry_not_allowed"],
    [{ exitCode: 1, stdout: "", stderr: `error: dns error: failed to lookup address information for ${ART_HOST}` }, "registry_not_allowed"],
    [{ exitCode: 1, stdout: "", stderr: "Connection timed out" }, "failed_network"],
    [{ exitCode: 1, stdout: "", stderr: "boom" }, "failed_unknown"],
    [{ exitCode: null, stdout: "", stderr: "", timedOut: true }, "failed_timeout"],
  ] as const)("%j is %s", (result, outcome) => {
    expect(classifyFormatOutput(result, [NEXUS_HOST, ART_HOST])).toBe(outcome);
  });
});

describe("the step, end to end with a fake Docker", () => {
  it("Maven: the settings file is in the token folder only while the container runs, then the folder is gone; the repository mount is read-only; nothing of the token is in the workspace, the entry, the log or a diagnostic", async () => {
    const { root, repo } = await workspace({ "pom.xml": POM() });
    const token = canary();
    const h = await harness(root, { credential: { token, username: "svc-rovara" }, async onRun() { await mkdir(join(root, PACKAGE_CACHE_DIRECTORY, "maven", "com/acme/libs/core/1.2.3"), { recursive: true }); await writeFile(join(root, PACKAGE_CACHE_DIRECTORY, "maven", "com/acme/libs/core/1.2.3/_remote.repositories"), `core-1.2.3.jar>${mavenRepositoryId({ holding: MAVEN, token })}=\n`); return ok; } });
    const result = await h.run();
    expect(result.privateInstall).toEqual([{ repo: "api", host: NEXUS_HOST, manager: "maven", outcome: "installed" }]);
    expect(h.asked).toEqual([mavenRegistries()[0]!.name]);
    const run = h.runs[0]!;
    const key = installRepositoryKey("op-1", `api\0maven\0maven:${NEXUS_HOST}`);
    const settings = run.files[`${key}.settings.xml`]!;
    expect(settings).toContain(`<password>${token}</password>`);
    expect(settings).toContain("<username>svc-rovara</username>");
    expect(run.args).toContain(`${repo}:${repo}:ro`);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(await filesCarrying(root, token)).toEqual([]);
    expect((await stat(join(root, PACKAGE_CACHE_DIRECTORY, "maven"))).isDirectory()).toBe(true);
    expect(JSON.stringify([result, h.diagnostics, h.calls])).not.toContain(token);
    expect(run.args.join("\n")).not.toContain(token);
  });

  it("Maven: a scoped group that came from Maven Central ends the install (`refused_index_mismatch`) and the cache is dropped, so nothing of it is used", async () => {
    const { root } = await workspace({ "pom.xml": POM() });
    const h = await harness(root, { async onRun() { const dir = join(root, PACKAGE_CACHE_DIRECTORY, "maven", "com/acme/libs/core/1.2.3"); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "_remote.repositories"), "core-1.2.3.jar>central=\n"); return ok; } });
    const result = await h.run();
    expect(result.privateInstall?.[0]?.outcome).toBe("refused_index_mismatch");
    await expect(stat(join(root, PACKAGE_CACHE_DIRECTORY, "maven"))).rejects.toThrow();
    expect(h.diagnostics[0]).toContain("another registry");
  });

  it("Maven: a cache an earlier token left (its records name another id) is dropped BEFORE the run, so Maven never takes a scoped artifact from it", async () => {
    const { root } = await workspace({ "pom.xml": POM() });
    const token = canary();
    const stale = join(root, PACKAGE_CACHE_DIRECTORY, "maven", "com/acme/libs/old/1.0");
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, "_remote.repositories"), `old-1.0.jar>${mavenRepositoryId({ holding: MAVEN, token: canary() })}=\n`);
    let seenAtRun: boolean | undefined;
    const h = await harness(root, { credential: { token }, async onRun() { seenAtRun = await stat(stale).then(() => true, () => false); return ok; } });
    const result = await h.run();
    expect(seenAtRun).toBe(false);
    expect(result.privateInstall?.[0]?.outcome).toBe("installed");
  });

  it("Maven: a repository with a build extension is refused before any token is fetched or any container started", async () => {
    const { root } = await workspace({ "pom.xml": POM("<build><extensions>true</extensions></build>") });
    const h = await harness(root);
    const result = await h.run();
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "maven", outcome: "refused_maven_config" });
    expect(h.asked).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it("uv: a lock file that resolves a scoped name from pypi.org is refused before any token is fetched; a matching one is installed with a netrc for the registry's host alone, which is gone afterwards", async () => {
    const bad = await workspace({ "uv.lock": UV_LOCK("https://pypi.org/simple"), "pyproject.toml": "[project]\nname='demo'\n" });
    const refusedRun = await harness(bad.root);
    const refused = await refusedRun.run({ registries: pypiRegistries() });
    expect(refused.privateInstall?.[0]).toMatchObject({ manager: "uv", outcome: "refused_index_mismatch", detail: "acme-core" });
    expect(refusedRun.asked).toEqual([]);
    expect(refusedRun.calls).toEqual([]);

    const good = await workspace({ "uv.lock": UV_LOCK(ART), "pyproject.toml": "[project]\nname='demo'\n" });
    const token = canary();
    const h = await harness(good.root, { credential: { token, username: "svc" } });
    const result = await h.run({ registries: pypiRegistries() });
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "uv", outcome: "installed", host: ART_HOST });
    const netrc = Object.entries(h.runs[0]!.files).find(([name]) => name.endsWith(".netrc"))![1];
    expect(netrc).toBe(`machine ${ART_HOST}\nlogin svc\npassword ${token}\n`);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(await filesCarrying(good.root, token)).toEqual([]);
  });

  it("pip: two containers, in order: the registry's names against its index with its token, then every other name against pypi.org; the second container's files never name the registry's package or host", async () => {
    const { root } = await workspace({ "requirements.txt": REQUIREMENTS });
    const token = canary();
    const h = await harness(root, { credential: { token } });
    const result = await h.run({ registries: pypiRegistries() });
    expect(result.privateInstall?.[0]).toMatchObject({ manager: "pip", outcome: "installed" });
    expect(h.runs).toHaveLength(2);
    expect(h.runs[0]!.command).toContain(ART);
    expect(h.runs[1]!.command).toContain(PUBLIC_PYPI_INDEX);
    const [first, second] = h.runs;
    const privateFile = Object.entries(first!.files).find(([name]) => name.endsWith(".private.txt"))![1];
    const publicFile = Object.entries(second!.files).find(([name]) => name.endsWith(".public.txt"))![1];
    expect(privateFile).toBe(`acme-core==1.0 ${HASH}\n`);
    expect(publicFile).not.toContain("acme-core");
    expect(first!.files[Object.keys(first!.files).find((name) => name.endsWith(".netrc"))!]).toContain(`machine ${ART_HOST}`);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    expect(await filesCarrying(root, token)).toEqual([]);
    expect((await stat(join(root, PACKAGE_CACHE_DIRECTORY, "pip"))).isDirectory()).toBe(true);
  });

  it("a registry that refuses the token is `untested_refused`; one whose name does not resolve says the install's allow list must be asked; nothing of the token is in the result", async () => {
    const { root } = await workspace({ "pom.xml": POM() });
    const token = canary();
    const refused = await harness(root, { credential: { token }, onRun: () => ({ exitCode: 1, stdout: "", stderr: `status code: 401, reason phrase: Unauthorized (401) ${NEXUS}/x?token=${token}` }) });
    const result = await refused.run();
    expect(result.privateInstall?.[0]?.outcome).toBe("untested_refused");
    expect(JSON.stringify([result, refused.diagnostics])).not.toContain(token);
    const unreachable = await harness(root, { onRun: () => ({ exitCode: 1, stdout: "", stderr: `java.net.UnknownHostException: ${NEXUS_HOST}` }) });
    const second = await unreachable.run();
    expect(second.privateInstall?.[0]?.outcome).toBe("registry_not_allowed");
    expect(unreachable.diagnostics[0]).toContain("ask whoever runs this Rovara install to allow it");
  });

  it("a token the install cannot write into a config safely, or a user name with odd characters, is refused with no container; a token that cannot be had is recorded, not thrown", async () => {
    const { root } = await workspace({ "pom.xml": POM() });
    for (const credential of [{ token: `${canary()} x` }, { token: canary(), username: "a b" }, { token: `${canary()}"` }] as RegistryCredential[]) {
      const h = await harness(root, { credential });
      expect((await h.run()).privateInstall?.[0]?.outcome).toBe("refused_unsafe_token");
      expect(h.calls.filter((call) => call[0] === "run")).toEqual([]);
    }
    const down = await harness(root, { tokenError: true });
    expect((await down.run()).privateInstall?.[0]?.outcome).toBe("failed_token_unavailable");
  });

  it("a token that a container leaves in the workspace is found by the scan: the preparation fails closed (RegistryTokenLeakError), as it does for npm", async () => {
    const { root } = await workspace({ "pom.xml": POM() });
    const token = canary();
    const h = await harness(root, { credential: { token }, async onRun() { await writeFile(join(root, "leak.txt"), token); return ok; } });
    await expect(h.run()).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(await readdir(h.secretsRoot)).toEqual([]);
    await rm(join(root, "leak.txt"));
  });

  it("a repository that names none of the registry's groups or packages, and a project's lock for another manager, are left alone; a laptop and a devcontainer refuse", async () => {
    const quiet = await workspace({ "pom.xml": "<project><groupId>org.other</groupId></project>" });
    const h = await harness(quiet.root);
    expect(await h.run()).toEqual({});
    expect(h.asked).toEqual([]);
    const { root } = await workspace({ "pom.xml": POM() });
    expect((await (await harness(root)).run({ hasDevcontainer: true })).privateInstall?.[0]?.outcome).toBe("refused_devcontainer");
    expect((await (await harness(root)).run({ options: { environment: {} } })).privateInstall?.[0]?.outcome).toBe("refused_not_ec2");
  });

  it("a repository with a Maven and a Python registry of the same company installs both, each with its own token file and container", async () => {
    const { root } = await workspace({ "pom.xml": POM(), "uv.lock": UV_LOCK(ART), "pyproject.toml": "[project]\nname='demo'\n" });
    const h = await harness(root);
    const result = await h.run({ registries: [...mavenRegistries(), ...pypiRegistries()] });
    expect(result.privateInstall?.map((entry) => [entry.manager, entry.outcome]).sort()).toEqual([["maven", "installed"], ["uv", "installed"]]);
    expect(h.runs).toHaveLength(2);
    expect(h.asked).toHaveLength(2);
    expect(await readdir(h.secretsRoot)).toEqual([]);
  });
});
