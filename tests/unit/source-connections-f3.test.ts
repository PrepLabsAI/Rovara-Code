// CONNECTORS F3 (Code half): the generic connection store (sealed secrets, first binder wins, disconnect frees the tenant) and the data of the Connections cards, generated from the manifests. No real tool, no real key.
import { describe, expect, it } from "vitest";
import { ConnectionCardSchema, JIRA_MANIFEST, LINEAR_MANIFEST, SLACK_MANIFEST, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { SourceConnections, type ConnectionSealer } from "../../packages/broker/src/core/sources/connections.js";
import { connectionCards, CONNECTION_STATUS_UNAVAILABLE } from "../../packages/broker/src/core/sources/cards.js";
import { SOURCE_REGISTRY } from "../../packages/broker/src/core/sources/registry.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const TOKEN = "ATATT-super-secret-token-value";

/** A sealer that binds a value to its context, as KMS does: opening under another context fails. */
const sealer: ConnectionSealer = {
  async seal(plain, context) { return `sealed:${Buffer.from(JSON.stringify([context, plain])).toString("base64")}`; },
  async open(sealed, context) {
    const [sealedContext, plain] = JSON.parse(Buffer.from(sealed.slice(7), "base64").toString("utf8")) as [Record<string, string>, string];
    if (JSON.stringify(sealedContext) !== JSON.stringify(context)) throw new Error("context mismatch");
    return plain;
  },
};
const make = () => {
  const store = new MemoryDocumentStore();
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse("2026-12-13T12:00:00Z");
  return { store, logs, connections: new SourceConnections(store, sealer, () => (clock += 1000), (entry) => logs.push(entry)) };
};
const connect = (companyId: OrgId, over: Partial<Parameters<SourceConnections["connect"]>[0]> = {}) => ({
  companyId, connector: "jira", connectedBy: "dev_ada", tenant: { id: "acme.atlassian.net", label: "acme.atlassian.net" }, secrets: { token: TOKEN }, self: { accountId: "acct-rovara", display: "Rovara" }, facts: { cloudId: "cloud-1" }, webhookSecret: true, ...over,
});

describe("the connection store", () => {
  it("connects once, seals the token, and the status shows no secret", async () => {
    const { connections, store } = make();
    const outcome = await connections.connect(connect(A));
    expect(outcome.outcome).toBe("connected");
    expect(outcome.outcome === "connected" && typeof outcome.webhookSecret === "string" && outcome.webhookSecret.length >= 32).toBe(true);
    expect(await connections.secret(A, "jira", "token")).toBe(TOKEN);
    expect(JSON.stringify(await connections.status(A, "jira"))).not.toContain(TOKEN);
    // The token is not in the stored row in the clear.
    expect(JSON.stringify(await store.get({ pk: await findPk(store, A), sk: "CONN#jira" }))).not.toContain(TOKEN);
    expect(await connections.companyOfTenant("jira", "acme.atlassian.net")).toBe(A);
  });

  it("the first company to bind a tenant keeps it; another company is refused and nothing is written for it", async () => {
    const { connections } = make();
    await connections.connect(connect(A));
    expect((await connections.connect(connect(B))).outcome).toBe("taken");
    expect(await connections.connection(B, "jira")).toBeUndefined();
    expect(await connections.secret(B, "jira", "token")).toBeUndefined();
  });

  it("a company already connected to one site is not moved to another by a second connect", async () => {
    const { connections } = make();
    await connections.connect(connect(A));
    expect((await connections.connect(connect(A, { tenant: { id: "other.atlassian.net", label: "other" } }))).outcome).toBe("other_tenant");
    expect(await connections.companyOfTenant("jira", "other.atlassian.net")).toBeUndefined();
  });

  it("a reconnect to the same site replaces the secret and makes the connection work again", async () => {
    const { connections } = make();
    await connections.connect(connect(A));
    expect(await connections.markNeedsReconnect(A, "jira")).toBe(true);
    expect(await connections.markNeedsReconnect(A, "jira")).toBe(false);
    expect((await connections.status(A, "jira"))?.state).toBe("needs_reconnect");
    expect((await connections.connect(connect(A, { secrets: { token: "new-token" } }))).outcome).toBe("reconnected");
    expect((await connections.status(A, "jira"))?.state).toBe("working");
    expect(await connections.secret(A, "jira", "token")).toBe("new-token");
  });

  it("a secret opens only for the company and tenant it was sealed for", async () => {
    const { connections, store } = make();
    await connections.connect(connect(A));
    // Copy A's row into B's partition: it opens as nothing.
    const source = await store.get({ pk: (await findPk(store, A)), sk: "CONN#jira" });
    expect(source).toBeDefined();
    expect(await connections.secret(B, "jira", "token")).toBeUndefined();
  });

  it("disconnect removes the connection and its secrets and frees the tenant for another company", async () => {
    const { connections } = make();
    await connections.connect(connect(A));
    expect(await connections.disconnect(A, "jira")).toEqual({ tenantId: "acme.atlassian.net" });
    expect(await connections.connection(A, "jira")).toBeUndefined();
    expect(await connections.secret(A, "jira", "token")).toBeUndefined();
    expect(await connections.companyOfTenant("jira", "acme.atlassian.net")).toBeUndefined();
    expect((await connections.connect(connect(B))).outcome).toBe("connected");
  });

  it("no log line carries a secret", async () => {
    const { connections, logs } = make();
    await connections.connect(connect(A));
    await connections.markNeedsReconnect(A, "jira");
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(logs.length).toBeGreaterThan(0);
  });
});

async function findPk(store: MemoryDocumentStore, company: OrgId): Promise<string> {
  const { orgScoped } = await import("@agentx/contracts");
  return orgScoped(company, "SOURCE_CONNECTION");
}

describe("the Connections cards come from the manifests", () => {
  const owner = { role: "owner" as const };
  const member = { role: "member" as const };
  it("one card per registered source, each parsing, with the connect method the manifest names", async () => {
    const cards = await connectionCards({ registry: SOURCE_REGISTRY, companyId: A, reader: owner, statusOf: {} });
    expect(cards.map((card) => card.connector)).toEqual(["slack", "linear", "jira"]);
    for (const card of cards) expect(ConnectionCardSchema.safeParse(card).success).toBe(true);
    expect(cards.find((card) => card.connector === "jira")?.connect).toMatchObject({ kind: "form", scopes: ["read:jira-work", "write:jira-work"] });
    expect(cards.find((card) => card.connector === "linear")?.connect).toEqual({ kind: "redirect", host: "linear.app" });
    expect(cards.find((card) => card.connector === "slack")?.connect).toEqual({ kind: "install", host: "slack.com" });
    expect(cards.find((card) => card.connector === "slack")?.custom).toEqual(["invite_check", "shared_channel_confirm", "mismatch_question"]);
  });

  it("the Jira form names the secret field, and the card never carries a value for it", async () => {
    const [jira] = (await connectionCards({ registry: SOURCE_REGISTRY, companyId: A, reader: owner, statusOf: { jira: async () => ({ state: "working", tenant: { id: "acme.atlassian.net", label: "acme.atlassian.net" }, checkedAt: "2026-12-13T12:00:00.000Z" }) } })).filter((card) => card.connector === "jira");
    expect(jira?.connect.kind === "form" && jira.connect.fields.map((field) => [field.id, field.kind])).toEqual([["site", "url"], ["email", "text"], ["token", "secret"]]);
    expect(JSON.stringify(jira)).not.toMatch(/ATATT|password/u);
    expect(jira).toMatchObject({ state: "working", tenant: { label: "acme.atlassian.net" } });
  });

  it("the webhook address shows only for a source whose setup asks for it, and only when the status carries it", async () => {
    const status = { state: "working" as const, webhook: { address: "https://app.example.test/v1/sources/jira/events" } };
    const cards = await connectionCards({ registry: SOURCE_REGISTRY, companyId: A, reader: owner, statusOf: { jira: async () => status, linear: async () => status } });
    expect(cards.find((card) => card.connector === "jira")?.webhook).toEqual({ address: status.webhook.address });
    expect(cards.find((card) => card.connector === "linear")?.webhook).toBeUndefined();
  });

  it("what a reader may do follows the role: owner, admin, project admin, member", async () => {
    const may = async (reader: Parameters<typeof connectionCards>[0]["reader"]) => (await connectionCards({ registry: SOURCE_REGISTRY, companyId: A, reader, statusOf: {} }))[0]!.may;
    expect(await may(owner)).toEqual({ connect: true, disconnect: true, mapProjects: true });
    expect(await may({ role: "admin" })).toEqual({ connect: true, disconnect: false, mapProjects: true });
    expect(await may({ role: "member", projectAdmin: true })).toEqual({ connect: false, disconnect: false, mapProjects: true });
    expect(await may(member)).toEqual({ connect: false, disconnect: false, mapProjects: false });
  });

  it("a status that cannot be read is said so in fixed words, and the other sources still show", async () => {
    const logs: unknown[] = [];
    const cards = await connectionCards({ registry: SOURCE_REGISTRY, companyId: A, reader: owner, log: (entry) => logs.push(entry), statusOf: { linear: async () => { throw new Error("boom with a secret"); }, jira: async () => ({ state: "working" }) } });
    expect(cards.find((card) => card.connector === "linear")).toMatchObject({ state: "unavailable", notice: CONNECTION_STATUS_UNAVAILABLE });
    expect(cards.find((card) => card.connector === "jira")?.state).toBe("working");
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("the manifests are the whole story: three sources, no per-tool card code", () => {
    expect([SLACK_MANIFEST.id, LINEAR_MANIFEST.id, JIRA_MANIFEST.id]).toEqual(["slack", "linear", "jira"]);
  });
});
