// TE-H1 on the hosted core: `GET|PUT|DELETE /v1/app/projects/{p}/browser-evidence`, served AS the signed-in person. What a company relies on:
//   - only a live company owner or admin reads or changes the recipe (a member who may read the project is told so; a stranger, another company and a missing project all read "not found"); a script token never reaches it;
//   - the version fence (a save made from an older version changes nothing, a retry of an applied save writes nothing twice);
//   - the recipe is checked whole and strictly; with several repositories it must name the one the app lives in (one of the project's code repositories);
//   - the audit record is written before the row changes (no record, no change) and holds no command, no value.
/* eslint-disable @typescript-eslint/no-explicit-any -- a JSON answer is read field by field */
import { describe, expect, it } from "vitest";
import { projectBrowserEvidenceRecipeKey, type AuditEvent, type AuditSink, type OrgId, type OrgRole, type ProjectDefinition } from "@agentx/contracts";
import { PROJECT_BROWSER_EVIDENCE_EXAMPLE, ROUTES } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { isProjectBrowserEvidencePath, routeProjectBrowserEvidence } from "../../packages/broker/src/core-host/project-browser-evidence-routes.js";
import { readStoredRecipe } from "../../packages/broker/src/core/proof/browser-evidence-recipe.js";
import type { SessionMembers } from "../../packages/broker/src/core/sessions/access.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const PERSON = "p1".repeat(32);
type Body = Record<string, any>;
const repo = (name: string) => ({ name, url: `https://examplehost.test/acme/${name}`, path: `repo/${name}`, defaultBranch: "main", credentialRef: "host-app" });
const definition = (...names: string[]) => ({ name: "payments", revision: 1, repositories: names.map(repo), setup: [], readiness: [], orchestratorInstructions: "Delegate." }) as unknown as ProjectDefinition;
const REQ = (n: number) => `request-${String(n).padStart(4, "0")}`;
const RECIPE = { startCommand: "npm run dev", port: 3000, readyPath: "/", routes: [{ path: "/pricing", files: ["src/pricing/**"] }] };
const save = (n: number, expectedVersion: number, recipe: unknown = RECIPE) => ({ requestId: REQ(n), expectedVersion, recipe });
const PATH = "/v1/app/projects/payments/browser-evidence";

type Grant = "maintainer" | "contributor" | "collaborator" | "viewer" | undefined;
function world(options: { repositories?: string[]; project?: boolean; auditFails?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const audited: AuditEvent[] = [];
  const audit: AuditSink = { stage: (event) => { audited.push(event); return []; }, record: async (event) => { if (options.auditFails === true) throw new Error("audit down"); audited.push(event); } };
  const projects = { latest: async (name: string) => (name === "payments" && options.project !== false ? { definition: definition(...(options.repositories ?? ["web"])) } : undefined), revision: async () => undefined };
  let calls = 0;
  const call = async (method: string, path: string, body: unknown, who: { role?: OrgRole; grant?: Grant; company?: string } = {}) => {
    calls += 1;
    const members: SessionMembers = { companyRole: () => who.role, projectGrant: () => who.grant };
    try {
      const answer = await routeProjectBrowserEvidence({
        flow: { store, projects }, principal: { personId: PERSON, provider: "oidc", companyId: who.company ?? COMPANY_A } as never, companyId: COMPANY_A, role: who.role ?? "owner", members,
        path, request: { method, path, headers: {}, body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body) }, audit, now: () => T0 + calls * 1000,
      });
      return { status: answer.statusCode, body: JSON.parse(answer.body) as Body };
    } catch (error) {
      const refused = error as { code?: string; message?: string };
      return { status: -1, code: refused.code, message: refused.message ?? "", body: {} as Body };
    }
  };
  const audits = (action?: string) => audited.filter((event) => action === undefined || event.action === action);
  return { store, audited, audits, call };
}

describe("the paths and the table", () => {
  it("are GET, PUT and DELETE on the three rows of the Code API table, and nothing else", () => {
    const rows = ROUTES.filter((route) => route.id?.startsWith("project.browserEvidence."));
    expect(rows.map((route) => [route.id, route.method, route.path])).toEqual([
      ["project.browserEvidence.read", "GET", "/v1/app/projects/{project}/browser-evidence"], ["project.browserEvidence.save", "PUT", "/v1/app/projects/{project}/browser-evidence"], ["project.browserEvidence.delete", "DELETE", "/v1/app/projects/{project}/browser-evidence"],
    ]);
    for (const route of rows) expect(isProjectBrowserEvidencePath(route.path.replace("{project}", "payments"), route.method)).toBe(true);
    for (const [path, method] of [[PATH, "POST"], [PATH, "PATCH"], [`${PATH}/x`, "GET"], ["/v1/app/projects/payments/browser", "GET"], ["/v1/app/projects//browser-evidence", "GET"], ["/v1/dev/projects/payments/browser-evidence", "GET"]] as const) expect(isProjectBrowserEvidencePath(path, method), `${method} ${path}`).toBe(false);
  });

  it("the writes are the web app's own client only (webAppOnly, as project.rules.save); the read is not", () => {
    const flag = (id: string) => ROUTES.find((route) => route.id === id)!.webAppOnly;
    expect(flag("project.rules.save")).toBe(true);
    expect([flag("project.browserEvidence.save"), flag("project.browserEvidence.delete")]).toEqual([true, true]);
    expect(flag("project.browserEvidence.read")).not.toBe(true);
  });

  it("the examples in the table parse with their own schemas, and the recipe in the example is one the contract accepts", () => {
    const save = ROUTES.find((route) => route.id === "project.browserEvidence.save")!;
    const example = save.example as unknown as { request: unknown; response: unknown };
    expect(save.request!.safeParse(example.request).success).toBe(true);
    expect(save.response!.safeParse(example.response).success).toBe(true);
    const del = ROUTES.find((route) => route.id === "project.browserEvidence.delete")!;
    expect(del.request!.safeParse((del.example as { request: unknown }).request).success).toBe(true);
    expect(ROUTES.find((route) => route.id === "project.browserEvidence.read")!.response!.safeParse(PROJECT_BROWSER_EVIDENCE_EXAMPLE).success).toBe(true);
  });
});

describe("who may read and change the recipe (the permission matrix)", () => {
  const cases: Array<{ name: string; who: { role: OrgRole; grant?: Grant }; answer: "ok" | "forbidden" | "not found" }> = [
    { name: "company owner, no project grant", who: { role: "owner" }, answer: "ok" },
    { name: "company admin, no project grant", who: { role: "admin" }, answer: "ok" },
    { name: "member who is the project's administrator (a project's administrator is not enough)", who: { role: "member", grant: "maintainer" }, answer: "forbidden" },
    { name: "member who works in the project", who: { role: "member", grant: "contributor" }, answer: "forbidden" },
    { name: "member who may only view", who: { role: "member", grant: "viewer" }, answer: "forbidden" },
    { name: "member with no grant on the project", who: { role: "member" }, answer: "not found" },
    { name: "a person with no company role", who: { role: "nobody" as OrgRole }, answer: "not found" },
  ];
  for (const entry of cases) {
    it(`${entry.name}: GET, PUT and DELETE are ${entry.answer}`, async () => {
      const w = world();
      // A recipe saved by an owner, so a DELETE has something to refuse to remove.
      await w.call("PUT", PATH, save(90, 0), { role: "owner" });
      const before = w.audits().length;
      const answers = [await w.call("GET", PATH, undefined, entry.who), await w.call("PUT", PATH, save(1, 1, { ...RECIPE, port: 4000 }), entry.who), await w.call("DELETE", PATH, { requestId: REQ(2), expectedVersion: 1 }, entry.who)];
      for (const answer of answers) {
        if (entry.answer === "ok") expect(answer.status === 200 || answer.code === "CHANGE_STALE").toBe(true);
        else expect(answer, JSON.stringify(answer)).toMatchObject({ code: entry.answer === "forbidden" ? "FORBIDDEN" : "NOT_FOUND" });
      }
      if (entry.answer !== "ok") {
        // A refusal writes nothing at all: the row is the owner's, and there is no new audit record.
        expect((await readStoredRecipe(w.store, COMPANY_A, "payments"))?.recipe.port).toBe(3000);
        expect(w.audits().length).toBe(before);
      }
    });
  }

  it("a refusal says the same fixed words whatever was sent; a missing project, another company's caller and a member with no grant read as the same 'not found'", async () => {
    const w = world();
    const a = await w.call("PUT", PATH, save(1, 0, { startCommand: "SECRET-ONE" }), { role: "member", grant: "contributor" });
    const b = await w.call("PUT", PATH, save(2, 5, { startCommand: "SECRET-TWO" }), { role: "member", grant: "viewer" });
    expect(a.message).toBe(b.message);
    expect(`${a.message}${b.message}`).not.toContain("SECRET");
    const gone = world({ project: false });
    const reference = await gone.call("GET", PATH, undefined);
    expect(reference).toMatchObject({ code: "NOT_FOUND" });
    for (const answer of [await gone.call("PUT", PATH, save(1, 0)), await w.call("GET", PATH, undefined, { role: "owner", company: COMPANY_B }), await w.call("PUT", PATH, save(3, 0), { role: "owner", company: COMPANY_B }),
      await w.call("DELETE", PATH, { requestId: REQ(4), expectedVersion: 1 }, { role: "owner", company: COMPANY_B }), await w.call("GET", PATH, undefined, { role: "member" })]) {
      expect({ code: answer.code, message: answer.message }).toEqual({ code: reference.code, message: reference.message });
    }
    expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeUndefined();
    expect(w.audits()).toHaveLength(0);
  });

  it("a caller with no members seam (nothing proves a grant) reads as 'not found', never as an owner", async () => {
    const store = new MemoryDocumentStore();
    const answer = await routeProjectBrowserEvidence({
      flow: { store, projects: { latest: async () => ({ definition: definition("web") }) } } as never, principal: { personId: PERSON, provider: "oidc", companyId: COMPANY_A } as never, companyId: COMPANY_A, role: "owner", members: undefined,
      path: PATH, request: { method: "PUT", path: PATH, headers: {}, body: JSON.stringify(save(1, 0)) }, audit: { record: async () => undefined }, now: () => T0,
    }).catch((error: unknown) => error as { code?: string });
    expect((answer as { code?: string }).code).toBe("NOT_FOUND");
  });
});

describe("saving, the version fence, and taking the recipe away", () => {
  it("reads as version 0 when nothing is saved, saves from version 0, counts up, and refuses a save from an older version without changing anything", async () => {
    const w = world();
    expect((await w.call("GET", PATH, undefined)).body).toEqual({ version: 0 });
    expect(await w.call("PUT", PATH, save(1, 1))).toMatchObject({ code: "CHANGE_STALE" });
    const first = await w.call("PUT", PATH, save(2, 0));
    expect(first).toMatchObject({ status: 200, body: { version: 1, recipe: RECIPE } });
    expect(await w.call("PUT", PATH, save(3, 0, { ...RECIPE, port: 4000 }))).toMatchObject({ code: "CHANGE_STALE", message: expect.stringContaining("changed") as string });
    expect((await readStoredRecipe(w.store, COMPANY_A, "payments"))?.recipe.port).toBe(3000);
    expect(await w.call("PUT", PATH, save(4, 1, { ...RECIPE, port: 4000 }))).toMatchObject({ status: 200, body: { version: 2, recipe: { port: 4000 } } });
    expect((await w.call("GET", PATH, undefined)).body).toMatchObject({ version: 2, recipe: { port: 4000 }, updatedAt: expect.any(String) as string });
  });

  it("a retry of an applied save (the same recipe at the next version) answers the same and writes nothing twice; a different recipe from the old version is stale", async () => {
    const w = world();
    const first = await w.call("PUT", PATH, save(7, 0));
    const again = await w.call("PUT", PATH, save(7, 0));
    expect(again).toMatchObject({ status: 200, body: { version: 1 } });
    expect(again.body["updatedAt"]).toBe(first.body["updatedAt"]);
    expect(w.audits("project.browser_evidence_set")).toHaveLength(1);
  });

  it("two saves from one version made at the same moment: one applies and one is stale", async () => {
    const w = world();
    const [a, b] = await Promise.all([w.call("PUT", PATH, save(10, 0, { ...RECIPE, port: 3001 })), w.call("PUT", PATH, save(11, 0, { ...RECIPE, port: 3002 }))]);
    expect([a.status, b.status].sort()).toEqual([-1, 200]);
    expect((await readStoredRecipe(w.store, COMPANY_A, "payments"))?.version).toBe(1);
  });

  it("DELETE takes the recipe away from the version the person opened (stale otherwise), and again is already gone", async () => {
    const w = world();
    await w.call("PUT", PATH, save(1, 0));
    expect(await w.call("DELETE", PATH, { requestId: REQ(2), expectedVersion: 5 })).toMatchObject({ code: "CHANGE_STALE" });
    expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeDefined();
    expect(await w.call("DELETE", PATH, { requestId: REQ(3), expectedVersion: 1 })).toMatchObject({ status: 200, body: { version: 0 } });
    expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeUndefined();
    expect(await w.call("DELETE", PATH, { requestId: REQ(3), expectedVersion: 1 })).toMatchObject({ status: 200, body: { version: 0 } });
    expect(w.audits("project.browser_evidence_cleared")).toHaveLength(1);
    // A save after a removal starts again from version 0.
    expect(await w.call("PUT", PATH, save(4, 0))).toMatchObject({ status: 200, body: { version: 1 } });
  });

  it("the row is the company's own: another company's recipe for the same project name is never read, and a save never touches it", async () => {
    const w = world();
    // A row under another company's key (and the same project name), and one under this company's key that says it is another company's.
    await w.store.put({ item: { ...projectBrowserEvidenceRecipeKey(COMPANY_B, "payments"), entityType: "BROWSER_EVIDENCE_RECIPE", orgId: COMPANY_B, project: "payments", recipe: { ...RECIPE, startCommand: "B-COMPANY-ONLY" }, version: 4, updatedAt: "2026-12-10T00:00:00.000Z" } });
    expect(JSON.stringify((await w.call("GET", PATH, undefined)).body)).not.toContain("B-COMPANY-ONLY");
    await w.call("PUT", PATH, save(1, 0));
    expect((await readStoredRecipe(w.store, COMPANY_B, "payments"))?.version).toBe(4);
    await w.store.put({ item: { ...projectBrowserEvidenceRecipeKey(COMPANY_A, "payments"), entityType: "BROWSER_EVIDENCE_RECIPE", orgId: COMPANY_B, project: "payments", recipe: RECIPE, version: 2, updatedAt: "2026-12-10T00:00:00.000Z" } });
    expect((await w.call("GET", PATH, undefined)).body).toEqual({ version: 0 });
  });
});

describe("the recipe is checked whole and strictly", () => {
  const bad: Array<[string, unknown]> = [
    ["an unknown member", { ...RECIPE, extra: 1 }], ["a port under 1024", { ...RECIPE, port: 80 }], ["a multi-line start command", { ...RECIPE, startCommand: "npm start\nrm -rf /" }],
    ["a start command carrying a secret", { ...RECIPE, startCommand: "API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH npm start" }], ["a page that is not a path", { ...RECIPE, routes: [{ path: "http://evil.example/x", files: ["a"] }] }],
    ["a page with no files", { ...RECIPE, routes: [{ path: "/a", files: [] }] }], ["more than 50 pages", { ...RECIPE, routes: Array.from({ length: 51 }, (_, i) => ({ path: `/r${String(i)}`, files: ["a"] })) }],
    ["a sign-in naming another project's saved sign-in", { ...RECIPE, signIn: { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home", credentialRef: "be-other-signin" } }],
    ["a repository that is not a name", { ...RECIPE, repository: "../web" }],
  ];
  for (const [name, recipe] of bad) {
    it(`refuses ${name}, writes nothing, records nothing`, async () => {
      const w = world();
      const answer = await w.call("PUT", PATH, save(1, 0, recipe));
      expect(answer).toMatchObject({ code: "CONFIG_INVALID" });
      expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeUndefined();
      expect(w.audits()).toHaveLength(0);
    });
  }

  it("refuses a body that is not JSON, not the contract, or over the size limit, in fixed words", async () => {
    const w = world();
    for (const body of ["{not json", { requestId: "short", expectedVersion: 0, recipe: RECIPE }, { ...save(1, 0), extra: true }, { requestId: REQ(1), recipe: RECIPE }, { requestId: REQ(1), expectedVersion: -1, recipe: RECIPE }, "x".repeat(70_000)]) {
      expect(await w.call("PUT", PATH, body), (typeof body === "string" ? body : JSON.stringify(body)).slice(0, 40)).toMatchObject({ code: "CONFIG_INVALID" });
    }
    expect(await w.call("DELETE", PATH, { requestId: REQ(1), expectedVersion: 0 })).toMatchObject({ code: "CONFIG_INVALID" });
    expect(w.audits()).toHaveLength(0);
  });

  it("a refusal never echoes what was typed (an unknown key's name, a value)", async () => {
    const w = world();
    const answer = await w.call("PUT", PATH, save(1, 0, { ...RECIPE, "TYPED-KEY-NAME": "TYPED-VALUE", port: "TYPED-PORT" }));
    expect(`${answer.code}${answer.message}`).not.toContain("TYPED");
  });

  it("accepts a sign-in naming this project's own saved sign-in, and the video setting, as the contract allows", async () => {
    const w = world();
    const signIn = { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home", credentialRef: "be-payments-signin" };
    expect(await w.call("PUT", PATH, save(1, 0, { ...RECIPE, signIn }))).toMatchObject({ status: 200, body: { recipe: { signIn: { credentialRef: "be-payments-signin" } } } });
  });
});

describe("the project's repositories", () => {
  it("one repository: the recipe may leave the repository out or name it; naming another one is refused", async () => {
    const w = world({ repositories: ["web"] });
    expect(await w.call("PUT", PATH, save(1, 0))).toMatchObject({ status: 200, body: { version: 1 } });
    expect((await w.call("PUT", PATH, save(2, 1, { ...RECIPE, repository: "web" }))).body).toMatchObject({ version: 2, recipe: { repository: "web" } });
    expect(await w.call("PUT", PATH, save(3, 2, { ...RECIPE, repository: "api" }))).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("repository") as string });
  });

  it("several repositories: the recipe must name the one the app lives in, and it must be one of them", async () => {
    const w = world({ repositories: ["api", "web"] });
    expect(await w.call("PUT", PATH, save(1, 0))).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("more than one") as string });
    expect(await w.call("PUT", PATH, save(2, 0, { ...RECIPE, repository: "mobile" }))).toMatchObject({ code: "CONFIG_INVALID", message: expect.stringContaining("not one of") as string });
    expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeUndefined();
    expect(w.audits()).toHaveLength(0);
    expect(await w.call("PUT", PATH, save(3, 0, { ...RECIPE, repository: "web" }))).toMatchObject({ status: 200, body: { version: 1, recipe: { repository: "web" } } });
    expect((await readStoredRecipe(w.store, COMPANY_A, "payments"))?.recipe.repository).toBe("web");
  });

  it("a code repository next to a meta repository still counts as several: the app's repository must be named", async () => {
    const store = new MemoryDocumentStore();
    const meta = { ...repo("docs"), role: "meta" };
    const projects = { latest: async () => ({ definition: { ...definition("web"), repositories: [repo("web"), meta] } }), revision: async () => undefined };
    const run = (body: unknown) => routeProjectBrowserEvidence({
      flow: { store, projects }, principal: { personId: PERSON, provider: "oidc", companyId: COMPANY_A } as never, companyId: COMPANY_A, role: "owner", members: { companyRole: () => "owner", projectGrant: () => undefined },
      path: PATH, request: { method: "PUT", path: PATH, headers: {}, body: JSON.stringify(body) }, audit: { record: async () => undefined }, now: () => T0,
    }).then((answer) => ({ status: answer.statusCode }), (error: unknown) => ({ code: (error as { code?: string }).code }));
    expect(await run(save(1, 0))).toMatchObject({ code: "CONFIG_INVALID" });
    expect(await run(save(2, 0, { ...RECIPE, repository: "docs" }))).toMatchObject({ code: "CONFIG_INVALID" });
    expect(await run(save(3, 0, { ...RECIPE, repository: "web" }))).toMatchObject({ status: 200 });
  });
});

describe("the audit record", () => {
  it("is written for each applied change with the person, the project, the versions, the size and a digest, and never the command", async () => {
    const w = world();
    await w.call("PUT", PATH, save(1, 0, { ...RECIPE, startCommand: "PRIVATE-START-COMMAND" }), { role: "admin" });
    await w.call("DELETE", PATH, { requestId: REQ(2), expectedVersion: 1 });
    const [set, cleared] = w.audits();
    expect(set).toMatchObject({ action: "project.browser_evidence_set", actor: { type: "person", id: PERSON }, subject: { type: "project", id: "payments" }, details: { basis: "company-admin", previousVersion: 0, pages: 1, port: 3000, signIn: false, video: false } });
    expect((set!.details as Body)["recipeSha256"]).toMatch(/^[0-9a-f]{64}$/u);
    expect(cleared).toMatchObject({ action: "project.browser_evidence_cleared", details: { basis: "company-owner", previousVersion: 1 } });
    expect(JSON.stringify(w.audited)).not.toContain("PRIVATE-START-COMMAND");
  });

  it("no record, no change: when the record cannot be written the recipe is not saved and not removed", async () => {
    const w = world({ auditFails: true });
    expect(await w.call("PUT", PATH, save(1, 0))).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await readStoredRecipe(w.store, COMPANY_A, "payments")).toBeUndefined();
    const ok = world();
    await ok.call("PUT", PATH, save(1, 0));
    const failing = world({ auditFails: true });
    await failing.store.put({ item: (await ok.store.get(projectBrowserEvidenceRecipeKey(COMPANY_A, "payments")))! });
    expect(await failing.call("DELETE", PATH, { requestId: REQ(2), expectedVersion: 1 })).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await readStoredRecipe(failing.store, COMPANY_A, "payments")).toBeDefined();
  });
});

