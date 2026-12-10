// Pre-review addition (PR 2046): the audit sink keeps ONE record per `eventId` (the other core-host routes put the person and a digest of the change in the id for exactly this: a replay is deduped, another act is not).
// The route's id is `${action}:${company}:${project}:${requestId}`, so a second admin (or the same one) reusing a requestId for a different recipe would save the change with NO record of its own. EXPECTED TO FAIL until the id names the person and the recipe digest.
import { describe, expect, it } from "vitest";
import type { AuditEvent, ProjectDefinition } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { routeProjectBrowserEvidence } from "../../packages/broker/src/core-host/project-browser-evidence-routes.js";
import { COMPANY_A } from "../support/wiki-build-fixtures.js";

const PATH = "/v1/app/projects/payments/browser-evidence";
const definition = { name: "payments", revision: 1, repositories: [{ name: "web", url: "https://examplehost.test/acme/web", path: "repo/web", defaultBranch: "main", credentialRef: "host-app" }], setup: [], readiness: [], orchestratorInstructions: "Delegate." } as unknown as ProjectDefinition;
const RECIPE = { startCommand: "npm run dev", port: 3000, routes: [{ path: "/pricing", files: ["src/pricing/**"] }] };

describe("two different changes under one requestId are two audit records", () => {
  it("a deduping sink (one record per eventId, as the deployed one is) holds a record for each applied change", async () => {
    const store = new MemoryDocumentStore();
    const kept = new Map<string, AuditEvent>();
    const audit = { record: async (event: AuditEvent) => { if (!kept.has(event.eventId)) kept.set(event.eventId, event); } };
    const as = (personId: string) => ({ personId, provider: "oidc", companyId: COMPANY_A }) as never;
    const put = (personId: string, expectedVersion: number, recipe: unknown) => routeProjectBrowserEvidence({
      flow: { store, projects: { latest: async () => ({ definition }), revision: async () => undefined } }, principal: as(personId), companyId: COMPANY_A, role: "admin",
      members: { companyRole: () => "admin", projectGrant: () => undefined }, path: PATH, audit, now: () => Date.parse("2026-12-10T12:00:00.000Z"),
      request: { method: "PUT", path: PATH, headers: {}, body: JSON.stringify({ requestId: "change-0007", expectedVersion, recipe }) },
    });
    expect((await put("p-admin-one", 0, RECIPE)).statusCode).toBe(200);
    expect((await put("p-admin-two", 1, { ...RECIPE, port: 4000 })).statusCode).toBe(200);
    expect([...kept.values()].map((event) => event.actor.id).sort()).toEqual(["p-admin-one", "p-admin-two"]);
  });
});
