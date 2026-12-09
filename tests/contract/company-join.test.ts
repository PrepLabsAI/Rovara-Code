// Join policy and request to join (auth and onboarding redesign 1209, item 23). Through the real developer dispatcher, the real sign-in service's operator events and the real join store, over one wire-level table
// double, with a fake Slack side. Two companies throughout. The negative cases come first in spirit: a guest or another workspace's person finds nothing, a plain member cannot approve, nobody approves their own request,
// no request or auto-join ever makes an admin, a company id of another company is refused, and every write needs the web app's own sign-in (a token, never a cookie).
import { describe, expect, it } from "vitest";
import { JOIN_DECLINE_COOLDOWN_DAYS, JOIN_REQUEST_DAYS, JOIN_WORDS, JoinAdminViewSchema, JoinFoundSchema, JoinOutcomeSchema, JoinOwnRequestsSchema } from "@preplabsai/rovara-code-api";
import { companyRouteHarness, TIME } from "../support/company-route-harness.js";
import { eventsOf } from "../support/staged-events.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { companyJoinThroughLambda } from "../../packages/broker/src/aws/company-join-routes.js";
import type { CompanyJoinSlack } from "../../packages/broker/src/aws/slack-company-join.js";
import { memberKindOfUserInfo } from "../../packages/broker/src/aws/slack-link-slack.js";
import { CompanyJoinStore, joinPolicyKey, joinRequestByPersonKey, joinRequestKey, safeJoinName, slackIdentityOf } from "../../packages/broker/src/developer/company-join.js";
import { CompanySignInStore, companyKey, companyMemberKey } from "../../packages/broker/src/developer/company-membership.js";
import { companyOperator } from "../../packages/broker/src/developer/company-operator.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";

const TEAM_A = "T0AAAAAAA", TEAM_B = "T0BBBBBBB", TEAM_X = "T0XXXXXXX";
const ROOT = "a".repeat(64), CAL = "b".repeat(64), MEM = "c".repeat(64), BOSS = "d".repeat(64);
const NEW = "1".repeat(64), GUEST = "2".repeat(64), OUTSIDE = "3".repeat(64), GITHUB = "4".repeat(64), SECOND = "5".repeat(64), STRANGER = "6".repeat(64);
const U = { ROOT: "U0ROOT001", CAL: "U0CAL0001", NEW: "U0NEW0001", GUEST: "U0GUEST01", OUTSIDE: "U0OUT0001", SECOND: "U0SECOND1", BOSS: "U0BOSS001", STRANGER: "U0STRANG1" };
const ORIGIN = "https://app.rovara.test";
const DAY = 86_400_000;
type Answer = Record<string, unknown> & { error?: { code: string; message: string } };
type Kind = "full" | "guest" | "outside" | "unknown";

function world() {
  const h = companyRouteHarness();
  let at = Date.parse(TIME);
  h.deps.now = () => at;
  const logs: Array<Record<string, unknown>> = [];
  const company = new CompanySignInStore({ documentClient: h.db, tableName: "SignIn", stateTableName: "State", now: () => at });
  const join = new CompanyJoinStore({ documentClient: h.db, tableName: "SignIn", now: () => at, company });
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  const events: Array<Record<string, unknown>> = [];
  const forward = companyJoinThroughLambda({ invoke: async (payload) => {
    const event = JSON.parse(Buffer.from(payload).toString("utf8")) as Record<string, unknown>;
    events.push(event);
    return { Payload: Buffer.from(JSON.stringify(await companyOperator({ store: company, join, now: () => at, log: (entry) => logs.push(entry) }, event))) };
  } });
  // The fake Slack side: which workspace is whose, what kind of member each account is, who linked in Slack, and what was sent.
  const slackState = {
    teams: { [TEAM_A]: A, [TEAM_B]: B } as Record<string, string>,
    connected: { [A]: TEAM_A, [B]: TEAM_B } as Record<string, string>,
    kinds: { [U.NEW]: "full", [U.GUEST]: "guest", [U.OUTSIDE]: "outside", [U.SECOND]: "full", [U.STRANGER]: "outside", [U.BOSS]: "full" } as Record<string, Kind>,
    links: { [ROOT]: { team: TEAM_A, user: U.ROOT }, [CAL]: { team: TEAM_A, user: U.CAL } } as Record<string, { team: string; user: string }>,
    sent: [] as Array<{ company: string; team: string; user: string; text: string }>,
    asked: [] as string[],
  };
  const slack: CompanyJoinSlack = {
    companyOfTeam: async (team) => slackState.teams[team],
    connectedTeam: async (companyId) => slackState.connected[companyId],
    memberKind: async (_c, _t, user) => { slackState.asked.push(user); return slackState.kinds[user] ?? "outside"; },
    linkedSlackUsers: async (_c, team, people) => people.flatMap((person) => (slackState.links[person]?.team === team ? [slackState.links[person].user] : [])),
    directMessage: async (companyId, team, user, text) => { slackState.sent.push({ company: companyId, team, user, text }); return true; },
  };
  h.deps.developer.companyJoin = { forward, slack, webAppOrigin: ORIGIN, log: (entry) => logs.push(entry) };
  h.db.set({ pk: "SIGNIN_CLIENTS", sk: "CLIENT#web-app", entityType: "SIGN_IN_CLIENT", clientId: "web-app", name: "Web App", audience: "web-app", redirectUris: ["https://cloud.example.com/callback"], loopback: false,
    installLevel: true, secretHash: "f".repeat(64), fullAccess: true, webApp: true, createdAt: TIME, updatedAt: TIME, updatedBy: "admin" });
  for (const [id, name] of [[A, "Acme"], [B, "Other Co"]] as const) h.db.set({ ...companyKey(id), entityType: "COMPANY", companyId: id, name, status: "active", createdAt: TIME, createdBy: "operator" });
  const names: Record<string, string> = { [ROOT]: "Rae Owner", [CAL]: "Cal Admin", [MEM]: "Mo Member", [BOSS]: "Bo Boss", [NEW]: "Nia New", [GUEST]: "Gus Guest", [OUTSIDE]: "Ola Outside", [GITHUB]: "Gil Hub", [SECOND]: "Sam Second", [STRANGER]: "Stan Stranger" };
  const member = (personId: string, companyId: string, role: "owner" | "admin" | "member", extra: Record<string, unknown> = {}) => {
    const row = { entityType: "COMPANY_MEMBERSHIP", personId, companyId, role, joinedAt: TIME, ...extra };
    h.db.set({ ...membershipKey(personId), ...row });
    h.db.set({ ...companyMemberKey(companyId, personId), ...row, entityType: "COMPANY_MEMBER_VIEW" });
  };
  /** A signed-in person: their session (the web app's, unless `web` is false), their sign-in record (a Slack sign-in of `team` and `user` unless given another way). */
  const as = (personId: string, options: { team?: string; user?: string; web?: boolean; provider?: "slack" | "github"; email?: string; companyless?: boolean } = {}) => {
    const web = options.web !== false;
    const sid = `${web ? "web" : "cli"}-${personId.slice(0, 4)}`;
    h.db.set({ pk: `SESSION#${sid}`, sk: "META", sessionId: sid, developerId: personId, amr: "slack", ...(web ? { clientId: "web-app" } : {}), startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 * 60 });
    const slackRecord = options.provider === "github" || options.team === undefined || options.user === undefined ? {}
      : { provider: "slack", issuer: "https://slack.com", subject: `${options.team}:${options.user}`, slackTeamId: options.team };
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", entityType: "DEVELOPER", developerId: personId, displayName: names[personId] ?? "Someone", revoked: false, ...(options.companyless === false ? {} : { companyless: true }),
      ...(options.provider === "github" ? { provider: "github", issuer: "https://github.com", subject: "12345" } : slackRecord), ...(options.email === undefined ? {} : { email: options.email }) });
    h.claims.sub = personId; h.claims.sid = sid;
    if (web) h.claims.azp = "web-app"; else delete h.claims.azp;
  };
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> | "none" = {}) => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const authorization = headers === "none" ? {} : { authorization: `Bearer ${part({ alg: "none" })}.${part(h.claims)}.sig` };
    const answer = await h.read(path, { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), headers: { ...authorization, ...(headers === "none" ? {} : headers) } });
    const parsed = JSON.parse(answer.body) as Answer;
    delete parsed.requestId;
    return { status: answer.statusCode, body: parsed, raw: answer.body };
  };
  const rows = (prefix: string) => h.db.find((row) => typeof row["pk"] === "string" && row["pk"].startsWith(prefix));
  // Company A: an owner, an admin and a member; company B: its own owner. The company A's Slack workspace is connected.
  member(ROOT, A, "owner"); member(CAL, A, "admin"); member(MEM, A, "member"); member(BOSS, B, "owner");
  return { ...h, company, join, slackState, events, logs, call, as, member, rows, advance: (ms: number) => { at += ms; }, now: () => at };
}
type World = ReturnType<typeof world>;

const FOUND = "/v1/dev/join/found", REQUESTS = "/v1/dev/join/requests", JOIN = "/v1/dev/join", ADMIN = "/v1/dev/company/join", POLICY = "/v1/dev/company/join/policy";
const decidePath = (person: string, verb: "approve" | "decline") => `${ADMIN}/requests/${person}/${verb}`;
const NEWBIE = { team: TEAM_A, user: U.NEW };

/** A person with no company who is a full member of company A's Slack workspace, signed in with Slack. */
function newcomer(w: World): World { w.as(NEW, NEWBIE); return w; }
const found = async (w: World) => JoinFoundSchema.parse((await w.call("GET", FOUND)).body);

describe("found for you: only a proved, full Slack member of a connected workspace", () => {
  it("shows the company's name and what the person may do, and nothing else (no people, no counts, no ids of Slack)", async () => {
    const w = newcomer(world());
    const answer = await w.call("GET", FOUND);
    expect(answer.status).toBe(200);
    expect(JoinFoundSchema.parse(answer.body)).toEqual({ companies: [{ companyId: A, companyName: "Acme", status: "can_request" }] });
    for (const secret of [U.NEW, TEAM_A, "members", ROOT, CAL, MEM]) expect(answer.raw).not.toContain(secret);
  });

  it("shows nothing to a Slack guest, a person from another workspace, a shared-channel stranger, or a person who signed in another way", async () => {
    const w = world();
    w.as(GUEST, { team: TEAM_A, user: U.GUEST });
    w.as(OUTSIDE, { team: TEAM_A, user: U.OUTSIDE });
    w.as(STRANGER, { team: TEAM_X, user: U.STRANGER });
    w.as(GITHUB, { provider: "github" });
    for (const person of [GUEST, OUTSIDE, STRANGER, GITHUB]) {
      w.as(person, person === GUEST ? { team: TEAM_A, user: U.GUEST } : person === OUTSIDE ? { team: TEAM_A, user: U.OUTSIDE } : person === STRANGER ? { team: TEAM_X, user: U.STRANGER } : { provider: "github" });
      const answer = await w.call("GET", FOUND);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ companies: [] });
    }
    // A guest and a person from another workspace cannot ask either: the same "not found" as any company that is not theirs.
    w.as(GUEST, { team: TEAM_A, user: U.GUEST });
    const ask = await w.call("POST", JOIN, { companyId: A });
    expect(ask.status).toBe(404);
    expect(ask.body.error?.message).toBe(JOIN_WORDS.notFound);
    expect(w.rows("COMPANY#").some((row) => row["entityType"] === "COMPANY_MEMBERSHIP" && row["personId"] === GUEST)).toBe(false);
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
  });

  it("trusts Slack's silence as no: a Slack that does not answer shows no company and takes no request", async () => {
    const w = newcomer(world());
    w.slackState.kinds[U.NEW] = "unknown";
    expect(await found(w)).toEqual({ companies: [] });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(404);
  });

  it("shows nothing when the workspace is not the company's connected workspace, the company is invite only, turned discovery off, or has a sign-in of its own", async () => {
    const w = newcomer(world());
    delete w.slackState.connected[A];
    expect(await found(w)).toEqual({ companies: [] });
    w.slackState.connected[A] = TEAM_A;
    expect((await found(w)).companies.length).toBe(1);
    w.as(ROOT, { team: TEAM_A, user: U.ROOT, companyless: false });
    expect((await w.call("PUT", POLICY, { policy: "invite_only" })).status).toBe(200);
    w.as(NEW, NEWBIE);
    expect(await found(w)).toEqual({ companies: [] });
    w.as(ROOT, { team: TEAM_A, user: U.ROOT, companyless: false });
    await w.call("PUT", POLICY, { policy: "request", discoverable: false });
    w.as(NEW, NEWBIE);
    expect(await found(w)).toEqual({ companies: [] });
    // Turning discovery off also stops a person who knows the company id: the same not-found.
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(404);
    w.as(ROOT, { team: TEAM_A, user: U.ROOT, companyless: false });
    await w.call("PUT", POLICY, { discoverable: true });
    w.db.set({ pk: `ORG#${A}#SIGNIN_ISSUER`, sk: "OIDC", entityType: "COMPANY_SIGNIN_ISSUER", issuer: "https://idp.example.test", enabled: true });
    w.as(NEW, NEWBIE);
    expect(await found(w)).toEqual({ companies: [] });
  });

  it("shows the company of the workspace the person proved, never another company's", async () => {
    const w = world();
    w.as(OUTSIDE, { team: TEAM_B, user: U.BOSS });
    w.slackState.kinds[U.BOSS] = "full";
    expect(await found(w)).toEqual({ companies: [{ companyId: B, companyName: "Other Co", status: "can_request" }] });
  });

  it("shows nothing to a person who already belongs to a company, live or ended", async () => {
    const w = world();
    w.as(MEM, { team: TEAM_A, user: U.NEW, companyless: false });
    expect(await found(w)).toEqual({ companies: [] });
    w.member(SECOND, A, "member", { revokedAt: TIME, revokedBy: ROOT });
    // A removed person's row stays, so the sign-in itself refuses them before any join route is reached; they are not companyless.
    w.as(SECOND, { team: TEAM_A, user: U.SECOND });
    expect((await w.call("GET", FOUND)).status).toBe(401);
  });

  it("counts each look per person per hour", async () => {
    const w = newcomer(world());
    for (let look = 0; look < 30; look++) expect((await w.call("GET", FOUND)).status).toBe(200);
    const refused = await w.call("GET", FOUND);
    expect(refused.status).toBe(429);
    expect(refused.body.error?.message).toBe(JOIN_WORDS.tooFast);
    w.advance(3_600_000);
    expect((await w.call("GET", FOUND)).status).toBe(200);
  });
});

describe("the join policy", () => {
  it("is invite only until Slack is connected, then request to join, and says it is the default", async () => {
    const w = world();
    delete w.slackState.connected[A];
    w.as(ROOT, { companyless: false });
    expect(JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body)).toEqual({ policy: "invite_only", policyIsDefault: true, discoverable: true, slackConnected: false, pendingCount: 0, requests: [] });
    w.slackState.connected[A] = TEAM_A;
    expect(JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body)).toMatchObject({ policy: "request", policyIsDefault: true, slackConnected: true });
  });

  it("is changed by an owner or admin only, with an audit event; a plain member and a person with no company are refused", async () => {
    const w = world();
    w.as(CAL, { companyless: false });
    const saved = await w.call("PUT", POLICY, { policy: "auto_join" });
    expect(saved.status).toBe(200);
    expect(JoinAdminViewSchema.parse(saved.body)).toMatchObject({ policy: "auto_join", policyIsDefault: false });
    expect(eventsOf(w.db, "company.join_policy_set").map((event) => ({ actor: event.actor, company: event.company, changes: event.changes }))).toEqual([
      { actor: { type: "person", id: CAL }, company: A, changes: [{ key: "policy", after: "auto_join", before: null }, { key: "discoverable", after: true, before: true }] },
    ]);
    for (const person of [MEM, NEW]) {
      w.as(person, { companyless: person === NEW });
      for (const [method, path, body] of [["GET", ADMIN], ["PUT", POLICY, { policy: "invite_only" }]] as const) {
        const answer = await w.call(method, path, body);
        expect(answer.status, `${person} ${method}`).toBe(403);
        expect(answer.body.error?.message).toBe(JOIN_WORDS.notAllowed);
      }
    }
    // The other company's owner acts on their own company only: A's policy is as the admin left it.
    w.as(BOSS, { companyless: false });
    expect((await w.call("PUT", POLICY, { policy: "invite_only" })).status).toBe(200);
    expect(w.db.get(joinPolicyKey(A).pk, "SETTING")?.["policy"]).toBe("auto_join");
    expect(w.db.get(joinPolicyKey(B).pk, "SETTING")?.["policy"]).toBe("invite_only");
  });

  it("takes no role and no other field: a body that names one is refused and nothing is saved", async () => {
    const w = world();
    w.as(ROOT, { companyless: false });
    for (const body of [{ policy: "auto_join", role: "admin" }, { policy: "admin" }, { role: "owner" }, {}, { policy: "request", discoverable: "yes" }, "not json"]) {
      const answer = await w.call("PUT", POLICY, body);
      expect(answer.status, JSON.stringify(body)).toBe(400);
    }
    expect(w.db.get(joinPolicyKey(A).pk, "SETTING")).toBeUndefined();
  });

  it("keeps a company with no chosen policy following the default when only discovery is switched", async () => {
    const w = world();
    w.as(ROOT, { companyless: false });
    await w.call("PUT", POLICY, { discoverable: false });
    expect(w.db.get(joinPolicyKey(A).pk, "SETTING")?.["policy"]).toBeUndefined();
    expect(JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body)).toMatchObject({ policy: "request", policyIsDefault: true, discoverable: false });
  });
});

describe("asking to join", () => {
  it("records a pending request, tells the owners and admins who linked Slack, and shows the person who was asked by number only", async () => {
    const w = newcomer(world());
    const asked = await w.call("POST", JOIN, { companyId: A });
    expect(asked.status).toBe(200);
    const outcome = JoinOutcomeSchema.parse(asked.body);
    expect(outcome).toMatchObject({ outcome: "requested", request: { companyId: A, companyName: "Acme", status: "pending", adminCount: 2 } });
    expect(Date.parse((outcome as { request: { expiresAt: string } }).request.expiresAt)).toBe(w.now() + JOIN_REQUEST_DAYS * DAY);
    expect(asked.raw).not.toContain(ROOT);
    expect(asked.raw).not.toContain(CAL);
    // The admins who linked Slack are messaged, once; the message names the person and the company and links to People.
    expect(w.slackState.sent.map((message) => message.user).sort()).toEqual([U.CAL, U.ROOT]);
    expect(w.slackState.sent[0]!.text).toBe(JOIN_WORDS.adminDm("Nia New", "Acme", `${ORIGIN}/app/people`));
    // Asking again while waiting changes nothing and messages nobody.
    const again = await w.call("POST", JOIN, { companyId: A });
    expect(again.status).toBe(200);
    expect(w.slackState.sent.length).toBe(2);
    expect(eventsOf(w.db, "company.join_requested").length).toBe(1);
    // The person has no access: no membership, and the company's people do not include them.
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(w.db.get(companyMemberKey(A, NEW).pk, companyMemberKey(A, NEW).sk)).toBeUndefined();
    expect((await found(w)).companies).toEqual([{ companyId: A, companyName: "Acme", status: "pending" }]);
  });

  it("shows the owner and admin the person's name and signal, not a Slack id; the email only when the provider verified it", async () => {
    const w = newcomer(world());
    await w.call("POST", JOIN, { companyId: A });
    w.as(CAL, { companyless: false });
    const view = JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body);
    expect(view.pendingCount).toBe(1);
    expect(view.requests).toEqual([{ personId: NEW, name: "Nia New", method: "Slack", signal: "In your Slack workspace", requestedAt: expect.any(String) as string, expiresAt: expect.any(String) as string }]);
    expect(JSON.stringify(view)).not.toContain(U.NEW);
  });

  it("refuses a company id other than the one the person's own sign-in proves, in the same words as any company that is not theirs", async () => {
    const w = newcomer(world());
    for (const body of [{ companyId: B }, { companyId: "org_00000000000000000000" }, { companyId: "x" }, { companyId: A, role: "admin" }, {}, { companyId: A, personId: ROOT }]) {
      const answer = await w.call("POST", JOIN, body);
      expect([400, 404], JSON.stringify(body)).toContain(answer.status);
      if (answer.status === 404) expect(answer.body.error?.message).toBe(JOIN_WORDS.notFound);
    }
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
  });

  it("says in plain words that a person already in a company cannot join another (one company per person), and the same for an ended membership", async () => {
    const w = world();
    w.as(MEM, { team: TEAM_A, user: U.NEW, companyless: false });
    const live = await w.call("POST", JOIN, { companyId: B });
    expect(live.status).toBe(409);
    expect(live.body.error?.message).toBe(JOIN_WORDS.alreadyInCompany);
    w.member(SECOND, A, "member", { revokedAt: TIME, revokedBy: ROOT });
    w.as(SECOND, { team: TEAM_A, user: U.SECOND });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(401);
    // The store says it too, whatever the route let through.
    expect(await w.join.request({ personId: SECOND, companyId: A, signal: { kind: "slack", teamId: TEAM_A, slackUserId: U.SECOND }, defaultPolicy: "request" })).toEqual({ ok: false, error: "membership_ended" });
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
  });

  it("refuses at the store too: no membership may stand in the way, whatever the broker said", async () => {
    const w = newcomer(world());
    w.member(NEW, B, "member");
    const reply = await w.join.request({ personId: NEW, companyId: A, signal: { kind: "slack", teamId: TEAM_A, slackUserId: U.NEW }, defaultPolicy: "request" });
    expect(reply).toEqual({ ok: false, error: "already_member" });
  });

  it("refuses at the store when the Slack identity named is not the one on the person's own sign-in record", async () => {
    const w = newcomer(world());
    for (const signal of [{ kind: "slack" as const, teamId: TEAM_A, slackUserId: "U0OTHER01" }, { kind: "slack" as const, teamId: TEAM_B, slackUserId: U.NEW }]) {
      expect(await w.join.request({ personId: NEW, companyId: A, signal, defaultPolicy: "request" })).toEqual({ ok: false, error: "not_found" });
    }
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
  });

  it("refuses at the store a company that is invite only, and a company that is on auto-join (that is a join, not a request)", async () => {
    const w = newcomer(world());
    const signal = { kind: "slack" as const, teamId: TEAM_A, slackUserId: U.NEW };
    expect(await w.join.request({ personId: NEW, companyId: A, signal, defaultPolicy: "invite_only" })).toEqual({ ok: false, error: "closed" });
    w.as(ROOT, { companyless: false });
    await w.call("PUT", POLICY, { policy: "auto_join" });
    expect(await w.join.request({ personId: NEW, companyId: A, signal, defaultPolicy: "request" })).toEqual({ ok: false, error: "use_join" });
  });

  it("limits a person to three requests waiting at once, and ten asks an hour", async () => {
    const w = newcomer(world());
    const signal = { kind: "slack" as const, teamId: TEAM_A, slackUserId: U.NEW };
    const companies = ["b", "c", "d"].map((letter) => `org_${letter.repeat(20)}`);
    for (const id of companies) {
      w.db.set({ ...companyKey(id), entityType: "COMPANY", companyId: id, name: id, status: "active", createdAt: TIME, createdBy: "operator" });
      const row = { entityType: "COMPANY_JOIN_REQUEST", companyId: id, personId: NEW, status: "pending", requestedAt: TIME, validUntil: Math.floor(w.now() / 1000) + 86_400, askAgainAt: Math.floor(w.now() / 1000) + 86_400, signal, name: "Nia New", expiresAt: Math.floor(w.now() / 1000) + 9 * 86_400 };
      w.db.set({ ...joinRequestKey(id, NEW), ...row });
      w.db.set({ ...joinRequestByPersonKey(NEW, id), ...row, entityType: "COMPANY_JOIN_REQUEST_VIEW" });
    }
    expect(await w.join.request({ personId: NEW, companyId: A, signal, defaultPolicy: "request" })).toEqual({ ok: false, error: "too_many_open" });
    // Ten asks an hour, over every company: the eleventh is "too fast" before anything is read.
    const fresh = newcomer(world());
    for (let ask = 0; ask < 10; ask++) await fresh.join.request({ personId: NEW, companyId: B, signal, defaultPolicy: "request" });
    expect(await fresh.join.request({ personId: NEW, companyId: A, signal, defaultPolicy: "request" })).toEqual({ ok: false, error: "rate_limited" });
  });
});

describe("deciding", () => {
  const asked = async () => { const w = newcomer(world()); await w.call("POST", JOIN, { companyId: A }); w.slackState.sent.length = 0; return w; };

  it("approving makes the person a plain member of this company, once, with an audit event and a message to them", async () => {
    const w = await asked();
    w.as(CAL, { companyless: false });
    const done = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ decided: "approved" });
    const membership = w.db.get(membershipKey(NEW).pk, "COMPANY");
    expect(membership).toMatchObject({ personId: NEW, companyId: A, role: "member", joinedVia: "request" });
    expect(w.db.get(companyMemberKey(A, NEW).pk, companyMemberKey(A, NEW).sk)).toMatchObject({ role: "member", entityType: "COMPANY_MEMBER_VIEW" });
    expect(eventsOf(w.db, "company.join_approved").map((event) => ({ actor: event.actor, targets: event.targets, company: event.company, changes: event.changes }))).toEqual([
      { actor: { type: "person", id: CAL }, targets: [{ type: "person", id: NEW }], company: A, changes: [{ key: "role", after: "member" }] },
    ]);
    expect(w.slackState.sent).toEqual([{ company: A, team: TEAM_A, user: U.NEW, text: JOIN_WORDS.approvedDm("Acme") }]);
    // The person's own screen says so; a second approval changes nothing.
    w.as(NEW, NEWBIE);
    expect(JoinOwnRequestsSchema.parse((await w.call("GET", REQUESTS)).body).requests[0]).toMatchObject({ companyId: A, status: "approved" });
    w.as(ROOT, { companyless: false });
    const second = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(second.status).toBe(409);
    expect(second.body.error?.message).toBe(JOIN_WORDS.alreadyDecided);
  });

  it("never makes an admin or an owner: the role is always member, whoever approves, and no body can name one", async () => {
    const w = await asked();
    w.as(ROOT, { companyless: false });
    for (const body of [{ role: "admin" }, { role: "owner" }, { asRole: "admin" }, { decided: "approved" }]) {
      const refused = await w.call("POST", decidePath(NEW, "approve"), body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
    }
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect((await w.call("POST", decidePath(NEW, "approve"), {})).status).toBe(200);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")?.["role"]).toBe("member");
    // The store has no way to name a role either: an operator event with one is refused whole.
    const operator = await companyOperator({ store: w.company, join: w.join, now: w.now, log: () => undefined }, { kind: "company-join-decide", companyId: A, personId: SECOND, createdBy: ROOT, decision: "approve", slackCheck: "full_member", role: "admin" });
    expect(operator).toEqual({ ok: false, error: "invalid_request" });
  });

  it("is refused to a plain member, to a person with no company, and to an owner of another company; nothing changes", async () => {
    const w = await asked();
    for (const person of [MEM, NEW, BOSS]) {
      w.as(person, { companyless: person === NEW });
      for (const verb of ["approve", "decline"] as const) {
        const answer = await w.call("POST", decidePath(NEW, verb), {});
        // The other company's owner is an admin of a company that has no such request: the same not-found as for a person who was never asked.
        expect(answer.status, `${person} ${verb}`).toBe(person === BOSS ? 404 : 403);
      }
    }
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(w.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk)?.["status"]).toBe("pending");
  });

  it("refuses the store's decision from anyone who is not a live owner or admin of that company, including with a forged actor", async () => {
    const w = await asked();
    for (const actor of [MEM, BOSS, NEW, "9".repeat(64)]) {
      expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: actor }), actor).toMatchObject({ ok: false });
    }
    // A plain member is refused by the store's own role check, in its own word (the transaction's role fence is the second wall).
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: MEM })).toEqual({ ok: false, error: "forbidden" });
    expect(await w.join.setPolicy({ companyId: A, createdBy: MEM, policy: "auto_join" })).toEqual({ ok: false, error: "forbidden" });
    expect(w.db.get(joinPolicyKey(A).pk, joinPolicyKey(A).sk)).toBeUndefined();
    w.member(ROOT, A, "owner", { revokedAt: TIME, revokedBy: CAL });
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "forbidden" });
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
  });

  it("does not let a person approve or decline their own request, at the route or the store", async () => {
    const w = await asked();
    w.as(NEW, NEWBIE);
    for (const verb of ["approve", "decline"] as const) expect((await w.call("POST", decidePath(NEW, verb), {})).status).toBe(403);
    // Even an owner with a request of their own (a state the product does not make) cannot decide it.
    w.member(ROOT, A, "owner");
    expect(await w.join.decide({ companyId: A, personId: ROOT, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "own_request" });
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: NEW })).toEqual({ ok: false, error: "own_request" });
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
  });

  it("does not cross companies: an admin of A cannot decide a request to B, and a person id from B is not found in A", async () => {
    const w = world();
    // A request to company B, made by a person from B's workspace.
    w.as(OUTSIDE, { team: TEAM_B, user: U.BOSS });
    w.slackState.kinds[U.BOSS] = "full";
    expect((await w.call("POST", JOIN, { companyId: B })).status).toBe(200);
    w.as(ROOT, { companyless: false });
    for (const verb of ["approve", "decline"] as const) {
      const answer = await w.call("POST", decidePath(OUTSIDE, verb), {});
      expect(answer.status).toBe(404);
      expect(answer.body.error?.message).toBe(JOIN_WORDS.notFoundRequest);
    }
    expect(JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body).requests).toEqual([]);
    expect(w.db.get(joinRequestKey(B, OUTSIDE).pk, joinRequestKey(B, OUTSIDE).sk)?.["status"]).toBe("pending");
    // The store, asked directly with A's admin and B's company, refuses.
    expect(await w.join.decide({ companyId: B, personId: OUTSIDE, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "forbidden" });
    // A request to B cannot be cancelled by naming A, and the person cannot cancel a company they never asked.
    w.as(OUTSIDE, { team: TEAM_B, user: U.BOSS });
    expect((await w.call("DELETE", `${REQUESTS}/${A}`)).status).toBe(404);
  });

  it("checks the person's Slack standing again at approval: a guest now, another workspace, or a Slack that does not answer is not approved", async () => {
    const w = await asked();
    w.as(ROOT, { companyless: false });
    for (const kind of ["guest", "outside"] as const) {
      w.slackState.kinds[U.NEW] = kind;
      const answer = await w.call("POST", decidePath(NEW, "approve"), {});
      expect(answer.status).toBe(403);
      expect(answer.body.error?.message).toBe(JOIN_WORDS.noLongerInSlack);
    }
    w.slackState.kinds[U.NEW] = "unknown";
    const unreachable = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(unreachable.status).toBe(503);
    expect(unreachable.body.error?.message).toBe(JOIN_WORDS.slackUnreachable);
    w.slackState.kinds[U.NEW] = "full";
    w.slackState.teams[TEAM_A] = B;
    expect((await w.call("POST", decidePath(NEW, "approve"), {})).status).toBe(403);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    // A decline needs no such check.
    expect((await w.call("POST", decidePath(NEW, "decline"), {})).status).toBe(200);
  });

  it("refuses an approval that carries no Slack check, at the sign-in service", async () => {
    const w = await asked();
    const reply = await companyOperator({ store: w.company, join: w.join, now: w.now, log: () => undefined }, { kind: "company-join-decide", companyId: A, personId: NEW, createdBy: ROOT, decision: "approve" });
    expect(reply).toEqual({ ok: false, error: "invalid_request" });
  });

  it("declining tells the person, gives no access, and holds a new request for 7 days", async () => {
    const w = await asked();
    w.as(ROOT, { companyless: false });
    expect((await w.call("POST", decidePath(NEW, "decline"), {})).body).toEqual({ decided: "declined" });
    expect(w.slackState.sent).toEqual([{ company: A, team: TEAM_A, user: U.NEW, text: JOIN_WORDS.declinedDm("Acme") }]);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(eventsOf(w.db, "company.join_declined").length).toBe(1);
    w.as(NEW, NEWBIE);
    const waiting = await found(w);
    expect(waiting.companies[0]).toMatchObject({ companyId: A, status: "wait", askAgainAt: new Date(w.now() + JOIN_DECLINE_COOLDOWN_DAYS * DAY).toISOString() });
    const early = await w.call("POST", JOIN, { companyId: A });
    expect(early.status).toBe(429);
    expect(early.body.error?.message).toBe(JOIN_WORDS.askAgainLater);
    w.advance(JOIN_DECLINE_COOLDOWN_DAYS * DAY + 1000);
    expect((await found(w)).companies[0]).toMatchObject({ status: "can_request" });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
    expect(eventsOf(w.db, "company.join_requested").length).toBe(2);
  });

  it("lets a request expire after 14 days: it shows as expired, cannot be approved, and the person may ask again", async () => {
    const w = await asked();
    w.advance(JOIN_REQUEST_DAYS * DAY + 1000);
    w.as(ROOT, { companyless: false });
    const view = JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body);
    expect(view).toMatchObject({ pendingCount: 0, requests: [] });
    const late = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(late.status).toBe(409);
    expect(late.body.error?.message).toBe(JOIN_WORDS.expired);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    w.as(NEW, NEWBIE);
    expect(JoinOwnRequestsSchema.parse((await w.call("GET", REQUESTS)).body).requests[0]).toMatchObject({ status: "expired" });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
  });

  it("does not approve a person who got a membership elsewhere while they waited", async () => {
    const w = await asked();
    w.member(NEW, B, "member");
    w.as(ROOT, { companyless: false });
    const answer = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(answer.status).toBe(409);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")?.["companyId"]).toBe(B);
  });

  it("does not approve a person whose sign-in was linked into another person (or turned off or deleted) while they waited, closes the request, and says so, at the store and inside the transaction", async () => {
    const w = await asked();
    const record = w.db.get(`DEVELOPER#${NEW}`, "META")!;
    const requestRow = () => w.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk);
    const viewRow = () => w.db.get(joinRequestByPersonKey(NEW, A).pk, joinRequestByPersonKey(NEW, A).sk);
    w.as(ROOT, { companyless: false });
    // Linked into another person: refused in clear words, the request is closed (both rows), the person is no member, and a second try reads as answered.
    w.db.set({ ...record, mergedInto: SECOND });
    const refused = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain(JOIN_WORDS.requesterGone);
    expect(requestRow()).toMatchObject({ status: "cancelled", decidedAt: expect.any(String) as string });
    expect(requestRow()).not.toHaveProperty("decidedBy");
    expect(viewRow()).toMatchObject({ status: "cancelled" });
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(eventsOf(w.db, "company.join_cancelled")).toHaveLength(1);
    expect(eventsOf(w.db, "company.join_approved")).toEqual([]);
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT })).toMatchObject({ ok: false, error: "already_decided" });
    // Turned off, and deleted: the same, each on its own fresh request.
    for (const gone of [{ ...record, revoked: true }, undefined]) {
      const again = await asked();
      if (gone === undefined) again.db.delete(`DEVELOPER#${NEW}`, "META"); else again.db.set(gone);
      again.as(ROOT, { companyless: false });
      expect(await again.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "requester_gone" });
      expect(again.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk)).toMatchObject({ status: "cancelled" });
      expect(again.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    }
    // The link lands between the store's read and the commit: the transaction's own check refuses it, and the request is closed all the same.
    const late = await asked();
    late.as(ROOT, { companyless: false });
    const send = late.db.send.bind(late.db);
    let linked = false;
    late.db.send = async (command: { constructor: { name: string } }) => {
      if (!linked && command.constructor.name === "TransactWriteCommand") { linked = true; late.db.set({ ...record, mergedInto: SECOND }); }
      return send(command as never);
    };
    expect(await late.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "requester_gone" });
    expect(late.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(late.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk)).toMatchObject({ status: "cancelled" });
    expect(eventsOf(late.db, "company.join_approved")).toEqual([]);
  });

  it("a decline of a request from a person who is gone is still a decline (only an approval is refused)", async () => {
    const w = await asked();
    w.db.set({ ...w.db.get(`DEVELOPER#${NEW}`, "META")!, mergedInto: SECOND });
    w.as(ROOT, { companyless: false });
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "decline", createdBy: ROOT })).toMatchObject({ ok: true, outcome: "declined" });
  });

  it("closes a gone person's request only in one write with the actor still an owner or admin and the sign-in still gone", async () => {
    // Each case: the sign-in is linked away at the read, then something changes just before the closing write lands. The request stays pending and no event is written.
    const cases: Array<[string, (w: Awaited<ReturnType<typeof asked>>, record: Record<string, unknown>) => void]> = [
      ["the actor lost the admin role", (w) => { w.db.set({ ...w.db.get(membershipKey(ROOT).pk, membershipKey(ROOT).sk)!, role: "member" }); }],
      ["the actor's membership was ended", (w) => { w.db.set({ ...w.db.get(membershipKey(ROOT).pk, membershipKey(ROOT).sk)!, revokedAt: "2026-01-01T00:00:00.000Z" }); }],
      ["the sign-in came back", (w, record) => { w.db.set({ ...record }); }],
    ];
    for (const [name, change] of cases) {
      const w = await asked();
      const record = w.db.get(`DEVELOPER#${NEW}`, "META")!;
      w.db.set({ ...record, mergedInto: SECOND });
      w.as(ROOT, { companyless: false });
      const send = w.db.send.bind(w.db);
      let changed = false;
      w.db.send = async (command: { constructor: { name: string } }) => {
        if (!changed && command.constructor.name === "TransactWriteCommand") { changed = true; change(w, record); }
        return send(command as never);
      };
      const reply = await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT });
      expect(reply, name).toMatchObject({ ok: false });
      expect(reply, name).not.toMatchObject({ error: "requester_gone" });
      expect(w.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk), name).toMatchObject({ status: "pending" });
      expect(w.db.get(joinRequestByPersonKey(NEW, A).pk, joinRequestByPersonKey(NEW, A).sk), name).toMatchObject({ status: "pending" });
      expect(eventsOf(w.db, "company.join_cancelled"), name).toEqual([]);
      expect(w.db.get(membershipKey(NEW).pk, "COMPANY"), name).toBeUndefined();
    }
  });

  it("a member, or an admin of another company, cannot close someone's request by approving it", async () => {
    const w = await asked();
    w.db.set({ ...w.db.get(`DEVELOPER#${NEW}`, "META")!, mergedInto: SECOND });
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: MEM })).toMatchObject({ ok: false, error: "forbidden" });
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: BOSS })).toMatchObject({ ok: false, error: "forbidden" });
    expect(w.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk)).toMatchObject({ status: "pending" });
    expect(eventsOf(w.db, "company.join_cancelled")).toEqual([]);
  });

  it("lets one of two decisions at the same time win, and the other change nothing", async () => {
    const w = await asked();
    const [one, two] = await Promise.all([
      w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT }),
      w.join.decide({ companyId: A, personId: NEW, decision: "decline", createdBy: CAL }),
    ]);
    expect([one.ok, two.ok].filter(Boolean).length).toBe(1);
    expect(eventsOf(w.db).filter((event) => event.action === "company.join_approved" || event.action === "company.join_declined").length).toBe(1);
  });
});

describe("cancelling and asking again", () => {
  it("lets the person take back their request, waits an hour before the next, and tells the admins nothing more", async () => {
    const w = newcomer(world());
    await w.call("POST", JOIN, { companyId: A });
    const cancelled = await w.call("DELETE", `${REQUESTS}/${A}`);
    expect(cancelled.body).toEqual({ cancelled: true });
    expect(eventsOf(w.db, "company.join_cancelled").length).toBe(1);
    w.as(ROOT, { companyless: false });
    expect(JoinAdminViewSchema.parse((await w.call("GET", ADMIN)).body).pendingCount).toBe(0);
    expect((await w.call("POST", decidePath(NEW, "approve"), {})).status).toBe(409);
    w.as(NEW, NEWBIE);
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(429);
    w.advance(3_600_000 + 1000);
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
  });

  it("says not found for a request that is not there, for another person's, and for a malformed id", async () => {
    const w = newcomer(world());
    for (const target of [A, B, "nonsense"]) expect((await w.call("DELETE", `${REQUESTS}/${target}`)).status, target).toBe(404);
    // Another person's request cannot be reached: the route always names the caller.
    w.as(SECOND, { team: TEAM_A, user: U.SECOND });
    await w.call("POST", JOIN, { companyId: A });
    w.as(NEW, NEWBIE);
    expect((await w.call("DELETE", `${REQUESTS}/${A}`)).status).toBe(404);
    expect(w.db.get(joinRequestKey(A, SECOND).pk, joinRequestKey(A, SECOND).sk)?.["status"]).toBe("pending");
  });
});

describe("auto-join (an admin's choice, never the default, never an admin)", () => {
  it("joins the person as a plain member at once, with an audit event, and settles a request that was waiting", async () => {
    const w = newcomer(world());
    await w.call("POST", JOIN, { companyId: A });
    w.as(ROOT, { companyless: false });
    await w.call("PUT", POLICY, { policy: "auto_join" });
    w.as(NEW, NEWBIE);
    expect((await found(w)).companies[0]).toMatchObject({ status: "pending" });
    const joined = await w.call("POST", JOIN, { companyId: A });
    expect(JoinOutcomeSchema.parse(joined.body)).toEqual({ outcome: "joined", companyId: A, companyName: "Acme", role: "member" });
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toMatchObject({ role: "member", joinedVia: "auto_join", companyId: A });
    expect(eventsOf(w.db, "company.joined_auto").length).toBe(1);
    expect(w.db.get(joinRequestKey(A, NEW).pk, joinRequestKey(A, NEW).sk)).toMatchObject({ status: "approved", decidedBy: "auto-join" });
    // They are in one company now: another ask is refused in plain words.
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(409);
  });

  it("is never what an unchosen or request-only company does", async () => {
    const w = newcomer(world());
    const signal = { kind: "slack" as const, teamId: TEAM_A, slackUserId: U.NEW };
    expect(await w.join.joinAuto({ personId: NEW, companyId: A, signal })).toEqual({ ok: false, error: "closed" });
    w.as(ROOT, { companyless: false });
    await w.call("PUT", POLICY, { policy: "request" });
    expect(await w.join.joinAuto({ personId: NEW, companyId: A, signal })).toEqual({ ok: false, error: "closed" });
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
  });

  it("does not join a guest, a person from another workspace, or a person already in a company", async () => {
    const w = world();
    w.as(ROOT, { companyless: false });
    await w.call("PUT", POLICY, { policy: "auto_join" });
    w.as(GUEST, { team: TEAM_A, user: U.GUEST });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(404);
    w.as(STRANGER, { team: TEAM_X, user: U.STRANGER });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(404);
    w.as(MEM, { team: TEAM_A, user: U.NEW, companyless: false });
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(409);
    for (const person of [GUEST, STRANGER]) expect(w.db.get(membershipKey(person).pk, "COMPANY")).toBeUndefined();
  });
});

describe("every write needs the web app's own token (a cookie or another client has no way in)", () => {
  const WRITES: Array<[string, string, unknown]> = [["POST", JOIN, { companyId: A }], ["DELETE", `${REQUESTS}/${A}`, undefined], ["PUT", POLICY, { policy: "auto_join" }], ["POST", decidePath(NEW, "approve"), {}], ["POST", decidePath(NEW, "decline"), {}]];
  const READS: Array<[string, string]> = [["GET", FOUND], ["GET", REQUESTS], ["GET", ADMIN]];

  it("refuses a sign-in that is not the web app's own, on every route, and changes nothing", async () => {
    const w = newcomer(world());
    await w.call("POST", JOIN, { companyId: A });
    w.as(ROOT, { companyless: false, web: false });
    const before = JSON.stringify(w.rows(""));
    for (const [method, path, body] of WRITES) {
      const answer = await w.call(method, path, body);
      expect(answer.status, `${method} ${path}`).toBe(403);
    }
    for (const [method, path] of READS) expect((await w.call(method, path)).status, path).toBe(403);
    expect(JSON.stringify(w.rows(""))).toBe(before);
  });

  it("refuses a request with no token, even one that carries a cookie (the way a form posted from another site arrives)", async () => {
    const w = newcomer(world());
    w.as(ROOT, { companyless: false });
    for (const [method, path, body] of WRITES) {
      const answer = await w.call(method, path, body, "none");
      expect(answer.status, `${method} ${path}`).toBe(401);
      const cookie = await w.call(method, path, body, { cookie: "__Host-agentx_review_session=abc; __Host-agentx_review_csrf=def", authorization: "" });
      expect(cookie.status, `${method} ${path} cookie`).toBe(401);
    }
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
    expect(w.rows("COMPANY#").some((row) => row["entityType"] === "COMPANY_MEMBERSHIP" && row["personId"] === NEW)).toBe(false);
  });

  it("is unknown without the wiring and for methods and paths it does not serve", async () => {
    const w = newcomer(world());
    expect((await w.call("DELETE", FOUND)).status).toBe(404);
    expect((await w.call("PUT", JOIN, { companyId: A })).status).toBe(404);
    expect((await w.call("GET", `${ADMIN}/requests/${NEW}/approve`)).status).toBe(404);
    delete w.deps.developer.companyJoin;
    expect((await w.call("GET", FOUND)).status).toBe(404);
  });
});

describe("the sign-in service's own rules", () => {
  it("takes no unknown field, no role, and a company that is not a real one", async () => {
    const w = world();
    const op = (event: unknown) => companyOperator({ store: w.company, join: w.join, now: w.now, log: () => undefined }, event);
    const signal = { kind: "slack", teamId: TEAM_A, slackUserId: U.NEW };
    for (const event of [
      { kind: "company-join-request", companyId: A, personId: NEW, signal, defaultPolicy: "request", role: "admin" },
      { kind: "company-join-request", companyId: A, personId: NEW, signal, defaultPolicy: "auto_join" },
      { kind: "company-join-auto", companyId: A, personId: NEW, signal: { ...signal, role: "admin" } },
      { kind: "company-join-policy-set", companyId: A, createdBy: ROOT, policy: "auto_join", role: "admin" },
      { kind: "company-join-request", companyId: "org_default", personId: NEW, signal, defaultPolicy: "request" },
    ]) expect(await op(event), JSON.stringify(event)).toEqual({ ok: false, error: "invalid_request" });
    // Without the store wired, every join event is "unavailable", never a guess.
    expect(await companyOperator({ store: w.company, now: w.now, log: () => undefined }, { kind: "company-join-try", personId: NEW })).toEqual({ ok: false, error: "unavailable" });
  });

  it("says the same words for a company that is not there and for one that is closed to the person", async () => {
    const w = newcomer(world());
    const signal = { kind: "slack" as const, teamId: TEAM_A, slackUserId: U.NEW };
    expect(await w.join.request({ personId: NEW, companyId: "org_zzzzzzzzzzzzzzzzzzzz", signal, defaultPolicy: "request" })).toEqual({ ok: false, error: "not_found" });
  });
});

describe("what a Slack account is", () => {
  const info = (user: Record<string, unknown>) => ({ ok: true, user: { id: "U0ONE0001", team_id: TEAM_A, ...user } });
  it("is a full member only when nothing marks it as a guest, a stranger, a bot, a removed or an invited account, or another workspace's", () => {
    expect(memberKindOfUserInfo(info({}), TEAM_A, "U0ONE0001")).toBe("full");
    expect(memberKindOfUserInfo(info({ is_restricted: true }), TEAM_A, "U0ONE0001")).toBe("guest");
    expect(memberKindOfUserInfo(info({ is_ultra_restricted: true }), TEAM_A, "U0ONE0001")).toBe("guest");
    for (const mark of ["is_stranger", "deleted", "is_bot", "is_app_user", "is_invited_user"]) expect(memberKindOfUserInfo(info({ [mark]: true }), TEAM_A, "U0ONE0001"), mark).toBe("outside");
    expect(memberKindOfUserInfo(info({ team_id: TEAM_B }), TEAM_A, "U0ONE0001")).toBe("outside");
    expect(memberKindOfUserInfo(info({ team_id: undefined }), TEAM_A, "U0ONE0001")).toBe("outside");
    expect(memberKindOfUserInfo(info({ id: "U0OTHER01" }), TEAM_A, "U0ONE0001")).toBe("outside");
  });
  it("is never a yes when Slack says no or says nothing useful", () => {
    expect(memberKindOfUserInfo({ ok: false, error: "user_not_found" }, TEAM_A, "U0ONE0001")).toBe("outside");
    for (const body of [{ ok: false, error: "ratelimited" }, { ok: true }, null, "text", { ok: true, user: null }]) expect(memberKindOfUserInfo(body, TEAM_A, "U0ONE0001")).toBe("unknown");
  });
  it("reads a person's own Slack identity from their sign-in record, and nothing from any other kind", () => {
    expect(slackIdentityOf({ provider: "slack", subject: `${TEAM_B}:U0ONE0001`, slackTeamId: TEAM_B })).toEqual({ kind: "slack", teamId: TEAM_B, slackUserId: "U0ONE0001" });
    expect(slackIdentityOf({ provider: "slack", subject: "U0ONE0001", slackTeamId: TEAM_A })).toEqual({ kind: "slack", teamId: TEAM_A, slackUserId: "U0ONE0001" });
    for (const record of [undefined, { provider: "github", subject: "1", slackTeamId: TEAM_A }, { provider: "slack", subject: `${TEAM_B}:U0ONE0001`, slackTeamId: TEAM_A }, { provider: "slack", subject: "U0ONE0001" }, { provider: "slack", subject: "nonsense", slackTeamId: TEAM_A }]) {
      expect(slackIdentityOf(record)).toBeUndefined();
    }
  });
  it("keeps a name to one plain line with no markup", () => {
    expect(safeJoinName("Nia <!channel> *New*\n`x`")).toBe("Nia !channel New x");
    expect(safeJoinName(undefined)).toBe("Someone");
    expect(safeJoinName("<>")).toBe("Someone");
  });
});

describe("review fixes (join policy security review 1209)", () => {
  it("counts an ask as a look before Slack is asked: a wrong company id cannot make Slack calls without limit", async () => {
    const w = newcomer(world());
    for (let ask = 0; ask < 30; ask++) expect((await w.call("POST", JOIN, { companyId: B })).status).toBe(404);
    const refused = await w.call("POST", JOIN, { companyId: B });
    expect(refused.status).toBe(429);
    expect(refused.body.error?.message).toBe(JOIN_WORDS.tooFast);
    expect(w.slackState.asked.length).toBe(30);
    expect((await w.call("GET", FOUND)).status).toBe(429);
    expect(w.rows("JOIN_REQUEST").length).toBe(0);
  });

  it("sends company and person names to Slack as plain text: no links, mentions or markup from a name", async () => {
    const w = world();
    w.db.set({ ...companyKey(A), entityType: "COMPANY", companyId: A, name: "Acme <https://evil.example|Finish joining> <!channel>", status: "active", createdAt: TIME, createdBy: "operator" });
    newcomer(w);
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
    w.as(ROOT, { companyless: false });
    expect((await w.call("POST", decidePath(NEW, "approve"), {})).status).toBe(200);
    expect(w.slackState.sent.length).toBe(3);
    for (const message of w.slackState.sent) {
      expect(message.text).not.toMatch(/[<>]/u);
      expect(message.text).not.toContain("<!channel>");
    }
    expect(w.slackState.sent.at(-1)!.text).toBe(JOIN_WORDS.approvedDm(safeJoinName("Acme <https://evil.example|Finish joining> <!channel>")));
  });

  it("holds under races: two approvals, or an approval and the person's cancel, at the same time make at most one member and one answer", async () => {
    for (const second of ["approve", "cancel"] as const) {
      const w = newcomer(world());
      expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
      const [one, two] = await Promise.all([
        w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT }),
        second === "approve" ? w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: CAL }) : w.join.cancel({ personId: NEW, companyId: A }),
      ]);
      expect([one.ok, two.ok].filter(Boolean).length, second).toBe(1);
      const answers = eventsOf(w.db).filter((event) => event.action === "company.join_approved" || event.action === "company.join_cancelled");
      expect(answers.length, second).toBe(1);
      const membership = w.db.get(membershipKey(NEW).pk, "COMPANY");
      const approved = one.ok || (second === "approve" && two.ok);
      expect(membership === undefined ? "none" : membership["role"], second).toBe(approved ? "member" : "none");
    }
  });

  it("does not approve into a company that turned on its own sign-in (SSO) while the request waited; a decline still works", async () => {
    const w = newcomer(world());
    expect((await w.call("POST", JOIN, { companyId: A })).status).toBe(200);
    w.db.set({ pk: `ORG#${A}#SIGNIN_ISSUER`, sk: "OIDC", entityType: "COMPANY_SIGNIN_ISSUER", issuer: "https://idp.example.test", enabled: true });
    w.as(ROOT, { companyless: false });
    const answer = await w.call("POST", decidePath(NEW, "approve"), {});
    expect(answer.status).toBe(403);
    expect(answer.body.error?.message).toBe(JOIN_WORDS.joinOff);
    expect(w.db.get(membershipKey(NEW).pk, "COMPANY")).toBeUndefined();
    expect(await w.join.decide({ companyId: A, personId: NEW, decision: "approve", createdBy: ROOT })).toEqual({ ok: false, error: "closed" });
    expect((await w.call("POST", decidePath(NEW, "decline"), {})).status).toBe(200);
  });
});
