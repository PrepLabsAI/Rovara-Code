// Who may mark a failing check as known-failing, or undo the mark (ROLES PR 2b): the REAL role check at the two sites that build it (`hostedKnownFailing`, `routeKnownFailing`), not a stub, and the route's read gate.
// A company owner or admin may; a member only with the project's administrator grant; a member with a developer grant, or a person with no company role, may not, and the grant is read only when the company role alone refuses.
import { describe, expect, it, vi } from "vitest";
import type { AuditSink, OrgId, Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import type { KnownFailingDeps } from "../../packages/broker/src/core/test-env/known-failing.js";

const captured: KnownFailingDeps[] = [];
vi.mock("../../packages/broker/src/core/test-env/known-failing.js", async (original) => {
  const actual = await original<typeof import("../../packages/broker/src/core/test-env/known-failing.js")>();
  return { ...actual, createKnownFailing: (deps: KnownFailingDeps) => { captured.push(deps); return actual.createKnownFailing(deps); } };
});
const { hostedKnownFailing } = await import("../../packages/broker/src/core-host/known-failing.js");
const { routeKnownFailing } = await import("../../packages/broker/src/core-host/known-failing-routes.js");

const company = "org_corehost00000000000a" as OrgId;
const env = { ROVARA_VERIFICATION_RESULTS: "1" };
const principal: Principal = { companyId: company, personId: "person-1", displayName: "p", provider: "hosted", roles: ["member"] };
const audit: AuditSink = { stage: () => [], record: async () => undefined } as unknown as AuditSink;

type Role = "owner" | "admin" | "member" | undefined;
// The words each site's reader gives: the broker's `administrator`/`developer` (hostedKnownFailing), the session words `maintainer`/`contributor` (the route).
const CASES: ReadonlyArray<readonly [string, Role, string | undefined, boolean, boolean]> = [
  //  name                          company role, grant word,      may, grantRead
  ["owner, no grant",               "owner",  undefined,     true,  false],
  ["admin, no grant",               "admin",  undefined,     true,  false],
  ["member with the admin grant",   "member", "ADMIN",       true,  true],
  ["member with a developer grant", "member", "DEVELOPER",   false, true],
  ["member with no grant",          "member", undefined,     false, true],
  ["no company role at all",        undefined, "ADMIN",      false, false],
];

describe("known-failing: who may maintain the marks (hostedKnownFailing)", () => {
  for (const [name, role, grant, may, grantRead] of CASES) {
    it(`${name}: ${may ? "may" : "may not"}`, async () => {
      let read = false;
      captured.length = 0;
      const people = {
        membershipOf: async () => (role === undefined ? undefined : { companyId: company, role }),
        projectGrantRole: async () => { read = true; return grant === "ADMIN" ? "administrator" as const : grant === "DEVELOPER" ? "developer" as const : undefined; },
      };
      hostedKnownFailing({ flow: { store: new MemoryDocumentStore(), audit, companyId: company } as never, blobs: {} as never, people, env });
      expect(await captured[0]!.mayMaintain(principal, "web")).toBe(may);
      expect(read).toBe(grantRead);
    });
  }
});

describe("known-failing: who may maintain the marks, and who may read them (routeKnownFailing)", () => {
  const members = (role: Role, grant: string | undefined, counter: { reads: number }) => ({
    companyRole: async () => role,
    projectGrant: async () => { counter.reads += 1; return grant === "ADMIN" ? "maintainer" as const : grant === "DEVELOPER" ? "contributor" as const : undefined; },
  });
  const run = (role: Role, grant: string | undefined, counter: { reads: number }) => {
    captured.length = 0;
    const flow = { store: new MemoryDocumentStore(), audit, projects: { latest: async () => ({}) } };
    return routeKnownFailing({ flow: flow as never, principal, companyId: company, members: members(role, grant, counter) as never, webApp: true, path: "/v1/app/projects/web/known-failing", request: { method: "GET", path: "/v1/app/projects/web/known-failing", headers: {} } as never, env });
  };

  for (const [name, role, grant, may] of CASES) {
    it(`${name}: ${may ? "may" : "may not"} maintain`, async () => {
      const counter = { reads: 0 };
      // The route's read gate lets a person with a grant read; the maintain check is the service's own `mayMaintain`.
      if (role !== undefined && (role !== "member" || grant !== undefined)) {
        await run(role, grant, counter);
        counter.reads = 0;
        expect(await captured[0]!.mayMaintain(principal, "web")).toBe(may);
        expect(counter.reads).toBe(role === "member" ? 1 : 0);
      }
    });
  }

  it("answers 404 to a member with no grant, and to a person with no company role; a developer grant may read", async () => {
    await expect(run("member", undefined, { reads: 0 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(run(undefined, "ADMIN", { reads: 0 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await run("member", "DEVELOPER", { reads: 0 })).statusCode).toBe(200);
    expect((await run("owner", undefined, { reads: 0 })).statusCode).toBe(200);
  });
});
