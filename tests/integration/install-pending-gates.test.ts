// START: the worker's own refusal of a step that edits or checks while the install phase is pending (the broker orders the install first; this is the check behind it). Deleting the gate in run-task.ts fails this test; the same
// gates in publish.ts and maintain-pull-request.ts are tested beside their other cases (pull-request-publication, pull-request-maintenance).
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiSessionAdapter } from "../../packages/worker/src/pi-session.js";
import { runTaskInvocation } from "../../packages/worker/src/run-task.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function workspace(installPending: boolean): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agentx-install-pending-"));
  roots.push(root);
  await mkdir(join(root, ".agentx"));
  await mkdir(join(root, "payments"), { recursive: true });
  const repository = { name: "payments", path: "payments", defaultBranch: "main", resolvedCommit: "a".repeat(40), resolvedAt: new Date().toISOString(), completedAt: new Date().toISOString() };
  await writeFile(join(root, ".agentx/preparation-manifest.json"), JSON.stringify({
    schemaVersion: 2, projectName: "turn", projectRevision: 1, repositories: [repository], completedSetupSteps: [], readinessResults: [], creationIdentity: "fixture",
    arch: process.arch, complete: true, ...(installPending ? { installPending: true } : {}), updatedAt: new Date().toISOString(),
  }));
  return root;
}

const invocation = (mode: string | undefined) => ({
  protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
  payload: { conversationId: randomUUID(), prompt: "Do the work", ...(mode === undefined ? {} : { workflowMode: mode }) },
}) as never;

describe("a step that edits or checks is refused while the install phase is pending", () => {
  it.each([["IMPLEMENT"], ["CHECKS"], [undefined]] as const)("the %s step is refused with WORKSPACE_NOT_READY before any model session starts", async (mode) => {
    const root = await workspace(true);
    const create = vi.fn(async () => { throw new Error("a session must not start"); });
    const adapter = { create } as unknown as PiSessionAdapter;
    const events: unknown[] = [];
    await expect(runTaskInvocation(invocation(mode), {
      rootPath: root, model: { provider: "fixture", modelId: "fixture" }, piAdapter: adapter, eventSink: async (batch) => { events.push(...batch); }, artifactSink: async () => undefined, log: () => undefined,
    })).rejects.toThrow(/WORKSPACE_NOT_READY: the project's install has not run in this workspace yet/u);
    expect(create).not.toHaveBeenCalled();
  });
});
