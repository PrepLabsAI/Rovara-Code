// #1649: `rovara channel add` binds a channel it already joined, as the person signed in with `rovara login`, in their company:
// PUT /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}. Through the real developer dispatcher and the real binding rows. The workspace is bound to the
// company the way an upgraded install's is (the team's binding only: no Add to Slack record, no company token), and no Slack wiring exists, so no Slack call can be made.
import { eventsOf } from "../support/staged-events.js";
import { describe, expect, it } from "vitest";
import { companyRouteHarness, TIME } from "../support/company-route-harness.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { CHANNEL_LINK_NOT_ALLOWED, CHANNEL_TAKEN, CHANNEL_TEAM_NOT_COMPANY } from "../../packages/broker/src/aws/slack-channel-link.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";

const ACME = "T0ACME"; const BETA = "T0BETA";
const projectDefinition = (name: string) => ({
  name, revision: 1, orchestratorInstructions: "x",
  setup: [{ executable: "npm", args: ["ci"], cwd: "repo/r", timeoutSeconds: 900 }], readiness: [{ executable: "npm", args: ["test"], cwd: "repo/r", timeoutSeconds: 900 }],
  repositories: [{ name: "r", url: "https://github.com/acme/r", defaultBranch: "main", path: "repo/r", credentialRef: "github-agentx-sdlc" }],
});
type Answer = Record<string, unknown> & { error: { code: string; message: string } };

function world() {
  const h = companyRouteHarness();
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  h.deps.developer.verifyAccessToken = async (authorization) => JSON.parse(Buffer.from((authorization ?? "").split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
  const logs: Array<Record<string, unknown>> = [];
  const log = console.log;
  console.log = (line: unknown) => { try { logs.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { logs.push({ line: String(line) }); } };
  // Each workspace is bound to its company by the team's binding alone, as the install's own workspace is after an upgrade.
  h.db.set({ pk: `SLACK_TEAM#${ACME}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: ACME, companyId: A, boundAt: TIME, boundBy: "operator.install_move" });
  h.db.set({ pk: `SLACK_TEAM#${BETA}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: BETA, companyId: B, boundAt: TIME, boundBy: "b".repeat(64) });
  const project = (name: string, company: string) => {
    h.db.set({ pk: `ORG#${company}#PROJECT#${name}`, sk: "REV#000000000001", entityType: "PROJECT", definition: projectDefinition(name), companyId: company });
    h.db.set({ pk: `ORG#${company}#PROJECT_CATALOG`, sk: `PROJECT#${name}`, entityType: "PROJECT_CATALOG", name, latestRevision: 1, companyId: company });
  };
  project("web", A); project("api", A); project("beta-app", B);
  // A project saved before #1657, in the old no-company layout only.
  h.db.set({ pk: "PROJECT#legacy", sk: "REV#000000000001", entityType: "PROJECT", definition: projectDefinition("legacy") });
  let sid = 0;
  const tokens = new Map<string, string>();
  const person = (name: string, company: string, role: "owner" | "admin" | "member") => {
    const personId = name.repeat(64).slice(0, 64);
    const session = `session-${++sid}`;
    h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId: company, role, joinedAt: TIME });
    h.db.set({ pk: `SESSION#${session}`, sk: "META", sessionId: session, developerId: personId, amr: "slack", startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", developerId: personId, provider: "slack", displayName: name, revoked: false });
    // The Rovara CLI's own token (`rovara login`): no sign-in client.
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    tokens.set(personId, `Bearer ${part({ alg: "none" })}.${part({ ...h.claims, sub: personId, sid: session })}.sig`);
    return { personId };
  };
  const ownerA = person("a", A, "owner");
  const memberA = person("c", A, "member");
  const webAdminA = person("e", A, "member");
  h.db.set({ pk: `ORG#${A}#MEMBER#${webAdminA.personId}`, sk: "PROJECT#web", projectName: "web", role: "administrator" });
  const ownerB = person("f", B, "owner");
  const bind = async (who: { personId: string }, project: string, team: string, channel: string, method = "PUT") => {
    const answer = await h.read(`/v1/dev/company/slack/projects/${project}/bindings/${team}/${channel}`, { method, headers: { authorization: tokens.get(who.personId)! } });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Answer };
  };
  const bindingRows = () => h.db.find((item) => String(item.pk).includes("SLACK_BINDING#"));
  const audits = (company: string) => eventsOf(h.db).filter((event) => event.company === company && event.action.startsWith("slack.channel_"));
  return { ...h, logs, ownerA, memberA, webAdminA, ownerB, bind, bindingRows, audits, restore: () => { console.log = log; } };
}

describe("rovara channel add's bind, as the signed-in person (#1649)", () => {
  it("binds a company project's channel in the company's own records, with no Add to Slack record and no Slack call", async () => {
    const w = world();
    try {
      const answer = await w.bind(w.ownerA, "web", ACME, "C0PAY00001");
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ status: "linked", workspace: { teamId: ACME }, channel: { id: "C0PAY00001" }, projectName: "web", alreadyLinked: false });
      // The company's own row; the old layout's row is never written.
      expect(w.bindingRows()).toEqual([expect.objectContaining({ pk: `ORG#${A}#SLACK_BINDING#${ACME}`, sk: "CHANNEL#C0PAY00001", projectName: "web", teamId: ACME, channelId: "C0PAY00001", updatedBy: w.ownerA.personId })]);
      expect(w.audits(A)).toEqual([expect.objectContaining({ action: "slack.channel_linked", scope: { project: "web" }, actor: { type: "person", id: w.ownerA.personId }, changes: expect.arrayContaining([{ key: "channel_id", after: "C0PAY00001" }, { key: "via", after: "cli" }]) as unknown })]);
      expect(w.logs).toContainEqual(expect.objectContaining({ companyId: A, event: "slack.channel_linked", channelId: "C0PAY00001", via: "cli" }));
      // Again: already this project's, nothing new written.
      expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body).toMatchObject({ status: "linked", alreadyLinked: true });
      expect(w.audits(A)).toHaveLength(1);
    } finally { w.restore(); }
  });

  it("the project's admin may bind; a member with no admin grant may not", async () => {
    const w = world();
    try {
      const refused = await w.bind(w.memberA, "web", ACME, "C0PAY00001");
      expect([refused.status, refused.body.error]).toEqual([403, { code: "FORBIDDEN", message: CHANNEL_LINK_NOT_ALLOWED }]);
      expect(w.bindingRows()).toEqual([]);
      expect((await w.bind(w.webAdminA, "web", ACME, "C0PAY00001")).status).toBe(200);
      // That grant is for web only.
      expect((await w.bind(w.webAdminA, "api", ACME, "C0API00001")).status).toBe(403);
    } finally { w.restore(); }
  });

  it("two companies: another company's project and an old-layout project answer as a missing one; another company's workspace is refused", async () => {
    const w = world();
    try {
      const missing = await w.bind(w.ownerB, "nope", BETA, "C0BETA0001");
      const foreign = await w.bind(w.ownerB, "web", BETA, "C0BETA0001");
      expect([foreign.status, foreign.body.error]).toEqual([404, missing.body.error]);
      expect((await w.bind(w.ownerA, "legacy", ACME, "C0PAY00001")).body.error).toEqual(missing.body.error);
      const team = await w.bind(w.ownerA, "web", BETA, "C0BETA0001");
      expect(team.body.error).toEqual({ code: "SLACK_NOT_CONNECTED", message: CHANNEL_TEAM_NOT_COMPANY });
      const unbound = await w.bind(w.ownerA, "web", "T0NOBODY", "C0PAY00001");
      expect(unbound.body.error).toEqual({ code: "SLACK_NOT_CONNECTED", message: CHANNEL_TEAM_NOT_COMPANY });
      expect(w.bindingRows()).toEqual([]);
      // B binds its own project in its own workspace.
      expect((await w.bind(w.ownerB, "beta-app", BETA, "C0BETA0001")).status).toBe(200);
      expect(w.bindingRows()).toEqual([expect.objectContaining({ pk: `ORG#${B}#SLACK_BINDING#${BETA}`, projectName: "beta-app" })]);
    } finally { w.restore(); }
  });

  it("first wins: a channel bound to another project is refused, never overwritten", async () => {
    const w = world();
    try {
      expect((await w.bind(w.ownerA, "api", ACME, "C0PAY00001")).status).toBe(200);
      const taken = await w.bind(w.ownerA, "web", ACME, "C0PAY00001");
      expect(taken.body.error).toEqual({ code: "SLACK_CHANNEL_TAKEN", message: CHANNEL_TAKEN });
      expect(w.bindingRows()).toEqual([expect.objectContaining({ sk: "CHANNEL#C0PAY00001", projectName: "api" })]);
    } finally { w.restore(); }
  });

  it("refuses a malformed team or channel, and any method but PUT", async () => {
    const w = world();
    try {
      expect((await w.bind(w.ownerA, "web", "not-a-team", "C0PAY00001")).body.error.code).toBe("CONFIG_INVALID");
      expect((await w.bind(w.ownerA, "web", ACME, "general")).body.error.code).toBe("CONFIG_INVALID");
      expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001", "DELETE")).status).toBe(404);
      expect(w.bindingRows()).toEqual([]);
    } finally { w.restore(); }
  });
});
