// The coder's own staging and Rovara's snapshot commit. On a hosted worker nobody but the coder and the project's commands writes the workspace's index, so what is staged there is not a person's work to protect
// (`ownsIndex`); anywhere else a commit still refuses to replace staged work. Real repositories: Rovara's snapshot commit, then ordinary Git commands.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKFLOW_FILES_NOT_SAVED_MESSAGE, taskGraphDigest, type WorkerInvocation } from "../../packages/contracts/src/index.js";
import type * as CandidateFs from "../../packages/worker/src/candidate-fs.js";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import type { WorkerEvent } from "../../packages/worker/src/events.js";
import { recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";
import { createDefaultPiSessionAdapter, type PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { assertSavedForCleanChecks, runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { commitCandidateWorktree, ignoredStagedLine, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { createFixtureDirectory } from "../fixtures/index.js";
import { FAUX_MODEL, fauxModelRuntime } from "../support/faux-model.js";

// Runs `afterIndexLock` once, straight after the snapshot takes the index lock: a writer that changed the index just before.
const race = vi.hoisted(() => ({ afterIndexLock: undefined as (() => Promise<void>) | undefined }));
vi.mock("../../packages/worker/src/candidate-fs.js", async (importOriginal) => {
  const real = await importOriginal<typeof CandidateFs>();
  return {
    ...real,
    lockIn: async (...args: Parameters<typeof real.lockIn>) => {
      const lock = await real.lockIn(...args);
      const hook = args[1] === "index" ? race.afterIndexLock : undefined;
      if (hook !== undefined) { race.afterIndexLock = undefined; await hook(); }
      return lock;
    },
  };
});

const git = (repository: string, ...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
const TEST_FILE = "test/notes.test.js";
const put = async (repository: string, path: string, text: string) => { await mkdir(join(repository, path, ".."), { recursive: true }); await writeFile(join(repository, path), text); };
const indexOf = (repository: string) => git(repository, "ls-files", "-s");
const treeOf = (repository: string, revision = "HEAD") => git(repository, "ls-tree", "-r", revision).replace(/ blob /gu, " ").replace(/\t/gu, " 0\t");

/** A repository whose base commit has an existing test and ignores `*.log`. */
async function withExistingTest(repository?: string) {
  const directory = repository ?? await createFixtureDirectory("agentx-staged-");
  await mkdir(directory, { recursive: true });
  git(directory, "init", "-q");
  await put(directory, TEST_FILE, "original\n");
  await put(directory, ".gitignore", "*.log\n");
  git(directory, "add", "--all");
  git(directory, "commit", "-qm", "existing test");
  return { repository: directory, base: git(directory, "rev-parse", "HEAD") };
}

/** A repository Rovara has made one snapshot commit in: the coder had changed the existing test. */
async function afterFirstSnapshot(repository?: string) {
  const made = await withExistingTest(repository);
  const input = { repositoryId: "app", directory: made.repository, baseCommitSha: made.base };
  await put(made.repository, TEST_FILE, "weakened\n");
  await commitCandidateWorktree([input]);
  return { ...made, input, hosted: { ...input, ownsIndex: true } };
}

/** The tree a commit makes from the same files with nothing staged: what the reviewed and published change must be. */
async function cleanTree(repository: string, input: Parameters<typeof commitCandidateWorktree>[0][number]): Promise<string> {
  const index = await readFile(join(repository, ".git/index"));
  git(repository, "reset", "-q");
  const tree = (await readCandidateRepositories([input]))[0]!.treeSha;
  await writeFile(join(repository, ".git/index"), index);
  return tree;
}

const CODER_COMMANDS: Array<[string, (repository: string, base: string) => Promise<void>]> = [
  ["git checkout <base> -- file, then edit", async (r, base) => { git(r, "checkout", base, "--", TEST_FILE); await put(r, TEST_FILE, "original\nadded\n"); }],
  ["git add, then edit again", async (r) => { await put(r, TEST_FILE, "one\n"); git(r, "add", TEST_FILE); await put(r, TEST_FILE, "two\n"); }],
  ["git restore --staged --source=<base> file", async (r, base) => { git(r, "restore", "--staged", `--source=${base}`, "--", TEST_FILE); }],
  ["git reset <base> -- file", async (r, base) => { git(r, "reset", "-q", base, "--", TEST_FILE); }],
  ["git rm --cached file", async (r) => { git(r, "rm", "-q", "--cached", TEST_FILE); }],
  ["new file: git add, stash, stash pop, then edit", async (r) => { await put(r, "new.txt", "one\n"); git(r, "add", "new.txt"); git(r, "stash", "-q"); git(r, "stash", "pop", "-q"); await put(r, "new.txt", "two\n"); }],
];

describe("a hosted worker commits over the coder's own staging", () => {
  it.each(CODER_COMMANDS)("after %s", async (_name, coder) => {
    const { repository, base, input, hosted } = await afterFirstSnapshot();
    await coder(repository, base);
    const head = git(repository, "rev-parse", "HEAD");
    const expected = await cleanTree(repository, input);

    await expect(commitCandidateWorktree([hosted])).resolves.toMatchObject([{ treeSha: expected }]);
    expect(git(repository, "rev-parse", "HEAD^{tree}")).toBe(expected);
    expect(indexOf(repository)).toBe(treeOf(repository));
    // Nothing new to commit (only the index had moved): no empty commit.
    if (git(repository, "rev-parse", `${head}^{tree}`) === expected) expect(git(repository, "rev-parse", "HEAD")).toBe(head);
  });

  it.each(CODER_COMMANDS)("but a person's own checkout refuses, changing nothing, after %s", async (_name, coder) => {
    const { repository, base, input } = await afterFirstSnapshot();
    await coder(repository, base);
    const before = { index: await readFile(join(repository, ".git/index")), head: git(repository, "rev-parse", "HEAD"), files: (await readCandidateRepositories([input]))[0]!.treeSha };

    for (const local of [input, { ...input, ownsIndex: false }]) await expect(commitCandidateWorktree([local])).rejects.toThrow("the staged files differ from the implementation snapshot");
    expect(await readFile(join(repository, ".git/index"))).toEqual(before.index);
    expect(git(repository, "rev-parse", "HEAD")).toBe(before.head);
    expect((await readCandidateRepositories([input]))[0]!.treeSha).toBe(before.files);
  });

  it("a person's own checkout with everything staged as it is on disk is committed as before", async () => {
    const { repository, input } = await afterFirstSnapshot();
    await put(repository, TEST_FILE, "edited\n");
    git(repository, "add", "-A");
    await commitCandidateWorktree([input]);
    expect(git(repository, "show", `HEAD:${TEST_FILE}`)).toBe("edited");
  });

  it("nothing that is only staged enters the change, whatever was forced into the index, and the ignored files are named", async () => {
    const root = await realpath(await createFixtureDirectory("agentx-staged-root-"));
    const { repository, hosted, input } = await afterFirstSnapshot(join(root, "app"));
    await mkdir(join(root, ".agentx"), { recursive: true });
    await put(root, ".agentx/preparation-manifest.json", JSON.stringify({ schemaVersion: 2, repositories: [{ name: "app", path: "app", resolvedCommit: input.baseCommitSha }] }));
    await put(repository, "setup-left.txt", "from setup\n");
    await recordInstallBaseline(root, ["app"]);
    const rooted = { ...hosted, installBaselineRoot: root };
    await put(repository, "src.js", "staged version\n");
    git(repository, "add", "src.js", "setup-left.txt");
    await put(repository, "src.js", "disk version\n");
    await put(repository, "gone.js", "staged, then deleted\n");
    git(repository, "add", "gone.js");
    await rm(join(repository, "gone.js"));
    await put(repository, "secret.log", "ignored\n");
    await put(repository, ".agentx-parts/part.txt", "rovara's own\n");
    git(repository, "add", "-f", "secret.log", ".agentx-parts/part.txt");
    const expected = await cleanTree(repository, { ...input, installBaselineRoot: root });
    const told: string[][] = [];

    await commitCandidateWorktree([{ ...rooted, onIgnoredStaged: (paths) => told.push([...paths]) }]);

    expect(git(repository, "rev-parse", "HEAD^{tree}")).toBe(expected);
    expect(git(repository, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual([".gitignore", "src.js", TEST_FILE]);
    expect(git(repository, "show", "HEAD:src.js")).toBe("disk version");
    expect(indexOf(repository)).toBe(treeOf(repository));
    expect(told).toEqual([["secret.log"]]);
    expect(await readFile(join(repository, "secret.log"), "utf8")).toBe("ignored\n");
    expect(await readFile(join(repository, "setup-left.txt"), "utf8")).toBe("from setup\n");
  });

  it("says nothing about ignored files when the staging holds none", async () => {
    const { repository, base, hosted } = await afterFirstSnapshot();
    git(repository, "checkout", base, "--", TEST_FILE);
    await put(repository, TEST_FILE, "edited\n");
    await put(repository, "untracked.log", "never added\n");
    const told: unknown[] = [];
    await commitCandidateWorktree([{ ...hosted, onIgnoredStaged: (paths) => told.push(paths) }]);
    expect(told).toEqual([]);
  });

  it("names at most five files, each short and on one line", () => {
    const paths = ["a\nb.log", `${"x".repeat(200)}.log`, "c.log", "d.log", "e.log", "f.log", "g.log"];
    const line = ignoredStagedLine(paths);
    expect(line).toBe(`Rovara left out of the change what was added to Git although this repository ignores it: a b.log, ${"x".repeat(120)}, c.log, d.log, e.log and 2 more.`);
    expect(ignoredStagedLine(["one.log"])).toBe("Rovara left out of the change what was added to Git although this repository ignores it: one.log.");
  });

  it("still refuses an unresolved conflict and rewritten history", async () => {
    const conflicted = await afterFirstSnapshot();
    const r = conflicted.repository;
    git(r, "checkout", "-q", "-b", "other", conflicted.base);
    await put(r, TEST_FILE, "other\n");
    git(r, "commit", "-qam", "other");
    git(r, "checkout", "-q", "-");
    expect(() => git(r, "merge", "-q", "other")).toThrow();
    await expect(commitCandidateWorktree([conflicted.hosted])).rejects.toThrow("unresolved entries");

    const rewritten = await afterFirstSnapshot();
    git(rewritten.repository, "checkout", "-q", "--orphan", "fresh");
    git(rewritten.repository, "commit", "-qm", "rewritten");
    await expect(commitCandidateWorktree([rewritten.hosted])).rejects.toThrow("rewritten past where this task started");
  });

  it("refuses when the index changed after it was read, keeping the newer staging", async () => {
    const { repository, hosted } = await afterFirstSnapshot();
    await put(repository, TEST_FILE, "edited\n");
    const index = join(repository, ".git/index");
    const before = await readFile(index);
    await put(repository, "late.txt", "staged meanwhile\n");
    git(repository, "add", "late.txt");
    const newer = await readFile(index);
    await writeFile(index, before);
    const head = git(repository, "rev-parse", "HEAD");
    race.afterIndexLock = () => writeFile(index, newer);

    await expect(commitCandidateWorktree([hosted])).rejects.toThrow("the repository changed while Rovara was saving");
    expect(git(repository, "rev-parse", "HEAD")).toBe(head);
    expect(await readFile(index)).toEqual(newer);
  });

  it("commits several repositories when only one is in this state", async () => {
    const root = await createFixtureDirectory("agentx-staged-two-");
    const one = await afterFirstSnapshot(join(root, "one"));
    const two = await afterFirstSnapshot(join(root, "two"));
    const inputs = [{ ...one.hosted, repositoryId: "one" }, { ...two.hosted, repositoryId: "two" }];
    git(one.repository, "checkout", one.base, "--", TEST_FILE);
    await put(one.repository, TEST_FILE, "edited\n");
    await put(two.repository, TEST_FILE, "also edited\n");
    await commitCandidateWorktree(inputs);
    for (const { repository } of [one, two]) expect(indexOf(repository)).toBe(treeOf(repository));
  });
});

// ---- the worker's run: which workspaces are Rovara's own

/** A Docker CLI that answers like a healthy daemon: the runs below start no real container. */
const docker: DockerCli = { run: async (args) => (args[0] === "network" && args[1] === "inspect" ? { exitCode: 1, stdout: "", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" }) };
const runners: CheckRunners = { runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "passed\n" }), runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "" }) };

/** A prepared workspace already stuck: HEAD is Rovara's snapshot, the index holds the base's test, the file was edited again. */
async function stuckWorkspace() {
  const rootPath = await createFixtureDirectory("agentx-staged-run-");
  const made = await afterFirstSnapshot(join(rootPath, "app"));
  git(made.repository, "checkout", made.base, "--", TEST_FILE);
  await put(made.repository, TEST_FILE, "original\nadded\n");
  await put(rootPath, ".agentx/preparation-manifest.json", JSON.stringify({
    schemaVersion: 2, projectName: "staged", projectRevision: 1, completedSetupSteps: [], readinessResults: [], readinessCommandKeys: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: new Date().toISOString(),
    repositories: [{ name: "app", path: "app", defaultBranch: "main", resolvedCommit: made.base, resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() }],
  }));
  return { rootPath, ...made };
}

async function run(rootPath: string, workflowMode: "IMPLEMENT" | "CHECKS", checkRunners: CheckRunners | null = runners) {
  const { modelRuntime, faux } = await fauxModelRuntime();
  faux.setResponses([fauxAssistantMessage("Nothing more to do.\nRovara result: done")]);
  const invocation: Extract<WorkerInvocation, { kind: "task" }> = {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "fix it", workflowMode, readiness: [{ cwd: "app", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 }] },
  };
  const events: WorkerEvent[] = [];
  const outcome = await runTaskInvocation(invocation, {
    rootPath, model: FAUX_MODEL, piAdapter: createDefaultPiSessionAdapter({ modelRuntime: async () => ({ runtime: modelRuntime, model: FAUX_MODEL }) }),
    taskShell: { kind: "sandbox", docker, image: `image@sha256:${"a".repeat(64)}` }, ...(checkRunners === null ? {} : { checkRunners }),
    stopBeforeReading: { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) },
    eventSink: async (batch) => { events.push(...batch); }, artifactSink: async () => undefined,
  }).then((result) => ({ result, failure: undefined }), (failure: unknown) => ({ result: undefined, failure }));
  return { ...outcome, events };
}

describe("a coding run on a workspace already stuck", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("on a hosted worker commits the files and checks them, with no help", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { rootPath, repository, input } = await stuckWorkspace();
    await put(repository, "secret.log", "ignored\n");
    git(repository, "add", "-f", "secret.log");
    const expected = await cleanTree(repository, input);

    const { result, failure, events } = await run(rootPath, "IMPLEMENT");

    expect(events.map((event) => JSON.stringify(event)).join("\n")).toContain(ignoredStagedLine(["secret.log"]));

    expect(failure).toBeUndefined();
    expect(result?.checks).toMatchObject({ status: "verified" });
    expect(git(repository, "rev-parse", "HEAD^{tree}")).toBe(expected);
    expect(result?.workflowCandidateRepositories).toMatchObject([{ treeSha: expected, commitSha: git(repository, "rev-parse", "HEAD") }]);
  });

  it("anywhere else leaves the staging, the files and HEAD as they were", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "");
    vi.stubEnv("AGENTX_WORKER_PROCESS_SCOPE", "");
    const { rootPath, repository } = await stuckWorkspace();
    const before = { index: indexOf(repository), head: git(repository, "rev-parse", "HEAD"), file: await readFile(join(repository, TEST_FILE), "utf8") };

    const { result, failure } = await run(rootPath, "IMPLEMENT");

    // As before this change: the run succeeds and nothing is verified.
    expect(failure).toBeUndefined();
    expect(result?.checks).toMatchObject({ status: "not_verified", notVerifiedReason: "error" });
    expect({ index: indexOf(repository), head: git(repository, "rev-parse", "HEAD"), file: await readFile(join(repository, TEST_FILE), "utf8") }).toEqual(before);
  });
});

describe("the checks on files that are not the saved commit", () => {
  afterEach(() => vi.unstubAllEnvs());
  // Without injected runners the stage makes its clean round, which only ever checks the committed files.
  const checks = (rootPath: string) => run(rootPath, "CHECKS", null);

  it("on a person's own computer end as they always did", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "");
    vi.stubEnv("AGENTX_WORKER_PROCESS_SCOPE", "");
    const { rootPath } = await stuckWorkspace();

    const { failure } = await checks(rootPath);

    expect(String(failure)).not.toContain(WORKFLOW_FILES_NOT_SAVED_MESSAGE);
  });

  it("say so, commit nothing and keep the files", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { rootPath, repository } = await stuckWorkspace();
    const before = { index: indexOf(repository), head: git(repository, "rev-parse", "HEAD"), file: await readFile(join(repository, TEST_FILE), "utf8") };

    const { failure } = await checks(rootPath);

    expect(String(failure)).toContain(WORKFLOW_FILES_NOT_SAVED_MESSAGE);
    expect({ index: indexOf(repository), head: git(repository, "rev-parse", "HEAD"), file: await readFile(join(repository, TEST_FILE), "utf8") }).toEqual(before);
  });

  it("say nothing of it when the files are the saved commit, whatever is staged", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { rootPath, repository, base } = await stuckWorkspace();
    await put(repository, TEST_FILE, "weakened\n");
    git(repository, "checkout", base, "--", TEST_FILE);
    await put(repository, TEST_FILE, "weakened\n");

    const { failure } = await checks(rootPath);

    expect(String(failure)).not.toContain(WORKFLOW_FILES_NOT_SAVED_MESSAGE);
  });
});

// ---- the second commit of a coding run: ordered work whose parts were all finished before

describe("a finished ordered-work prefix on a hosted worker", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("commits over the coder's staging, names the ignored files and checks it with no model prompt", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { rootPath, repository, input } = await stuckWorkspace();
    await put(repository, "secret.log", "ignored\n");
    git(repository, "add", "-f", "secret.log");
    const tree = await cleanTree(repository, input);
    const [taskId, runId, operationId, itemId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const graph = { schemaVersion: 1 as const, taskId, version: 1, items: [{ id: itemId, title: "A", description: "Retained A", repository: "app", dependsOn: [] }] };
    const graphDigest = taskGraphDigest(graph);
    const adapter: PiSessionAdapter = { async create(created) {
      await mkdir(created.sessionDirectory, { recursive: true });
      const sessionFile = join(created.sessionDirectory, "retained.jsonl");
      await writeFile(sessionFile, "");
      return {
        sessionFile, conversationId: created.conversationId ?? "retained",
        async prompt() { throw new Error("the retained prefix should not start a model prompt"); },
        async abort() { return undefined; }, getModel: () => ({ provider: "fixture", modelId: "fixture" }),
        getSessionStats: () => ({ sessionFile, sessionId: "retained", userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 }),
        subscribe() { return () => undefined; }, dispose() { return undefined; },
      };
    } };
    const events: WorkerEvent[] = [];

    const result = await runTaskInvocation({
      protocolVersion: 1, kind: "task", operationId, workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
      payload: { conversationId: randomUUID(), prompt: "resume", workflowMode: "IMPLEMENT", readiness: [{ cwd: "app", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 }], workflowDependencies: {
        graph, resumeTreeSha: tree, sequenceStart: 1, resumeProgress: [{ schemaVersion: 1, graphDigest, runId, itemId, sequence: 1, state: "IMPLEMENTED", operationId, baseTreeSha: tree, candidateTreeSha: tree, at: new Date().toISOString(), producer: "agentx-worker" }],
        approval: { artifactDigest: "a".repeat(64), graphDigest, workflowRevision: 2, actorId: "b".repeat(64), runId },
      } },
    } as never, {
      rootPath, model: FAUX_MODEL, piAdapter: adapter, taskShell: { kind: "sandbox", docker, image: `image@sha256:${"a".repeat(64)}` }, checkRunners: runners,
      stopBeforeReading: { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) },
      eventSink: async (batch) => { events.push(...batch); }, artifactSink: async () => undefined,
    });

    expect(result.checks).toMatchObject({ status: "verified" });
    expect(git(repository, "rev-parse", "HEAD^{tree}")).toBe(tree);
    expect(indexOf(repository)).toBe(treeOf(repository));
    expect(events.map((event) => JSON.stringify(event)).join("\n")).toContain(ignoredStagedLine(["secret.log"]));
  });
});

describe("which rounds stop for files that are not the saved commit", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("only a hosted clean round with checks to run: a dev container round, and a round with no check, go on", async () => {
    vi.stubEnv("AGENTX_RUNTIME", "ec2");
    const { input } = await stuckWorkspace();
    const candidate = await readCandidateRepositories([input]);
    await expect(assertSavedForCleanChecks(false, 1, [input], candidate)).resolves.toBeUndefined();
    await expect(assertSavedForCleanChecks(true, 0, [input], candidate)).resolves.toBeUndefined();
    await expect(assertSavedForCleanChecks(true, 1, [input], candidate)).rejects.toThrow(WORKFLOW_FILES_NOT_SAVED_MESSAGE);
  });
});
