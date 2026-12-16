// Row 140: Get ready starts by itself when a project is created, on every create path (web single, web multi-repository, bulk, and the CLI's `project add`), with exactly one start per project, each with its own request id. It is best
// effort: a start that is refused, fails, throws or is not wired never fails the create. A repeat or a later revision of a project starts nothing.
// Batch C (C5): every created project gets one row recording that its Get ready is owed. A create of one project starts it before it answers (as before) and deletes the row when the start answered; a bulk create starts NOTHING inside its
// request (a start takes about ten seconds: 15 of them ran a function past its limit on beta) and answers at once with the rows left for the one-minute pass (core-host/get-ready-starts.ts).
import { describe, expect, it, vi } from "vitest";
import { AgentXError, agentXError, type BulkCreateClientProjectsResponse } from "@agentx/contracts";
import { COMPANY_A } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { startGetReadyBestEffort } from "../../packages/broker/src/aws/environment-routes.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { companyProjectRow } from "../support/company-layout-projects.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { listPendingStarts, readGetReady } from "../../packages/broker/src/core/environment/pending-start.js";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const TIME = "2026-12-01T09:00:00.000Z";
const ADA = "a".repeat(64);
const A = COMPANY_A.orgId;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

describe("startGetReadyBestEffort", () => {
  const logs: Array<Record<string, unknown>> = [];
  const log = (entry: Record<string, unknown>) => { logs.push(entry); };
  it("starts once with the one request id it was given, and says so", async () => {
    logs.length = 0;
    const start = vi.fn(async () => ({ taskId: "t1" }));
    expect(await startGetReadyBestEffort({ project: "demo", requestId: "id-1", start, log })).toBe(true);
    expect(start.mock.calls).toEqual([[{ requestId: "id-1" }]]);
    expect(logs).toEqual([{ event: "project.get_ready_auto_started", project: "demo" }]);
  });
  it("a refusal, a plain throw and a start that never answers are all swallowed; only the project and the refusal's code are logged", async () => {
    logs.length = 0;
    const refused = vi.fn(async () => { throw agentXError("FORBIDDEN", "private detail the log must not carry"); });
    expect(await startGetReadyBestEffort({ project: "demo", requestId: "id-1", start: refused, log })).toBe(false);
    expect(await startGetReadyBestEffort({ project: "demo", requestId: "id-2", start: async () => { throw new Error("a plain error with no code"); }, log })).toBe(false);
    expect(await startGetReadyBestEffort({ project: "demo", requestId: "id-3", start: () => new Promise(() => undefined), log, waitMs: 5 })).toBe(false);
    expect(logs).toEqual([
      { event: "project.get_ready_auto_start_failed", project: "demo", reason: "FORBIDDEN" },
      { event: "project.get_ready_auto_start_failed", project: "demo", reason: "error" },
      { event: "project.get_ready_auto_start_failed", project: "demo", reason: "error" },
    ]);
    expect(JSON.stringify(logs)).not.toContain("private detail");
  });
});

interface CoreCall { method: string; path: string; body?: string }
function world(options: { core?: "ok" | "throws" | "refuses" | "none" | "hangs" } = {}) {
  const db = new FakeDynamoDb({ seed: 9 });
  const claims: Record<string, unknown> = { azp: "web-app", env: "test", sub: ADA, sid: "s-ada", amr: "slack", scope: "projects:create" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false, installLevel: true, secretHash: "f".repeat(64), scopes: ["projects:create"], fullAccess: true, webApp: true, createdAt: TIME, updatedAt: TIME, updatedBy: "test" });
  db.set({ pk: `DEVELOPER#${ADA}`, sk: "META", developerId: ADA, provider: "slack", displayName: "Ada", revoked: false });
  db.set({ pk: "SESSION#s-ada", sk: "META", sessionId: "s-ada", developerId: ADA, amr: "slack", clientId: "web-app", administrator: true, startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  db.set({ pk: `COMPANY_MEMBER#${ADA}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: ADA, companyId: A, role: "admin", joinedAt: TIME });
  for (const name of ["demo", "docs", "api"]) {
    db.set(companyProjectRow(A, name, 1, { repositories: [{ name, url: `https://github.com/acme/${name}`, defaultBranch: "main" }] }));
    db.set({ pk: `ORG#${A}#MEMBER#${ADA}`, sk: `PROJECT#${name}`, entityType: "MEMBERSHIP", ownerKey: ADA, projectName: name, role: "administrator", grantedAt: TIME });
  }
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const coreCalls: CoreCall[] = [];
  const core = options.core ?? "ok";
  const pending = new MemoryDocumentStore();
  const registered = vi.fn(async (_developerId: string, _companyId: string, body: unknown) => body);
  const deps: DeveloperRouteDependencies = {
    documentClient: db, tableName: "State", now: () => NOW, pendingStartStore: pending, companies: companyMembershipFromDynamo(db, "State"),
    companyProjectCreator: async () => A,
    developer: {
      issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn", slackTeamId: "T0123ABCD",
      verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }),
      ...(core === "none" ? {} : { coreTasks: { async route(request: { method: string; path: string; body?: string }) {
        coreCalls.push({ method: request.method, path: request.path, ...(request.body === undefined ? {} : { body: request.body }) });
        if (core === "throws") throw new Error("the core is down");
        if (core === "hangs") return await new Promise<never>(() => undefined);
        if (core === "refuses") return { statusCode: 403, headers: {}, body: JSON.stringify({ error: { code: "FORBIDDEN", message: "not allowed" } }) };
        return { statusCode: 202, headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "s", taskId: "t", repos: [] }) };
      } } }),
    },
    createClientProject: async () => ({ name: "demo", latestRevision: 1, companyId: A }),
    createClientProjects: async () => ({ name: "demo", latestRevision: 1, companyId: A }),
    createClientProjectsBulk: async (): Promise<BulkCreateClientProjectsResponse> => ({ results: [
      { repository: "acme/demo", outcome: "created", project: "demo" }, { repository: "acme/gone", outcome: "refused", reason: "not_available" },
      { repository: "acme/docs", outcome: "created", project: "docs" }, { repository: "acme/api", outcome: "created", project: "api" },
    ] }),
    registerPersonProject: registered,
  };
  const jwt = () => { const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url"); return `Bearer ${part({ alg: "none" })}.${part(claims)}.sig`; };
  const post = async (path: string, body: unknown) => {
    try { return { status: 200, body: await routeDeveloperRequest(deps, { method: "POST", path, headers: { authorization: jwt() }, requestId: "r", body: JSON.stringify(body) }, new URL(path, "https://broker.example.test")) }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message } } as unknown };
    }
  };
  const rows = async () => (await listPendingStarts(pending, A)).map((row) => row.project).sort();
  return { db, deps, post, coreCalls, registered, rows, pending };
}
const starts = (calls: CoreCall[]) => calls.map((call) => ({ method: call.method, path: call.path, requestId: (JSON.parse(call.body ?? "{}") as { requestId?: string }).requestId }));

describe("creating a project starts Get ready, once, on each path", () => {
  it("web, one repository: exactly one start for the new project, with a uuid request id and nothing else in the body", async () => {
    const w = world();
    const answer = await w.post("/v1/dev/client/projects", { repository: "acme/demo" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(w.coreCalls).toHaveLength(1);
    expect(w.coreCalls[0]).toMatchObject({ method: "POST", path: "/v1/dev/projects/demo/environment/session" });
    const body = JSON.parse(w.coreCalls[0]!.body!) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["requestId"]);
    expect(body["requestId"]).toMatch(UUID);
    // The start answered, so the row that recorded it is gone.
    expect(await w.rows()).toEqual([]);
  });

  it("web, several repositories in one project: exactly one start", async () => {
    const w = world();
    const answer = await w.post("/v1/dev/client/projects", { repositories: ["acme/demo", "acme/docs"] });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(starts(w.coreCalls).map((call) => call.path)).toEqual(["/v1/dev/projects/demo/environment/session"]);
  });

  it("bulk: one row for each project that was created and none for a repository that was refused; nothing is started inside the request; each row has its own request id", async () => {
    const w = world();
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: ["acme/demo", "acme/gone", "acme/docs", "acme/api"] });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(w.coreCalls).toEqual([]);
    expect(await w.rows()).toEqual(["api", "demo", "docs"]);
    const ids = (await listPendingStarts(w.pending, A)).map((row) => row.requestId);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(UUID);
  });

  it.each([15, 32])("bulk of %i: every created project has its row, nothing is started inside the request, the count is logged; a retry (the first answer lost) adds no row and changes no row", async (count) => {
    const w = world();
    const names = Array.from({ length: count }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);
    w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse> => ({ results: names.map((name) => ({ repository: `acme/${name}`, outcome: "created" as const, project: name })) });
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: names.map((name) => `acme/${name}`) });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect((answer.body as BulkCreateClientProjectsResponse).results).toHaveLength(count);
    expect(w.coreCalls).toEqual([]);
    expect(await w.rows()).toEqual(names);
    expect(vi.mocked(console.log).mock.calls.map(([line]) => String(line)).find((line) => line.includes("client.projects_bulk_created"))).toMatch(new RegExp(`"created":${String(count)}.*"getReadyQueued":${String(count)}`, "u"));
    const before = await listPendingStarts(w.pending, A);
    // The retry: Code refuses each repository as its name is taken (nothing is made twice), so nothing is recorded or started again.
    w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse> => ({ results: names.map((name) => ({ repository: `acme/${name}`, outcome: "refused" as const, reason: "name_taken" as const })) });
    expect((await w.post("/v1/dev/client/projects/bulk", { repositories: names.map((name) => `acme/${name}`) })).status).toBe(200);
    expect(await listPendingStarts(w.pending, A)).toEqual(before);
    expect(w.coreCalls).toEqual([]);
  });

  it("bulk answers at once even when the core never answers a start (the create is never slower than its own writes)", async () => {
    const w = world({ core: "hangs" });
    const names = Array.from({ length: 40 }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);
    // 40 projects are two requests (one asks for at most 32 repositories).
    const began = Date.now();
    for (const part of [names.slice(0, 32), names.slice(32)]) {
      w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse> => ({ results: part.map((name) => ({ repository: `acme/${name}`, outcome: "created" as const, project: name })) });
      expect((await w.post("/v1/dev/client/projects/bulk", { repositories: part.map((name) => `acme/${name}`) })).status).toBe(200);
    }
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await w.rows()).toEqual(names);
  });

  it("bulk: the rows are for the company the create itself used, not another read of the person's company", async () => {
    const w = world();
    const other = "org_otherco0000000000000";
    w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse & { companyId: string }> => ({ companyId: other, results: [{ repository: "acme/demo", outcome: "created", project: "demo" }] });
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: ["acme/demo"] });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(await listPendingStarts(w.pending, other as never)).toHaveLength(1);
    expect(await w.rows()).toEqual([]);
    // The answer to the web is the rows alone, as before (no company in it).
    expect(Object.keys(answer.body as object)).toEqual(["results"]);
  });

  it("bulk: when no row can be written the projects are started in the request (one bounded round); every created project is still answered created, and any that did not start reads not_started (not_recorded) on its page", async () => {
    const w = world();
    const names = Array.from({ length: 6 }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);
    w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse> => ({ results: names.map((name) => ({ repository: `acme/${name}`, outcome: "created" as const, project: name })) });
    // The WAIT rows cannot be written; the "not started" record (a transaction) can.
    w.pending.put = async () => { throw new Error("the store is down"); };
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: names.map((name) => `acme/${name}`) });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const rows = (answer.body as BulkCreateClientProjectsResponse).results;
    expect(starts(w.coreCalls)).toHaveLength(4);
    // A created project is never answered "refused" (that reason means the request ran out before the project was made, and a retry would hit name_taken).
    expect(rows).toEqual(names.map((name) => ({ repository: `acme/${name}`, outcome: "created", project: name })));
    const company = A as never;
    for (const name of names.slice(4)) expect(await readGetReady(w.pending, company, name)).toMatchObject({ state: "not_started", reason: "not_recorded" });
  });

  it("bulk: a store that takes no write at all still answers every created project created (the project exists), and nothing throws", async () => {
    const w = world();
    const names = Array.from({ length: 6 }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);
    w.deps.createClientProjectsBulk = async (): Promise<BulkCreateClientProjectsResponse> => ({ results: names.map((name) => ({ repository: `acme/${name}`, outcome: "created" as const, project: name })) });
    w.pending.put = async () => { throw new Error("the store is down"); };
    w.pending.transact = async () => { throw new Error("the store is down"); };
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: names.map((name) => `acme/${name}`) });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect((answer.body as BulkCreateClientProjectsResponse).results.map((row) => row.outcome)).toEqual(names.map(() => "created"));
  });

  it("an install with no core has no Get ready: a bulk create answers its rows as they are (none is called not started) and records nothing", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: ["acme/demo", "acme/gone", "acme/docs", "acme/api"] });
    expect((answer.body as BulkCreateClientProjectsResponse).results.map((row) => row.outcome)).toEqual(["created", "refused", "created", "created"]);
    expect(await w.rows()).toEqual([]);
  });

  it("a repeat of the same row's start (an earlier start timed out) is made with the row's own request id, so the core can answer it as the first one's duplicate", async () => {
    const w = world();
    expect((await w.post("/v1/dev/client/projects", { repository: "acme/demo" })).status).toBe(200);
    const [call] = w.coreCalls;
    expect((JSON.parse(call!.body!) as { requestId: string }).requestId).toMatch(UUID);
  });

  it("the CLI's project add: one start for a first revision; a repeat of one already registered and a later revision start nothing", async () => {
    const w = world();
    const person = (reply: unknown) => { w.registered.mockResolvedValueOnce(reply); };
    person({ project: { definition: { name: "demo", revision: 1 } }, duplicate: false });
    expect((await w.post("/v1/dev/projects", { definition: {} })).status).toBe(200);
    expect(starts(w.coreCalls).map((call) => call.path)).toEqual(["/v1/dev/projects/demo/environment/session"]);
    person({ project: { definition: { name: "demo", revision: 1 } }, duplicate: true });
    person({ project: { definition: { name: "demo", revision: 2 } }, duplicate: false });
    await w.post("/v1/dev/projects", { definition: {} });
    await w.post("/v1/dev/projects", { definition: {} });
    expect(w.coreCalls).toHaveLength(1);
  });

  it.each(["throws", "refuses", "none"] as const)("a start that %s never fails the create, on any path", async (core) => {
    const w = world({ core });
    expect((await w.post("/v1/dev/client/projects", { repository: "acme/demo" })).status).toBe(200);
    expect((await w.post("/v1/dev/client/projects", { repositories: ["acme/demo", "acme/docs"] })).status).toBe(200);
    expect((await w.post("/v1/dev/client/projects/bulk", { repositories: ["acme/demo", "acme/gone", "acme/docs", "acme/api"] })).status).toBe(200);
    w.registered.mockResolvedValueOnce({ project: { definition: { name: "demo", revision: 1 } }, duplicate: false });
    expect((await w.post("/v1/dev/projects", { definition: {} })).status).toBe(200);
    // A start that did not work leaves its project's row, so the one-minute job makes it again (never "nothing"). An install with no core has no Get ready at all: nothing is owed, so no row.
    expect(await w.rows()).toEqual(core === "none" ? [] : ["api", "demo", "docs"]);
  });
});
