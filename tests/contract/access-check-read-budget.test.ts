// E2E-C alarm 1 (2026-12-16): the access check (POST /v1/dev/access, which Cloud asks before every page) read about 8 DynamoDB items per project a person administers
// (META, catalogue, revision and META again, twice over), so a company owner with about 62 projects went past the per-request read budget (COMPANY_READ_LIMITS,
// 512 commands) and lost the whole web app. Now it costs a fixed, small number of commands, and the budget is NOT raised.
//
// Security path: the access answer must decide exactly as before. The reference below is the old per-project reader, copied verbatim from mainline 1f3e01914
// (company-layout.ts / company-revision-row.ts / developer-routes.ts namedCompanyDefinition + projectsAPersonUses), and every shape is compared old vs new.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  AgentXError, IMPLICIT_COMPANY_ID, PROJECT_REVISION_SK_PREFIX, ProjectRevisionUnreadableError, developerTaskPolicy, orgProjectCatalogKey, projectMetaKey, projectPk, readStoredProject, type OrgId,
} from "@agentx/contracts";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { COMPANY_READ_LIMITS, boundedCompanyReads, companyMembershipFromDynamo, membershipKey, ownPartitionRow } from "../../packages/broker/src/aws/company-check.js";
import { grantKeyFor, grantsPkFor, revisionKeyFor } from "../../packages/broker/src/aws/company-layout.js";
import { batchGetRows } from "../../packages/broker/src/aws/company-project-definitions.js";
import { projectsWithPolicy, routeDeveloperRequest, type DeveloperRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { resolveDeveloperAccess } from "../../packages/broker/src/developer/access.js";
import { mayUseProject } from "../../packages/broker/src/developer/task-project-access.js";
import { companyKey } from "../../packages/broker/src/developer/company-membership.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const NOW = Date.parse("2026-12-16T21:00:00.000Z");
const TIME = "2026-12-01T09:00:00.000Z";
const A = COMPANY_A.orgId, B = COMPANY_B.orgId;
const OWNER = "1".repeat(64), ADMIN = "2".repeat(64), MEMBER = "3".repeat(64), MIXED = "4".repeat(64), REVOKED = "5".repeat(64), OTHER = "6".repeat(64), REMOVED = "7".repeat(64), NONE = "8".repeat(64);
const PEOPLE = { [OWNER]: "Owner", [ADMIN]: "Admin", [MEMBER]: "Member", [MIXED]: "Mixed", [REVOKED]: "Revoked", [OTHER]: "Other", [REMOVED]: "Removed", [NONE]: "None" } as Record<string, string>;
const SECRET = ["web", "app", "secret", "for", "tests"].join("-");
const sid = (id: string) => `00000000-0000-4000-8000-${id.slice(0, 12)}`;

const definition = (name: string, revision: number, developerTasks?: unknown) => ({
  name, revision, orchestratorInstructions: "Delegate.", setup: [{ executable: "npm", args: ["ci"], cwd: `repo/${name}`, timeoutSeconds: 900 }], readiness: [{ executable: "npm", args: ["test"], cwd: `repo/${name}`, timeoutSeconds: 900 }],
  repositories: [{ name, url: `https://github.com/acme/${name}.git`, defaultBranch: "main", credentialRef: "github-agentx-sdlc", path: `repo/${name}` }],
  ...(developerTasks === undefined ? {} : { developerTasks }),
});

function world() {
  const db = new FakeDynamoDb({ seed: 23 });
  const claims: Record<string, unknown> = { azp: "web-app", env: "test", sub: OWNER, sid: sid(OWNER), amr: "oidc" };
  db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false,
    installLevel: true, fullAccess: true, webApp: true, secretHash: createHash("sha256").update(SECRET).digest("hex"), createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  for (const [id, name] of Object.entries(PEOPLE)) db.set({ pk: `DEVELOPER#${id}`, sk: "META", developerId: id, provider: "cloud", displayName: name, email: `${name.toLowerCase()}@example.test`, revoked: id === REVOKED });
  const join = (id: string, companyId: string, role: "owner" | "admin" | "member", extra: Record<string, unknown> = {}) => {
    db.set({ ...membershipKey(id), entityType: "COMPANY_MEMBERSHIP", personId: id, companyId, role, joinedAt: TIME, ...extra });
    db.set({ pk: `SESSION#${sid(id)}`, sk: "META", sessionId: sid(id), developerId: id, amr: "oidc", clientId: "web-app", companyId, installMethod: true, startedAt: new Date(NOW - 60_000).toISOString(), endsAt: NOW / 1000 + 3600 });
  };
  db.set({ ...companyKey(A), entityType: "COMPANY", companyId: A, name: "Alpha Works", status: "active", createdAt: TIME, createdBy: "operator" });
  db.set({ ...companyKey(B), entityType: "COMPANY", companyId: B, name: "Beta Labs", status: "active", createdAt: TIME, createdBy: "operator" });
  join(OWNER, A, "owner"); join(ADMIN, A, "admin"); join(MEMBER, A, "member"); join(MIXED, A, "member"); join(REVOKED, A, "member"); join(OTHER, B, "owner");
  join(REMOVED, A, "member", { revokedAt: TIME, revokedBy: OWNER }); join(NONE, A, "member");
  const project = (companyId: string, name: string, revisions = 1, developerTasks?: unknown) => {
    db.set({ ...projectMetaKey(companyId, name), entityType: "PROJECT_META", name, status: "active", createdAt: TIME, createdBy: OWNER });
    db.set({ ...orgProjectCatalogKey(companyId, name), entityType: "PROJECT_CATALOG", latestRevision: revisions });
    for (let revision = 1; revision <= revisions; revision += 1) db.set({ ...revisionKeyFor(companyId, name, revision), entityType: "PROJECT", registeredAt: TIME, registeredBy: OWNER, definition: definition(name, revision, developerTasks) });
  };
  const grant = (companyId: string, id: string, name: string, role = "developer", extra: Record<string, unknown> = {}) =>
    db.set({ ...grantKeyFor(companyId, id, name), entityType: "MEMBERSHIP", ownerKey: id, projectName: name, role, grantId: `g-${name}`, grantedAt: TIME, grantedBy: { developerId: OWNER }, ...extra });
  const deps: DeveloperRouteDependencies = {
    documentClient: db, tableName: "State", now: () => NOW, companies: companyMembershipFromDynamo(db, "SignIn"),
    developer: {
      issuer: "https://signin.example.test", env: "test", methods: { slack: true, oidc: true }, signInTableName: "SignIn",
      verifyAccessToken: async () => claims, channelMembers: async (request) => ({ ok: true, memberOf: request.channelIds }),
    },
  };
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const call = async (id: string, method: string, path: string, body?: unknown) => {
    claims.sub = id; claims.sid = sid(id);
    const request = { method, path, headers: { authorization: `Bearer ${part({ alg: "none" })}.${part(claims)}.sig` }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    const before = db.commandNames().length;
    try {
      const answer = await routeDeveloperRequest(deps, request, new URL(path, "https://broker.example.test")) as Record<string, unknown>;
      return { status: 200, body: answer, commands: db.commandNames().slice(before) };
    } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message } } as Record<string, unknown>, commands: db.commandNames().slice(before) };
    }
  };
  return { db, deps, project, grant, call, access: (id: string) => call(id, "POST", "/v1/dev/access", {}) };
}

// ---- The old reader, verbatim from mainline 1f3e01914 (the reference every new answer must equal). ----
type Client = { send(command: unknown): Promise<unknown> };
async function oldReadNamedCompanyRevisionRow(client: Client, tableName: string, company: OrgId, project: string): Promise<Record<string, unknown> | undefined> {
  const pk = projectPk(company, project);
  const own = (row: Record<string, unknown> | undefined) => row !== undefined && row.pk === pk && ownPartitionRow(row, company);
  const readable = (row: Record<string, unknown>) => readStoredProject(row.definition).success && typeof (row.definition as { revision?: unknown }).revision === "number";
  const get = async (key: { pk: string; sk: string }) => (await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  const catalogKey = orgProjectCatalogKey(company, project);
  const catalog = await get(catalogKey);
  const pointer = catalog?.latestRevision;
  if (catalog !== undefined && catalog.pk === catalogKey.pk && catalog.sk === catalogKey.sk && typeof pointer === "number" && Number.isSafeInteger(pointer) && pointer > 0) {
    const named = await get(revisionKeyFor(company, project, pointer));
    if (named === undefined) throw new ProjectRevisionUnreadableError();
    if (!own(named)) return undefined;
    if (!readable(named)) throw new ProjectRevisionUnreadableError();
    return named;
  }
  const response = await client.send(new QueryCommand({
    TableName: tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :rev)",
    ExpressionAttributeValues: { ":pk": pk, ":rev": PROJECT_REVISION_SK_PREFIX }, ScanIndexForward: false, Limit: 20, ConsistentRead: true,
  })) as { Items?: Array<Record<string, unknown>> } | undefined;
  const newest = (response?.Items ?? []).find((item) => item.candidate !== true);
  if (!own(newest)) return undefined;
  if (!readable(newest!)) throw new ProjectRevisionUnreadableError();
  return newest;
}
async function oldDefinition(client: Client, tableName: string, company: OrgId, project: string, leftOut: string[]) {
  const meta = async () => (await client.send(new GetCommand({ TableName: tableName, Key: projectMetaKey(company, project), ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  const [row, archived] = await Promise.all([
    (async () => { const m = await meta(); if (m?.status === "deleted") return undefined; return oldReadNamedCompanyRevisionRow(client, tableName, company, project); })()
      .catch((error: unknown) => { if (!(error instanceof ProjectRevisionUnreadableError)) throw error; leftOut.push(project); return undefined; }),
    (async () => { const m = await meta(); if (m === undefined) return false; return m.status === "archived" || m.status === "deleted" || !ownPartitionRow(m, company); })(),
  ]);
  if (row === undefined) return undefined;
  const d = row.definition as { revision: number; developerTasks?: unknown };
  return { revision: d.revision, developerTasks: archived ? null : d.developerTasks };
}
async function oldProjectsWithPolicy(client: Client, names: readonly string[], company: string | undefined, leftOut: string[] = []) {
  const found = new Map<string, { revision: number; policy: ReturnType<typeof developerTaskPolicy> }>();
  if (company === undefined || company === IMPLICIT_COMPANY_ID) return found;
  for (const name of [...new Set(names)].sort()) {
    const d = await oldDefinition(client, "State", company, name, leftOut);
    if (d !== undefined) found.set(name, { revision: d.revision, policy: developerTaskPolicy(d) });
  }
  return found;
}
/** The old projectsAPersonUses composition (no Slack workspace service here, so no channel bindings): task access, then the administered projects, read a second time. */
async function oldProjects(db: FakeDynamoDb, person: string, company: OrgId) {
  const pk = grantsPkFor(company, person);
  const rows = db.find((row) => row.pk === pk && typeof row.sk === "string" && row.sk.startsWith("PROJECT#"))
    .filter((row) => typeof row.projectName === "string" && row.sk === `PROJECT#${row.projectName}` && ownPartitionRow(row, company)) as Array<{ projectName: string; role?: string }>;
  const grants = rows.filter((row) => mayUseProject(row.role)).map((row) => row.projectName);
  const policies = await oldProjectsWithPolicy(db, grants, company);
  const access = await resolveDeveloperAccess({ grants: grants.filter((name) => policies.has(name)), bindings: [], channelMembersMayUse: () => false, channelMembers: async () => ({ ok: true, memberOf: [] }) });
  const listed = [...access.projects].filter(([name]) => policies.has(name)).map(([name, entry]) => ({ name, access: entry.access }));
  const administered = rows.filter((row) => row.role === "administrator").map((row) => row.projectName);
  const registered = await oldProjectsWithPolicy(db, administered, company);
  return [...listed.filter((p) => !administered.includes(p.name)), ...administered.filter((name) => registered.has(name)).sort().map((name) => ({ name, access: "administrator" as const }))];
}

// ---- Every project shape the old reader tells apart. ----
const META = ["none", "active", "archived", "deleted", "foreign", "foreign-deleted"] as const;
const CATALOG = ["none", "pointer", "pointer-missing", "pointer-unreadable", "pointer-zero", "pointer-text", "pointer-foreign-row"] as const;
const REVS = ["none", "readable", "candidate-newest", "unreadable-newest", "foreign-newest"] as const;
const TASKS = [undefined, { enabled: true, channelMembersMayUse: true }, { enabled: false }, "not a policy"] as const;

function seedShapes(w: ReturnType<typeof world>): string[] {
  const names: string[] = [];
  let index = 0;
  for (const meta of META) for (const catalog of CATALOG) for (const revs of REVS) {
    const name = `p${String(index).padStart(3, "0")}-${meta}-${catalog}-${revs}`.slice(0, 60).replace(/[^a-z0-9-]/g, "-");
    const tasks = TASKS[index % TASKS.length];
    index += 1; names.push(name);
    const db = w.db;
    if (meta !== "none") db.set({ ...projectMetaKey(A, name), entityType: "PROJECT_META", name, status: meta.endsWith("deleted") ? "deleted" : meta === "archived" ? "archived" : "active", ...(meta.startsWith("foreign") ? { companyId: B } : {}) });
    if (revs !== "none") db.set({ ...revisionKeyFor(A, name, 1), entityType: "PROJECT", definition: definition(name, 1, tasks) });
    if (revs === "readable") db.set({ ...revisionKeyFor(A, name, 2), entityType: "PROJECT", definition: definition(name, 2, tasks) });
    if (revs === "candidate-newest") db.set({ ...revisionKeyFor(A, name, 2), entityType: "PROJECT", candidate: true, definition: definition(name, 2, tasks) });
    if (revs === "unreadable-newest") db.set({ ...revisionKeyFor(A, name, 2), entityType: "PROJECT", definition: { name, revision: 2 } });
    if (revs === "foreign-newest") db.set({ ...revisionKeyFor(A, name, 2), entityType: "PROJECT", companyId: B, definition: definition(name, 2, tasks) });
    const catalogRow = (latestRevision: unknown) => db.set({ ...orgProjectCatalogKey(A, name), entityType: "PROJECT_CATALOG", latestRevision });
    if (catalog === "pointer") catalogRow(revs === "none" ? 1 : 2);
    if (catalog === "pointer-missing") catalogRow(7);
    if (catalog === "pointer-unreadable") { catalogRow(5); db.set({ ...revisionKeyFor(A, name, 5), entityType: "PROJECT", definition: { name, revision: 5 } }); }
    if (catalog === "pointer-zero") catalogRow(0);
    if (catalog === "pointer-text") catalogRow("2");
    if (catalog === "pointer-foreign-row") { catalogRow(6); db.set({ ...revisionKeyFor(A, name, 6), entityType: "PROJECT", orgId: B, definition: definition(name, 6, tasks) }); }
    // The same name in the other company: never read for A.
    w.project(B, name, 3, { enabled: true });
  }
  return names;
}

describe("E2E-C alarm 1: project policies, old reader vs new reader", () => {
  it("every META x catalogue x revision shape gives exactly the old answer, the same projects left out, and the old reader's errors", async () => {
    const w = world();
    const names = seedShapes(w);
    expect(names.length).toBe(META.length * CATALOG.length * REVS.length);
    const oldLeftOut: string[] = [];
    const expected = await oldProjectsWithPolicy(w.db, [...names, "never-registered"], A, oldLeftOut);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const actual = await projectsWithPolicy(w.deps, [...names, "never-registered", names[0]!], A);
    const newLeftOut = log.mock.calls.map((call) => JSON.parse(String(call[0])) as { event?: string; project?: string }).filter((entry) => entry.event === "project.left_out_unreadable_revision").map((entry) => entry.project);
    log.mockRestore();
    expect([...actual.entries()]).toEqual([...expected.entries()]);
    expect(newLeftOut.sort()).toEqual([...oldLeftOut].sort());
    // The shapes are not all alike: some are listed with tasks on, some archived (tasks off), some left out.
    expect(expected.size).toBeGreaterThan(20);
    expect(expected.size).toBeLessThan(names.length);
    expect(oldLeftOut.length).toBeGreaterThan(5);
    // No company, or the built-in one: nothing, and nothing is read.
    const before = w.db.commandNames().length;
    expect((await projectsWithPolicy(w.deps, names, undefined)).size).toBe(0);
    expect((await projectsWithPolicy(w.deps, names, IMPLICIT_COMPANY_ID)).size).toBe(0);
    expect(w.db.commandNames().length).toBe(before);
  });

  it("a failed read still fails the whole call (never a project quietly left out)", async () => {
    const w = world();
    w.project(A, "alpha"); w.project(A, "beta");
    w.db.injectFault({ command: "BatchGetCommand", error: { name: "InternalServerError" } });
    await expect(projectsWithPolicy(w.deps, ["alpha", "beta"], A)).rejects.toMatchObject({ name: "InternalServerError" });
  });
});

describe("E2E-C alarm 1: the access check decides exactly as before, for every kind of person", () => {
  const seedPeople = (w: ReturnType<typeof world>) => {
    const names = seedShapes(w);
    names.forEach((name, index) => {
      w.grant(A, OWNER, name, "administrator");
      if (index % 3 === 0) w.grant(A, ADMIN, name, "administrator");
      if (index % 3 === 1) w.grant(A, ADMIN, name, "developer");
      if (index % 2 === 0) w.grant(A, MEMBER, name, "developer");
      // Mixed: every role there is, a role that gives nothing, and drift rows.
      w.grant(A, MIXED, name, ["administrator", "developer", "viewer", "owner"][index % 4]);
      if (index % 5 === 0) w.grant(A, REVOKED, name);
      if (index % 5 === 1) w.grant(A, REMOVED, name, "administrator");
      // Another company's owner with rows under company A's partition: never theirs.
      if (index % 4 === 0) w.grant(A, OTHER, name, "administrator");
    });
    // A drift row naming another company inside A's partition, and a row whose key and name disagree.
    w.grant(A, MIXED, names[1]!, "administrator", { companyId: B });
    w.db.set({ pk: grantsPkFor(A, MIXED), sk: `PROJECT#${names[2]!}`, entityType: "MEMBERSHIP", projectName: names[3]!, role: "administrator" });
    return names;
  };

  it("owner, admin, member, mixed roles: the same projects with the same access as the old reader", async () => {
    const w = world();
    seedPeople(w);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const person of [OWNER, ADMIN, MEMBER, MIXED, NONE]) {
      const answer = await w.access(person);
      expect(answer.status, PEOPLE[person]).toBe(200);
      expect(answer.body.projects, PEOPLE[person]).toEqual(await oldProjects(w.db, person, A));
      expect(answer.body.companyId).toBe(A);
    }
    log.mockRestore();
    expect((await w.access(NONE)).body.projects).toEqual([]);
  });

  it("a revoked developer and a removed member are still refused; another company's owner sees none of company A's projects", async () => {
    const w = world();
    const names = seedPeople(w);
    for (const person of [REVOKED, REMOVED]) expect((await w.access(person)).status, PEOPLE[person]).toBe(401);
    const other = await w.access(OTHER);
    expect(other.status).toBe(200);
    expect(other.body.companyId).toBe(B);
    // OTHER holds no grant rows in their own company B: nothing, though company B has a project of every name and A's partition holds rows naming them.
    expect(other.body.projects).toEqual([]);
    w.grant(B, OTHER, names[0]!, "administrator");
    expect((await w.access(OTHER)).body.projects).toEqual([{ name: names[0], access: "administrator" }]);
  });
});

describe("E2E-C alarm 1: a fixed, small number of reads, far under the unchanged budget", () => {
  const seedMany = (count: number, role: string, person = OWNER) => {
    const w = world();
    for (let index = 0; index < count; index += 1) {
      const name = `project-${String(index).padStart(3, "0")}`;
      w.project(A, name, 2, { enabled: true }); w.grant(A, person, name, role);
    }
    return w;
  };

  it("an owner who administers 300 projects gets the whole answer in a handful of commands", async () => {
    expect(COMPANY_READ_LIMITS.commands).toBe(512);
    const w = seedMany(300, "administrator");
    const answer = await w.access(OWNER);
    expect(answer.status).toBe(200);
    expect((answer.body.projects as unknown[]).length).toBe(300);
    expect((answer.body.projects as Array<{ access: string }>).every((entry) => entry.access === "administrator")).toBe(true);
    // 300 projects: 3 batches each of META, catalogue and revision rows, one grants query, and the fixed identity and company reads.
    expect(answer.commands.length).toBeLessThanOrEqual(24);
    expect(answer.commands.filter((name) => name === "BatchGetCommand").length).toBe(9);
    // The old reader needed about 8 commands per project (2,400 here).
    expect(answer.commands.length * 20).toBeLessThan(COMPANY_READ_LIMITS.commands);
  });

  it("the cost does not grow with the project count, beyond one batch per 100 projects", async () => {
    const small = await seedMany(10, "administrator").access(OWNER);
    const large = await seedMany(300, "administrator").access(OWNER);
    expect(small.status).toBe(200);
    expect(large.commands.length - small.commands.length).toBe(6);
  });

  it("a member with 300 grants, and the project read, also stay small", async () => {
    const w = seedMany(300, "developer", MEMBER);
    const answer = await w.access(MEMBER);
    expect(answer.status).toBe(200);
    expect((answer.body.projects as unknown[]).length).toBe(300);
    expect(answer.commands.length).toBeLessThanOrEqual(24);
    const read = await w.call(MEMBER, "GET", "/v1/dev/client/projects/project-299");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ name: "project-299", latestRevision: 2, access: "granted" });
    expect(read.commands.length).toBeLessThanOrEqual(24);
  });
});

describe("batch reads under the budget", () => {
  it("rows DynamoDB hands back unprocessed are asked again; ones that never come fail the read (retryable), never count as absent", async () => {
    const w = world();
    w.project(A, "alpha"); w.project(A, "beta");
    const keys = [projectMetaKey(A, "alpha"), projectMetaKey(A, "beta"), projectMetaKey(A, "missing")];
    let calls = 0;
    const flaky = { send: async (command: unknown) => {
      calls += 1;
      const answer = await w.db.send(command as never) as { Responses: Record<string, Array<{ pk: string; sk: string }>> };
      if (calls > 1) return answer;
      const [first, ...rest] = answer.Responses.State!;
      return { Responses: { State: rest }, UnprocessedKeys: { State: { Keys: [{ pk: first!.pk, sk: first!.sk }] } } };
    } };
    const rows = await batchGetRows(flaky, "State", [...keys, keys[0]!]);
    expect(calls).toBe(2);
    expect([...rows.keys()].length).toBe(2);
    const stuck = { send: async (command: unknown) => ({ Responses: { State: [] }, UnprocessedKeys: { State: { Keys: (command as { input: { RequestItems: { State: { Keys: unknown[] } } } }).input.RequestItems.State.Keys } } }) };
    await expect(batchGetRows(stuck, "State", keys)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    // A partial batch: every row but one comes back each time, and the one never does. The read fails; the rows that came are never handed on as the whole answer.
    let partialCalls = 0;
    const partial = { send: async (command: unknown) => {
      partialCalls += 1;
      const answer = await w.db.send(command as never) as { Responses: Record<string, Array<{ pk: string; sk: string }>> };
      const held = projectMetaKey(A, "alpha");
      return { Responses: { State: answer.Responses.State!.filter((row) => row.sk !== held.sk || row.pk !== held.pk) }, UnprocessedKeys: { State: { Keys: [held] } } };
    } };
    await expect(batchGetRows(partial, "State", keys)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(partialCalls).toBe(4);
  });

  it("the company read budget counts every row a batch read returns", async () => {
    const rows = Array.from({ length: COMPANY_READ_LIMITS.items + 1 }, (_, index) => ({ pk: `P#${index}`, sk: "META" }));
    const budget = boundedCompanyReads({ send: async () => ({ Responses: { State: rows } }) });
    await expect(budget.client.send({})).rejects.toThrow();
    const small = boundedCompanyReads({ send: async () => ({ Responses: { State: rows.slice(0, 10), Other: rows.slice(0, 5) } }) });
    await small.client.send({});
    expect(() => small.check()).not.toThrow();
  });
});
