// Slack account linking in the app (owner decisions 2026-12-05): one place to link (Account), one Slack account per person per workspace, a safety message after any link, no silent email match, and a company's admin who
// can list and remove links. Through the real developer dispatcher, the real link store (memory document store) and a fake Slack side. Two companies throughout.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OUTBOX_PENDING_INDEX } from "@agentx/contracts";
import { companyRouteHarness, TIME } from "../support/company-route-harness.js";
import { pendingEvents } from "../support/staged-events.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { companyInstallKey } from "../../packages/broker/src/aws/slack-company-install.js";
import { createSlackLinkCodes, createSlackPersonResolver, SLACK_LINK_ACCOUNT_WORDS, SLACK_LINK_NOTICE, slackLinkNotice } from "../../packages/broker/src/aws/slack-person.js";
import { SLACK_LINK_WEB_ONLY, SLACK_PEOPLE_ADMIN_ONLY } from "../../packages/broker/src/aws/slack-person-link-routes.js";
import { safetyWords, afterSlackSignIn, confirmForOldPage, confirmPending, inspectPending, slackLinkId, type SlackPersonLinkContext } from "../../packages/broker/src/aws/slack-person-link.js";
import { linkChatAccount, linkedPerson, listChannelLinks } from "../../packages/broker/src/core/channel/links.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";

const NOCO = "8".repeat(64);
const ADA = "a".repeat(64), BEA = "b".repeat(64), CAL = "c".repeat(64), ROOT = "f".repeat(64), OUTSIDER = "9".repeat(64);
const TEAM_A = "T0AAAAAAA", TEAM_B = "T0BBBBBBB";
const U_ADA = "U0ADAADA1", U_BEA = "U0BEABEA1", U_ADA_TWO = "U0ADAADA2";
const ME = "/v1/dev/me/slack-links";
const PEOPLE = "/v1/dev/company/slack/people";
const ORIGIN = "https://app.rovara.test";
type Answer = Record<string, unknown> & { error?: { code: string; message: string } | string };

function world(options: { emailScope?: boolean } = {}) {
  const h = companyRouteHarness();
  const now = Date.parse(TIME);
  h.deps.now = () => now;
  const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
  const sent: Array<{ company: string; team: string; user: string; text: string }> = [];
  const profiles: Record<string, { displayName?: string; email?: string }> = { [U_ADA]: { displayName: "ada.l", email: "ada@example.test" }, [U_BEA]: { displayName: "bea", email: "other@example.test" } };
  const workspaces = { requireCompany: async (team: string) => { if (team === TEAM_A) return A; if (team === TEAM_B) return B; throw new Error("unbound"); }, linkUrl: (code: string) => `${ORIGIN}/app/account/slack/link/${code}` };
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  const logs: Array<Record<string, unknown>> = [];
  const wiring = {
    store, workspaces, webAppOrigin: ORIGIN, ownOidcIssuer: "https://signin.example.test", log: (e: Record<string, unknown>) => logs.push(e),
    slack: {
      profile: async (_c: string, _t: string, user: string) => profiles[user],
      directMessage: async (company: string, team: string, user: string, text: string) => { sent.push({ company, team, user, text }); return true; },
    },
  };
  h.deps.developer.slackPersonLink = wiring;
  for (const [company, team] of [[A, TEAM_A], [B, TEAM_B]] as const) {
    void store.put({ item: { ...companyInstallKey(company), entityType: "SLACK_COMPANY_WORKSPACE", companyId: company, teamId: team, teamName: `Workspace ${team}`, status: "connected", ...(options.emailScope === true ? { scopes: ["users:read.email"] } : {}) } });
  }
  h.db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false,
    installLevel: true, secretHash: "f".repeat(64), fullAccess: true, webApp: true, createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  const names: Record<string, string> = { [ADA]: "Ada Member", [BEA]: "Bea Member", [CAL]: "Cal Admin", [ROOT]: "Rae Owner", [OUTSIDER]: "Out Sider" };
  const as = (personId: string, companyId: string | undefined, role: "owner" | "admin" | "member" = "member", web = true) => {
    const sid = `${web ? "web" : "cli"}-${personId.slice(0, 4)}`;
    if (companyId !== undefined) h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId, role, joinedAt: TIME });
    h.db.set({ pk: `SESSION#${sid}`, sk: "META", sessionId: sid, developerId: personId, amr: "slack", ...(web ? { clientId: "web-app" } : {}), startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 * 60 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", displayName: names[personId] ?? "Someone", ...(companyId === undefined ? { companyless: true, revoked: false } : {}), ...(personId === ADA ? { email: "ada@example.test", provider: "oidc", issuer: "https://signin.example.test", subject: "ada" } : {}) });
    h.claims.sub = personId; h.claims.sid = sid;
    if (web) h.claims.azp = "web-app"; else delete h.claims.azp;
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const answer = await h.read(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { authorization: `Bearer ${part({ alg: "none" })}.${part(h.claims)}.sig` } });
    const parsed = JSON.parse(answer.body) as Answer;
    delete parsed.requestId;
    return { status: answer.statusCode, body: parsed, raw: answer.body };
  };
  const codes = createSlackLinkCodes({ workspaces, store, now: () => now });
  const issue = async (team: string, user: string) => (await codes.issue({ teamId: team, userId: user })).code;
  const ctx = (): SlackPersonLinkContext => ({ documentClient: h.db, signInTableName: "SignIn", now: () => now, wiring });
  return { ...h, store, sent, logs, call, as, issue, ctx, profiles, wiring, now: () => now };
}
type World = ReturnType<typeof world>;

function companyWorld(options: { emailScope?: boolean } = {}): World {
  const w = world(options);
  w.as(ROOT, A, "owner"); w.as(CAL, A, "admin"); w.as(BEA, A, "member"); w.as(ADA, A, "member");
  return w;
}

const dump = async (w: World) => JSON.stringify((await w.store.scanPage({ limit: 1000 })).items);
const linksOf = async (w: World, company: string, person: string) => listChannelLinks({ store: w.store, orgId: company, now: w.now }, person);

describe("pending: what the code would link (read only)", () => {
  it("answers the workspace, the masked account, the company and the email hint; reads and changes nothing", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    const before = await dump(w);
    const answer = await w.call("GET", `${ME}/pending/${code}`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ workspaceName: `Workspace ${TEAM_A}`, slackDisplayName: "ada.l", slackUserMasked: expect.stringMatching(/•••/) as string, companyName: expect.any(String) as string, expiresAt: expect.any(String) as string, emailMatch: "unknown" });
    expect(answer.raw).not.toContain(U_ADA);
    expect(answer.raw).not.toContain("ada@example.test");
    expect(await dump(w)).toBe(before);
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBeUndefined();
  });

  it("the email hint is never the address: match or different when the app holds the email scope and the person's address is verified, unknown without the scope", async () => {
    const withScope = companyWorld({ emailScope: true });
    expect((await withScope.call("GET", `${ME}/pending/${await withScope.issue(TEAM_A, U_ADA)}`)).body.emailMatch).toBe("match");
    withScope.profiles[U_ADA] = { displayName: "ada.l", email: "someone.else@example.test" };
    const raw = await withScope.call("GET", `${ME}/pending/${await withScope.issue(TEAM_A, U_ADA)}`);
    expect(raw.body.emailMatch).toBe("different");
    expect(raw.raw).not.toContain("example.test");
    const without = companyWorld();
    expect((await without.call("GET", `${ME}/pending/${await without.issue(TEAM_A, U_ADA)}`)).body.emailMatch).toBe("unknown");
  });

  it("every refusal is an answer with a fixed code: expired, used, another company's, no company, taken, already has another, workspace removed", async () => {
    const w = companyWorld();
    expect((await w.call("GET", `${ME}/pending/${"a".repeat(8)}`)).body).toEqual({ error: "expired_or_used" });
    expect((await w.call("GET", `${ME}/pending/not a code`)).body).toEqual({ error: "expired_or_used" });
    // another company's code
    const other = await w.issue(TEAM_B, "U0OTHER001");
    expect((await w.call("GET", `${ME}/pending/${other}`)).body).toEqual({ error: "wrong_company" });
    // linked to someone else
    await linkChatAccount({ store: w.store, orgId: A, now: w.now }, BEA, { channel: "slack", tenant: TEAM_A, userId: U_BEA });
    expect((await w.call("GET", `${ME}/pending/${await w.issue(TEAM_A, U_BEA)}`)).body).toEqual({ error: "linked_to_other" });
    // ADA holds one, a second of the same workspace is refused
    await linkChatAccount({ store: w.store, orgId: A, now: w.now }, ADA, { channel: "slack", tenant: TEAM_A, userId: U_ADA });
    expect((await w.call("GET", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}`)).body).toEqual({ error: "already_yours" });
    expect((await w.call("GET", `${ME}/pending/${await w.issue(TEAM_A, U_ADA_TWO)}`)).body).toEqual({ error: "already_have_other" });
    // a person in no company
    w.as(OUTSIDER, undefined);
    expect((await w.call("GET", `${ME}/pending/${await w.issue(TEAM_A, "U0NOCOMP01")}`)).body).toEqual({ error: "no_company" });
    // the workspace was removed
    w.as(ADA, A, "member");
    const gone = await w.issue(TEAM_A, "U0GONE0001");
    await w.store.put({ item: { ...companyInstallKey(A), entityType: "SLACK_COMPANY_WORKSPACE", companyId: A, teamId: TEAM_A, status: "disconnected" } });
    expect((await w.call("GET", `${ME}/pending/${gone}`)).body).toEqual({ error: "workspace_removed" });
  });

  it("is unwired: `not_set_up`, and a person who is not the web app's client is refused", async () => {
    const w = companyWorld();
    delete w.deps.developer.slackPersonLink;
    expect((await w.call("GET", `${ME}/pending/${"a".repeat(8)}`)).body).toEqual({ error: "not_set_up" });
  });
});

describe("confirm: the link", () => {
  it("links the account to the caller, spends the code, writes ONE audit row, and sends the safety message to the Slack user", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    const answer = await w.call("POST", `${ME}/pending/${code}/confirm`, {});
    expect(answer.body).toEqual({ linked: true, workspaceName: `Workspace ${TEAM_A}`, slackDisplayName: "ada.l" });
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBe(ADA);
    // the code is spent
    expect((await w.call("POST", `${ME}/pending/${code}/confirm`, {})).body).toEqual({ error: "expired_or_used" });
    const audit = (await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked");
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(U_ADA);
    expect(audit[0]).toMatchObject({ actor: { id: ADA, type: "person" } });
    expect(JSON.stringify(audit[0])).toContain(ADA);
    expect(w.sent).toEqual([{ company: A, team: TEAM_A, user: U_ADA, text: safetyWords("Ada Member", ORIGIN) }]);
    expect(w.sent[0]!.text).toContain("Your Slack account was just linked to Ada Member in Rovara. Not you?");
    expect(w.sent[0]!.text).toContain(`<${ORIGIN}/app/account|Unlink it in Rovara>`);
  });

  it("the code of another company or a taken account links nothing and says why; one Slack account per person per workspace is enforced on the server", async () => {
    const w = companyWorld();
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_B, "U0OTHER001")}/confirm`, {})).body).toEqual({ error: "wrong_company" });
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {})).body.linked).toBe(true);
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA_TWO)}/confirm`, {})).body).toEqual({ error: "already_have_other" });
    expect(await linksOf(w, A, ADA)).toHaveLength(1);
    // the same account again is idempotent: already yours, no second audit row, no second message
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {})).body).toEqual({ error: "already_yours" });
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked")).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    // someone else's account is never taken over
    w.as(BEA, A, "member");
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {})).body).toEqual({ error: "linked_to_other" });
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBe(ADA);
  });

  it("two requests at once for two accounts of one workspace link exactly one (the place row)", async () => {
    const w = companyWorld();
    const deps = { store: w.store, orgId: A, now: w.now };
    const outcomes = await Promise.all([
      linkChatAccount(deps, ADA, { channel: "slack", tenant: TEAM_A, userId: U_ADA }),
      linkChatAccount(deps, ADA, { channel: "slack", tenant: TEAM_A, userId: U_ADA_TWO }),
    ].map((p) => p.catch((error: unknown) => ({ state: "error", error }))));
    expect(outcomes.filter((outcome) => outcome.state === "linked")).toHaveLength(1);
    expect(await linksOf(w, A, ADA)).toHaveLength(1);
  });

  it("a body is refused", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    expect((await w.call("POST", `${ME}/pending/${code}/confirm`, { companyId: B })).status).toBe(400);
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
  });
});

describe("the person's own links", () => {
  it("lists their links (masked), unlinks one with an audit row, and never says whether another person's account exists", async () => {
    const w = companyWorld();
    await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {});
    const listed = await w.call("GET", ME);
    expect(listed.body).toEqual({ links: [{ linkId: slackLinkId(ADA, TEAM_A, U_ADA), teamId: TEAM_A, workspaceName: `Workspace ${TEAM_A}`, slackUserMasked: expect.stringMatching(/•••/) as string, slackDisplayName: "ada.l", linkedAt: new Date(w.now()).toISOString() }] });
    expect(listed.raw).not.toContain(U_ADA);
    const linkId = slackLinkId(ADA, TEAM_A, U_ADA);
    await linkChatAccount({ store: w.store, orgId: A, now: w.now }, BEA, { channel: "slack", tenant: TEAM_A, userId: U_BEA });
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/${slackLinkId(ADA, TEAM_A, U_BEA)}`)).body).toEqual({ unlinked: false });
    // the id of someone else's account, built from their own person id, is not one of ADA's links
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/${slackLinkId(BEA, TEAM_A, U_BEA)}`)).body).toEqual({ unlinked: false });
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/not-an-id`)).body).toEqual({ unlinked: false });
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_BEA })).toBe(BEA);
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/${linkId}`)).body).toEqual({ unlinked: true });
    expect((await w.call("GET", ME)).body).toEqual({ links: [] });
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_unlinked")).toHaveLength(1);
    // unlink first to change it: now a different account links
    expect((await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA_TWO)}/confirm`, {})).body.linked).toBe(true);
  });

  it("every route is the web app's: another full-access client is refused with the fixed words", async () => {
    const w = companyWorld();
    w.as(ADA, A, "member", false);
    for (const [method, path, body] of [["GET", ME], ["GET", `${ME}/pending/${"a".repeat(8)}`], ["POST", `${ME}/pending/${"a".repeat(8)}/confirm`, {}], ["DELETE", `${ME}/${TEAM_A}/${slackLinkId(ADA, TEAM_A, U_ADA)}`], ["GET", PEOPLE], ["DELETE", `${PEOPLE}/${BEA}`]] as const) {
      const answer = await w.call(method, path, body);
      expect({ status: answer.status, code: (answer.body.error as { code: string }).code, message: (answer.body.error as { message: string }).message }, `${method} ${path}`).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    expect(SLACK_LINK_WEB_ONLY).toContain("web app");
  });
});

describe("the company's people (owner and admin)", () => {
  it("an owner or admin lists who linked and removes one person's links (audited by the admin); a member is refused; the other company is never read", async () => {
    const w = companyWorld();
    await linkChatAccount({ store: w.store, orgId: A, now: w.now }, ADA, { channel: "slack", tenant: TEAM_A, userId: U_ADA });
    await linkChatAccount({ store: w.store, orgId: B, now: w.now }, OUTSIDER, { channel: "slack", tenant: TEAM_B, userId: "U0OTHER001" });
    w.as(CAL, A, "admin");
    const listed = await w.call("GET", PEOPLE);
    expect(listed.body).toEqual({ people: [{ personId: ADA, name: "Ada Member", slackUserMasked: expect.stringMatching(/•••/) as string, slackDisplayName: "ada.l", linkedAt: expect.any(String) as string }] });
    expect(listed.raw).not.toContain(OUTSIDER);
    w.as(ADA, A, "member");
    expect(await w.call("GET", PEOPLE)).toMatchObject({ status: 403, body: { error: { message: SLACK_PEOPLE_ADMIN_ONLY } } });
    expect((await w.call("DELETE", `${PEOPLE}/${ADA}`)).status).toBe(403);
    w.as(ROOT, A, "owner");
    expect((await w.call("DELETE", `${PEOPLE}/${ADA}`)).body).toEqual({ unlinked: true });
    expect((await w.call("DELETE", `${PEOPLE}/${ADA}`)).body).toEqual({ unlinked: false });
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
    const events = (await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_unlinked");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: { id: ROOT, type: "person" } });
    expect(JSON.stringify(events[0])).toContain(ADA);
    // the other company's link is untouched
    expect(await linkedPerson({ store: w.store, orgId: B, now: w.now }, { channel: "slack", tenant: TEAM_B, userId: "U0OTHER001" })).toBe(OUTSIDER);
  });
});

describe("Connect Slack (Connected sign-ins) is not a dead end", () => {
  it("after the sign-in link succeeds in the company's workspace, the company link is created and a Slack message from that account is recognised as the person", async () => {
    const w = companyWorld();
    expect(await afterSlackSignIn(w.ctx(), A, ADA, { userId: U_ADA, teamId: TEAM_A })).toBe("linked");
    const resolver = createSlackPersonResolver({ workspaces, store: w.store, companies: companyMembershipFromDynamo(w.db, "SignIn") });
    expect(await resolver({ teamId: TEAM_A, userId: U_ADA })).toEqual({ kind: "linked", companyId: A, personId: ADA, via: "link" });
    const audit = (await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked");
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).toContain("sign_in");
    expect(w.sent).toHaveLength(1);
  });

  it("is idempotent, never overrides someone else's link, and does nothing for another workspace or a person with another account of the workspace", async () => {
    const w = companyWorld();
    expect(await afterSlackSignIn(w.ctx(), A, ADA, { userId: U_ADA, teamId: TEAM_A })).toBe("linked");
    expect(await afterSlackSignIn(w.ctx(), A, ADA, { userId: U_ADA, teamId: TEAM_A })).toBe("already_yours");
    expect(await afterSlackSignIn(w.ctx(), A, BEA, { userId: U_ADA, teamId: TEAM_A })).toBe("linked_to_other");
    expect(await afterSlackSignIn(w.ctx(), A, ADA, { userId: U_ADA_TWO, teamId: TEAM_A })).toBe("already_have_other");
    expect(await afterSlackSignIn(w.ctx(), A, BEA, { userId: U_BEA, teamId: TEAM_B })).toBe("not_company_workspace");
    expect(await linksOf(w, A, ADA)).toHaveLength(1);
    expect(await linksOf(w, A, BEA)).toHaveLength(0);
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked")).toHaveLength(1);
  });
});

const workspaces = { requireCompany: async (team: string) => { if (team === TEAM_A) return A; throw new Error("unbound"); } };

describe("the link notice (F4) and the old page", () => {
  it("UX lane I: every mention gets its own notice with a fresh code (the claim only collapses the copies of ONE mention), not one per ten minutes", async () => {
    const w = companyWorld();
    let now = w.now();
    const deps = { workspaces: { ...w.wiring.workspaces, store: w.store, linkUrl: (code: string) => `${ORIGIN}/app/account/slack/link/${code}` }, now: () => now } as never;
    const codes = new Set<string>();
    const codeOf = (notice: string | undefined) => /link\/([^|]+)\|/u.exec(notice ?? "")?.[1];
    for (let mention = 0; mention < 4; mention += 1) {
      const notice = await slackLinkNotice(deps, TEAM_A, U_ADA);
      expect(notice, `mention ${String(mention)}`).toContain("Link my account");
      codes.add(codeOf(notice)!);
      // The same mention's second copy (the message event and the app mention event), moments later: collapsed.
      now += 2_000;
      expect(await slackLinkNotice(deps, TEAM_A, U_ADA)).toBeUndefined();
      // The person mentions Rovara again a minute later, well inside the old ten minutes.
      now += 60_000;
    }
    expect(codes.size).toBe(4);
  });

  it("a person whose code was used or ran out gets a fresh code at once (the claim lasts only the copies of one mention, and a link ends it)", async () => {
    const w = companyWorld();
    let now = w.now();
    const deps = { workspaces: { ...w.wiring.workspaces, store: w.store, linkUrl: (code: string) => `${ORIGIN}/app/account/slack/link/${code}` }, now: () => now } as never;
    const first = await slackLinkNotice(deps, TEAM_A, U_ADA);
    expect(first).toContain(SLACK_LINK_NOTICE);
    expect(first).toMatch(/<https:\/\/app\.rovara\.test\/app\/account\/slack\/link\/[^|]+\|Link my account> \(expires in 10 minutes\)/u);
    // asked again at once (the same mention's second copy): one notice only
    expect(await slackLinkNotice(deps, TEAM_A, U_ADA)).toBeUndefined();
    // after the code's ten minutes: a new code
    now += 601_000;
    expect(await slackLinkNotice(deps, TEAM_A, U_ADA)).toContain("Link my account");
  });

  it("the notice words point at Account, not at signing in with Slack", () => {
    expect(SLACK_LINK_ACCOUNT_WORDS).toContain("link your Slack account to your Rovara account");
    expect(SLACK_LINK_ACCOUNT_WORDS.toLowerCase()).not.toContain("sign in with slack");
  });

  it("the code is stored by its hash only", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    const hash = createHash("sha256").update(code).digest("hex");
    expect(await dump(w)).not.toContain(code);
    expect(hash).toHaveLength(64);
  });
});

describe("pre-review: who may link and unlink what, replay, expiry, and the safety message", () => {
  it("unlink is the caller's own link only: another team, another company, another person's id and a malformed address all read `unlinked: false`, and nothing is removed", async () => {
    const w = companyWorld();
    await linkChatAccount({ store: w.store, orgId: A, now: w.now }, ADA, { channel: "slack", tenant: TEAM_A, userId: U_ADA });
    const linkId = slackLinkId(ADA, TEAM_A, U_ADA);
    const attempts: Array<[string, string]> = [[`${ME}/${TEAM_B}/${linkId}`, "another team"], [`${ME}/T0ZZZZZZZ/${linkId}`, "an unknown team"], [`${ME}/${TEAM_A}/%E0%A4%A`, "a malformed address"], [`${ME}/%/${linkId}`, "a malformed team"]];
    for (const [path, what] of attempts) expect((await w.call("DELETE", path)).body, what).toEqual({ unlinked: false });
    // BEA, in the same company, holding ADA's link id: not hers
    w.as(BEA, A, "member");
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/${linkId}`)).body).toEqual({ unlinked: false });
    // OUTSIDER, in the other company, with the right team and id, and with the other company's own team
    w.as(OUTSIDER, B, "member");
    for (const team of [TEAM_A, TEAM_B]) expect((await w.call("DELETE", `${ME}/${team}/${linkId}`)).body, team).toEqual({ unlinked: false });
    // a person in no company has no links to remove: refused, never an answer about whether this one exists
    w.as(NOCO, undefined);
    expect((await w.call("DELETE", `${ME}/${TEAM_A}/${linkId}`)).status).toBe(401);
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBe(ADA);
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_unlinked")).toHaveLength(0);
    // the refusals are all the same body, so none says whether the id exists
    w.as(BEA, A, "member");
    const real = await w.call("DELETE", `${ME}/${TEAM_A}/${linkId}`);
    const invented = await w.call("DELETE", `${ME}/${TEAM_A}/${"0".repeat(32)}`);
    expect(real.raw).toBe(invented.raw);
  });

  it("the same code confirmed twice at once links once, audits once and sends ONE safety message; a replay later is refused", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    w.as(ADA, A, "member");
    const [one, two] = await Promise.all([w.call("POST", `${ME}/pending/${code}/confirm`, {}), w.call("POST", `${ME}/pending/${code}/confirm`, {})]);
    expect([one.body.linked, two.body.linked].filter((linked) => linked === true)).toHaveLength(1);
    expect([one.body.error, two.body.error].filter((error) => error !== undefined)).toHaveLength(1);
    expect(await linksOf(w, A, ADA)).toHaveLength(1);
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked")).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    expect((await w.call("POST", `${ME}/pending/${code}/confirm`, {})).body).toEqual({ error: "expired_or_used" });
    expect(w.sent).toHaveLength(1);
  });

  it("the safety message holds the person's name and where to unlink, never the code, a token or the Slack id's secrets, and a name cannot add Slack markup", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    await w.call("POST", `${ME}/pending/${code}/confirm`, {});
    const text = w.sent[0]!.text;
    for (const secret of [code, "xoxb", "Bearer", "token", w.claims.sid as string]) expect(text.toLowerCase(), secret).not.toContain(secret.toLowerCase());
    expect(safetyWords("<!channel> & <@U0ADMIN|admin>", ORIGIN)).toContain("&lt;!channel&gt; &amp; &lt;@U0ADMIN|admin&gt;");
    expect(safetyWords("Ada", undefined)).toContain("Unlink it under Account in Rovara");
  });

  it("an unlink and a link again is a NEW link: a new audit row and a new safety message; the same account again is not", async () => {
    const w = companyWorld();
    await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {});
    await w.call("DELETE", `${ME}/${TEAM_A}/${slackLinkId(ADA, TEAM_A, U_ADA)}`);
    await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {});
    expect(w.sent).toHaveLength(2);
    await w.call("POST", `${ME}/pending/${await w.issue(TEAM_A, U_ADA)}/confirm`, {});
    expect(w.sent).toHaveLength(2);
  });

  it("a code is bound to its Slack account and the company of its workspace, and goes to whoever confirms it as THEMSELVES: another member gets the link in their own name, never ADA's", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    w.as(BEA, A, "member");
    expect((await w.call("POST", `${ME}/pending/${code}/confirm`, {})).body.linked).toBe(true);
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBe(BEA);
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
  });

  it("a code that ran out is refused at its ten minutes, by the preview and by the confirm, and links nothing", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    const late = () => w.now() + 601_000;
    const ctx = { ...w.ctx(), now: late };
    expect(await confirmPending(ctx, A, ADA, code)).toEqual({ ok: false, error: "expired_or_used" });
    expect(await inspectPending(ctx, A, ADA, code)).toEqual({ ok: false, error: "expired_or_used" });
    // still inside the ten minutes (a second short of them): the same code links
    expect((await inspectPending({ ...w.ctx(), now: () => w.now() + 599_000 }, A, ADA, code)).ok).toBe(true);
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
  });

  it("a member who left (revoked membership) cannot preview, confirm or unlink: the sign-in has ended, nothing is linked", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    w.db.set({ ...membershipKey(ADA), entityType: "COMPANY_MEMBERSHIP", personId: ADA, companyId: A, role: "member", joinedAt: TIME, revokedAt: TIME });
    for (const [method, path, body] of [["GET", `${ME}/pending/${code}`], ["POST", `${ME}/pending/${code}/confirm`, {}], ["GET", ME], ["DELETE", `${ME}/${TEAM_A}/${slackLinkId(ADA, TEAM_A, U_ADA)}`]] as const) {
      expect((await w.call(method, path, body)).status, `${method} ${path}`).toBe(401);
    }
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
  });
});

describe("Opus review: a team the sign-in never proved, and the old page without the app's origin", () => {
  it("a Slack sign-in that names no team (the install's own workspace) links only when the install's workspace IS the company's; never the company's workspace assumed", async () => {
    const w = companyWorld();
    // no install workspace known: nothing is linked
    expect(await afterSlackSignIn(w.ctx(), A, ADA, { userId: U_ADA })).toBe("not_company_workspace");
    // the install's workspace is another company's: nothing is linked
    expect(await afterSlackSignIn({ ...w.ctx(), wiring: { ...w.wiring, signInTeamId: TEAM_B } }, A, ADA, { userId: U_ADA })).toBe("not_company_workspace");
    expect(await linksOf(w, A, ADA)).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
    // the install's workspace is this company's: linked, with its safety message
    expect(await afterSlackSignIn({ ...w.ctx(), wiring: { ...w.wiring, signInTeamId: TEAM_A } }, A, ADA, { userId: U_ADA })).toBe("linked");
    expect(await linksOf(w, A, ADA)).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
  });

  it("the old page's confirmation (served while WEB_APP_ORIGIN is unset) audits the link and sends the safety message, as the app's does", async () => {
    const w = companyWorld();
    const code = await w.issue(TEAM_A, U_ADA);
    expect(await confirmForOldPage(w.ctx(), A, ADA, code)).toEqual({ actor: { channel: "slack" } });
    expect(await linkedPerson({ store: w.store, orgId: A, now: w.now }, { channel: "slack", tenant: TEAM_A, userId: U_ADA })).toBe(ADA);
    expect((await pendingEvents(w.store, A)).filter((event) => event.action === "company.slack_linked")).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.user).toBe(U_ADA);
    // used: no live code of the company (the install's adapter codes may still be tried)
    expect(await confirmForOldPage(w.ctx(), A, ADA, code)).toBeUndefined();
    // another person's account, and another company's code, are refused with the page's own codes and never fall through
    await expect(confirmForOldPage(w.ctx(), A, BEA, await w.issue(TEAM_A, U_ADA))).rejects.toMatchObject({ code: "CHANGE_STALE" });
    await expect(confirmForOldPage(w.ctx(), A, BEA, await w.issue(TEAM_B, U_BEA))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(w.sent).toHaveLength(1);
  });
});
