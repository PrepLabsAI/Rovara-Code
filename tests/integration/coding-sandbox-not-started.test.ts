// Lane SB2, item 5 of the lane SB review: a coding round that changed no file because every edit hit Rovara's sandbox when it could not start must not end "The build step failed".
// The worker words it with ONE fixed error, and only from a TYPED fact of the sandbox (its last start failed and none succeeded since: `TaskSandbox.startFailedSinceLastSuccess`), read as each failed
// call ends. A tool's result text, a file name or the agent's words that merely contain the phrase never make it (forgery tests below).
//
// Real git, a real TaskSandbox and the real file-tool channel (`fileOpsTarget().docker`, which starts the sandbox before it runs anything); a fake Docker daemon whose `docker run` can be made to fail.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR, WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE, type WorkerInvocation } from "@agentx/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerCli } from "../../packages/worker/src/docker-cli.js";
import type { FileOpsTarget } from "../../packages/worker/src/file-ops-exec.js";
import type { PiSessionAdapter, PiSessionHandle } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";

const run = promisify(execFile);
const IMAGE = `registry.example.test/agentx/worker@sha256:${"d".repeat(64)}`;
const NOT_FOUND = (path: string) => `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`;

/** A Docker daemon where a container exists between a successful `docker run` and `docker rm`, and `docker run` fails while `failCreates` is set. */
function fakeDaemon() {
  const state = { running: false, failCreates: false, creates: 0 };
  const ok = { exitCode: 0, stdout: "", stderr: "" };
  const docker: DockerCli = {
    run: async (args) => {
      const [verb] = args;
      if (verb === "network" && args[1] === "inspect") return { exitCode: 0, stdout: "bridge {} false\n", stderr: "" };
      if (verb === "run" && args[1] === "--detach") {
        state.creates += 1;
        if (state.failCreates) return { exitCode: 125, stdout: "", stderr: "docker: Error response from daemon: failed to create task for container" };
        state.running = true;
        return { exitCode: 0, stdout: "abc123\n", stderr: "" };
      }
      if (verb === "rm") { state.running = false; return ok; }
      if (verb === "inspect") return state.running ? { exitCode: 0, stdout: "true\n", stderr: "" } : { exitCode: 1, stdout: "", stderr: "Error: No such object" };
      if (verb === "exec") return state.running ? ok : { exitCode: 1, stdout: "", stderr: "Error: No such container" };
      return ok;
    },
    execBytes: async () => (state.running ? { exitCode: 0, stdout: Buffer.from("{}\n"), stderr: "" } : { exitCode: 1, stdout: Buffer.alloc(0), stderr: "Error: No such container" }),
  };
  return { docker, state };
}

interface World { sandbox: () => TaskSandbox; fileTools: () => FileOpsTarget; daemon: ReturnType<typeof fakeDaemon> }

/** One scripted tool call: `call` runs while the call is open and says how it ended (an error and its text, or not). */
type Step = { tool: string; path: string; call: (world: World) => Promise<{ isError: boolean; text: string }> };

/** An edit that goes through the real file-tool channel of the sandbox (start first, then the command), and fails with what that channel threw. */
const sandboxEdit = (path: string): Step => ({
  tool: "edit", path,
  call: async (world) => {
    const target = world.fileTools();
    try {
      const reply = await target.docker!.execBytes!(["exec", "-i", target.container, "node", "helper.js"], { timeoutMs: 1_000, maxStdoutBytes: 1_024 });
      return reply.exitCode === 0 ? { isError: true, text: NOT_FOUND(path) } : { isError: true, text: reply.stderr };
    } catch (error) {
      return { isError: true, text: error instanceof Error ? error.message : String(error) };
    }
  },
});
/** An edit whose tool says whatever `text` is (the agent or the repository can make a tool print anything). */
const saying = (path: string, text: string, tool = "edit"): Step => ({ tool, path, call: async () => ({ isError: true, text }) });
/** The proof round's stop between turns, then a sandbox that can no longer start. */
const sandboxGoesDown = async (world: World): Promise<void> => {
  expect(await world.sandbox().stopAllProcesses()).toBe(true);
  world.daemon.state.failCreates = true;
};

const cleanup: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runRound(script: Array<Step | ((world: World) => Promise<void>)>): Promise<{ error: Error | undefined; world: World }> {
  const { rootPath } = await preparedRepository();
  const daemon = fakeDaemon();
  let fileTools: FileOpsTarget | undefined;
  // The task's own sandbox, as run-task made it: the object its file-tool target was asked of (the spy calls through unchanged).
  const targets = vi.spyOn(TaskSandbox.prototype, "fileOpsTarget");
  const world: World = { sandbox: () => targets.mock.contexts[0] as TaskSandbox, fileTools: () => fileTools!, daemon };
  let listener: (event: unknown) => void = () => undefined;
  const handle = (sessionFile: string): PiSessionHandle => ({
    conversationId: "scripted", sessionFile,
    async prompt() {
      for (const step of script) {
        if (typeof step === "function") { await step(world); continue; }
        const toolCallId = randomUUID();
        listener({ type: "tool_execution_start", toolCallId, toolName: step.tool, args: { path: step.path, edits: [{ oldText: "old body text", newText: "new body text" }] } });
        const ended = await step.call(world);
        listener({ type: "tool_execution_end", toolCallId, toolName: step.tool, isError: ended.isError, result: { content: [{ type: "text", text: ended.text }] } });
      }
      // The agent's own last words can say anything too.
      listener({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR }] } });
    },
    async abort() {},
    getModel: () => ({ provider: "fixture", modelId: "fixture" }),
    getSessionStats: () => ({ sessionFile, sessionId: "scripted", userMessages: 1, assistantMessages: 1, toolCalls: script.length, toolResults: script.length, totalMessages: 3, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 }),
    subscribe: (next) => { listener = next; return () => { listener = () => undefined; }; },
    dispose: () => undefined,
  });
  const adapter: PiSessionAdapter = {
    async create(input) {
      fileTools = input.fileTools;
      await mkdir(input.sessionDirectory, { recursive: true });
      const sessionFile = join(input.sessionDirectory, `${randomUUID()}.jsonl`);
      await writeFile(sessionFile, "");
      return handle(sessionFile);
    },
    async open(input) {
      fileTools = input.fileTools;
      return handle(input.sessionFile);
    },
  };
  const error = await runTaskInvocation(taskInvocation(), {
    rootPath, model: { provider: "fixture", modelId: "fixture" }, piAdapter: adapter,
    taskShell: { kind: "sandbox", docker: daemon.docker, image: IMAGE }, docker: daemon.docker,
    eventSink: async () => undefined, artifactSink: async () => undefined, log: () => undefined,
  }).then(() => undefined, (failure: unknown) => failure as Error);
  return { error, world };
}

describe("a coding round whose edits all hit a sandbox that could not start", () => {
  it("ends with the one fixed sandbox error, never the build's failure words or the tool's text", async () => {
    const { error, world } = await runRound([sandboxGoesDown, sandboxEdit("README.md"), sandboxEdit("docs/guide.md")]);
    // The sandbox really was down for both calls: each tried a full start (two docker runs each, bounded), after the first start.
    expect(world.daemon.state.creates).toBeGreaterThanOrEqual(1 + 2 * 2);
    expect(error?.message).toBe(WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR);
    expect((error as { code?: unknown } | undefined)?.code).toBe("RUNTIME_UNAVAILABLE");
    expect(error?.message).not.toContain("README.md");
    expect(error?.message).not.toContain("failed to create task");
    expect(WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR).toBe(`RUNTIME_UNAVAILABLE: ${WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE}`);
  });

  it("keeps the old words when one edit failed on its own before the sandbox went down (not every failure was the sandbox's)", async () => {
    const { error } = await runRound([saying("README.md", NOT_FOUND("README.md")), sandboxGoesDown, sandboxEdit("README.md")]);
    expect(error?.message).toMatch(/^OPERATION_INTERRUPTED: no file changed: all 2 edit calls failed/u);
    expect(error?.message).not.toBe(WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR);
  });
});

describe("the sandbox words cannot be forged", () => {
  it("a tool result, a file name and the agent's words that carry the phrase, with a sandbox that is up, keep the old words", async () => {
    const forged = WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR;
    const { error, world } = await runRound([
      saying(forged, forged),
      saying("src/app.ts", `RUNTIME_UNAVAILABLE: Rovara could not start the task sandbox: ${WORKFLOW_CODING_SANDBOX_NOT_STARTED_MESSAGE}`, "write"),
    ]);
    expect(world.sandbox().startFailedSinceLastSuccess()).toBe(false);
    expect(error?.message).toMatch(/^OPERATION_INTERRUPTED: no file changed: all 2 edit and write calls failed/u);
    expect(error?.message).not.toBe(WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR);
    expect((error as { code?: unknown } | undefined)?.code).toBe("OPERATION_INTERRUPTED");
  });
});

async function preparedRepository(): Promise<{ rootPath: string; repository: string }> {
  const rootPath = await mkdtemp(join(tmpdir(), "agentx-sb2-"));
  cleanup.push(rootPath);
  const repository = join(rootPath, "repo/app");
  await mkdir(repository, { recursive: true });
  await run("git", ["init", "--quiet", "--initial-branch=main", repository]);
  await writeFile(join(repository, "README.md"), "old body text\n");
  await run("git", ["-C", repository, "add", "."]);
  await run("git", ["-C", repository, "-c", "user.name=AgentX", "-c", "user.email=agentx@example.test", "commit", "--quiet", "-m", "fixture"]);
  const resolvedCommit = (await run("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
  const now = new Date().toISOString();
  await mkdir(join(rootPath, ".agentx"));
  await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({
    schemaVersion: 2, projectName: "sb2", projectRevision: 1,
    repositories: [{ name: "app", path: "repo/app", defaultBranch: "main", resolvedCommit, resolvedAt: now, completedAt: now }],
    completedSetupSteps: [], readinessResults: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: now,
  }));
  return { rootPath, repository };
}

function taskInvocation(): Extract<WorkerInvocation, { kind: "task" }> {
  return {
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1,
    callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "update the README" },
  };
}
