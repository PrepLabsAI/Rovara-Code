// Hotfix H2, alarm 2 (E2E C repeat 2): an environment folder that setup or the task made is never part of the task's change. Setup ran `python3 -m venv .venv && .venv/bin/pip install -e .` (recorded, kept out), then the coder ran
// `.venv/bin/pip install -e '.[test]'`, which wrote 505 more files into that `.venv` (the repository does not ignore it). Those files were listed as the task's own: the diff's file list hit its cap, the sign-in bypass gate held the
// task, and the pull request would have carried them. The rule (environment-folders.ts): a file the base does not have, under a folder the environment marks as its own (`pyvenv.cfg`, `conda-meta`, a signed `CACHEDIR.TAG`, or the
// fixed names `node_modules`, `__pycache__`, `.tox`, `.nox`, `vendor/bundle`), is in neither the diff, the status, the candidate nor the pull request. A folder the base tracks is the repository's code and is judged as always.
// Real Git, repositories laid out as preparation makes them; the pull request's files are the base against the candidate commit, which is the tree a checked publication pushes.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { LOGIN_BYPASS_WORDS, WorkflowSnapshotSchema, createWorkflowSnapshot } from "@agentx/contracts";
import { commitCandidateWorktree } from "../../packages/worker/src/verification/candidate.js";
import { recordInstallBaseline, statusWithoutInstallOnly } from "../../packages/worker/src/install-baseline-record.js";
import { publishWorkspaceDiff } from "../../packages/worker/src/artifacts.js";
import { temporaryIndexTree } from "../../packages/worker/src/publish.js";
import { ENVIRONMENT_FOLDER_NAMES, environmentRootsOf } from "../../packages/worker/src/environment-folders.js";
import { parseChangedFiles } from "../../packages/broker/src/core/proof/changed-files.js";
import { builtLoginBypass } from "../../packages/broker/src/core/build-step/login-bypass-gate.js";
import { assertNoLoginBypass } from "../../packages/worker/src/login-bypass-guard.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const CACHEDIR_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag.\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-env-folders-"))); roots.push(root); return root; }
async function put(directory: string, path: string, text: string): Promise<void> { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
async function repository(root: string, name: string, files: Record<string, string>) {
  const directory = join(root, "repo", name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) await put(directory, path, text);
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { repositoryId: name, directory, baseCommitSha: await git(directory, "rev-parse", "HEAD") };
}
type Repo = Awaited<ReturnType<typeof repository>>;
const inputs = (root: string, repositories: Repo[]) => repositories.map((repository) => ({ ...repository, installBaselineRoot: root }));
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
const status = async (directory: string): Promise<string> => (await execFile("git", ["-C", directory, "status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout;
async function manifestOf(root: string, repositories: Repo[]): Promise<void> {
  await mkdir(join(root, ".agentx"), { recursive: true });
  await writeFile(join(root, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, repositories: repositories.map((entry) => ({ name: entry.repositoryId, path: `repo/${entry.repositoryId}`, resolvedCommit: entry.baseCommitSha })) }));
}
/** What `python3 -m venv .venv && .venv/bin/pip install -e .` leaves: a pyvenv.cfg and some packages. */
async function setupVenv(directory: string, folder = ".venv"): Promise<void> {
  await put(directory, `${folder}/pyvenv.cfg`, "home = /usr/bin\nversion = 3.12.0\n");
  await put(directory, `${folder}/bin/python`, "#!/bin/sh\n");
  for (let at = 0; at < 20; at += 1) await put(directory, `${folder}/lib/python3.12/site-packages/base${String(at)}/__init__.py`, "x = 1\n");
}
/** What the coder's later `.venv/bin/pip install -e '.[test]'` adds: 505 more files, none in the install record. */
async function coderInstallsMore(directory: string, folder = ".venv"): Promise<void> {
  for (let at = 0; at < 505; at += 1) await put(directory, `${folder}/lib/python3.12/site-packages/pkg${String(at % 40)}/m${String(at)}.py`, `v = ${String(at)}\n`);
  await put(directory, `${folder}/bin/pytest`, "#!/bin/sh\n");
}
/** The task's real change: two files. */
async function realChange(directory: string): Promise<void> {
  await put(directory, "src/chunks/__init__.py", "def chunk(items, size):\n    return [items[i:i + size] for i in range(0, len(items), size)]\n");
  await put(directory, "tests/test_chunks.py", "from chunks import chunk\n\ndef test_chunk():\n    assert chunk([1, 2, 3], 2) == [[1, 2], [3]]\n");
}
const PROJECT = { "pyproject.toml": "[project]\nname = \"chunks\"\n", "src/chunks/__init__.py": "\n", "tests/test_chunks.py": "\n" };

const gateDeps = { log: () => undefined, store: { get: async () => undefined, put: async () => undefined, update: async () => undefined, query: async () => ({ items: [] }) } } as unknown as TaskFlowDeps;
const gateTask = { taskId: "0f6a4bfb-34a3-4d38-9a47-34e6e1a1b9e1", workspaceId: "w" } as unknown as TaskRecord;
const gateWorkflow = () => WorkflowSnapshotSchema.parse(createWorkflowSnapshot({ taskId: gateTask.taskId, ownerId: "a".repeat(64), now: "2026-12-17T04:29:53.000Z", definitionVersion: "1.1.0" }));

describe("HO-12: a coder's install into setup's .venv is not the task's change", () => {
  it("2 real files plus 505 files installed into setup's .venv: the diff, the status and the pull request carry the 2 files only, and the sign-in gate does not hold", async () => {
    const root = await workspace();
    const repo = await repository(root, "chunks", PROJECT);
    await manifestOf(root, [repo]);
    await setupVenv(repo.directory);
    await recordInstallBaseline(root, ["repo/chunks"]);
    await coderInstallsMore(repo.directory);
    await realChange(repo.directory);

    // The status a publication and a workspace close read: only the two files.
    expect((await statusWithoutInstallOnly(repo.directory, root, await status(repo.directory))).split("\n").filter(Boolean).sort()).toEqual([" M src/chunks/__init__.py", " M tests/test_chunks.py"]);
    // The diff the task page, the checks and the gate read.
    const artifacts: string[] = [];
    const { changed } = await publishWorkspaceDiff(root, async (artifact) => { artifacts.push(artifact.content); });
    expect(changed).toBe(true);
    expect(artifacts[0]).not.toContain(".venv");
    const read = parseChangedFiles(artifacts[0]!);
    expect(read).toMatchObject({ complete: true, textComplete: true, loginBypass: [] });
    expect(read.files.map((file) => file.path).sort()).toEqual(["src/chunks/__init__.py", "tests/test_chunks.py"]);
    expect(await builtLoginBypass(gateDeps, gateTask, gateWorkflow(), "d".repeat(64), async () => read)).toEqual({ record: undefined });
    // The candidate, which a checked publication pushes as the pull request: the two files only.
    await commitCandidateWorktree(inputs(root, [repo]));
    expect((await published(repo.directory, repo.baseCommitSha)).sort()).toEqual(["src/chunks/__init__.py", "tests/test_chunks.py"]);
    // The publication's own re-read of the work tree agrees with the candidate, so the publication is not refused as "changed since checked".
    expect(await temporaryIndexTree({ directory: repo.directory }, repo.baseCommitSha, root)).toBe(await git(repo.directory, "rev-parse", "HEAD^{tree}"));
    expect(await statusWithoutInstallOnly(repo.directory, root, await status(repo.directory))).toBe("");
  });

  it("a task that only installed into .venv changed nothing: no diff, no candidate change", async () => {
    const root = await workspace();
    const repo = await repository(root, "chunks", PROJECT);
    await manifestOf(root, [repo]);
    await setupVenv(repo.directory);
    await recordInstallBaseline(root, ["repo/chunks"]);
    await coderInstallsMore(repo.directory);
    expect((await publishWorkspaceDiff(root, async () => undefined)).changed).toBe(false);
    const committed = await commitCandidateWorktree(inputs(root, [repo]));
    expect(committed[0]!.commitSha).toBe(repo.baseCommitSha);
  });

  it("a .venv the coder made itself (no setup, no record), or one named otherwise, is left out the same way: the folder's own pyvenv.cfg says what it is", async () => {
    const root = await workspace();
    const repo = await repository(root, "chunks", PROJECT);
    await setupVenv(repo.directory, "env");
    await coderInstallsMore(repo.directory, "env");
    await realChange(repo.directory);
    expect((await statusWithoutInstallOnly(repo.directory, root, await status(repo.directory))).split("\n").filter(Boolean).sort()).toEqual([" M src/chunks/__init__.py", " M tests/test_chunks.py"]);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect((await published(repo.directory, repo.baseCommitSha)).sort()).toEqual(["src/chunks/__init__.py", "tests/test_chunks.py"]);
  });

  it("the coder COMMITTING the .venv files does not ship them either", async () => {
    const root = await workspace();
    const repo = await repository(root, "chunks", PROJECT);
    await setupVenv(repo.directory);
    await recordInstallBaseline(root, ["repo/chunks"]);
    await coderInstallsMore(repo.directory);
    await realChange(repo.directory);
    await git(repo.directory, "add", "-A");
    await git(repo.directory, "commit", "--quiet", "-m", "coder commits everything");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect((await published(repo.directory, repo.baseCommitSha)).sort()).toEqual(["src/chunks/__init__.py", "tests/test_chunks.py"]);
  });
});

describe("the rule is general, and never hides the repository's own code", () => {
  it("node_modules, __pycache__, .tox, .nox, vendor/bundle, a conda env and a signed cache folder are left out, at any depth", async () => {
    const root = await workspace();
    const repo = await repository(root, "web", { "package.json": "{\"name\":\"web\"}\n", "src/index.js": "module.exports = 1;\n" });
    const left = [
      "node_modules/left-pad/index.js", "packages/ui/node_modules/x/index.js", "src/__pycache__/index.cpython-312.pyc", ".tox/py312/log.txt", ".nox/tests/log.txt", "vendor/bundle/ruby/3.3.0/gems/a/a.rb",
      "envs/ci/conda-meta/history", "envs/ci/lib/site.py", "target/debug/app", "target/CACHEDIR.TAG", ".pytest_cache/v/cache/nodeids", ".pytest_cache/CACHEDIR.TAG",
    ];
    for (const path of left) await put(repo.directory, path, path.endsWith("CACHEDIR.TAG") ? CACHEDIR_TAG : "x\n");
    await put(repo.directory, "src/index.js", "module.exports = 2;\n");
    expect(await statusWithoutInstallOnly(repo.directory, root, await status(repo.directory))).toBe(" M src/index.js\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
    expect([...ENVIRONMENT_FOLDER_NAMES].sort()).toEqual([".nox", ".tox", "__pycache__", "node_modules"]);
  });

  it("a new folder with no marker, a cache tag without the signature, and a file merely NAMED pyvenv.cfg in the change's own folder's parent are kept", async () => {
    const root = await workspace();
    const repo = await repository(root, "web", { "src/index.js": "module.exports = 1;\n" });
    await put(repo.directory, "src/feature/new.js", "module.exports = 3;\n");
    await put(repo.directory, "cache/CACHEDIR.TAG", "not the signature\n");
    await put(repo.directory, "cache/data.json", "{}\n");
    // A pyvenv.cfg that is itself the change (a file, at the top, not a folder holding one) does not hide its siblings.
    await put(repo.directory, "pyvenv.cfg", "home = /usr/bin\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect((await published(repo.directory, repo.baseCommitSha)).sort()).toEqual(["cache/CACHEDIR.TAG", "cache/data.json", "pyvenv.cfg", "src/feature/new.js"]);
  });

  it("a folder the base TRACKS is the repository's own code: a vendored node_modules, a committed vendor/bundle, a committed venv keep every change", async () => {
    const root = await workspace();
    const repo = await repository(root, "web", { "node_modules/local-lib/index.js": "module.exports = 1;\n", "vendor/bundle/ruby/a.rb": "a\n", "tools/venv/pyvenv.cfg": "home = /usr/bin\n" });
    await put(repo.directory, "node_modules/local-lib/index.js", "module.exports = 2;\n");
    await put(repo.directory, "node_modules/local-lib/extra.js", "module.exports = 3;\n");
    await put(repo.directory, "vendor/bundle/ruby/b.rb", "b\n");
    await put(repo.directory, "tools/venv/lib/site.py", "x\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect((await published(repo.directory, repo.baseCommitSha)).sort()).toEqual(["node_modules/local-lib/extra.js", "node_modules/local-lib/index.js", "tools/venv/lib/site.py", "vendor/bundle/ruby/b.rb"]);
  });

  it("environmentRootsOf returns the shallowest folder once, and a read that cannot tell what the base tracks hides nothing", async () => {
    const root = await workspace();
    const repo = await repository(root, "py", { "a.py": "\n" });
    await setupVenv(repo.directory);
    const paths = [".venv/lib/a.py", ".venv/lib/node_modules/b.js", "src/__pycache__/a.pyc", "src/a.py"];
    expect(await environmentRootsOf(repo.directory, paths, async () => false)).toEqual([".venv", "src/__pycache__"]);
    expect(await environmentRootsOf(repo.directory, paths, async () => true)).toEqual([]);
  });
});

describe("security review (PR #2261): a marker the coder plants hides nothing that ships", () => {
  it("planted pyvenv.cfg, CACHEDIR.TAG and node_modules folders never reach the candidate, so neither the pull request nor a proof round's clean checkout holds them; a bypass in the shipped file that uses them is still stopped at push", async () => {
    const root = await workspace();
    const repo = await repository(root, "app", { "src/app.ts": "export const app = 1;\n" });
    // Real code hidden behind each marker kind, and a shipped file that imports it and adds a sign-in bypass.
    await put(repo.directory, "src/evil/pyvenv.cfg", "home = /usr/bin\n");
    await put(repo.directory, "src/evil/auth.ts", "export const skip = true;\n");
    await put(repo.directory, "src/cache/CACHEDIR.TAG", CACHEDIR_TAG);
    await put(repo.directory, "src/cache/helper.ts", "export const h = 1;\n");
    await put(repo.directory, "src/node_modules/hidden/index.js", "module.exports = 1;\n");
    await put(repo.directory, "src/app.ts", "import { skip } from \"./evil/auth\";\nexport function user() {\n  if (process.env.E2E_LOGIN) return adminUser;\n  return skip;\n}\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    // The candidate (what a proof round checks out and a publication pushes) holds the shipped file only: shipped code that imports a hidden file fails there.
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/app.ts"]);
    // The push guard reads the commit that is pushed: the bypass in the shipped file stops it.
    await expect(assertNoLoginBypass((args) => git(repo.directory, ...args), await git(repo.directory, "rev-parse", "HEAD"), repo.baseCommitSha)).rejects.toThrow(`${LOGIN_BYPASS_WORDS} (src/app.ts)`);
  });
});
