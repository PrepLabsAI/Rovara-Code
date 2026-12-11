// MB-FIELDS, a project's people (mocks 12-11, frame 08): `GET /v1/dev/client/projects/{project}/members` also names `grantableRoles`, `canAdd` and `candidates`, and `PUT .../members/{person}` takes `{ role }` ("contributor" or "maintainer"; a maintainer
// is the project administrator grant). Positive and negative: who may read and who may change, a contributor never raises anyone, a project never loses its last maintainer, another company's people are never reached, and every role change is audited.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentXError } from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { companyKey, companyMemberKey } from "../../packages/broker/src/developer/company-membership.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { eventsOf } from "../support/staged-events.js";

const NOW = Date.parse("2026-12-11T15:00:00.000Z");
const TIME = "2026-12-01T09:00:00.000Z";
const A = COMPANY_A.orgId, B = COMPANY_B.orgId;
const id = (letter: string) => letter.repeat(64);
const OWNER = id("e"), ADMIN = id("a"), MAINT = id("1"), MAINT2 = id("2"), CONTRIB = id("3"), FRESH = id("4"), FRESH2 = id("5"), GONE = id("6"), OUTSIDER = id("7"), BOB = id("b");
const PEOPLE: Array<[string, string, "owner" | "admin" | "member", string]> = [
  [OWNER, "Olive Owner", "owner", A], [ADMIN, "Adam Admin", "admin", A], [MAINT, "Mia Maintainer", "member", A], [MAINT2, "Max Maintainer", "member", A], [CONTRIB, "Cora Contributor", "member", A],
  [FRESH, "Zed Fresh", "member", A], [FRESH2, "Abe Fresh", "member", A], [GONE, "Gail Gone", "member", A], [OUTSIDER, "Otto Outsider", "member", A], [BOB, "Bob Beta", "member", B],
];
const SECRET = ["web", "app", "secret", "for", "tests"].join("-");
const sid = (person: string) => `00000000-0000-4000-8000-${person.slice(0, 12)}`;

function world() {
  const db = new FakeDynamoDb({ seed: 11 });
  const claims: Record<string, unknown> = { azp: "demo-web", env: "test", sub: OWNER, sid: sid(OWNER), amr: "oidc" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#demo-web", entityType: "SIGN_IN_CLIENT", clientId: "demo-web", name: "Demo Web", audience: "demo-web", redirectUris: ["https://web.example.com/callback"], loopback: false,
    installLevel: true, fullAccess: true, webApp: true, secretHash: createHash("sha256").update(SECRET).digest("hex"), createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  db.set({ ...companyKey(A), entityType: "COMPANY", companyId: A, name: "Rovara Demo", status: "active", createdAt: TIME, createdBy: "operator" });
  db.set({ ...companyKey(B), entityType: "COMPANY", companyId: B, name: "Beta Labs", status: "active", createdAt: TIME, createdBy: "operator" });
  for (const [person, name, role, company] of PEOPLE) {
    db.set({ pk: `DEVELOPER#${person}`, sk: "META", developerId: person, provider: "cloud", displayName: name, email: `${name.split(" ")[0]!.toLowerCase()}@example.test`, revoked: false });
    const row = { entityType: "COMPANY_MEMBERSHIP", personId: person, companyId: company, role, joinedAt: TIME, ...(person === GONE ? { revokedAt: TIME, revokedBy: OWNER } : {}) };
    db.set({ ...membershipKey(person), ...row });
    db.set({ ...companyMemberKey(company, person), ...row, entityType: "COMPANY_MEMBER_VIEW" });
    db.set({ pk: `SESSION#${sid(person)}`, sk: "META", sessionId: sid(person), developerId: person, amr: "oidc", clientId: "demo-web", companyId: company, installMethod: true, startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  }
  const project = (name: string) => {
    db.set({ pk: `ORG#${A}#PROJECT#${name}`, sk: "META", entityType: "PROJECT_META", name, status: "active", createdAt: TIME, createdBy: OWNER, description: "demo" });
    db.set({ pk: `ORG#${A}#PROJECT_CATALOG`, sk: `PROJECT#${name}`, entityType: "PROJECT_CATALOG", latestRevision: 1 });
    const repo = `rovara-${name}`;
    db.set({ pk: `ORG#${A}#PROJECT#${name}`, sk: "REV#000000000001", entityType: "PROJECT", registeredAt: TIME, registeredBy: OWNER, definition: {
      name, revision: 1, orchestratorInstructions: "Delegate.", setup: [{ executable: "npm", args: ["ci"], cwd: `repo/${repo}`, timeoutSeconds: 900 }], readiness: [{ executable: "npm", args: ["test"], cwd: `repo/${repo}`, timeoutSeconds: 1800 }],
      repositories: [{ name: repo, url: `https://github.com/acme/${repo}.git`, defaultBranch: "main", credentialRef: "github-agentx-sdlc", installationId: 1, githubRepositoryId: 2, path: `repo/${repo}` }],
    } });
  };
  /** A grant as Code's own grant writer leaves it: the person's row and the project's side of it. */
  const grant = (person: string, name: string, role: "developer" | "administrator", grantedAt = TIME) => {
    db.set({ pk: `ORG#${A}#MEMBER#${person}`, sk: `PROJECT#${name}`, entityType: "MEMBERSHIP", ownerKey: person, projectName: name, role, grantId: `g-${person.slice(0, 4)}`, grantedAt, grantedBy: { issuer: "sign-in-client:demo-web", subject: OWNER } });
    db.set({ pk: `ORG#${A}#PROJECT_MEMBERS#${name}`, sk: `DEVELOPER#${person}`, entityType: "PROJECT_MEMBER", role, grantedAt });
  };
  const deps: DeveloperRouteDependencies = {
    documentClient: db, tableName: "State", now: () => NOW, companies: companyMembershipFromDynamo(db, "SignIn"),
    developer: { issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn", verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }) },
  };
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const call = async (person: string, method: string, path: string, body?: unknown) => {
    claims.sub = person; claims.sid = sid(person);
    const request = { method, path, headers: { authorization: `Bearer ${part({ alg: "none" })}.${part(claims)}.sig` }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    try { return { status: 200, body: await routeDeveloperRequest(deps, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message } } as Record<string, unknown> };
    }
  };
  const members = (person: string, name: string) => call(person, "GET", `/v1/dev/client/projects/${name}/members`);
  const put = (person: string, name: string, target: string, body?: unknown) => call(person, "PUT", `/v1/dev/client/projects/${name}/members/${target}`, body);
  const remove = (person: string, name: string, target: string) => call(person, "DELETE", `/v1/dev/client/projects/${name}/members/${target}`);
  const storedRole = (person: string, name: string) => (db.get(`ORG#${A}#MEMBER#${person}`, `PROJECT#${name}`) as { role?: string } | undefined)?.role;
  const sideRole = (person: string, name: string) => (db.get(`ORG#${A}#PROJECT_MEMBERS#${name}`, `DEVELOPER#${person}`) as { role?: string } | undefined)?.role;
  const roleAudits = () => eventsOf(db, "project.member_role_changed");
  return { db, project, grant, members, put, remove, storedRole, sideRole, roleAudits };
}

/** A project with one maintainer (Mia), one contributor (Cora) and a second maintainer (Max) when asked. */
function shop(twoMaintainers = false) {
  const w = world();
  w.project("shop");
  w.grant(MAINT, "shop", "administrator", "2026-11-03T10:00:00.000Z");
  if (twoMaintainers) w.grant(MAINT2, "shop", "administrator", "2026-11-04T10:00:00.000Z");
  w.grant(CONTRIB, "shop", "developer", "2026-11-20T08:30:00.000Z");
  return w;
}

describe("GET members: grantableRoles, canAdd, candidates", () => {
  it("a company owner reads both roles, may add, and gets the plain members who are not on the project, by name", async () => {
    const w = shop();
    const read = await w.members(OWNER, "shop");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ project: "shop", grantableRoles: ["contributor", "maintainer"], canAdd: true, candidatesComplete: true });
    // Plain members of this company off the project: Abe, Max, Otto, Zed. Never the owner or admin (full access already), the project's own people, a person removed from the company, or another company's person.
    expect(read.body.candidates).toEqual([{ developerId: FRESH2, name: "Abe Fresh" }, { developerId: MAINT2, name: "Max Maintainer" }, { developerId: OUTSIDER, name: "Otto Outsider" }, { developerId: FRESH, name: "Zed Fresh" }]);
    // The grant times are the ISO times the grants were made, oldest first, with the role words.
    expect(read.body.members).toEqual([
      { developerId: MAINT, role: "administrator", projectRole: "maintainer", grantedAt: "2026-11-03T10:00:00.000Z", name: "Mia Maintainer" },
      { developerId: CONTRIB, role: "developer", projectRole: "contributor", grantedAt: "2026-11-20T08:30:00.000Z", name: "Cora Contributor" },
    ]);
  });

  it("a company admin and the project's own maintainer read the same fields", async () => {
    const w = shop();
    for (const reader of [ADMIN, MAINT]) {
      const read = await w.members(reader, "shop");
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ grantableRoles: ["contributor", "maintainer"], canAdd: true });
      expect((read.body.candidates as Array<{ developerId: string }>).map((one) => one.developerId)).toEqual([FRESH2, MAINT2, OUTSIDER, FRESH]);
    }
  });

  it("a person added to the project leaves the candidates; a removed one comes back", async () => {
    const w = shop();
    expect((await w.put(MAINT, "shop", FRESH)).body).toMatchObject({ outcome: "granted", projectRole: "contributor" });
    expect(((await w.members(OWNER, "shop")).body.candidates as Array<{ developerId: string }>).map((one) => one.developerId)).toEqual([FRESH2, MAINT2, OUTSIDER]);
    expect((await w.remove(MAINT, "shop", FRESH)).body).toMatchObject({ outcome: "revoked" });
    expect(((await w.members(OWNER, "shop")).body.candidates as Array<{ developerId: string }>).map((one) => one.developerId)).toEqual([FRESH2, MAINT2, OUTSIDER, FRESH]);
  });

  it("NEGATIVE: a contributor, a company member with no grant and a person of another company read nothing: no list, no candidates, no roles", async () => {
    const w = shop();
    for (const reader of [CONTRIB, OUTSIDER, BOB]) {
      const read = await w.members(reader, "shop");
      expect([403, 404]).toContain(read.status);
      expect(read.body).not.toHaveProperty("candidates");
      expect(read.body).not.toHaveProperty("grantableRoles");
      expect(read.body).not.toHaveProperty("canAdd");
    }
  });
});

describe("PUT members/{person} with { role }", () => {
  it("a company admin raises a contributor to maintainer: both rows change, the audit is written, and the list says Maintainer", async () => {
    const w = shop();
    const done = await w.put(ADMIN, "shop", CONTRIB, { role: "maintainer" });
    expect(done.body).toMatchObject({ project: "shop", developerId: CONTRIB, outcome: "promoted", projectRole: "maintainer" });
    expect(w.storedRole(CONTRIB, "shop")).toBe("administrator");
    expect(w.sideRole(CONTRIB, "shop")).toBe("administrator");
    expect(w.roleAudits()).toHaveLength(1);
    expect(w.roleAudits()[0]).toMatchObject({ action: "project.member_role_changed", company: A, targets: [{ type: "project", id: "shop" }] });
    expect(JSON.stringify(w.roleAudits()[0])).toContain(ADMIN);
    expect(JSON.stringify(w.roleAudits()[0])).toContain(CONTRIB);
    const listed = (await w.members(ADMIN, "shop")).body.members as Array<{ developerId: string; projectRole: string }>;
    expect(listed.find((member) => member.developerId === CONTRIB)?.projectRole).toBe("maintainer");
  });

  it("the project's maintainer raises a contributor, and the new maintainer may then add people", async () => {
    const w = shop();
    expect((await w.put(MAINT, "shop", CONTRIB, { role: "maintainer" })).body).toMatchObject({ outcome: "promoted" });
    expect((await w.put(CONTRIB, "shop", FRESH, { role: "contributor" })).body).toMatchObject({ outcome: "granted", projectRole: "contributor" });
    expect(w.storedRole(FRESH, "shop")).toBe("developer");
  });

  it("a person with no grant is added straight at either role", async () => {
    const w = shop();
    expect((await w.put(OWNER, "shop", FRESH, { role: "maintainer" })).body).toMatchObject({ outcome: "granted", projectRole: "maintainer" });
    expect(w.storedRole(FRESH, "shop")).toBe("administrator");
    expect(w.sideRole(FRESH, "shop")).toBe("administrator");
    expect((await w.put(OWNER, "shop", FRESH2, { role: "contributor" })).body).toMatchObject({ outcome: "granted", projectRole: "contributor" });
    expect(w.storedRole(FRESH2, "shop")).toBe("developer");
    expect(w.roleAudits()).toHaveLength(2);
  });

  it("a maintainer is lowered to contributor when another maintainer stays", async () => {
    const w = shop(true);
    expect((await w.put(MAINT, "shop", MAINT2, { role: "contributor" })).body).toMatchObject({ outcome: "demoted", projectRole: "contributor" });
    expect(w.storedRole(MAINT2, "shop")).toBe("developer");
    expect(w.sideRole(MAINT2, "shop")).toBe("developer");
    expect(w.roleAudits()).toHaveLength(1);
  });

  it("the same role again changes nothing and writes no audit", async () => {
    const w = shop();
    expect((await w.put(OWNER, "shop", CONTRIB, { role: "contributor" })).body).toMatchObject({ outcome: "already_member", projectRole: "contributor" });
    expect((await w.put(OWNER, "shop", MAINT, { role: "maintainer" })).body).toMatchObject({ outcome: "already_member", projectRole: "maintainer" });
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("NEGATIVE: a contributor cannot raise anyone, not even themselves; nothing changes and nothing is audited", async () => {
    const w = shop();
    expect((await w.put(CONTRIB, "shop", FRESH, { role: "maintainer" })).status).toBe(403);
    expect((await w.put(CONTRIB, "shop", CONTRIB, { role: "maintainer" })).status).toBe(403);
    expect((await w.put(CONTRIB, "shop", FRESH, { role: "contributor" })).status).toBe(403);
    expect(w.storedRole(CONTRIB, "shop")).toBe("developer");
    expect(w.storedRole(FRESH, "shop")).toBeUndefined();
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("NEGATIVE: a company member with no grant on the project, and a person of another company, cannot change roles", async () => {
    const w = shop();
    expect((await w.put(OUTSIDER, "shop", CONTRIB, { role: "maintainer" })).status).toBe(403);
    expect([403, 404]).toContain((await w.put(BOB, "shop", CONTRIB, { role: "maintainer" })).status);
    expect(w.storedRole(CONTRIB, "shop")).toBe("developer");
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("NEGATIVE: a project never loses its last maintainer, by lowering them (themselves or by an admin); the same words, no change, no audit", async () => {
    const w = shop();
    const byAdmin = await w.put(ADMIN, "shop", MAINT, { role: "contributor" });
    expect(byAdmin.status).toBe(400);
    const refusal = byAdmin.body.error as { code: string; message: string };
    expect(refusal.code).toBe("CONFIG_INVALID");
    expect(refusal.message).toContain("A project needs at least one maintainer. Make someone else a maintainer first.");
    expect((await w.put(MAINT, "shop", MAINT, { role: "contributor" })).status).toBe(400);
    expect(w.storedRole(MAINT, "shop")).toBe("administrator");
    expect(w.sideRole(MAINT, "shop")).toBe("administrator");
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("a second maintainer makes the first lowerable, and then the last one is held again", async () => {
    const w = shop();
    expect((await w.put(MAINT, "shop", MAINT2, { role: "maintainer" })).body).toMatchObject({ outcome: "granted" });
    expect((await w.put(MAINT, "shop", MAINT, { role: "contributor" })).body).toMatchObject({ outcome: "demoted" });
    // Max is the last maintainer now.
    expect((await w.put(OWNER, "shop", MAINT2, { role: "contributor" })).status).toBe(400);
    expect(w.storedRole(MAINT2, "shop")).toBe("administrator");
  });

  it("NEGATIVE: a maintainer is never removed (revoke) while they are a maintainer; lower them first", async () => {
    const w = shop(true);
    expect((await w.remove(OWNER, "shop", MAINT2)).body).toMatchObject({ outcome: "not_member" });
    expect(w.storedRole(MAINT2, "shop")).toBe("administrator");
  });

  it("NEGATIVE: a body that is not exactly one of the two roles is refused, and a person of another company cannot be reached", async () => {
    const w = shop();
    for (const body of [{ role: "owner" }, { role: "administrator" }, { role: "maintainer", extra: 1 }, { roles: "maintainer" }, { role: 3 }]) {
      const refused = await w.put(OWNER, "shop", CONTRIB, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(w.storedRole(CONTRIB, "shop")).toBe("developer");
    expect([400, 404]).toContain((await w.put(OWNER, "shop", BOB, { role: "maintainer" })).status);
    expect(w.db.get(`ORG#${B}#MEMBER#${BOB}`, "PROJECT#shop")).toBeUndefined();
    expect(w.db.get(`ORG#${A}#MEMBER#${BOB}`, "PROJECT#shop")).toBeUndefined();
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("a PUT with no body still adds a contributor (as before), is audited as a role, and never lowers a maintainer", async () => {
    const w = shop();
    expect((await w.put(OWNER, "shop", FRESH)).body).toMatchObject({ outcome: "granted", projectRole: "contributor" });
    expect(w.storedRole(FRESH, "shop")).toBe("developer");
    expect(w.roleAudits()).toHaveLength(1);
    expect((await w.put(OWNER, "shop", FRESH)).body).toMatchObject({ outcome: "already_member" });
    expect((await w.put(OWNER, "shop", MAINT)).status).toBe(400);
    expect(w.storedRole(MAINT, "shop")).toBe("administrator");
  });
});

describe("the last maintainer is held by the write itself", () => {
  it("two maintainers lowering each other at the same moment: exactly one change lands, the other is refused as stale, and a maintainer is left", async () => {
    const w = shop(true);
    const [a, b] = await Promise.all([w.put(MAINT, "shop", MAINT2, { role: "contributor" }), w.put(MAINT2, "shop", MAINT, { role: "contributor" })]);
    const left = [MAINT, MAINT2].filter((person) => w.storedRole(person, "shop") === "administrator" && w.sideRole(person, "shop") === "administrator");
    expect(left).toHaveLength(1);
    expect([a, b].filter((answer) => answer.status === 200)).toHaveLength(1);
    // The loser is refused: stale when both read before either wrote, or the last-maintainer words when one had already landed.
    expect([409, 400]).toContain([a, b].find((answer) => answer.status !== 200)!.status);
    expect(w.roleAudits()).toHaveLength(1);
  });

  it("the write itself refuses when the other maintainer is lowered between the read and the write", async () => {
    const w = shop(true);
    // The other maintainer's project-side row changes after the route's read: the transaction's condition check cancels it.
    w.db.injectFault({ command: "TransactWriteCommand", match: () => true, error: { name: "TransactionCanceledException", cancellationReasons: [{ Code: "None" }, { Code: "None" }, { Code: "TransactionConflict" }, { Code: "None" }] } });
    const refused = await w.put(MAINT, "shop", MAINT2, { role: "contributor" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: "CHANGE_STALE" } });
    expect(w.storedRole(MAINT2, "shop")).toBe("administrator");
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("a maintainer who has left the company is not a maintainer who stays: the last live one cannot be lowered", async () => {
    const w = shop(true);
    // Max's company membership is revoked (his project grant is still there); Mia is the only live maintainer.
    const gone = { entityType: "COMPANY_MEMBERSHIP", personId: MAINT2, companyId: A, role: "member", joinedAt: TIME, revokedAt: TIME, revokedBy: OWNER };
    w.db.set({ ...membershipKey(MAINT2), ...gone });
    w.db.set({ ...companyMemberKey(A, MAINT2), ...gone, entityType: "COMPANY_MEMBER_VIEW" });
    const refused = await w.put(OWNER, "shop", MAINT, { role: "contributor" });
    expect(refused.status).toBe(400);
    expect(w.storedRole(MAINT, "shop")).toBe("administrator");
    expect(w.roleAudits()).toHaveLength(0);
  });

  it("the transaction holds the kept maintainer's membership: if they leave after the read, the lowering is cancelled", async () => {
    const w = shop(true);
    const seen: Array<Record<string, unknown>> = [];
    const send = w.db.send;
    w.db.send = (async (command: { constructor: { name: string }; input: { TransactItems: Array<Record<string, unknown>> } }) => {
      if (command.constructor.name === "TransactWriteCommand") {
        seen.push(...command.input.TransactItems);
        // Max leaves the company right after the route read him as a live maintainer.
        const gone = { entityType: "COMPANY_MEMBERSHIP", personId: MAINT2, companyId: A, role: "member", joinedAt: TIME, revokedAt: TIME, revokedBy: OWNER };
        w.db.set({ ...membershipKey(MAINT2), ...gone });
      }
      return send(command);
    });
    const refused = await w.put(OWNER, "shop", MAINT, { role: "contributor" });
    expect(seen.some((item) => "ConditionCheck" in item)).toBe(true);
    expect(refused.status).toBe(409);
    expect(w.storedRole(MAINT, "shop")).toBe("administrator");
  });
});
