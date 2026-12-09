// AUTH-IDENTITY: the world the identity-link tests share: the real sign-in server and broker routes over one wire-level table, a fake GitHub, and the install's own Slack workspace. P is a GitHub person who is a
// member of company X; "the Slack person" signs in with Slack, from the install's own workspace, with the SAME verified email and no company.
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { AgentXError, SLACK_OIDC_ISSUER, type WorkspaceInstance } from "@agentx/contracts";
import type { DeveloperTaskActions } from "../../packages/broker/src/aws/developer-task-actions.js";
import { routeDeveloperRequest } from "../../packages/broker/src/aws/developer-routes.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { signInLinksThroughLambda } from "../../packages/broker/src/aws/sign-in-link-routes.js";
import { GITHUB_ISSUER, githubSignInProvider } from "../../packages/broker/src/developer/providers.js";
import { API, authorizeQuery, httpEvent, TEAM } from "./developer-fakes.js";
import { SECRET, WEB, X, sharedSignInWorld } from "./company-shared-signin-world.js";
import { GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, fakeGithub, type FakeGithubUser } from "./fake-github.js";

export const OTHER_TEAM = "T0OTHER9";
export const githubUsers: FakeGithubUser[] = [
  { id: 2001, login: "octo-link", name: "Octo Link", emails: [{ email: "octo@example.test", primary: true, verified: true }] },
  { id: 2002, login: "octo-two", name: "Octo Two", emails: [{ email: "two@example.test", primary: true, verified: true }] },
  // An account whose only matching address is NOT verified (a person claiming an email they never proved).
  { id: 2003, login: "octo-fake", name: "Octo Fake", emails: [{ email: "octo@example.test", primary: true, verified: false }] },
  // An attacker's own second account: verified, a different address, and a member of nothing.
  { id: 2004, login: "attacker", name: "Attacker", emails: [{ email: "attacker@example.test", primary: true, verified: true }] },
  { id: 2005, login: "octo-late", name: "Octo Late", emails: [{ email: "late@example.test", primary: true, verified: true }] },
];
export const slackUsers = [
  { userId: "U0LINKME1", name: "Link Me", email: "octo@example.test" },
  { userId: "U0SOLO001", name: "Solo", email: "solo@example.test" },
  // The attacker controls this Slack account: it claims the victim's (verified) address.
  { userId: "U0ATTACK1", name: "Attacker Slack", email: "octo@example.test" },
  // A person in ANOTHER workspace: Slack's email there proves nothing to Rovara.
  { userId: "U0AWAY001", teamId: OTHER_TEAM, name: "Away", email: "octo@example.test" },
  { userId: "U0LATE001", name: "Late", email: "late@example.test" },
];
export const gid = (id: number) => ownerKeyForSubject(GITHUB_ISSUER, String(id));
export const sid = (subject: string) => ownerKeyForSubject(SLACK_OIDC_ISSUER, subject);
export const VERIFIER = "l".repeat(64);
export const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
export const STATE = "cloud-state-0123456789";
export const P = gid(2001);

export type Api = { status: number; body: Record<string, unknown> };

export function identityLinkWorld() {
  const w = sharedSignInWorld({ slackUsers });
  const gh = fakeGithub(githubUsers);
  w.deps.config.github = {};
  w.deps.providers.github = githubSignInProvider({ clientId: GITHUB_CLIENT_ID, clientSecret: async () => GITHUB_CLIENT_SECRET, fetch: gh.fetch, now: w.now });
  w.routes.developer.methods.github = true;
  w.routes.developer.signInLinks = signInLinksThroughLambda(async (payload) => ({ Payload: new TextEncoder().encode(JSON.stringify(await w.handler(JSON.parse(new TextDecoder().decode(payload)) as never))) }));
  w.routes.tasks = { workspace: async () => ({ status: "READY" }) as WorkspaceInstance, operations: async () => [], pullRequests: async () => [] } as unknown as DeveloperTaskActions;
  /** A broker call, keeping the refusal's words. */
  const api = async (method: string, path: string, token: string, body?: unknown): Promise<Api> => {
    const request = { method, path, headers: { authorization: `Bearer ${token}` }, requestId: "r", ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    try { return { status: 200, body: await routeDeveloperRequest(w.routes, request, new URL(path, "https://broker.example.test")) as Record<string, unknown> }; } catch (error) {
      if (!(error instanceof AgentXError)) throw error;
      return { status: error.statusCode, body: { error: { code: error.code, message: error.message.slice(error.code.length + 2) } } };
    }
  };
  /** A real GitHub sign-in through the web app. */
  const githubSignIn = async (login: string, opts: { company?: string } = {}): Promise<{ access?: string; refused?: string }> => {
    let response = await w.http(httpEvent("GET", authorizeQuery({ client_id: "web-app", redirect_uri: WEB, ...(opts.company === undefined ? {} : { company: opts.company }) })));
    if (response.statusCode === 200) response = await w.http(httpEvent("GET", /href="([^"]*method=github)"/.exec(response.body)![1]!.replaceAll("&amp;", "&")));
    const providerUrl = response.headers.location!;
    if (!providerUrl.startsWith("https://github.com/")) return { refused: new URL(providerUrl).searchParams.get("error_description") ?? providerUrl };
    const location = new URL((await w.http(httpEvent("GET", gh.approve(providerUrl, login)))).headers.location!);
    const code = location.searchParams.get("code");
    if (code === null) return { refused: location.searchParams.get("error_description") ?? "refused" };
    const tokens = await w.exchange(code, { client_id: "web-app", client_secret: SECRET, redirect_uri: WEB });
    return { access: tokens.body.access_token as string };
  };
  /** The browser at the provider and back at Code's callback: Code's redirect to the web app. */
  const atProvider = async (authorizeUrl: string, who: { slack?: string; team?: string; github?: string }) => {
    const callback = who.github !== undefined ? gh.approve(authorizeUrl, who.github) : w.slack.approve(authorizeUrl, who.slack!, who.team === undefined ? {} : { teamId: who.team });
    const answer = await w.http(httpEvent("GET", callback));
    return { callback, answer, location: answer.headers.location === undefined ? undefined : new URL(answer.headers.location) };
  };
  const status = (token: string) => api("GET", "/v1/dev/me/identity-link", token);
  const start = (token: string, method: "slack" | "github" | "oidc", overrides: Record<string, unknown> = {}) =>
    api("POST", "/v1/dev/me/identity-link/start", token, { method, challenge: CHALLENGE, returnTo: WEB, state: STATE, ...overrides });
  const finish = (token: string, back: URL, verifier = VERIFIER) =>
    api("POST", "/v1/dev/me/identity-link/finish", token, { linkId: back.searchParams.get("link_id"), linkCode: back.searchParams.get("link_code"), verifier });
  const decline = (token: string) => api("POST", "/v1/dev/me/identity-link/decline", token, {});
  /** P: a GitHub person, a member of X (invited by email). */
  const githubMember = async () => {
    await w.setup();
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    const signed = await githubSignIn("octo-link", { company: X });
    return signed.access!;
  };
  /** A company-less Slack sign-in through the web app (the install's own workspace by default): its access token. */
  const slackAlone = async (user = "U0LINKME1", team: string = TEAM) => {
    const signed = await w.signIn(user, { slackTeam: team });
    return { access: signed.access!, refresh: signed.refresh!, id: decodeJwt(signed.access!).sub! };
  };
  /** The whole proof, start to a code in the browser: method A is GitHub as `login`. */
  const prove = async (token: string, who: { github?: string; slack?: string; team?: string } = { github: "octo-link" }, method: "slack" | "github" = "github") => {
    const started = await start(token, method);
    if (started.status !== 200) return { started, location: undefined as URL | undefined };
    const { location } = await atProvider(started.body.authorizeUrl as string, who);
    return { started, location };
  };
  const linkRows = () => w.db.find((row) => row.entityType === "IDENTITY_LINK");
  const sessionRows = () => w.db.find((row) => row.entityType === "IDENTITY_LINK_SESSION");
  return Object.assign(w, { gh, api, githubSignIn, atProvider, status, start, finish, decline, githubMember, slackAlone, prove, linkRows, sessionRows, API });
}
export type IdentityLinkWorld = ReturnType<typeof identityLinkWorld>;
