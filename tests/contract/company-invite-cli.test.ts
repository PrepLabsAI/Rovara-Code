// #1647: `company invite`, `company invites` and `company invites withdraw` against a scripted broker, and `login <url> --company --invite`
// carrying the invite to the sign-in (and saying what a refused invite can mean).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companyInviteEmailHash } from "@agentx/contracts";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { developerLogin, loginInvite } from "../../packages/cli/src/developer/login.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4411";
const ISSUER = `${ORIGIN}/v1/auth`;
const COMPANY = "org_" + "a".repeat(20);
const SECRET = `rvlink_${"s".repeat(32)}`;
const EMAIL = "dev@example.com";
const HASH = companyInviteEmailHash(EMAIL);
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const home = async () => { const dir = await mkdtemp(join(tmpdir(), "rovara-invite-cli-")); dirs.push(dir); return dir; };

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Script = (call: Call) => { status?: number; body: Record<string, unknown> };

const details = (role = "admin") => ({ requestId: "req-1", companyId: COMPANY, name: "Acme", role, members: 2 });
const listed = (invites: unknown[] = []) => ({ requestId: "req-2", invites, more: false });
const pending = { emailHash: HASH, role: "member", status: "pending", expiresAt: "2026-12-05T10:00:00.000Z", createdAt: "2026-11-28T10:00:00.000Z" };

async function cli(script: Script) {
  const dir = await home();
  await saveDeveloperEnvironment(dir, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "local-admin-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [];
  const calls: Call[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call = { method: init?.method ?? "GET", path: target.pathname, body };
    calls.push(call);
    const reply = script(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home: dir }, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  return { run, text: () => out.join(""), errors: () => err.join(""), calls };
}

/** A broker with the details, list and create routes. */
const broker = (invites: unknown[] = [], role = "admin"): Script => ({ method, path }) => {
  if (path === "/v1/dev/company/details") return { body: details(role) };
  if (method === "GET" && path === "/v1/dev/company/preapprovals") return { body: listed(invites) };
  if (method === "POST" && path === "/v1/dev/company/preapprovals") return { body: { requestId: "req-3", ok: true, invite: { secret: SECRET, expiresAt: "2026-12-05T10:00:00.000Z" } } };
  return { status: 404, body: { error: { code: "NOT_FOUND", message: "not found" } } };
};

describe("rovara company invite", () => {
  it("makes the invite and prints the one command the teammate runs, with the company and the invite", async () => {
    const h = await cli(broker());
    expect(await h.run(["company", "invite", " Dev@Example.com "]), h.errors()).toBe(0);
    expect(h.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /v1/dev/company/details", "GET /v1/dev/company/preapprovals", "POST /v1/dev/company/preapprovals"]);
    expect(h.calls[2]!.body).toEqual({ email: "Dev@Example.com", role: "member", expiresInHours: 168 });
    expect(h.text()).toContain("Invited Dev@Example.com to Acme as a member. The invite works once and ends 2026-12-05 10:00 UTC.");
    expect(h.text()).toMatch(new RegExp(`login ${ORIGIN} --company ${COMPANY} --invite ${SECRET}\\n`));
    expect(h.text()).toContain("They sign in with GitHub or your company login, using the email Dev@Example.com.");
  });

  it("takes how long it lasts, and --json carries the invite and the command", async () => {
    const h = await cli(broker());
    expect(await h.run(["--json", "company", "invite", EMAIL, "--expires-in-hours", "48"]), h.errors()).toBe(0);
    expect(h.calls[2]!.body).toMatchObject({ expiresInHours: 48 });
    expect(JSON.parse(h.text())).toMatchObject({ ok: true, data: { companyId: COMPANY, email: EMAIL, emailHash: HASH, invite: SECRET, command: expect.stringContaining(`--invite ${SECRET}`) as unknown } });
  });

  it("refuses a bad email or expiry, and a plain member, before anything is made", async () => {
    for (const argv of [["company", "invite", "not-an-email"], ["company", "invite", EMAIL, "--expires-in-hours", "721"], ["company", "invite", EMAIL, "--expires-in-hours", "0"]]) {
      const h = await cli(broker());
      expect(await h.run(argv)).not.toBe(0);
      expect(h.calls).toEqual([]);
    }
    const member = await cli(broker([], "member"));
    expect(await member.run(["company", "invite", EMAIL])).not.toBe(0);
    expect(member.calls.map((call) => call.path)).toEqual(["/v1/dev/company/details"]);
    expect(member.errors()).toContain("Only a company owner or admin can invite people");
  });

  it("says an email already invited has a pending invite, and how to send a new link", async () => {
    const h = await cli(broker([pending]));
    expect(await h.run(["company", "invite", EMAIL])).not.toBe(0);
    expect(h.calls.filter((call) => call.method === "POST")).toEqual([]);
    expect(h.errors()).toContain(`${EMAIL} already has an invite that ends 2026-12-05 10:00 UTC. To send them a new link: rovara company invites resend ${EMAIL}`);
  });
});

describe("rovara company invites", () => {
  const used = { emailHash: "b".repeat(64), role: "member", status: "used", expiresAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-11-20T00:00:00.000Z", usedAt: "2026-11-21T08:30:00.000Z" };

  it("lists the invites by the email's hash", async () => {
    const h = await cli(broker([pending, used]));
    expect(await h.run(["company", "invites"]), h.errors()).toBe(0);
    expect(h.text()).toBe([
      "Invites (Rovara keeps only a hash of each email; find one with --email <email>):",
      `  pending    ${HASH.slice(0, 12)}  member  made 2026-11-28 10:00 UTC, ends 2026-12-05 10:00 UTC`,
      `  joined     ${"b".repeat(12)}  member  joined 2026-11-21 08:30 UTC`,
    ].join("\n") + "\n");
  });

  it("--email finds one email's invites", async () => {
    const h = await cli(broker([pending, used]));
    expect(await h.run(["--json", "company", "invites", "--email", "DEV@example.com"]), h.errors()).toBe(0);
    expect(JSON.parse(h.text())).toMatchObject({ ok: true, data: { invites: [pending], more: false } });
  });

  it("withdraw sends the email's hash, never the email", async () => {
    const h = await cli(({ method }) => method === "DELETE" ? { body: { requestId: "r", ok: true } } : { status: 500, body: {} });
    expect(await h.run(["company", "invites", "withdraw", EMAIL]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "DELETE", path: `/v1/dev/company/preapprovals/${HASH}`, body: undefined }]);
    expect(h.text()).toBe("Withdrew the invite. Its command no longer works.\n");
  });

  it("withdraw explains the server's one 'not found'", async () => {
    const h = await cli(broker());
    expect(await h.run(["company", "invites", "withdraw", EMAIL])).not.toBe(0);
    expect(h.errors()).toContain("No invite to withdraw for that email in your company");
  });
});

// #1648: resend, from the CLI's own sign-in since the server allows it (owner decision 2026-11-28).
describe("rovara company invites resend", () => {
  const NEW = `rvlink_${"n".repeat(32)}`;
  const resending: Script = ({ method, path, body }) => {
    if (path === "/v1/dev/company/details") return { body: details() };
    if (method === "POST" && path === `/v1/dev/company/preapprovals/${HASH}/resend`) return { body: { requestId: "r", ok: true, invite: { secret: NEW, expiresAt: body?.["expiresInHours"] === 24 ? "2026-11-29T10:00:00.000Z" : "2026-12-05T10:00:00.000Z" } } };
    return { status: 404, body: { error: { code: "NOT_FOUND", message: "not found" } } };
  };

  it("sends the email's hash and the new expiry, and prints the new one-time command", async () => {
    const h = await cli(resending);
    expect(await h.run(["company", "invites", "resend", " Dev@Example.com ", "--expires-in-hours", "24"]), h.errors()).toBe(0);
    expect(h.calls.filter((call) => call.method === "POST")).toEqual([{ method: "POST", path: `/v1/dev/company/preapprovals/${HASH}/resend`, body: { expiresInHours: 24 } }]);
    expect(h.text()).toContain("Sent Dev@Example.com a new invite link to Acme; the old one no longer works. The invite works once and ends 2026-11-29 10:00 UTC.");
    expect(h.text()).toMatch(new RegExp(`login ${ORIGIN} --company ${COMPANY} --invite ${NEW}\n`));
  });

  it("defaults to a week, and --json carries the new invite", async () => {
    const h = await cli(resending);
    expect(await h.run(["--json", "company", "invites", "resend", EMAIL]), h.errors()).toBe(0);
    expect(h.calls.at(-1)!.body).toEqual({ expiresInHours: 168 });
    expect(JSON.parse(h.text())).toMatchObject({ ok: true, data: { email: EMAIL, emailHash: HASH, invite: NEW } });
  });

  it("explains the server's one 'not found', and a plain member is told before anything is sent", async () => {
    const none = await cli(({ path }) => path === "/v1/dev/company/details" ? { body: details() } : { status: 404, body: { error: { code: "NOT_FOUND", message: "not found" } } });
    expect(await none.run(["company", "invites", "resend", EMAIL])).not.toBe(0);
    expect(none.errors()).toContain(`${EMAIL} has no pending invite to resend (it may have been used, withdrawn or have ended). To invite them again: rovara company invite ${EMAIL}`);
    const member = await cli(broker([], "member"));
    expect(await member.run(["company", "invites", "resend", EMAIL])).not.toBe(0);
    expect(member.calls.map((call) => call.path)).toEqual(["/v1/dev/company/details"]);
  });
});

describe("rovara login <url> --company <id> --invite <invite>", () => {
  const configuration = { env: "laptop", apiVersion: "1.0", issuer: ISSUER, authorizationEndpoint: `${ISSUER}/authorize`, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke`, clientId: "agentx-cli", methods: { slack: true, oidc: null } };
  const server = vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ORIGIN}/v1/auth/.well-known/agentx-configuration`) return Response.json(configuration);
    if (url === `${ISSUER}/token`) return Response.json({ access_token: "access.jwt.value", token_type: "Bearer", expires_in: 3600, refresh_token: `agxr_${"r".repeat(43)}` });
    throw new Error(`unexpected ${url}`);
  });
  const answer = (params: Record<string, string>, seen: URL[]) => async (link: string) => {
    const authorize = new URL(link);
    seen.push(authorize);
    const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
    for (const [key, value] of Object.entries(params)) callback.searchParams.set(key, value);
    await fetch(callback);
  };

  it("sends the company and the invite with the sign-in", async () => {
    const seen: URL[] = [];
    await developerLogin({ url: ORIGIN, allowLoopback: true, browser: true, home: await home(), tokenStore: new InMemoryTokenStore(), fetch: server, write: () => undefined,
      invite: { companyId: COMPANY, secret: SECRET }, openBrowser: answer({ code: "agxc_code" }, seen) });
    expect([seen[0]!.searchParams.get("company"), seen[0]!.searchParams.get("invite")]).toEqual([COMPANY, SECRET]);
  });

  it("an invite the server refuses is told as expired, used or withdrawn; other refusals keep the server's words", async () => {
    const options = async (params: Record<string, string>) => ({ url: ORIGIN, allowLoopback: true, browser: true, home: await home(), tokenStore: new InMemoryTokenStore(), fetch: server, write: () => undefined,
      invite: { companyId: COMPANY, secret: SECRET }, openBrowser: answer(params, []) });
    await expect(developerLogin(await options({ error: "access_denied", error_description: "not invited" }))).rejects.toThrow("sign-in refused: this invite did not work: it may have expired, been used already or been withdrawn. Ask the person who invited you for a new one");
    await expect(developerLogin(await options({ error: "access_denied", error_description: "This invite is for another email" }))).rejects.toThrow("sign-in refused: This invite is for another email");
  });

  it("needs both parts, in their own shapes", () => {
    expect(loginInvite(undefined, undefined)).toBeUndefined();
    expect(loginInvite(COMPANY, SECRET)).toEqual({ companyId: COMPANY, secret: SECRET });
    expect(() => loginInvite(COMPANY, undefined)).toThrow("needs both --company and --invite");
    expect(() => loginInvite("acme", SECRET)).toThrow("--company is not a company ID");
    expect(() => loginInvite(COMPANY, "rvinv_code")).toThrow("--invite is not an invite");
  });

  it("refuses an invite with an administrator's sign-in", async () => {
    const h = await cli(broker());
    expect(await h.run(["login", "--company", COMPANY, "--invite", SECRET])).not.toBe(0);
    expect(h.errors()).toContain("an invite is for developer sign-in");
  });
});
