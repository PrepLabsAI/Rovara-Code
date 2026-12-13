// CONNECTORS J2: the hosted poll tick for Jira. One tick reads every due Jira source of every company that has a working connection, through that company's own tracker; a member's act starts work, anyone else waits; a company with no
// working connection is skipped and counted; one company failing does not stop the others; two overlapping ticks read a source once; the tick stays inside its source cap.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import type { IntakePorts } from "../../packages/broker/src/core/intake/engine.js";
import { replaceIntakeSources } from "../../packages/broker/src/core/intake/sources.js";
import { listWaitingIntakeItems } from "../../packages/broker/src/core/intake/store.js";
import { SourceConnections, type ConnectionSealer } from "../../packages/broker/src/core/sources/connections.js";
import { JIRA_CONNECTOR, connectJira, jiraTrackerFor } from "../../packages/broker/src/core/sources/jira-source.js";
import { runSourcesPollTick } from "../../packages/broker/src/core/sources/poll-tick.js";
import { ADA_ACCOUNT, FAKE_EMAIL, FAKE_SITE_HOST, FAKE_TOKEN, ROVARA_ACCOUNT, fakeJiraCloud, issue } from "../support/fake-jira-cloud.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const MEMBER = "a".repeat(64);
const sealer: ConnectionSealer = { seal: async (plain, context) => `s:${Buffer.from(JSON.stringify([context, plain])).toString("base64")}`, open: async (sealed, context) => { const [c, p] = JSON.parse(Buffer.from(sealed.slice(2), "base64").toString("utf8")) as [unknown, string]; if (JSON.stringify(c) !== JSON.stringify(context)) throw new Error("context"); return p; } };
const labelled = (key: string, by: string) => issue(key, { labels: ["rovara"], histories: [{ id: `h-${key}`, created: "2026-12-13T11:59:00.000+0000", author: { accountId: by, accountType: "atlassian" }, items: [{ field: "labels", fromString: "", toString: "rovara" }] }] });

function world() {
  const store = new MemoryDocumentStore({ nowSeconds: () => 0 });
  const clock = { now: Date.parse("2026-12-13T12:00:00.000Z") };
  const jira = fakeJiraCloud();
  const logs: string[] = [];
  const connections = new SourceConnections(store, sealer, () => clock.now);
  const started: string[] = [];
  const portsOf = (company: OrgId): IntakePorts => ({
    table: { store, now: () => clock.now }, log: (event) => { logs.push(`${company}:${event}`); },
    memberOfAccount: async (_org, account) => (account.provider === "jira" && account.accountId === ADA_ACCOUNT ? MEMBER : undefined),
    mayStart: async () => true,
    start: async (_org, developerId, request) => { started.push(`${company}:${developerId.slice(0, 2)}:${request.binding?.kind === "tracker_item" ? request.binding.id : ""}`); return { task: { taskId: `task-${String(started.length)}` }, sessionId: `ses_${String(started.length)}` } as never; },
    sessionOfTicket: async () => undefined,
  });
  const connect = (company: OrgId) => connectJira({ connections, fetch: jira.fetch, log: () => undefined, webhookAddress: () => "https://app.example.test/x" }, { companyId: company, personId: "dev_ada", site: FAKE_SITE_HOST, email: FAKE_EMAIL, token: FAKE_TOKEN });
  const deps = {
    table: { store, now: () => clock.now },
    intakeFor: async (company: OrgId) => portsOf(company),
    trackerFor: async (company: OrgId, system: string) => (system === JIRA_CONNECTOR ? jiraTrackerFor(connections, company, jira.fetch) : undefined),
    notify: async () => undefined, log: (event: string) => { logs.push(event); },
  };
  const addSource = (company: OrgId, project = "payments") => replaceIntakeSources({ store, now: () => clock.now }, { orgId: company, project, refs: [{ channel: "jira", when: { label: "rovara" }, poll: { everyMinutes: 2 } }], setBy: MEMBER });
  return { store, clock, jira, connections, started, logs, connect, deps, addSource, portsOf };
}

describe("the hosted Jira poll tick", () => {
  it("starts work from a linked member's label, through the company's own connection, and holds the other person's ticket", async () => {
    const w = world();
    await w.connect(A);
    await w.addSource(A);
    w.jira.issues.set("PAY-1", labelled("PAY-1", ADA_ACCOUNT));
    w.jira.issues.set("PAY-2", labelled("PAY-2", "712020:stranger"));
    const report = await runSourcesPollTick(w.deps, { systems: ["jira"] });
    expect(report).toMatchObject({ companies: 1, polled: 1, started: 1, waiting: 1 });
    expect(w.started).toEqual([`${A}:aa:PAY-1`]);
    const waiting = await listWaitingIntakeItems({ store: w.store, now: () => w.clock.now }, A, "payments");
    expect(waiting.map((item) => item.id)).toEqual(["PAY-2"]);
    expect(waiting[0]).toMatchObject({ reason: "unlinked" });
  });

  it("a ticket seen again is the same ticket: the next tick starts nothing twice", async () => {
    const w = world();
    await w.connect(A);
    await w.addSource(A);
    w.jira.issues.set("PAY-1", labelled("PAY-1", ADA_ACCOUNT));
    await runSourcesPollTick(w.deps, { systems: ["jira"] });
    w.clock.now += 3 * 60_000;
    const second = await runSourcesPollTick(w.deps, { systems: ["jira"] });
    expect(second.polled).toBe(1);
    expect(second.started).toBe(0);
    expect(w.started).toHaveLength(1);
  });

  it("a company with no working connection is skipped and counted; a company whose connection needs reconnecting is too", async () => {
    const w = world();
    await w.addSource(A);
    await w.addSource(B);
    await w.connect(A);
    await w.connections.markNeedsReconnect(A, JIRA_CONNECTOR);
    const before = w.jira.calls.length;
    const report = await runSourcesPollTick(w.deps, { systems: ["jira"] });
    expect(report).toMatchObject({ companies: 0, polled: 0, skippedCompanies: { no_connection: 2 } });
    // Nothing was asked of Jira for either company.
    expect(w.jira.calls.slice(before)).toEqual([]);
  });

  it("one company's fault does not stop the next company", async () => {
    const w = world();
    await w.connect(A);
    await w.addSource(A);
    await w.addSource(B);
    w.jira.issues.set("PAY-1", labelled("PAY-1", ADA_ACCOUNT));
    const deps = { ...w.deps, intakeFor: async (company: OrgId) => { if (company === A) throw new Error("store"); return w.portsOf(company); } };
    const report = await runSourcesPollTick(deps, { systems: ["jira"] });
    expect(report.skippedCompanies).toMatchObject({ company_failed: 1, no_connection: 1 });
  });

  it("two overlapping ticks read a source once", async () => {
    const w = world();
    await w.connect(A);
    await w.addSource(A);
    w.jira.issues.set("PAY-1", labelled("PAY-1", ADA_ACCOUNT));
    const [one, two] = await Promise.all([runSourcesPollTick(w.deps, { systems: ["jira"] }), runSourcesPollTick(w.deps, { systems: ["jira"] })]);
    expect(one.polled + two.polled).toBe(1);
    expect(w.started).toHaveLength(1);
    expect(w.jira.calls.filter((call) => call.path.includes("search/jql"))).toHaveLength(1);
  });

  it("stays inside the cap of sources a tick reads", async () => {
    const w = world();
    await w.connect(A);
    for (let index = 0; index < 25; index += 1) await w.addSource(A, `proj${String(index)}`);
    const report = await runSourcesPollTick(w.deps, { systems: ["jira"], maxSources: 20 });
    expect(report.polled + report.failed).toBeLessThanOrEqual(20);
  });

  it("a revoked token fails the source for a code, and the poll backs off; nothing starts", async () => {
    const w = world();
    await w.connect(A);
    await w.addSource(A);
    w.jira.issues.set("PAY-1", labelled("PAY-1", ADA_ACCOUNT));
    w.jira.accepts.token = "rotated";
    const report = await runSourcesPollTick(w.deps, { systems: ["jira"] });
    expect(report).toMatchObject({ failed: 1, started: 0 });
    expect(w.started).toEqual([]);
    void ROVARA_ACCOUNT;
  });
});
