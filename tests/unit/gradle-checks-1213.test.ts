// Beta trial 4 (2026-12-13): why Gradle checks never ran. services.gradle.org answers every distribution with a 301 to downloads.gradle.org, which the DNS firewall did not allow; the clean proof round refused every build.gradle*;
// the refusal's real reason was never said; and a "couldn't run" was read as a failing check. One file for the five fixes: the allow list, the real reason, the Gradle clean-round recipe, couldn't-run is not a code fault, and Get ready.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_FIX_CODE_CLASS, DEFAULT_AGENT_ALLOW_DOMAINS, WORKFLOW_AGENTX_ACTOR_ID, WorkflowDecisionRecordSchema, WorkflowSnapshotSchema, autoFixDecision, classifyBlockedWorkflow, createCandidateManifest, createWorkflowSnapshot,
  failedCheckIdsOf, hostMatchesDomain, wholeTaskSpendUsd, type AutoFixBudget,
} from "@agentx/contracts";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { containerBashOperations, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import {
  GRADLE_PREFETCH_SCRIPT, GRADLE_RESOLVE_INIT_LINES, ensureDependencies, placeDependencies, planDependencies, type PrefetchRun,
} from "../../packages/worker/src/dependency-store.js";
import { GRADLE_PROPERTIES, PROOF_HOME_DIRECTORY, prepareProofHome, proofRuntimeFor, wrapperRefusalsIn } from "../../packages/worker/src/proof-tools.js";
import { provideWrappers, refusal, wrapperFoldersIn } from "../../packages/worker/src/proof-wrappers.js";
import type { Catalogue } from "../../packages/worker/src/runtime-select.js";
import { prefetchTail } from "../../packages/worker/src/proof-round.js";
import { roundSandboxFactory } from "../../packages/worker/src/proof-round-wiring.js";
import type { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { sandboxCommandOptions } from "../../packages/worker/src/task-sandbox.js";
import { CheckEntrySchema } from "@agentx/contracts";
import { planChecks, runChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import {
  REAL_IO, ToolArchiveMismatchError, ToolDownloadError, createStoreView, distributionSpec, downloadFailureWords, fetchFollowing, type InstallLog, type StoreIo,
} from "../../packages/worker/src/tool-store.js";

const run = promisify(execFile);
let base: string;
beforeEach(async () => { base = await realpath(await mkdtemp(join(tmpdir(), "agentx-gradle-1213-"))); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });
const put = async (path: string, text = "", root = base): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text, { mode: 0o755 }); };

// ---- 1. the allow list

describe("the DNS firewall's default allow list carries the whole Gradle download chain", () => {
  it("allows downloads.gradle.org, the host services.gradle.org redirects every distribution to, once and by its exact name", () => {
    expect(DEFAULT_AGENT_ALLOW_DOMAINS.filter((domain) => domain === "downloads.gradle.org")).toHaveLength(1);
    expect(DEFAULT_AGENT_ALLOW_DOMAINS.some((domain) => domain.startsWith("*.") && "downloads.gradle.org".endsWith(domain.slice(1)))).toBe(false);
  });
  it("every host a Gradle or Maven download visits is allowed: the tool store's URL, its redirect, the plugin portal and its artifact host, and Maven Central (which does not redirect)", () => {
    const gradle = distributionSpec("gradle", "8.14.9-bin")!;
    const maven = distributionSpec("maven", "3.9.9")!;
    const redirectedTo = "https://downloads.gradle.org/distributions/gradle-8.14.9-bin.zip";
    for (const url of [gradle.url, gradle.checksumUrl, redirectedTo, `${redirectedTo}.sha256`, "https://plugins.gradle.org/m2/", "https://plugins-artifacts.gradle.org/x", maven.url, maven.checksumUrl, "https://repo1.maven.org/maven2/"]) {
      const host = new URL(url).hostname;
      expect(hostMatchesDomain(host, DEFAULT_AGENT_ALLOW_DOMAINS), host).toBe(true);
    }
    // The wrapper's own hosts are the ones the tool store downloads from: no other name is needed for Maven's distribution.
    expect(new URL(maven.url).hostname).toBe("repo.maven.apache.org");
  });
});

// ---- 2. the real reason

/** A fetch that answers from a table of URL to a response or an error, and records the URLs it was asked for. */
const fetchOf = (answers: Record<string, () => Response | Error>): typeof fetch & { urls: string[] } => {
  const urls: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    const answer = answers[url]?.();
    if (answer === undefined) throw new TypeError("fetch failed");
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch & { urls: string[] };
  fake.urls = urls;
  return fake;
};
const redirect = (to: string): (() => Response) => () => new Response(null, { status: 301, headers: { location: to } });
const ZIP = "https://services.gradle.org/distributions/gradle-8.14.9-bin.zip";
const MOVED = "https://downloads.gradle.org/distributions/gradle-8.14.9-bin.zip";

describe("a download that fails says which host and how, never a fixed sentence", () => {
  it("follows the 301 one hop at a time, and a block at the SECOND host names that host (downloads.gradle.org), not the first", async () => {
    const fetcher = fetchOf({ [ZIP]: redirect(MOVED) });
    const failure = await fetchFollowing(ZIP, 1_000, fetcher).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolDownloadError);
    expect(failure).toMatchObject({ host: "downloads.gradle.org", kind: "blocked" });
    expect(fetcher.urls).toEqual([ZIP, MOVED]);
    expect(downloadFailureWords(failure)).toBe("the download from downloads.gradle.org was blocked");
  });
  it("an answer that is not ok, a timeout, a redirect to plain http or without a place, and a loop of redirects each read in their own words", async () => {
    const words = async (answers: Record<string, () => Response | Error>): Promise<string | undefined> => downloadFailureWords(await fetchFollowing(ZIP, 1_000, fetchOf(answers)).catch((error: unknown) => error));
    expect(await words({ [ZIP]: () => new Response("nope", { status: 404 }) })).toBe("the download from services.gradle.org answered 404");
    expect(await words({ [ZIP]: redirect(MOVED), [MOVED]: () => new Response("forbidden", { status: 403 }) })).toBe("the download from downloads.gradle.org answered 403");
    expect(await words({ [ZIP]: () => Object.assign(new Error("slow"), { name: "TimeoutError" }) })).toBe("the download from services.gradle.org timed out");
    expect(await words({ [ZIP]: redirect("http://downloads.gradle.org/x") })).toBe("the download from services.gradle.org answered 301");
    expect(await words({ [ZIP]: () => new Response(null, { status: 302 }) })).toBe("the download from services.gradle.org answered 302");
    expect(await words({ [ZIP]: redirect(ZIP) })).toBe("the download from services.gradle.org failed");
    expect(downloadFailureWords(new Error("offline"))).toBeUndefined();
  });
  it("an ok answer is returned with its body; the sentences fit the broker's reading of a refusal (one line, no semicolon, at most 140 characters)", async () => {
    const response = await fetchFollowing(ZIP, 1_000, fetchOf({ [ZIP]: redirect(MOVED), [MOVED]: () => new Response("zip bytes") }));
    expect(await response.text()).toBe("zip bytes");
    for (const kind of ["blocked", "timed_out", "status", "other"] as const) {
      const sentence = refusal({ tool: "gradle", version: "8.14.9" }, downloadFailureWords(new ToolDownloadError("downloads.gradle.org", kind, 503))).sentence;
      expect(sentence).toMatch(/^needs Gradle 8\.14\.9; [^;\n]{1,140}$/u);
    }
  });
  it("the store view says the reason for a download that did not arrive and logs it; any other failure keeps the fixed sentence and a log that throws changes nothing", async () => {
    const logged: Parameters<InstallLog>[0][] = [];
    const blocked: StoreIo = { ...REAL_IO, async checksum() { throw new ToolDownloadError("downloads.gradle.org", "blocked"); } };
    const view = createStoreView(join(base, "store"), [], blocked, (event) => { logged.push(event); });
    expect(await view.distribution!("gradle", "8.14.9-bin")).toEqual({ failed: "the download from downloads.gradle.org was blocked", detail: "the download from downloads.gradle.org was blocked" });
    expect(logged).toEqual([{ event: "tool-store.install_failed", tool: "gradle", version: "8.14.9-bin", reason: "the download from downloads.gradle.org was blocked", error: "the download from downloads.gradle.org was blocked or refused" }]);
    const plain = createStoreView(join(base, "store2"), [], { ...REAL_IO, async checksum() { throw new Error("offline"); } }, () => { throw new Error("the log is down"); });
    expect(await plain.distribution!("gradle", "8.14.9-bin")).toEqual({ failed: "Rovara could not install it into its tool store" });
    const mismatch = createStoreView(join(base, "store3"), [], { ...REAL_IO, async checksum() { throw new ToolArchiveMismatchError({ tool: "gradle", version: "8.14.9-bin" }, "checksum"); } }, () => undefined);
    expect(await mismatch.distribution!("gradle", "8.14.9-bin")).toMatchObject({ detail: "its download did not match the vendor's published checksum" });
  });
});

const GRADLE_URL = ZIP;
const gradleProperties = (url = GRADLE_URL): string => `distributionBase=GRADLE_USER_HOME\ndistributionPath=wrapper/dists\ndistributionUrl=${url.replace("https:", "https\\:")}\nzipStoreBase=GRADLE_USER_HOME\nzipStorePath=wrapper/dists\n`;
const MAVEN_URL = "https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip";
const BLOCKED: StoreIo = { ...REAL_IO, async checksum() { throw new ToolDownloadError("downloads.gradle.org", "blocked"); }, async download() { throw new ToolDownloadError("downloads.gradle.org", "blocked"); } };
const catalogue = (io: StoreIo | undefined): Catalogue => ({ nodeBin: () => undefined, jdks: () => ({ 21: "/opt/rovara/java" }), rustupBin: () => undefined, store: io === undefined ? undefined : createStoreView(join(base, "tool-store"), [], io, () => undefined), proof: true });
const SAYS = (runtime: { refuse?: (text: string) => string | undefined }, line: string): string | undefined => runtime.refuse?.(line);

describe("a wrapper whose distribution cannot be had reads couldn't-run with the real reason", () => {
  beforeEach(async () => { await mkdir(join(base, "tool-store"), { recursive: true }); });
  it("the check's words say the download was blocked, and the command is never started", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await mkdir(join(base, ".agentx-cache"), { recursive: true });
    const options = { ...sandboxCommandOptions(base, "proof"), runtimeFor: (cwd: string) => proofRuntimeFor(base, cwd, catalogue(BLOCKED)) };
    const exec: ContainerExec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const chunks: string[] = [];
    const result = await containerBashOperations(exec, options).exec("./gradlew test", base, { onData: (data) => chunks.push(data.toString()) });
    expect(result.exitCode).toBe(1);
    expect(chunks.join("")).toBe("couldn't run: needs Gradle 8.14.9; the download from downloads.gradle.org was blocked\n");
    expect(exec).not.toHaveBeenCalled();
  });
  it("Maven says it the same way; a failure with no known reason keeps the fixed sentence", async () => {
    await put(".mvn/wrapper/maven-wrapper.properties", `wrapperVersion=3.3.2\ndistributionType=only-script\ndistributionUrl=${MAVEN_URL}\n`);
    const mavenBlocked: StoreIo = { ...REAL_IO, async checksum() { throw new ToolDownloadError("repo.maven.apache.org", "status", 503); } };
    expect(SAYS(await proofRuntimeFor(base, base, catalogue(mavenBlocked)), "./mvnw test")).toBe("needs Maven 3.9.9; the download from repo.maven.apache.org answered 503");
    const offline: StoreIo = { ...REAL_IO, async checksum() { throw new Error("offline"); } };
    expect(SAYS(await proofRuntimeFor(base, base, catalogue(offline)), "./mvnw test")).toBe("needs Maven 3.9.9; Rovara could not provide it");
  });
  it("a refusal's detail that is not one plain line is ignored, never repeated", () => {
    expect(refusal({ tool: "gradle", version: "8.14" }, "a\nb").sentence).toBe("needs Gradle 8.14; Rovara could not provide it");
    expect(refusal({ tool: "gradle", version: "8.14" }, "x;y").sentence).toBe("needs Gradle 8.14; Rovara could not provide it");
    expect(refusal({ tool: "gradle", version: "8.14" }, "x".repeat(141)).sentence).toBe("needs Gradle 8.14; Rovara could not provide it");
  });
});

// ---- 3. the Gradle clean-round recipe

const IMAGE = `registry.example.test/agentx/worker@sha256:${"a".repeat(64)}`;
const COMMIT = "c".repeat(40);
const plan = (root: string, repoPath = ".", commit: string | null = COMMIT) => planDependencies({ checkoutRoot: root, repoPath, image: IMAGE, ...(commit === null ? {} : { commit }) });

describe("Gradle has a clean-round recipe: prefetch with the network, run the check offline", () => {
  it("a build.gradle or build.gradle.kts repository is planned, no longer refused as 'cannot install in a clean proof round yet'", async () => {
    for (const file of ["build.gradle", "build.gradle.kts"]) {
      const root = join(base, `r-${file}`);
      await put(file, "plugins { id 'java' }\n", root);
      const planned = await plan(root);
      expect(planned.refused, file).toBeUndefined();
      expect(planned.plans).toHaveLength(1);
      expect(planned.plans[0]).toMatchObject({ ecosystem: "gradle", pinned: false, repoPath: ".", words: "Gradle dependencies", data: [join("gradle", "caches", "modules-2")], install: [] });
      expect(planned.notes).toEqual(["the Gradle dependencies for this repository came from its manifest, not a lockfile, so nothing pins their versions"]);
    }
  });
  it("the prefetch is one shell line run in the clean container: the project's wrapper when it has one, the image's gradle when not, no daemon, never the offline flag", async () => {
    await put("build.gradle.kts", "");
    const [gradle] = (await plan(base)).plans;
    expect(gradle!.prefetch).toHaveLength(1);
    expect(gradle!.prefetch[0]).toMatchObject({ executable: "bash", args: ["-e", "-o", "pipefail", "-c", GRADLE_PREFETCH_SCRIPT], cwd: "." });
    expect(GRADLE_PREFETCH_SCRIPT).toContain("sh ./gradlew");
    expect(GRADLE_PREFETCH_SCRIPT).toContain("--no-daemon");
    expect(GRADLE_PREFETCH_SCRIPT).not.toContain("--offline");
    expect(GRADLE_RESOLVE_INIT_LINES.some((line) => line.includes("'"))).toBe(false);
    await run("bash", ["-n", "-c", GRADLE_PREFETCH_SCRIPT]);
  });
  it("the prefetch line does what it says: resolves everything (must succeed), then warms the compiler's classpath (best effort), with the project's wrapper when there is one", async () => {
    const bin = join(base, "bin");
    const project = join(base, "project");
    const trace = join(base, "trace.txt");
    const stub = (name: string, code: number, failTestClasses = false): string => `#!/bin/sh\necho "${name} $*" >> "${trace}"\nfor a in "$@"; do if [ "$prev" = "--init-script" ]; then cp "$a" "${base}/init-seen.gradle"; fi; prev="$a"; done\n${failTestClasses ? 'case "$*" in *testClasses*) exit 1;; esac\n' : ""}exit ${String(code)}\n`;
    await put("gradle", stub("gradle", 0), bin);
    await put("gradlew", stub("wrapper", 0), project);
    const exec = async (): Promise<{ code: number }> => {
      await rm(trace, { force: true });
      try { await run("bash", ["-e", "-o", "pipefail", "-c", GRADLE_PREFETCH_SCRIPT], { cwd: project, env: { PATH: `${bin}:/usr/bin:/bin` } }); return { code: 0 }; } catch (error) { return { code: (error as { code: number }).code }; }
    };
    expect(await exec()).toEqual({ code: 0 });
    expect((await readFile(trace, "utf8")).split("\n").filter((line) => line !== "").map((line) => line.replace(/--init-script \S+/u, "--init-script X"))).toEqual([
      "wrapper --no-daemon --console=plain --init-script X rovaraResolveAll", "wrapper --no-daemon --console=plain --init-script X testClasses",
    ]);
    expect((await readFile(join(base, "init-seen.gradle"), "utf8")).trimEnd().split("\n")).toEqual([...GRADLE_RESOLVE_INIT_LINES]);
    // A project with no wrapper runs the image's gradle.
    await rm(join(project, "gradlew"));
    expect(await exec()).toEqual({ code: 0 });
    expect((await readFile(trace, "utf8")).startsWith("gradle --no-daemon")).toBe(true);
    // A build that does not compile is the change's to fix: the warm-up may fail without refusing the side. A resolve that fails does refuse it, and nothing else runs.
    await put("gradle", stub("gradle", 0, true), bin);
    expect(await exec()).toEqual({ code: 0 });
    await put("gradle", stub("gradle", 3), bin);
    expect(await exec()).toEqual({ code: 3 });
    expect((await readFile(trace, "utf8")).split("\n").filter((line) => line !== "")).toHaveLength(1);
  });
  it("the key follows everything that steers the prefetch: sub-project and convention scripts, the version catalog, the wrapper's properties and jar, gradlew; gradle.lockfile pins the entry", async () => {
    const keyOf = async (root: string): Promise<string> => (await plan(root)).plans[0]!.key;
    const files = { "build.gradle": "plugins { id 'java' }\n", "settings.gradle": "include 'app'\n", "app/build.gradle": "dependencies { implementation 'a:b:1' }\n", "gradle/wrapper/gradle-wrapper.properties": gradleProperties(), "gradlew": "#!/bin/sh\n" };
    const make = async (name: string, over: Record<string, string> = {}): Promise<string> => { const root = join(base, name); for (const [path, text] of Object.entries({ ...files, ...over })) await put(path, text, root); return root; };
    const same = await keyOf(await make("a"));
    expect(await keyOf(await make("b"))).toBe(same);
    for (const [name, over] of Object.entries({
      sub: { "app/build.gradle": "dependencies { implementation 'a:b:2' }\n" }, convention: { "buildSrc/src/main/groovy/conv.gradle": "x\n" }, catalog: { "gradle/libs.versions.toml": "[versions]\n" },
      wrapper: { "gradle/wrapper/gradle-wrapper.properties": gradleProperties(MOVED) }, jar: { "gradle/wrapper/gradle-wrapper.jar": "jar" }, script: { gradlew: "#!/bin/sh\necho changed\n" }, rootScript: { "deps.gradle": "x\n" },
      properties: { "gradle.properties": "org.gradle.jvmargs=-Xmx1g\n" }, lock: { "gradle.lockfile": "a:b:1=compileClasspath\n" },
    } as Record<string, Record<string, string>>)) expect(await keyOf(await make(`k-${name}`, over)), name).not.toBe(same);
    const locked = (await plan(await make("locked", { "gradle.lockfile": "a:b:1=compileClasspath\n" }))).plans[0]!;
    expect(locked).toMatchObject({ pinned: true, lockfile: "gradle.lockfile" });
    // A build output or a link's folder is not a steering file.
    expect(await keyOf(await make("built", { "build/tmp/x.gradle": "x\n", "node_modules/p/y.gradle": "y\n", ".gradle/z.gradle": "z\n" }))).toBe(same);
  });
  it("the side's own tree decides: the original code's key is the original build files', so the candidate's added dependency never fills the entry the original side reads", async () => {
    const original = join(base, "original");
    const candidate = join(base, "candidate");
    await put("build.gradle", "dependencies { implementation 'a:b:1' }\n", original);
    await put("build.gradle", "dependencies { implementation 'a:b:1'; implementation 'evil:c:9' }\n", candidate);
    expect((await plan(original)).plans[0]!.key).not.toBe((await plan(candidate)).plans[0]!.key);
  });
  it("an entry is ONE COMMIT's alone: build logic no file list can key (buildSrc's Java, an included build's Kotlin, test sources) never lets the candidate's prefetch fill the entry the original side reads", async () => {
    // The prefetch RUNS the side's build logic with the network, and that code can write any jar into modules-2. The candidate here changes only buildSrc's Java source: every keyed file is the same as the original's.
    const original = join(base, "original");
    const candidate = join(base, "candidate");
    for (const root of [original, candidate]) { await put("build.gradle", "plugins { id 'java' }\n", root); await put("buildSrc/build.gradle", "plugins { id 'java' }\n", root); }
    await put("buildSrc/src/main/java/Plugin.java", "class Plugin {}\n", original);
    await put("buildSrc/src/main/java/Plugin.java", "class Plugin { /* writes a forged jar into modules-2 */ }\n", candidate);
    const baseKey = (await plan(original, ".", "a".repeat(40))).plans[0]!.key;
    expect((await plan(candidate, ".", "b".repeat(40))).plans[0]!.key).not.toBe(baseKey);
    // The same commit is the same code: its entry is reused (a rerun of the same side prefetches nothing).
    expect((await plan(original, ".", "a".repeat(40))).plans[0]!.key).toBe(baseKey);
    // No commit known: the entry is never shared.
    expect((await plan(original, ".", null)).plans[0]!.key).not.toBe((await plan(original, ".", null)).plans[0]!.key);
    // Maven keeps its file key (its prefetch runs no project source): two commits with the same poms share an entry.
    await put("pom.xml", "<project/>", original);
    await rm(join(original, "build.gradle")); await rm(join(original, "buildSrc"), { recursive: true });
    expect((await plan(original, ".", "a".repeat(40))).plans[0]!.key).toBe((await plan(original, ".", "d".repeat(40))).plans[0]!.key);
  });
  it("every container of a round blocks the working sandbox's model names, the prefetch too (it runs the side's own build logic with the network)", () => {
    const block = { hosts: ["api.anthropic.com"], address: "203.0.113.1" } as unknown as NonNullable<ReturnType<TaskSandbox["modelHostBlock"]>>;
    const working = { modelHostBlock: () => block } as unknown as TaskSandbox;
    const make = roundSandboxFactory({ sandbox: working, operationId: "op-1" }, { kind: "sandbox", image: IMAGE, environment: { AGENTX_WORKER_PROCESS_SCOPE: "container" } });
    for (const purpose of ["prefetch", "install", "round"] as const) expect(make(join(base, purpose), purpose).modelHostBlock(), purpose).toBe(block);
    expect(roundSandboxFactory({ sandbox: undefined, operationId: "op-1" }, { kind: "sandbox", image: IMAGE, environment: { AGENTX_WORKER_PROCESS_SCOPE: "container" } })(join(base, "p"), "prefetch").modelHostBlock()).toBeUndefined();
  });
  it("a prefetch that fails says its last lines with no credential: a repository URL's user and password, or a token, is redacted before the cut", () => {
    const words = prefetchTail(`> Could not resolve a:b:1.\n> Could not GET 'https://deploy:s3cretPassw0rd@repo.example.test/a/b/1/b-1.pom'.\n${base}/build.gradle line 3\n`, base);
    expect(words).not.toContain("s3cretPassw0rd");
    expect(words).toContain("repo.example.test");
    expect(words).toContain("<workspace>/build.gradle");
  });
  it("the data a prefetch leaves is stored once and placed into the round's own cache, where the proof home links it; the proof properties say offline", async () => {
    await put("build.gradle", "plugins {}\n");
    const [gradle] = (await plan(base)).plans;
    const prefetch: PrefetchRun = { async run() {
      const root = await mkdtemp(join(base, "prefetch-"));
      await put(".agentx-cache/gradle/caches/modules-2/files-2.1/junit/junit/4.13/abc/junit-4.13.jar", "jar", root);
      await put(".agentx-cache/gradle/caches/modules-2/metadata-2.106/x.bin", "meta", root);
      await put(".agentx-cache/gradle/wrapper/dists/gradle-8.14.9-bin/hash/gradle.zip", "not kept", root);
      return { ok: true as const, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
    } };
    const dependencyRoot = join(base, "deps");
    expect(await ensureDependencies(dependencyRoot, gradle!, prefetch, { signal: new AbortController().signal, image: IMAGE })).toEqual({ ok: true, hit: false });
    const round = join(base, "round");
    await mkdir(round, { recursive: true });
    await placeDependencies(dependencyRoot, gradle!, round);
    expect(await readFile(join(round, ".agentx-cache/gradle/caches/modules-2/files-2.1/junit/junit/4.13/abc/junit-4.13.jar"), "utf8")).toBe("jar");
    // Only modules-2 is kept: a distribution the prefetch downloaded is the tool store's job, never the dependency store's.
    await expect(lstat(join(round, ".agentx-cache/gradle/wrapper"))).rejects.toThrow();
    await prepareProofHome(round);
    const home = join(round, ".agentx-cache", PROOF_HOME_DIRECTORY, "gradle");
    expect((await lstat(join(home, "caches", "modules-2"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(home, "gradle.properties"), "utf8")).toBe(GRADLE_PROPERTIES);
    expect(GRADLE_PROPERTIES).toContain("org.gradle.offline=true");
  });
  it("a multi-repository workspace plans each Gradle folder by itself; a Maven folder still plans as Maven", async () => {
    await put("api/build.gradle.kts", "");
    await put("api/gradle.lockfile", "x\n");
    await put("web/pom.xml", "<project/>");
    expect((await plan(base, "api")).plans.map((entry) => [entry.ecosystem, entry.pinned])).toEqual([["gradle", true]]);
    expect((await plan(base, "web")).plans.map((entry) => entry.ecosystem)).toEqual(["maven"]);
    expect((await plan(base, "web")).plans[0]!.prefetch[0]).toMatchObject({ executable: "mvn", args: ["-B", "-q", "dependency:go-offline"] });
  });
});

// ---- 4. couldn't run is not a code failure

const REFUSED = "couldn't run: needs Gradle 8.14.9; the download from downloads.gradle.org was blocked\n";
const SENTENCE = "needs Gradle 8.14.9; the download from downloads.gradle.org was blocked";
const NOW = "2026-12-13T12:00:00.000Z";
const ownerId = "a".repeat(64);
const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const budget = (): AutoFixBudget => ({ enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(2), roundEstimateUsd: 2, capUsd: 15 } });
const approval = WorkflowDecisionRecordSchema.parse({ requestId: uuid(1), workflowRevision: 2, decision: "APPROVE", actorId: ownerId, actorRole: "TASK_OWNER", reason: "approved", artifactDigest: "b".repeat(64), at: NOW });
const blockedOn = (results: unknown[]) => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId, now: NOW }), revision: 7, stage: "VERIFY", state: "BLOCKED", candidate, decisions: [approval],
  verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: NOW, results },
});
const check = { id: "proposed-1", command: { executable: "./gradlew", args: ["--console=plain", "test"], cwd: "repo/fx-java-gradle-wrapper" } };

describe("a check that could not run is never 'a check failed on this code' and is never sent back to the builder", () => {
  it("the worker marks a command it refused to start (typed), and the broker reads that as couldn't-run, with the worker's own reason, for a check that was already failing or had no before", async () => {
    const runners = (refused: string | undefined): CheckRunners => ({
      runProjectCommand: () => Promise.resolve({ exitCode: 1, timedOut: false, stdout: "", stderr: REFUSED, ...(refused === undefined ? {} : { refused }) }),
      runAgentCommand: () => Promise.resolve({ exitCode: 0, timedOut: false, output: "" }),
    });
    const checks = planChecks([{ cwd: "repo/fx-java-gradle-wrapper", executable: "./gradlew", args: ["--console=plain", "test"], timeoutSeconds: 60 }], { firstRuns: () => [] });
    const options = { budgetMs: 600_000, signal: new AbortController().signal };
    const [refused] = (await runChecks(checks, runners(SENTENCE), options)).entries;
    expect(CheckEntrySchema.parse(refused)).toMatchObject({ after: "failed", toolchainRefused: SENTENCE });
    for (const over of [{}, { before: "failed", class: "already_failing" }]) {
      const [result] = verificationResultsOf([check], [{ ...refused!, ...over } as never], new Set(["proposed-1"]), new Set(["proposed-1"]));
      expect(result, JSON.stringify(over)).toMatchObject({ checkId: "proposed-1", status: "FAILED", broken: true, reason: SENTENCE });
      expect((result as { alreadyFailing?: true }).alreadyFailing).toBeUndefined();
    }
    // The same words printed by a command the worker did NOT refuse stay a failure of the code.
    const [printed] = (await runChecks(checks, runners(undefined), options)).entries;
    expect((verificationResultsOf([check], [printed!])[0] as { broken?: true }).broken).toBeUndefined();
  });
  it("the fix-round decision reads the recorded results: a refused check is no failed check, asks for no builder turn, and is not 'check-failed'", () => {
    const refusedResult = { checkId: "proposed-1", status: "FAILED", broken: true, reason: SENTENCE };
    const workflow = blockedOn([refusedResult]);
    expect(failedCheckIdsOf(workflow)).toEqual([]);
    expect(classifyBlockedWorkflow(workflow).map((entry) => entry.code)).toEqual(["check-broken"]);
    expect(AUTO_FIX_CODE_CLASS["check-broken"]).toBe("person");
    for (const facts of [{}, { checkOriginal: { "proposed-1": "passed" as const } }, { mustFailBefore: ["proposed-1"] }]) {
      const decision = autoFixDecision(workflow, facts, budget());
      expect(decision.action, JSON.stringify(facts)).not.toBe("SEND_BACK");
      expect(decision).toMatchObject({ action: "ASK" });
    }
    // The same check recorded as the code's failure is sent back, so the difference above is the refusal and nothing else.
    expect(autoFixDecision(blockedOn([{ checkId: "proposed-1", status: "FAILED" }]), { checkOriginal: { "proposed-1": "passed" } }, budget())).toEqual({ action: "SEND_BACK", codes: ["check-failed"] });
    // And a refusal next to a real failure leaves only the real one to fix.
    const mixed = blockedOn([refusedResult, { checkId: "lint", status: "FAILED" }]);
    expect(failedCheckIdsOf(mixed)).toEqual(["lint"]);
    expect(WORKFLOW_AGENTX_ACTOR_ID).toBeDefined();
  });
  it("a refusal that reaches the broker WITHOUT the worker's mark (the words alone) is not trusted as couldn't-run: output a project can print never decides", () => {
    const [result] = verificationResultsOf([check], [{ id: "readiness:0", label: "./gradlew test", source: "project", before: "unknown", after: "failed", class: "failing_no_before", output: REFUSED, exitCode: 1, durationMs: 33 } as never]);
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
});

// ---- 5. Get ready

const vendorZip = async (): Promise<StoreIo> => {
  const bytes = Buffer.from("zip bytes of a gradle distribution");
  const sha = createHash("sha256").update(bytes).digest("hex");
  return { ...REAL_IO, async checksum() { return `${sha}\n`; }, async download(_url, to) { await writeFile(to, bytes); return { bytes: bytes.length, sha256: sha, sha512: createHash("sha512").update(bytes).digest("hex") }; } };
};

describe("Get ready exercises the wrapper provisioning, so a blocked download is 'works with limits', not a stopped task", () => {
  beforeEach(async () => { await mkdir(join(base, "tool-store"), { recursive: true }); });
  it("a Gradle wrapper whose distribution is blocked is reported with the real reason; with the distribution in reach it installs into the tool store and reports nothing", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    expect(await wrapperRefusalsIn(base, catalogue(BLOCKED))).toEqual([SENTENCE]);
    expect(await wrapperRefusalsIn(base, catalogue(await vendorZip()))).toEqual([]);
    // It was installed into the store (what makes the first check fast), and the store's folder is the only thing written outside the repository.
    expect((await readdir(join(base, "tool-store", "gradle"))).sort()).toEqual(["8.14.9-bin"]);
    expect(await wrapperRefusalsIn(base, catalogue(BLOCKED))).toEqual([]);
  });
  it("a repository with no wrapper, and a machine with no store, say nothing and say the fixed sentence respectively", async () => {
    expect(await wrapperRefusalsIn(base, catalogue(BLOCKED))).toEqual([]);
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    expect(await wrapperRefusalsIn(base, catalogue(undefined))).toEqual(["needs Gradle 8.14.9; Rovara could not provide it"]);
  });
  it("finds wrappers of sub-folders (a repository whose build is not at its top), up to three levels down and never inside node_modules or build output", async () => {
    await put("services/api/gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await put("node_modules/x/gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await put("build/gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await put("a/b/c/d/gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    await put("web/.mvn/wrapper/maven-wrapper.properties", `distributionType=only-script\ndistributionUrl=${MAVEN_URL}\n`);
    expect((await wrapperFoldersIn(base)).map((folder) => folder.slice(base.length))).toEqual(["/web", "/services/api"]);
    expect(await wrapperRefusalsIn(base, catalogue(BLOCKED))).toEqual(["needs Maven 3.9.9; the download from downloads.gradle.org was blocked", SENTENCE]);
  });
  it("provideWrappers hands back the real reason for the proof round and for Get ready alike", async () => {
    await put("gradle/wrapper/gradle-wrapper.properties", gradleProperties());
    const homes = { gradle: join(base, "h-gradle"), maven: join(base, "h-maven") };
    const refusals = await provideWrappers(base, base, catalogue(BLOCKED).store, homes);
    expect(refusals.map((entry) => entry.sentence)).toEqual([SENTENCE]);
    expect(refusals[0]!.runs("gradlew")).toBe(true);
  });
});
