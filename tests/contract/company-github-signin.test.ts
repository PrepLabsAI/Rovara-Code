// DEC 254h: GitHub sign-in. An OAuth 2 provider adapter (no ID token), the `github` method value, the subject GitHub's stable numeric user id,
// only the primary AND verified email, and the same membership rules as every method. All GitHub calls go to a fake through the provider seam.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { CompanyInviteStore, PUBLIC_SIGNUP_KEY, companyInviteKey, signupClaimKey } from "../../packages/broker/src/developer/company-invites.js";
import { generateCompanyId } from "../../packages/broker/src/developer/company-membership.js";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { sessionRowKey } from "../../packages/broker/src/developer/identity-link-offer.js";
import { sessionBindingOf } from "../../packages/broker/src/developer/session-binding.js";
import { companyInviteCodeId, companyScoped, newCompanyInviteCode } from "@agentx/contracts";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { developerIdentityConfigFromEnvironment, parseGithubClientSecret } from "../../packages/broker/src/aws/developer-identity.js";
import { githubSignInFromEnvironment } from "../../packages/broker/src/aws/developer-routes.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { GITHUB_ISSUER, GITHUB_SCOPES, ProviderUnavailableError, githubSignInProvider } from "../../packages/broker/src/developer/providers.js";
import { enabledMethods } from "../../packages/broker/src/developer/server.js";
import { emailIndexKey } from "../../packages/broker/src/developer/store.js";
import { identityLinkWorld } from "../support/identity-link-world.js";
import { API, authorizeQuery, httpEvent, TEAM } from "../support/developer-fakes.js";
import { B, OWN_SIGNIN, SECRET, WEB, X, sharedSignInWorld, type SharedSignInWorld } from "../support/company-shared-signin-world.js";
import { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, fakeGithub, type FakeGithubUser } from "../support/fake-github.js";

const users: FakeGithubUser[] = [
  { id: 1001, login: "octo-verified", name: "Octo Verified", emails: [{ email: "other@example.test", primary: false, verified: true }, { email: "octo@example.test", primary: true, verified: true }] },
  { id: 1002, login: "octo-unverified", emails: [{ email: "unverified@example.test", primary: true, verified: false }, { email: "side@example.test", primary: false, verified: true }] },
  { id: 1003, login: "octo-noemail", emails: "forbidden" },
  { id: 1004, login: "octo-second", emails: [] },
];
const gid = (id: number) => ownerKeyForSubject(GITHUB_ISSUER, String(id));
const REDIRECT = `${API}/v1/auth/callback/github`;

function provider(gh = fakeGithub(users)) {
  return { gh, p: githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: gh.fetch, now: () => 0 }) };
}
async function complete(login: string, nonce = "n".repeat(43), gh = fakeGithub(users)) {
  const { p } = provider(gh);
  const url = await p.authorizeUrl({ state: "s1", nonce, redirectUri: REDIRECT });
  const code = new URL(gh.approve(url, login)).searchParams.get("code")!;
  return p.complete({ code, nonce, redirectUri: REDIRECT });
}

describe("the GitHub provider adapter", () => {
  it("asks for read:user user:email with PKCE S256 bound to the sign-in's nonce, and never sends the secret to the browser", async () => {
    const { p } = provider();
    const url = new URL(await p.authorizeUrl({ state: "s1", nonce: "abc", redirectUri: REDIRECT }));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: GITHUB_CLIENT_ID, redirect_uri: REDIRECT, scope: GITHUB_SCOPES, state: "s1",
      code_challenge: createHash("sha256").update("abc").digest("base64url"), code_challenge_method: "S256", allow_signup: "true" });
    expect(GITHUB_SCOPES).toBe("read:user user:email");
    expect(url.toString()).not.toContain(GITHUB_CLIENT_SECRET);
  });

  it("the subject is the numeric id (never the login), with only the primary verified email", async () => {
    const result = await complete("octo-verified");
    expect(result).toEqual({ ok: true, identity: { method: "github", issuer: "https://github.com", subject: "1001", displayName: "Octo Verified", email: "octo@example.test" } });
  });

  it.each([
    ["a primary email that is not verified (a verified one that is not primary is not used either)", "octo-unverified"],
    ["an email list GitHub refuses", "octo-noemail"],
    ["no emails", "octo-second"],
  ])("%s: no email", async (_case, login) => {
    const result = await complete(login);
    expect(result.ok).toBe(true);
    expect(result.ok && result.identity).not.toHaveProperty("email");
    expect(result.ok && result.identity.displayName).toBe(login);
  });

  it("two primary verified rows (never a real answer) are no email, not a guess", async () => {
    const gh = fakeGithub([{ id: 7, login: "twice", emails: [{ email: "a@example.test", primary: true, verified: true }, { email: "b@example.test", primary: true, verified: true }] }]);
    const result = await complete("twice", undefined, gh);
    expect(result.ok && result.identity).not.toHaveProperty("email");
  });

  it("a code is redeemable only with this sign-in's own verifier (PKCE)", async () => {
    const gh = fakeGithub(users);
    const { p } = provider(gh);
    const url = await p.authorizeUrl({ state: "s1", nonce: "right-nonce", redirectUri: REDIRECT });
    const code = new URL(gh.approve(url, "octo-verified")).searchParams.get("code")!;
    const result = await p.complete({ code, nonce: "wrong-nonce", redirectUri: REDIRECT });
    expect(result).toEqual({ ok: false, reason: "GitHub refused the sign-in (bad_verification_code); run agentx login again" });
    expect(gh.state.tokenRequests[0]).toMatchObject({ code_verifier: "wrong-nonce", client_secret: GITHUB_CLIENT_SECRET, redirect_uri: REDIRECT });
  });

  it.each([
    ["an id that is not a positive whole number", { id: "1001", login: "x" }],
    ["a negative id", { id: -1, login: "x" }],
    ["no login", { id: 5 }],
    ["a login GitHub would never issue", { id: 5, login: "a b<script>" }],
  ])("refuses %s, echoing nothing", async (_case, body) => {
    const gh = fakeGithub(users);
    const fetchUser: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/user") return new Response(JSON.stringify(body), { status: 200 });
      return gh.fetch(input, init);
    };
    const p = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: fetchUser, now: () => 0 });
    const url = await p.authorizeUrl({ state: "s", nonce: "n", redirectUri: REDIRECT });
    const result = await p.complete({ code: new URL(gh.approve(url, "octo-verified")).searchParams.get("code")!, nonce: "n", redirectUri: REDIRECT });
    expect(result).toEqual({ ok: false, reason: "GitHub's answer names no GitHub user; run agentx login again" });
  });

  it("an error from GitHub is told by its short code only; a 5xx is try-again", async () => {
    const odd: typeof fetch = async () => new Response(JSON.stringify({ error: "incorrect_client_credentials<b>secret-canary", error_description: "secret-canary" }), { status: 200 });
    const p = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: odd, now: () => 0 });
    const result = await p.complete({ code: "c", nonce: "n", redirectUri: REDIRECT });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("<");
    expect(JSON.stringify(result)).not.toContain("canary-");
    const gh = fakeGithub(users); gh.state.down = true;
    await expect(githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: gh.fetch, now: () => 0 }).complete({ code: "c", nonce: "n", redirectUri: REDIRECT })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it.each([["a token that is not a bearer token", { access_token: "t", token_type: "mac" }], ["no token type", { access_token: "t" }], ["an empty token", { access_token: "", token_type: "bearer" }]])("refuses %s", async (_case, grant) => {
    const odd: typeof fetch = async () => new Response(JSON.stringify(grant), { status: 200 });
    const p = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: odd, now: () => 0 });
    expect(await p.complete({ code: "c", nonce: "n", redirectUri: REDIRECT })).toEqual({ ok: false, reason: "GitHub refused the sign-in (no reason given); run agentx login again" });
  });

  it("GitHub's access token never leaves the adapter", async () => {
    const gh = fakeGithub(users);
    const result = await complete("octo-verified", undefined, gh);
    for (const token of gh.state.issued) expect(JSON.stringify(result)).not.toContain(token);
  });
});

/** The shared world with GitHub turned on (as the sign-in Lambda wires it with the company layer on). */
function world(): SharedSignInWorld & { gh: ReturnType<typeof fakeGithub> } {
  const w = sharedSignInWorld();
  const gh = fakeGithub(users);
  w.deps.config.github = {};
  w.deps.providers.github = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: gh.fetch, now: w.now });
  w.routes.developer.methods.github = true;
  return Object.assign(w, { gh });
}
type Signed = { access?: string; refresh?: string; refused?: string };
/** A real GitHub sign-in through the web app (default) or the CLI, naming a company and an invite or not. */
async function githubSignIn(w: ReturnType<typeof world>, login: string, opts: { cli?: boolean; company?: string; invite?: string } = {}): Promise<Signed> {
  const query = { ...(opts.cli === true ? {} : { client_id: "web-app", redirect_uri: WEB }), ...(opts.company === undefined ? {} : { company: opts.company }), ...(opts.invite === undefined ? {} : { invite: opts.invite }) };
  let response = await w.http(httpEvent("GET", authorizeQuery(query)));
  if (response.statusCode === 200) {
    const link = /href="([^"]*method=github)"/.exec(response.body)?.[1];
    if (link === undefined) return { refused: "no GitHub on the method page" };
    response = await w.http(httpEvent("GET", link.replaceAll("&amp;", "&")));
  }
  if (response.statusCode !== 302) return { refused: `status ${response.statusCode}` };
  const providerUrl = response.headers.location!;
  if (!providerUrl.startsWith("https://github.com/")) return { refused: new URL(providerUrl).searchParams.get("error_description") ?? providerUrl };
  const back = await w.http(httpEvent("GET", w.gh.approve(providerUrl, login)));
  const location = new URL(back.headers.location ?? `${API}/no-redirect-${back.statusCode}`);
  const code = location.searchParams.get("code");
  if (code === null) return { refused: location.searchParams.get("error_description") ?? location.toString() };
  const tokens = await w.exchange(code, opts.cli === true ? {} : { client_id: "web-app", client_secret: SECRET, redirect_uri: WEB });
  if (tokens.status !== 200) return { refused: `exchange ${tokens.status}` };
  return { access: tokens.body.access_token as string, refresh: tokens.body.refresh_token as string };
}

describe("GitHub sign-in (DEC 254h)", () => {
  it("is never offered without Code's company layer, nor before it is configured", () => {
    const w = world();
    expect(enabledMethods(w.deps)).toContain("github");
    const noCompany = { ...w.deps }; delete noCompany.company;
    expect(enabledMethods(noCompany)).not.toContain("github");
    const noConfig = { ...w.deps.config }; delete noConfig.github;
    expect(enabledMethods({ ...w.deps, config: noConfig })).not.toContain("github");
    const noProvider = { ...w.deps.providers }; delete noProvider.github;
    expect(enabledMethods({ ...w.deps, providers: noProvider })).not.toContain("github");
  });

  it("a GitHub person with no company gets the company-less session (web app only); the subject is the numeric id", async () => {
    const w = world();
    const signed = await githubSignIn(w, "octo-verified");
    expect(signed.refused).toBeUndefined();
    expect((await w.access(signed.access)).body).toEqual({ developerId: gid(1001), displayName: "Octo Verified", nameChosen: false, administrator: false, projects: [], notices: [], signInMethod: "github", signInEmail: "octo@example.test" });
    expect(w.db.get(`DEVELOPER#${gid(1001)}`, "META")).toMatchObject({ provider: "github", issuer: "https://github.com", subject: "1001", companyless: true });
    expect(w.db.find((row) => row.entityType === "SESSION" && row.developerId === gid(1001))).toEqual([expect.objectContaining({ amr: "github" })]);
    // The CLI never gets a company-less session.
    expect((await githubSignIn(w, "octo-verified", { cli: true })).refused).toBe("not invited");
  });

  it("the primary verified email spends an email invite; the session is the shared method's, and refresh and the broker accept it", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    const signed = await githubSignIn(w, "octo-verified", { company: X });
    expect(signed.refused).toBeUndefined();
    expect((await w.access(signed.access)).body).toMatchObject({ developerId: gid(1001), companyId: X, companyRole: "member", joinedByInvite: true });
    expect(w.db.find((row) => row.entityType === "SESSION" && row.developerId === gid(1001))).toEqual([expect.objectContaining({ amr: "github", companyId: X, installMethod: true })]);
    expect((await w.refresh(signed.refresh!)).status).toBe(200);
    // Later sign-ins (no company named) land in their membership's company.
    expect((await w.access((await githubSignIn(w, "octo-verified")).access)).body).toMatchObject({ companyId: X });
  });

  it("an unverified or non-primary email spends nothing; a GitHub identity without verified email cannot redeem an invite", async () => {
    const w = world();
    const owner = await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "unverified@example.test", role: "member", expiresInHours: 24 });
    await w.operator({ kind: "company-preapprove", companyId: X, email: "side@example.test", role: "member", expiresInHours: 24 });
    expect((await githubSignIn(w, "octo-unverified", { company: X })).refused).toBe("not invited");
    expect(w.db.get(membershipKey(gid(1002)).pk, membershipKey(gid(1002)).sk)).toBeUndefined();
    expect(w.db.get(companyScoped(X, "PREAPPROVAL"), emailIndexKey("side@example.test").pk)).toMatchObject({ status: "live" });
    // The owner (signed in again into X) mints a link secret; the email-less GitHub person is refused.
    void owner;
    const ownerIn = await w.signIn("owner");
    const minted = await w.call("POST", "/v1/dev/company/preapprovals", ownerIn.access, { email: "link@example.test", role: "member", expiresInHours: 24 });
    const secret = (minted.body as { invite: { secret: string } }).invite.secret;
    const joined = await githubSignIn(w, "octo-noemail", { company: X, invite: secret });
    expect(joined.refused).toBe("This sign-in has no verified email. Sign in with the invited email.");
    expect(w.db.get(membershipKey(gid(1003)).pk, membershipKey(gid(1003)).sk)).toBeUndefined();
    expect(w.db.get(companyScoped(X, "PREAPPROVAL"), emailIndexKey("link@example.test").pk)).toMatchObject({ status: "live" });
  });

  it("a company with its own issuer never takes GitHub: not offered, and refused before any invite is spent", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: B, email: "octo@example.test", role: "member", expiresInHours: 24 });
    // B's method page offers no GitHub; a direct choice of it is refused.
    const page = await w.http(httpEvent("GET", authorizeQuery({ client_id: "web-app", redirect_uri: WEB, company: B })));
    expect(page.body).not.toContain("method=github");
    const request = /request=([^&"]+)/.exec(page.body)![1]!;
    expect((await w.http(httpEvent("GET", `/v1/auth/authorize?request=${request}&method=github`))).statusCode).toBe(400);
    // A member of B (an operator's import) who signs in with GitHub naming no company is refused with B's own-sign-in answer.
    w.db.set({ ...membershipKey(gid(1004)), entityType: "COMPANY_MEMBERSHIP", personId: gid(1004), companyId: B, role: "member", joinedAt: new Date(w.now()).toISOString() });
    expect((await githubSignIn(w, "octo-second")).refused).toBe(OWN_SIGNIN);
    expect(w.db.get(companyScoped(B, "PREAPPROVAL"), emailIndexKey("octo@example.test").pk)).toMatchObject({ status: "live" });
  });

  it("a GitHub session of a company that later gets its own issuer ends at the broker and at refresh", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    const signed = await githubSignIn(w, "octo-verified", { company: X });
    expect((await w.access(signed.access)).status).toBe(200);
    w.db.set({ ...w.issuerRow, pk: companyScoped(X, "SIGNIN_ISSUER") });
    expect((await w.access(signed.access)).status).toBe(401);
    expect((await w.refresh(signed.refresh!)).status).toBe(400);
  });

  it("turned off: the broker refuses GitHub tokens, and turned on again later, sessions from before stay ended", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    const signed = await githubSignIn(w, "octo-verified", { company: X });
    // The CLI too (its token is checked by the broker's own claim check).
    const cli = await githubSignIn(w, "octo-verified", { cli: true });
    expect(await w.cliCheck(cli.access!)).toBe(200);
    w.routes.developer.methods.github = false;
    expect((await w.access(signed.access)).status).toBe(401);
    expect(await w.cliCheck(cli.access!)).toBe(401);
    w.routes.developer.methods.github = true;
    w.tick(120_000);
    w.deps.config.github = { since: Math.floor(w.now() / 1000) - 60 };
    w.routes.developer.since = { ...w.routes.developer.since, github: Math.floor(w.now() / 1000) - 60 };
    expect((await w.access(signed.access)).status).toBe(401);
    expect((await w.refresh(signed.refresh!)).status).toBe(400);
    // Disabled at the sign-in server: no GitHub on the page, and the callback for it answers "expired".
    delete w.deps.config.github;
    const page = await w.http(httpEvent("GET", authorizeQuery({ client_id: "web-app", redirect_uri: WEB })));
    expect(page.body).not.toContain("GitHub");
    expect((await w.http(httpEvent("GET", "/v1/auth/callback/github?code=c&state=s"))).statusCode).toBe(400);
  });

  it("a returning GitHub person with no membership is never a legacy member of the built-in company", async () => {
    const w = world();
    // A GitHub sign-in record that is not company-less (as an import or an older write might leave it).
    w.db.set({ pk: `DEVELOPER#${gid(1004)}`, sk: "META", entityType: "DEVELOPER", developerId: gid(1004), provider: "github", issuer: GITHUB_ISSUER, subject: "1004", displayName: "x",
      revoked: false, firstSignInAt: new Date(w.now() - 86_400_000).toISOString(), lastSignInAt: new Date(w.now() - 86_400_000).toISOString() });
    expect((await githubSignIn(w, "octo-second", { cli: true })).refused).toBe("not invited");
    expect(w.db.get(membershipKey(gid(1004)).pk, membershipKey(gid(1004)).sk)).toBeUndefined();
  });

  it("is not offered on the browser review page, and a GitHub email never links a Slack user", async () => {
    const w = world();
    const start = await w.http(httpEvent("GET", "/v1/auth/browser/authorize?return_to=/review/11111111-1111-4111-8111-111111111111"));
    expect(start.body).not.toContain("method=github");
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    // #1680: the company has a Slack directory that would find this email; a GitHub sign-in never asks it.
    const lookupByEmail = vi.fn(async () => ({ userId: "U0OCTO001" }));
    w.deps.companyDirectory = vi.fn(() => ({ lookupByEmail }));
    expect((await githubSignIn(w, "octo-verified", { company: X })).refused).toBeUndefined();
    expect(lookupByEmail).not.toHaveBeenCalled();
    expect(w.fetch.calls.filter((call) => call.includes("lookupByEmail"))).toEqual([]);
    expect(w.db.get(`DEVELOPER#${gid(1001)}`, "META")).not.toHaveProperty("slackUserId");
  });

  it("a hand-built authorize link naming GitHub for a review-link sign-in is refused before any provider redirect", async () => {
    const w = world();
    const start = await w.http(httpEvent("GET", "/v1/auth/browser/authorize?return_to=/review/11111111-1111-4111-8111-111111111111"));
    const offered = /href="([^"]*request=[^"]*method=(?:slack|oidc))"/.exec(start.body)?.[1];
    expect(offered).toBeDefined();
    const crafted = offered!.replaceAll("&amp;", "&").replace(/method=(slack|oidc)/, "method=github");
    const refused = await w.http(httpEvent("GET", crafted));
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain("Sign-in method not available");
    expect(refused.headers.location).toBeUndefined();
    // The request is still unspent: the offered method works from the same page.
    expect((await w.http(httpEvent("GET", offered!.replaceAll("&amp;", "&")))).statusCode).toBe(302);
  });

  it("a GitHub session outside the built-in company without the shared-method mark is refused at refresh", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    const signed = await githubSignIn(w, "octo-verified", { company: X });
    const [session] = w.db.find((row) => row.entityType === "SESSION" && row.developerId === gid(1001));
    const unmarked = { ...session! }; delete unmarked.installMethod;
    w.db.set(unmarked);
    // Even where the company now has its own issuer (so the unmarked branch would otherwise just check membership).
    w.db.set({ ...w.issuerRow, pk: companyScoped(X, "SIGNIN_ISSUER") });
    expect((await w.refresh(signed.refresh!)).status).toBe(400);
  });

  it("the same GitHub user is the same person after a rename of their login; another user is another person", async () => {
    const w = world();
    await githubSignIn(w, "octo-verified");
    users[0]!.login = "octo-renamed";
    try {
      await githubSignIn(w, "octo-renamed");
      await githubSignIn(w, "octo-second");
    } finally { users[0]!.login = "octo-verified"; }
    expect(w.db.find((row) => row.entityType === "DEVELOPER").map((row) => row.subject).sort()).toEqual(["1001", "1004"]);
  });

  it("neither GitHub's access token nor the client secret is stored or logged", async () => {
    const w = world();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    await githubSignIn(w, "octo-verified", { company: X });
    const everything = JSON.stringify([w.db.find(() => true), w.logs]);
    expect(w.gh.state.issued.length).toBeGreaterThan(0);
    for (const token of w.gh.state.issued) expect(everything).not.toContain(token);
    expect(everything).not.toContain(GITHUB_CLIENT_SECRET);
  });
});

describe("GitHub sign-in settings (DEC 254h)", () => {
  const base = { AGENTX_ENV: "staging", DEVELOPER_TOKEN_ISSUER: "https://x.test/v1/auth" };
  it("is on only for exactly 'enabled', with a usable client id and the secret's name; anything else is a fixed problem", () => {
    expect(developerIdentityConfigFromEnvironment(base)).not.toHaveProperty("github");
    expect(developerIdentityConfigFromEnvironment({ ...base, DEVELOPER_SIGNIN_GITHUB: "Enabled", DEVELOPER_GITHUB_CLIENT_ID: GITHUB_CLIENT_ID, DEVELOPER_GITHUB_SECRET_ID: "s" })).not.toHaveProperty("github");
    expect(developerIdentityConfigFromEnvironment({ ...base, DEVELOPER_SIGNIN_GITHUB: "enabled", DEVELOPER_GITHUB_CLIENT_ID: GITHUB_CLIENT_ID, DEVELOPER_GITHUB_SECRET_ID: "agentx/staging/developer-github", DEVELOPER_GITHUB_SINCE: "1700000000" }))
      .toMatchObject({ github: { since: 1_700_000_000 }, githubSettings: { clientId: GITHUB_CLIENT_ID, secretId: "agentx/staging/developer-github" } });
    for (const env of [{ DEVELOPER_GITHUB_CLIENT_ID: "", DEVELOPER_GITHUB_SECRET_ID: "s" }, { DEVELOPER_GITHUB_CLIENT_ID: "bad id<", DEVELOPER_GITHUB_SECRET_ID: "s" }, { DEVELOPER_GITHUB_CLIENT_ID: GITHUB_CLIENT_ID, DEVELOPER_GITHUB_SECRET_ID: "" }]) {
      const config = developerIdentityConfigFromEnvironment({ ...base, DEVELOPER_SIGNIN_GITHUB: "enabled", ...env });
      expect(config).toHaveProperty("github");
      expect(config).not.toHaveProperty("githubSettings");
      expect(config.githubProblem).toMatch(/^DEVELOPER_GITHUB_(CLIENT|SECRET)_ID is not set; ask an admin to run agentx signin enable github$/);
    }
  });
  it("the broker counts GitHub on when its own switch is (#1614: company mode is the only mode)", () => {
    expect(githubSignInFromEnvironment({ DEVELOPER_SIGNIN_GITHUB: "enabled", COMPANY_SIGNIN: "enabled" })).toBe(true);
    expect(githubSignInFromEnvironment({ DEVELOPER_SIGNIN_GITHUB: "enabled" })).toBe(true);
    expect(githubSignInFromEnvironment({ DEVELOPER_SIGNIN_GITHUB: "disabled", COMPANY_SIGNIN: "enabled" })).toBe(false);
  });
  it("reads the client secret from a JSON object and never echoes it", () => {
    expect(parseGithubClientSecret(JSON.stringify({ clientSecret: GITHUB_CLIENT_SECRET }))).toBe(GITHUB_CLIENT_SECRET);
    for (const bad of ["not json", "[]", JSON.stringify({ clientSecret: "" }), JSON.stringify({ secret: "x" })]) {
      expect(() => parseGithubClientSecret(bad)).toThrow();
      try { parseGithubClientSecret(bad); } catch (error) { expect((error as Error).message).not.toContain(GITHUB_CLIENT_SECRET); }
    }
  });
});

describe("GitHub public workspace creation", () => {
  const request = { mode: "github", requestId: "11111111-1111-4111-8111-111111111111", name: "  Octo team  " };
  const createPath = "/v1/dev/company";
  const ORDINARY_COMPANY = /^org_(?!plg1|inv1)[a-z0-9]{20}$/u;
  async function signup(login = "octo-verified", open = true) {
    const w = world();
    const invites = new CompanyInviteStore({ documentClient: w.db, tableName: "signin", now: w.now, company: w.company, selfServeAllowed: true, publicSignup: true });
    w.deps.companyInvites = invites;
    if (open) expect(await w.handler({ kind: "company-public-signup-set", open: true })).toEqual({ ok: true });
    const signed = await githubSignIn(w, login);
    const create = (body: unknown = request) => w.call("POST", createPath, signed.access, body);
    return { w, invites, signed, create };
  }

  it("checks verified primary on this session, creates exactly once and recovers a lost reply before and after renewal", async () => {
    const { w, signed, create, invites } = await signup();
    expect((await w.access(signed.access)).body).toMatchObject({ githubSignup: true, signInEmail: "octo@example.test" });
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
    const first = await create();
    expect(first).toMatchObject({ status: 200, body: { companyName: "Octo team", companyRole: "owner", companyId: expect.stringMatching(/^org_plg1[a-z0-9]{16}$/) as unknown } });
    await invites.setPublicSignup(false);
    expect(await create({ ...request, name: "Octo team" })).toEqual(first);
    expect(await create({ ...request, name: "Another" })).toMatchObject({ status: 409, body: { error: { code: "IDEMPOTENCY_CONFLICT" } } });
    const renewed = await w.refresh(signed.refresh!);
    expect(renewed.status).toBe(200);
    expect(await w.call("POST", createPath, renewed.body.access_token as string, request)).toEqual(first);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
    expect(w.db.find((row) => row.entityType === "COMPANY_MEMBER_VIEW")).toHaveLength(1);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toMatchObject([{ companyId: first.body.companyId, initialFunding: "pending" }]);
    expect(w.db.find((row) => row.event === "company-github-create")).toHaveLength(1);
    expect(w.db.refusals).toEqual([]);
  });

  it.each(["octo-unverified", "octo-noemail", "octo-second"])("fails closed without a verified primary for %s", async (login) => {
    const { w, signed, create } = await signup(login);
    expect((await w.access(signed.access)).body.githubSignup).toBeUndefined();
    expect((await create()).status).toBe(403);
  });

  it("denies unverified sessions after a later verified sign-in and rejects caller-provided identity or invite fields", async () => {
    const { w, create } = await signup();
    const session = w.db.find((row) => row.entityType === "SESSION")[0]!;
    w.db.set({ ...session, githubPrimaryHash: "0".repeat(64) });
    await githubSignIn(w, "octo-verified");
    expect((await create()).status).toBe(403);
    for (const extra of [{ inviteCode: "" }, { developerId: gid(1001) }, { requestId: "x" }, { role: "owner" }, { mode: "automatic" }]) {
      expect((await create({ ...request, ...extra })).status).toBe(400);
    }
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
  });

  it("requires a registered web client even on a direct identity invocation", async () => {
    const { w } = await signup();
    const session = w.db.find((row) => row.entityType === "SESSION")[0]!;
    const client = { ...w.db.get("SIGNIN_CLIENTS", "CLIENT#web-app")! };
    delete client.webApp;
    w.db.set(client);
    if (typeof session.sessionId !== "string") throw new Error("missing sign-in session");
    const identity = { personId: gid(1001), sessionId: session.sessionId };
    expect(await w.handler({ kind: "company-github-check", ...identity })).toMatchObject({ ok: false });
    expect(await w.handler({ kind: "company-github-create", ...identity, name: "Octo team", requestId: request.requestId })).toMatchObject({ ok: false });
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
  });

  it("public signup is off until both switches are open, and an operator code still makes an ordinary company under pause", async () => {
    const { w, invites, create } = await signup("octo-verified", false);
    expect((await create()).status).toBe(403);
    await invites.setPublicSignup(true);
    await invites.setSelfServe(false);
    expect((await create()).status).toBe(403);
    await invites.setSelfServe(true);
    await invites.setPublicSignup(false);
    w.deps.companyInvites = w.invites;
    expect((await create()).status).toBe(403);
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    expect(await create({ name: "Invited team", inviteCode: code.code })).toMatchObject({ status: 200, body: { companyId: expect.stringMatching(ORDINARY_COMPANY) as unknown } });
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(0);
  });

  // Owner decision: an operator's code always makes a full-access company, never one of the capped public ones, whatever the public switch or its row.
  it.each([
    ["public signup on and open", { publicSignup: true, row: "open" }],
    ["public signup paused (row kept)", { publicSignup: true, row: "paused" }],
    ["the stack switch rolled back but the row is kept", { publicSignup: false, row: "paused" }],
    ["the stack switch rolled back, row open", { publicSignup: false, row: "open" }],
    ["public signup never introduced", { publicSignup: false, row: "absent" }],
  ] as const)("an operator code makes an ordinary company with %s", async (_label, state) => {
    const { w, invites } = await signup("octo-verified", false);
    if (state.row !== "absent") {
      await invites.setPublicSignup(true);
      if (state.row === "paused") await invites.setPublicSignup(false);
    }
    const store = new CompanyInviteStore({ documentClient: w.db, tableName: "signin", now: w.now, company: w.company, selfServeAllowed: true, ...(state.publicSignup ? { publicSignup: true } : {}) });
    w.deps.companyInvites = store;
    const signed = await githubSignIn(w, "octo-verified");
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const created = await w.call("POST", createPath, signed.access, { name: "Invited team", inviteCode: code.code });
    expect(created).toMatchObject({ status: 200, body: { companyName: "Invited team", companyRole: "owner", companyId: expect.stringMatching(ORDINARY_COMPANY) as unknown } });
    const companyId = created.body.companyId as string;
    expect(w.db.find((row) => row.entityType === "COMPANY")).toMatchObject([{ companyId, createdBy: "self-serve" }]);
    expect(w.db.find((row) => row.entityType === "COMPANY_INVITE_CODE")).toMatchObject([{ status: "used", companyId }]);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(0);
    expect(w.db.find((row) => row.event === "company-invite-use")).toMatchObject([{ companyId }]);
    expect(w.db.find((row) => row.event === "company-invite-use")[0]).not.toHaveProperty("mode");
    expect(w.db.find((row) => row.event === "company-invite-use")[0]).not.toHaveProperty("policy");
  });

  it("an ordinary generated company id never carries a public prefix, and an id source that does is refused", async () => {
    for (let i = 0; i < 2000; i++) expect(generateCompanyId()).toMatch(ORDINARY_COMPANY);
    const { w } = await signup("octo-verified", false);
    for (const id of ["org_plg1" + "a".repeat(16), "org_inv1" + "a".repeat(16)]) {
      const store = new CompanyInviteStore({ documentClient: w.db, tableName: "signin", now: w.now, company: w.company, selfServeAllowed: true, newCompanyId: () => id });
      const code = newCompanyInviteCode();
      await store.create(code.codeHash, 1);
      expect(await store.selfCreate({ personId: gid(3001), name: "Team", codeHash: code.codeHash })).toEqual({ ok: false, error: "unavailable" });
    }
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
  });

  it("nothing a public sign-up caller sends makes an ordinary company without a live operator code", async () => {
    const { w, invites, create } = await signup();
    const used = newCompanyInviteCode(), expired = newCompanyInviteCode(), revoked = newCompanyInviteCode(), unknown = newCompanyInviteCode();
    for (const code of [used, expired, revoked]) await invites.create(code.codeHash, 1);
    // Another person spends one code first; the others lapse or are revoked.
    expect(await invites.selfCreate({ personId: gid(3001), name: "Other team", codeHash: used.codeHash })).toMatchObject({ ok: true });
    const lapsing = companyInviteKey(expired.codeHash);
    w.db.set({ ...w.db.get(lapsing.pk, lapsing.sk)!, expiresAt: Math.floor(w.now() / 1000) - 1 });
    expect(await invites.revoke(companyInviteCodeId(revoked.codeHash))).toBe(true);
    const companies = () => w.db.find((row) => row.entityType === "COMPANY").length;
    expect(companies()).toBe(1);
    const answers = [];
    for (const body of [{ name: "Team", inviteCode: "" }, { name: "Team", inviteCode: used.code }, { name: "Team", inviteCode: expired.code }, { name: "Team", inviteCode: revoked.code }, { name: "Team", inviteCode: unknown.code }]) {
      answers.push(await create(body));
    }
    expect(answers.map((answer) => answer.status)).toEqual([403, 403, 403, 403, 403]);
    expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
    expect(companies()).toBe(1);
    // A missing code, a non-text code and a code too long to be one are code attempts too, never public signup and never an ordinary company.
    const { w: other, create: createOther } = await signup();
    for (const body of [{ name: "Team" }, { name: "Team", inviteCode: 7 }, { name: "Team", inviteCode: "x".repeat(5000) }]) expect([403]).toContain((await createOther(body)).status);
    expect(other.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
    expect(w.db.get(membershipKey(gid(1001)).pk, membershipKey(gid(1001)).sk)).toBeUndefined();
  });

  it("a GitHub request without a code makes only a public company, never an ordinary one", async () => {
    const { w, create } = await signup();
    const made = await create();
    expect(made.body.companyId).toMatch(/^org_plg1[a-z0-9]{16}$/u);
    expect(made.body.companyId).not.toMatch(ORDINARY_COMPANY);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
  });

  it("counts invalid code and public attempts against the same five per hour", async () => {
    const { create, invites } = await signup();
    await invites.setPublicSignup(false);
    for (let i = 0; i < 5; i++) expect((await create(i % 2 ? { name: "Team", inviteCode: "" } : request)).status).toBe(403);
    await invites.setPublicSignup(true);
    expect((await create()).status).toBe(429);
  });

  it.each(["public"])("requires the original signed-in GitHub account for %s direct claims, ticket selection and reconnects", async () => {
    const { w, signed, create } = await signup();
    const company = await create(request);
    expect(company.body.companyId).toMatch(/^org_plg1/u);
    const renewal = await w.refresh(signed.refresh!);
    const bindings = new GithubInstallationBindings(w.db, "State", w.now);
    let suspendedAt: string | null = null;
    let lookupDelay = 0;
    w.routes.developer.githubConnect = { bindings, log: () => undefined, github: {
      appSlug: async () => "test-app", oauthClient: async () => ({ clientId: "Iv1.client", clientSecret: SECRET }),
      installation: async (id) => {
        w.tick(lookupDelay);
        return { id, suspendedAt, repositorySelection: "selected", account: { id: 987, login: "octo-organization", type: "Organization" } };
      },
      userControlledInstallations: async (code) => ({ user: { id: code === "different" ? 2002 : 1001, login: "same-login" },
        installations: [{ installationId: 123, accountType: "Organization", accountLogin: "octo-organization", suspended: code === "suspended" }] }),
    } };
    const call = (suffix: string, body: unknown) => w.call("POST", createPath + "/github/" + suffix, renewal.body.access_token as string, body);
    const state = async () => (await call("connect", {})).body.state;
    const session = w.db.find((row) => row.entityType === "SESSION" && row.companyId === company.body.companyId)[0]!;
    w.db.set({ ...session, githubPrimaryHash: "0".repeat(64) });
    expect((await call("connect", {})).status).toBe(403);
    w.db.set(session);
    expect((await call("claim", { state: await state(), code: "different", installationId: 123 })).status).toBe(403);
    expect((await call("claim", { state: await state(), code: "different" })).status).toBe(403);
    expect((await call("claim", { state: await state(), code: "suspended", installationId: 123 })).status).toBe(403);
    expect((await bindings.ownersOf([123]))[0]).toBeUndefined();
    // The authorization was valid at the start of the App lookup, then expired before the binding could commit.
    w.db.set({ ...session, endsAt: Math.floor(w.now() / 1000) + 1 });
    lookupDelay = 2000;
    expect((await call("claim", { state: await state(), code: "same", installationId: 123 })).status).toBe(403);
    expect((await bindings.ownersOf([123]))[0]).toBeUndefined();
    lookupDelay = 0;
    w.db.set(session);
    // Even after GitHub confirmed control, a concurrent identity removal must invalidate the binding transaction.
    const developer = w.db.get(`DEVELOPER#${gid(1001)}`, "META")!;
    const send = w.db.send.bind(w.db);
    let changed = false;
    vi.spyOn(w.db, "send").mockImplementation(async (command) => {
      if (!changed && command instanceof TransactWriteCommand && command.input.TransactItems?.some((step) => step.Put?.Item?.entityType === "GITHUB_INSTALLATION_BINDING")) {
        changed = true;
        w.db.set({ ...developer, unlinkedFrom: gid(2002), unlinkedCompany: X, unlinkedAt: new Date(w.now()).toISOString() });
      }
      return send(command);
    });
    expect((await call("claim", { state: await state(), code: "same", installationId: 123 })).status).not.toBe(200);
    expect(changed).toBe(true);
    expect((await bindings.ownersOf([123]))[0]).toBeUndefined();
    w.db.set(developer);
    const stale = await call("claim", { state: await state(), code: "same" });
    suspendedAt = new Date(w.now()).toISOString();
    expect((await call("choose", { ticket: stale.body.ticket, installationId: 123 })).status).toBe(403);
    expect((await bindings.ownersOf([123]))[0]).toBeUndefined();
    suspendedAt = null;
    const choice = await call("claim", { state: await state(), code: "same" });
    expect(choice.body.status).toBe("choose");
    expect(await call("choose", { ticket: choice.body.ticket, installationId: 123 })).toMatchObject({ status: 200, body: { status: "connected", githubUser: { id: 1001 } } });
    expect((await bindings.ownersOf([123]))[0]).toBe(company.body.companyId);
    expect((await call("claim", { state: await state(), code: "different", installationId: 123 })).status).toBe(403);
    expect(await call("claim", { state: await state(), code: "same", installationId: 123 })).toMatchObject({ status: 200, body: { alreadyConnected: true, githubUser: { id: 1001 } } });
    vi.spyOn(bindings, "companyInstallations").mockResolvedValueOnce([]);
    expect((await call("claim", { state: await state(), code: "same", installationId: 123 })).status).toBe(403);
    expect(w.db.refusals).toEqual([]);
  });

  it("refuses an outstanding request, a removed link and incomplete pending-request evidence", async () => {
    const { w, signed, create } = await signup();
    const id = gid(1001);
    const person = w.db.get(`DEVELOPER#${id}`, "META")!;
    w.db.set({ ...person, unlinkedAt: new Date(w.now()).toISOString(), unlinkedFrom: gid(1002), unlinkedCompany: X });
    expect((await create()).status).toBe(403);
    w.db.set(person);
    const now = w.now() / 1000;
    const pending = { pk: `JOIN_REQUEST_BY_PERSON#${id}`, sk: `COMPANY#${X}`, entityType: "COMPANY_JOIN_REQUEST_VIEW", personId: id, companyId: X, status: "pending",
      requestedAt: new Date(w.now()).toISOString(), validUntil: now + 100, askAgainAt: now + 100, expiresAt: now + 1000, signal: { kind: "slack", teamId: "T123", slackUserId: "U123" }, name: "Example" };
    w.db.set(pending);
    expect((await w.access(signed.access)).body.githubSignup).toBeUndefined();
    expect((await create()).status).toBe(403);
    w.db.set({ ...pending, status: "invalid" });
    expect((await create()).status).toBe(503);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(0);
  });

  it("waits for an offered or started link to be resolved before creating", async () => {
    const w = identityLinkWorld();
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    expect((await w.signIn("U0LINKME1", { slackTeam: TEAM, company: X })).access).toBeDefined();
    w.deps.companyInvites = new CompanyInviteStore({ documentClient: w.db, tableName: "signin", now: w.now, company: w.company, selfServeAllowed: true, publicSignup: true });
    await w.deps.companyInvites.setPublicSignup(true);
    const { access } = await w.githubSignIn("octo-link");
    expect((await w.status(access!)).body.state).toBe("offered");
    expect((await w.access(access)).body.githubSignup).toBeUndefined();
    expect((await w.call("POST", createPath, access, request)).status).toBe(403);
    expect((await w.start(access!, "slack")).status).toBe(200);
    expect((await w.call("POST", createPath, access, request)).status).toBe(403);
    expect((await w.decline(access!)).status).toBe(200);
    expect((await w.access(access)).body.githubSignup).toBe(true);
    expect((await w.call("POST", createPath, access, request)).status).toBe(200);
  });

  it.each(["mixed", "unknown"])("keeps a %s transaction failure retryable without committing a claim", async (reason) => {
    const { w, create } = await signup();
    const send = w.db.send.bind(w.db);
    let fail = true;
    vi.spyOn(w.db, "send").mockImplementation(async (command) => {
      if (fail && command instanceof TransactWriteCommand && command.input.TransactItems?.some((step) => step.Put?.Item?.entityType === "PUBLIC_SIGNUP_CLAIM")) {
        fail = false;
        throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException",
          CancellationReasons: reason === "mixed" ? [{ Code: "ConditionalCheckFailed" }, { Code: "TransactionConflict" }] : undefined });
      }
      return send(command);
    });
    expect((await create()).status).toBe(503);
    expect(w.db.find((row) => row.entityType === "COMPANY" || row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(0);
    expect((await create()).status).toBe(200);
  });

  it("recovers a successful but unacknowledged transaction and never replays to a removed member", async () => {
    const { w, create } = await signup();
    const send = w.db.send.bind(w.db);
    vi.spyOn(w.db, "send").mockImplementation(async (command) => {
      const response = await send(command);
      if (command instanceof TransactWriteCommand && command.input.TransactItems?.some((step) => step.Put?.Item?.entityType === "PUBLIC_SIGNUP_CLAIM")) throw new Error("reply lost");
      return response;
    });
    expect((await create()).status).toBe(200);
    const key = membershipKey(gid(1001));
    w.db.set({ ...w.db.get(key.pk, key.sk)!, revokedAt: new Date(w.now()).toISOString() });
    const replay = await create();
    expect(replay.status).not.toBe(200);
    expect(replay.body).not.toHaveProperty("companyId");
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
  });

  it("keeps an explicit operator code available for OIDC; its ordinary company connects GitHub like any other", async () => {
    const { w, invites } = await signup();
    const owner = await w.signIn("owner");
    expect((await w.call("POST", createPath, owner.access, request)).status).toBe(403);
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const created = await w.call("POST", createPath, owner.access, { name: "Owner's workspace", inviteCode: code.code });
    const companyId = created.body.companyId as string;
    expect(companyId).toMatch(ORDINARY_COMPANY);
    const access = (await w.refresh(owner.refresh!)).body.access_token as string;
    const bindings = new GithubInstallationBindings(w.db, "State", w.now);
    w.routes.developer.githubConnect = { bindings, log: () => undefined, github: {
      appSlug: async () => "example-app", oauthClient: async () => ({ clientId: "Iv1.client", clientSecret: SECRET }),
      installation: async (id) => ({ id, suspendedAt: null, repositorySelection: "selected", account: { id: 764, login: "personal", type: "User" } }),
      userControlledInstallations: async () => ({ user: { id: 764, login: "personal" },
        installations: [{ installationId: 222, accountType: "User", accountLogin: "personal", suspended: false }] }),
    } };
    const start = await w.call("POST", createPath + "/github/connect", access, {});
    expect(start.status).toBe(200);
    expect((await w.call("POST", createPath + "/github/claim", access, { state: start.body.state, code: "authorized", installationId: 222 })).status).toBe(200);
    // An ordinary company has no creator-only restriction: the capped owner rules apply to public GitHub workspaces alone.
    expect((await w.call("POST", createPath + "/github/connect", access, {})).status).toBe(200);
  });

  // Codes no longer issue `inv1` ids, but companies that already have one keep the capped GitHub rules. Their rows are seeded as an earlier release wrote them.
  async function existingInvited(w: SharedSignInWorld, invites: CompanyInviteStore, access: string, refresh: string) {
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const made = await w.call("POST", createPath, access, { name: "Earlier team", inviteCode: code.code });
    const before = made.body.companyId as string, companyId = "org_inv1" + "a".repeat(16);
    for (const row of w.db.find((item) => JSON.stringify(item).includes(before))) {
      w.db.delete(row.pk as string, row.sk as string);
      w.db.set(JSON.parse(JSON.stringify(row).replaceAll(before, companyId)) as typeof row);
    }
    const renewed = await w.refresh(refresh);
    expect(renewed.status).toBe(200);
    const bindings = new GithubInstallationBindings(w.db, "State", w.now);
    w.routes.developer.githubConnect = { bindings, log: () => undefined, github: {
      appSlug: async () => "example-app", oauthClient: async () => ({ clientId: "Iv1.client", clientSecret: SECRET }),
      installation: async (id) => ({ id, suspendedAt: null, repositorySelection: "selected", account: { id: 987, login: "octo-organization", type: "Organization" } }),
      userControlledInstallations: async (code) => ({ user: { id: code === "different" ? 2002 : 1001, login: "same-login" },
        installations: [{ installationId: 333, accountType: "Organization", accountLogin: "octo-organization", suspended: false }] }),
    } };
    const call = (suffix: string, body: unknown) => w.call("POST", createPath + "/github/" + suffix, renewed.body.access_token as string, body);
    const claim = async (user: string) => call("claim", { state: (await call("connect", {})).body.state, code: user, installationId: 333 });
    const company = w.db.find((row) => row.entityType === "COMPANY" && row.companyId === companyId)[0]!;
    return { companyId, bindings, call, claim, company };
  }

  it("an existing org_inv1 company still needs its GitHub owner's own account, and only its creator connects", async () => {
    const { w, invites, signed } = await signup();
    const { companyId, bindings, call, claim, company } = await existingInvited(w, invites, signed.access!, signed.refresh!);
    expect((await claim("different")).status).toBe(403);
    expect((await bindings.ownersOf([333]))[0]).toBeUndefined();
    w.db.set({ ...company, selfServedBy: gid(2002) });
    expect((await call("connect", {})).status).toBe(403);
    w.db.set(company);
    await expect(bindings.claimPerson(companyId, { installationId: 333, accountLogin: "octo-organization" }, gid(1001))).rejects.toThrow();
    expect((await bindings.ownersOf([333]))[0]).toBeUndefined();
    expect((await claim("same")).status).toBe(200);
    expect((await bindings.ownersOf([333]))[0]).toBe(companyId);
  });

  it("an existing org_inv1 company's OIDC creator still connects without GitHub proof, and nobody else does", async () => {
    const { w, invites } = await signup();
    const owner = await w.signIn("owner");
    const { companyId, bindings, call, claim, company } = await existingInvited(w, invites, owner.access!, owner.refresh!);
    w.db.set({ ...company, selfServedBy: gid(2002) });
    expect((await call("connect", {})).status).toBe(403);
    w.db.set(company);
    expect((await claim("different")).status).toBe(200);
    expect((await bindings.ownersOf([333]))[0]).toBe(companyId);
  });

  it("a GitHub person's operator-code company works after renewal with public signup open, and never gains a public one", async () => {
    const { w, invites, signed, create } = await signup();
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const made = await create({ name: "Code team", inviteCode: code.code });
    expect(made.body.companyId).toMatch(ORDINARY_COMPANY);
    expect((await create()).status).not.toBe(200);
    const access = (await w.refresh(signed.refresh!)).body.access_token as string;
    const seen = await w.access(access);
    expect(seen).toMatchObject({ status: 200, body: { companyId: made.body.companyId, companyRole: "owner" } });
    expect(seen.body.githubSignup).toBeUndefined();
    expect((await w.call("POST", createPath, access, request)).status).not.toBe(200);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(0);
    // The code cannot be spent again, by its own user or by anyone else.
    expect((await create({ name: "Again", inviteCode: code.code })).status).not.toBe(200);
    expect(await invites.selfCreate({ personId: gid(3001), name: "Other", codeHash: code.codeHash })).toEqual({ ok: false, error: "refused" });
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
  });

  it("a person with a public workspace cannot trade it for an ordinary company, and the code stays live", async () => {
    const { w, invites, signed, create } = await signup();
    const made = await create();
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const access = (await w.refresh(signed.refresh!)).body.access_token as string;
    for (const token of [signed.access!, access]) expect((await w.call("POST", createPath, token, { name: "Upgrade", inviteCode: code.code })).status).not.toBe(200);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toMatchObject([{ companyId: made.body.companyId }]);
    expect(w.db.find((row) => row.entityType === "COMPANY_INVITE_CODE")).toMatchObject([{ status: "live" }]);
  });

  it.each(["code first", "GitHub first"])("one person racing a code against public signup (%s) gets one company, and the code is spent only if it made it", async (order) => {
    const { w, invites, create } = await signup();
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const byCode = () => create({ name: "Code team", inviteCode: code.code });
    const answers = await Promise.all(order === "code first" ? [byCode(), create()] : [create(), byCode()]);
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1);
    const companies = w.db.find((row) => row.entityType === "COMPANY");
    expect(companies).toHaveLength(1);
    const ordinary = ORDINARY_COMPANY.test(companies[0]!.companyId as string);
    expect(w.db.find((row) => row.entityType === "COMPANY_INVITE_CODE")).toMatchObject([ordinary ? { status: "used", companyId: companies[0]!.companyId } : { status: "live" }]);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(ordinary ? 0 : 1);
  });

  it("opening public signup while a code is being spent changes nothing: one ordinary company, one spent code", async () => {
    const { w, invites, create } = await signup("octo-verified", false);
    const code = newCompanyInviteCode();
    await invites.create(code.codeHash, 1);
    const send = w.db.send.bind(w.db);
    let opened = false;
    vi.spyOn(w.db, "send").mockImplementation(async (command) => {
      if (!opened && command instanceof TransactWriteCommand && command.input.TransactItems?.some((step) => step.Put?.Item?.entityType === "COMPANY")) {
        opened = true;
        await invites.setPublicSignup(true);
      }
      return send(command);
    });
    expect(await create({ name: "Code team", inviteCode: code.code })).toMatchObject({ status: 200, body: { companyId: expect.stringMatching(ORDINARY_COMPANY) as unknown } });
    expect(opened).toBe(true);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
    expect(w.db.find((row) => row.entityType === "COMPANY_INVITE_CODE")).toMatchObject([{ status: "used" }]);
  });

  it("simultaneous identical submissions settle on the same company", async () => {
    const { w, create } = await signup();
    const [one, two] = await Promise.all([create(), create()]);
    expect(one.status).toBe(200);
    expect(two).toEqual(one);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
  });

  it("two sessions of one GitHub user creating at once with different requests make one workspace and one grant claim", async () => {
    const { w, create } = await signup();
    const other = await githubSignIn(w, "octo-verified");
    const [one, two] = await Promise.all([create(), w.call("POST", createPath, other.access, { ...request, requestId: "33333333-3333-4333-8333-333333333333", name: "Second team" })]);
    expect([one.status, two.status].filter((status) => status === 200)).toHaveLength(1);
    for (const entityType of ["COMPANY", "PUBLIC_SIGNUP_CLAIM", "COMPANY_MEMBER_VIEW"]) expect(w.db.find((row) => row.entityType === entityType)).toHaveLength(1);
  });

  it("one request id sent at once with two names makes one workspace and refuses the other name", async () => {
    const { w, create } = await signup();
    const [one, two] = await Promise.all([create(), create({ ...request, name: "Second team" })]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect(w.db.find((row) => row.entityType === "COMPANY")).toHaveLength(1);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(1);
  });

  it.each([["live", undefined], ["removed", "revoked"]])("a person who already joined a company (%s membership) gets no workspace, claim or offer", async (_case, revoked) => {
    const { w, signed, create } = await signup();
    const id = gid(1001);
    const at = new Date(w.now()).toISOString();
    w.db.set({ ...membershipKey(id), entityType: "COMPANY_MEMBERSHIP", personId: id, role: "member", companyId: X, joinedAt: at, ...(revoked === undefined ? {} : { revokedAt: at }) });
    expect((await w.access(signed.access)).body.githubSignup).toBeUndefined();
    expect((await create()).status).not.toBe(200);
    expect(w.db.find((row) => row.entityType === "PUBLIC_SIGNUP_CLAIM")).toHaveLength(0);
    expect(w.db.find((row) => row.entityType === "COMPANY" && row.selfServedBy === id)).toHaveLength(0);
  });

  it.each(["pause", "developer", "member", "session", "client", "link"])("fences a concurrent %s change inside the owner transaction", async (change) => {
    const { w, create } = await signup();
    const id = gid(1001);
    const session = w.db.find((row) => row.entityType === "SESSION")[0]!;
    const send = w.db.send.bind(w.db);
    let changed = false;
    vi.spyOn(w.db, "send").mockImplementation(async (command) => {
      if (!changed && command instanceof TransactWriteCommand && command.input.TransactItems?.some((step) => step.Put?.Item?.entityType === "PUBLIC_SIGNUP_CLAIM")) {
        changed = true;
        const at = new Date(w.now()).toISOString();
        if (change === "pause") w.db.set({ ...PUBLIC_SIGNUP_KEY, open: false });
        if (change === "developer") w.db.set({ ...w.db.get(`DEVELOPER#${id}`, "META")!, revoked: true });
        if (change === "member") w.db.set({ ...membershipKey(id), entityType: "COMPANY_MEMBERSHIP", personId: id, role: "member", companyId: X, joinedAt: at, revokedAt: at });
        if (change === "session") w.db.set({ ...session, revokedAt: at });
        if (change === "client") w.db.set({ ...w.db.get("SIGNIN_CLIENTS", "CLIENT#web-app")!, fullAccess: false });
        if (change === "link") w.db.set({ ...sessionRowKey(sessionBindingOf(session.sessionId as string)), entityType: "IDENTITY_LINK_SESSION", developerId: id, activeLinkId: "x" });
      }
      return send(command);
    });
    expect((await create()).status).not.toBe(200);
    expect(changed).toBe(true);
    expect(w.db.get(signupClaimKey(id).pk, "CLAIM")).toBeUndefined();
    expect(w.db.find((row) => row.entityType === "COMPANY" || row.entityType === "COMPANY_MEMBER_VIEW")).toHaveLength(0);
  });
});
