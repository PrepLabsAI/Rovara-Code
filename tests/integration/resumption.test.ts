import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorkerInvocation } from "@agentx/contracts";
import { WorkspaceConversationStore } from "../../packages/worker/src/conversations.js";
import { OperationJournal } from "../../packages/worker/src/journal.js";
import { openRegisteredWorkspacePiSession, type PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { reconcileInterruptedOperations } from "../../packages/worker/src/reconcile.js";
import { verifyWorkspaceResume } from "../../packages/worker/src/resume.js";
import { WorkerCancellationController } from "../../packages/worker/src/cancel.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { assertWorkspaceArchitecture } from "../../packages/worker/src/prepare.js";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);

describe("workspace and conversation resumption", () => {
  it("retains tracked edits, untracked files and conversation entries across processes", async () => {
    const rootPath = await mkdtemp(join(tmpdir(), "agentx-resume-"));
    const repository = join(rootPath, "repo/app");
    await mkdir(repository, { recursive: true });
    await run("git", ["init", "--quiet", repository]);
    await writeFile(join(repository, "tracked.txt"), "initial\n");
    await run("git", ["-C", repository, "add", "tracked.txt"]);
    await run("git", ["-C", repository, "-c", "user.name=AgentX", "-c", "user.email=agentx@example.test", "commit", "--quiet", "-m", "initial"]);
    await writeFile(join(repository, "tracked.txt"), "unfinished edit\n");
    await writeFile(join(repository, "untracked.txt"), "private work\n");
    await mkdir(join(rootPath, ".agentx"), { recursive: true });
    const digest = `registry.example.test/worker@sha256:${"a".repeat(64)}`;
    await writeFile(
      join(rootPath, ".agentx/preparation-manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        projectName: "payments",
        projectRevision: 1,
        environmentDigest: digest,
        repositories: [],
        completedSetupSteps: [],
        readinessResults: [],
        creationIdentity: "test",
        arch: process.arch,
        complete: true,
        updatedAt: new Date().toISOString(),
      }),
    );

    const firstProcess = new WorkspaceConversationStore(rootPath);
    const first = await firstProcess.createSessionFile();
    await appendFile(first.sessionFile, '{"role":"user","text":"first turn"}\n');

    const replacementProcess = new WorkspaceConversationStore(rootPath);
    const resolved = await replacementProcess.resolve(first.conversationId);
    expect(resolved).toBe(first.sessionFile);
    const reopened = await openRegisteredWorkspacePiSession(
      {
        rootPath,
        model: { provider: "fixture", modelId: "fixture" },
        conversationId: first.conversationId,
        sessionFile: resolved,
      },
      reopenAdapter(),
    );
    await reopened.prompt("feedback turn");
    reopened.dispose();

    await expect(readFile(join(repository, "tracked.txt"), "utf8")).resolves.toBe("unfinished edit\n");
    await expect(readFile(join(repository, "untracked.txt"), "utf8")).resolves.toBe("private work\n");
    await expect(readFile(first.sessionFile, "utf8")).resolves.toContain("feedback turn");

    const second = await replacementProcess.createSessionFile();
    expect(second.conversationId).not.toBe(first.conversationId);
    await expect(readFile(join(repository, "tracked.txt"), "utf8")).resolves.toBe("unfinished edit\n");
    const resumeInput: Parameters<typeof verifyWorkspaceResume>[0] & { environmentDigest: string } = {
      rootPath, projectName: "payments", projectRevision: 1, environmentDigest: digest,
    };
    await expect(verifyWorkspaceResume(resumeInput)).resolves.toMatchObject({ complete: true });
  });

  it("marks ambiguous running effects interrupted after worker replacement without replay", async () => {
    const rootPath = await mkdtemp(join(tmpdir(), "agentx-reconcile-"));
    const journal = new OperationJournal(rootPath);
    const invocation: WorkerInvocation = {
      protocolVersion: 1,
      kind: "task",
      operationId: randomUUID(),
      workspaceId: randomUUID(),
      fence: 3,
      projectRevision: 1,
      callbackCapability: "c".repeat(64),
      payload: { conversationId: randomUUID(), prompt: "ambiguous command" },
    };
    await journal.accept(invocation);
    await journal.transition(invocation.operationId, "RUNNING");
    await writeFile(join(rootPath, "side-effect.txt"), "may have completed\n");

    const replacementJournal = new OperationJournal(rootPath);
    const interrupted = await reconcileInterruptedOperations(replacementJournal);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]?.status).toBe("INTERRUPTED");
    expect(interrupted[0]?.error).toContain("not replayed");
    await expect(readFile(join(rootPath, "side-effect.txt"), "utf8")).resolves.toBe("may have completed\n");
  });
});

function reopenAdapter(): PiSessionAdapter {
  return {
    async create() {
      throw new Error("new session was not expected");
    },
    async open(input) {
      return {
        conversationId: input.conversationId,
        sessionFile: input.sessionFile,
        async prompt(text) {
          await appendFile(input.sessionFile, `${JSON.stringify({ role: "user", text })}\n`);
        },
        async abort() {},
        getModel: () => ({ provider: input.model.provider, modelId: input.model.modelId }),
        getSessionStats: () => ({
          sessionFile: input.sessionFile,
          sessionId: input.conversationId,
          userMessages: 0,
          assistantMessages: 0,
          toolCalls: 0,
          toolResults: 0,
          totalMessages: 0,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: 0,
        }),
        subscribe() {
          return () => undefined;
        },
        dispose() {},
      };
    },
  };
}

describe("a workspace another kind of machine prepared", () => {
  // A task is sent to a ready workspace without a new preparation, so the step itself must refuse a volume whose native modules were built for another CPU.
  const other = process.arch === "arm64" ? "x64" : "arm64";
  async function readyRoot(arch: string | undefined): Promise<string> {
    const rootPath = await mkdtemp(join(tmpdir(), "agentx-arch-ready-"));
    await mkdir(join(rootPath, ".agentx"), { recursive: true });
    await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({
      schemaVersion: 2, projectName: "payments", projectRevision: 1, repositories: [], completedSetupSteps: [], readinessResults: [], creationIdentity: "test",
      ...(arch === undefined ? {} : { arch }), complete: true, updatedAt: new Date().toISOString(),
    }));
    return rootPath;
  }
  const taskOn = (rootPath: string) => runTaskInvocation({
    protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
    payload: { conversationId: randomUUID(), prompt: "Do the change" },
  }, {
    rootPath, model: { provider: "fixture", modelId: "fixture" }, piAdapter: reopenAdapter(), eventSink: async () => undefined, artifactSink: async () => undefined,
    cancellationController: new WorkerCancellationController(), log: () => undefined,
  });

  it("refuses a task step on a workspace prepared on another architecture, before anything runs", async () => {
    await expect(taskOn(await readyRoot(other))).rejects.toMatchObject({ code: "WORKSPACE_NOT_READY" });
  });

  it("refuses a resume the same way, and accepts one of its own architecture", async () => {
    const input = { projectName: "payments", projectRevision: 1 };
    await expect(verifyWorkspaceResume({ ...input, rootPath: await readyRoot(other) })).rejects.toMatchObject({ code: "WORKSPACE_NOT_READY" });
    await expect(verifyWorkspaceResume({ ...input, rootPath: await readyRoot(process.arch) })).resolves.toMatchObject({ complete: true });
  });

  it("reads a manifest with no architecture as ARM: refused on x64, accepted on ARM", () => {
    expect(() => assertWorkspaceArchitecture({}, "x64")).toThrow(expect.objectContaining({ code: "WORKSPACE_NOT_READY" }));
    expect(() => assertWorkspaceArchitecture({}, "arm64")).not.toThrow();
    expect(() => assertWorkspaceArchitecture({ arch: "x64" }, "x64")).not.toThrow();
  });
});
