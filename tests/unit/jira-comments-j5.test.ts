// CONNECTORS J5: the hosted Jira comment reader and the door's ticket seams. A comment that is a command is a press of the one action door as the member the Jira account is linked to; any other comment is a message to the task; each comment is taken once;
// Rovara's own comments and automations are nobody's; a refusal to a person is said once per ticket; a ticket with no task is not read at all.
import { describe, expect, it } from "vitest";
import type { ChannelAdapter, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { SourceConnections, type ConnectionSealer } from "../../packages/broker/src/core/sources/connections.js";
import { connectJira, jiraTrackerFor } from "../../packages/broker/src/core/sources/jira-source.js";
import { runJiraCommentsTick, type JiraCommentsDeps } from "../../packages/broker/src/core/sources/jira-comments.js";
import { replaceIntakeSources } from "../../packages/broker/src/core/intake/sources.js";
import { jiraAccountResolver } from "../../packages/broker/src/core/sources/jira-identity.js";
import { confirmAccountLink, linkAccount } from "../../packages/broker/src/core/people/account-links.js";
import { unconfirmedLink } from "../../packages/broker/src/aws/hosted-intake.js";
import { NOT_CONFIRMED_WORDS } from "../../packages/broker/src/core/sources/ticket-press.js";
import { withTicketChannels } from "../../packages/broker/src/core-host/ticket-threads.js";
import { ADA_ACCOUNT, FAKE_EMAIL, FAKE_SITE_HOST, FAKE_TOKEN, ROVARA_ACCOUNT, fakeJiraCloud, issue } from "../support/fake-jira-cloud.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const MEMBER = "a".repeat(64);
const sealer: ConnectionSealer = { seal: async (plain, context) => `s:${Buffer.from(JSON.stringify([context, plain])).toString("base64")}`, open: async (sealed, context) => { const [c, p] = JSON.parse(Buffer.from(sealed.slice(2), "base64").toString("utf8")) as [unknown, string]; if (JSON.stringify(c) !== JSON.stringify(context)) throw new Error("context"); return p; } };

async function world() {
  const jira = fakeJiraCloud();
  const store = new MemoryDocumentStore({ nowSeconds: () => 0 });
  const connections = new SourceConnections(store, sealer, () => NOW);
  await connectJira({ connections, fetch: jira.fetch, log: () => undefined, webhookAddress: () => "x" }, { companyId: A, personId: "dev_ada", site: FAKE_SITE_HOST, email: FAKE_EMAIL, token: FAKE_TOKEN });
  await replaceIntakeSources({ store, now: () => NOW }, { orgId: A, project: "payments", refs: [{ channel: "jira", connection: "PAY", when: { label: "rovara" }, poll: { everyMinutes: 2 } }], setBy: MEMBER });
  jira.issues.set("PAY-7", issue("PAY-7"));
  const presses: unknown[] = []; const messages: unknown[] = [];
  const answers: { press: unknown; hasTask: boolean } = { press: { outcome: "done", said: "Plan approved." }, hasTask: true };
  const deps: JiraCommentsDeps = {
    table: { store, now: () => NOW },
    trackerFor: async (company) => jiraTrackerFor(connections, company, jira.fetch),
    tenantOf: async (company) => (await connections.connection(company, "jira"))?.tenantId,
    hasTask: async () => answers.hasTask,
    press: async (_c, input) => { presses.push(input); return answers.press as never; },
    message: async (_c, input) => { messages.push(input); return { outcome: "saved" }; },
    log: () => undefined,
  };
  const say = (key: string, id: string, account: string, body: string, bot = false) => jira.issues.get(key)!.comments.push({ id, author: account, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: body }] }] }, properties: bot ? [{ key: "rovara.ticket-update", value: { id: "m" } }] : [], created: new Date(NOW - 30_000).toISOString().replace("Z", "+0000"), updated: new Date(NOW - 30_000).toISOString().replace("Z", "+0000") });
  return { jira, store, connections, deps, presses, messages, answers, say };
}
const ownComments = (w: Awaited<ReturnType<typeof world>>) => w.jira.issues.get("PAY-7")!.comments.filter((comment) => comment.author === ROVARA_ACCOUNT);

describe("the Jira comment reader", () => {
  it("a command is pressed as the account that wrote it, the door's words are said as ONE comment, and the same comment is never taken twice", async () => {
    const w = await world();
    w.say("PAY-7", "201", ADA_ACCOUNT, "approve");
    const first = await runJiraCommentsTick(w.deps);
    expect(first).toMatchObject({ companies: 1, issues: 1, comments: 1, pressed: 1, messaged: 0 });
    expect(w.presses).toEqual([{ connector: "jira", tenant: FAKE_SITE_HOST, accountId: ADA_ACCOUNT, ticket: { id: "PAY-7", url: `https://${FAKE_SITE_HOST}/browse/PAY-7`, container: "PAY" }, commentId: "201", text: "approve" }]);
    expect(ownComments(w)).toHaveLength(1);
    await runJiraCommentsTick(w.deps);
    expect(w.presses).toHaveLength(1);
    expect(ownComments(w)).toHaveLength(1);
  });

  it("any other comment is a message to the task, with the comment's id as its key, and nothing is said back", async () => {
    const w = await world();
    w.say("PAY-7", "202", ADA_ACCOUNT, "Please also cover the retry path.");
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ pressed: 0, messaged: 1 });
    expect(w.messages).toEqual([{ account: { provider: "jira", tenant: FAKE_SITE_HOST, accountId: ADA_ACCOUNT }, ticket: { id: "PAY-7", url: `https://${FAKE_SITE_HOST}/browse/PAY-7` }, activityId: "202", text: "Please also cover the retry path.", system: "jira", stop: false }]);
    expect(ownComments(w)).toHaveLength(0);
  });

  it("Rovara's own comments and an automation's are nobody's", async () => {
    const w = await world();
    w.say("PAY-7", "203", ROVARA_ACCOUNT, "approve", true);
    w.say("PAY-7", "204", "712020:automation", "approve", true);
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ comments: 0, pressed: 0, messaged: 0 });
  });

  it("a ticket with no Rovara task is not read at all", async () => {
    const w = await world();
    w.answers.hasTask = false;
    w.say("PAY-7", "205", ADA_ACCOUNT, "approve");
    await runJiraCommentsTick(w.deps);
    expect(w.jira.calls.some((call) => call.path.includes("/comment") && call.method === "GET" && call.path.includes("PAY-7"))).toBe(false);
    expect(w.presses).toEqual([]);
  });

  it("a person who may not decide is refused ONCE per ticket, then not again; a stale card is said every time", async () => {
    const w = await world();
    w.answers.press = { outcome: "refused", reason: "not_yours", said: "Only the task's owner can do that." };
    for (const id of ["211", "212", "213"]) w.say("PAY-7", id, ADA_ACCOUNT, "approve");
    await runJiraCommentsTick(w.deps);
    expect(ownComments(w)).toHaveLength(1);
    w.answers.press = { outcome: "refused", reason: "stale", said: "This card is out of date." };
    w.say("PAY-7", "214", ADA_ACCOUNT, "approve");
    w.say("PAY-7", "215", ADA_ACCOUNT, "approve");
    await runJiraCommentsTick(w.deps);
    expect(ownComments(w)).toHaveLength(3);
  });

  it("a delivery that fails after the claim gives the comment back, so the next tick takes it again", async () => {
    const w = await world();
    w.say("PAY-7", "221", ADA_ACCOUNT, "thoughts");
    let fail = true;
    const deps: JiraCommentsDeps = { ...w.deps, message: async (c, input) => { if (fail) { fail = false; throw new Error("store"); } return w.deps.message(c, input); } };
    expect(await runJiraCommentsTick(deps)).toMatchObject({ skipped: 1 });
    expect(await runJiraCommentsTick(deps)).toMatchObject({ messaged: 1 });
  });

  it("a comment someone else edited (a Jira admin may edit every comment) is nobody's: never pressed or delivered as its author's; its author's own edit still counts", async () => {
    const w = await world();
    const later = new Date(NOW - 10_000).toISOString().replace("Z", "+0000");
    w.say("PAY-7", "231", ADA_ACCOUNT, "approve");
    Object.assign(w.jira.issues.get("PAY-7")!.comments.at(-1)!, { editor: "712020:jira-admin", updated: later });
    w.say("PAY-7", "232", ADA_ACCOUNT, "fyi");
    Object.assign(w.jira.issues.get("PAY-7")!.comments.at(-1)!, { editor: "712020:jira-admin", updated: later });
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ comments: 0, pressed: 0, messaged: 0 });
    w.say("PAY-7", "233", ADA_ACCOUNT, "approve");
    Object.assign(w.jira.issues.get("PAY-7")!.comments.at(-1)!, { updated: later });
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ comments: 1, pressed: 1 });
    expect(w.presses).toMatchObject([{ commentId: "233", accountId: ADA_ACCOUNT }]);
  });

  it("a long ticket's new comment is read: Jira answers oldest first, 100 a page, so the reader goes past the first page", async () => {
    const w = await world();
    const old = new Date(NOW - 86_400_000).toISOString().replace("Z", "+0000");
    for (let index = 0; index < 150; index += 1) {
      w.say("PAY-7", String(1_000 + index), ADA_ACCOUNT, `old ${String(index)}`);
      Object.assign(w.jira.issues.get("PAY-7")!.comments.at(-1)!, { created: old, updated: old });
    }
    w.say("PAY-7", "2000", ADA_ACCOUNT, "approve");
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ comments: 1, pressed: 1 });
    expect(w.presses).toMatchObject([{ commentId: "2000" }]);
  });

  it("the tick is bounded: past its budget a company waits for the next tick, counted, and nothing of it is read", async () => {
    const w = await world();
    w.say("PAY-7", "241", ADA_ACCOUNT, "approve");
    const before = w.jira.calls.length;
    expect(await runJiraCommentsTick(w.deps, { budgetMs: 0 })).toMatchObject({ companies: 0, skipped: 1, comments: 0 });
    expect(w.jira.calls).toHaveLength(before);
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ companies: 1, pressed: 1 });
  });

  it("a connection that needs reconnecting is skipped and counted", async () => {
    const w = await world();
    await w.connections.markNeedsReconnect(A, "jira");
    expect(await runJiraCommentsTick(w.deps)).toMatchObject({ companies: 0, skipped: 1 });
  });
});

describe("the door's seams for a ticket source", () => {
  it("the account is the member only while the company is connected to that site and an account link names them; a link made by an admin counts; another site, another provider and no link are nobody", async () => {
    const w = await world();
    const principal = { personId: MEMBER, companyId: A, displayName: "Maya" } as never;
    const resolve = jiraAccountResolver({ store: w.store, connections: w.connections, principalOf: async (_org, person) => (person === MEMBER ? principal : undefined) });
    const account = { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" };
    expect(await resolve(A, account)).toBeUndefined();
    await linkAccount(w.store, { companyId: A, provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya", personId: MEMBER, display: "Maya", linkedAt: "2026-12-10T10:00:00.000Z", via: "admin" });
    expect(await resolve(A, account)).toBe(principal);
    expect(await resolve(A, { ...account, tenant: "other.atlassian.net" })).toBeUndefined();
    expect(await resolve(A, { ...account, provider: "linear" })).toBeUndefined();
    // A link made after the act is not consent for that act.
    expect(await resolve(A, account, { actAt: "2026-12-09T10:00:00.000Z" })).toBeUndefined();
    expect(await resolve(A, account, { actAt: "2026-12-11T10:00:00.000Z" })).toBe(principal);
    await w.connections.markNeedsReconnect(A, "jira");
    expect(await resolve(A, account)).toBeUndefined();
  });

  it("the door sees a ticket channel as a place that exists for it, answers the company and the person from the source's own rows, and leaves the chat seam as it was", async () => {
    const slack = { companyOf: async () => A, adapterFor: (_c: OrgId, channel: string) => (channel === "slack" ? ({} as ChannelAdapter) : undefined), personOf: async () => ({ personId: "slack-person", via: "link" as const }), channels: ["slack"] };
    const threads = withTicketChannels(slack, { jira: { companyOf: async (tenant) => (tenant === FAKE_SITE_HOST ? A : undefined), personOf: async (_c, userId) => (userId === ADA_ACCOUNT ? { personId: MEMBER } : undefined) } })!;
    expect(threads.adapterFor(A, "jira")).toBeDefined();
    expect(threads.adapterFor(A, "slack")).toBeDefined();
    expect(threads.adapterFor(A, "teams")).toBeUndefined();
    expect(await threads.companyOf({ channel: "jira", tenant: FAKE_SITE_HOST })).toBe(A);
    expect(await threads.companyOf({ channel: "jira", tenant: "other.atlassian.net" })).toBeUndefined();
    expect(await threads.companyOf({ channel: "slack", tenant: "T1" })).toBe(A);
    expect(await threads.personOf!(A, { channel: "jira", tenant: FAKE_SITE_HOST, userId: ADA_ACCOUNT })).toEqual({ personId: MEMBER, via: "signin" });
    expect(await threads.personOf!(A, { channel: "jira", tenant: FAKE_SITE_HOST, userId: "712020:nobody" })).toBeUndefined();
    expect(await threads.personOf!(A, { channel: "slack", tenant: "T1", userId: "U1" })).toEqual({ personId: "slack-person", via: "link" });
    // Delivering through a ticket channel is never possible: it is a place for the door's check only.
    expect(() => Reflect.get(threads.adapterFor(A, "jira")!, "deliver")).toThrow();
  });

  it("a plain comment from an admin-linked account the member has not confirmed is refused ONCE with the not-confirmed words, never delivered as a message", async () => {
    const w = await world();
    const deps: JiraCommentsDeps = { ...w.deps, message: async (_c, input) => { w.messages.push(input); return { outcome: "refused", words: NOT_CONFIRMED_WORDS }; } };
    w.say("PAY-7", "301", ADA_ACCOUNT, "please change the button to blue");
    w.say("PAY-7", "302", ADA_ACCOUNT, "and the footer too");
    const report = await runJiraCommentsTick(deps);
    expect(report).toMatchObject({ comments: 2, messaged: 0 });
    // Said once under the ticket for this person, not under each comment.
    expect(ownComments(w)).toHaveLength(1);
    expect(JSON.stringify(ownComments(w)[0]!.body)).toContain("you have not confirmed it in Rovara");
  });

  it("the gate itself: an admin's link is unconfirmed until the member confirms it, a member's own link and no link are not", async () => {
    const w = await world();
    const account = { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:maya" };
    expect(await unconfirmedLink(w.store, A, account)).toBe(false);
    await linkAccount(w.store, { companyId: A, ...account, personId: MEMBER, display: "Maya", linkedAt: "2026-12-10T10:00:00.000Z", via: "admin" });
    expect(await unconfirmedLink(w.store, A, account)).toBe(true);
    await confirmAccountLink(w.store, A, MEMBER, "jira", { at: "2026-12-11T10:00:00.000Z", actor: MEMBER });
    expect(await unconfirmedLink(w.store, A, account)).toBe(false);
    const own = { provider: "jira", tenant: FAKE_SITE_HOST, accountId: "712020:own" };
    await linkAccount(w.store, { companyId: A, ...own, personId: "b".repeat(64), display: "Own", linkedAt: "2026-12-10T10:00:00.000Z", via: "self" });
    expect(await unconfirmedLink(w.store, A, own)).toBe(false);
  });
});
