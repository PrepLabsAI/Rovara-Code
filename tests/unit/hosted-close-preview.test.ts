// The Close dialog on a HOSTED install: Cloud reads `GET /v1/dev/tasks/{id}/close?action=close&include=pull_requests` and then closes with `POST /v1/dev/tasks/{id}/close` (`closePullRequests` when the person ticked the box).
// This install has no live workspace inspection (`closeInspection` is not wired), so the read answers the contract's "no preview" with the pull requests listed, and never a digest or a claim that anything was checked.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TaskClosePreviewResponseSchema, change, orgProjectCatalogKey, projectRevisionKey, type CodeHost, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { closePullRequestsPendingKey } from "../../packages/broker/src/core/task-flow/close-pull-request-retry.js";
import { CLOSED_WITH_TASK_COMMENT } from "../../packages/broker/src/core/task-flow/close-pull-requests.js";
import { publishedWorkCheck } from "../../packages/broker/src/core/stale-wait/published-work.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { createCoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { createCoreDevRoutes, type CompanyMembership, type DeployedCaller } from "../../packages/broker/src/core-host/dev-routes.js";
import { parityTaskRoute } from "../../packages/broker/src/core-host/parity-task-routes.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";

const OTHER = "org_corehost00000000000b";
const REPO_URL = "https://github.com/example/demo.git";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: REPO_URL, path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const SERVICES = () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } });
const get = (path: string) => ({ method: "GET", path, headers: {}, body: "" });
const post = (path: string, body: unknown = {}) => ({ method: "POST", path, headers: {}, body: JSON.stringify(body) });
const callerOf = (companyId: string, personId?: string): DeployedCaller => {
  const base: DeployedCaller = { principal: testOwnerPrincipal({ companyId }), client: "web", webApp: true };
  return personId === undefined ? base : { ...base, principal: { ...base.principal, personId } };
};
const bodyOf = (answer: { body: string } | undefined) => JSON.parse(answer!.body) as Record<string, unknown>;

async function hosted() {
  const world = createFakeWorld();
  for (const company of [FAKE_COMPANY, OTHER]) {
    await world.store.put({ item: { ...projectRevisionKey(company, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
    await world.store.put({ item: { ...orgProjectCatalogKey(company, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  }
  // The deployed company rule: only the person the task runs for acts as its owner (so `ownerActing` is wired, as the hosted routes need).
  const access: TaskFlowDeps["access"] = { ...createOwnerTaskAccess(), ownerActing: async (principal, task) => (principal.personId === task.developerId || developerIdOf(principal) === task.developerId ? { actorId: task.ownerKey } : undefined) };
  const app = createCoreHostApp({
    modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now,
    runtime: () => ({ callbackSigningKey: Buffer.alloc(32, 7), access, repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined, services: SERVICES, ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const } }),
  });
  const members = new Map<string, CompanyMembership>();
  const remember = (companyId: string, personId?: string) => { const caller = callerOf(companyId, personId); members.set(caller.principal.personId + companyId, { companyId, role: "owner" }); return caller; };
  const routes = createCoreDevRoutes({ app, companyOf: async (caller) => members.get(caller.principal.personId + caller.principal.companyId), wiring: () => ({ origin: () => "https://api.example" }) });
  const owner = remember(FAKE_COMPANY);
  const runtime = await app.runtimeFor(FAKE_COMPANY);
  const deps = runtime.flow.deps;
  // The code host: the pull request is open on the branch Rovara opened it from; every write is noted.
  const updated: string[] = [], comments: string[] = [];
  const host = {
    kind: "github", capabilities: {},
    getChangeRequest: async (ref: { id: string }) => ({ ref, state: "open", sourceBranch: "rovara/task-7", targetBranch: "main", headRevision: "a".repeat(40), title: "t", body: "b" }),
    updateChangeRequest: async (ref: { id: string }, update: { state?: string }) => { updated.push(`${ref.id}:${String(update.state)}`); },
    postComment: async (ref: { id: string }, text: string) => { comments.push(`${ref.id}:${text}`); },
  } as unknown as CodeHost;
  const registry = createAdapterRegistry(); registry.register("code-host", "github", host);
  deps.codeHosts = registry;
  const { task } = await runtime.flow.start({ principal: owner.principal, origin: "app", client: "test" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint" });
  const openPr = (number: number, state = "open") => deps.store.put({ item: {
    ...pullRequestRecordKey(workspaceKey(FAKE_COMPANY, task.workspaceId), "demo", number), entityType: "PULL_REQUEST", workspaceId: task.workspaceId, repository: "demo", repositoryUrl: REPO_URL, number,
    url: `https://github.com/example/demo/pull/${number}`, state, headBranch: "rovara/task-7", baseBranch: "main", expectedHeadCommit: "a".repeat(40), title: "t", body: "b", createdByOperationId: randomUUID(), updatedAt: new Date(world.clock.now).toISOString(),
  } });
  await openPr(7);
  return { world, routes, owner, remember, deps, taskId: task.taskId, task, updated, comments, openPr, preview: (query: string, caller: DeployedCaller = owner) => routes.route(get(`/v1/dev/tasks/${task.taskId}/close${query}`), caller), close: (body: unknown, caller: DeployedCaller = owner) => routes.route(post(`/v1/dev/tasks/${task.taskId}/close`, body), caller) };
}

describe("the Close preview on a hosted install (no live inspection)", () => {
  it("is a world with no workspace inspection, and the preview read is a route this install serves", async () => {
    const w = await hosted();
    expect(w.deps.closeInspection).toBeUndefined();
    expect(parityTaskRoute(`/v1/dev/tasks/${w.taskId}/close`, "GET")).toEqual({ taskId: w.taskId, action: "close-preview" });
    expect(parityTaskRoute(`/v1/dev/tasks/${w.taskId}/close`, "POST")).toEqual({ taskId: w.taskId, action: "close" });
    expect(parityTaskRoute(`/v1/dev/tasks/${w.taskId}/close`, "PUT")).toBeUndefined();
    expect(parityTaskRoute(`/v1/dev/tasks/${w.taskId}/plan`, "GET")).toEqual({ taskId: w.taskId, action: "plan" });
  });

  it("lists the task's open Rovara pull request when asked, as the contract reads it, and says no preview: no digest, no inspection, nothing 'checked'", async () => {
    const w = await hosted();
    const answer = await w.preview("?action=close&include=pull_requests");
    expect(answer?.statusCode).toBe(200);
    expect(bodyOf(answer)).toEqual({ preview: null, unavailable: "inspection_required", pullRequests: [{ repository: "demo", number: 7, url: "https://github.com/example/demo/pull/7" }] });
    expect(TaskClosePreviewResponseSchema.parse(bodyOf(answer))).toMatchObject({ preview: null });
    expect(answer!.body).not.toMatch(/digest|inspection"|unpublished|safeToClose/u);
    // The discard preview is not served either: no preview, never a digest to bind a discard to.
    expect(bodyOf(await w.preview("?action=discard&include=pull_requests"))).toMatchObject({ preview: null, unavailable: "inspection_required" });
  });

  it("an older Cloud (no include) sees the plain answer; an unknown include is ignored; a bad action is refused, and nothing is written by a read", async () => {
    const w = await hosted();
    const before = await w.world.store.get(taskKey(w.taskId));
    expect(bodyOf(await w.preview("?action=close"))).toEqual({ preview: null, unavailable: "inspection_required" });
    expect(bodyOf(await w.preview("?action=close&include=nothing"))).toEqual({ preview: null, unavailable: "inspection_required" });
    expect((await w.preview("?action=bogus"))?.statusCode).toBe(400);
    expect((await w.preview(""))?.statusCode).toBe(400);
    expect(await w.world.store.get(taskKey(w.taskId))).toEqual(before);
    expect(w.updated).toEqual([]);
  });

  it("lists only open rows Rovara still owns: a pull request already closed on its row is not offered, and none means no list", async () => {
    const w = await hosted();
    await w.openPr(8, "closed");
    expect((bodyOf(await w.preview("?action=close&include=pull_requests"))["pullRequests"] as Array<{ number: number }>).map((pr) => pr.number)).toEqual([7]);
    await w.deps.store.update({ key: pullRequestRecordKey(workspaceKey(FAKE_COMPANY, w.task.workspaceId), "demo", 7), ops: [change.set("state", "merged")] });
    expect(bodyOf(await w.preview("?action=close&include=pull_requests"))).toEqual({ preview: null, unavailable: "inspection_required" });
  });

  it("is refused like the close: another company, a colleague who is not the task's owner, and a script token read it as a missing task", async () => {
    const w = await hosted();
    const missing = await w.routes.route(get(`/v1/dev/tasks/${randomUUID()}/close?action=close`), w.remember(OTHER));
    for (const caller of [w.remember(OTHER), w.remember(FAKE_COMPANY, "person-who-is-not-the-owner"), { ...w.owner, scriptToken: { tokenId: "stk_aaaaaaaaaaaaaaaaaaaa" } } as DeployedCaller]) {
      const answer = await w.preview("?action=close&include=pull_requests", caller);
      expect(answer?.statusCode).toBe(404);
      expect(answer!.body).not.toContain("pull/7");
      expect(answer!.body).not.toContain(FAKE_COMPANY);
    }
    expect(missing?.statusCode).toBe(404);
  });
});

describe("the close on a hosted install, with and without the box ticked", () => {
  it("ticked: the task closes and its pull request is closed through the one path, with ONE comment and the marker gone; a repeat adds nothing", async () => {
    const w = await hosted();
    const requestId = randomUUID();
    const answer = await w.close({ requestId, closePullRequests: true });
    expect(answer?.statusCode).toBe(200);
    expect(bodyOf(answer)).toMatchObject({ closed: true });
    expect((await readTask(w.deps, w.taskId))!.closedAt).toBeDefined();
    expect(w.updated).toEqual(["7:closed"]);
    expect(w.comments).toEqual([`7:${CLOSED_WITH_TASK_COMMENT}`]);
    expect(await w.deps.store.get(closePullRequestsPendingKey(FAKE_COMPANY, w.taskId))).toBeUndefined();
    expect((await w.close({ requestId, closePullRequests: true }))?.statusCode).toBe(200);
    expect(w.updated).toEqual(["7:closed"]);
    expect(w.comments).toHaveLength(1);
    // The row says so, so a later preview offers nothing.
    expect(bodyOf(await w.preview("?action=close&include=pull_requests"))).toEqual({ preview: null, unavailable: "inspection_required" });
  });

  it("not ticked (or an older Cloud that sends no field): the task closes and the pull request stays open, with no comment", async () => {
    const w = await hosted();
    expect((await w.close({ requestId: randomUUID() }))?.statusCode).toBe(200);
    expect((await readTask(w.deps, w.taskId))!.closedAt).toBeDefined();
    const other = await hosted();
    expect((await other.close({ requestId: randomUUID(), closePullRequests: false }))?.statusCode).toBe(200);
    for (const run of [w, other]) { expect(run.updated).toEqual([]); expect(run.comments).toEqual([]); }
  });

  it("a pull request that changed on the host since is left alone and the task still closes", async () => {
    const w = await hosted();
    (w.deps.codeHosts!.get("code-host", "github") as unknown as { getChangeRequest: unknown }).getChangeRequest = async (ref: { id: string }) => ({ ref, state: "open", sourceBranch: "rovara/task-7", targetBranch: "main", headRevision: "b".repeat(40), title: "t", body: "b" });
    expect((await w.close({ requestId: randomUUID(), closePullRequests: true }))?.statusCode).toBe(200);
    expect((await readTask(w.deps, w.taskId))!.closedAt).toBeDefined();
    expect(w.updated).toEqual([]);
    expect(w.comments).toEqual([]);
  });

  it("a closePullRequests that is not a boolean is refused before anything happens", async () => {
    const w = await hosted();
    expect((await w.close({ requestId: randomUUID(), closePullRequests: "yes" }))?.statusCode).toBe(400);
    expect((await readTask(w.deps, w.taskId))!.closedAt).toBeUndefined();
    expect(w.updated).toEqual([]);
  });
});

describe("what this install never claims", () => {
  it("a task whose work is not recorded as published is not called checked or clean: the answer carries no unpublished list, no inspection and no digest", async () => {
    const w = await hosted();
    // Records alone cannot say this task's work was published (a coding run was recorded and no pull request holds all of it): the record check is `unchecked`, never `clean`.
    expect(await publishedWorkCheck(w.deps, (await readTask(w.deps, w.taskId))!)).not.toBe("clean");
    const answer = await w.preview("?action=close&include=pull_requests");
    expect(bodyOf(answer)["preview"]).toBeNull();
    expect(Object.keys(bodyOf(answer)).sort()).toEqual(["preview", "pullRequests", "unavailable"]);
  });

  it("the guarded close and a discard stay refused: a digest is never accepted, and the task and its pull request are left exactly as they were", async () => {
    const w = await hosted();
    const before = await w.world.store.get(taskKey(w.taskId));
    for (const fields of [{ expectedPreviewDigest: "a".repeat(64) }, { expectedPreviewDigest: "a".repeat(64), discard_unpublished: true }, { expectedPreviewDigest: "a".repeat(64), closePullRequests: true }]) {
      const refused = await w.close({ requestId: randomUUID(), ...fields });
      expect(refused?.statusCode, JSON.stringify(fields)).toBeGreaterThanOrEqual(400);
    }
    expect((await readTask(w.deps, w.taskId))!.closedAt).toBeUndefined();
    expect(await w.world.store.get(taskKey(w.taskId))).toEqual(before);
    expect(w.updated).toEqual([]);
    expect(w.comments).toEqual([]);
  });
});
