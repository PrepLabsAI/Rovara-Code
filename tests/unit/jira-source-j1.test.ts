// CONNECTORS J1 and J3: Jira Cloud as a source connector, over a fake Jira written from Atlassian's published descriptions (no real site, no real token). What is held: the connect is checked live before anything is saved; the
// scoped token goes only to Atlassian's gateway for the site's cloud id and never to the site; a wrong token, a token without write scope, a site that is not on atlassian.net are each refused in fixed words and save nothing; the ticket
// write-back (one comment edited in place, a forward-only status move, the pull request as a remote link) works over the gateway and never fails the task.
import { describe, expect, it } from "vitest";
import { TrackerWriteRefusedError, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { SourceConnections, type ConnectionSealer } from "../../packages/broker/src/core/sources/connections.js";
import { JIRA_CONNECTOR, JIRA_WORDS, connectJira, jiraScopeOf, jiraTrackerFor, jiraWhoami } from "../../packages/broker/src/core/sources/jira-source.js";
import { jiraGatewayBase, jiraTracker } from "../../packages/broker/src/plugins/tracker/jira/index.js";
import { ADA_ACCOUNT, FAKE_CLOUD_ID, FAKE_EMAIL, FAKE_SITE_HOST, FAKE_STATUSES, FAKE_TOKEN, ROVARA_ACCOUNT, fakeJiraCloud, issue } from "../support/fake-jira-cloud.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const sealer: ConnectionSealer = {
  async seal(plain, context) { return `sealed:${Buffer.from(JSON.stringify([context, plain])).toString("base64")}`; },
  async open(sealed, context) {
    const [sealedContext, plain] = JSON.parse(Buffer.from(sealed.slice(7), "base64").toString("utf8")) as [Record<string, string>, string];
    if (JSON.stringify(sealedContext) !== JSON.stringify(context)) throw new Error("context mismatch");
    return plain;
  },
};
function world() {
  const jira = fakeJiraCloud();
  const logs: Array<Record<string, unknown>> = [];
  const connections = new SourceConnections(new MemoryDocumentStore(), sealer, () => Date.parse("2026-12-13T12:00:00Z"), (entry) => logs.push(entry));
  const deps = { connections, fetch: jira.fetch, log: (entry: Record<string, unknown>) => logs.push(entry), webhookAddress: (company: string) => `https://app.example.test/v1/sources/jira/events?c=${company}` };
  const connect = (over: Partial<Parameters<typeof connectJira>[1]> = {}, company: OrgId = A) => connectJira(deps, { companyId: company, personId: "dev_ada", site: FAKE_SITE_HOST, email: FAKE_EMAIL, token: FAKE_TOKEN, ...over });
  return { jira, logs, connections, deps, connect };
}

describe("connecting Jira", () => {
  it("is checked live, saved sealed, and shows the webhook address and secret once", async () => {
    const w = world();
    const result = await w.connect();
    expect(result).toMatchObject({ outcome: "connected", site: FAKE_SITE_HOST, webhook: { address: expect.stringContaining("/v1/sources/jira/events") } });
    expect(result.webhook.secret.length).toBeGreaterThanOrEqual(32);
    expect(await w.connections.status(A, JIRA_CONNECTOR)).toMatchObject({ state: "working", tenant: { id: FAKE_SITE_HOST } });
    expect(JSON.stringify(await w.connections.status(A, JIRA_CONNECTOR))).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(w.logs)).not.toContain(FAKE_TOKEN);
  });

  it("sends the token only to the gateway for the site's cloud id, never to the site, and follows no redirect", async () => {
    const w = world();
    await w.connect();
    const withToken = w.jira.calls.filter((call) => call.authorization !== undefined);
    expect(withToken.length).toBeGreaterThan(0);
    for (const call of withToken) {
      expect(call.host).toBe("api.atlassian.com");
      expect(call.path.startsWith(`/ex/jira/${FAKE_CLOUD_ID}/`)).toBe(true);
    }
    expect(w.jira.calls.every((call) => call.redirect === "error")).toBe(true);
    expect(w.jira.calls.filter((call) => call.host === FAKE_SITE_HOST).map((call) => call.path)).toEqual(["/_edge/tenant_info"]);
  });

  it.each([
    ["a wrong token", { token: "not-the-token" }, JIRA_WORDS.rejected],
    ["a wrong email", { email: "someone@else.test" }, JIRA_WORDS.rejected],
    ["an address that is not on atlassian.net", { site: "acme.evil.example.com" }, JIRA_WORDS.badSite],
    ["a look-alike host", { site: "acme.atlassian.net.evil.example.com" }, JIRA_WORDS.badSite],
    ["a site with a port or a path", { site: "acme.atlassian.net:8443/x" }, JIRA_WORDS.badSite],
    ["an empty token", { token: "  " }, JIRA_WORDS.rejected],
  ])("refuses %s in fixed words and saves nothing", async (_name, over, words) => {
    const w = world();
    await expect(w.connect(over)).rejects.toThrow(words);
    expect(await w.connections.connection(A, JIRA_CONNECTOR)).toBeUndefined();
    expect(await w.connections.companyOfTenant(JIRA_CONNECTOR, FAKE_SITE_HOST)).toBeUndefined();
    // Nothing from the refusal carries the token.
    expect(JSON.stringify(w.logs)).not.toContain("not-the-token");
  });

  it("a bad site is refused before any call is made", async () => {
    for (const site of ["localhost", "http://acme.atlassian.net", "169.254.169.254", "acme.atlassian.net@evil.example.com"]) {
      const bad = world();
      await expect(bad.connect({ site })).rejects.toThrow(JIRA_WORDS.badSite);
      expect(bad.jira.calls).toEqual([]);
    }
  });

  it("another company cannot take a connected site, and the same company reconnecting is a reconnect", async () => {
    const w = world();
    await w.connect();
    await expect(w.connect({}, B)).rejects.toThrow(JIRA_WORDS.taken);
    expect((await w.connect()).outcome).toBe("reconnected");
  });

  it("a Jira that cannot be reached is the fixed 'try again' words, not a refusal of the token", async () => {
    const w = world();
    w.jira.failWith = { status: 503, times: 5 };
    await expect(w.connect()).rejects.toThrow(JIRA_WORDS.unavailable);
    expect(await w.connections.connection(A, JIRA_CONNECTOR)).toBeUndefined();
  });

  it("the live check says whether the token works, and the gateway address is built only from an id of the right shape", async () => {
    const w = world();
    expect(await jiraWhoami(w.jira.fetch, FAKE_CLOUD_ID, FAKE_EMAIL, FAKE_TOKEN)).toEqual({ ok: true, self: { accountId: ROVARA_ACCOUNT, display: "Rovara" } });
    expect(await jiraWhoami(w.jira.fetch, FAKE_CLOUD_ID, FAKE_EMAIL, "wrong")).toEqual({ ok: false });
    expect(jiraGatewayBase("../../evil")).toBeUndefined();
    expect(jiraGatewayBase("not-a-uuid")).toBeUndefined();
    expect(jiraGatewayBase(FAKE_CLOUD_ID)).toBe(`https://api.atlassian.com/ex/jira/${FAKE_CLOUD_ID}`);
    expect(() => jiraTracker({ site: `https://${FAKE_SITE_HOST}`, email: FAKE_EMAIL, apiToken: async () => FAKE_TOKEN, base: "https://evil.example.com/ex/jira/x" })).toThrow();
  });
});

describe("the ticket write-back over the company's connection", () => {
  async function connected() {
    const w = world();
    await w.connect();
    const tracker = (await jiraTrackerFor(w.connections, A, w.jira.fetch))!;
    w.jira.issues.set("PAY-7", issue("PAY-7"));
    return { ...w, tracker, ref: { tracker: "jira", id: "PAY-7", url: `https://${FAKE_SITE_HOST}/browse/PAY-7` } };
  }
  const scope = jiraScopeOf(A);

  it("has a tracker only while the connection works", async () => {
    const w = world();
    expect(await jiraTrackerFor(w.connections, A, w.jira.fetch)).toBeUndefined();
    await w.connect();
    expect(await jiraTrackerFor(w.connections, A, w.jira.fetch)).toBeDefined();
    await w.connections.markNeedsReconnect(A, JIRA_CONNECTOR);
    expect(await jiraTrackerFor(w.connections, A, w.jira.fetch)).toBeUndefined();
    expect(await jiraTrackerFor(w.connections, B, w.jira.fetch)).toBeUndefined();
  });

  it("one comment per key, edited in place, and it never asks Jira who it is (the connection knows)", async () => {
    const { tracker, ref, jira } = await connected();
    const first = await tracker.comment!(ref, "Working on it.", scope, { key: "status:t1" } as never);
    const again = await tracker.comment!(ref, "Working on it.", scope, { key: "status:t1" } as never);
    expect(first).toEqual(again);
    expect(jira.issues.get("PAY-7")!.comments).toHaveLength(1);
    await tracker.updateComment!(ref, (first as { commentId: string }).commentId, "Needs you: the plan is ready.", scope);
    expect(JSON.stringify(jira.issues.get("PAY-7")!.comments[0]!.body)).toContain("Needs you");
    expect(jira.calls.filter((call) => call.path.endsWith("/myself")).length).toBe(1);
  });

  it("will not edit a comment somebody else wrote", async () => {
    const { tracker, ref, jira } = await connected();
    jira.issues.get("PAY-7")!.comments.push({ id: "55", author: ADA_ACCOUNT, body: {}, properties: [], created: "x", updated: "x" });
    await expect(tracker.updateComment!(ref, "55", "mine now", scope)).rejects.toBeInstanceOf(TrackerWriteRefusedError);
  });

  it("moves status forward only: to do to in review moves; done is never reopened; the status it is already in is there", async () => {
    const { tracker, ref, jira } = await connected();
    expect(await tracker.setStatusByName!(ref, "In Review", scope)).toBe("moved");
    expect(jira.issues.get("PAY-7")!.status.name).toBe("In Review");
    expect(await tracker.setStatusByName!(ref, "In Review", scope)).toBe("moved");
    expect(await tracker.setStatusByName!(ref, "To Do", scope)).toBe("not_forward");
    expect(jira.issues.get("PAY-7")!.status.name).toBe("In Review");
    expect(await tracker.setStatusByName!(ref, "Done", scope)).toBe("moved");
    expect(await tracker.setStatusByName!(ref, "In Progress", scope)).toBe("not_forward");
    expect(jira.issues.get("PAY-7")!.status.name).toBe("Done");
    expect(await tracker.setStatusByName!(ref, "Shipped", scope)).toBe("no_such_status");
  });

  it("a transition that needs a field is left as it is, with no throw", async () => {
    const { tracker, ref, jira } = await connected();
    jira.transitionNeedsField = true;
    expect(await tracker.setStatusByName!(ref, "Done", scope)).toBe("no_such_status");
    expect(jira.issues.get("PAY-7")!.status.name).toBe("To Do");
  });

  it("links the pull request once: the same one again updates the link, never a second", async () => {
    const { tracker, ref, jira } = await connected();
    const change = { repository: { url: "https://git.example.test/acme/app" }, id: "7", url: "https://git.example.test/acme/app/pull/7" };
    await tracker.link!(ref, change, scope);
    await tracker.link!(ref, change, scope);
    expect(jira.issues.get("PAY-7")!.remoteLinks).toHaveLength(1);
    expect(jira.issues.get("PAY-7")!.remoteLinks[0]!.url).toBe(change.url);
    expect(tracker.capabilities.link).toBe(true);
    // A link that is not https is not written.
    await tracker.link!(ref, { ...change, id: "8", url: "http://insecure.example.test/8" }, scope);
    expect(jira.issues.get("PAY-7")!.remoteLinks).toHaveLength(1);
  });

  it("a token without write scope is a refusal (the task carries on); a revoked token is a refusal; Jira down or slow is a fault the notifier retries", async () => {
    const w = await connected();
    w.jira.readOnlyToken = true;
    await expect(w.tracker.comment!(w.ref, "hello", scope)).rejects.toBeInstanceOf(TrackerWriteRefusedError);
    w.jira.readOnlyToken = false;
    w.jira.accepts.token = "rotated";
    await expect(w.tracker.comment!(w.ref, "hello", scope)).rejects.toBeInstanceOf(TrackerWriteRefusedError);
    w.jira.accepts.token = FAKE_TOKEN;
    w.jira.failWith = { status: 503, times: 1 };
    await expect(w.tracker.comment!(w.ref, "hello", scope)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    w.jira.failWith = { status: 429, times: 1 };
    await expect(w.tracker.comment!(w.ref, "hello", scope)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(JSON.stringify(w.logs)).not.toContain(FAKE_TOKEN);
  });

  it("an internal note stays internal for a task only its owner can see", async () => {
    const { tracker, ref, jira } = await connected();
    await tracker.comment!(ref, "private word", scope, { key: "k1", requirePrivate: true } as never);
    expect(JSON.stringify(jira.issues.get("PAY-7")!.comments[0]!.properties)).toContain("sd.public.comment");
  });

  it("the status words are Rovara's: the statuses of the fake are Jira's own and nothing of Rovara's vocabulary is changed here", () => {
    expect(FAKE_STATUSES["review"]!.name).toBe("In Review");
  });
});
