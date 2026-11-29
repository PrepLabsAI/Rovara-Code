import { afterEach, describe, expect, it, vi } from "vitest";
import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { signInClientKey, type ClientScope } from "@agentx/contracts";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { machineUseKey, testEnvMachineChoiceKey } from "../../packages/broker/src/core/test-env/machine-size.js";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";
import { wireDocumentClient } from "../support/wire-document-client.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const NOW = Date.parse(TIME);
const PAGE = "Changing the machine size needs the Rovara web page";
const ROLE = "Only a company owner or admin, or this project's administrator, may choose a machine size";
afterEach(() => { vi.restoreAllMocks(); });

function world() {
  const h = companyRouteHarness();
  // The production port uses native Dynamo commands; translate their wire attributes into the document SDK double.
  h.deps.documentClient = wireDocumentClient(h.db) as typeof h.deps.documentClient;
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  const membership = (companyId = A, role = "admin", revoked = false) => h.db.set({ pk: `COMPANY_MEMBER#${PERSON}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: PERSON, companyId, role, joinedAt: TIME, ...(revoked ? { revokedAt: TIME } : {}) });
  // DEC 254zzz80: a named company's grant lives in its own partition (`partition`); `companyId` is the company the row itself names (drift when it differs).
  const grant = (role = "developer", companyId: string | undefined = A, project = "pa", partition = A) => h.db.set({ pk: `ORG#${partition}#MEMBER#${PERSON}`, sk: `PROJECT#${project}`, projectName: project, role, ...(companyId === undefined ? {} : { companyId }) });
  h.project(A, "none", "pa"); h.project(B, "none", "pb"); grant(); grant("developer", B, "pb", B); membership();
  const client = (kind: "page" | "tool" | "cli" | "scoped" = "page", scopes: ClientScope[] = ["tasks:read"]) => {
    const id = kind === "cli" ? "agentx-cli" : "cloud-page";
    h.claims["azp"] = id; h.claims["scope"] = scopes.join(" ");
    h.db.set({ pk: "SESSION#session", sk: "META", developerId: PERSON, amr: "slack", ...(kind === "cli" ? {} : { clientId: id }), startedAt: TIME, endsAt: NOW / 1000 + 3600 });
    if (kind !== "cli") h.db.set({ ...signInClientKey(id), entityType: "SIGN_IN_CLIENT", clientId: id, installLevel: true, name: "Cloud", audience: "cloud-app", redirectUris: [], loopback: false, secretHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: TIME, updatedBy: "operator", ...(kind === "scoped" ? { scopes } : { fullAccess: true }), ...(kind === "page" ? { webApp: true } : {}) });
    return `Bearer e30.${Buffer.from(JSON.stringify({ azp: id })).toString("base64url")}.sig`;
  };
  let authorization = client();
  const call = (method = "POST", rowId: unknown = "x86_64-4-16", project = "pa") => h.read(`/v1/dev/projects/${project}/machine-size`, { method, headers: { authorization }, body: JSON.stringify(rowId === undefined ? {} : { rowId }) });
  const stored = () => JSON.stringify(h.db.find(() => true));
  const refused = async (code: string, message: string, rowId: unknown = "x86_64-4-16", project = "pa", statusCode = 403) => {
    const before = stored(); const r = await call("POST", rowId, project);
    expect(r.statusCode).toBe(statusCode); expect(JSON.parse(r.body)).toMatchObject({ error: { code, message } }); expect(stored()).toBe(before);
  };
  const choice = (orgId: string, rowId: string) => h.db.set({ ...testEnvMachineChoiceKey(orgId, "pa"), orgId, project: "pa", entityType: "TEST_ENV_MACHINE_CHOICE", rowId });
  const run = (orgId: string, peakMemoryMiB: number, at: string, rowId = "x86_64-4-16") => h.db.set({ ...machineUseKey(orgId, "pa", at, `op-${at}`), entityType: "TEST_ENV_MACHINE_USE", orgId, project: "pa", operationId: `op-${at}`, rowId, use: { peakMemoryMiB, wallMs: 120000 } });
  return { ...h, membership, grant, call, refused, choice, run, stored, client: (...args: Parameters<typeof client>) => { authorization = client(...args); } };
}

describe("hosted machine-size dispatcher", () => {
  it("shows what Rovara would pick from A's runs, A's choice and the reason in words; B cannot read A's project", async () => {
    const w = world(); w.membership(A, "member");
    w.choice(A, "x86_64-2-8"); w.choice(B, "x86_64-8-32");
    for (const at of ["2026-11-29T01:00:00.000Z", "2026-11-29T02:00:00.000Z", "2026-11-29T03:00:00.000Z"]) { w.run(A, 18000, at); w.run(B, 100, at); }
    const read = JSON.parse((await w.call("GET")).body) as { pick: { size: string; reason: { code: string }; reasonWords: string }; suggestedSize: string; currentSize: string; measuredRuns: number };
    expect(read).toMatchObject({ measuredRuns: 3, suggestedSize: "x86_64-8-32", currentSize: "x86_64-2-8", pick: { size: "x86_64-2-8", reason: { code: "admin_override" } } });
    expect(read.pick.reasonWords).toContain("A project admin chose this size");
    w.membership(B, "member"); expect(await w.call("GET")).toMatchObject({ statusCode: 404 });
  });
  it("with no choice the pick is the measured one, and says so", async () => {
    const w = world(); w.membership(A, "member");
    expect(JSON.parse((await w.call("GET")).body)).toMatchObject({ currentSize: null, pick: { size: "x86_64-4-16", reason: { code: "unmeasured_default" } } });
    for (const at of ["2026-11-29T01:00:00.000Z", "2026-11-29T02:00:00.000Z", "2026-11-29T03:00:00.000Z"]) w.run(A, 18000, at);
    expect(JSON.parse((await w.call("GET")).body)).toMatchObject({ currentSize: null, pick: { size: "x86_64-8-32", reason: { code: "measured_memory" } } });
  });
  it.each(["pb", "missing"])("refuses a foreign or unknown project %s", async (project) => { const w = world(); await w.refused("NOT_FOUND", "project not found", "arm64-4-16", project, 404); });
  it.each([B, "legacy"])("refuses a foreign or legacy administrator grant %s", async (company) => {
    // B: an administrator grant in company B's own partition; the person's own (company A) grant stays a developer one.
    const w = world(); w.membership(A, "member"); if (company === B) w.grant("administrator", B, "pa", B);
    // A legacy grant row is never a named company's grant (DEC 254zzz80: no dual read): the own-partition row stays a developer one.
    if (company === "legacy") { w.grant("developer"); w.db.set({ pk: `MEMBER#${PERSON}`, sk: "PROJECT#pa", projectName: "pa", role: "administrator", companyId: A }); }
    await w.refused("FORBIDDEN", ROLE);
  });
  it("refuses a revoked membership", async () => { const w = world(); w.membership(A, "owner", true); const before = w.stored(); expect(await w.call()).toMatchObject({ statusCode: 401 }); expect(w.stored()).toBe(before); });
  it.each(["x86-16-64", "arm64-4-16", "arm64-64-256", "arm64-12-48", "x86_64-64-256", 12, null, "x".repeat(10240)])("refuses invalid size %# with fixed words", async (rowId) => { const w = world(); await w.refused("CONFIG_INVALID", "Choose one of the listed machine sizes", rowId, "pa", 400); });
  it.each(["x86_64-16-64", "x86_64-32-128"])("accepts the big size %s as an override and lists the five x86 sizes with their cost words", async (rowId) => {
    const w = world(); const r = await w.call("POST", rowId); expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { currentSize: string; choices: Array<{ id: string; costNote?: string }> };
    expect(body.currentSize).toBe(rowId); expect(body.choices).toHaveLength(5); for (const choice of body.choices) expect(typeof choice.costNote).toBe("string");
  });
  // Batch 14 (rule F): a scoped client is refused by the shared scope check, whose words name what is missing (tests/contract/named-scopes.test.ts pins them for every route).
  it.each(["tasks:read", "profile:name"] as const)("refuses scoped client %s", async (scope) => { const w = world(); w.client("scoped", [scope]); await w.refused("FORBIDDEN", "Cloud needs full access for POST /v1/dev/projects/{project}/machine-size, which is off for it; an administrator can turn it on"); });
  it.each(["tool", "cli"] as const)("refuses non-page client %s", async (kind) => { const w = world(); w.client(kind); await w.refused("FORBIDDEN", PAGE); });
  it.each(["none", "leftover"])("DEC 254zzz73: the web page changes the size with %s step-up claim", async (kind) => { const w = world(); if (kind === "leftover") { w.claims["step_up_at"] = 1; w.claims["step_up_amr"] = "slack"; } const r = await w.call(); expect(r.statusCode).toBe(200); expect(JSON.parse(r.body)).toMatchObject({ currentSize: "x86_64-4-16" }); });
  it.each(["owner", "admin", "project"])("allows %s", async (role) => { const w = world(); w.membership(A, role === "project" ? "member" : role); if (role === "project") w.grant("administrator"); const r = await w.call(); expect(r.statusCode).toBe(200); expect(JSON.parse(r.body)).toMatchObject({ currentSize: "x86_64-4-16" }); });
  it("wraps an unexpected storage error in fixed words", async () => { const w = world(); const original = w.deps.documentClient.send.bind(w.deps.documentClient); w.deps.documentClient = { send: async (command) => { if (command instanceof PutItemCommand) throw new Error("CANARY"); return original(command); } }; const r = await w.call(); expect(r.statusCode).toBe(503); expect(r.body).not.toContain("CANARY"); });
  it("requires tasks:read for GET", async () => { const w = world(); w.client("scoped", ["profile:name"]); expect(await w.call("GET")).toMatchObject({ statusCode: 403 }); });
});
