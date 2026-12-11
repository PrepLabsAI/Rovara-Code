// A request that finds the script-token switch off revokes every token of the company, so switching back on never revives one made before.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { scriptTokenKey, type AuditSink, type OrgId, type Principal } from "@agentx/contracts";
import { authenticateScriptToken } from "../../packages/broker/src/core/script-tokens/authenticate.js";
import { createScriptToken } from "../../packages/broker/src/core/script-tokens/store.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const COMPANY = "org_switchoff000000001" as OrgId;
const principal: Principal = { companyId: COMPANY, personId: "person-owner", displayName: "Owner", roles: ["admin"], provider: "hosted" };

describe("script tokens when the switch is found off", () => {
  it("refuses, revokes the token, and the token stays dead after the switch is turned back on", async () => {
    const store = new MemoryDocumentStore();
    const audit = { stage: () => [], record: async () => undefined } as unknown as AuditSink;
    let on = true;
    const deps = { store, audit, now: () => Date.parse("2026-12-11T12:00:00.000Z"), companyId: COMPANY, enabled: () => on, identity: { getPrincipal: async () => principal } };
    const made = await createScriptToken(deps,
      { developerId: developerIdOf(principal), personId: principal.personId, orgId: COMPANY, orgRole: "admin" },
      { requestId: randomUUID(), name: "tool", projects: ["payments"], permissions: ["read"] }, async () => undefined);
    const call = () => authenticateScriptToken(deps, { method: "GET", path: "/v1/dev/tasks?project=payments", headers: { authorization: `Bearer ${made.secret}` } });

    expect((await call()).listProject).toBe("payments");
    on = false;
    await expect(call()).rejects.toMatchObject({ code: "AUTH_REQUIRED", message: "Script tokens are turned off here." });
    expect((await store.get(scriptTokenKey(COMPANY, made.token.tokenId)))?.["revokedAt"]).toBeDefined();
    on = true;
    await expect(call()).rejects.toMatchObject({ code: "AUTH_REQUIRED", message: "This script token was revoked." });
  });

  it("still refuses when the revoke itself fails", async () => {
    const broken = { query: async () => { throw new Error("store down"); } } as unknown as MemoryDocumentStore;
    const deps = { store: broken, audit: { stage: () => [], record: async () => undefined } as unknown as AuditSink, now: () => 0, companyId: COMPANY, enabled: () => false, identity: { getPrincipal: async () => principal } };
    await expect(authenticateScriptToken(deps, { method: "GET", path: "/v1/dev/tasks", headers: {} })).rejects.toMatchObject({ code: "AUTH_REQUIRED", message: "Script tokens are turned off here." });
  });
});
