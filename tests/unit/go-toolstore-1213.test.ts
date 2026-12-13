// Beta trial 4 (2026-12-13): the X9 fixture's go.mod says `go 1.27.5`, the image has Go 1.26.12 and a sealed round has no network for GOTOOLCHAIN downloads. The tool store now installs the exact Go release a go.mod names from go.dev's own
// release list (checked against the SHA-256 it publishes), puts it first on PATH with GOTOOLCHAIN=local for the agent's shell, the checks and the clean proof round, and Get ready provides it and says so. Every piece is here:
// the allow list, the release list and the checksum, the install and its real failure reasons, the selector, and Get ready.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_ALLOW_DOMAINS, hostMatchesDomain } from "@agentx/contracts";
import { DEFAULT_GO } from "../../packages/worker/src/runtime-go.js";
import { machineCatalogue, runtimeFor, toolchainRefusalsIn, toolchainUsedIn, type Catalogue } from "../../packages/worker/src/runtime-select.js";
import { proofRuntimeFor } from "../../packages/worker/src/proof-tools.js";
import { REAL_IO, ToolDownloadError, ToolArchiveMismatchError, type InstallLog, type StoreIo } from "../../packages/worker/src/tool-store.js";
import {
  GO_RELEASE_LIST_URL, GoReleaseUnknownError, exactGoVersion, goArchiveUrl, goFailureWords, goReleaseIn, goStoreView, installGo, installedGo,
} from "../../packages/worker/src/tool-store-go.js";

const run = promisify(execFile);
let base: string;
let store: string;
let work: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-go-1213-")));
  store = join(base, "tool-store");
  work = join(base, "workspace");
  await mkdir(store, { recursive: true });
  await mkdir(work, { recursive: true });
});
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(base, { recursive: true, force: true }); });
const put = async (path: string, text: string): Promise<void> => { await mkdir(join(work, path, ".."), { recursive: true }); await writeFile(join(work, path), text); };

/** A real Go archive (`go/bin/go`, `go/VERSION`) as `tar -czf` makes it, with the size and SHA-256 go.dev would publish for it. */
async function goArchive(version: string): Promise<{ path: string; bytes: number; sha256: string }> {
  const source = join(base, `src-${version}`);
  await mkdir(join(source, "go", "bin"), { recursive: true });
  await writeFile(join(source, "go", "bin", "go"), `#!/bin/sh\necho go version go${version} linux/amd64\n`, { mode: 0o755 });
  await writeFile(join(source, "go", "VERSION"), `go${version}\n`);
  const path = join(base, `go${version}.linux-amd64.tar.gz`);
  await run("tar", ["-czf", path, "-C", source, "go"]);
  const bytes = await readFile(path);
  return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
const listOf = (...releases: Array<{ version: string; sha256: string; bytes: number; stable?: boolean; os?: string; arch?: string; kind?: string; filename?: string }>): string => JSON.stringify(releases.map((release) => ({
  version: `go${release.version}`, stable: release.stable ?? true,
  files: [
    { filename: `go${release.version}.src.tar.gz`, os: "", arch: "", version: `go${release.version}`, sha256: "0".repeat(64), size: 30_000_000, kind: "source" },
    { filename: release.filename ?? `go${release.version}.linux-amd64.tar.gz`, os: release.os ?? "linux", arch: release.arch ?? "amd64", version: `go${release.version}`, sha256: release.sha256, size: release.bytes, kind: release.kind ?? "archive" },
  ],
})));
/** An io that serves one list and the archives it is given, as go.dev would, and records what it was asked for. */
function serving(listText: string, archives: Record<string, { path: string; bytes: number; sha256: string }>, overrides: Partial<StoreIo> = {}): StoreIo & { asked: string[] } {
  const asked: string[] = [];
  return {
    ...REAL_IO, asked,
    async text(url) { asked.push(url); return listText; },
    async download(url, to) {
      asked.push(url);
      const archive = archives[url];
      if (archive === undefined) throw new Error("not served");
      const bytes = await readFile(archive.path);
      await writeFile(to, bytes);
      return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    },
    ...overrides,
  };
}
const GO_1275 = "1.27.5";

// ---- 1. the allow list (the foundation's DNS firewall)

describe("the DNS firewall's default allow list carries the Go download chain", () => {
  it("allows go.dev (the release list, and the 302 an archive download answers with) and dl.google.com (the archive), each once, by exact name, with no wildcard over Google", () => {
    for (const host of ["go.dev", "dl.google.com"]) {
      expect(DEFAULT_AGENT_ALLOW_DOMAINS.filter((domain) => domain === host), host).toHaveLength(1);
      expect(hostMatchesDomain(host, DEFAULT_AGENT_ALLOW_DOMAINS), host).toBe(true);
    }
    expect(DEFAULT_AGENT_ALLOW_DOMAINS.some((domain) => domain.startsWith("*.") && ("go.dev".endsWith(domain.slice(1)) || "dl.google.com".endsWith(domain.slice(1))))).toBe(false);
    // go.dev/dl answers a download with `302 location: https://dl.google.com/go/<file>` (checked with curl, 2026-12-13), and proxy.golang.org and sum.golang.org (the modules) were already on the list.
    expect(hostMatchesDomain("proxy.golang.org", DEFAULT_AGENT_ALLOW_DOMAINS)).toBe(true);
    expect(new URL(GO_RELEASE_LIST_URL).hostname).toBe("go.dev");
    expect(new URL(goArchiveUrl(GO_1275)).hostname).toBe("go.dev");
    expect(goArchiveUrl(GO_1275)).toBe("https://go.dev/dl/go1.27.5.linux-amd64.tar.gz");
  });
});

// ---- 2. the version, the release list and its checksum

describe("which release a go.mod means, and what go.dev publishes for it", () => {
  it("is exact: a full version is itself, a language version is its first release, anything else is not read", () => {
    expect(exactGoVersion("1.27.5")).toBe("1.27.5");
    expect(exactGoVersion(" 1.27 ")).toBe("1.27.0");
    expect(exactGoVersion("1.27.0")).toBe("1.27.0");
    for (const bad of ["", "1", "latest", "1.27rc1", "1.27.5-beta", "1.27.5/../x", "go1.27.5", "1.2.3.4", "../1.27.5"]) expect(exactGoVersion(bad), bad).toBeUndefined();
  });

  it("takes the SHA-256 and the size of the linux-amd64 archive of that exact release, from the list", () => {
    const sha = "a".repeat(64);
    expect(goReleaseIn(listOf({ version: "1.27.4", sha256: "b".repeat(64), bytes: 9 }, { version: GO_1275, sha256: sha, bytes: 70_771_336 }), GO_1275)).toEqual({ version: GO_1275, sha256: sha, bytes: 70_771_336 });
  });

  it("does not take a release that is not stable, another platform or file kind, an archive with another name, a short checksum or an absurd size", () => {
    const sha = "a".repeat(64);
    const one = { version: GO_1275, sha256: sha, bytes: 70_000_000 };
    expect(goReleaseIn(listOf({ ...one, stable: false }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, os: "darwin" }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, arch: "arm64" }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, kind: "installer" }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, filename: "go1.27.5.linux-amd64.tar.gz.evil" }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, sha256: "abc" }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, sha256: "A".repeat(64) }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf({ ...one, bytes: 5 << 30 }), GO_1275)).toBeUndefined();
    expect(goReleaseIn(listOf(one), "1.27.6")).toBeUndefined();
  });

  it("a list that is not JSON or not a list is an error, never a release", () => {
    expect(() => goReleaseIn("<html>", GO_1275)).toThrow(/not JSON/u);
    expect(() => goReleaseIn("{}", GO_1275)).toThrow(/not a list/u);
  });
});

// ---- 3. the install

describe("installGo: the archive is kept only when it is the one go.dev's list names", () => {
  it("downloads the exact archive from go.dev, installs it as <store>/go/<version> with a marker, and a second ask is answered from the store", async () => {
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    const folder = await installGo(store, GO_1275, io);
    expect(folder).toBe(join(store, "go", GO_1275));
    expect(io.asked).toEqual([GO_RELEASE_LIST_URL, "https://go.dev/dl/go1.27.5.linux-amd64.tar.gz"]);
    expect(installedGo(store, GO_1275)).toBe(folder);
    expect((await stat(join(folder, "bin", "go"))).isFile()).toBe(true);
    expect(JSON.parse(await readFile(join(folder, ".rovara-tool.json"), "utf8"))).toEqual({ tool: "go", version: GO_1275, release: "go1.27.5", url: goArchiveUrl(GO_1275), sha256: archive.sha256 });
    // Read-only for everyone but the worker, and nothing left in the scratch folder.
    expect((await stat(join(folder, "bin", "go"))).mode & 0o022).toBe(0);
    expect(await readdir(join(store, ".tmp"))).toEqual([]);
    expect(await installGo(store, GO_1275, io)).toBe(folder);
    expect(io.asked).toHaveLength(2);
  });

  it("two asks at once make one install", async () => {
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    const [first, second] = await Promise.all([installGo(store, GO_1275, io), installGo(store, GO_1275, io)]);
    expect(first).toBe(second);
    expect(io.asked.filter((url) => url === GO_RELEASE_LIST_URL)).toHaveLength(1);
  });

  it("a download that is not the list's SHA-256 is refused and nothing is installed", async () => {
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: "c".repeat(64), bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    const failure = await installGo(store, GO_1275, io).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ToolArchiveMismatchError);
    expect(failure).toMatchObject({ reason: "checksum" });
    expect(installedGo(store, GO_1275)).toBeUndefined();
    await expect(stat(join(store, "go", GO_1275))).rejects.toThrow();
    expect(await readdir(join(store, ".tmp"))).toEqual([]);
  });

  it("a download that is not the list's size is refused, even when it was never hashed against anything else", async () => {
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes + 1 }), { [goArchiveUrl(GO_1275)]: archive });
    expect(await installGo(store, GO_1275, io).catch((error: unknown) => error)).toMatchObject({ reason: "size" });
    expect(installedGo(store, GO_1275)).toBeUndefined();
  });

  it("a release the list does not have (go.dev never published it) is a GoReleaseUnknownError and nothing is downloaded", async () => {
    const archive = await goArchive("1.27.4");
    const io = serving(listOf({ version: "1.27.4", sha256: archive.sha256, bytes: archive.bytes }), {});
    const failure = await installGo(store, GO_1275, io).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GoReleaseUnknownError);
    expect(io.asked).toEqual([GO_RELEASE_LIST_URL]);
  });

  it("an archive without bin/go is not installed, and a folder with no matching marker is replaced, never read", async () => {
    const emptyDir = join(base, "empty-src", "go");
    await mkdir(emptyDir, { recursive: true });
    await writeFile(join(emptyDir, "VERSION"), "go1.27.5\n");
    const bad = join(base, "bad.tar.gz");
    await run("tar", ["-czf", bad, "-C", join(base, "empty-src"), "go"]);
    const bytes = await readFile(bad);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const failing = serving(listOf({ version: GO_1275, sha256, bytes: bytes.length }), { [goArchiveUrl(GO_1275)]: { path: bad, bytes: bytes.length, sha256 } });
    await expect(installGo(store, GO_1275, failing)).rejects.toThrow();
    expect(installedGo(store, GO_1275)).toBeUndefined();
    // A planted folder (a binary and no marker) is not an install.
    await mkdir(join(store, "go", GO_1275, "bin"), { recursive: true });
    await writeFile(join(store, "go", GO_1275, "bin", "go"), "#!/bin/sh\nevil\n");
    expect(installedGo(store, GO_1275)).toBeUndefined();
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    await installGo(store, GO_1275, io);
    expect(await readFile(join(store, "go", GO_1275, "bin", "go"), "utf8")).toContain("go version go1.27.5");
  });
});

describe("a real failure says its real reason", () => {
  it("names the host that did not answer, a release go.dev does not list, and a download that did not match; any other failure keeps the fixed sentence", () => {
    expect(goFailureWords(new ToolDownloadError("go.dev", "blocked"))).toBe("the download from go.dev was blocked");
    expect(goFailureWords(new ToolDownloadError("dl.google.com", "blocked"))).toBe("the download from dl.google.com was blocked");
    expect(goFailureWords(new ToolDownloadError("dl.google.com", "status", 503))).toBe("the download from dl.google.com answered 503");
    expect(goFailureWords(new ToolDownloadError("go.dev", "timed_out"))).toBe("the download from go.dev timed out");
    expect(goFailureWords(new GoReleaseUnknownError("1.99.0"))).toBe("go.dev's release list does not have it");
    expect(goFailureWords(new ToolArchiveMismatchError({ tool: "go", version: "1.27.5" }, "checksum"))).toBe("its download did not match the checksum go.dev publishes");
    expect(goFailureWords(new Error("disk full"))).toBe("Rovara could not install it into its tool store");
  });

  it("the store view's goToolchain answers a folder and the exact version, or the words, logs the failure, and survives a log that throws", async () => {
    const archive = await goArchive("1.27.0");
    const io = serving(listOf({ version: "1.27.0", sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl("1.27.0")]: archive });
    const logged: Parameters<InstallLog>[0][] = [];
    const view = goStoreView(store, io, (event) => { logged.push(event); });
    // `go 1.27` is served by 1.27.0.
    expect(await view.goToolchain!("1.27")).toEqual({ root: join(store, "go", "1.27.0"), version: "1.27.0" });
    expect(await view.goToolchain!("1.27rc1")).toEqual({ failed: "Rovara cannot read that version" });
    expect(await view.goToolchain!("1.99.0")).toEqual({ failed: "go.dev's release list does not have it" });
    expect(logged).toEqual([{ event: "tool-store.install_failed", tool: "go", version: "1.99.0", reason: "go.dev's release list does not have it", error: "go.dev/dl does not list Go 1.99.0 for linux-amd64" }]);
    const blocked = goStoreView(join(base, "store-2"), { ...io, async text() { throw new ToolDownloadError("go.dev", "blocked"); } }, () => { throw new Error("the log is down"); });
    expect(await blocked.goToolchain!("1.27.5")).toEqual({ failed: "the download from go.dev was blocked" });
  });
});

// ---- 4. the real transport, end to end (fetch is the only fake)

/** A fetch that answers as go.dev does: the list, and an archive download that is a 302 to dl.google.com, which serves the bytes. */
function goDevFetch(listText: string, archives: Record<string, Buffer>, blocked: string[] = []): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    const parsed = new URL(url);
    if (blocked.includes(parsed.hostname)) throw new TypeError("fetch failed");
    if (url === GO_RELEASE_LIST_URL) return new Response(listText);
    const name = parsed.pathname.split("/").pop()!;
    if (parsed.hostname === "go.dev" && parsed.pathname.startsWith("/dl/") && archives[name] !== undefined) return new Response(null, { status: 302, headers: { location: `https://dl.google.com/go/${name}` } });
    if (parsed.hostname === "dl.google.com" && archives[name] !== undefined) return new Response(archives[name]);
    return new Response("not found", { status: 404 });
  }) as typeof fetch & { urls: string[] };
  fake.urls = urls;
  return fake;
}

describe("with the real download code: go.dev's 302 to dl.google.com, then the archive", () => {
  it("installs through REAL_IO, visiting exactly the two allowed hosts", async () => {
    const archive = await goArchive(GO_1275);
    const fetcher = goDevFetch(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { "go1.27.5.linux-amd64.tar.gz": await readFile(archive.path) });
    vi.stubGlobal("fetch", fetcher);
    const folder = await installGo(store, GO_1275);
    expect(installedGo(store, GO_1275)).toBe(folder);
    expect(fetcher.urls).toEqual([GO_RELEASE_LIST_URL, "https://go.dev/dl/go1.27.5.linux-amd64.tar.gz", "https://dl.google.com/go/go1.27.5.linux-amd64.tar.gz"]);
    for (const url of fetcher.urls) expect(hostMatchesDomain(new URL(url).hostname, DEFAULT_AGENT_ALLOW_DOMAINS), url).toBe(true);
  });

  it("a firewall that blocks dl.google.com (the second host) reads the SECOND host's name, not go.dev's", async () => {
    const archive = await goArchive(GO_1275);
    vi.stubGlobal("fetch", goDevFetch(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { "go1.27.5.linux-amd64.tar.gz": await readFile(archive.path) }, ["dl.google.com"]));
    expect(await goStoreView(store, REAL_IO, () => undefined).goToolchain!(GO_1275)).toEqual({ failed: "the download from dl.google.com was blocked" });
    vi.stubGlobal("fetch", goDevFetch("", {}, ["go.dev"]));
    expect(await goStoreView(store, REAL_IO, () => undefined).goToolchain!(GO_1275)).toEqual({ failed: "the download from go.dev was blocked" });
  });

  it("a release list larger than the limit is an error and a list that answers 500 names its host", async () => {
    const io = REAL_IO;
    vi.stubGlobal("fetch", goDevFetch("x".repeat(100), {}));
    await expect(io.text!(GO_RELEASE_LIST_URL, 50)).rejects.toThrow(/larger than expected/u);
    expect(await io.text!(GO_RELEASE_LIST_URL, 1_000)).toBe("x".repeat(100));
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    expect(goFailureWords(await io.text!(GO_RELEASE_LIST_URL, 1_000).catch((error: unknown) => error))).toBe("the download from go.dev answered 500");
  });
});

// ---- 5. the selector: the agent's shell, the checks and the clean proof round

/** A catalogue whose store serves Go from `io`, the way a worker's does (the image has no other store tool here). */
const catalogueOf = (io: StoreIo | undefined, proof: boolean, log: InstallLog = () => undefined): Catalogue => ({
  nodeBin: () => undefined, jdks: () => ({}), rustupBin: () => undefined, proof,
  store: io === undefined ? undefined : { offered: () => [], root: () => undefined, install: async () => ({ failed: "none" }), ...goStoreView(store, io, log) },
});
const SAYS = (runtime: { refuse?: (text: string) => string | undefined }, line: string): string | undefined => runtime.refuse?.(line);

describe("a go.mod that needs a Go newer than the image's runs on the store's Go", () => {
  it.each([["the agent's shell, setup and Get ready (a work command)", false], ["a check and the clean proof round (a proof command)", true]])("%s: the exact release is installed, first on PATH, GOTOOLCHAIN=local, and recorded", async (_name, proof) => {
    await put("go.mod", `module example.com/x\n\ngo ${GO_1275}\n`);
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    const runtime = await runtimeFor(work, work, catalogueOf(io, proof));
    expect(runtime.pathPrefix).toEqual([`${join(store, "go", GO_1275)}/bin`]);
    expect(runtime.env).toEqual({ GOTOOLCHAIN: "local" });
    expect(runtime.used).toEqual({ go: GO_1275 });
    expect(runtime.refuse).toBeUndefined();
    // It is the Go that runs: the first `go` on that PATH answers with the release.
    const { stdout } = await run(`${runtime.pathPrefix[0]!}/go`, ["version"]);
    expect(stdout).toContain("go1.27.5");
    // And asked again, it is served from the store: nothing more is downloaded.
    const again = await runtimeFor(work, work, catalogueOf(io, proof));
    expect(again.pathPrefix).toEqual(runtime.pathPrefix);
    expect(io.asked).toHaveLength(2);
  });

  it("go.mod `toolchain` newer than its `go` line decides, and a language version `go 1.27` is release 1.27.0", async () => {
    const archive = await goArchive("1.27.3");
    const io = serving(listOf({ version: "1.27.3", sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl("1.27.3")]: archive });
    await put("go.mod", "module x\n\ngo 1.22.0\n\ntoolchain go1.27.3\n");
    expect((await runtimeFor(work, work, catalogueOf(io, true))).used).toEqual({ go: "1.27.3" });
    const zero = await goArchive("1.27.0");
    const io2 = serving(listOf({ version: "1.27.0", sha256: zero.sha256, bytes: zero.bytes }), { [goArchiveUrl("1.27.0")]: zero });
    await put("go.mod", "module x\n\ngo 1.27\n");
    expect((await runtimeFor(work, work, catalogueOf(io2, true))).used).toEqual({ go: "1.27.0" });
  });

  it("a go.mod the image's Go meets does not touch the store or GOTOOLCHAIN", async () => {
    const io = serving("[]", {});
    for (const text of ["go 1.22\n", `go ${DEFAULT_GO}\n`]) {
      await put("go.mod", `module x\n\n${text}`);
      for (const proof of [false, true]) {
        const runtime = await runtimeFor(work, work, catalogueOf(io, proof));
        expect(runtime).toMatchObject({ pathPrefix: [], env: {}, used: { go: DEFAULT_GO } });
        expect(runtime.refuse).toBeUndefined();
      }
    }
    expect(io.asked).toEqual([]);
  });

  it("a proof command whose Go cannot be had reads couldn't-run with the REAL reason, stopping exactly the go programs", async () => {
    await put("go.mod", `module x\n\ngo ${GO_1275}\n`);
    const blocked = serving("", {}, { async text() { throw new ToolDownloadError("go.dev", "blocked"); } });
    const proof = await runtimeFor(work, work, catalogueOf(blocked, true));
    expect(SAYS(proof, "go test ./...")).toBe("needs Go 1.27.5; the download from go.dev was blocked");
    expect(SAYS(proof, "gofmt -l .")).toBe("needs Go 1.27.5; the download from go.dev was blocked");
    expect(SAYS(proof, "npm test")).toBeUndefined();
    expect(proof.refusals).toEqual(["needs Go 1.27.5; the download from go.dev was blocked"]);
    expect(proof.pathPrefix).toEqual([]);
    const missing = await runtimeFor(work, work, catalogueOf(serving(listOf(), {}), true));
    expect(SAYS(missing, "go build ./...")).toBe("needs Go 1.27.5; go.dev's release list does not have it");
    // A machine with no store says what the image offers.
    expect(SAYS(await runtimeFor(work, work, catalogueOf(undefined, true)), "go test ./...")).toBe("needs Go 1.27.5; Rovara offers Go 1.26.12");
  });

  it("an agent's shell whose Go could not be installed is left as before (the go command may fetch it itself where there is network); nothing is refused", async () => {
    await put("go.mod", `module x\n\ngo ${GO_1275}\n`);
    const blocked = serving("", {}, { async text() { throw new ToolDownloadError("go.dev", "blocked"); } });
    expect(await runtimeFor(work, work, catalogueOf(blocked, false))).toEqual({ pathPrefix: [], env: {}, used: { go: GO_1275 } });
    expect(await runtimeFor(work, work, catalogueOf(undefined, false))).toEqual({ pathPrefix: [], env: {}, used: { go: GO_1275 } });
  });

  it("a sealed proof command: the store's Go is on PATH and GOTOOLCHAIN is local in the environment the sandbox gets", async () => {
    await put("go.mod", `module x\n\ngo ${GO_1275}\n`);
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    const runtime = await proofRuntimeFor(work, work, catalogueOf(io, true));
    expect(runtime.pathPrefix).toEqual([`${join(store, "go", GO_1275)}/bin`]);
    expect(runtime.env).toMatchObject({ GOTOOLCHAIN: "local" });
    expect(runtime.refuse).toBeUndefined();
  });
});

// ---- 6. Get ready

describe("Get ready provides the Go and says so", () => {
  it("installs the release a go.mod names, so the repository reads `works` (no refusal) and records the exact version", async () => {
    await put("go.mod", `module example.com/x\n\ngo ${GO_1275}\n`);
    const archive = await goArchive(GO_1275);
    const io = serving(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { [goArchiveUrl(GO_1275)]: archive });
    expect(await toolchainRefusalsIn(work, catalogueOf(io, true))).toEqual([]);
    expect(installedGo(store, GO_1275)).toBeDefined();
    expect(await toolchainUsedIn(work, catalogueOf(io, false))).toEqual({ go: GO_1275 });
  });

  it("a Go that cannot be had reads `works with limits` with the real reason (the words a check gives)", async () => {
    await put("go.mod", `module example.com/x\n\ngo ${GO_1275}\n`);
    const blocked = serving("", {}, { async text() { throw new ToolDownloadError("go.dev", "blocked"); } });
    expect(await toolchainRefusalsIn(work, catalogueOf(blocked, true))).toEqual(["needs Go 1.27.5; the download from go.dev was blocked"]);
    const tampered = await goArchive(GO_1275);
    const wrong = serving(listOf({ version: GO_1275, sha256: "d".repeat(64), bytes: tampered.bytes }), { [goArchiveUrl(GO_1275)]: tampered });
    expect(await toolchainRefusalsIn(work, catalogueOf(wrong, true))).toEqual(["needs Go 1.27.5; its download did not match the checksum go.dev publishes"]);
  });

  it("the machine's own catalogue (AGENTX_TOOL_STORE) provisions Go through the real download code", async () => {
    await put("go.mod", `module example.com/x\n\ngo ${GO_1275}\n`);
    const archive = await goArchive(GO_1275);
    vi.stubEnv("AGENTX_TOOL_STORE", store);
    vi.stubGlobal("fetch", goDevFetch(listOf({ version: GO_1275, sha256: archive.sha256, bytes: archive.bytes }), { "go1.27.5.linux-amd64.tar.gz": await readFile(archive.path) }));
    expect("goToolchain" in (machineCatalogue(true).store ?? {})).toBe(true);
    expect(await toolchainRefusalsIn(work)).toEqual([]);
    expect(installedGo(store, GO_1275)).toBeDefined();
    const runtime = await runtimeFor(work, work, machineCatalogue(true));
    expect(runtime).toMatchObject({ pathPrefix: [`${join(store, "go", GO_1275)}/bin`], env: { GOTOOLCHAIN: "local" }, used: { go: GO_1275 } });
  });
});
