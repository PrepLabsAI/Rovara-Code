// #1673: `rovara admin project grant|revoke` change a project's members as the person signed in with `rovara login`, through the routes the website uses
// (PUT and DELETE /v1/dev/client/projects/{project}/members/{developerId}), never the install admin's change route. Against a scripted broker.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4413";
const ISSUER = `${ORIGIN}/v1/auth`;
const MAYA = "a".repeat(64), MAX = "b".repeat(64);
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const MEMBERS = [
  { personId: MAYA, role: "admin", joinedAt: "2026-10-01T09:00:00.000Z", name: "Maya Chen", email: "maya@example.test" },
  { personId: MAX, role: "member", joinedAt: "2026-10-02T09:00:00.000Z", name: "Max", email: "max@example.test" },
];
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Call = { method: string; path: string; authorization: string | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

async function cli(script: (call: Call) => Reply | undefined = () => undefined, answers: boolean[] = []) {
  const home = await mkdtemp(join(tmpdir(), "rovara-project-access-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "person-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [], asked: string[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call = { method: init?.method ?? "GET", path: target.pathname, authorization: (init?.headers as Record<string, string> | undefined)?.authorization };
    calls.push(call);
    const member = /^\/v1\/dev\/client\/projects\/payments\/members\/([^/]+)$/.exec(call.path);
    const reply = script(call)
      ?? (call.path === "/v1/dev/company/members" ? { body: { members: MEMBERS, more: false } }
        : member !== null ? { body: { project: "payments", developerId: decodeURIComponent(member[1]!), outcome: call.method === "PUT" ? "granted" : "revoked" } }
          : { status: 404, body: { error: { code: "NOT_FOUND", message: `unscripted ${call.method} ${call.path}` } } });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const confirm = async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, confirm, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  const changes = () => calls.filter((call) => call.method !== "GET");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, changes, asked };
}

describe("rovara admin project grant and revoke", () => {
  it("grant: names someone in the company by email, says what it will do, asks, and gives them access as the signed-in person", async () => {
    const h = await cli(undefined, [true]);
    expect(await h.run(["admin", "project", "grant", "--project", "payments", "--developer", "Max@Example.test"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This gives Max (max@example.test) access to project payments: they can hand it tasks from an AI tool.");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.changes()).toEqual([{ method: "PUT", path: `/v1/dev/client/projects/payments/members/${MAX}`, authorization: "Bearer person-token" }]);
    expect(h.calls.some((call) => call.path.startsWith("/v1/admin/"))).toBe(false);
    expect(h.text()).toBe("Max (max@example.test) can now hand tasks to payments.\n");
  });

  it("revoke: a developer ID or a Slack user ID goes to the route as it is, without reading the member list", async () => {
    const h = await cli(undefined, [true, true]);
    expect(await h.run(["admin", "project", "revoke", "--project", "payments", "--developer", MAX]), h.errors()).toBe(0);
    expect(await h.run(["--project", "payments", "admin", "project", "revoke", "--developer", "U0NEW00001"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([
      { method: "DELETE", path: `/v1/dev/client/projects/payments/members/${MAX}`, authorization: "Bearer person-token" },
      { method: "DELETE", path: "/v1/dev/client/projects/payments/members/U0NEW00001", authorization: "Bearer person-token" },
    ]);
    expect(h.errors()).toContain("This takes Slack user U0NEW00001's access to project payments away.");
    expect(h.text()).toContain("Slack user U0NEW00001 no longer has access to payments.");
  });

  it("a no changes nothing; --yes asks nothing; --json gives the outcome", async () => {
    const declined = await cli(undefined, [false]);
    expect(await declined.run(["admin", "project", "grant", "--project", "payments", "--developer", MAX]), declined.errors()).toBe(0);
    expect(declined.changes()).toEqual([]);
    expect(declined.text()).toBe("Nothing changed.\n");
    const yes = await cli((call) => call.method === "PUT" ? { body: { project: "payments", developerId: MAX, outcome: "already_member" } } : undefined);
    expect(await yes.run(["--json", "admin", "project", "grant", "--project", "payments", "--developer", MAX, "--yes"]), yes.errors()).toBe(0);
    expect(yes.asked).toEqual([]);
    expect((JSON.parse(yes.text()) as { data: Record<string, unknown> }).data).toMatchObject({ env: "laptop", url: ORIGIN, applied: true, project: "payments", developerId: MAX, outcome: "already_member" });
  });

  it("prints the server's refusal in its own words", async () => {
    const h = await cli((call) => call.method === "PUT"
      ? { status: 403, body: { error: { code: "FORBIDDEN", message: "Only a company owner or admin, or the project's admin, can see and change its members." } } } : undefined, [true]);
    expect(await h.run(["admin", "project", "grant", "--project", "payments", "--developer", MAX])).not.toBe(0);
    expect(h.errors()).toContain("Only a company owner or admin, or the project's admin, can see and change its members.");
  });

  it("someone not in the company, by email, is refused before anything changes", async () => {
    const h = await cli(undefined, [true]);
    expect(await h.run(["admin", "project", "grant", "--project", "payments", "--developer", "nobody@example.test"])).not.toBe(0);
    expect(h.errors()).toContain("no member of your company is nobody@example.test");
    expect(h.changes()).toEqual([]);
  });

  it("without a rovara login sign-in, says to sign in and sends nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "rovara-project-access-"));
    dirs.push(home);
    const err: string[] = [];
    const calls: string[] = [];
    const fetchImplementation: typeof fetch = async (input) => { calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url); return new Response("{}"); };
    expect(await executeCli(["admin", "project", "grant", "--project", "payments", "--developer", MAX, "--yes"],
      { fetchImplementation, tokenStore: new InMemoryTokenStore(), environments: { home }, stdout: { write: () => true }, stderr: { write: (text: string) => err.push(text) } })).not.toBe(0);
    expect(err.join("")).toContain("login");
    expect(calls).toEqual([]);
  });
});
