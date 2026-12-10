// #1650: the old engine's Slack thread workspaces, and the tasks and cancels asked through them, can no longer be made (the thread routes find the project by
// name alone, which no company holds: tests/contract/slack-lazy-workspace.test.ts), and #1662 deletes them. Until then the worker callback route still verifies
// what a late worker of such a workspace sends, so the workspace, its running task and the queued cancel are written here as the cancel path writes them.
import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkerInvocation, WorkspaceInstance } from "../../packages/contracts/src/index.js";
import { RepositoryGrantService } from "../../packages/broker/src/repository-access.js";
import { issueCapability, requestCancellation } from "../../packages/broker/src/aws/cancellation.js";
import { createWorkerCallbackSinks } from "../../packages/worker/src/callback-client.js";
import { call, createBroker, loadSlackBroker } from "../support/slack-broker.js";

// Synthetic vector: HKDF-SHA256(UTF8("c" repeated 64),
// UTF8("agentx:callback-key-derivation:v1"), UTF8("agentx:cancel-callbacks:v1"), 32).
// Token fixtures deliberately do not call the production derivation or verifier.
const ROOT = "c".repeat(64);
const CHILD = Buffer.from("301ab48332d480814d0c7624fc8f3e3a40e5a811f1a7d236456e6b081189e9db", "hex");
const at = "2026-11-28T12:00:00.000Z";

beforeAll(async () => { await loadSlackBroker(); });
afterEach(() => vi.restoreAllMocks());

/** An old-engine workspace running one task, and the cancel of that task queued for the worker (through the shared cancel path). */
async function cancellation(options: Parameters<typeof createBroker>[0] = {}) {
  const broker = createBroker(options);
  const workspaceId = randomUUID();
  const targetOperationId = randomUUID();
  broker.db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: "o".repeat(64), projectName: "payments", projectRevision: 1,
    deploymentMode: "ec2-ebs", rootPath: "/mnt/workspace", status: "BUSY", activeOperationId: targetOperationId, fence: 1, createdAt: at, updatedAt: at });
  broker.db.set({ pk: `WORKSPACE#${workspaceId}`, sk: `OPERATION#${targetOperationId}`, entityType: "OPERATION", eventSequence: 0, id: targetOperationId, workspaceId, kind: "task",
    requestId: randomUUID(), payloadHash: "a".repeat(64), status: "RUNNING", fence: 1, createdAt: at, updatedAt: at });
  const workspace = broker.db.get(`WORKSPACE#${workspaceId}`, "META") as unknown as WorkspaceInstance;
  const stop = await requestCancellation({ documentClient: broker.db, tableName: "state", callbackSigningKey: ROOT }, workspace, targetOperationId, {});
  expect(stop.duplicate).toBe(false);
  const operationId = stop.operation.id;
  const invocation = broker.db.find((item) => item.entityType === "OUTBOX" && item.operationId === operationId)[0]!.invocation as WorkerInvocation;
  const claims = {
    version: 1, purpose: "cancel-result", workspaceId, operationId, targetOperationId,
    fence: invocation.fence, actions: ["result"], expiresAt: Math.floor(Date.now() / 1000) + 32400,
  };
  return { ...broker, workspaceId, operationId, targetOperationId, invocation, claims };
}
type Fixture = Awaited<ReturnType<typeof cancellation>>;

function signBody(body: string, key = CHILD, prefix = "cancel-v1") {
  return `${prefix}.${body}.${createHmac("sha256", key).update(`${prefix}.${body}`).digest("base64url")}`;
}
function token(claims: unknown, key = CHILD) {
  return signBody(Buffer.from(JSON.stringify(claims)).toString("base64url"), key);
}
function callback(fixture: Fixture, capability: string, action = "result", route: { workspaceId?: string; operationId?: string } = {}) {
  return call(fixture.handler, {
    method: "POST", path: `/v1/internal/workspaces/${route.workspaceId ?? fixture.workspaceId}/operations/${route.operationId ?? fixture.operationId}/${action}`,
    headers: { "x-agentx-callback-capability": capability }, body: { status: "SUCCEEDED" },
  });
}
async function denied(fixture: Fixture, capability: string, action = "result", route = {}) {
  const before = structuredClone([...fixture.db.items]);
  const writes = vi.fn();
  const remove = fixture.db.onWrite(writes);
  const answer = await callback(fixture, capability, action, route);
  remove();
  expect(answer).toMatchObject({ status: 409, body: { error: { code: "CALLBACK_FORBIDDEN" } } });
  expect([...fixture.db.items]).toEqual(before);
  expect(writes).not.toHaveBeenCalled();
  expect(fixture.brokerInput.s3.send).not.toHaveBeenCalled();
  expect(fixture.brokerInput.githubPullRequests.reconcilePullRequest).not.toHaveBeenCalled();
  expect(fixture.brokerInput.githubPullRequests.updatePullRequest).not.toHaveBeenCalled();
  expect(fixture.brokerInput.codeBuild.start).not.toHaveBeenCalled();
  expect(JSON.stringify(answer.body)).not.toContain(capability);
  return answer;
}

describe("cancel-only callback verification (#201 Release A)", () => {
  it("accepts the pinned child-key vector through the unchanged worker callback client", async () => {
    const fixture = await cancellation();
    const invocation = { ...fixture.invocation, callbackCapability: token(fixture.claims) };
    const sinks = createWorkerCallbackSinks({
      controlPlaneUrl: "https://broker.example.test", invocation,
      fetchImplementation: async (input, init) => {
        const request = new Request(input, init);
        const answer = await call(fixture.handler, {
          method: request.method, path: new URL(request.url).pathname,
          headers: Object.fromEntries(request.headers), body: await request.json(),
        });
        return new Response(JSON.stringify(answer.body), { status: answer.status });
      },
    });
    await sinks.terminalSink({ operationId: fixture.operationId, status: "SUCCEEDED", result: { status: "CANCELLED" } });
    expect(fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, `OPERATION#${fixture.operationId}`)).toMatchObject({ status: "SUCCEEDED" });
    expect(fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, `OPERATION#${fixture.targetOperationId}`)).toMatchObject({ status: "CANCELLED" });
    expect(fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, "META")).not.toHaveProperty("activeOperationId");
    expect((await callback(fixture, invocation.callbackCapability)).status).toBe(200);
  });

  it("preserves a target that completed through its own root-signed callback first", async () => {
    const fixture = await cancellation();
    const finished = await call(fixture.handler, {
      method: "POST", path: `/v1/internal/workspaces/${fixture.workspaceId}/operations/${fixture.targetOperationId}/result`,
      headers: { "x-agentx-callback-capability": issueCapability({ callbackSigningKey: ROOT }, fixture.workspaceId, fixture.targetOperationId, fixture.claims.fence) },
      body: { operationId: fixture.targetOperationId, status: "SUCCEEDED" },
    });
    expect(finished.status).toBe(200);
    expect((await callback(fixture, token(fixture.claims))).status).toBe(200);
    expect(fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, `OPERATION#${fixture.targetOperationId}`)).toMatchObject({ status: "SUCCEEDED" });
  });


  it("refuses eval-plan on this host even with a root capability that names it, before any read (DEC 253c: only the core callback layer serves it)", async () => {
    const fixture = await cancellation();
    const body = Buffer.from(JSON.stringify({ workspaceId: fixture.workspaceId, operationId: fixture.operationId, fence: fixture.invocation.fence, actions: ["eval-plan"], expiresAt: Math.floor(Date.now() / 1000) + 60 })).toString("base64url");
    const root = `${body}.${createHmac("sha256", ROOT).update(body).digest("base64url")}`;
    const before = structuredClone([...fixture.db.items]);
    const answer = await callback(fixture, root, "eval-plan");
    expect(answer).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
    expect([...fixture.db.items]).toEqual(before);
    // Without the action in the capability: the capability refusal, as for every action.
    await denied(fixture, fixture.invocation.callbackCapability, "eval-plan");
  });

  it("refuses browser-evidence on this host even with a root capability that names it, before any read (TE-H1: only the core callback layer serves it), and never serves the sign-in route", async () => {
    const fixture = await cancellation();
    const named = (actions: string[]) => { const body = Buffer.from(JSON.stringify({ workspaceId: fixture.workspaceId, operationId: fixture.operationId, fence: fixture.invocation.fence, actions, expiresAt: Math.floor(Date.now() / 1000) + 60 })).toString("base64url"); return `${body}.${createHmac("sha256", ROOT).update(body).digest("base64url")}`; };
    const before = structuredClone([...fixture.db.items]);
    expect(await callback(fixture, named(["browser-evidence"]), "browser-evidence")).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
    expect([...fixture.db.items]).toEqual(before);
    // The capability check comes first: a capability that does not name the action, or no capability at all, is the capability refusal.
    await denied(fixture, fixture.invocation.callbackCapability, "browser-evidence");
    await denied(fixture, named(["events"]), "browser-evidence");
    // The saved sign-in callback is not a route here at all, whatever the capability names.
    expect((await callback(fixture, named(["browser-evidence-sign-in"]), "browser-evidence-sign-in")).status).toBeGreaterThanOrEqual(400);
    expect([...fixture.db.items]).toEqual(before);
  });




  it.each(["workspaceId", "targetOperationId"])("binds signed %s to the route and stored cancel", async (field) => {
    const fixture = await cancellation();
    await denied(fixture, token({ ...fixture.claims, [field]: field === "fence" ? fixture.claims.fence + 1 : randomUUID() }));
  });

  it.each(["missing"])("rejects a %s target binding", async (mode) => {
    const fixture = await cancellation();
    const target = fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, `OPERATION#${fixture.targetOperationId}`)!;
    if (mode === "missing") fixture.db.delete(String(target.pk), String(target.sk));
    else if (mode === "fence") target.fence = fixture.claims.fence + 1;
    else target.workspaceId = randomUUID();
    await denied(fixture, token(fixture.claims));
  });

  it("keeps the existing stale-workspace guard after authenticating a child token", async () => {
    const fixture = await cancellation();
    const workspace = fixture.db.get(`WORKSPACE#${fixture.workspaceId}`, "META")!;
    workspace.fence = fixture.claims.fence + 1;
    const before = structuredClone([...fixture.db.items]);
    const answer = await callback(fixture, token(fixture.claims));
    expect(answer.body.error).toMatchObject({ code: "STALE_FENCE" });
    expect([...fixture.db.items]).toEqual(before);
  });

  it("never accepts the child key as a generic root capability or falls back on bad prefixes", async () => {
    const fixture = await cancellation();
    const body = Buffer.from(JSON.stringify(fixture.claims)).toString("base64url");
    const generic = `${body}.${createHmac("sha256", CHILD).update(body).digest("base64url")}`;
    for (const value of [generic, signBody(body, CHILD, "cancel-v2"), `cancel-v1.${fixture.invocation.callbackCapability}`, `${token(fixture.claims)}.extra`]) {
      await denied(fixture, value);
    }
  });

  it("rejects malformed JSON and noncanonical body or signature encodings", async () => {
    const fixture = await cancellation();
    const good = token(fixture.claims);
    const [, body, signature] = good.split(".");
    for (const value of [
      signBody(Buffer.from("{").toString("base64url")), signBody(Buffer.from("null").toString("base64url")),
      signBody(`${body}=`), signBody(`${body}\n`), signBody("!"),
      `cancel-v1.${body}.${signature}=`, `cancel-v1.${body}.!`, `cancel-v1..${signature}`,
      `cancel-v1.${body}.${"A".repeat(43)}`, `cancel-v1.${"A".repeat(8192)}.${signature}`,
    ]) await denied(fixture, value);
  });

  it("cannot mint a repository grant with the child or a repository key derived from it", async () => {
    const resolve = vi.fn(async () => ({ token: "must-not-be-issued" }));
    const realKey = createHmac("sha256", ROOT).update("agentx:repository-grants:v3").digest();
    const verifier = new RepositoryGrantService(realKey, resolve);
    const fixture = await cancellation({ extra: { repositoryGrants: verifier } });
    const scope = {
      ownerKey: "owner", projectName: "payments", workspaceId: fixture.workspaceId, operationId: fixture.operationId,
      repositories: [{ credentialRef: "github-app", repositoryUrl: "https://github.com/example/demo.git", access: "clone" as const }],
    };
    const forged = [CHILD, createHmac("sha256", CHILD).update("agentx:repository-grants:v3").digest()]
      .map((key) => new RepositoryGrantService(key, resolve).issue(scope));
    const before = structuredClone([...fixture.db.items]);
    for (const grant of [token(fixture.claims), ...forged]) {
      const answer = await call(fixture.handler, {
        method: "POST", path: `/v1/internal/workspaces/${fixture.workspaceId}/operations/${fixture.operationId}/repository-credentials`,
        headers: { "x-agentx-repository-grant": grant }, body: scope.repositories[0],
      });
      expect(answer).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    }
    expect([...fixture.db.items]).toEqual(before);
    expect(resolve).not.toHaveBeenCalled();
  });
});
