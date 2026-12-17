// CLEAN-PROOF: the proof round (proof-round.ts). Real git and real files; a fake Docker that records every call. What is checked is what the round is GIVEN and what it STARTS: the agent's container is killed and removed
// before the round's container exists, the round's container mounts only its own fresh folder, and nothing the agent left in the workspace is in that folder, the store data or the environment.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import { ensureDependencies, planDependencies, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { proofRoundFor } from "../../packages/worker/src/proof-round-wiring.js";
import { createProofRound, translateReplay, type ProofRepository, type ProofRound, type ProofRoundOptions } from "../../packages/worker/src/proof-round.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { CheckNotRunError } from "../../packages/worker/src/verification/checks.js";

const git = promisify(execFile);
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
const command = (executable: string, args: string[], cwd = "."): never => ({ cwd, executable, args, timeoutSeconds: 60 }) as never;
const SIGNAL = new AbortController().signal;

let base: string;
let workspace: string;
let toolStore: string;
let commits: { base: string; candidate: string; candidateTree: string };
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-proofround-")));
  workspace = join(base, "workspace");
  toolStore = join(base, "tools");
  await mkdir(workspace, { recursive: true });
  await mkdir(toolStore, { recursive: true });
  commits = await makeRepository(workspace);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const put = async (path: string, text: string, root = workspace): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const run = async (cwd: string, ...args: string[]): Promise<string> => (await git("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();

/** A repository with a base commit and a candidate commit: the candidate edits src/x.ts, adds a test and deletes another. */
async function makeRepository(root: string): Promise<typeof commits> {
  await run(root, "init", "-q");
  await put("package.json", '{"name":"app","scripts":{"test":"vitest run"}}', root);
  await put("package-lock.json", '{"lockfileVersion":3}', root);
  await put("src/x.ts", "export const x = 1;\n", root);
  await put("tests/old.test.ts", "old test\n", root);
  await put(".gitignore", "node_modules/\ntarget/\nbuild/\n.gradle/\ndist/\n__pycache__/\n.pytest_cache/\ncoverage/\n.agentx-*\n", root);
  await run(root, "add", "-A");
  await run(root, "commit", "-q", "-m", "base");
  const baseSha = await run(root, "rev-parse", "HEAD");
  await put("src/x.ts", "export const x = 2;\n", root);
  await put("tests/new.test.ts", "new test\n", root);
  await rm(join(root, "tests", "old.test.ts"));
  await run(root, "add", "-A");
  await run(root, "commit", "-q", "-m", "candidate");
  return { base: baseSha, candidate: await run(root, "rev-parse", "HEAD"), candidateTree: await run(root, "rev-parse", "HEAD^{tree}") };
}

/** A Docker that records every call, keeps which containers exist, and answers `inspect` from that (a container is "running" until `rm`). */
function fakeDocker(behaviour: { neverGone?: boolean; onExec?: (args: readonly string[]) => Promise<{ exitCode: number; stdout: string } | undefined> } = {}) {
  const calls: string[][] = [];
  const containers = new Map<string, { running: boolean }>();
  const nameOf = (args: readonly string[]): string => args[args.indexOf("--name") + 1]!;
  const docker: DockerCli = {
    run: async (args) => {
      calls.push([...args]);
      const [verb, noun] = args;
      if (verb === "network" && noun === "inspect") return { exitCode: 0, stdout: "bridge {} false", stderr: "" };
      if (verb === "run") { containers.set(nameOf(args), { running: true }); return { exitCode: 0, stdout: "id\n", stderr: "" }; }
      if (verb === "exec" && behaviour.onExec !== undefined) { const answered = await behaviour.onExec(args); if (answered !== undefined) return { ...answered, stderr: "" }; }
      if (verb === "kill") return { exitCode: 0, stdout: "", stderr: "" };
      if (verb === "rm") { if (behaviour.neverGone !== true) for (const name of args.slice(2)) containers.delete(name); return { exitCode: 0, stdout: "", stderr: "" }; }
      if (verb === "inspect") {
        const found = containers.get(args.at(-1)!);
        return found === undefined ? { exitCode: 1, stdout: "", stderr: "Error: No such object" } : { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const runs = (): string[][] => calls.filter((args) => args[0] === "run");
  return { docker, calls, containers, runs, indexOf: (verb: string, name: string): number => calls.findIndex((args) => args[0] === verb && args.includes(name)) };
}

interface Built { round: ProofRound; fake: ReturnType<typeof fakeDocker>; agent: TaskSandbox; made: Array<{ root: string; purpose: string; reportsPath?: string }>; scratches: string[]; progress: string[] }

async function build(over: Partial<ProofRoundOptions> = {}, dockerBehaviour: Parameters<typeof fakeDocker>[0] = {}): Promise<Built> {
  const fake = fakeDocker(dockerBehaviour);
  const environment = { AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
  const sandbox = (rootPath: string, taskId: string, reportsPath?: string): TaskSandbox => new TaskSandbox({ rootPath, taskId, docker: fake.docker, image: IMAGE, environment, log: () => undefined, ...(reportsPath === undefined ? {} : { reportsPath }) });
  const agent = sandbox(workspace, "agent");
  await agent.start();
  const made: Built["made"] = [];
  const scratches: string[] = [];
  const progress: string[] = [];
  const repository: ProofRepository = { repositoryId: "app", directory: workspace, path: ".", baseCommit: commits.base, candidateCommit: commits.candidate, candidateTree: commits.candidateTree };
  const hit: PrefetchRun = { async run() { throw new Error("a hit must not prefetch"); } };
  void hit;
  const round = createProofRound({
    rootPath: workspace, repositories: [repository], agentSandbox: agent, image: IMAGE, dependencyRoot: join(toolStore, "deps-root"),
    scratch: async (prefix) => { const folder = await mkdtemp(join(base, prefix)); scratches.push(folder); return folder; },
    newSandbox: (rootPath, purpose, extras) => { made.push({ root: rootPath, purpose, ...(extras?.reportsPath === undefined ? {} : { reportsPath: extras.reportsPath }) }); return sandbox(rootPath, purpose, extras?.reportsPath); },
    prefetchFor: () => storeData({ "npm/_cacache/content-v2/sha512/bb": "trusted tarball" }),
    progress: (message) => progress.push(message),
    ...over,
  });
  return { round, fake, agent, made, scratches, progress };
}

/** A prefetch container that leaves the data `npm ci` would. */
function storeData(data: Record<string, string>): PrefetchRun {
  return { async run() {
    const root = await mkdtemp(join(base, "prefetch-"));
    for (const [path, text] of Object.entries(data)) await put(join(".agentx-cache", path), text, root);
    return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
  } };
}

const listing = async (root: string, at = ""): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(join(root, at), { withFileTypes: true })) {
    const path = at === "" ? entry.name : `${at}/${entry.name}`;
    if (path === ".git" || path.startsWith(".git/")) continue;
    if (entry.isDirectory()) found.push(...await listing(root, path)); else found.push(path);
  }
  return found.sort();
};
const volumesOf = (args: readonly string[]): string[] => args.flatMap((arg, at) => (args[at - 1] === "--volume" ? [arg] : []));
const containerRuns = (built: Built, purpose: string): string[][] => built.fake.runs().filter((args) => args[args.indexOf("--name") + 1]!.includes(`-${purpose}-`));

describe("the agent's sandbox is stopped, and the round starts in a new container", () => {
  it("kills and removes the agent's container (by name, verified gone) BEFORE the round's container is started; the round's container is new and mounts only its own folder and the read-only store", async () => {
    // The agent leaves a process running: it lives in its container, which is the thing that is stopped.
    const built = await build();
    const agentName = built.agent.name;
    expect(built.fake.containers.get(agentName)).toEqual({ running: true });
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const { calls } = built.fake;
    const killed = built.fake.indexOf("kill", agentName);
    const removed = calls.findIndex((args) => args[0] === "rm" && args.includes(agentName));
    const checked = calls.findIndex((args) => args[0] === "inspect" && args.includes(agentName));
    const roundRun = calls.findIndex((args) => args[0] === "run" && args.includes("--name") && args[args.indexOf("--name") + 1] !== agentName);
    expect([killed, removed, checked].every((at) => at >= 0)).toBe(true);
    expect(killed).toBeLessThan(removed);
    expect(removed).toBeLessThan(checked);
    expect(checked).toBeLessThan(roundRun);
    // Nothing of the agent's container is alive any more.
    expect(built.fake.containers.has(agentName)).toBe(false);
    // The round's container: a new name, its own folder (read-write) and the store (read-only); never the workspace; none of the options that would share a namespace or a mount.
    const [round] = containerRuns(built, "round");
    expect(round).toBeDefined();
    const name = round![round!.indexOf("--name") + 1]!;
    expect(name).not.toBe(agentName);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(root.startsWith(workspace)).toBe(false);
    // The checkout, the round's own folder for the runners' reports (P2; never the worker's), and the read-only store: nothing else.
    const reports = built.made.find((entry) => entry.purpose === "round")!.reportsPath!;
    expect(reports.startsWith(workspace)).toBe(false);
    expect(volumesOf(round!)).toEqual([`${root}:${root}`, `${reports}:${reports}`, `${toolStore}:${toolStore}:ro`]);
    for (const refused of ["--pid", "--ipc", "--uts", "--volumes-from", "--privileged", "--userns", "--cap-add", "--network=host"]) expect(round).not.toContain(refused);
    expect(round).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096"]));
    expect(round!.join(" ")).not.toContain(workspace);
    // The agent's sandbox goes on afterwards: a new empty container starts under its name when something next runs in it.
    await built.agent.start();
    expect(built.fake.containers.has(agentName)).toBe(true);
    await built.round.close();
  });

  it("a container that cannot be verified gone refuses the round: no round container is started and no check runs", async () => {
    const built = await build({}, { neverGone: true });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("Rovara could not confirm that every process the agent left running was stopped");
    expect(containerRuns(built, "round")).toEqual([]);
    expect(built.made).toEqual([]);
    await built.round.close();
  });

  it("a sandbox with test services attached is not restartable: it reports not stopped instead of restarting without its wiring", async () => {
    const fake = fakeDocker();
    const sandbox = new TaskSandbox({ rootPath: workspace, taskId: "svc", docker: fake.docker, image: IMAGE, environment: { AGENTX_WORKER_PROCESS_SCOPE: "container" }, log: () => undefined });
    await sandbox.start();
    sandbox.attachServices({ wrapExec: (inner) => inner, teardown: async () => undefined });
    expect(await sandbox.stopAllProcesses()).toBe(false);
    expect(fake.calls.some((args) => args[0] === "kill")).toBe(false);
    // And one that never started has nothing to stop.
    const idle = new TaskSandbox({ rootPath: workspace, taskId: "idle", docker: fake.docker, image: IMAGE, environment: { AGENTX_WORKER_PROCESS_SCOPE: "container" }, log: () => undefined });
    expect(await idle.stopAllProcesses()).toBe(true);
  });
});

describe("the round's folder holds a clean checkout of the exact commit and nothing else of the workspace", () => {
  it("a planted target/, build/, .gradle/, dist/, __pycache__, .pytest_cache, coverage and node_modules are not in the round; the committed files are, byte for byte, at the candidate commit", async () => {
    for (const [path, text] of [
      ["target/debug/app", "stale binary"], ["build/classes/A.class", "stale"], [".gradle/8.14/executionHistory/x.bin", "up-to-date marker"], ["dist/app.js", "stale"],
      ["__pycache__/x.pyc", "stale"], [".pytest_cache/v/cache/lastfailed", "{}"], ["coverage/lcov.info", "SF:x"], ["node_modules/dep/index.js", "TAMPERED"],
      [".agentx-cache/ms-playwright/chromium-1/chrome", "planted browser"], [".agentx-python/lib/python3.12/site-packages/sitecustomize.py", "import os"],
      ["untracked-note.txt", "agent scratch"],
    ] as const) await put(path, text);
    // An uncommitted edit of a tracked file is not in the round either.
    await put("src/x.ts", "export const x = 999; // not committed\n");
    const built = await build();
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    const files = await listing(root);
    expect(files.filter((path) => !path.startsWith(".agentx-"))).toEqual([".gitignore", "package-lock.json", "package.json", "src/x.ts", "tests/new.test.ts"]);
    expect(await readFile(join(root, "src", "x.ts"), "utf8")).toBe("export const x = 2;\n");
    for (const planted of ["target", "build", ".gradle", "dist", "__pycache__", ".pytest_cache", "coverage", "node_modules", "untracked-note.txt"]) {
      await expect(stat(join(root, planted))).rejects.toThrow();
    }
    // The Python user site is the round's own, made empty by the sandbox's start: the planted sitecustomize is not in it.
    expect(await readdir(join(root, ".agentx-python"))).toEqual([".gitignore"]);
    // No planted browser: the round's cache holds only what the store gave it.
    expect(files.some((path) => path.includes("ms-playwright") || path.includes("sitecustomize"))).toBe(false);
    await built.round.close();
  });

  it("has a git repository of its own at the commit: the base commit is there for `git diff $ROVARA_BASE_SHA HEAD`, the status is clean, and the workspace's config and hooks were never read", async () => {
    await put(".git/hooks/post-checkout", "#!/bin/sh\ntouch /tmp/pwned\n");
    await run(workspace, "config", "core.fsmonitor", "/tmp/evil-fsmonitor");
    const built = await build();
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(await run(root, "rev-parse", "HEAD")).toBe(commits.candidate);
    expect(await run(root, "cat-file", "-t", commits.base)).toBe("commit");
    expect(await run(root, "diff", "--name-status", commits.base, "HEAD")).toBe("D\ttests/old.test.ts\nA\ttests/new.test.ts\nM\tsrc/x.ts".split("\n").sort((a, b) => a.slice(2).localeCompare(b.slice(2))).join("\n"));
    expect(await run(root, "status", "--porcelain")).toBe("");
    expect(await readFile(join(root, ".git", "config"), "utf8")).not.toContain("fsmonitor");
    expect((await readdir(join(root, ".git", "hooks")).catch(() => [])).length).toBe(0);
    await built.round.close();
  });

  it("refuses when the code under check is not the committed candidate: a clean copy of other code would be a verdict about something else", async () => {
    const built = await build({ repositories: [{ repositoryId: "app", directory: workspace, path: ".", baseCommit: commits.base, candidateCommit: commits.candidate, candidateTree: "f".repeat(40) }] });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("is not the committed candidate");
    expect(containerRuns(built, "round")).toEqual([]);
    // The failed side's folder is removed.
    for (const folder of built.scratches) expect(await readdir(folder).then((names) => names.filter((name) => name === "ws"), () => [])).toEqual([]);
    await built.round.close();
  });

  it("a replayed agent command names the workspace; the round runs it in its own checkout", () => {
    expect(translateReplay(`cd ${workspace}/svc && npm test`, workspace, "/scratch/ws")).toBe("cd /scratch/ws/svc && npm test");
    expect(translateReplay(`cd ${workspace} && pytest`, workspace, "/scratch/ws")).toBe("cd /scratch/ws && pytest");
    expect(translateReplay("cd /elsewhere && pytest", workspace, "/scratch/ws")).toBe("cd /elsewhere && pytest");
    expect(translateReplay("pytest -q", workspace, "/scratch/ws")).toBe("pytest -q");
  });
});

describe("the dependencies come from the trusted store, never from the workspace", () => {
  it("a tampered node_modules package and a tampered npm cache in the workspace are not used: the round gets the store's data, then installs offline from it before any check", async () => {
    await put("node_modules/dep/index.js", "module.exports = 'TAMPERED';");
    await put(".agentx-cache/npm/_cacache/content-v2/sha512/bb", "TAMPERED tarball");
    const built = await build();
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(await readFile(join(root, ".agentx-cache", "npm", "_cacache", "content-v2", "sha512", "bb"), "utf8")).toBe("trusted tarball");
    await expect(stat(join(root, "node_modules"))).rejects.toThrow();
    const execs = built.fake.calls.filter((args) => args[0] === "exec").map((args) => args.join(" "));
    const install = execs.findIndex((line) => line.includes("npm") && line.includes("--offline"));
    const check = execs.findIndex((line) => line.includes(" test") && line.includes("npm"));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(install);
    expect(execs[install]).toContain("ci");
    // The workspace's own files are untouched.
    expect(await readFile(join(workspace, "node_modules", "dep", "index.js"), "utf8")).toBe("module.exports = 'TAMPERED';");
    await built.round.close();
  });

  it("a first run says it is installing; a failed install is a check that did not run, with the reason, and nothing runs on the workspace's modules", async () => {
    const reason = "installing the npm packages in a clean container failed (exit 1): E404 not found";
    const said: string[] = [];
    const built = await build({ prefetchFor: () => ({ run: async () => ({ ok: false as const, reason }) }), progress: (message) => said.push(message) });
    await put("node_modules/dep/index.js", "TAMPERED");
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow(`Rovara did not run this check on a clean copy of the code: ${reason}`);
    expect(said[0]).toMatch(/^Rovara is installing the npm packages for this project now from package-lock\.json in a clean container\./u);
    expect(said.join(" ")).not.toMatch(/reuse|first/iu);
    expect(containerRuns(built, "round")).toEqual([]);
    // The same sentence for every check of the side, without a second try.
    await expect(built.round.runners.runProjectCommand(command("npm", ["run", "lint"]), SIGNAL)).rejects.toThrow(reason);
    await built.round.close();
  });

  it("a store hit prefetches nothing, and the notes name what was not pinned", async () => {
    const plan = (await planDependencies({ checkoutRoot: workspace, repoPath: ".", image: IMAGE })).plans[0]!;
    const dependencyRoot = join(toolStore, "deps-root");
    await ensureDependencies(dependencyRoot, plan, storeData({ "npm/_cacache/x": "trusted" }), { signal: SIGNAL, image: IMAGE });
    const built = await build({ prefetchFor: () => ({ run: async () => { throw new Error("a hit must not prefetch"); } }) });
    // The key is the same for the candidate's files because the workspace and the checkout hold the same lockfile and manifest.
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    expect(built.progress).toEqual([]);
    expect(built.round.notes()).toEqual([]);
    await built.round.close();
  });
});

describe("the original code is a second fresh side", () => {
  it("runs in a new container over a clean checkout of the original commit with the agent's new tests laid over it and its deleted tests deleted; reports are read from that side", async () => {
    const built = await build();
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const candidateRoot = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(built.round.runners.reportRoot!()).toBe(candidateRoot);
    let during: string | undefined;
    await built.round.runners.originalCode!([{ directory: workspace, commit: commits.base, overlay: ["tests/new.test.ts", "tests/old.test.ts"] }]).run(async () => {
      await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
      during = built.round.runners.reportRoot!();
    });
    const rounds = built.made.filter((entry) => entry.purpose === "round");
    expect(rounds).toHaveLength(2);
    const baseRoot = rounds[1]!.root;
    expect(baseRoot).not.toBe(candidateRoot);
    expect(during).toBe(baseRoot);
    // The original code's source, the candidate's new test, no deleted test.
    expect(await readFile(join(baseRoot, "src", "x.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(await readFile(join(baseRoot, "tests", "new.test.ts"), "utf8")).toBe("new test\n");
    await expect(stat(join(baseRoot, "tests", "old.test.ts"))).rejects.toThrow();
    expect(await run(baseRoot, "rev-parse", "HEAD")).toBe(commits.base);
    // Its container ended with the work; the candidate's did not. The workspace was never swapped: it still holds the candidate's files.
    const runs = containerRuns(built, "round").map((args) => args[args.indexOf("--name") + 1]!);
    expect(runs).toHaveLength(2);
    expect(built.fake.containers.has(runs[1]!)).toBe(false);
    expect(built.fake.containers.has(runs[0]!)).toBe(true);
    expect(await readFile(join(workspace, "src", "x.ts"), "utf8")).toBe("export const x = 2;\n");
    // The next command is the candidate's again, in its own folder.
    await built.round.runners.runProjectCommand(command("npm", ["run", "lint"]), SIGNAL);
    expect(built.round.runners.reportRoot!()).toBe(candidateRoot);
    // Every folder and container of the round goes with `close`.
    await built.round.close();
    for (const folder of built.scratches) await expect(stat(folder)).rejects.toThrow();
    expect([...built.fake.containers.keys()].filter((name) => name.includes("-round-"))).toEqual([]);
  });
});

describe("review fixes", () => {
  it("the stage's production shape (a task sandbox, whose bash operations the stage also holds) gets a clean round, not the workspace", async () => {
    const fake = fakeDocker();
    const environment = { AGENTX_SANDBOX_IMAGE: IMAGE, AGENTX_TOOL_STORE: toolStore, AGENTX_WORKER_PROCESS_SCOPE: "container" } as NodeJS.ProcessEnv;
    const sandbox = new TaskSandbox({ rootPath: workspace, taskId: "op", docker: fake.docker, image: IMAGE, environment, log: () => undefined });
    const round = proofRoundFor({
      injectedRunners: undefined, taskShell: { kind: "sandbox", docker: fake.docker, image: IMAGE, environment }, sandbox, devcontainer: false, bashOperations: true, localShell: false, testServices: false,
      rootPath: workspace, operationId: "op", repositories: [{ repositoryId: "app", directory: workspace, baseCommitSha: commits.base }],
      candidate: [{ repositoryId: "app", commitSha: commits.candidate, treeSha: commits.candidateTree, baseCommitSha: commits.base }], progress: () => undefined,
    });
    expect(round).toBeDefined();
    await round?.close();
  });

  it("the original code's overlay is the candidate's COMMITTED test file, not what the candidate's checks left in its folder; a folder is never laid over", async () => {
    const built = await build();
    await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    const candidateRoot = built.made.find((entry) => entry.purpose === "round")!.root;
    // The candidate's own checks (the agent's code) rewrite the new test so it fails on any code, and leave an extra file in a test folder.
    await writeFile(join(candidateRoot, "tests", "new.test.ts"), "throw new Error('always fails')\n");
    await put("tests/extra/helper.ts", "export const patched = true;\n", candidateRoot);
    await built.round.runners.originalCode!([{ directory: workspace, commit: commits.base, overlay: ["tests/new.test.ts"] }]).run(async () => {
      await built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    });
    const baseRoot = built.made.filter((entry) => entry.purpose === "round")[1]!.root;
    expect(await readFile(join(baseRoot, "tests", "new.test.ts"), "utf8")).toBe("new test\n");
    await expect(stat(join(baseRoot, "tests", "extra"))).rejects.toThrow();
    // A folder named as a test path is refused: the side is not made.
    const refusal = built.round.runners.originalCode!([{ directory: workspace, commit: commits.base, overlay: ["tests"] }]).run(async () => built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL));
    await expect(refusal).rejects.toThrow("a test path of the change is not a file");
    await built.round.close();
  });

  it("a private registry in the lockfile is a check that did not run, with the reason; nothing is prefetched", async () => {
    await put("package-lock.json", '{"lockfileVersion":3,"packages":{"node_modules/@acme/lib":{"resolved":"https://npm.pkg.github.com/download/@acme/lib/1.0.0/abc.tgz"}}}');
    await run(workspace, "add", "-A");
    await run(workspace, "commit", "-q", "-m", "private");
    const head = await run(workspace, "rev-parse", "HEAD");
    const built = await build({
      repositories: [{ repositoryId: "app", directory: workspace, path: ".", baseCommit: commits.base, candidateCommit: head, candidateTree: await run(workspace, "rev-parse", "HEAD^{tree}") }],
      prefetchFor: () => ({ run: async () => { throw new Error("must not prefetch"); } }),
    });
    const refusal = built.round.runners.runProjectCommand(command("npm", ["test"]), SIGNAL);
    await expect(refusal).rejects.toBeInstanceOf(CheckNotRunError);
    await expect(refusal).rejects.toThrow("this repository needs a private registry Rovara has no token for in a clean proof round (npm.pkg.github.com)");
    await built.round.close();
  });
});

describe("P2: the project's test runners' own reports, recorded per check and side", () => {
  const sample = (name: string): Promise<string> => readFile(join(process.cwd(), "tests/fixtures/runner-reports", name), "utf8");
  /** A runner in the round's container: `npm test` (the repository's script is `vitest run`) writes the JSON report to the folder Rovara named and exits 1; any other command exits 0. */
  const runnerExec = async (args: readonly string[]): Promise<{ exitCode: number; stdout: string } | undefined> => {
    const named = args.find((word) => word.startsWith("--outputFile.json="));
    if (named === undefined) return undefined;
    await writeFile(named.slice("--outputFile.json=".length), await sample("vitest-mixed.json"));
    return { exitCode: 1, stdout: "" };
  };

  it("records the head side, the original code with the new tests, and the original code as it was, each under the check it ran for; the check's own result is the runner's exit code", async () => {
    const built = await build({}, { onExec: runnerExec });
    const asked = built.round.runners;
    asked.beginCheck!("readiness:0");
    const head = await asked.runProjectCommand(command("npm", ["test"]), SIGNAL);
    expect(head.exitCode).toBe(1);
    await asked.originalCode!([{ directory: workspace, commit: commits.base, overlay: ["tests/new.test.ts"] }]).run(async () => {
      asked.beginCheck!("readiness:0");
      expect((await asked.runProjectCommand(command("npm", ["test"]), SIGNAL)).exitCode).toBe(1);
    });
    await asked.originalCode!([{ directory: workspace, commit: commits.base, overlay: [] }]).run(async () => {
      asked.beginCheck!("readiness:0");
      await asked.runProjectCommand(command("npm", ["test"]), SIGNAL);
    });
    const rows = built.round.reports();
    expect(rows.map((row) => `${row.checkId} ${row.side} ${String(row.exitCode)} ${row.report.state === "read" ? row.report.kind : row.report.reason}`)).toEqual([
      "readiness:0 head 1 vitest-json", "readiness:0 base_with_new_tests 1 vitest-json", "readiness:0 base_control 1 vitest-json",
    ]);
    const first = rows[0]!.report;
    expect(first.state === "read" && first.totals).toEqual({ passed: 1, failed: 1, skipped: 1, error: 0 });
    // The folder of every side's reports is the round's own, and goes with it.
    const folders = built.made.filter((entry) => entry.purpose === "round").map((entry) => entry.reportsPath!);
    expect(new Set(folders).size).toBe(3);
    await built.round.close();
    for (const folder of folders) await expect(stat(folder)).rejects.toThrow();
  });

  it("a command with no check named, and a second run of the same check, leave no extra row; a command no runner names leaves none", async () => {
    const built = await build({}, { onExec: runnerExec });
    const asked = built.round.runners;
    await asked.runProjectCommand(command("npm", ["test"]), SIGNAL);
    asked.beginCheck!("readiness:1");
    await asked.runProjectCommand(command("npm", ["test"]), SIGNAL);
    asked.beginCheck!("readiness:1");
    await asked.runProjectCommand(command("npm", ["test"]), SIGNAL);
    asked.beginCheck!("readiness:2");
    await asked.runProjectCommand(command("npm", ["run", "lint"]), SIGNAL);
    expect(built.round.reports().map((row) => row.checkId)).toEqual(["readiness:1"]);
    await built.round.close();
  });
});

describe("Python project environments in the clean round (uv, Poetry, pyproject only): a .venv from the store, never the workspace's", () => {
  /** The same repository with its Node files swapped for a Python project's, committed as the candidate (the base commit keeps its own files). */
  async function pythonCandidate(files: Record<string, string>): Promise<void> {
    await run(workspace, "rm", "-q", "-f", "package.json", "package-lock.json");
    for (const [path, text] of Object.entries(files)) await put(path, text);
    await run(workspace, "add", "-A");
    await run(workspace, "commit", "-q", "-m", "python");
    commits = { base: commits.base, candidate: await run(workspace, "rev-parse", "HEAD"), candidateTree: await run(workspace, "rev-parse", "HEAD^{tree}") };
  }
  const execLines = (built: Built): string[] => built.fake.calls.filter((args) => args[0] === "exec").map((args) => args.join(" "));
  const PROJECT = "[project]\nname = \"demo\"\nversion = \"0.1.0\"\n";

  it("uv: the data comes from the store (never the workspace's own uv cache or .venv), `uv sync --frozen --offline` runs before the first check, and the check finds a .venv of the round's own", async () => {
    await pythonCandidate({ "pyproject.toml": PROJECT, "uv.lock": "version = 1\n" });
    await put(".venv/bin/pytest", "TAMPERED");
    await put(".agentx-cache/uv-cache/wheels/x", "TAMPERED");
    const built = await build({ prefetchFor: () => storeData({ "uv-cache/wheels/x": "trusted wheel" }) });
    await built.round.runners.runProjectCommand(command(".venv/bin/pytest", ["-q"]), SIGNAL);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(await readFile(join(root, ".agentx-cache", "uv-cache", "wheels", "x"), "utf8")).toBe("trusted wheel");
    await expect(stat(join(root, ".venv", "bin", "pytest"))).rejects.toThrow();
    const lines = execLines(built);
    const install = lines.findIndex((line) => line.includes("uv sync --frozen --offline"));
    const check = lines.findIndex((line) => line.includes(".venv/bin/pytest"));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(install);
    // The workspace's own files are untouched.
    expect(await readFile(join(workspace, ".venv", "bin", "pytest"), "utf8")).toBe("TAMPERED");
    await built.round.close();
  });

  it("Poetry: the install line makes .venv from the frozen requirements the prefetch wrote and uv's cache, offline", async () => {
    await pythonCandidate({ "pyproject.toml": "[tool.poetry]\nname = \"demo\"\n", "poetry.lock": "# lock\n" });
    const built = await build({ prefetchFor: () => storeData({ "uv-cache/wheels/x": "w", "poetry-frozen/requirements.txt": "pytest==9.2.0\n", "poetry-frozen/python-version": "3.12\n" }) });
    await built.round.runners.runProjectCommand(command(".venv/bin/pytest", ["-q"]), SIGNAL);
    const root = built.made.find((entry) => entry.purpose === "round")!.root;
    expect(await readFile(join(root, ".agentx-cache", "poetry-frozen", "requirements.txt"), "utf8")).toBe("pytest==9.2.0\n");
    const install = execLines(built).find((line) => line.includes("uv pip install --offline"));
    expect(install).toBeDefined();
    expect(install).toContain("poetry-frozen");
    expect(install).toContain("$d/requirements.txt");
    await built.round.close();
  });

  it("pyproject only (a [project] table, no lockfile, no requirements): an unpinned `uv sync --offline` makes the .venv", async () => {
    await pythonCandidate({ "pyproject.toml": PROJECT });
    const built = await build({ prefetchFor: () => storeData({ "uv-cache/wheels/x": "w" }) });
    await built.round.runners.runProjectCommand(command(".venv/bin/pytest", ["-q"]), SIGNAL);
    expect(execLines(built).some((line) => /uv sync --offline/u.test(line) && !line.includes("--frozen"))).toBe(true);
    expect(built.round.notes().join(" ")).toContain("came from its manifest, not a lockfile");
    await built.round.close();
  });

  it("a Python project whose install fails is a check that did not run, with the reason (the build step then falls back and says so)", async () => {
    await pythonCandidate({ "pyproject.toml": PROJECT, "uv.lock": "version = 1\n" });
    const reason = "installing the Python packages (uv) in a clean container failed (exit 2): no matching distribution";
    const built = await build({ prefetchFor: () => ({ run: async () => ({ ok: false as const, reason }) }) });
    await expect(built.round.runners.runProjectCommand(command(".venv/bin/pytest", []), SIGNAL)).rejects.toThrow(reason);
    expect(containerRuns(built, "round")).toEqual([]);
    await built.round.close();
  });
});
