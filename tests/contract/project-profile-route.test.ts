// Row 141: `GET /v1/dev/projects/{project}/profile` serves the profile the end of a Get ready run saved. A member of the project's company reads it (no grant needed); another company's person, an unknown project and a
// project nobody profiled yet are 404; Code only reads it (the route writes nothing); the route has one row, full access.
import { describe, expect, it, vi } from "vitest";
import { AgentXError, ProjectProfileSchema } from "@agentx/contracts";
import { ROUTES } from "@preplabsai/rovara-code-api";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { PROFILE_NOT_YET } from "../../packages/broker/src/aws/environment-routes.js";
import { environmentProfileKey } from "../../packages/broker/src/core/environment/store.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { wireDocumentClient } from "../support/wire-document-client.js";
import { companyProjectRow } from "../support/company-layout-projects.js";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const TIME = "2026-12-01T09:00:00.000Z";
const ADA = "a".repeat(64);
const BEN = "b".repeat(64);
const CAT = "c".repeat(64);
const A = COMPANY_A.orgId;
const B = COMPANY_B.orgId;
const PATH = (project = "alpha") => `/v1/dev/projects/${project}/profile`;

const PROFILE = {
  projectId: "alpha", version: 3, updatedAt: "2026-12-10T10:00:00.000Z",
  units: [{
    path: ".", language: ["TypeScript"],
    test: { state: "verified", source: "ci", value: { command: "npm test", tests: 120, minutes: 2, baselineRef: "b/1" } },
    app: { state: "missing", source: "scan", value: { start: "npm run dev", port: 3000, health: "/", pages: ["/"], services: [], env: [{ name: "DATABASE_URL", kind: "person" }] }, gap: { why: "DATABASE_URL is read at start.", fix: { id: "add_secret", label: "Add DATABASE_URL", allowed: true } } },
  }],
};

function world() {
  const db = new FakeDynamoDb({ seed: 7 });
  const claims: Record<string, unknown> = { azp: "web-app", env: "test", sub: ADA, sid: "s-ada", amr: "slack" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false, installLevel: true, secretHash: "f".repeat(64), fullAccess: true, createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  for (const [id, name, sid] of [[ADA, "Ada", "s-ada"], [BEN, "Ben", "s-ben"], [CAT, "Cat", "s-cat"]] as const) {
    db.set({ pk: `DEVELOPER#${id}`, sk: "META", developerId: id, provider: "slack", displayName: name, revoked: false });
    db.set({ pk: `SESSION#${sid}`, sk: "META", sessionId: sid, developerId: id, amr: "slack", clientId: "web-app", startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  }
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const deps: DeveloperRouteDependencies = {
    documentClient: wireDocumentClient(db), tableName: "State", now: () => NOW, companies: companyMembershipFromDynamo(db, "State"),
    developer: { issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn", slackTeamId: "T0123ABCD", verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }) },
  };
  const jwt = () => { const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url"); return `Bearer ${part({ alg: "none" })}.${part(claims)}.sig`; };
  const call = async (path: string) => {
    try { return { status: 200, body: await routeDeveloperRequest(deps, { method: "GET", path, headers: { authorization: jwt() }, requestId: "r" }, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } as Record<string, unknown> };
    }
  };
  const as = (id: string, sid: string) => { claims.sub = id; claims.sid = sid; };
  const join = (id: string, companyId: string, role: "owner" | "admin" | "member") => db.set({ pk: `COMPANY_MEMBER#${id}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: id, companyId, role, joinedAt: TIME });
  const project = (name: string, companyId: string) => db.set(companyProjectRow(companyId, name, 1, { repositories: [{ name: "api", url: "https://github.com/acme/api", defaultBranch: "main" }] }));
  const save = (companyId: string, name: string, profile: unknown) => db.set({ ...environmentProfileKey(companyId, name), entityType: "ENV_PROFILE", orgId: companyId, project: name, version: 3, profile });
  const adminOf = (companyId: string) => (companyId === A ? ADA : CAT);
  const grant = (id: string, companyId: string, name: string) => db.set({ pk: `ORG#${companyId}#MEMBER#${id}`, sk: `PROJECT#${name}`, entityType: "MEMBERSHIP", ownerKey: id, projectName: name, role: "developer", grantedAt: TIME });
  join(ADA, A, "admin"); join(BEN, A, "member"); join(CAT, B, "admin");
  project("alpha", A); project("beta", B);
  grant(BEN, A, "alpha");
  grant(CAT, B, "beta");
  return { db, call, as, save, project: (name: string, companyId: string) => { project(name, companyId); grant(adminOf(companyId), companyId, name); } };
}

describe("GET /v1/dev/projects/{project}/profile", () => {
  it("a member who may use the project reads the saved profile", async () => {
    const w = world();
    w.save(A, "alpha", PROFILE);
    w.as(BEN, "s-ben");
    const answer = await w.call(PATH());
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(ProjectProfileSchema.parse(answer.body)).toMatchObject({ projectId: "alpha", version: 3, units: [{ path: ".", test: { value: { command: "npm test", tests: 120 } }, app: { value: { start: "npm run dev", port: 3000, env: [{ name: "DATABASE_URL", kind: "person" }] } } }] });
  });

  it("a stored row's extra keys, at any depth, never reach the answer (secret sentinel)", async () => {
    const SECRET = "sk_live_SENTINEL_do_not_serve";
    const w = world();
    const unit = PROFILE.units[0]!;
    w.save(A, "alpha", { ...PROFILE, apiToken: SECRET, units: [{ ...unit, secretPath: SECRET,
      test: { ...unit.test, token: SECRET, evidence: { runId: "r1", commit: "c1", at: "t", logLink: "l", cookie: SECRET }, value: { ...unit.test.value, password: SECRET } },
      app: { ...unit.app, value: { ...unit.app.value, env: [{ name: "DATABASE_URL", kind: "person", value: SECRET }] } } }] });
    w.as(BEN, "s-ben");
    const answer = await w.call(PATH());
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.body)).not.toContain(SECRET);
    expect(answer.body).toMatchObject({ projectId: "alpha", version: 3, units: [{ path: ".", test: { value: { command: "npm test", tests: 120 } }, app: { value: { env: [{ name: "DATABASE_URL", kind: "person" }] } } }] });
  });

  it("another company's person gets the 404 of a project that does not exist, and never the other company's profile", async () => {
    const w = world();
    w.save(A, "alpha", PROFILE);
    w.save(B, "beta", { ...PROFILE, projectId: "beta" });
    w.as(CAT, "s-cat");
    const refused = await w.call(PATH("alpha"));
    expect(refused).toEqual({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } });
    // The same name in the other company is theirs: company B's own profile, never A's.
    w.save(B, "alpha", { ...PROFILE, projectId: "alpha", version: 9 });
    w.project("alpha", B);
    expect((await w.call(PATH("alpha"))).body).toMatchObject({ version: 9 });
    // And company A's person cannot read company B's project.
    w.as(ADA, "s-ada");
    expect(await w.call(PATH("beta"))).toEqual({ status: 404, body: { error: { code: "NOT_FOUND", message: "project not found" } } });
  });

  it("an unknown project and an unreadable name are the same 404", async () => {
    const w = world();
    for (const name of ["nope", "bad%20name%00"]) expect((await w.call(PATH(name))).status, name).toBe(404);
  });

  it("a project no Get ready run has profiled yet is a 404 with the fixed words, and nothing is written", async () => {
    const w = world();
    w.as(BEN, "s-ben");
    const before = JSON.stringify(w.db.find(() => true));
    expect(await w.call(PATH())).toEqual({ status: 404, body: { error: { code: "NOT_FOUND", message: PROFILE_NOT_YET } } });
    expect(JSON.stringify(w.db.find(() => true))).toBe(before);
  });

  it("a stored row that does not read is no profile (404), never a partial answer", async () => {
    const w = world();
    w.save(A, "alpha", { projectId: "someone-else", version: 1, units: [], updatedAt: TIME });
    expect((await w.call(PATH())).status).toBe(404);
    w.save(A, "alpha", "garbage");
    expect((await w.call(PATH())).status).toBe(404);
  });

  it("has one row in the route table, full access, that the broker serves", () => {
    expect(ROUTES.filter((route) => route.method === "GET" && route.path === "/v1/dev/projects/{project}/profile")).toEqual([{ method: "GET", path: "/v1/dev/projects/{project}/profile", requires: "full" }]);
  });
});
