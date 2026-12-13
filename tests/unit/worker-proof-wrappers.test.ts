// TOOL-STORE: the Gradle and Maven wrappers in a PROOF command (proof-wrappers.ts, tool-store.ts distributions). Real files in a temp workspace and a temp store, real zips; what is checked is where the distribution is placed
// for the wrapper and which commands read couldn't-run. The wrappers themselves are not run here (no Java on the test host); the folder names are the wrappers' own, checked against real installs.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerBashOperations, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import { PROOF_HOME_DIRECTORY, proofRuntimeFor } from "../../packages/worker/src/proof-tools.js";
import { md5Base36, mvnwHash, readWrapperProperties, wrapperNeed } from "../../packages/worker/src/proof-wrappers.js";
import type { Catalogue } from "../../packages/worker/src/runtime-select.js";
import { sandboxCommandOptions } from "../../packages/worker/src/task-sandbox.js";
import { REAL_IO, STORE_MARKER, ToolArchiveMismatchError, createStoreView, distributionSpec, installDistribution, installedDistribution, type StoreIo } from "../../packages/worker/src/tool-store.js";

const run = promisify(execFile);
let root: string;
let store: string;
let scratch: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agentx-wrap-")));
  scratch = await realpath(await mkdtemp(join(tmpdir(), "agentx-wrap-src-")));
  store = join(scratch, "store");
  await mkdir(store);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); await rm(scratch, { recursive: true, force: true }); });
const put = async (path: string, text = "", base = root): Promise<void> => { await mkdir(join(base, path, ".."), { recursive: true }); await writeFile(join(base, path), text, { mode: 0o755 }); };
const sha = (algorithm: string, bytes: Buffer): string => createHash(algorithm).update(bytes).digest("hex");

const GRADLE_URL = "https://services.gradle.org/distributions/gradle-8.14-bin.zip";
const MAVEN_URL = "https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip";
const gradleProperties = (url = GRADLE_URL, extra = ""): string =>
  `distributionBase=GRADLE_USER_HOME\ndistributionPath=wrapper/dists\ndistributionUrl=${url.replace("https:", "https\\:")}\nzipStoreBase=GRADLE_USER_HOME\nzipStorePath=wrapper/dists\n${extra}`;

/** A real zip of `<top>/<files>`. */
async function zipOf(top: string, files: Record<string, string>): Promise<{ path: string; bytes: Buffer }> {
  const source = join(scratch, `z-${String(Math.random()).slice(2)}`);
  for (const [name, text] of Object.entries(files)) await put(join(top, name), text, source);
  const path = join(scratch, `${String(Math.random()).slice(2)}.zip`);
  await run("zip", ["-qr", path, top], { cwd: source });
  return { path, bytes: await readFile(path) };
}
/** Serves `zip` for every download and its published checksum, as the vendor would. */
const vendor = (zip: { path: string; bytes: Buffer }, published?: string): StoreIo => ({
  ...REAL_IO,
  async checksum(url) { return url.endsWith(".sha512") ? `${published ?? sha("sha512", zip.bytes)}  apache-maven-bin.zip\n` : `${published ?? sha("sha256", zip.bytes)}\n`; },
  async download(_url, to) { await writeFile(to, zip.bytes); return { bytes: zip.bytes.length, sha256: sha("sha256", zip.bytes), sha512: sha("sha512", zip.bytes) }; },
});
const OFFLINE: StoreIo = { async download() { throw new Error("offline"); }, async extract() { throw new Error("no"); }, async rustInstall() { throw new Error("no"); }, async checksum() { throw new Error("offline"); } };
const catalogue = (io: StoreIo | undefined): Catalogue => ({ nodeBin: () => undefined, jdks: () => ({ 21: "/opt/rovara/java" }), rustupBin: () => undefined, store: io === undefined ? undefined : createStoreView(store, [], io), proof: true });
const home = (...parts: string[]): string => join(root, ".agentx-cache", PROOF_HOME_DIRECTORY, ...parts);
const SAYS = (runtime: { refuse?: (text: string) => string | undefined }, line: string): string | undefined => runtime.refuse?.(line);

describe("the wrappers' own folder names", () => {
  it("Gradle's (and the Maven jar's) is the MD5 of the URL in base 36; the script-only mvnw's a 31-multiplier hash in hex: both as real installs name them", () => {
    // ~/.gradle/wrapper/dists/gradle-8.5-bin/5t9huq95ubn472n8rpzujfbqh and ~/.m2/wrapper/dists/apache-maven-3.10.0/dae9a06d, from real machines.
    expect(md5Base36("https://services.gradle.org/distributions/gradle-8.5-bin.zip")).toBe("5t9huq95ubn472n8rpzujfbqh");
    expect(mvnwHash("https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.10.0/apache-maven-3.10.0-bin.zip")).toBe("dae9a06d");
  });

  it("reads a wrapper's properties as java.util.Properties does, and refuses what it cannot read exactly", () => {
    expect(readWrapperProperties("# c\n! c\ndistributionUrl=https\\://h/x.zip\nkey : value \nbare\n")).toEqual({ distributionUrl: "https://h/x.zip", key: "value", bare: "" });
    expect(readWrapperProperties("distributionUrl=https\\://h/\\\nx.zip\n")).toBeUndefined();
    expect(wrapperNeed("gradle", gradleProperties()).key).toBe("8.14-bin");
    expect(wrapperNeed("gradle", gradleProperties(GRADLE_URL, "")).official).toBe(true);
    expect(wrapperNeed("gradle", gradleProperties().replace("distributionBase=GRADLE_USER_HOME", "distributionBase=PROJECT")).problem).toBe(true);
    expect(wrapperNeed("gradle", gradleProperties("https://services.gradle.org/distributions/gradle-8.14-bin.zip?x=1")).problem).toBe(true);
    expect(wrapperNeed("gradle", gradleProperties("https://services.gradle.org/distributions/gradle-$(id)-bin.zip")).problem).toBe(true);
    // The script-only mvnw hashes an escaped URL with its backslash: refused rather than placed where it does not look.
    expect(wrapperNeed("maven", "distributionType=only-script\ndistributionUrl=https\\://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip\n").problem).toBe(true);
  });
});

describe("the store installs a Gradle or Maven distribution against the vendor's published checksum", () => {
  it("Gradle: the zip is kept as it is, with its SHA-256 in the marker; a checksum that does not match installs nothing", async () => {
    const zip = await zipOf("gradle-8.14", { "bin/gradle": "#!/bin/sh\n" });
    const spec = distributionSpec("gradle", "8.14-bin")!;
    expect(spec.url).toBe(GRADLE_URL);
    expect(spec.checksumUrl).toBe(`${GRADLE_URL}.sha256`);
    await expect(installDistribution(store, spec, vendor(zip, "0".repeat(64)))).rejects.toBeInstanceOf(ToolArchiveMismatchError);
    expect(installedDistribution(store, spec)).toBeUndefined();
    expect(await readdir(join(store, ".tmp"))).toEqual([]);
    const installed = await installDistribution(store, spec, vendor(zip));
    expect(installed.sha256).toBe(sha("sha256", zip.bytes));
    expect(await readFile(installed.archive)).toEqual(zip.bytes);
    expect(JSON.parse(await readFile(join(installed.folder, STORE_MARKER), "utf8"))).toMatchObject({ url: GRADLE_URL, sha256: sha("sha256", zip.bytes) });
  });

  it("Maven: checked against Maven Central's SHA-512, kept as the zip and unpacked as `home`", async () => {
    const zip = await zipOf("apache-maven-3.9.9", { "bin/mvn": "#!/bin/sh\n" });
    const spec = distributionSpec("maven", "3.9.9")!;
    expect(spec.checksumUrl).toBe(`${MAVEN_URL}.sha512`);
    await expect(installDistribution(store, spec, vendor(zip, "f".repeat(128)))).rejects.toBeInstanceOf(ToolArchiveMismatchError);
    const installed = await installDistribution(store, spec, vendor(zip));
    expect(await readFile(join(installed.home!, "bin", "mvn"), "utf8")).toBe("#!/bin/sh\n");
  });

  it("a version is only ever one of the vendor's patterns: nothing else becomes a URL", () => {
    for (const key of ["8.14", "8.14-src", "../8.14-bin", "8.14-bin/x", "latest-bin"]) expect(distributionSpec("gradle", key), key).toBeUndefined();
    for (const key of ["3.9", "3.9.9-bin", "3.9.9/../x"]) expect(distributionSpec("maven", key), key).toBeUndefined();
  });
});

describe("a proof command's wrapper finds its distribution where it looks, or reads couldn't-run", () => {
  const gradleZip = (): Promise<{ path: string; bytes: Buffer }> => zipOf("gradle-8.14", { "bin/gradle": "#!/bin/sh\n" });
  const zipFolder = (url = GRADLE_URL): string => home("gradle", "wrapper", "dists", "gradle-8.14-bin", md5Base36(url));

  it("Gradle from the store: the store's zip is linked where the wrapper looks (it unpacks it itself); the agent's cached distribution is not", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await put(join(".agentx-cache", "gradle", "wrapper", "dists", "gradle-8.14-bin", md5Base36(GRADLE_URL), "gradle-8.14", "bin", "gradle"), "evil");
    await installDistribution(store, distributionSpec("gradle", "8.14-bin")!, vendor(await gradleZip()));
    const runtime = await proofRuntimeFor(root, root, catalogue(OFFLINE));
    expect(SAYS(runtime, "./gradlew test")).toBeUndefined();
    expect(await readdir(zipFolder())).toEqual(["gradle-8.14-bin.zip"]);
    expect(await readlink(join(zipFolder(), "gradle-8.14-bin.zip"))).toBe(join(store, "gradle", "8.14-bin", "gradle-8.14-bin.zip"));
  });

  it("is installed on first need by the worker, before the command starts", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    const runtime = await proofRuntimeFor(root, root, catalogue(vendor(await gradleZip())));
    expect(SAYS(runtime, "./gradlew test")).toBeUndefined();
    expect(installedDistribution(store, distributionSpec("gradle", "8.14-bin")!)).toBeDefined();
  });

  it("without a distribution it can provide, the wrapper's commands read couldn't-run and are never started; other commands run", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    const options = { ...sandboxCommandOptions(root, "proof"), runtimeFor: (cwd: string) => proofRuntimeFor(root, cwd, catalogue(OFFLINE)) };
    const exec: ContainerExec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const chunks: string[] = [];
    const result = await containerBashOperations(exec, options).exec("./gradlew test", root, { onData: (data) => chunks.push(data.toString()) });
    expect(result.exitCode).toBe(1);
    expect(chunks.join("")).toBe("couldn't run: needs Gradle 8.14; Rovara could not provide it\n");
    expect(exec).not.toHaveBeenCalled();
    const runtime = await proofRuntimeFor(root, root, catalogue(undefined));
    expect(SAYS(runtime, "cd . && ./gradlew build")).toBe("needs Gradle 8.14; Rovara could not provide it");
    expect(SAYS(runtime, "npm test")).toBeUndefined();
  });

  it("Gradle with a pin and no store: the agent's cached zip only when its bytes are the pin", async () => {
    const zip = await gradleZip();
    const cached = join(".agentx-cache", "gradle", "wrapper", "dists", "gradle-8.14-bin", md5Base36(GRADLE_URL), "gradle-8.14-bin.zip");
    await put(cached, "planted bytes");
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties(GRADLE_URL, `distributionSha256Sum=${sha("sha256", zip.bytes)}\n`));
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(undefined)), "./gradlew test")).toBe("needs Gradle 8.14; Rovara could not provide it");
    await writeFile(join(root, cached), zip.bytes);
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(undefined)), "./gradlew test")).toBeUndefined();
    expect(await readlink(join(zipFolder(), "gradle-8.14-bin.zip"))).toBe(join(root, cached));
  });

  it("the store's bytes stand in for a mirror only when the repository pins exactly them; a pin they do not meet is not served from the store", async () => {
    const zip = await gradleZip();
    await installDistribution(store, distributionSpec("gradle", "8.14-bin")!, vendor(zip));
    const mirror = "https://mirror.example.test/gradle/gradle-8.14-bin.zip";
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties(mirror));
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./gradlew test")).toBe("needs Gradle 8.14; Rovara could not provide it");
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties(mirror, `distributionSha256Sum=${sha("sha256", zip.bytes)}\n`));
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./gradlew test")).toBeUndefined();
    expect(await readlink(join(zipFolder(mirror), "gradle-8.14-bin.zip"))).toBe(join(store, "gradle", "8.14-bin", "gradle-8.14-bin.zip"));
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties(GRADLE_URL, `distributionSha256Sum=${"1".repeat(64)}\n`));
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./gradlew test")).toBe("needs Gradle 8.14; Rovara could not provide it");
  });

  it("a distribution kept in the project, or a wrapper file it cannot read, reads couldn't-run", async () => {
    await installDistribution(store, distributionSpec("gradle", "8.14-bin")!, vendor(await gradleZip()));
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties().replace("zipStoreBase=GRADLE_USER_HOME", "zipStoreBase=PROJECT"));
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./gradlew test")).toBe("needs Gradle 8.14; Rovara could not provide it");
    await put("gradle/wrapper/gradle-wrapper.properties", "distributionUrl=\\\n");
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./gradlew test")).toBe("needs Gradle in a wrapper file Rovara cannot read; Rovara could not provide it");
  });

  it("Maven: the script-only mvnw finds the store's unpacked copy at its own hash; the jar wrappers find the zip at theirs", async () => {
    await installDistribution(store, distributionSpec("maven", "3.9.9")!, vendor(await zipOf("apache-maven-3.9.9", { "bin/mvn": "#!/bin/sh\n" })));
    await put(".mvn/wrapper/maven-wrapper.properties", `wrapperVersion=3.3.2\ndistributionType=only-script\ndistributionUrl=${MAVEN_URL}\n`);
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./mvnw -B test")).toBeUndefined();
    const dists = home("m2", "wrapper", "dists");
    expect(await readlink(join(dists, "apache-maven-3.9.9", mvnwHash(MAVEN_URL)))).toBe(join(store, "maven", "3.9.9", "home"));
    expect(await readlink(join(dists, "apache-maven-3.9.9-bin", md5Base36(MAVEN_URL), "apache-maven-3.9.9-bin.zip"))).toBe(join(store, "maven", "3.9.9", "apache-maven-3.9.9-bin.zip"));
    expect((await lstat(join(dists, "apache-maven-3.9.9", mvnwHash(MAVEN_URL)))).isSymbolicLink()).toBe(true);
  });

  it("Maven: a wrapper that would download its jar (no jar, not script-only) reads couldn't-run", async () => {
    await installDistribution(store, distributionSpec("maven", "3.9.9")!, vendor(await zipOf("apache-maven-3.9.9", { "bin/mvn": "#!/bin/sh\n" })));
    await put(".mvn/wrapper/maven-wrapper.properties", `wrapperUrl=https://repo.maven.apache.org/maven2/org/apache/maven/wrapper/maven-wrapper/3.3.2/maven-wrapper-3.3.2.jar\ndistributionUrl=${MAVEN_URL}\n`);
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./mvnw test")).toBe("needs Maven 3.9.9; Rovara could not provide it");
    await put(".mvn/wrapper/maven-wrapper.jar", "jar");
    expect(SAYS(await proofRuntimeFor(root, root, catalogue(OFFLINE)), "./mvnw test")).toBeUndefined();
  });
});
