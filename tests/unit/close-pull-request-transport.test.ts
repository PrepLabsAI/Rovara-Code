// The close and the pull request, over the routes: `?include=pull_requests` on the preview (session and developer routes) and `closePullRequests` on the close, plain and guarded. An older reader that sends neither sees exactly what it saw before.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, type CodeHost } from "@agentx/contracts";
import { createHarness } from "../support/task-flow-harness.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { createTaskSessionItems, developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { createSessionRoutes } from "../../packages/broker/src/core-host/app/session-routes.js";
import { handleTaskRoute } from "../../packages/broker/src/core/task-flow/routes.js";
import { parityTaskRoute } from "../../packages/broker/src/core-host/parity-task-routes.js";
import { TaskClosePreviewResponseSchema, DeveloperTaskCloseRequestSchema } from "@agentx/contracts";

async function fixture() {
  const updated: string[] = [];
  const host = {
    kind: "github", capabilities: {},
    getChangeRequest: async (ref: { id: string }) => ({ ref, state: "open", sourceBranch: "rovara/task-7", targetBranch: "main", headRevision: "a".repeat(40), title: "t", body: "b" }),
    updateChangeRequest: async (ref: { id: string }, update: { state?: string }) => { updated.push(`${ref.id}:${String(update.state)}`); },
  } as unknown as CodeHost;
  const registry = createAdapterRegistry(); registry.register("code-host", "github", host);
  const h = createHarness({ extra: () => ({ codeHosts: registry }) });
  await h.registerProject();
  const { task } = await h.flow.start(h.owner, { requestId: randomUUID(), project: "payments", instructions: "close with its pull request" });
  const sessionId = taskSessionId(task.taskId);
  await h.store.transact(createTaskSessionItems({ orgId: h.deps.companyId, sessionId, taskId: task.taskId, project: "payments", agent: { agentId: "rovara-code", name: "Code", version: 1 }, title: "close", owner: h.owner.principal, origin: "app", payer: { kind: "member", developerId: developerIdOf(h.owner.principal) } as never, now: new Date(h.clock.now).toISOString() }));
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("sessionId", sessionId)] });
  await h.store.put({ item: {
    ...pullRequestRecordKey(workspaceKey(h.deps.companyId, task.workspaceId), "demo", 7), entityType: "PULL_REQUEST", workspaceId: task.workspaceId, repository: "demo", repositoryUrl: "https://examplehost/example/demo.git", number: 7,
    url: "https://examplehost/example/demo/pull/7", state: "open", headBranch: "rovara/task-7", baseBranch: "main", expectedHeadCommit: "a".repeat(40), title: "t", body: "b", createdByOperationId: randomUUID(), updatedAt: new Date(h.clock.now).toISOString(),
  } });
  const route = createSessionRoutes({ flow: h.flow, companyId: h.deps.companyId, blobs: {} as never, origin: () => "http://local", refresh: async () => undefined });
  const session = async (method: string, query: string, body?: unknown) => {
    const result = await route({ method, path: `/v1/app/sessions/${sessionId}/close${query}`, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, h.owner);
    return { status: result?.statusCode, body: result === undefined ? undefined : JSON.parse(result.body) as Record<string, unknown> };
  };
  return { h, task, updated, session };
}

describe("the preview over the routes", () => {
  it("lists the pull requests only for a reader that asks (`include=pull_requests`), on the session and developer routes, and the answer still parses as the contract", async () => {
    const w = await fixture();
    const wanted = [{ repository: "demo", number: 7, url: "https://examplehost/example/demo/pull/7" }];
    const plain = await w.session("GET", "?action=close");
    expect(plain.body).toEqual({ preview: null, unavailable: "inspection_required" });
    const listed = await w.session("GET", "?action=close&include=pull_requests");
    expect(listed.body).toEqual({ preview: null, unavailable: "inspection_required", pullRequests: wanted });
    expect(TaskClosePreviewResponseSchema.parse(listed.body)).toMatchObject({ pullRequests: wanted });
    // An unknown include is ignored, never an error.
    expect((await w.session("GET", "?action=close&include=nothing")).body).toEqual(plain.body);
    const dev = await handleTaskRoute(w.h.flow, { method: "GET", path: `/v1/dev/tasks/${w.task.taskId}/close?action=close&include=pull_requests`, caller: w.h.owner });
    expect(dev?.body).toEqual({ preview: null, unavailable: "inspection_required", pullRequests: wanted });
    expect((await handleTaskRoute(w.h.flow, { method: "GET", path: `/v1/dev/tasks/${w.task.taskId}/close?action=close`, caller: w.h.owner }))?.body).toEqual(plain.body);
  });
});

describe("the close over the routes", () => {
  it("the session close with closePullRequests closes the task and its pull request; a body that is not a boolean is refused before anything happens", async () => {
    const w = await fixture();
    expect((await w.session("POST", "", { requestId: randomUUID(), closePullRequests: "yes" })).status).toBe(400);
    expect((await readTask(w.h.deps, w.task.taskId))!.closedAt).toBeUndefined();
    expect((await w.session("POST", "", { requestId: randomUUID(), closePullRequests: true })).status).toBe(200);
    expect((await readTask(w.h.deps, w.task.taskId))!.closedAt).toBeDefined();
    expect(w.updated).toEqual(["7:closed"]);
  });

  it("the session close without it (an older Cloud) is as it was: the task closes and the pull request stays", async () => {
    const w = await fixture();
    expect((await w.session("POST", "", { requestId: randomUUID() })).status).toBe(200);
    expect((await readTask(w.h.deps, w.task.taskId))!.closedAt).toBeDefined();
    expect(w.updated).toEqual([]);
    // Any other field is still refused on the plain close.
    const other = await fixture();
    expect((await other.session("POST", "", { requestId: randomUUID(), surprise: true })).status).toBe(400);
  });

  it("the developer close takes the option in the request schema and closes the pull request", async () => {
    const w = await fixture();
    expect(DeveloperTaskCloseRequestSchema.parse({ requestId: randomUUID(), closePullRequests: true })).toMatchObject({ closePullRequests: true });
    expect(parityTaskRoute(`/v1/dev/tasks/${w.task.taskId}/close`, "POST")).toEqual({ taskId: w.task.taskId, action: "close" });
    const answered = await handleTaskRoute(w.h.flow, { method: "POST", path: `/v1/dev/tasks/${w.task.taskId}/close`, caller: w.h.owner, body: JSON.stringify({ requestId: randomUUID(), closePullRequests: true }) });
    expect(answered?.status).toBe(200);
    expect(w.updated).toEqual(["7:closed"]);
  });

  it("a row the preview cannot list (its url past the contract's 500) is never closed: the close closes only what the person was shown", async () => {
    const w = await fixture();
    await w.h.store.put({ item: {
      ...pullRequestRecordKey(workspaceKey(w.h.deps.companyId, w.task.workspaceId), "demo", 8), entityType: "PULL_REQUEST", workspaceId: w.task.workspaceId, repository: "demo", repositoryUrl: "https://examplehost/example/demo.git", number: 8,
      url: `https://examplehost/${"x".repeat(600)}`, state: "open", headBranch: "rovara/task-7", baseBranch: "main", expectedHeadCommit: "a".repeat(40), title: "t", body: "b", createdByOperationId: randomUUID(), updatedAt: new Date(w.h.clock.now).toISOString(),
    } });
    const listed = await w.session("GET", "?action=close&include=pull_requests");
    expect((listed.body?.["pullRequests"] as Array<{ number: number }>).map((entry) => entry.number)).toEqual([7]);
    expect((await w.session("POST", "", { requestId: randomUUID(), closePullRequests: true })).status).toBe(200);
    expect(w.updated).toEqual(["7:closed"]);
  });
});
