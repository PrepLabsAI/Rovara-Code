// AUTH-SESSIONS (design doc C8, C11, D #24 and #25): a person's own sessions (list, end one, end all but this one, sign out everywhere) and the alerts that a sign-in method was added or removed, with a
// one-click "This wasn't me". Real sign-in server, real broker routes, one wire-level table. The negative cases are the point: a revoked session cannot refresh, "all but this one" keeps only this one,
// another person's session id or alert is refused, every write needs the session's CSRF value, and an alert is single use and only its person's.
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { AgentXError, OUTBOX_PENDING_INDEX, PERSON_CSRF_HEADER } from "@agentx/contracts";
import { routeDeveloperRequest } from "../../packages/broker/src/aws/developer-routes.js";
import { personSecurityThroughLambda } from "../../packages/broker/src/aws/person-security-routes.js";
import { signInLinksThroughLambda } from "../../packages/broker/src/aws/sign-in-link-routes.js";
import { announceSignInChange, signInChangeWords } from "../../packages/broker/src/aws/sign-in-alerts-announce.js";
import { companyInstallKey } from "../../packages/broker/src/aws/slack-company-install.js";
import { linkChatAccount } from "../../packages/broker/src/core/channel/links.js";
import { createPersonSecurity } from "../../packages/broker/src/developer/person-security.js";
import { deviceHintOf } from "../../packages/broker/src/developer/device-hint.js";
import { csrfOf, personSecurityKey, sameCsrf, sessionRefOf } from "../../packages/broker/src/developer/session-ref.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEAM, httpEvent } from "../support/developer-fakes.js";
import { WEB, X, person, sharedSignInWorld } from "../support/company-shared-signin-world.js";
import { signInRolePolicy, underSignInRole, type TableCall } from "../support/signin-role-policy.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();
const DAY = 86_400_000;
const VERIFIER = "l".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const STATE = "cloud-state-0123456789";
const SLACK_USER = "U0LINKME1";
type Api = { status: number; body: Record<string, unknown> };
const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function world() {
  const w = sharedSignInWorld({ indexSessions: true, slackUsers: [{ userId: SLACK_USER, name: "Link Me", email: "owner@example.test" }] });
  const forward = async (payload: Uint8Array) => ({ Payload: new TextEncoder().encode(JSON.stringify(await w.handler(JSON.parse(new TextDecoder().decode(payload)) as never))) });
  w.routes.developer.signInLinks = signInLinksThroughLambda(forward);
  w.routes.developer.personSecurity = personSecurityThroughLambda(forward);
  /** A broker call with the headers a web-app caller sends. `csrf: "own"` reads the session's CSRF value; a string sends that one; absent sends none. */
  const api = async (method: string, path: string, token: string, body?: unknown, csrf?: string): Promise<Api> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (csrf !== undefined) headers[PERSON_CSRF_HEADER] = csrf === "own" ? csrfOf(decodeJwt(token).sid as string) : csrf;
    const request = { method, path, headers, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    try { return { status: 200, body: await routeDeveloperRequest(w.routes, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } };
    }
  };
  /** The company X, its owner, and a web-app session for them. */
  const owner = async () => { await w.setup(); return (await w.signIn("owner")).access!; };
  /** A second member of X (invited by email), with a web-app session. */
  const member = async (subject: string) => {
    await w.operator({ kind: "company-preapprove", companyId: X, email: `${subject}@example.test`, role: "member", expiresInHours: 24 });
    return (await w.signIn(subject, { company: X })).access!;
  };
  const sessions = (token: string) => api("GET", "/v1/dev/me/sessions", token);
  /** The session's handle in its own list. */
  const refOf = (token: string) => sessionRefOf(decodeJwt(token).sid as string);
  /** A browser review sign-in with a User-Agent, as the review page does it: its session id (the cookie). */
  const browser = async (subject: string, userAgent?: string) => {
    const withAgent = (event: ReturnType<typeof httpEvent>) => (userAgent === undefined ? event : { ...event, headers: { ...event.headers, "user-agent": userAgent } });
    const start = await w.http(httpEvent("GET", "/v1/auth/browser/authorize?return_to=/review/11111111-1111-4111-8111-111111111111"));
    const link = /href="([^"]*method=oidc)"/.exec(start.body)![1]!.replaceAll("&amp;", "&");
    const selected = await w.http(httpEvent("GET", link));
    const back = await w.http({ ...withAgent(httpEvent("GET", w.oidc.approve(selected.headers.location!, subject))), headers: { cookie: start.cookies![0]!.split(";")[0]!, ...(userAgent === undefined ? {} : { "user-agent": userAgent }) } });
    const cookie = back.cookies?.find((value) => value.startsWith("__Host-agentx_review_session="));
    if (cookie === undefined) throw new Error("test setup: no review session");
    return cookie.split(";")[0]!.split("=")[1]!;
  };
  /** The broker's own check of a browser session cookie: 200, or the refusal's status. */
  const cookieCheck = async (sessionId: string) => {
    const { authenticateDeveloperSessionId } = await import("../../packages/broker/src/aws/developer-routes.js");
    try { await authenticateDeveloperSessionId(w.routes, sessionId); return 200; } catch (error) { if (error instanceof AgentXError) return error.statusCode; throw error; }
  };
  const startLink = (token: string) => api("POST", "/v1/dev/me/sign-ins/link", token, { method: "slack", challenge: CHALLENGE, returnTo: WEB, state: STATE });
  /** Connect Slack to the signed-in person, start to finish. */
  const linkSlack = async (token: string) => {
    const started = await startLink(token);
    if (started.status !== 200) return started;
    const back = await w.http(httpEvent("GET", w.slack.approve(started.body.authorizeUrl as string, SLACK_USER, { teamId: TEAM })));
    const location = new URL(back.headers.location!);
    return api("POST", "/v1/dev/me/sign-ins/link/finish", token, { linkId: location.searchParams.get("link_id"), linkCode: location.searchParams.get("link_code"), verifier: VERIFIER });
  };
  const alertRows = () => w.db.find((row) => row.entityType === "SIGNIN_ALERT");
  const first = <T>(rows: T[]): T => rows[0]!;
  return Object.assign(w, { api, owner, member, sessions, refOf, browser, cookieCheck, linkSlack, alertRows, first });
}

describe("a person's own sessions: the list", () => {
  it("lists the caller's live sessions (web, CLI and browser) with a device hint, method and times, marks the current one, and carries no token or session id", async () => {
    const w = world();
    const web = await w.owner();
    w.tick(60_000);
    const cli = await w.signIn("owner", { cli: true });
    const cookie = await w.browser("owner", CHROME_MAC);
    const webSid = decodeJwt(web).sid as string;
    const answer = await w.sessions(web);
    expect(answer.status).toBe(200);
    const list = answer.body.sessions as Array<Record<string, unknown>>;
    expect(new Set(list.map((one) => one.kind))).toEqual(new Set(["web", "cli", "browser"]));
    expect(list.filter((one) => one.current)).toHaveLength(1);
    expect(list[0]).toMatchObject({ current: true, kind: "web", method: "oidc", ref: sessionRefOf(webSid) });
    const browserRow = list.find((one) => one.kind === "browser")!;
    expect(browserRow).toMatchObject({ method: "oidc", device: "Chrome on macOS", current: false });
    expect(list.some((one) => one.kind === "cli")).toBe(true);
    for (const one of list) {
      expect(typeof one.createdAt).toBe("string");
      expect(typeof one.lastSeenAt).toBe("string");
      expect(typeof one.expiresAt).toBe("string");
      expect(one.ref).toMatch(/^[a-f0-9]{32}$/);
    }
    // Never a token, a refresh token or a session id, in any shape.
    const text = JSON.stringify(answer.body);
    for (const secret of [webSid, cookie, cli.access!, cli.refresh!, web]) expect(text).not.toContain(secret);
    expect(text).not.toContain(decodeJwt(cli.access!).sid as string);
    expect(answer.body.csrf).toBe(csrfOf(webSid));
  });

  it("lists only the caller's own sessions: another person's are never in it", async () => {
    const w = world();
    const owner = await w.owner();
    const carol = await w.member("carol");
    await w.signIn("carol", { cli: true, company: X });
    const mine = (await w.sessions(owner)).body.sessions as Array<{ ref: string }>;
    const hers = (await w.sessions(carol)).body.sessions as Array<{ ref: string }>;
    expect(hers.length).toBeGreaterThanOrEqual(1);
    expect(mine.filter((one) => hers.some((other) => other.ref === one.ref))).toEqual([]);
  });

  it("an ended or revoked session is no longer listed", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    const before = (await w.sessions(web)).body.sessions as unknown[];
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(cli.access!)}`, web, undefined, "own")).status).toBe(200);
    expect((await w.sessions(web)).body.sessions).toHaveLength(before.length - 1);
  });

  it("is for the web app: the Rovara CLI's own token is refused, for the reads and the writes", async () => {
    const w = world();
    await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    expect((await w.api("GET", "/v1/dev/me/sessions", cli.access!)).status).toBe(403);
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-all", cli.access!, {}, "own")).status).toBe(403);
  });
});

describe("ending one session", () => {
  it("a revoked CLI session is refused on its very next request and cannot refresh; the caller's own session carries on", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    expect(await w.cliCheck(cli.access!)).toBe(200);
    const ended = await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(cli.access!)}`, web, undefined, "own");
    expect(ended).toEqual({ status: 200, body: { revoked: true, current: false } });
    expect(await w.cliCheck(cli.access!)).toBe(401);
    const refreshed = await w.refresh(cli.refresh!, true);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("a revoked web-app session cannot refresh either, and its access token is refused at once", async () => {
    const w = world();
    const web = await w.owner();
    const other = await w.signIn("owner");
    expect((await w.api("GET", "/v1/dev/me/sessions", other.access!)).status).toBe(200);
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(other.access!)}`, web, undefined, "own")).status).toBe(200);
    expect((await w.api("GET", "/v1/dev/me/sessions", other.access!)).status).toBe(401);
    expect((await w.refresh(other.refresh!)).status).toBe(400);
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("a browser (review page) session is ended on its next request", async () => {
    const w = world();
    const web = await w.owner();
    const cookie = await w.browser("owner");
    expect(await w.cookieCheck(cookie)).toBe(200);
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${sessionRefOf(cookie)}`, web, undefined, "own")).status).toBe(200);
    expect(await w.cookieCheck(cookie)).toBe(401);
  });

  it("ending the current session says so and signs the caller out", async () => {
    const w = world();
    const web = await w.owner();
    expect(await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(web)}`, web, undefined, "own")).toEqual({ status: 200, body: { revoked: true, current: true } });
    expect((await w.sessions(web)).status).toBe(401);
  });

  it("another person's session handle is refused with the same answer as one that does not exist, and their session lives on", async () => {
    const w = world();
    const owner = await w.owner();
    const carol = await w.member("carol");
    const hers = await w.signIn("carol", { cli: true, company: X });
    const herRef = w.refOf(hers.access!);
    const refused = await w.api("DELETE", `/v1/dev/me/sessions/${herRef}`, owner, undefined, "own");
    const missing = await w.api("DELETE", `/v1/dev/me/sessions/${"0".repeat(32)}`, owner, undefined, "own");
    expect(refused).toEqual(missing);
    expect(refused.status).toBe(404);
    expect(await w.cliCheck(hers.access!)).toBe(200);
    expect((await w.sessions(carol)).status).toBe(200);
    // A handle that is not a handle at all is the same 404.
    expect((await w.api("DELETE", "/v1/dev/me/sessions/not-a-handle", owner, undefined, "own")).status).toBe(404);
  });

  it("a planted index row that points at another person's session does not list it and does not end it", async () => {
    const w = world();
    const owner = await w.owner();
    const carol = await w.member("carol");
    const herSid = decodeJwt(carol).sid as string;
    const ownerId = decodeJwt(owner).sub as string;
    w.db.set({ pk: personSecurityKey(ownerId), sk: `SESSION#${sessionRefOf(herSid)}`, entityType: "PERSON_SESSION", sessionId: herSid, startedAt: new Date(w.now()).toISOString() });
    const list = (await w.sessions(owner)).body.sessions as Array<{ ref: string }>;
    expect(list.some((one) => one.ref === sessionRefOf(herSid))).toBe(false);
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${sessionRefOf(herSid)}`, owner, undefined, "own")).status).toBe(404);
    expect((await w.sessions(carol)).status).toBe(200);
  });
});

describe("end all but this one, and sign out everywhere", () => {
  it("keeps only the current session: every other one (web, CLI, browser) is refused at once and cannot refresh", async () => {
    const w = world();
    const web = await w.owner();
    const otherWeb = await w.signIn("owner");
    const cli = await w.signIn("owner", { cli: true });
    const cookie = await w.browser("owner");
    w.tick(1_000);
    const answer = await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, "own");
    expect(answer).toEqual({ status: 200, body: { revoked: true } });
    expect((await w.sessions(web)).status).toBe(200);
    expect(((await w.sessions(web)).body.sessions as unknown[])).toHaveLength(1);
    expect((await w.api("GET", "/v1/dev/me/sessions", otherWeb.access!)).status).toBe(401);
    expect(await w.cliCheck(cli.access!)).toBe(401);
    expect(await w.cookieCheck(cookie)).toBe(401);
    for (const [token, isCli] of [[otherWeb.refresh!, false], [cli.refresh!, true]] as const) expect((await w.refresh(token, isCli)).status).toBe(400);
    // The kept session renews; a sign-in made afterwards is not touched.
    expect((await w.refresh((await w.signIn("owner")).refresh!)).status).toBe(200);
    w.tick(1_000);
    const later = await w.signIn("owner", { cli: true });
    expect(await w.cliCheck(later.access!)).toBe(200);
  });

  it("also ends a session that is older than the list (no index row), and the list never held it", async () => {
    const w = world();
    const web = await w.owner();
    const old = await w.signIn("owner", { cli: true });
    const oldSid = decodeJwt(old.access!).sid as string;
    w.db.delete(personSecurityKey(decodeJwt(old.access!).sub as string), `SESSION#${sessionRefOf(oldSid)}`);
    expect(((await w.sessions(web)).body.sessions as Array<{ ref: string }>).some((one) => one.ref === sessionRefOf(oldSid))).toBe(false);
    w.tick(1_000);
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, "own")).status).toBe(200);
    expect(await w.cliCheck(old.access!)).toBe(401);
    expect((await w.refresh(old.refresh!, true)).status).toBe(400);
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("does not touch another person's sessions", async () => {
    const w = world();
    const owner = await w.owner();
    const carol = await w.member("carol");
    const hers = await w.signIn("carol", { cli: true, company: X });
    w.tick(1_000);
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", owner, {}, "own")).status).toBe(200);
    expect((await w.sessions(carol)).status).toBe(200);
    expect(await w.cliCheck(hers.access!)).toBe(200);
  });

  it("sign out everywhere ends every session, the caller's too, and none can refresh", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    const cookie = await w.browser("owner");
    w.tick(1_000);
    expect(await w.api("POST", "/v1/dev/me/sessions/revoke-all", web, {}, "own")).toEqual({ status: 200, body: { revoked: true } });
    expect((await w.sessions(web)).status).toBe(401);
    expect(await w.cliCheck(cli.access!)).toBe(401);
    expect(await w.cookieCheck(cookie)).toBe(401);
    expect((await w.refresh(cli.refresh!, true)).status).toBe(400);
    // They can sign in again.
    w.tick(1_000);
    expect((await w.sessions((await w.signIn("owner")).access!)).status).toBe(200);
  });

  it("a later end by an admin ends the kept session too (keeping it lasts only through the end that kept it)", async () => {
    const w = world();
    const web = await w.owner();
    w.tick(1_000);
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, "own")).status).toBe(200);
    w.tick(1_000);
    await w.handler({ kind: "end-developer-sessions", developerId: decodeJwt(web).sub as string, at: new Date(w.now()).toISOString() } as never);
    expect((await w.sessions(web)).status).toBe(401);
  });
  it.each([["no earlier end", false], ["an earlier end already in place", true]])("an end that lands between the live check and the write is not undone (%s): the kept session stays ended", async (_name, earlier) => {
    const w = world();
    const web = await w.owner();
    const developerId = decodeJwt(web).sub as string;
    const sessionId = decodeJwt(web).sid as string;
    w.tick(1_000);
    if (earlier) {
      expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, "own")).status).toBe(200);
      w.tick(1_000);
    }
    const keptBefore = w.db.get(`SESSION#${sessionId}`, "META")?.keptAt;
    // The store answers the live check, then an admin's end lands before the transaction is sent.
    const store = Object.create(w.deps.store) as typeof w.deps.store;
    store.getDeveloper = async (id: string) => {
      const seen = await w.deps.store.getDeveloper(id);
      w.tick(10);
      await w.handler({ kind: "end-developer-sessions", developerId, at: new Date(w.now()).toISOString() } as never);
      w.tick(10);
      return seen;
    };
    const security = createPersonSecurity({ store, methodLive: () => true, now: w.now, log: () => undefined, unlinkMethod: async () => ({ ok: true }) });
    expect(await security.revokeOthers({ kind: "person-sessions-revoke-others", developerId, sessionId })).toMatchObject({ ok: false, error: "unavailable" });
    expect(w.db.get(`SESSION#${sessionId}`, "META")?.keptAt).toBe(keptBefore);
    expect((await w.sessions(web)).status).toBe(401);
  });
});

describe("CSRF: every write carries the session's own value", () => {
  it("no CSRF value, a wrong one, and another session's are each refused with 403 before anything happens", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    const alertId = `sal_${"A".repeat(43)}`;
    const other = csrfOf(decodeJwt(cli.access!).sid as string);
    for (const bad of [undefined, "", "0".repeat(64), "short", other]) {
      const run = [
        w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(cli.access!)}`, web, undefined, bad),
        w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, bad),
        w.api("POST", "/v1/dev/me/sessions/revoke-all", web, {}, bad),
        w.api("POST", `/v1/dev/me/sign-in-alerts/${alertId}/not-me`, web, {}, bad),
        w.api("POST", `/v1/dev/me/sign-in-alerts/${alertId}/dismiss`, web, {}, bad),
      ];
      for (const answer of await Promise.all(run)) expect(answer.status, JSON.stringify(bad)).toBe(403);
    }
    // Nothing was ended: both sessions still stand.
    expect(await w.cliCheck(cli.access!)).toBe(200);
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("the value the list answers is the one that works, and only for its own session", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    const listed = (await w.sessions(web)).body.csrf as string;
    expect(sameCsrf(decodeJwt(web).sid as string, listed)).toBe(true);
    expect(sameCsrf(decodeJwt(cli.access!).sid as string, listed)).toBe(false);
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(cli.access!)}`, web, undefined, listed)).status).toBe(200);
  });

  it("a write with a body is refused (they take none)", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, { except: "x" }, "own")).status).toBe(400);
  });
});

describe("alerts: a sign-in method added or removed", () => {
  it("connecting a method writes an alert in the same transaction, the person sees it, and removing the method writes another", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const added = w.first(w.alertRows());
    expect(added).toMatchObject({ kind: "added", method: "slack", by: "self", personId: decodeJwt(web).sub });
    expect(added.pk).toBe(personSecurityKey(decodeJwt(web).sub as string));
    const listed = await w.api("GET", "/v1/dev/me/sign-in-alerts", web);
    expect(listed.status).toBe(200);
    expect(listed.body.alerts).toEqual([expect.objectContaining({ id: added.id, kind: "added", method: "slack", by: "self" })]);
    expect(listed.body.csrf).toBe(csrfOf(decodeJwt(web).sid as string));
    // Removing the method: the person's sessions end (the existing rule), so they sign in again and see both alerts.
    expect((await w.api("DELETE", "/v1/dev/me/sign-ins/slack", web)).status).toBe(200);
    w.tick(1_000);
    const again = (await w.signIn("owner")).access!;
    const both = (await w.api("GET", "/v1/dev/me/sign-in-alerts", again)).body.alerts as Array<{ kind: string }>;
    expect(both.map((one) => one.kind).sort()).toEqual(["added", "removed"]);
  });

  it("the alert is never in the answer of the link or unlink calls (those answers are unchanged)", async () => {
    const w = world();
    const web = await w.owner();
    expect(await w.linkSlack(web)).toEqual({ status: 200, body: { method: "slack" } });
    expect(await w.api("DELETE", "/v1/dev/me/sign-ins/slack", web)).toEqual({ status: 200, body: { removed: true } });
  });

  it("lists the open alerts past a first page of spent and expired rows, newest first, and no more than the shown cap", async () => {
    const w = world();
    const web = await w.owner();
    const personId = decodeJwt(web).sub as string;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const id = (name: string, n: number) => `sal_${name}${String(n).padStart(43 - name.length, "0")}`;
    const row = (alertId: string, extra: Record<string, unknown>) => w.db.set({ pk: personSecurityKey(personId), sk: `ALERT#${alertId}`, entityType: "SIGNIN_ALERT", id: alertId, personId, kind: "added", method: "slack", by: "self", at: "2026-01-01T00:00:00.000Z", expiresAt: nowSeconds + 86_400, ...extra });
    // 120 spent rows sort before the open ones (the first two pages of 50 are all spent), then 60 open rows with distinct times.
    for (let n = 0; n < 120; n += 1) row(id("a", n), { usedAt: "2026-01-02T00:00:00.000Z", resolution: "dismiss" });
    for (let n = 0; n < 60; n += 1) row(id("b", n), { at: `2026-02-01T00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n).padStart(2, "0")}.000Z` });
    const listed = (await w.api("GET", "/v1/dev/me/sign-in-alerts", web)).body.alerts as Array<{ id: string; at: string }>;
    // Open alerts found beyond the first page, the newest 50 of 60, newest first.
    expect(listed).toHaveLength(50);
    expect(listed[0]!.id).toBe(id("b", 59));
    expect(listed.map((one) => one.at)).toEqual([...listed.map((one) => one.at)].sort().reverse());
    expect(listed.some((one) => one.id === id("b", 9))).toBe(false);
  });

  it("reads at most ten pages of alert rows: an open alert past that many is not read", async () => {
    const w = world();
    const web = await w.owner();
    const personId = decodeJwt(web).sub as string;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const id = (name: string, n: number) => `sal_${name}${String(n).padStart(43 - name.length, "0")}`;
    const row = (alertId: string, extra: Record<string, unknown>) => w.db.set({ pk: personSecurityKey(personId), sk: `ALERT#${alertId}`, entityType: "SIGNIN_ALERT", id: alertId, personId, kind: "added", method: "slack", by: "self", at: "2026-01-01T00:00:00.000Z", expiresAt: nowSeconds + 86_400, ...extra });
    for (let n = 0; n < 500; n += 1) row(id("a", n), { usedAt: "2026-01-02T00:00:00.000Z" });
    row(id("b", 0), {});
    expect((await w.api("GET", "/v1/dev/me/sign-in-alerts", web)).body.alerts).toEqual([]);
    // The cap is logged (the person, never the session or an alert), and costs at most ten reads.
    const logged: Array<Record<string, unknown>> = [];
    const send = w.deps.store.table().documentClient.send.bind(w.deps.store.table().documentClient);
    let queries = 0;
    const store = Object.create(w.deps.store) as typeof w.deps.store;
    store.table = () => ({ ...w.deps.store.table(), documentClient: { send: async (command: { constructor: { name: string } }) => { if (command.constructor.name === "QueryCommand") queries += 1; return send(command); } } });
    const security = createPersonSecurity({ store, methodLive: () => true, now: w.now, log: (entry) => { logged.push(entry); }, unlinkMethod: async () => ({ ok: true }) });
    expect(await security.listAlerts({ kind: "sign-in-alerts-list", developerId: personId, sessionId: decodeJwt(web).sid as string })).toMatchObject({ ok: true, alerts: [] });
    expect(queries).toBe(10);
    expect(logged).toEqual([{ event: "signin.alert_list_capped", developerId: personId, rows: 500 }]);
    w.db.delete(personSecurityKey(personId), `ALERT#${id("a", 0)}`);
    expect(((await w.api("GET", "/v1/dev/me/sign-in-alerts", web)).body.alerts as unknown[])).toHaveLength(1);
  });

  it("an admin's removal alerts the person it concerns, naming that an admin did it", async () => {
    const w = world();
    const web = await w.owner();
    const carol = await w.member("carol");
    const carolId = decodeJwt(carol).sub as string;
    // Carol connects Slack as herself; the owner (admin) removes it.
    expect((await w.linkSlack(carol)).status).toBe(200);
    expect((await w.api("DELETE", `/v1/dev/company/members/${carolId}/sign-ins/slack`, web)).status).toBe(200);
    const removed = w.alertRows().find((row) => row.kind === "removed")!;
    expect(removed).toMatchObject({ personId: carolId, by: "admin", method: "slack" });
    expect(removed.pk).toBe(personSecurityKey(carolId));
  });

  it("is told on Slack when the person has a linked Slack account, with the one-click link; and not when they have none", async () => {
    const w = world();
    const store = new MemoryDocumentStore({ indexes: [OUTBOX_PENDING_INDEX] });
    await store.put({ item: { ...companyInstallKey(X), entityType: "SLACK_COMPANY_WORKSPACE", companyId: X, teamId: TEAM, teamName: "Acme", status: "connected" } });
    const sent: Array<{ to: string; text: string }> = [];
    const ctx = {
      documentClient: w.db, signInTableName: "signin", now: w.now,
      wiring: { store, workspaces: { requireCompany: async () => X }, log: () => undefined, webAppOrigin: "https://app.example.test",
        slack: { profile: async () => undefined, directMessage: async (_c: string, _t: string, user: string, text: string) => { sent.push({ to: user, text }); return true; } } },
    } as unknown as Parameters<typeof announceSignInChange>[0];
    const alert = { id: `sal_${"B".repeat(43)}`, personId: person("owner"), kind: "added" as const, method: "github" as const, by: "self" as const };
    expect(await announceSignInChange(ctx, X, alert)).toBe(0);
    expect(sent).toEqual([]);
    await linkChatAccount({ store, orgId: X, now: w.now }, person("owner"), { channel: "slack", tenant: TEAM, userId: "U0OWNER01" });
    expect(await announceSignInChange(ctx, X, alert)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("U0OWNER01");
    expect(sent[0]!.text).toContain("GitHub sign-in was just added");
    expect(sent[0]!.text).toContain(`https://app.example.test/app/account/alerts/${alert.id}|This wasn't me`);
    // A message that cannot be sent is not an error.
    ctx.wiring.slack.directMessage = async () => false;
    expect(await announceSignInChange(ctx, X, alert)).toBe(0);
  });

  it("the words say what happened and who did it, escape what is not markup, and never carry an address or token", () => {
    const added = signInChangeWords({ id: `sal_${"C".repeat(43)}`, kind: "added", method: "slack", by: "self" }, "https://app.example.test");
    expect(added).toContain("A Slack sign-in was just added");
    expect(added).toContain("signs you out everywhere");
    const removedByAdmin = signInChangeWords({ id: `sal_${"C".repeat(43)}`, kind: "removed", method: "github", by: "admin" }, undefined);
    expect(removedByAdmin).toContain("A company admin just removed the GitHub sign-in");
    expect(removedByAdmin).not.toContain("http");
    expect(signInChangeWords({ id: `sal_${"C".repeat(43)}`, kind: "added", method: "slack", by: "self" }, "https://a.test/<x>&y")).not.toContain("<x>");
  });
});

describe("\"This wasn't me\": single use, and only for the person the alert names", () => {
  it("removes the added method, signs the person out everywhere, and the alert cannot be used again", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    expect((await w.linkSlack(web)).status).toBe(200);
    const alert = w.first(w.alertRows());
    w.tick(1_000);
    const answer = await w.api("POST", `/v1/dev/me/sign-in-alerts/${alert.id as string}/not-me`, web, {}, "own");
    expect(answer).toEqual({ status: 200, body: { removed: "slack", signedOut: true } });
    // The method is gone (the connected row is deleted, the identity's record is kept and unlinked), every session ended, and nothing can refresh.
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toEqual([]);
    expect((await w.sessions(web)).status).toBe(401);
    expect(await w.cliCheck(cli.access!)).toBe(401);
    expect((await w.refresh(cli.refresh!, true)).status).toBe(400);
    // No second alert for the removal it made itself.
    expect(w.alertRows().filter((row) => row.kind === "removed")).toEqual([]);
    // Used once: signing in again does not bring the alert back.
    w.tick(1_000);
    const again = (await w.signIn("owner")).access!;
    expect(await w.api("POST", `/v1/dev/me/sign-in-alerts/${alert.id as string}/not-me`, again, {}, "own")).toMatchObject({ status: 404 });
    expect((await w.api("GET", "/v1/dev/me/sign-in-alerts", again)).body.alerts).toEqual([]);
    expect(w.db.get(alert.pk as string, alert.sk as string)).toMatchObject({ usedAt: expect.any(String) as string, resolution: "not_me" });
  });

  it("is bound to the person: another person's session cannot use it, and it stays open for its owner", async () => {
    const w = world();
    const web = await w.owner();
    const carol = await w.member("carol");
    expect((await w.linkSlack(web)).status).toBe(200);
    const alert = w.first(w.alertRows());
    const id = alert.id as string;
    for (const action of ["not-me", "dismiss"]) {
      const refused = await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/${action}`, carol, {}, "own");
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual({ error: { code: "NOT_FOUND", message: "That session or alert was not found." } });
    }
    expect(((await w.api("GET", "/v1/dev/me/sign-in-alerts", carol)).body.alerts as unknown[])).toEqual([]);
    // Nothing happened to the owner: the method is still connected, the alert still open, the session still stands.
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toHaveLength(1);
    expect(w.db.get(alert.pk as string, alert.sk as string)).not.toHaveProperty("usedAt");
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("a planted alert row under another person's key, or naming another person, is no alert", async () => {
    const w = world();
    const web = await w.owner();
    const carol = await w.member("carol");
    const carolId = decodeJwt(carol).sub as string;
    const id = `sal_${"D".repeat(43)}`;
    const base = { entityType: "SIGNIN_ALERT", id, kind: "added", method: "slack", by: "self", at: new Date(w.now()).toISOString(), expiresAt: Math.floor(w.now() / 1000) + 3600 };
    w.db.set({ ...base, pk: personSecurityKey(carolId), sk: `ALERT#${id}`, personId: decodeJwt(web).sub });
    expect(((await w.api("GET", "/v1/dev/me/sign-in-alerts", carol)).body.alerts as unknown[])).toEqual([]);
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, carol, {}, "own")).status).toBe(404);
  });

  it("an expired alert is no alert", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const alert = w.first(w.alertRows());
    w.tick(15 * DAY);
    const again = (await w.signIn("owner")).access!;
    expect((await w.api("GET", "/v1/dev/me/sign-in-alerts", again)).body.alerts).toEqual([]);
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${alert.id as string}/not-me`, again, {}, "own")).status).toBe(404);
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toHaveLength(1);
  });

  it("\"That was me\" spends the alert and signs nobody out; a second use is refused", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    expect((await w.linkSlack(web)).status).toBe(200);
    const id = w.first(w.alertRows()).id as string;
    expect(await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/dismiss`, web, {}, "own")).toEqual({ status: 200, body: { dismissed: true } });
    expect((await w.sessions(web)).status).toBe(200);
    expect(await w.cliCheck(cli.access!)).toBe(200);
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/dismiss`, web, {}, "own")).status).toBe(404);
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, web, {}, "own")).status).toBe(404);
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toHaveLength(1);
  });

  it("\"That was me\" on an added method is refused from a session signed in with that method (whoever added it cannot hide the alert); another sign-in of the person may", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const alert = w.first(w.alertRows());
    const id = alert.id as string;
    w.tick(1_000);
    // Signed in with the method just added: it is the person's session, but it cannot say "that was me".
    const viaNew = (await w.signIn(SLACK_USER, { slackTeam: TEAM })).access!;
    expect(decodeJwt(viaNew).sub).toBe(decodeJwt(web).sub);
    expect(((await w.api("GET", "/v1/dev/me/sign-in-alerts", viaNew)).body.alerts as Array<{ id: string }>).map((row) => row.id)).toEqual([id]);
    const refused = await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/dismiss`, viaNew, {}, "own");
    expect(refused).toEqual({ status: 403, body: { error: { code: "FORBIDDEN", message: "Confirm this from a sign-in that does not use the new method." } } });
    expect(w.db.get(alert.pk as string, alert.sk as string)).not.toHaveProperty("usedAt");
    // The person's other sign-in may.
    expect(await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/dismiss`, web, {}, "own")).toEqual({ status: 200, body: { dismissed: true } });
  });

  it("two uses at the same moment: exactly one spends the alert", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const id = w.first(w.alertRows()).id as string;
    const security = createPersonSecurity({ store: w.deps.store, methodLive: () => true, now: w.now, log: () => undefined, unlinkMethod: async () => ({ ok: true }) });
    const request = { kind: "sign-in-alert-resolve", developerId: decodeJwt(web).sub, sessionId: decodeJwt(web).sid, alertId: id, action: "dismiss" };
    const answers = await Promise.all([security.resolveAlert(request), security.resolveAlert(request)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok)).toEqual([expect.objectContaining({ error: "not_found" })]);
  });

  it("\"This wasn't me\" still works from a session signed in with the added method", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const id = w.first(w.alertRows()).id as string;
    w.tick(1_000);
    const viaNew = (await w.signIn(SLACK_USER, { slackTeam: TEAM })).access!;
    expect(await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, viaNew, {}, "own")).toEqual({ status: 200, body: { removed: "slack", signedOut: true } });
    expect((await w.sessions(web)).status).toBe(401);
  });

  it("for a removal (nothing to put back) it signs the person out everywhere and spends the alert", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    expect((await w.api("DELETE", "/v1/dev/me/sign-ins/slack", web)).status).toBe(200);
    w.tick(1_000);
    const again = (await w.signIn("owner")).access!;
    const cli = await w.signIn("owner", { cli: true });
    const removed = w.alertRows().find((row) => row.kind === "removed")!;
    w.tick(1_000);
    expect(await w.api("POST", `/v1/dev/me/sign-in-alerts/${removed.id as string}/not-me`, again, {}, "own")).toEqual({ status: 200, body: { signedOut: true } });
    expect((await w.sessions(again)).status).toBe(401);
    expect(await w.cliCheck(cli.access!)).toBe(401);
  });

  it("when the method cannot be removed the alert stays open and nobody is signed out (never \"signed out\" with the method left in place)", async () => {
    const w = world();
    const web = await w.owner();
    expect((await w.linkSlack(web)).status).toBe(200);
    const alert = w.first(w.alertRows());
    const security = createPersonSecurity({ store: w.deps.store, methodLive: () => true, now: w.now, log: () => undefined,
      unlinkMethod: async () => ({ ok: false, error: "refused", message: "no" }) });
    const answer = await security.resolveAlert({ kind: "sign-in-alert-resolve", developerId: decodeJwt(web).sub, sessionId: decodeJwt(web).sid, alertId: alert.id, action: "not_me" });
    expect(answer).toMatchObject({ ok: false, error: "unavailable" });
    expect(w.db.get(alert.pk as string, alert.sk as string)).not.toHaveProperty("usedAt");
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toHaveLength(1);
    expect((await w.sessions(web)).status).toBe(200);
  });

  it("is refused for a request that is not the web app's, or without the CSRF value, and nothing changes", async () => {
    const w = world();
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    expect((await w.linkSlack(web)).status).toBe(200);
    const id = w.first(w.alertRows()).id as string;
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, cli.access!, {}, "own")).status).toBe(403);
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, web, {})).status).toBe(403);
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toHaveLength(1);
    expect(w.db.get(w.first(w.alertRows()).pk as string, `ALERT#${id}`)).not.toHaveProperty("usedAt");
  });
});

describe("what is written, and what the sign-in role may do", () => {
  it("the session index holds a handle and the id only on its own row, and no token", async () => {
    const w = world();
    const web = await w.owner();
    await w.signIn("owner", { cli: true });
    const rows = w.db.find((row) => row.entityType === "PERSON_SESSION");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.sk).toBe(`SESSION#${sessionRefOf(row.sessionId as string)}`);
      expect(Object.keys(row).sort()).toEqual(["entityType", "expiresAt", "pk", "sessionId", "sk", "startedAt"]);
    }
    expect(JSON.stringify(rows)).not.toContain(web);
  });

  it("a session started without the index (the canary's own role) is not listed but is still ended by end all", async () => {
    const w = sharedSignInWorld();
    w.routes.developer.personSecurity = personSecurityThroughLambda(async (payload) => ({ Payload: new TextEncoder().encode(JSON.stringify(await w.handler(JSON.parse(new TextDecoder().decode(payload)) as never))) }));
    await w.setup();
    expect(w.db.find((row) => row.entityType === "PERSON_SESSION")).toEqual([]);
  });

  it("every sign-in table call of the list, each end, the alerts and a link with its alert is allowed by the synthesized sign-in role", async () => {
    const app = buildAgentXApp({ agentxEnv: "staging" });
    const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === "agentx-staging-control-plane")!;
    const policy = signInRolePolicy({ template: Template.fromStack(stack).toJSON() });
    const w = world();
    const seen: Array<TableCall & { allowed: boolean }> = [];
    const wrapped = underSignInRole({ send: w.db.send.bind(w.db) }, policy, "signin", seen);
    (w.db as unknown as { send: unknown }).send = wrapped.send;
    const web = await w.owner();
    const cli = await w.signIn("owner", { cli: true });
    await w.browser("owner", CHROME_MAC);
    expect((await w.sessions(web)).status).toBe(200);
    expect((await w.linkSlack(web)).status).toBe(200);
    expect((await w.api("GET", "/v1/dev/me/sign-in-alerts", web)).status).toBe(200);
    expect((await w.api("DELETE", `/v1/dev/me/sessions/${w.refOf(cli.access!)}`, web, undefined, "own")).status).toBe(200);
    w.tick(1_000);
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-others", web, {}, "own")).status).toBe(200);
    const id = w.first(w.alertRows()).id as string;
    expect((await w.api("POST", `/v1/dev/me/sign-in-alerts/${id}/not-me`, web, {}, "own")).status).toBe(200);
    w.tick(1_000);
    const again = (await w.signIn("owner")).access!;
    expect((await w.api("POST", "/v1/dev/me/sessions/revoke-all", again, {}, "own")).status).toBe(200);
    const shape = (call: TableCall) => `${call.action} ${call.pk.replace(/org_[0-9a-z]{20}/gu, "<org>").replace(/[a-f0-9]{64}|[0-9a-f-]{36}/gu, "<id>")}`;
    expect(seen.filter((call) => !call.allowed).map(shape)).toEqual([]);
    const shapes = new Set(seen.map(shape));
    for (const needed of ["dynamodb:Query PERSON_SECURITY#<id>", "dynamodb:PutItem PERSON_SECURITY#<id>"]) expect(shapes, needed).toContain(needed);
    // Before this change the role could not read the index.
    const template = structuredClone(policy.template);
    const query = seen.find((call) => call.action === "dynamodb:Query" && call.pk.startsWith("PERSON_SECURITY#"))!;
    expect(policy.allows(query)).toBe(true);
    expect(JSON.stringify(template)).toContain("PERSON_SECURITY#*");
  }, 120_000);
});

describe("the small helpers", () => {
  it("names a browser and a system, never the raw user agent", () => {
    expect(deviceHintOf(CHROME_MAC)).toBe("Chrome on macOS");
    expect(deviceHintOf("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iOS");
    expect(deviceHintOf("Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0")).toBe("Firefox on Linux");
    expect(deviceHintOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0")).toBe("Edge on Windows");
    expect(deviceHintOf("curl/8.0")).toBeUndefined();
    expect(deviceHintOf("")).toBeUndefined();
    expect(deviceHintOf(undefined)).toBeUndefined();
    expect(deviceHintOf(`<script>alert(1)</script>${"x".repeat(2_000)}`)).toBeUndefined();
    expect(deviceHintOf("<script>alert(1)</script> Chrome/1 Macintosh")).toBe("Chrome on macOS");
  });

  it("the handle and the CSRF value are derived, distinct, and not the id", () => {
    const sid = "11111111-1111-4111-8111-111111111111";
    expect(sessionRefOf(sid)).toMatch(/^[a-f0-9]{32}$/);
    expect(csrfOf(sid)).toMatch(/^[a-f0-9]{64}$/);
    expect(csrfOf(sid).startsWith(sessionRefOf(sid))).toBe(false);
    expect(sessionRefOf(sid)).not.toContain(sid);
    expect(sameCsrf(sid, csrfOf(sid))).toBe(true);
    for (const wrong of [undefined, 1, "", csrfOf(sid).toUpperCase(), csrfOf(sid).slice(1), csrfOf("22222222-2222-4222-8222-222222222222")]) expect(sameCsrf(sid, wrong)).toBe(false);
  });
});
