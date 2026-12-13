// Batch WIKI-AUTO-SWITCH (owner 2026-12-13): a project connected after this change takes the person's choice ("Build the wiki automatically?") or the company's default as its OWN explicit row, on every create path
// (web single, web multi-repository, bulk), audited before the row. A row that cannot be written never fails the create (the project is then OFF). An existing project is never touched.
import { describe, expect, it, vi } from "vitest";
import { AgentXError, WIKI_AUTO_SWITCH_AUDIT, type BulkCreateClientProjectsResponse } from "@agentx/contracts";
import { COMPANY_A } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { upkeepWikiAutoSwitchKey, wikiAutoDefaultKey } from "../../packages/broker/src/core/upkeep/keys.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { companyProjectRow } from "../support/company-layout-projects.js";
import { wireDocumentClient } from "../support/wire-document-client.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const TIME = "2026-12-01T09:00:00.000Z";
const ADA = "a".repeat(64);
const A = COMPANY_A.orgId;

interface CoreCall { method: string; path: string; body?: string }
function world(options: { core?: "ok" | "throws" | "refuses" | "none" } = {}) {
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
  const registered = vi.fn(async (_developerId: string, _companyId: string, body: unknown) => body);
  const deps: DeveloperRouteDependencies = {
    documentClient: wireDocumentClient(db), tableName: "State", now: () => NOW, companies: companyMembershipFromDynamo(db, "State"),
    companyProjectCreator: async () => A,
    developer: {
      issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn", slackTeamId: "T0123ABCD",
      verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }),
      ...(core === "none" ? {} : { coreTasks: { async route(request: { method: string; path: string; body?: string }) {
        coreCalls.push({ method: request.method, path: request.path, ...(request.body === undefined ? {} : { body: request.body }) });
        if (core === "throws") throw new Error("the core is down");
        if (core === "refuses") return { statusCode: 403, headers: {}, body: JSON.stringify({ error: { code: "FORBIDDEN", message: "not allowed" } }) };
        return { statusCode: 202, headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "s", taskId: "t", repos: [] }) };
      } } }),
    },
    createClientProject: async (_developerId, input) => ({ name: input.repository.split("/")[1]!, latestRevision: 1, companyId: A }),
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
  return { db, deps, post, coreCalls, registered };
}

const rowOf = (w: ReturnType<typeof world>, project: string) => w.db.get(upkeepWikiAutoSwitchKey({ orgId: A, project }).pk, "WIKIAUTOSWITCH") as Record<string, unknown> | undefined;
const setDefault = (w: ReturnType<typeof world>, on: boolean) => w.db.set({ ...wikiAutoDefaultKey(A), entityType: "WIKI_AUTO_DEFAULT", orgId: A, on, changedAt: TIME });

describe("creating a project writes its own wiki switch row", () => {
  it("web, one repository: with no choice and no saved default the project takes ON (the company's default), written as its own explicit row", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects", { repository: "acme/demo" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(rowOf(w, "demo")).toMatchObject({ entityType: "WIKI_AUTO_SWITCH", orgId: A, project: "demo", on: true, by: "connect" });
    // Another, older project of the company has no row and is OFF.
    expect(rowOf(w, "docs")).toBeUndefined();
  });

  it("follows the company's default when it is OFF, and the person's choice wins over it either way", async () => {
    const w = world({ core: "none" });
    setDefault(w, false);
    await w.post("/v1/dev/client/projects", { repository: "acme/demo" });
    expect(rowOf(w, "demo")).toMatchObject({ on: false, by: "connect" });
    await w.post("/v1/dev/client/projects", { repository: "acme/docs", wikiAuto: true });
    expect(rowOf(w, "docs")).toMatchObject({ on: true });
    setDefault(w, true);
    await w.post("/v1/dev/client/projects", { repository: "acme/api", wikiAuto: false });
    expect(rowOf(w, "api")).toMatchObject({ on: false });
    // The default moving later never touches a project that has its row.
    expect(rowOf(w, "demo")).toMatchObject({ on: false });
  });

  it("web, several repositories in one project: one row for the one project", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects", { repositories: ["acme/demo", "acme/docs"], wikiAuto: false });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(rowOf(w, "demo")).toMatchObject({ on: false, by: "connect" });
    expect(rowOf(w, "docs")).toBeUndefined();
  });

  it("bulk: one row for each project that was created (the one choice for all), none for a repository that was refused", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects/bulk", { repositories: ["acme/demo", "acme/gone", "acme/docs", "acme/api"], wikiAuto: true });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    for (const project of ["demo", "docs", "api"]) expect(rowOf(w, project), project).toMatchObject({ on: true, by: "connect" });
    expect(rowOf(w, "gone")).toBeUndefined();
  });

  it("a body that names anything but a boolean is refused and nothing is created", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects", { repository: "acme/demo", wikiAuto: "yes" });
    expect(answer.status).toBe(400);
    expect(rowOf(w, "demo")).toBeUndefined();
  });

  it("the choice is audited naming the person, and a row that cannot be written never fails the create", async () => {
    const w = world({ core: "none" });
    const answer = await w.post("/v1/dev/client/projects", { repository: "acme/demo" });
    expect(answer.status).toBe(200);
    const events = w.db.find((row) => JSON.stringify(row).includes(WIKI_AUTO_SWITCH_AUDIT));
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).toContain(ADA);
    const broken = world({ core: "none" });
    const client = broken.deps.documentClient;
    const send = client.send.bind(client);
    client.send = async (command) => {
      if (JSON.stringify((command as { input: unknown }).input).includes("WIKIAUTOSWITCH")) throw new Error("down");
      return send(command);
    };
    const survived = await broken.post("/v1/dev/client/projects", { repository: "acme/demo" });
    expect(survived.status, JSON.stringify(survived.body)).toBe(200);
    expect(rowOf(broken, "demo")).toBeUndefined();
  });
});
