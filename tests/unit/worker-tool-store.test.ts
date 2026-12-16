// TOOL-STORE: the trusted toolchain store (tool-store.ts, tool-manifest.ts). A real store folder in a temp directory, real tar archives built here, a download served from memory.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOL_MANIFEST, type ToolEntry } from "../../packages/worker/src/tool-manifest.js";
import { REAL_IO, STORE_MARKER, ToolArchiveMismatchError, createStoreView, installTool, installedRoot, toolStoreRoot, type StoreIo } from "../../packages/worker/src/tool-store.js";

const run = promisify(execFile);
let work: string;
let store: string;
beforeEach(async () => { work = await mkdtemp(join(tmpdir(), "agentx-store-")); store = join(work, "store"); await mkdir(store); });
afterEach(async () => { await rm(work, { recursive: true, force: true }); });

/** A tar.gz holding `<top>/<file>` for each file, and the manifest line that pins it. */
async function archive(files: Record<string, string>, tweak: Partial<ToolEntry> = {}): Promise<{ path: string; entry: ToolEntry }> {
  const source = join(work, `src-${String(Math.random()).slice(2)}`);
  for (const [name, text] of Object.entries(files)) { await mkdir(join(source, "top", name, ".."), { recursive: true }); await writeFile(join(source, "top", name), text, { mode: 0o755 }); }
  const path = join(work, `a-${String(Math.random()).slice(2)}.tgz`);
  await run("tar", ["-czf", path, "-C", source, "top"]);
  const bytes = await readFile(path);
  return { path, entry: { tool: "jdk", version: "17", release: "test-17", url: "https://example.test/jdk17.tgz", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), strip: 1, ...tweak } };
}
/** A download that serves `served` whatever the URL, as the real one would after measuring it. */
const serving = (served: string, over: Partial<StoreIo> = {}): StoreIo => ({
  ...REAL_IO,
  async download(_url, to) { await copyFile(served, to); const bytes = await readFile(to); return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }; },
  ...over,
});

describe("the tool store installs only what the manifest pins", () => {
  it("installs an archive whose size and SHA-256 match: unpacked, marked, read-only for group and others, and reported installed", async () => {
    const { path, entry } = await archive({ "bin/java": "#!/bin/sh\necho java\n", "release": "x" });
    const folder = await installTool(store, entry, serving(path));
    expect(folder).toBe(join(store, "jdk", "17"));
    expect((await stat(join(folder, "bin", "java"))).isFile()).toBe(true);
    expect(JSON.parse(await readFile(join(folder, STORE_MARKER), "utf8"))).toEqual({ tool: "jdk", version: "17", release: "test-17", sha256: entry.sha256 });
    expect((await stat(join(folder, "bin", "java"))).mode & 0o022).toBe(0);
    expect(installedRoot(store, entry)).toBe(folder);
    expect(await readdir(join(store, ".tmp"))).toEqual([]);
  });

  it("REFUSES a tool whose hash does not match: nothing is unpacked, nothing is left in the store, and the tool reads as not installed", async () => {
    const { path, entry } = await archive({ "bin/java": "real" });
    const wrong: ToolEntry = { ...entry, sha256: "0".repeat(64) };
    await expect(installTool(store, wrong, serving(path))).rejects.toThrow(ToolArchiveMismatchError);
    await expect(installTool(store, wrong, serving(path))).rejects.toThrow(/does not match its pinned checksum; nothing was installed/u);
    expect(installedRoot(store, wrong)).toBeUndefined();
    await expect(stat(join(store, "jdk", "17"))).rejects.toThrow();
    expect(await readdir(join(store, ".tmp"))).toEqual([]);
  });

  it("refuses an archive of the wrong size, even with the right checksum, and never unpacks a download that is not the manifest's", async () => {
    const { path, entry } = await archive({ "bin/java": "real" });
    let unpacked = false;
    const io = serving(path, { async extract() { unpacked = true; } });
    await expect(installTool(store, { ...entry, bytes: entry.bytes + 1 }, io)).rejects.toThrow(/pinned size/u);
    await expect(installTool(store, { ...entry, sha256: "f".repeat(64) }, io)).rejects.toThrow(/pinned checksum/u);
    expect(unpacked).toBe(false);
  });

  it("a folder planted in the store, with no marker or another release's marker, is not an installed tool", async () => {
    const { entry } = await archive({ "bin/java": "x" });
    await mkdir(join(store, "jdk", "17", "bin"), { recursive: true });
    await writeFile(join(store, "jdk", "17", "bin", "java"), "#!/bin/sh\necho fake\n", { mode: 0o755 });
    expect(installedRoot(store, entry)).toBeUndefined();
    await writeFile(join(store, "jdk", "17", STORE_MARKER), JSON.stringify({ sha256: "a".repeat(64), release: "test-17" }));
    expect(installedRoot(store, entry)).toBeUndefined();
    await writeFile(join(store, "jdk", "17", STORE_MARKER), JSON.stringify({ sha256: entry.sha256, release: "other" }));
    expect(installedRoot(store, entry)).toBeUndefined();
  });

  it("a planted folder is replaced by the verified install, never read", async () => {
    const { path, entry } = await archive({ "bin/java": "real" });
    await mkdir(join(store, "jdk", "17", "bin"), { recursive: true });
    await writeFile(join(store, "jdk", "17", "bin", "evil"), "x");
    const folder = await installTool(store, entry, serving(path));
    expect(await readdir(join(folder, "bin"))).toEqual(["java"]);
  });

  it("Rust's installer is run from the unpacked archive with fixed arguments, and its prefix is the folder", async () => {
    const { path, entry } = await archive({ "install.sh": '#!/bin/sh\nset -e\nfor a in "$@"; do case $a in --prefix=*) p=${a#--prefix=};; esac; done\nmkdir -p "$p/bin"\nprintf "%s " "$@" > "$p/args"\necho cargo > "$p/bin/cargo"\n' }, { tool: "rust", version: "1.75.0", install: "rust-install-sh" });
    const folder = await installTool(store, entry, serving(path));
    expect(await readFile(join(folder, "bin", "cargo"), "utf8")).toBe("cargo\n");
    expect((await readFile(join(folder, "args"), "utf8")).trim()).toMatch(/^--prefix=.+ --components=rustc,cargo,rust-std-x86_64-unknown-linux-gnu --disable-ldconfig$/u);
  });

  it("the view installs from the manifest on request and says why when it cannot, in words that carry no URL", async () => {
    const { path, entry } = await archive({ "bin/java": "x" });
    const view = createStoreView(store, [entry], serving(path));
    expect(view.offered("jdk")).toEqual(["17"]);
    expect(view.root("jdk", "17")).toBeUndefined();
    expect(await view.install("jdk", "17")).toEqual({ root: join(store, "jdk", "17") });
    expect(view.root("jdk", "17")).toBe(join(store, "jdk", "17"));
    expect(await view.install("jdk", "8")).toEqual({ failed: "Rovara's tool list does not have it" });
    const broken = createStoreView(join(work, "other"), [{ ...entry, sha256: "1".repeat(64) }], serving(path));
    expect(await broken.install("jdk", "17")).toEqual({ failed: "its download did not match the checksum Rovara pins" });
    const down = createStoreView(join(work, "other2"), [entry], serving(path, { async download() { throw new Error("connect ECONNREFUSED https://example.test/jdk17.tgz"); } }));
    expect(await down.install("jdk", "17")).toEqual({ failed: "Rovara could not install it into its tool store" });
  });

  it("two installs of one tool at once download once", async () => {
    const { path, entry } = await archive({ "bin/java": "x" });
    let downloads = 0;
    const io = serving(path, { async download(url, to) { downloads += 1; await copyFile(path, to); const bytes = await readFile(to); return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }; } });
    const [a, b] = await Promise.all([installTool(store, entry, io), installTool(store, entry, io)]);
    expect(a).toBe(b);
    expect(downloads).toBe(1);
  });
});

describe("the store's folder and the manifest", () => {
  it("the store folder is a plain absolute path or nothing", () => {
    expect(toolStoreRoot({})).toBeUndefined();
    expect(toolStoreRoot({ AGENTX_TOOL_STORE: "" })).toBeUndefined();
    expect(toolStoreRoot({ AGENTX_TOOL_STORE: "/var/lib/rovara-tools" })).toBe("/var/lib/rovara-tools");
    expect(toolStoreRoot({ AGENTX_TOOL_STORE: "/var/lib/rovara-tools/" })).toBe("/var/lib/rovara-tools");
    for (const bad of ["relative/path", "/a b", "/a/../b", "/a;rm -rf", "/a:/b", "~/x"]) expect(() => toolStoreRoot({ AGENTX_TOOL_STORE: bad }), bad).toThrow(/plain absolute path/u);
  });

  it("every pinned entry is one https archive on a vendor host with a full SHA-256 and a size, once", () => {
    const seen = new Set<string>();
    for (const entry of TOOL_MANIFEST) {
      const key = `${entry.tool}/${entry.version}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      expect(entry.url, key).toMatch(/^https:\/\/(?:github\.com\/(?:adoptium|astral-sh|jdx)\/|static\.rust-lang\.org\/dist\/|go\.dev\/dl\/|builds\.dotnet\.microsoft\.com\/dotnet\/Sdk\/)/u);
      expect(entry.sha256, key).toMatch(/^[0-9a-f]{64}$/u);
      expect(entry.bytes, key).toBeGreaterThan(1_000_000);
      // The .NET SDK's archive holds the SDK at its top (nothing in front to strip); every other archive has one folder.
      expect(entry.strip, key).toBe(entry.tool === "dotnet" ? 0 : 1);
      expect(entry.version, key).toMatch(entry.tool === "jdk" || entry.tool === "dotnet" ? /^\d{1,2}$/u : entry.tool === "python" ? /^3\.\d{1,2}$/u : /^\d\.\d{1,3}\.\d{1,2}$/u);
    }
    expect(TOOL_MANIFEST.filter((entry) => entry.tool === "jdk").map((entry) => entry.version)).toEqual(["8", "11", "17"]);
    expect(TOOL_MANIFEST.filter((entry) => entry.tool === "ruby").map((entry) => entry.version)).toEqual(["3.3.14"]);
    expect(TOOL_MANIFEST.filter((entry) => entry.tool === "dotnet").map((entry) => entry.version)).toEqual(["8", "9"]);
  });
});

describe("the machine provides the store", () => {
  const boot = readFileSync(join(__dirname, "../../packages/worker/ec2/boot.sh"), "utf8");
  const dockerfile = readFileSync(join(__dirname, "../../environments/base/Dockerfile"), "utf8");

  it("boot.sh makes the folder (outside the workspace volume) for the worker, names it in the worker's environment, and mounts it into the worker's container", () => {
    expect(boot).toContain("AGENTX_TOOL_STORE=/var/lib/rovara-tools");
    expect(boot).toContain('install -d -o "$WORKER_UID" -g "$WORKER_GID" -m 0755 /var/lib/rovara-tools');
    expect(boot).toContain("t=/var/lib/rovara-tools; [[ ! -d $t ]] || args+=(--volume $t:$t)");
    expect(boot.match(/MOUNT_PATH=\/mnt\/workspace/gu)?.length).toBeGreaterThan(0);
    expect("/var/lib/rovara-tools".startsWith("/mnt/workspace")).toBe(false);
  });

  it("the worker image can unpack the store's archives: xz-utils is installed in the final stage (the Rust archives are .tar.xz)", () => {
    const finalStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(finalStage).toContain("tini=0.19.0-1+b3 xz-utils");
    // unzip: the Maven distribution's zip is unpacked by the worker (tool-store.ts installDistribution).
    expect(finalStage).toMatch(/ unzip zip /u);
  });
});
