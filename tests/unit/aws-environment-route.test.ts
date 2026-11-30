// ENVREC through the real developer route (nothing stubbed but the table): who may read and who may save a repository's Environment, that another company's project does not exist for a person, that a client without full access
// is refused, and that a save leaves exactly one audit record in the same transaction (and a refused or stale one leaves none).
import { describe, expect, it } from "vitest";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { GetItemCommand, PutItemCommand, QueryCommand as RawQueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { fromWire, fromWireItem, toWireItem } from "@rovara/aws-adapters";
import { projectMetaKey, signInClientKey, type ClientScope, type StoredDocument } from "@agentx/contracts";
import { companyMembershipFromDynamo } from "../../packages/broker/src/aws/company-check.js";
import { companyProjectRow } from "../support/company-layout-projects.js";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const NOW = Date.parse(TIME);
const SAVE = { expectedRevision: 0, install: [{ text: "npm ci" }], checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test" }] };

function world() {
  const h = companyRouteHarness();
  // The production store speaks native DynamoDB commands; translate them into the document SDK double (a transaction too).
  h.deps.documentClient = { send: async (command: unknown) => {
    if (command instanceof GetItemCommand) {
      const r = await h.db.send(new GetCommand({ ...command.input, Key: fromWireItem(command.input.Key!) })) as { Item?: StoredDocument };
      return { ...(r.Item === undefined ? {} : { Item: toWireItem(r.Item) }) };
    }
    if (command instanceof PutItemCommand) return h.db.send(new PutCommand({ ...command.input, Item: fromWireItem(command.input.Item!) }));
    if (command instanceof RawQueryCommand) {
      const values = command.input.ExpressionAttributeValues!;
      const r = await h.db.send(new QueryCommand({ TableName: command.input.TableName, ConsistentRead: command.input.ConsistentRead, ScanIndexForward: command.input.ScanIndexForward, Limit: command.input.Limit,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": fromWire(values[":v0"]!), ":prefix": fromWire(values[":v1"]!) } })) as { Items?: StoredDocument[] };
      return { ...r, Items: r.Items?.map(toWireItem) };
    }
    if (command instanceof TransactWriteItemsCommand) {
      const wire = (part: Record<string, unknown> | undefined) => part === undefined ? undefined : { ...part, ...(part["Item"] === undefined ? {} : { Item: fromWireItem(part["Item"] as never) }), ...(part["Key"] === undefined ? {} : { Key: fromWireItem(part["Key"] as never) }), ...(part["ExpressionAttributeValues"] === undefined ? {} : { ExpressionAttributeValues: Object.fromEntries(Object.entries(part["ExpressionAttributeValues"] as Record<string, never>).map(([name, value]) => [name, fromWire(value)])) }) };
      const TransactItems = (command.input.TransactItems ?? []).map((item) => ({ ...(item.Put === undefined ? {} : { Put: wire(item.Put as never) }), ...(item.Update === undefined ? {} : { Update: wire(item.Update as never) }), ...(item.ConditionCheck === undefined ? {} : { ConditionCheck: wire(item.ConditionCheck as never) }) }));
      return h.db.send(new TransactWriteCommand({ TransactItems: TransactItems as never }));
    }
    return h.db.send(command as GetCommand);
  } };
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  const membership = (companyId = A, role = "member") => h.db.set({ pk: `COMPANY_MEMBER#${PERSON}`, sk: "COMPANY", entityType: "COMPANY_MEMBERSHIP", personId: PERSON, companyId, role, joinedAt: TIME });
  const grant = (role = "developer", project = "pa", partition = A) => h.db.set({ pk: `ORG#${partition}#MEMBER#${PERSON}`, sk: `PROJECT#${project}`, projectName: project, role, companyId: partition });
  h.project(A, "none", "pa"); h.project(B, "none", "pb");
  h.db.set(companyProjectRow(A, "pa", 1, { repositories: [{ name: "demo", url: "https://github.com/acme/demo.git" }] }));
  h.db.set({ ...projectMetaKey(A, "pa"), entityType: "PROJECT_META", companyId: A, project: "pa", incarnationRevision: 1, status: "active" });
  const client = (kind: "page" | "scoped" = "page", scopes: ClientScope[] = ["tasks:read"]) => {
    const id = "cloud-page";
    h.claims["azp"] = id; h.claims["scope"] = scopes.join(" ");
    h.db.set({ pk: "SESSION#session", sk: "META", developerId: PERSON, amr: "slack", clientId: id, startedAt: TIME, endsAt: NOW / 1000 + 3600 });
    h.db.set({ ...signInClientKey(id), entityType: "SIGN_IN_CLIENT", clientId: id, installLevel: true, name: "Cloud", audience: "cloud-app", redirectUris: [], loopback: false, secretHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: TIME, updatedBy: "operator", ...(kind === "scoped" ? { scopes } : { fullAccess: true, webApp: true }) });
    return `Bearer e30.${Buffer.from(JSON.stringify({ azp: id })).toString("base64url")}.sig`;
  };
  let authorization = client();
  const get = (project = "pa") => h.read(`/v1/dev/projects/${project}/environment`, { headers: { authorization } });
  const put = (body: unknown = SAVE, project = "pa", repo = "demo") => h.read(`/v1/dev/projects/${project}/environment/${repo}`, { method: "PUT", headers: { authorization }, body: JSON.stringify(body) });
  const history = (project = "pa", repo = "demo") => h.read(`/v1/dev/projects/${project}/environment/${repo}/revisions`, { headers: { authorization } });
  const restore = (body: unknown, project = "pa", repo = "demo") => h.read(`/v1/dev/projects/${project}/environment/${repo}/restore`, { method: "POST", headers: { authorization }, body: JSON.stringify(body) });
  const audits = () => h.db.find((row) => JSON.stringify(row).includes("environment.saved")).length;
  return { ...h, membership, grant, get, put, history, restore, audits, scoped: () => { authorization = client("scoped"); } };
}
const code = (response: { body: string }) => (JSON.parse(response.body) as { error?: { code: string } }).error?.code;

describe("the Environment through the developer route", () => {
  it("a plain member reads it and may not save; nothing is saved and no audit record is written", async () => {
    const w = world(); w.membership(A, "member"); w.grant("developer");
    const first = await w.get();
    expect(first.statusCode, first.body).toBe(200);
    const refused = await w.put();
    expect([refused.statusCode, code(refused)]).toEqual([403, "FORBIDDEN"]);
    expect(JSON.parse((await w.get()).body)).toMatchObject({ repos: [{ repo: "demo", state: "not_set_up" }] });
    expect(w.audits()).toBe(0);
  });

  it.each([["the project's administrator", "member", "administrator"], ["a company admin", "admin", "developer"], ["a company owner", "owner", "developer"]])("%s saves; the answer and the next read agree, one audit record is written, and a second save from the same revision is stale and writes none", async (_who, role, grantRole) => {
    const w = world(); w.membership(A, role); w.grant(grantRole);
    const saved = await w.put();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(JSON.parse(saved.body)).toMatchObject({ repo: "demo", revision: 1 });
    expect(JSON.parse((await w.get()).body)).toMatchObject({ repos: [{ repo: "demo", state: "set_up", current: { revision: 1, install: [{ text: "npm ci", source: { kind: "person" } }] } }] });
    expect(w.audits()).toBe(1);
    const stale = await w.put();
    expect([stale.statusCode, code(stale)]).toEqual([409, "CHANGE_STALE"]);
    expect(w.audits()).toBe(1);
  });

  it("another company's person finds no such project, to read or to save; so does a project that is not there", async () => {
    const w = world(); w.membership(B, "owner");
    for (const response of [await w.get(), await w.put(), await w.get("missing")]) expect(response.statusCode).toBe(404);
    expect(w.audits()).toBe(0);
  });

  it("a client without full access is refused both routes", async () => {
    const w = world(); w.membership(A, "owner"); w.grant("administrator"); w.scoped();
    expect((await w.get()).statusCode).toBe(403);
    expect((await w.put()).statusCode).toBe(403);
    expect(w.audits()).toBe(0);
  });

  // SAVE: how the repository stands, its history, and putting an earlier revision back.
  it("the read says how each repository stands in fixed words and gives the project's line: nothing saved is `not_ready`, a person's save is `works_with_limits` (nobody proved it)", async () => {
    const w = world(); w.membership(A, "owner"); w.grant("administrator");
    expect(JSON.parse((await w.get()).body)).toMatchObject({ repos: [{ repo: "demo", readiness: { key: "not_ready" } }], summary: { ready: 0, total: 1, headline: "0 of 1 repository is ready." } });
    await w.put();
    expect(JSON.parse((await w.get()).body)).toMatchObject({ repos: [{ repo: "demo", readiness: { key: "works_with_limits", words: "Works with limits" } }], summary: { ready: 0, total: 1 } });
  });

  it("any member reads the history; the administrator puts an earlier revision back as a new one, audited once; a plain member may not", async () => {
    const w = world(); w.membership(A, "member"); w.grant("developer");
    expect((await w.history()).statusCode).toBe(200);
    expect(JSON.parse((await w.history()).body)).toMatchObject({ repo: "demo", current: 0, revisions: [] });
    const admin = world(); admin.membership(A, "owner"); admin.grant("administrator");
    await admin.put();
    await admin.put({ expectedRevision: 1, install: [{ text: "pnpm i" }], checks: [] });
    const refusedFor = await w.restore({ revision: 1, expectedRevision: 2 });
    expect([refusedFor.statusCode, code(refusedFor)]).toEqual([403, "FORBIDDEN"]);
    const restored = await admin.restore({ revision: 1, expectedRevision: 2 });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(JSON.parse(restored.body)).toMatchObject({ repo: "demo", revision: 3 });
    expect(JSON.parse((await admin.history()).body)).toMatchObject({ current: 3, revisions: [{ revision: 3, restoredFrom: 1 }, { revision: 2 }, { revision: 1 }] });
    expect(JSON.parse((await admin.get()).body)).toMatchObject({ repos: [{ current: { revision: 3, install: [{ text: "npm ci" }], checks: [{ text: "npm test" }] } }] });
    expect(admin.audits()).toBe(3);
  });

  it("an install-only edit keeps the checks it did not send (a save keeps what it is not told)", async () => {
    const w = world(); w.membership(A, "owner"); w.grant("administrator");
    await w.put();
    await w.put({ expectedRevision: 1, install: [{ text: "npm ci" }, { text: "npm run build" }] });
    expect(JSON.parse((await w.get()).body)).toMatchObject({ repos: [{ current: { revision: 2, install: [{ text: "npm ci" }, { text: "npm run build" }], checks: [{ id: "unit", text: "npm test", kind: "test" }] } }] });
  });

  it("another company's person finds no history and cannot restore", async () => {
    const w = world(); w.membership(B, "owner");
    expect((await w.history()).statusCode).toBe(404);
    expect((await w.restore({ revision: 1, expectedRevision: 2 })).statusCode).toBe(404);
  });
});
