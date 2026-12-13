// CONNECTORS (mount): the company's Connections routes for every source connector (`aws/source-connection-routes.ts`), over a fake Jira and the memory store. Held: any member sees the cards, an owner or admin connects (and the token is checked live, sealed, and
// never returned; the bell's secret is answered once), only an owner disconnects (and the disconnect takes the Jira sources and the Jira links with it), a project mapping is for an owner, an admin or the project's admin, and an admin matches a Jira account to a
// live member (and not to anybody else, and not an account that is another member's).
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { routeSourceConnections, routeSourceConnectionsApp, SOURCE_WORDS, type SourceRoutesContext } from "../../packages/broker/src/aws/source-connection-routes.js";
import { SourceConnections, type ConnectionSealer } from "../../packages/broker/src/core/sources/connections.js";
import { JIRA_WORDS } from "../../packages/broker/src/core/sources/jira-source.js";
import { listIntakeSources } from "../../packages/broker/src/core/intake/sources.js";
import { accountLinkOf, linkMayDecide } from "../../packages/broker/src/core/people/account-links.js";
import { FAKE_EMAIL, FAKE_SITE_HOST, FAKE_TOKEN, fakeJiraCloud } from "../support/fake-jira-cloud.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const sealer: ConnectionSealer = { seal: async (plain, context) => `s:${Buffer.from(JSON.stringify([context, plain])).toString("base64")}`, open: async (sealed, context) => { const [c, p] = JSON.parse(Buffer.from(sealed.slice(2), "base64").toString("utf8")) as [unknown, string]; if (JSON.stringify(c) !== JSON.stringify(context)) throw new Error("context"); return p; } };
const OWNER = "a".repeat(64), ADMIN = "b".repeat(64), MEMBER = "c".repeat(64), PROJECT_ADMIN = "d".repeat(64), OUTSIDER = "e".repeat(64);

function world(roles: Record<string, string>) {
  const jira = fakeJiraCloud();
  const store = new MemoryDocumentStore({ nowSeconds: () => 0 });
  const connections = new SourceConnections(store, sealer, () => NOW);
  const logs: Array<Record<string, unknown>> = [];
  const documentClient = { send: async (command: { input?: { Key?: { pk?: string } } }) => {
    const person = command.input?.Key?.pk?.replace("COMPANY_MEMBER#", "") ?? "";
    const role = roles[person];
    return { Item: role === undefined ? undefined : { entityType: "COMPANY_MEMBERSHIP", personId: person, companyId: person === OUTSIDER ? "org_bbbbbbbbbbbbbbbbbbbb" : A, role, joinedAt: "2026-12-01T00:00:00.000Z" } };
  } };
  const ctx: SourceRoutesContext = {
    documentClient, signInTableName: "signin",
    wiring: { connections, store, fetch: jira.fetch, now: () => NOW, log: (entry) => logs.push(entry), webhookAddress: (id, host) => `https://${host ?? "api.example.test"}/v1/sources/jira/events?c=${id}`, statusOf: {} },
    projectInCompany: async (project) => project === "payments" || project === "billing",
    projectRole: async (project, personId) => (personId === PROJECT_ADMIN && project === "payments" ? "administrator" : personId === MEMBER ? "developer" : undefined),
  };
  const call = (caller: string, method: string, path: string, body?: unknown) => {
    const url = new URL(`https://api.example.test${path}`);
    return routeSourceConnections(ctx, { developerId: caller } as never, A, { method, path, headers: { host: "api.example.test" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) } as never, url);
  };
  const app = (caller: string, method: string, path: string, body?: unknown) => {
    const url = new URL(`https://api.example.test${path}`);
    return routeSourceConnectionsApp(ctx, { developerId: caller } as never, A, { method, path, headers: { host: "api.example.test" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) } as never, url);
  };
  return { jira, store, connections, logs, call, app };
}
const ROLES = { [OWNER]: "owner", [ADMIN]: "admin", [MEMBER]: "member", [PROJECT_ADMIN]: "member", [OUTSIDER]: "owner" };
const CONNECT = { site: FAKE_SITE_HOST, email: FAKE_EMAIL, token: FAKE_TOKEN };
const BASE = "/v1/dev/company/sources";

describe("the cards", () => {
  it("any member sees one card per source, with what they may do; a stranger to the company is refused", async () => {
    const w = world(ROLES);
    const asMember = (await w.call(MEMBER, "GET", BASE) as { cards: Array<{ connector: string; may: Record<string, boolean> }> }).cards;
    expect(asMember.map((card) => card.connector)).toEqual(["slack", "linear", "jira"]);
    expect(asMember.find((card) => card.connector === "jira")!.may).toEqual({ connect: false, disconnect: false, mapProjects: false });
    expect((await w.call(OWNER, "GET", BASE) as { cards: Array<{ may: Record<string, boolean> }> }).cards[2]!.may).toEqual({ connect: true, disconnect: true, mapProjects: true });
    await expect(w.call(OUTSIDER, "GET", BASE)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });
});

describe("connect and disconnect", () => {
  it("an owner or admin connects: the token is checked live and sealed, the bell's address and secret are answered once, and the card then shows it working with the address and no secret", async () => {
    const w = world(ROLES);
    const connected = await w.call(ADMIN, "POST", `${BASE}/jira/connect`, CONNECT) as { status: string; webhook: { address: string; secret: string } };
    expect(connected).toMatchObject({ status: "connected", webhook: { address: `https://api.example.test/v1/sources/jira/events?c=${A}` } });
    expect(connected.webhook.secret.length).toBeGreaterThanOrEqual(32);
    const card = ((await w.call(OWNER, "GET", BASE)) as { cards: Array<{ connector: string; state: string; webhook?: { address: string } }> }).cards.find((entry) => entry.connector === "jira")!;
    expect(card).toMatchObject({ state: "working", webhook: { address: `https://api.example.test/v1/sources/jira/events?c=${A}` } });
    expect(JSON.stringify(card)).not.toContain(connected.webhook.secret);
    expect(JSON.stringify([card, w.logs])).not.toContain(FAKE_TOKEN);
  });

  it("a member may not connect; a wrong token is refused in fixed words and nothing is saved", async () => {
    const w = world(ROLES);
    await expect(w.call(MEMBER, "POST", `${BASE}/jira/connect`, CONNECT)).rejects.toThrow(SOURCE_WORDS.adminOnly);
    await expect(w.call(OWNER, "POST", `${BASE}/jira/connect`, { ...CONNECT, token: "nope" })).rejects.toThrow(JIRA_WORDS.rejected);
    expect(await w.connections.connection(A, "jira")).toBeUndefined();
  });

  it("only an owner disconnects, and it takes the connection, the Jira sources and the Jira account links with it", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", label: "rovara" });
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya" });
    await expect(w.call(ADMIN, "DELETE", `${BASE}/jira`)).rejects.toThrow(SOURCE_WORDS.ownerOnly);
    expect(await w.call(OWNER, "DELETE", `${BASE}/jira`)).toMatchObject({ status: "disconnected", removed: true });
    expect(await w.connections.connection(A, "jira")).toBeUndefined();
    expect(await listIntakeSources({ store: w.store, now: () => NOW }, A, "payments")).toEqual([]);
    expect(await accountLinkOf(w.store, A, { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" })).toBeUndefined();
  });
});

describe("which Jira project and trigger start work in a Rovara project", () => {
  it("an owner, an admin or the project's own admin sets it; another member does not; a project of another company is not found", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    const set = await w.call(PROJECT_ADMIN, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", assignedToRovara: true }) as { sources: Array<{ key: string; assignedToRovara: boolean }> };
    expect(set.sources).toEqual([{ key: "PAY", label: null, assignedToRovara: true }]);
    await expect(w.call(MEMBER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", label: "rovara" })).rejects.toThrow();
    await expect(w.call(PROJECT_ADMIN, "PUT", `${BASE}/jira/projects/billing`, { key: "BILL", label: "rovara" })).rejects.toThrow();
    await expect(w.call(OWNER, "PUT", `${BASE}/jira/projects/elsewhere`, { key: "PAY", label: "rovara" })).rejects.toThrow(SOURCE_WORDS.projectNotFound);
    // The source reads ONE Jira project: the key is the source's `connection`.
    expect((await listIntakeSources({ store: w.store, now: () => NOW }, A, "payments")).map((source) => source.ref.connection)).toEqual(["PAY"]);
  });

  it("a key that is not a Jira project key, a body naming no trigger and a mapping before Jira is connected are each refused", async () => {
    const w = world(ROLES);
    await expect(w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", label: "rovara" })).rejects.toThrow(SOURCE_WORDS.notConnected);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await expect(w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "pay-1; DROP", label: "rovara" })).rejects.toThrow();
    await expect(w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY" })).rejects.toThrow();
  });

  it("the same key again replaces its trigger; DELETE removes the Jira sources and keeps the project's others", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", label: "rovara" });
    const again = await w.call(OWNER, "PUT", `${BASE}/jira/projects/payments`, { key: "PAY", label: "agent" }) as { sources: unknown[] };
    expect(again.sources).toHaveLength(1);
    expect(await w.call(OWNER, "DELETE", `${BASE}/jira/projects/payments`)).toEqual({ project: "payments", sources: [] });
  });
});

describe("matching a Jira account to a member (an admin's act)", () => {
  it("an admin links a Jira account to a live member, and it counts as the member's account; the list shows who and how", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    expect(await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya", display: "Maya" })).toEqual({ personId: MEMBER, accountId: "712020:maya", linked: true });
    const link = await accountLinkOf(w.store, A, { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" });
    expect(link).toMatchObject({ personId: MEMBER, via: "admin" });
    expect(((await w.call(ADMIN, "GET", `${BASE}/jira/people`)) as { people: Array<{ via: string }> }).people.map((p) => p.via)).toEqual(["admin"]);
  });

  it("not by a member; not to somebody who is not a member of this company; not an account that is another member's; not a second account for one member", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await expect(w.call(MEMBER, "PUT", `${BASE}/jira/people/${PROJECT_ADMIN}`, { accountId: "712020:x" })).rejects.toThrow(SOURCE_WORDS.adminOnly);
    await expect(w.call(ADMIN, "PUT", `${BASE}/jira/people/${OUTSIDER}`, { accountId: "712020:x" })).rejects.toThrow(SOURCE_WORDS.personNotFound);
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya" });
    await expect(w.call(ADMIN, "PUT", `${BASE}/jira/people/${PROJECT_ADMIN}`, { accountId: "712020:maya" })).rejects.toThrow(SOURCE_WORDS.accountTaken);
    await expect(w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:other" })).rejects.toThrow(SOURCE_WORDS.personHasAnother);
  });

  it("an admin removes the link, and the account is nobody again", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya" });
    expect(await w.call(ADMIN, "DELETE", `${BASE}/jira/people/${MEMBER}`)).toEqual({ personId: MEMBER, removed: true });
    expect(await accountLinkOf(w.store, A, { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" })).toBeUndefined();
  });
});

describe("confirming a link an admin made (the member's own act)", () => {
  const ACCT = { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" };
  it("a link an admin made may not decide until the member confirms it; the member sees their own link and confirms it; the list says so", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    expect(await w.call(MEMBER, "GET", `${BASE}/jira/link`)).toEqual({ linked: false });
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya" });
    expect(linkMayDecide((await accountLinkOf(w.store, A, ACCT))!)).toBe(false);
    expect(await w.call(MEMBER, "GET", `${BASE}/jira/link`)).toMatchObject({ linked: true, accountId: "712020:maya", via: "admin", confirmed: false });
    expect(((await w.call(ADMIN, "GET", `${BASE}/jira/people`)) as { people: Array<{ confirmed: boolean }> }).people.map((p) => p.confirmed)).toEqual([false]);
    expect(await w.call(MEMBER, "POST", `${BASE}/jira/link/confirm`)).toEqual({ confirmed: true, already: false });
    expect(linkMayDecide((await accountLinkOf(w.store, A, ACCT))!)).toBe(true);
    expect(await w.call(MEMBER, "GET", `${BASE}/jira/link`)).toMatchObject({ via: "admin", confirmed: true });
    expect(await w.call(MEMBER, "POST", `${BASE}/jira/link/confirm`)).toEqual({ confirmed: true, already: true });
  });

  it("an admin cannot confirm for a member: the route reads only the caller's own link; a member with no link is told so", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${MEMBER}`, { accountId: "712020:maya" });
    await expect(w.call(ADMIN, "POST", `${BASE}/jira/link/confirm`)).rejects.toThrow(SOURCE_WORDS.noLink);
    expect(linkMayDecide((await accountLinkOf(w.store, A, ACCT))!)).toBe(false);
  });

  it("an admin who links their OWN account made it themselves: it may decide at once", async () => {
    const w = world(ROLES);
    await w.call(OWNER, "POST", `${BASE}/jira/connect`, CONNECT);
    await w.call(ADMIN, "PUT", `${BASE}/jira/people/${ADMIN}`, { accountId: "712020:root" });
    expect(await w.call(ADMIN, "GET", `${BASE}/jira/link`)).toMatchObject({ via: "admin", confirmed: true });
  });
});

describe("the web app's Connections card routes (/v1/app/company/connections)", () => {
  const APP = "/v1/app/company/connections";
  it("GET answers {cards}: the connect form's fields and scopes, what this reader may do, how work arrives", async () => {
    const w = world(ROLES);
    const { cards } = await w.app(MEMBER, "GET", APP) as { cards: Array<{ connector: string; connect: { kind: string; fields?: Array<{ id: string; kind: string }>; scopes?: string[] }; may: Record<string, boolean>; inbound: { mode: string } }> };
    const jira = cards.find((card) => card.connector === "jira")!;
    expect(jira.connect).toMatchObject({ kind: "form", scopes: ["read:jira-work", "write:jira-work"] });
    expect(jira.connect.fields!.map((field) => field.id)).toEqual(["site", "email", "token"]);
    expect(jira.may).toEqual({ connect: false, disconnect: false, mapProjects: false });
    expect(jira.inbound).toEqual({ mode: "webhook_and_poll" });
  });

  it("PUT with { fields } connects and answers { outcome, site, webhook: { address, secret } } with the secret once; a second PUT is a reconnect with a NEW secret and the card never shows one", async () => {
    const w = world(ROLES);
    const first = await w.app(ADMIN, "PUT", `${APP}/jira`, { fields: CONNECT }) as { outcome: string; site: string; webhook: { address: string; secret: string } };
    expect(first).toMatchObject({ outcome: "connected", site: FAKE_SITE_HOST, webhook: { address: `https://api.example.test/v1/sources/jira/events?c=${A}` } });
    expect(first.webhook.secret.length).toBeGreaterThanOrEqual(32);
    const second = await w.app(ADMIN, "PUT", `${APP}/jira`, { fields: CONNECT }) as { outcome: string; webhook: { secret: string } };
    expect(second.outcome).toBe("reconnected");
    expect(second.webhook.secret).not.toBe(first.webhook.secret);
    const cards = JSON.stringify(await w.app(OWNER, "GET", APP));
    expect(cards).not.toContain(first.webhook.secret);
    expect(cards).not.toContain(second.webhook.secret);
  });

  it("a member may not connect; a body that is not { fields } is CONFIG_INVALID; a source that connects by redirect is NOT_FOUND here", async () => {
    const w = world(ROLES);
    await expect(w.app(MEMBER, "PUT", `${APP}/jira`, { fields: CONNECT })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(w.app(OWNER, "PUT", `${APP}/jira`, CONNECT)).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(w.app(OWNER, "PUT", `${APP}/linear`, { fields: {} })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("DELETE is the owner's, answers { disconnected: true, tenant }, and takes the connection with it", async () => {
    const w = world(ROLES);
    await w.app(OWNER, "PUT", `${APP}/jira`, { fields: CONNECT });
    await expect(w.app(ADMIN, "DELETE", `${APP}/jira`)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await w.app(OWNER, "DELETE", `${APP}/jira`)).toEqual({ disconnected: true, tenant: FAKE_SITE_HOST });
    expect(await w.connections.connection(A, "jira")).toBeUndefined();
  });
});
