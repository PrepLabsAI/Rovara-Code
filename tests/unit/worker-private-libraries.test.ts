// CLEAN-PROOF-2 item 1: private libraries in a clean proof round (private-libraries.ts, proof-round.ts, dependency-store.ts). Real files, real git, real tar and (where npm is on the machine) the real `npm ci --offline`;
// a fake Docker that records every call. What is checked: a package from the preparation's cache is hash-checked and used, a tampered one refuses the round, only the named private packages are ever copied from the workspace (and the
// round's results say so), a public package never falls back, and a private package that is nowhere reads as the Get-ready reason.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CheckEntry } from "@agentx/contracts";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import { planDependencies, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { NEEDS_PRIVATE_PACKAGES_REASON, anchorOf, cacheContentPath, copyFromWorkspace, pointLockfileAt, privateLibrariesOf, stagePrivateLibraries, strongestDigest, tarballFromCache, type PrivateLibrary } from "../../packages/worker/src/private-libraries.js";
import { createProofRound, type ProofRepository, type ProofRound, type ProofRoundOptions } from "../../packages/worker/src/proof-round.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { CheckNotRunError } from "../../packages/worker/src/verification/checks.js";

const git = promisify(execFile);
const run = promisify(execFile);
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
const SIGNAL = new AbortController().signal;
const command = (executable: string, args: string[], cwd = "."): never => ({ cwd, executable, args, timeoutSeconds: 60 }) as never;

let base: string;
let workspace: string;
let toolStore: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-privlib-")));
  workspace = join(base, "workspace");
  toolStore = join(base, "tools");
  await mkdir(workspace, { recursive: true });
  await mkdir(toolStore, { recursive: true });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const put = async (path: string, text: string | Buffer, root = workspace): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const gitIn = async (cwd: string, ...args: string[]): Promise<string> => (await git("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();

/** A real package tarball (npm's layout) of `files`, and its SRI. */
async function makeTarball(name: string, version: string, extra: Record<string, string> = {}): Promise<{ bytes: Buffer; integrity: string }> {
  const folder = await mkdtemp(join(base, "pack-"));
  await put("package/package.json", JSON.stringify({ name, version, main: "index.js" }), folder);
  await put("package/index.js", `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`, folder);
  for (const [path, text] of Object.entries(extra)) await put(`package/${path}`, text, folder);
  const file = join(folder, "p.tgz");
  await run("tar", ["-czf", file, "-C", folder, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(file);
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}
const lockfileFor = (libraries: Array<{ name: string; version: string; integrity: string; host?: string }>, publicEntries: Array<{ name: string; version: string; integrity: string }> = []): string => JSON.stringify({
  name: "app", version: "1.0.0", lockfileVersion: 3, requires: true,
  packages: {
    "": { name: "app", version: "1.0.0" },
    ...Object.fromEntries(libraries.map((library) => [`node_modules/${library.name}`, { version: library.version, resolved: `https://${library.host ?? "npm.pkg.github.com"}/download/${library.name}/${library.version}/abc`, integrity: library.integrity }])),
    ...Object.fromEntries(publicEntries.map((entry) => [`node_modules/${entry.name}`, { version: entry.version, resolved: `https://registry.npmjs.org/${entry.name}/-/${entry.name}-${entry.version}.tgz`, integrity: entry.integrity }])),
  },
}, null, 2);

/** The preparation's package cache of the workspace: the blob where npm's cache keeps it, and the marker the install step writes. */
async function seedPackageCache(integrity: string, bytes: Buffer, root = workspace): Promise<string> {
  const digest = strongestDigest(integrity)!;
  const file = cacheContentPath(join(root, ".agentx-pkgcache", "npm"), digest);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, bytes);
  await writeFile(join(root, ".agentx-pkgcache", ".rovara-installed"), "installed\n");
  return file;
}

describe("the preparation's package cache: a tarball is used only when its bytes hash to the lockfile", () => {
  it("a tarball whose bytes match the lockfile's integrity is verified; one that is missing is absent; one whose bytes were changed is REFUSED", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const library = { name: "@acme/lib", version: "1.0.0", integrity: lib.integrity };
    expect(await tarballFromCache(workspace, library)).toEqual({ kind: "absent" });
    const file = await seedPackageCache(lib.integrity, lib.bytes);
    const found = await tarballFromCache(workspace, library);
    expect(found.kind).toBe("verified");
    expect(found.kind === "verified" && found.bytes.equals(lib.bytes)).toBe(true);
    // The agent changed the file in the cache (its path is the hash of the real one).
    await writeFile(file, Buffer.concat([lib.bytes, Buffer.from("tampered")]));
    expect(await tarballFromCache(workspace, library)).toEqual({ kind: "refused", why: "a private package in the task's package cache does not match the hash in the lockfile" });
  });

  it("a blob that is a link, or a cache with no marker from the install step, is not trusted", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const library = { name: "@acme/lib", version: "1.0.0", integrity: lib.integrity };
    const file = await seedPackageCache(lib.integrity, lib.bytes);
    await rm(file);
    await put("elsewhere.tgz", lib.bytes);
    await symlink(join(workspace, "elsewhere.tgz"), file);
    expect((await tarballFromCache(workspace, library)).kind).toBe("refused");
    await rm(join(workspace, ".agentx-pkgcache", ".rovara-installed"));
    expect(await tarballFromCache(workspace, library)).toEqual({ kind: "absent" });
  });

  it("the lockfile is read for the private registry packages only (GitHub Packages and CodeArtifact); a public package, a git address and a lockfile that is not JSON are never libraries", async () => {
    const pub = await makeTarball("left-pad", "1.3.0");
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const text = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }, { name: "@acme/ca", version: "2.0.0", integrity: lib.integrity, host: "acme-123456789012.d.codeartifact.us-east-1.amazonaws.com" }], [{ name: "left-pad", version: "1.3.0", integrity: pub.integrity }]);
    const read = privateLibrariesOf(text);
    expect(read.ok && read.libraries.map((entry) => entry.name)).toEqual(["@acme/ca", "@acme/lib"]);
    expect(privateLibrariesOf(JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/x": { version: "1.0.0", resolved: "git+ssh://git@github.com/x/x.git#abc" }, "node_modules/y": { version: "1.0.0", resolved: "https://codeload.github.com/y/y/tar.gz/abc" } } }))).toEqual({ ok: true, libraries: [] });
    expect(privateLibrariesOf("not json")).toEqual({ ok: false });
  });
});

describe("the worst case: only the named private package is copied from the workspace", () => {
  it("copies the one package folder (read-only, never node_modules inside it), checks its name and version, and refuses a link or another version", async () => {
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0" }));
    await put("node_modules/@acme/lib/index.js", "module.exports = 'lib';\n");
    await put("node_modules/@acme/lib/node_modules/dep/index.js", "nested: not part of the package\n");
    await put("node_modules/@acme/other/package.json", JSON.stringify({ name: "@acme/other", version: "1.0.0" }));
    await put("node_modules/left-pad/package.json", JSON.stringify({ name: "left-pad", version: "1.3.0" }));
    const library: PrivateLibrary = { name: "@acme/lib", version: "1.0.0", integrity: undefined, resolved: "https://npm.pkg.github.com/x", paths: ["node_modules/@acme/lib"] };
    const staging = join(base, "staging");
    const copied = await copyFromWorkspace(workspace, library, staging);
    expect(copied).toBe(join(staging, "package"));
    const files = (await run("find", [staging, "-type", "f"])).stdout.split("\n").filter(Boolean).map((path) => path.slice(staging.length + 1)).sort();
    expect(files).toEqual(["package/index.js", "package/package.json"]);
    // Another version in the workspace is not this package.
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.1" }));
    expect(await copyFromWorkspace(workspace, library, join(base, "staging2"))).toBeUndefined();
    // A link where the folder should be (a workspace link) is not a copy of the package.
    await rm(join(workspace, "node_modules/@acme/lib"), { recursive: true });
    await symlink(join(workspace, "node_modules/@acme/other"), join(workspace, "node_modules/@acme/lib"));
    expect(await copyFromWorkspace(workspace, library, join(base, "staging3"))).toBeUndefined();
  });
});

const hasNpm = await run("npm", ["--version"]).then(() => true, () => false);
describe.skipIf(!hasNpm)("the staged tarball installs with the real npm, offline, and npm checks its integrity again", () => {
  it("a package from the cache installs with its lockfile hash; a package from the workspace installs with the hash of the copy; a wrong hash in the pointed lockfile fails the install", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    const project = join(base, "project");
    await put("package.json", JSON.stringify({ name: "app", version: "1.0.0", dependencies: { "@acme/lib": "^1.0.0" } }), project);
    await put("package-lock.json", lock, project);
    await seedPackageCache(lib.integrity, lib.bytes);
    const read = privateLibrariesOf(lock);
    if (!read.ok) throw new Error("lock");
    const staged = await stagePrivateLibraries({ libraries: read.libraries, workspaceRoot: workspace, repositoryDirectory: workspace, destination: join(project, ".agentx-cache", "private-libraries", "repository"), anchor: undefined, isBase: true });
    expect(staged.ok && staged.fallback).toEqual([]);
    if (!staged.ok) throw new Error("stage");
    expect(staged.staged[0]!.via).toBe("cache");
    const pointed = pointLockfileAt(lock, project, staged.staged);
    expect(pointed).toContain("file:.agentx-cache/private-libraries/repository/");
    await writeFile(join(project, "package-lock.json"), pointed);
    const env = { ...process.env, npm_config_cache: join(base, "npm-cache"), npm_config_update_notifier: "false" };
    await run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, env });
    expect(await readFile(join(project, "node_modules/@acme/lib/index.js"), "utf8")).toContain("@acme/lib@1.0.0");
    // npm checks the hash again: a lockfile that names another hash for the staged file is refused by npm itself.
    await rm(join(project, "node_modules"), { recursive: true });
    const wrong = (JSON.parse(pointed) as { packages: Record<string, { integrity?: string }> });
    wrong.packages["node_modules/@acme/lib"]!.integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
    await writeFile(join(project, "package-lock.json"), JSON.stringify(wrong));
    await expect(run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, env: { ...env, npm_config_cache: join(base, "npm-cache-2") } })).rejects.toThrow();
  });

  it("with no cache the workspace's copy is made into a tarball whose own hash goes in the pointed lockfile, and it installs", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    const project = join(base, "project");
    await put("package.json", JSON.stringify({ name: "app", version: "1.0.0", dependencies: { "@acme/lib": "^1.0.0" } }), project);
    await put("package-lock.json", lock, project);
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0", main: "index.js" }));
    await put("node_modules/@acme/lib/index.js", "module.exports = 'from the workspace';\n");
    const read = privateLibrariesOf(lock);
    if (!read.ok) throw new Error("lock");
    const staged = await stagePrivateLibraries({ libraries: read.libraries, workspaceRoot: workspace, repositoryDirectory: workspace, destination: join(project, ".agentx-cache", "private-libraries", "repository"), anchor: undefined, isBase: true });
    if (!staged.ok) throw new Error("stage");
    expect(staged.fallback).toEqual(["@acme/lib"]);
    expect(staged.staged[0]!.integrity).not.toBe(lib.integrity);
    await writeFile(join(project, "package-lock.json"), pointLockfileAt(lock, project, staged.staged));
    await run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, env: { ...process.env, npm_config_cache: join(base, "npm-cache"), npm_config_update_notifier: "false" } });
    expect(await readFile(join(project, "node_modules/@acme/lib/index.js"), "utf8")).toContain("from the workspace");
  });
});

// ---- the round

function fakeDocker(onCall: (args: readonly string[]) => Promise<void> | void = () => undefined) {
  const calls: string[][] = [];
  const containers = new Map<string, { running: boolean }>();
  const nameOf = (args: readonly string[]): string => args[args.indexOf("--name") + 1]!;
  const docker: DockerCli = {
    run: async (args) => {
      calls.push([...args]);
      await onCall(args);
      const [verb, noun] = args;
      if (verb === "network" && noun === "inspect") return { exitCode: 0, stdout: "bridge {} false", stderr: "" };
      if (verb === "run") { containers.set(nameOf(args), { running: true }); return { exitCode: 0, stdout: "id\n", stderr: "" }; }
      if (verb === "rm") { for (const name of args.slice(2)) containers.delete(name); return { exitCode: 0, stdout: "", stderr: "" }; }
      if (verb === "inspect") return containers.has(args.at(-1)!) ? { exitCode: 0, stdout: "true\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "Error: No such object" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  return { docker, calls, containers };
}

interface Repository { baseLock: string | Buffer; candidateLock?: string | Buffer }
/** A repository whose base commit has `baseLock` and whose candidate commit has `candidateLock` (the same by default) and one changed source file. */
async function makeRepository(root: string, input: Repository): Promise<{ base: string; candidate: string; candidateTree: string }> {
  await gitIn(root, "init", "-q");
  await put("package.json", JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node test.js" }, dependencies: { "@acme/lib": "^1.0.0" } }), root);
  await put("package-lock.json", input.baseLock, root);
  await put(".npmrc", "//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n@acme:registry=https://npm.pkg.github.com\n", root);
  await put("src/x.ts", "export const x = 1;\n", root);
  await put(".gitignore", "node_modules/\n.agentx-*\n", root);
  await gitIn(root, "add", "-A");
  await gitIn(root, "commit", "-q", "-m", "base");
  const baseSha = await gitIn(root, "rev-parse", "HEAD");
  await put("src/x.ts", "export const x = 2;\n", root);
  if (input.candidateLock !== undefined) await put("package-lock.json", input.candidateLock, root);
  await gitIn(root, "add", "-A");
  await gitIn(root, "commit", "-q", "-m", "candidate");
  return { base: baseSha, candidate: await gitIn(root, "rev-parse", "HEAD"), candidateTree: await gitIn(root, "rev-parse", "HEAD^{tree}") };
}

interface Built { round: ProofRound; fake: ReturnType<typeof fakeDocker>; made: Array<{ root: string; purpose: string }>; seen: { prefetchLock: string[]; installLock: string[]; progress: string[] }; rootOf(): string }

async function build(input: Repository, over: Partial<ProofRoundOptions> = {}, behaviour: { publicInstallFails?: boolean } = {}): Promise<Built> {
  const commits = await makeRepository(workspace, input);
  const seen: Built["seen"] = { prefetchLock: [], installLock: [], progress: [] };
  let roundRoot = "";
  const fake = fakeDocker(async (args) => {
    // The offline install: what the round's checkout holds at that moment.
    if (args[0] === "exec" && roundRoot !== "" && args.includes("--offline")) seen.installLock.push(await readFile(join(roundRoot, "package-lock.json"), "utf8").catch(() => ""));
  });
  const environment = { AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
  const sandbox = (rootPath: string, taskId: string): TaskSandbox => new TaskSandbox({ rootPath, taskId, docker: fake.docker, image: IMAGE, environment, log: () => undefined });
  const agent = sandbox(workspace, "agent");
  await agent.start();
  const made: Built["made"] = [];
  const repository: ProofRepository = { repositoryId: "app", directory: workspace, path: ".", baseCommit: commits.base, candidateCommit: commits.candidate, candidateTree: commits.candidateTree };
  const prefetch = (sideRoot: string): PrefetchRun => ({
    async run() {
      seen.prefetchLock.push(await readFile(join(sideRoot, "package-lock.json"), "utf8"));
      if (behaviour.publicInstallFails === true) return { ok: false, reason: "installing the npm packages in a clean container failed (exit 1): E404 left-pad" };
      const data = await mkdtemp(join(base, "prefetch-"));
      await put(join(".agentx-cache", "npm/_cacache/content-v2/sha512/bb"), "public data", data);
      return { ok: true, root: data, cleanup: async () => { await rm(data, { recursive: true, force: true }); } };
    },
  });
  const round = createProofRound({
    rootPath: workspace, repositories: [repository], agentSandbox: agent, image: IMAGE, dependencyRoot: join(toolStore, "deps-root"),
    scratch: async (prefix) => mkdtemp(join(base, prefix)),
    newSandbox: (rootPath, purpose) => { made.push({ root: rootPath, purpose }); if (purpose === "round") roundRoot = rootPath; return sandbox(rootPath, purpose); },
    prefetchFor: prefetch,
    progress: (message) => seen.progress.push(message),
    ...over,
  });
  return { round, fake, made, seen, rootOf: () => roundRoot };
}

const entryOf = (after: CheckEntry["after"]): CheckEntry => ({ id: "readiness:0", label: "npm test", source: "project", before: "passed", after, class: "passing", output: "", durationMs: 1 });
const staged = async (root: string): Promise<string[]> => (await readdir(join(root, ".agentx-cache", "private-libraries", "repository")).catch(() => [])).sort();

describe("a clean round with private libraries", () => {
  it("(a) a package from the task's cache that matches the lockfile is verified, copied read-only into the round and used: the install reads the pointed lockfile, then the lockfile is put back exactly as committed; no label", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await seedPackageCache(lib.integrity, lib.bytes);
    const built = await build({ baseLock: lock });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const root = built.rootOf();
    const files = await staged(root);
    expect(files).toHaveLength(1);
    const copy = await readFile(join(root, ".agentx-cache", "private-libraries", "repository", files[0]!));
    expect(copy.equals(lib.bytes)).toBe(true);
    expect((await stat(join(root, ".agentx-cache", "private-libraries", "repository", files[0]!))).mode & 0o222).toBe(0);
    // The prefetch container's copy and the offline install both saw the lockfile pointed at the staged tarball, with the lockfile's own hash.
    for (const text of [...built.seen.prefetchLock, ...built.seen.installLock]) {
      const entry = (JSON.parse(text) as { packages: Record<string, { resolved: string; integrity: string }> }).packages["node_modules/@acme/lib"]!;
      expect(entry.resolved).toMatch(/^file:\.agentx-cache\/private-libraries\/repository\//u);
      expect(entry.integrity).toBe(lib.integrity);
    }
    expect(built.seen.installLock.length).toBeGreaterThan(0);
    expect(await readFile(join(root, "package-lock.json"), "utf8")).toBe(lock);
    // Verified bytes: no label on any result.
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBeUndefined();
    expect(built.round.notes().join("\n")).not.toContain("not verified");
    await built.round.close();
  });

  it("(a) a tarball in the cache that does not match the lockfile REFUSES the round: nothing runs, the workspace's copy is not used instead, and the reason says the hash did not match", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    const file = await seedPackageCache(lib.integrity, lib.bytes);
    await writeFile(file, Buffer.concat([lib.bytes, Buffer.from("planted")]));
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0" }));
    const built = await build({ baseLock: lock });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("a private package in the task's package cache does not match the hash in the lockfile");
    expect(built.made.filter((entry) => entry.purpose === "round")).toEqual([]);
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBeUndefined();
    await built.round.close();
  });

  it("(a) the candidate's lockfile is not its own witness: a cache and a lockfile edited together (a hash the base commit's lockfile does not have) are not trusted, so the workspace's copy is used and labelled", async () => {
    const real = await makeTarball("@acme/lib", "1.0.0");
    const evil = await makeTarball("@acme/lib", "1.0.0", { "evil.js": "steal()\n" });
    const baseLock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: real.integrity }]);
    const candidateLock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: evil.integrity }]);
    await seedPackageCache(evil.integrity, evil.bytes);
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0" }));
    await put("node_modules/@acme/lib/index.js", "module.exports = 'workspace copy';\n");
    const built = await build({ baseLock, candidateLock });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const files = await staged(built.rootOf());
    const copy = await readFile(join(built.rootOf(), ".agentx-cache", "private-libraries", "repository", files[0]!));
    expect(copy.equals(evil.bytes)).toBe(false);
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBe("libraries from the task's workspace, not verified: @acme/lib");
    await built.round.close();
  });

  it("(b) with no cache, ONLY the named private package is copied from the workspace (never the workspace, its other packages or its node_modules), and every result that ran carries the note; a check that did not run carries none", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const pub = await makeTarball("left-pad", "1.3.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }], [{ name: "left-pad", version: "1.3.0", integrity: pub.integrity }]);
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0", main: "index.js" }));
    await put("node_modules/@acme/lib/index.js", "module.exports = 'workspace copy';\n");
    await put("node_modules/left-pad/index.js", "TAMPERED public package\n");
    await put("node_modules/@acme/unrelated/package.json", JSON.stringify({ name: "@acme/unrelated", version: "9.9.9" }));
    const built = await build({ baseLock: lock });
    await put("src/untracked-secret.txt", "agent scratch\n");
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const root = built.rootOf();
    expect(await staged(root)).toHaveLength(1);
    expect((await staged(root))[0]).toMatch(/\.tgz$/u);
    // The round's checkout holds no node_modules of the workspace and no file of it that was not committed.
    expect(await readdir(root)).not.toContain("node_modules");
    expect(await stat(join(root, "src", "untracked-secret.txt")).then(() => true, () => false)).toBe(false);
    // The workspace was not mounted by any container of the round.
    for (const args of built.fake.calls.filter((call) => call[0] === "run" && !call[call.indexOf("--name") + 1]!.startsWith("agentx-task-agent-"))) expect(args.join(" ")).not.toContain(`${workspace}:`);
    const marked = built.round.runners.markEntries!([entryOf("passed"), entryOf("failed"), entryOf("timed_out"), entryOf("not_run"), entryOf("unknown")]);
    expect(marked.map((entry) => entry.proofNote)).toEqual([
      "libraries from the task's workspace, not verified: @acme/lib", "libraries from the task's workspace, not verified: @acme/lib", "libraries from the task's workspace, not verified: @acme/lib", undefined, undefined,
    ]);
    expect(built.round.notes().join("\n")).toContain("libraries from the task's workspace, not verified: @acme/lib");
    expect(await readFile(join(root, "package-lock.json"), "utf8")).toBe(lock);
    await built.round.close();
  });

  it("(b) an installed copy that is another version, or not there at all, is not used: nothing is copied and the round reads as the Get-ready reason", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "0.9.0" }));
    const built = await build({ baseLock: lock });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow(`Rovara did not run this check on a clean copy of the code: ${NEEDS_PRIVATE_PACKAGES_REASON}`);
    expect(NEEDS_PRIVATE_PACKAGES_REASON).toBe("needs private packages: run Get ready so Rovara can fetch them");
    await built.round.close();
  });

  it("(c) no cache and no copy in the workspace: couldn't run with the Get-ready reason, and the round's container never starts", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const built = await build({ baseLock: lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]) });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toThrow("needs private packages: run Get ready so Rovara can fetch them");
    expect(built.made.filter((entry) => entry.purpose === "round")).toEqual([]);
    await built.round.close();
  });

  it("a PUBLIC package never falls back: when the round's own install of it fails, the round is couldn't-run with that reason, whatever the workspace's node_modules holds, and nothing of it is staged", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const pub = await makeTarball("left-pad", "1.3.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }], [{ name: "left-pad", version: "1.3.0", integrity: pub.integrity }]);
    await seedPackageCache(lib.integrity, lib.bytes);
    await put("node_modules/left-pad/package.json", JSON.stringify({ name: "left-pad", version: "1.3.0" }));
    await put("node_modules/left-pad/index.js", "module.exports = 'a copy the agent may have changed';\n");
    const built = await build({ baseLock: lock }, {}, { publicInstallFails: true });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toThrow("installing the npm packages in a clean container failed (exit 1): E404 left-pad");
    expect(built.made.filter((entry) => entry.purpose === "round")).toEqual([]);
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBeUndefined();
    // Only the one private package was ever staged; left-pad is not among the files.
    const all = await run("find", [base, "-path", "*private-libraries*", "-name", "*left*"]);
    expect(all.stdout.trim()).toBe("");
    await built.round.close();
  });

  it("the lockfile is put back BYTE for byte, even a byte that is not valid UTF-8 (a text round trip would change it)", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const text = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    const at = text.indexOf('"name": "app"') + '"name": "ap'.length;
    const bytes = Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at))]);
    await seedPackageCache(lib.integrity, lib.bytes);
    const built = await build({ baseLock: bytes });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    expect((await readFile(join(built.rootOf(), "package-lock.json"))).equals(bytes)).toBe(true);
    await built.round.close();
  });

  it("the original code may not take from the workspace a private package the candidate's results do not name: that side is not made (its before stays unknown), never a before from an unverified copy with no note", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const old = await makeTarball("@acme/old", "2.0.0");
    // The change removed @acme/old: only the base commit's lockfile names it. The candidate's own package is in the cache (verified, no note).
    const baseLock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }, { name: "@acme/old", version: "2.0.0", integrity: old.integrity }]);
    const candidateLock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await seedPackageCache(lib.integrity, lib.bytes);
    await put("node_modules/@acme/old/package.json", JSON.stringify({ name: "@acme/old", version: "2.0.0" }));
    await put("node_modules/@acme/old/index.js", "module.exports = 'planted by the agent';\n");
    const built = await build({ baseLock, candidateLock });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBeUndefined();
    const baseSha = await gitIn(workspace, "rev-parse", "HEAD~1");
    const refusal = built.round.runners.originalCode!([{ directory: workspace, commit: baseSha }]).run(async () => built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL));
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("the original code needs private packages that are not in the task's package cache (@acme/old): run Get ready so Rovara can fetch them");
    await built.round.close();
  });

  it("the original code may take from the workspace a package the candidate's results already name (both sides labelled)", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await put("node_modules/@acme/lib/package.json", JSON.stringify({ name: "@acme/lib", version: "1.0.0" }));
    const built = await build({ baseLock: lock });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const baseSha = await gitIn(workspace, "rev-parse", "HEAD~1");
    await built.round.runners.originalCode!([{ directory: workspace, commit: baseSha }]).run(async () => built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL));
    expect(built.round.runners.markEntries!([entryOf("passed")])[0]!.proofNote).toBe("libraries from the task's workspace, not verified: @acme/lib");
    await built.round.close();
  });

  it("the entry the prefetch made for a lockfile with private libraries is not kept in the dependency store (it holds their data)", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await seedPackageCache(lib.integrity, lib.bytes);
    const built = await build({ baseLock: lock });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const deps = join(toolStore, "deps-root", "deps");
    expect((await readdir(deps).catch(() => [])).filter((name) => !name.startsWith("."))).toEqual([]);
    await built.round.close();
  });
});

describe("the plan names the libraries, and the install is given the .npmrc variables empty", () => {
  it("a lockfile with private packages makes an ephemeral npm plan that carries them; the variables the .npmrc names are set empty for the prefetch and the install (never a token)", async () => {
    const lib = await makeTarball("@acme/lib", "1.0.0");
    const lock = lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]);
    await put("package.json", JSON.stringify({ name: "app", dependencies: { "@acme/lib": "^1.0.0" } }));
    await put("package-lock.json", lock);
    await put(".npmrc", "//npm.pkg.github.com/:_authToken=${NPM_TOKEN}\n");
    const one = await planDependencies({ checkoutRoot: workspace, repoPath: ".", image: IMAGE });
    const two = await planDependencies({ checkoutRoot: workspace, repoPath: ".", image: IMAGE });
    expect(one.refused).toBeUndefined();
    const plan = one.plans[0]!;
    expect(plan.privateLibraries?.map((entry) => entry.name)).toEqual(["@acme/lib"]);
    expect(plan.lockfile).toBe("package-lock.json");
    expect(plan.key).not.toBe(two.plans[0]!.key);
    expect(plan.prefetch[0]!.env).toEqual({ NPM_TOKEN: "" });
    expect(plan.install[0]!.env).toEqual({ NPM_TOKEN: "" });
  });

  it("a yarn or pnpm repository that names a private registry is still refused with the reason (only npm lockfiles are staged), and anchorOf reads the base lockfile's libraries", async () => {
    await put("package.json", JSON.stringify({ name: "app" }));
    await put("yarn.lock", '"@acme/lib@^1.0.0":\n  version "1.0.0"\n  resolved "https://npm.pkg.github.com/download/@acme/lib/1.0.0/abc#abc"\n');
    const planned = await planDependencies({ checkoutRoot: workspace, repoPath: ".", image: IMAGE });
    expect(planned.refused).toContain("needs a private registry Rovara has no token for in a clean proof round");
    const lib = await makeTarball("@acme/lib", "1.0.0");
    expect(anchorOf(lockfileFor([{ name: "@acme/lib", version: "1.0.0", integrity: lib.integrity }]))?.size).toBe(1);
    expect(anchorOf("nope")).toBeUndefined();
    expect(anchorOf(undefined)).toBeUndefined();
  });
});
