// #1648: `rovara company members|role|remove` against a scripted broker: what is sent, what is printed and asked, and refusals in the server's own words.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { developerTokenKey, saveDeveloperEnvironment } from "../../packages/cli/src/developer/config.js";
import { findMember, type CompanyMemberView } from "../../packages/cli/src/company/people.js";
import { executeCli } from "../../packages/cli/src/main.js";
import { InMemoryTokenStore } from "../../packages/cli/src/token-store.js";

const ORIGIN = "http://127.0.0.1:4412";
const ISSUER = `${ORIGIN}/v1/auth`;
const COMPANY = "org_" + "a".repeat(20);
const MAYA = "a".repeat(64), MAX = "b".repeat(64), OLIVE = "c".repeat(64), GONE = "d".repeat(64);
const entry = { url: ORIGIN, issuer: ISSUER, tokenEndpoint: `${ISSUER}/token`, revocationEndpoint: `${ISSUER}/revoke` };
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const MEMBERS = [
  { personId: MAYA, companyId: COMPANY, role: "admin", joinedAt: "2026-10-01T09:00:00.000Z", name: "Maya Chen", email: "maya@example.test", signsInWith: "slack" },
  { personId: MAX, companyId: COMPANY, role: "member", joinedAt: "2026-10-02T09:00:00.000Z", name: "Max", email: "max@example.test", signsInWith: "oidc" },
  { personId: OLIVE, companyId: COMPANY, role: "owner", joinedAt: "2026-10-03T09:00:00.000Z", name: "Olive", email: "olive@example.test", signsInWith: "github" },
  { personId: GONE, companyId: COMPANY, role: "member", joinedAt: "2026-10-04T09:00:00.000Z", name: "Gus", email: "gus@example.test", revokedAt: "2026-11-01T09:00:00.000Z" },
];
type Call = { method: string; path: string; query: string; body: Record<string, unknown> | undefined };
type Reply = { status?: number; body: Record<string, unknown> };

/** The broker: the company details and member list always answer; `script` answers everything else (or overrides those). */
async function cli(script: (call: Call) => Reply | undefined = () => undefined, answers: boolean[] = []) {
  const home = await mkdtemp(join(tmpdir(), "rovara-company-people-"));
  dirs.push(home);
  await saveDeveloperEnvironment(home, "laptop", entry);
  const tokenStore = new InMemoryTokenStore();
  await tokenStore.set(developerTokenKey(ISSUER), { accessToken: "admin-token", refreshToken: `agxr_${"a".repeat(43)}`, expiresAt: Date.now() + 3_600_000 });
  const out: string[] = [], err: string[] = [], calls: Call[] = [], asked: string[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const call = { method: init?.method ?? "GET", path: target.pathname, query: target.search, body };
    calls.push(call);
    const reply = script(call)
      ?? (call.path === "/v1/dev/company/details" ? { body: { companyId: COMPANY, name: "Acme", role: "admin", members: 3 } }
        : call.path === "/v1/dev/company/members" ? { body: { members: MEMBERS, more: false } }
          : { status: 404, body: { error: { code: "NOT_FOUND", message: `unscripted ${call.method} ${call.path}` } } });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  const confirm = async (question: string) => { asked.push(question); return answers.shift() ?? false; };
  const run = (argv: string[]) => executeCli(["--env", "laptop", ...argv], { fetchImplementation, tokenStore, environments: { home }, confirm, stdout: { write: (text: string) => out.push(text) }, stderr: { write: (text: string) => err.push(text) } });
  const changes = () => calls.filter((call) => call.method !== "GET");
  return { run, text: () => out.join(""), errors: () => err.join(""), calls, changes, asked };
}

describe("rovara company members", () => {
  it("lists the live members with name, email, role, how they sign in and when they joined", async () => {
    const h = await cli();
    expect(await h.run(["company", "members"]), h.errors()).toBe(0);
    expect(h.calls).toEqual([{ method: "GET", path: "/v1/dev/company/members", query: "?limit=100", body: undefined }]);
    expect(h.text()).toMatch(/^3 members:\n {2}Maya Chen \(maya@example\.test\), administrator, signs in with Slack, joined 2026-10-0[12]\n/u);
    expect(h.text()).toContain("Max (max@example.test), member, signs in with company sign-in");
    expect(h.text()).toContain("Olive (olive@example.test), owner, signs in with GitHub");
    expect(h.text()).not.toContain("Gus");
  });

  it("--all also shows removed people; --json gives the rows", async () => {
    const h = await cli();
    expect(await h.run(["company", "members", "--all"]), h.errors()).toBe(0);
    expect(h.text()).toMatch(/Gus \(gus@example\.test\), member, joined .*, removed 2026-1[01]-/u);
    const json = await cli();
    expect(await json.run(["--json", "company", "members"]), json.errors()).toBe(0);
    expect((JSON.parse(json.text()) as { data: { members: unknown[] } }).data.members).toHaveLength(3);
  });

  it("follows the list's pages", async () => {
    const h = await cli((call) => call.path === "/v1/dev/company/members"
      ? { body: call.query.includes("cursor=") ? { members: MEMBERS.slice(1, 2), more: false } : { members: MEMBERS.slice(0, 1), more: true, cursor: "next page" } }
      : undefined);
    expect(await h.run(["company", "members"]), h.errors()).toBe(0);
    expect(h.calls.map((call) => call.query)).toEqual(["?limit=100", "?limit=100&cursor=next%20page"]);
    expect(h.text()).toMatch(/^2 members:/u);
  });

  it("a plain member is told what the server says", async () => {
    const h = await cli((call) => call.path === "/v1/dev/company/members" ? { status: 404, body: { error: { code: "NOT_FOUND", message: "not found" } } } : undefined);
    expect(await h.run(["company", "members"])).not.toBe(0);
    expect(h.errors()).toContain("not found");
  });
});

describe("rovara company role", () => {
  it("shows the change, asks, and sends the role for the member named by email", async () => {
    const h = await cli((call) => call.method === "PUT" ? { body: { ok: true } } : undefined, [true]);
    expect(await h.run(["company", "role", "MAX@example.test", "admin"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This changes Max (max@example.test)'s role in Acme from member to administrator.");
    expect(h.asked).toEqual(["Apply this change?"]);
    expect(h.changes()).toEqual([{ method: "PUT", path: `/v1/dev/company/members/${MAX}/role`, query: "", body: { role: "admin" } }]);
    expect(h.text()).toBe("Max (max@example.test)'s role in Acme is now administrator.\n");
  });

  it("changes nothing when the answer is no, or when the role is already that", async () => {
    const no = await cli(undefined, [false]);
    expect(await no.run(["company", "role", "Max", "admin"]), no.errors()).toBe(0);
    expect(no.changes()).toEqual([]);
    expect(no.text()).toBe("Nothing changed.\n");
    const same = await cli();
    expect(await same.run(["company", "role", "olive@example.test", "owner"]), same.errors()).toBe(0);
    expect(same.asked).toEqual([]);
    expect(same.text()).toBe("Olive (olive@example.test) is already owner.\n");
  });

  it("--yes does not ask; the server's refusal is printed in its words", async () => {
    const h = await cli((call) => call.method === "PUT" ? { status: 403, body: { error: { code: "FORBIDDEN", message: "only an owner can change or remove an owner" } } } : undefined);
    expect(await h.run(["company", "role", "olive@example.test", "member", "--yes"])).not.toBe(0);
    expect(h.asked).toEqual([]);
    expect(h.errors()).toContain("only an owner can change or remove an owner");
  });

  it("refuses an unknown role, an unknown member and a removed one, sending no change", async () => {
    const h = await cli();
    expect(await h.run(["company", "role", "max@example.test", "boss"])).not.toBe(0);
    expect(h.errors()).toContain("the role is member, admin or owner");
    expect(await h.run(["company", "role", "nobody@example.test", "admin"])).not.toBe(0);
    expect(h.errors()).toContain("no member of your company is nobody@example.test; rovara company members lists who is in it");
    expect(await h.run(["company", "role", "gus@example.test", "admin"])).not.toBe(0);
    expect(h.changes()).toEqual([]);
  });
});

describe("rovara company remove", () => {
  const preview = { personId: MAX, role: "member", name: "Max", openTasks: 2, awaitingTheirDecision: 1, ownedProjects: ["payments"], projectGrants: ["web"],
    successor: { personId: MAYA, name: "Maya Chen" }, handOver: { agents: 1, chains: 0, projects: 1, tasks: 2, tasksLeft: 0 }, mayRemove: true };
  const removal = (call: Call): Reply | undefined => call.path.endsWith("/removal-preview") ? { body: preview }
    : call.path.endsWith("/removal") ? { body: { removalId: call.body?.["requestId"], state: "DONE", successorId: MAYA, moved: { agents: 1, chains: 0, projects: 1, tasks: 2, tasksLeft: 0 } } } : undefined;

  it("shows what moves, asks, and removes with a fresh request id and the role it saw", async () => {
    const h = await cli(removal, [true]);
    expect(await h.run(["company", "remove", "max@example.test"]), h.errors()).toBe(0);
    expect(h.errors()).toContain("This removes Max (max@example.test) (member) from Acme");
    expect(h.errors()).toContain("Project access they lose: web.");
    expect(h.errors()).toContain("Maya Chen takes over 1 agent, 0 chains, 1 project (payments) and 2 open tasks.");
    expect(h.errors()).toContain("1 task is waiting on their decision.");
    const sent = h.changes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "POST", path: `/v1/dev/company/members/${MAX}/removal`, body: { expectedRole: "member" } });
    expect(sent[0]!.body!["requestId"]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(sent[0]!.body).not.toHaveProperty("successorId");
    expect(h.text()).toContain("Removed Max (max@example.test) from Acme. Maya Chen took over 1 agent, 0 chains, 1 project and 2 open tasks.");
  });

  it("--to names who takes over, in the preview and the removal", async () => {
    const h = await cli(removal, [true]);
    expect(await h.run(["company", "remove", "Max", "--to", "olive@example.test"]), h.errors()).toBe(0);
    expect(h.calls.find((call) => call.path.endsWith("/removal-preview"))?.query).toBe(`?successorId=${OLIVE}`);
    expect(h.changes()[0]!.body).toMatchObject({ successorId: OLIVE });
  });

  it("removes nothing when the answer is no, or when the preview says the caller may not", async () => {
    const no = await cli(removal, [false]);
    expect(await no.run(["company", "remove", "max@example.test"]), no.errors()).toBe(0);
    expect(no.changes()).toEqual([]);
    const owner = await cli((call) => call.path.endsWith("/removal-preview") ? { body: { ...preview, personId: OLIVE, role: "owner", mayRemove: false } } : undefined);
    expect(await owner.run(["company", "remove", "olive@example.test", "--yes"])).not.toBe(0);
    expect(owner.errors()).toContain("only an owner can remove an owner");
    expect(owner.changes()).toEqual([]);
  });
});

describe("the helpers", () => {
  const members: CompanyMemberView[] = MEMBERS;
  it("findMember takes an email, an exact name or a person id, and refuses a shared name", () => {
    expect(findMember(members, "MAYA@example.test").personId).toBe(MAYA);
    expect(findMember(members, "max").personId).toBe(MAX);
    expect(findMember(members, OLIVE).personId).toBe(OLIVE);
    expect(() => findMember([...members, { ...members[1]!, personId: "9".repeat(64), email: "max2@example.test" }], "Max")).toThrow("2 members are called Max; name them by email instead");
  });
});
