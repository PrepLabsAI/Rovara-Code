// B1 of the test-change silence fix: the questions Rovara writes into a review operation's prompt (the question about a changed test, the sign-in question, the note about files outside the plan) are what the REVIEWERS
// are sent. The parent session got them before; each reviewer is a session of its own with a prompt the worker builds, and it carried none of them, so the code review never saw the question and answered nothing.
// This test runs a real worker invocation with a scripted session and captures the prompt each reviewer session really receives.
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LOGIN_BYPASS_REVIEW_QUESTION, outsidePlanQuestion } from "@agentx/contracts";
import { reviewPrompt } from "../../packages/broker/src/core/build-step/prompts.js";
import { reviewerQuestion } from "../../packages/broker/src/core/proof/test-change-check.js";
import { describe, expect, it } from "vitest";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";
import { resolveTaskSessionModel } from "../../packages/worker/src/task-model.js";
import { buildReviewerRequest } from "../../packages/worker/src/verification/review.js";

describe("the questions Rovara writes for a review reach the reviewer they are for", () => {
  it("gives the code review the question about the changed test and the sign-in question, and the security review only the sign-in question", async () => {
    const rootPath = await mkdtemp(join(tmpdir(), "agentx-worker-review-model-"));
    try {
      const directory = join(rootPath, "repo/payments");
      await mkdir(directory, { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" }).trim();
      git("init", "--quiet", "--initial-branch=main");
      await writeFile(join(directory, "app.ts"), "export const value = 1;\n");
      git("add", ".");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "base");
      const baseCommitSha = git("rev-parse", "HEAD");
      await writeFile(join(directory, "app.ts"), "export const value = 2;\n");
      const now = new Date().toISOString();
      await mkdir(join(rootPath, ".agentx"), { recursive: true });
      await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, projectName: "payments", projectRevision: 1,
        repositories: [{ name: "payments", path: "repo/payments", defaultBranch: "main", resolvedCommit: baseCommitSha, resolvedAt: now, completedAt: now }],
        completedSetupSteps: [], readinessResults: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: now }));

      // Like the real adapter, a session reports the model it was created with.
      const created: Array<{ provider: string; modelId: string }> = [];
      const prompts: string[] = [];
      const adapter: PiSessionAdapter = {
        async create(input) {
          const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
          await writeFile(sessionFile, "{}");
          created.push({ provider: input.model.provider, modelId: input.model.modelId });
          return {
            conversationId: input.conversationId ?? "fixture", sessionFile,
            async prompt(text: string) { prompts.push(String(text)); }, async abort() {},
            getModel: () => ({ provider: input.model.provider, modelId: input.model.modelId }),
            getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 } as never),
            subscribe() { return () => undefined; }, dispose() {},
          };
        },
      };
      const dispatched = { provider: "anthropic", modelId: "claude-opus-4-6" };
      const payload = { conversationId: randomUUID(), prompt: reviewPrompt({ candidateDigest: "a".repeat(64), roles: ["CRITIC", "SECURITY"], testChangeQuestion: reviewerQuestion({ basis: "plan", asked: [{ test: "test/notes.test.js", change: "update" }], request: "Add recordNote" }), outsidePlanQuestion: outsidePlanQuestion({ outsidePlanFiles: ["src/extra.ts"] }) }), workflowMode: "REVIEW" as const, model: dispatched,
        workflowBase: [{ repositoryId: "payments", baseCommitSha }] };
      // What the worker's entry point does with the invocation's model before the task runs.
      const session = await resolveTaskSessionModel(payload, undefined, { AGENTX_MODEL_PROVIDER: "install", AGENTX_MODEL_ID: "install-default" });
      const result = await runTaskInvocation({
        protocolVersion: 1 as const, kind: "task" as const, operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64), payload,
      }, {
        rootPath, model: session.model, piAdapter: adapter, eventSink: async () => undefined, artifactSink: async () => undefined,
        // This fixture starts no workspace processes or containers. Keep the model-dispatch test independent of the host's process table and Docker daemon.
        stopBeforeReading: { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) },
      });

      const critic = prompts.find((text) => text.startsWith("AgentX code review"));
      const security = prompts.find((text) => text.startsWith("AgentX security review"));
      expect(critic, "the code review session was prompted").toBeDefined();
      expect(security, "the security review session was prompted").toBeDefined();
      // The code review is asked about the changed test, by number, and is told how to answer; it is asked the sign-in question too. The same goes for the question about files outside the plan.
      expect(critic).toContain("TEST-CHANGE-YES: <number> :: <why>");
      expect(critic).toContain('1. changed "test/notes.test.js"');
      expect(critic).toContain('The change touched 1 file the approved plan did not name: "src/extra.ts".');
      expect(critic).toContain(LOGIN_BYPASS_REVIEW_QUESTION);
      // The security review is asked the sign-in question and nothing about tests or the plan's files.
      expect(security).toContain(LOGIN_BYPASS_REVIEW_QUESTION);
      expect(security).not.toContain("TEST-CHANGE");
      expect(security).not.toContain("src/extra.ts");
      expect(result.workflowReviews?.map(({ role }) => role).sort()).toEqual(["CRITIC", "SECURITY"]);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });

  it("sends a reviewer exactly the sections it is given, and none when the broker wrote none", () => {
    const base = { role: "CRITIC" as const, candidateDigest: "a".repeat(64), diffText: "diff", structuredAnswers: false };
    expect(buildReviewerRequest({ ...base, questions: ["Rovara's own questions: QUESTION-TEXT"] }).prompt).toContain("QUESTION-TEXT");
    expect(buildReviewerRequest(base).prompt).not.toContain("QUESTION-TEXT");
  });

  it("a second reviewer is not given the questions: they are put to the first reviews only", async () => {
    const rootPath = await mkdtemp(join(tmpdir(), "agentx-worker-review-second-"));
    try {
      const directory = join(rootPath, "repo/payments");
      await mkdir(join(directory, "src"), { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" }).trim();
      git("init", "--quiet", "--initial-branch=main");
      await writeFile(join(directory, "src/a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD");
      const now = new Date().toISOString();
      await mkdir(join(rootPath, ".agentx"), { recursive: true });
      await writeFile(join(rootPath, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, projectName: "payments", projectRevision: 1,
        repositories: [{ name: "payments", path: "repo/payments", defaultBranch: "main", resolvedCommit: base, resolvedAt: now, completedAt: now }],
        completedSetupSteps: [], readinessResults: [], creationIdentity: "fixture", arch: process.arch, complete: true, updatedAt: now }));
      await writeFile(join(directory, "src/a.ts"), "export const a = 2;\n");
      const seen: Record<string, string[]> = {};
      const reviewer = (id: string): PiSessionAdapter => ({
        async create(input) {
          const sessionFile = join(input.sessionDirectory, `${input.conversationId}.jsonl`);
          await writeFile(sessionFile, "{}");
          let listener: ((event: unknown) => void) | undefined;
          return {
            conversationId: input.conversationId ?? "review", sessionFile,
            async prompt(text: string) { (seen[id] ??= []).push(String(text)); listener?.({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"findings":[]}' }] } }); },
            async abort() {}, getModel: () => ({ provider: "test", modelId: id }),
            getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 }) as never,
            subscribe(callback) { listener = callback; return () => { listener = undefined; }; }, dispose() {},
          };
        },
      });
      const prompt = reviewPrompt({ candidateDigest: "a".repeat(64), roles: ["CRITIC", "SECURITY"], testChangeQuestion: reviewerQuestion({ basis: "plan", asked: [{ test: "test/notes.test.js", change: "update" }], request: "Add recordNote" }) });
      await runTaskInvocation({
        protocolVersion: 1 as const, kind: "task" as const, operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
        payload: { conversationId: randomUUID(), prompt, workflowMode: "REVIEW" as const, workflowBase: [{ repositoryId: "payments", baseCommitSha: base }], workflowSecondReviewer: { candidates: [{ model: { provider: "test", modelId: "second-a" } }] } },
      }, {
        rootPath, model: { provider: "test", modelId: "first-v1" }, piAdapter: reviewer("first-v1"),
        secondReviewer: { candidates: [{ model: { provider: "test", modelId: "second-a" }, piAdapter: reviewer("second-a") }] },
        eventSink: async () => undefined, artifactSink: async () => undefined,
        stopBeforeReading: { stopWorkspaceProcesses: async () => ({ stopped: 0 }), sweepWorkspaceContainers: async () => ({ removed: 0 }) },
      });
      expect((seen["first-v1"] ?? []).some((text) => text.includes("TEST-CHANGE-YES: <number> :: <why>"))).toBe(true);
      expect((seen["second-a"] ?? []).length).toBeGreaterThan(0);
      expect((seen["second-a"] ?? []).some((text) => text.includes("TEST-CHANGE") || text.includes("test/notes.test.js"))).toBe(false);
    } finally {
      await rm(rootPath, { recursive: true, force: true });
    }
  });
});
