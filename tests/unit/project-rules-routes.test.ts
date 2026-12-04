// PER-REPO RULES on the hosted core: `GET|PUT /v1/app/projects/{p}/rules`, served AS the signed-in person. What a company relies on:
//   - who may change a project's rules (the web app's own client only, and then a live company owner or admin or this project's administrator; a working member reads and may not save; a stranger sees "not found");
//   - the revision fence (a save made from an older version changes nothing, a replay writes nothing twice, two saves from one version apply once);
//   - a rule for a repository the project does not have is refused and nothing is written;
//   - where the rules are not the app's (a laptop's service) the route is not served and nothing is written;
//   - another company's rules are never read or written.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import type { AuditEvent, AuditSink, OrgId, OrgRole, ProjectDefinition } from "@agentx/contracts";
import { PROJECT_RULES_EXAMPLE, ROUTES } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isProjectRulesPath, routeProjectRules } from "../../packages/broker/src/core-host/project-rules-routes.js";
import { projectRulesKey, readProjectRules } from "../../packages/broker/src/core/playbook/app-rules.js";
import { createPlaybookService } from "../../packages/broker/src/core/playbook/service.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import type { SessionMembers } from "../../packages/broker/src/core/sessions/access.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const PERSON = "p1".repeat(32);
type Body = Record<string, any>;
const repo = (name: string) => ({ name, url: `https://examplehost.test/acme/${name}`, path: `repo/${name}`, defaultBranch: "main", credentialRef: "host-app" });
const PROJECT = { name: "payments", revision: 1, repositories: [repo("api"), repo("web")], setup: [], readiness: [], orchestratorInstructions: "Delegate." } as unknown as ProjectDefinition;
const REQ = (n: number) => `request-${String(n).padStart(4, "0")}`;
const save = (n: number, expectedVersion: number, rules: unknown[] = [{ text: "Every change adds a test." }]) => ({ requestId: REQ(n), expectedVersion, rules });

type Grant = "maintainer" | "contributor" | "collaborator" | "viewer" | undefined;
function world(options: { hosted?: boolean; project?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const audited: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { audited.push(event); return []; }, record: async (event) => { audited.push(event); } };
  const projects = { latest: async (name: string) => (name === "payments" && options.project !== false ? { definition: PROJECT } : undefined), revision: async () => undefined };
  const playbook = createPlaybookService({
    companyId: COMPANY_A, store, audit, now: () => new Date(T0), codeSettings: fixedCodeSettings(), projects: projects,
    source: { read: async () => ({ status: "none" as const }) }, ...(options.hosted === false ? {} : { appRules: true }),
  });
  let calls = 0;
  const call = async (method: string, path: string, body: unknown, who: { role?: OrgRole; grant?: Grant; webApp?: boolean; company?: string } = {}) => {
    calls += 1;
    const members: SessionMembers = { companyRole: () => who.role, projectGrant: () => who.grant };
    try {
      const answer = await routeProjectRules({
        flow: { store, projects } as never, principal: { personId: PERSON, provider: "oidc", companyId: who.company ?? COMPANY_A } as never, companyId: COMPANY_A, role: who.role ?? "owner", members,
        webApp: who.webApp ?? true, path, request: { method, path, headers: {}, body: body === undefined ? "" : JSON.stringify(body) }, playbook, audit, now: () => T0 + calls * 1000,
      });
      return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
    } catch (error) {
      const refused = error as { code?: string; message?: string; detail?: { reason?: string } };
      return { status: -1, code: refused.code, reason: refused.detail?.reason, message: refused.message ?? "", body: {} as Body };
    }
  };
  return { store, audited, call, playbook };
}
const PATH = "/v1/app/projects/payments/rules";
const rulesAudits = (w: { audited: AuditEvent[] }) => w.audited.filter((event) => event.action === "project.rules_set");

describe("the paths and the table", () => {
  it("are GET and PUT on the two rows of the Code API table, and nothing else; the save is web-app-only and the read is not", () => {
    const rows = ROUTES.filter((route) => route.id?.startsWith("project.rules."));
    expect(rows.map((route) => [route.id, route.method, route.path, route.webAppOnly === true])).toEqual([["project.rules.read", "GET", "/v1/app/projects/{project}/rules", false], ["project.rules.save", "PUT", "/v1/app/projects/{project}/rules", true]]);
    for (const route of rows) expect(isProjectRulesPath(route.path.replace("{project}", "payments"), route.method)).toBe(true);
    for (const [path, method] of [[PATH, "POST"], [PATH, "DELETE"], [`${PATH}/x`, "GET"], ["/v1/app/projects/payments/playbook", "GET"], ["/v1/app/projects/payments/rule", "GET"], ["/v1/app/projects//rules", "GET"]] as const) expect(isProjectRulesPath(path, method), `${method} ${path}`).toBe(false);
  });

  it("the example in the table parses with its own schemas", () => {
    const row = ROUTES.find((route) => route.id === "project.rules.save")!;
    const example = row.example as unknown as { request: unknown; response: unknown };
    expect(row.request!.safeParse(example.request).success).toBe(true);
    expect(row.response!.safeParse(example.response).success).toBe(true);
    expect(ROUTES.find((route) => route.id === "project.rules.read")!.response!.safeParse(PROJECT_RULES_EXAMPLE).success).toBe(true);
  });
});

describe("who may change a project's rules (the permission matrix of the PUT)", () => {
  const cases: Array<{ name: string; who: { role: OrgRole; grant?: Grant; webApp?: boolean }; put: "saved" | "forbidden" | "not found"; get: "read" | "not found" }> = [
    { name: "company owner, no project grant", who: { role: "owner" }, put: "saved", get: "read" },
    { name: "company admin, no project grant", who: { role: "admin" }, put: "saved", get: "read" },
    { name: "member who is the project's administrator", who: { role: "member", grant: "maintainer" }, put: "saved", get: "read" },
    { name: "member who works in the project", who: { role: "member", grant: "contributor" }, put: "forbidden", get: "read" },
    { name: "member who may only comment", who: { role: "member", grant: "collaborator" }, put: "forbidden", get: "read" },
    { name: "member who may only view", who: { role: "member", grant: "viewer" }, put: "forbidden", get: "read" },
    { name: "member with no grant on the project", who: { role: "member" }, put: "not found", get: "not found" },
    { name: "the web app's client of a person with no company role", who: { role: "nobody" as OrgRole }, put: "not found", get: "not found" },
    { name: "company owner through a tool (not the web app)", who: { role: "owner", webApp: false }, put: "forbidden", get: "read" },
    { name: "project administrator through a tool", who: { role: "member", grant: "maintainer", webApp: false }, put: "forbidden", get: "read" },
  ];
  for (const entry of cases) {
    it(`${entry.name}: PUT ${entry.put}, GET ${entry.get}`, async () => {
      const w = world();
      const put = await w.call("PUT", PATH, save(1, 0), entry.who);
      if (entry.put === "saved") expect(put).toMatchObject({ status: 200, body: { version: 1, rules: [{ text: "Every change adds a test." }] } });
      else expect(put).toMatchObject({ code: entry.put === "forbidden" ? "FORBIDDEN" : "NOT_FOUND" });
      // A refused save writes nothing at all: no row, no audit record.
      if (entry.put !== "saved") { expect(await readProjectRules(w.store, COMPANY_A, "payments")).toBeUndefined(); expect(rulesAudits(w)).toHaveLength(0); }
      const read = await w.call("GET", PATH, undefined, entry.who);
      if (entry.get === "read") expect(read.status).toBe(200); else expect(read).toMatchObject({ code: "NOT_FOUND" });
    });
  }

  it("a refusal says the same fixed words whatever was sent (nothing echoed), and a project that does not exist or another company's caller reads as 'not found'", async () => {
    const w = world();
    const a = await w.call("PUT", PATH, save(1, 0, [{ text: "SECRET-TEXT-ONE" }]), { role: "member", grant: "contributor" });
    const b = await w.call("PUT", PATH, save(2, 5, [{ text: "SECRET-TEXT-TWO" }]), { role: "member", grant: "viewer" });
    expect(a.message).toBe(b.message);
    expect(`${a.message}${b.message}`).not.toContain("SECRET");
    const gone = world({ project: false });
    expect(await gone.call("PUT", PATH, save(1, 0))).toMatchObject({ code: "NOT_FOUND" });
    expect(await gone.call("GET", PATH, undefined)).toMatchObject({ code: "NOT_FOUND" });
    expect(await w.call("GET", PATH, undefined, { role: "owner", company: COMPANY_B })).toMatchObject({ code: "NOT_FOUND" });
    expect(await w.call("PUT", PATH, save(3, 0), { role: "owner", company: COMPANY_B })).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("review additions: 'not found' is one answer, and the audit says why the person could save", () => {
  it("a project that does not exist, a caller of another company and a member with no grant get the same code and words, on GET and PUT, through the web app or a tool (a tool never learns the project exists)", async () => {
    const w = world();
    const gone = world({ project: false });
    const shape = (answer: { status: number; code?: string | undefined; message?: string | undefined; reason?: string | undefined }) => ({ status: answer.status, code: answer.code, message: answer.message, reason: answer.reason });
    const reference = shape(await gone.call("GET", PATH, undefined));
    expect(reference).toMatchObject({ status: -1, code: "NOT_FOUND" });
    const answers = [
      await gone.call("PUT", PATH, save(1, 0)),
      await gone.call("PUT", PATH, save(2, 0), { webApp: false }),
      await w.call("GET", PATH, undefined, { role: "owner", company: COMPANY_B }),
      await w.call("PUT", PATH, save(3, 0), { role: "owner", company: COMPANY_B }),
      await w.call("PUT", PATH, save(4, 0), { role: "owner", company: COMPANY_B, webApp: false }),
      await w.call("GET", PATH, undefined, { role: "member" }),
      await w.call("PUT", PATH, save(5, 0), { role: "member" }),
      await w.call("PUT", PATH, save(6, 0), { role: "member", webApp: false }),
    ];
    for (const answer of answers) expect(shape(answer)).toEqual(reference);
    expect(await readProjectRules(w.store, COMPANY_A, "payments")).toBeUndefined();
    expect(rulesAudits(w)).toHaveLength(0);
  });

  it("the audit record's basis is the live standing of this request: company owner, company admin, or the project's administrator", async () => {
    for (const [who, basis] of [[{ role: "owner" as OrgRole }, "company-owner"], [{ role: "admin" as OrgRole }, "company-admin"], [{ role: "member" as OrgRole, grant: "maintainer" as Grant }, "project-administrator"]] as const) {
      const w = world();
      expect(await w.call("PUT", PATH, save(1, 0), who)).toMatchObject({ status: 200 });
      expect(rulesAudits(w)).toHaveLength(1);
      expect(rulesAudits(w)[0]).toMatchObject({ details: { basis } });
    }
  });
});

describe("the revision fence", () => {
  it("a save from the version the person opened applies and counts up; one from an older version changes nothing and says to reload", async () => {
    const w = world();
    expect((await w.call("GET", PATH, undefined)).body).toEqual({ version: 0, rules: [] });
    expect(await w.call("PUT", PATH, save(1, 1))).toMatchObject({ code: "CHANGE_STALE" });
    const first = await w.call("PUT", PATH, save(2, 0, [{ text: "First." }]));
    expect(first).toMatchObject({ status: 200, body: { version: 1 } });
    expect(first.body).not.toHaveProperty("migrated");
    const stale = await w.call("PUT", PATH, save(3, 0, [{ text: "From the old page." }]));
    expect(stale).toMatchObject({ code: "CHANGE_STALE", message: expect.stringContaining("changed") as string });
    expect((await readProjectRules(w.store, COMPANY_A, "payments"))?.rules).toMatchObject([{ text: "First." }]);
    expect(await w.call("PUT", PATH, save(4, 1, [{ text: "Second." }]))).toMatchObject({ status: 200, body: { version: 2 } });
    expect(rulesAudits(w)).toHaveLength(2);
  });

  it("the same request id again is a replay: the first answer, one write, one audit record", async () => {
    const w = world();
    const body = save(7, 0, [{ text: "Once." }]);
    const first = await w.call("PUT", PATH, body);
    const again = await w.call("PUT", PATH, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ version: first.body["version"] as number, rules: first.body["rules"] as unknown[] });
    expect((await readProjectRules(w.store, COMPANY_A, "payments"))?.version).toBe(first.body["version"] as number);
    expect(rulesAudits(w)).toHaveLength(1);
  });

  it("two saves from one version made at the same moment: one applies and one is refused as stale (nothing is lost, nothing is merged)", async () => {
    const w = world();
    const [a, b] = await Promise.all([w.call("PUT", PATH, save(10, 0, [{ text: "Alpha." }])), w.call("PUT", PATH, save(11, 0, [{ text: "Beta." }]))]);
    expect([a.status, b.status].sort()).toEqual([-1, 200]);
    expect([a.code, b.code].filter((code) => code !== undefined)).toEqual(["CHANGE_STALE"]);
    const stored = await readProjectRules(w.store, COMPANY_A, "payments");
    expect(stored?.version).toBe(1);
    expect(stored?.rules).toHaveLength(1);
  });

  it("rules are given ids when the person gave none (the same ids on a replay), and a rule keeps the id it was given", async () => {
    const w = world();
    const sent = save(20, 0, [{ text: "Unnamed." }, { id: "mine", text: "Named.", repo: "api", stage: "build" }]);
    const first = (await w.call("PUT", PATH, sent)).body["rules"] as Array<{ id: string }>;
    expect(first[0]!.id).toMatch(/^r-[0-9a-f]{10}$/u);
    expect(first[1]).toMatchObject({ id: "mine", repo: "api", stage: "build" });
    expect(((await w.call("PUT", PATH, sent)).body["rules"] as Array<{ id: string }>)[0]!.id).toBe(first[0]!.id);
  });
});

describe("a rule for a repository the project does not have", () => {
  it("is refused with nothing written (a repository of the project is accepted), and the audit record names ids and repositories, never the text", async () => {
    const w = world();
    expect(await w.call("PUT", PATH, save(1, 0, [{ text: "ok", repo: "mobile" }]))).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("repository") as string });
    expect(await readProjectRules(w.store, COMPANY_A, "payments")).toBeUndefined();
    expect(rulesAudits(w)).toHaveLength(0);
    const ok = await w.call("PUT", PATH, save(2, 0, [{ text: "PRIVATE-RULE-TEXT", repo: "web" }]));
    expect(ok).toMatchObject({ status: 200, body: { rules: [{ repo: "web" }] } });
    expect(rulesAudits(w)[0]).toMatchObject({ action: "project.rules_set", actor: { type: "person", id: PERSON }, details: { basis: "company-owner", repos: ["web"], version: 1, previousVersion: 0 } });
    expect(JSON.stringify(rulesAudits(w)[0])).not.toContain("PRIVATE-RULE-TEXT");
  });

  it("a body that is not JSON or not the contract is refused in fixed words", async () => {
    const w = world();
    for (const body of [{ requestId: "short", expectedVersion: 0, rules: [] }, { ...save(1, 0), extra: true }, { requestId: REQ(1), rules: [] }]) expect(await w.call("PUT", PATH, body)).toMatchObject({ code: "CONFIG_INVALID" });
    const raw = await routeProjectRules({ flow: { store: w.store, projects: { latest: async () => ({ definition: PROJECT }) } } as never, principal: { personId: PERSON, companyId: COMPANY_A } as never, companyId: COMPANY_A, role: "owner", members: { companyRole: () => "owner", projectGrant: () => undefined }, webApp: true, path: PATH, request: { method: "PUT", path: PATH, headers: {}, body: "{not json" }, playbook: w.playbook, audit: { stage: () => [], record: async () => undefined }, now: () => T0 }).catch((error: { code: string }) => error);
    expect((raw as { code: string }).code).toBe("CONFIG_INVALID");
  });
});

describe("where the rules are not the app's, and across companies", () => {
  it("a laptop's service (no app rules) does not serve the route: not on the core, and nothing is written", async () => {
    const w = world({ hosted: false });
    expect(await w.call("GET", PATH, undefined)).toMatchObject({ code: "NOT_FOUND", reason: "route_not_served" });
    expect(await w.call("PUT", PATH, save(1, 0))).toMatchObject({ code: "NOT_FOUND", reason: "route_not_served" });
    expect(await w.store.get(projectRulesKey(COMPANY_A, "payments"))).toBeUndefined();
    expect(w.audited).toHaveLength(0);
  });

  it("the row is the company's own: another company's rules for the same project name are never read, and a save never touches them", async () => {
    const w = world();
    await w.store.put({ item: { ...projectRulesKey(COMPANY_B, "payments"), entityType: "PROJECT_RULES", orgId: COMPANY_B, project: "payments", version: 4, rules: [{ id: "b", text: "B-COMPANY-ONLY-RULE" }] } });
    const read = await w.call("GET", PATH, undefined);
    expect(JSON.stringify(read.body)).not.toContain("B-COMPANY-ONLY-RULE");
    await w.call("PUT", PATH, save(1, 0));
    expect((await readProjectRules(w.store, COMPANY_B, "payments"))?.version).toBe(4);
    // A row that sits under this company's key but says it is another company's is "unreadable", never read as this company's.
    await w.store.put({ item: { ...projectRulesKey(COMPANY_A, "payments"), entityType: "PROJECT_RULES", orgId: COMPANY_B, project: "payments", version: 2, rules: [] } });
    expect(await w.call("GET", PATH, undefined)).toMatchObject({ code: "CONFIG_INVALID" });
  });
});
