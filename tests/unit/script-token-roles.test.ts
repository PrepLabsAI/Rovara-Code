// Who may make, list and revoke API keys (script tokens), run on the real store: a company owner or admin makes keys, sees every key of the company and revokes anyone's; a member sees and revokes only their own.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuditSink, OrgId, OrgRole } from "@agentx/contracts";
import { createScriptToken, listScriptTokens, revokeScriptToken } from "../../packages/broker/src/core/script-tokens/store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const COMPANY = "org_keyrolestest00000001" as OrgId;
const hex = (seed: string): string => seed.repeat(64).slice(0, 64);
const caller = (seed: string, orgRole: OrgRole) => ({ developerId: hex(seed), personId: `person-${seed}`, orgId: COMPANY, orgRole });
const world = () => {
  const store = new MemoryDocumentStore();
  const audit = { stage: () => [], record: async () => undefined } as unknown as AuditSink;
  const deps = { store, audit, now: () => Date.parse("2026-11-29T12:00:00.000Z") };
  const make = async (who: ReturnType<typeof caller>) => (await createScriptToken(deps, who, { requestId: randomUUID(), name: "tool", projects: ["payments"], permissions: ["read"] }, async () => undefined)).token.tokenId;
  return { deps, make };
};

describe("API keys by company role", () => {
  it("lets a company owner or admin make a key, and refuses a member", async () => {
    const { deps, make } = world();
    await expect(make(caller("a", "owner"))).resolves.toMatch(/^stk_/u);
    await expect(make(caller("b", "admin"))).resolves.toMatch(/^stk_/u);
    await expect(createScriptToken(deps, caller("c", "member"), { requestId: randomUUID(), name: "t", projects: ["payments"], permissions: ["read"] }, async () => undefined)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("shows an owner or admin every key of the company and a member only their own", async () => {
    const { deps, make } = world();
    const ownerKey = await make(caller("a", "owner"));
    const adminKey = await make(caller("b", "admin"));
    const names = async () => undefined;
    expect((await listScriptTokens(deps, caller("b", "admin"), names)).map((view) => view.tokenId).sort()).toEqual([ownerKey, adminKey].sort());
    expect((await listScriptTokens(deps, caller("a", "owner"), names)).map((view) => view.tokenId).sort()).toEqual([ownerKey, adminKey].sort());
    // The same person after a demotion to member: only their own key, not the owner's.
    expect((await listScriptTokens(deps, caller("b", "member"), names)).map((view) => view.tokenId)).toEqual([adminKey]);
    expect(await listScriptTokens(deps, caller("c", "member"), names)).toEqual([]);
  });

  it("lets an owner or admin revoke anyone's key and a member revoke only their own", async () => {
    const { deps, make } = world();
    const ownerKey = await make(caller("a", "owner"));
    const adminKey = await make(caller("b", "admin"));
    await expect(revokeScriptToken(deps, caller("c", "member"), ownerKey)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(revokeScriptToken(deps, caller("b", "member"), ownerKey)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await revokeScriptToken(deps, caller("b", "member"), adminKey)).status).toBe("revoked");
    expect((await revokeScriptToken(deps, caller("b", "admin"), ownerKey)).status).toBe("revoked");
  });
});
