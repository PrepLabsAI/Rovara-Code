// Auth/onboarding redesign, Phase 0, Code half (#14, #15, #5, #27): the auth server's own pages in the brand frame, "Continue with email",
// a distinct detail for "the person cancelled at the provider", and GitHub's account chooser on request only.
import { describe, expect, it } from "vitest";
import { githubSignInProvider } from "../../packages/broker/src/developer/providers.js";
import { BACK_TO_ROVARA_URL, EMAIL_SIGN_IN_NAME, renderAuthPage, shownMethodName } from "../../packages/broker/src/developer/auth-page.js";
import { createDeveloperIdentityHandler } from "../../packages/broker/src/developer/server.js";
import { API, authorizeQuery, httpEvent, identityHarness } from "../support/developer-fakes.js";
import { WEB, sharedSignInWorld, type SharedSignInWorld } from "../support/company-shared-signin-world.js";
import { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, fakeGithub } from "../support/fake-github.js";

describe("the auth server's pages (#14)", () => {
  it("one dark frame with the brand, the environment pill and a way back; production has no pill", () => {
    const beta = renderAuthPage("beta", "Sign in to Rovara", ["One."], [{ href: "/x", label: "Sign in with Slack" }]);
    expect(beta).toContain("background:#15181d");
    expect(beta).toContain('<span class="pill">beta</span>');
    expect(beta).toContain(`<a href="${BACK_TO_ROVARA_URL}">Back to Rovara</a>`);
    expect(beta).toContain('<a class="method" href="/x">Sign in with Slack</a>');
    for (const production of ["production", "Production", "prod"]) expect(renderAuthPage(production, "t", [])).not.toContain('class="pill"');
  });

  it("prints everything escaped and carries no script and no remote file", () => {
    const html = renderAuthPage('b"><script>x</script>', "<img src=x onerror=y>", ["<b>p</b>"], [{ href: '/a"><script>', label: "<i>l</i>" }]);
    expect(html).not.toMatch(/<script|<img|<b>|<i>/);
    expect(html).not.toMatch(/<[a-z]+[^>]*\ssrc=|@import|url\(/);
  });

  it("the method page, the refused-link page and the sign-out pages all use the frame, and the page still says its environment", async () => {
    const h = identityHarness({ slackUsers: [], oidc: {}, oidcUsers: [] });
    const handler = createDeveloperIdentityHandler({ ...h.deps, config: { ...h.deps.config, env: "production", envLabel: "beta" } });
    const html = async (path: string) => (await handler(httpEvent("GET", path)) as { statusCode: number; headers: Record<string, string>; body: string });
    const pages = [
      await html(authorizeQuery()),
      await html(authorizeQuery({ client_id: "other" })),
      await html("/v1/auth/end-session?client_id=nobody&post_logout_redirect_uri=https%3A%2F%2Fevil.example.test%2F"),
      await html("/v1/auth/end-session/return"),
    ];
    for (const page of pages) {
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.body).toContain('<span class="pill">beta</span>');
      expect(page.body).toContain("Back to Rovara");
      expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    }
    expect(pages[0]!.body).toContain("Environment: beta");
    expect(pages[2]!.body).toContain("This sign-out link is not valid");
    expect(pages[3]!.body).toContain("You are signed out");
  });
});

describe("Continue with email (#15)", () => {
  it("shows the old hosted display name as Continue with email, and leaves every other name alone", () => {
    for (const old of ["Rovara sign-in", "rovara sign-in", " Rovara sign-in "]) expect(shownMethodName(old)).toBe(EMAIL_SIGN_IN_NAME);
    for (const same of ["Okta", "Company sign-in", "Rovara sign-in help"]) expect(shownMethodName(same)).toBe(same);
  });

  it("the method page button and the configuration answer say it; the identity provider is unchanged", async () => {
    const h = identityHarness({ slack: true, oidc: {}, oidcUsers: [] });
    const config = { ...h.deps.config, oidc: { displayName: "Rovara sign-in" } };
    const handler = createDeveloperIdentityHandler({ ...h.deps, config });
    const page = await handler(httpEvent("GET", authorizeQuery())) as { body: string };
    expect(page.body).toContain(">Continue with email</a>");
    expect(page.body).not.toContain("Rovara sign-in");
    expect(page.body).toContain(">Sign in with Slack</a>");
    const configuration = await handler(httpEvent("GET", "/v1/auth/.well-known/agentx-configuration")) as { statusCode: number; body: string };
    expect(configuration.statusCode).toBe(200);
    expect((JSON.parse(configuration.body) as { methods: { oidc: unknown } }).methods.oidc).toEqual({ displayName: "Continue with email" });
    expect(h.deps.providers.oidc?.method).toBe("oidc");
  });
});

type World = SharedSignInWorld & { gh: ReturnType<typeof fakeGithub> };
function world(): World {
  const w = sharedSignInWorld();
  const gh = fakeGithub([{ id: 1001, login: "octo", name: "Octo", emails: [{ email: "octo@example.test", primary: true, verified: true }] }]);
  w.deps.config.github = {};
  w.deps.providers.github = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: gh.fetch, now: w.now });
  w.routes.developer.methods.github = true;
  return Object.assign(w, { gh });
}
const WEB_CLIENT = { client_id: "web-app", redirect_uri: WEB };
/** Starts a web sign-in with the given method; returns the provider URL it was sent to and the state Code made. */
async function start(w: World, method: string, extra: Record<string, string> = {}) {
  const response = await w.http(httpEvent("GET", authorizeQuery({ ...WEB_CLIENT, method, ...extra })));
  expect(response.statusCode).toBe(302);
  const to = new URL(response.headers.location!);
  return { to, state: to.searchParams.get("state")! };
}

describe("cancelled at the provider (#5, Code half)", () => {
  const callback = (w: World, method: string, state: string, query: Record<string, string>) =>
    w.http(httpEvent("GET", `/v1/auth/callback/${method}?${new URLSearchParams({ state, ...query }).toString()}`));
  const back = (response: { statusCode: number; headers: Record<string, string> }) => { expect(response.statusCode).toBe(302); return new URL(response.headers.location!); };

  it.each(["github"])("%s: the provider's own access_denied is error_detail=cancelled, with error and description kept as before", async (method) => {
    const w = world();
    const { state } = await start(w, method);
    const to = back(await callback(w, method, state, { error: "access_denied", error_description: "The user has denied your application access." }));
    expect(`${to.origin}${to.pathname}`).toBe(WEB);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("error_detail")).toBe("cancelled");
    expect(to.searchParams.get("error_description")).toBe("the sign-in was cancelled at GitHub; start signing in again");
    expect(to.searchParams.get("code")).toBeNull();
    expect(to.searchParams.get("state")).toBe("cli-state");
  });

  it("any other provider error, or none, keeps the old answer and carries no error_detail (it is never a made-up cancel)", async () => {
    for (const query of [{ error: "server_error" }, { error: "temporarily_unavailable" }, { error: "<script>" }, {}]) {
      const w = world();
      const { state } = await start(w, "github");
      const to = back(await callback(w, "github", state, query));
      expect(to.searchParams.get("error")).toBe("access_denied");
      expect(to.searchParams.get("error_detail")).toBeNull();
      expect(to.searchParams.get("error_description")).toBe("the sign-in was cancelled at GitHub; start signing in again");
    }
  });

  it("a refusal that is not a cancel (not invited, a removed member) never carries error_detail", async () => {
    const w = world();
    // The CLI never gets a company-less session: this person is not invited.
    const first = await w.http(httpEvent("GET", authorizeQuery({ method: "github" })));
    const done = back(await w.http(httpEvent("GET", w.gh.approve(first.headers.location!, "octo"))));
    expect(done.searchParams.get("error")).toBe("access_denied");
    expect(done.searchParams.get("error_description")).toBe("not invited");
    expect(done.searchParams.get("error_detail")).toBeNull();
  });

  it("the state is still checked first: a forged or reused state with error=access_denied gets the expired page, never a redirect", async () => {
    const w = world();
    const forged = await callback(w, "github", "forged-state", { error: "access_denied" });
    expect(forged.statusCode).toBe(400);
    expect(forged.headers.location).toBeUndefined();
    const { state } = await start(w, "github");
    back(await callback(w, "github", state, { error: "access_denied" }));
    const reused = await callback(w, "github", state, { error: "access_denied" });
    expect(reused.statusCode).toBe(400);
    expect(reused.headers.location).toBeUndefined();
  });

  it("the CLI's loopback gets the same detail (an extra parameter it ignores)", async () => {
    const w = world();
    const first = await w.http(httpEvent("GET", authorizeQuery({ method: "github" })));
    const state = new URL(first.headers.location!).searchParams.get("state")!;
    const to = back(await callback(w, "github", state, { error: "access_denied" }));
    expect(to.origin).toBe("http://127.0.0.1:49152");
    expect(to.searchParams.get("error_detail")).toBe("cancelled");
  });
});

describe("GitHub account chooser (#27)", () => {
  it("is sent as GitHub's prompt=select_account only when asked, and only for GitHub", async () => {
    const w = world();
    expect((await start(w, "github")).to.searchParams.get("prompt")).toBeNull();
    const asked = await start(w, "github", { prompt: "select_account" });
    expect(asked.to.origin + asked.to.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(asked.to.searchParams.get("prompt")).toBe("select_account");
    // PKCE, state and scope are untouched by it.
    expect(asked.to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.to.searchParams.get("state")).not.toBeNull();
  });

  it("no other prompt value is passed on (no login, none, consent, or a made-up one)", async () => {
    for (const prompt of ["login", "none", "consent", "select_account select_account", "SELECT_ACCOUNT", ""]) {
      const w = world();
      expect((await start(w, "github", { prompt })).to.searchParams.get("prompt"), prompt).toBeNull();
    }
  });

  it("Slack and the company sign-in never get it", async () => {
    const w = world();
    const slack = await start(w, "slack", { prompt: "select_account" });
    expect(slack.to.searchParams.get("prompt")).toBeNull();
    expect(slack.to.hostname).toBe("slack.com");
  });

  it("survives the method page: the GitHub button carries it, the others do not", async () => {
    const w = world();
    const page = await w.http(httpEvent("GET", authorizeQuery({ ...WEB_CLIENT, prompt: "select_account" })));
    expect(page.statusCode).toBe(200);
    const links = [...page.body.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
    const github = links.find((l) => l.includes("method=github"))!;
    expect(github).toContain("prompt=select_account");
    for (const other of links.filter((l) => l.includes("request=") && !l.includes("method=github"))) expect(other).not.toContain("prompt=");
    const followed = await w.http(httpEvent("GET", github));
    expect(new URL(followed.headers.location!).searchParams.get("prompt")).toBe("select_account");
    // Without it the button carries nothing.
    const plain = await w.http(httpEvent("GET", authorizeQuery({ ...WEB_CLIENT })));
    expect(plain.body).not.toContain("prompt=");
  });

  it("changes nobody's identity checks: the same GitHub person still signs in the same way", async () => {
    const w = world();
    const { to } = await start(w, "github", { prompt: "select_account" });
    const done = await w.http(httpEvent("GET", w.gh.approve(to.toString(), "octo")));
    expect(done.statusCode).toBe(302);
    expect(new URL(done.headers.location!).origin + new URL(done.headers.location!).pathname).toBe(WEB);
    expect(API).toBeDefined();
  });
});
