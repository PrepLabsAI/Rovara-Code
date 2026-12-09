// AUTH-IDENTITY #22: the verified-email index (what it holds, what it never holds), its resumable backfill, the operator scripts, the broker routes of the link offer, and the whole offer under the synthesized
// sign-in role (every table call it makes is one the role allows; no scan, no delete).
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { IDENTITY_LINK_TEXT } from "@agentx/contracts";
import { BACKFILL_STATE_KEY, backfillEntry, runVerifiedEmailBackfill, verifiedEmailHash, type BackfillIo, type BackfillState } from "../../packages/broker/src/developer/identity-email-index.js";
import { main as backfillMain } from "../../scripts/identity-email-backfill.js";
import { main as releaseMain } from "../../scripts/identity-release.js";
import { signInRolePolicy, underSignInRole, type TableCall } from "../support/signin-role-policy.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { TEAM } from "../support/developer-fakes.js";
import { X } from "../support/company-shared-signin-world.js";
import { OTHER_TEAM, P, gid, identityLinkWorld, sid } from "../support/identity-link-world.js";

skipLambdaBundling();
const record = (id: string, extra: Record<string, unknown> = {}) => ({ pk: `DEVELOPER#${id}`, sk: "META", entityType: "DEVELOPER", provider: "github", issuer: "https://github.com", revoked: false, email: "Octo@Example.test", ...extra });

describe("the index's hash and what the backfill takes from a record", () => {
  it("normalises like the company email index, and only an address hashes", () => {
    expect(verifiedEmailHash(" Octo@Example.TEST ")).toBe(verifiedEmailHash("octo@example.test"));
    expect(verifiedEmailHash("octo@example.test")).toMatch(/^[a-f0-9]{64}$/);
    for (const bad of [undefined, 5, "", "no-at", "a b@c.d", `${"x".repeat(70)}@example.test`]) expect(verifiedEmailHash(bad)).toBeUndefined();
  });

  it("hashes printable ASCII only: no other character can fold one address onto another, and no Unicode form is a hint", () => {
    // The Kelvin sign lowercases to "k": "\u212Aim@example.test" must never hash like "kim@example.test".
    expect("\u212Aim@example.test".toLowerCase()).toBe("kim@example.test");
    for (const folded of ["\u212Aim@example.test", "kim@\u212Axample.test", "\u0130o@example.test", "jos\u00e9@example.test", "jose\u0301@example.test", "octo@exa\u200bmple.test", "\uFF4Fcto@example.test"]) {
      expect(verifiedEmailHash(folded), folded).toBeUndefined();
    }
    expect(verifiedEmailHash("kim@example.test")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("indexes a verified GitHub, Slack or install-OIDC email; skips every other record, with a counted reason", () => {
    const id = "1".repeat(64);
    expect(backfillEntry(record(id), undefined)).toEqual({ identityId: id, method: "github", hash: verifiedEmailHash("octo@example.test") });
    expect(backfillEntry(record(id, { provider: "slack", subject: "U0LINKME1" }), undefined)).toMatchObject({ method: "slack" });
    // Another Slack workspace's member (`<team>:<user>`) or a Slack record with no subject: never indexed, even from an older record that kept an email.
    expect(backfillEntry(record(id, { provider: "slack", subject: "T0OTHER9:U0AWAY001" }), undefined)).toBe("foreign_issuer");
    expect(backfillEntry(record(id, { provider: "slack" }), undefined)).toBe("foreign_issuer");
    expect(backfillEntry(record(id, { email: "\u212Aim@example.test" }), undefined)).toBe("bad_email");
    expect(backfillEntry(record(id, { provider: "oidc", issuer: "https://idp.example.test" }), "https://idp.example.test")).toMatchObject({ method: "oidc" });
    expect(backfillEntry(record(id, { provider: "oidc", issuer: "https://company.example.test" }), "https://idp.example.test")).toBe("foreign_issuer");
    expect(backfillEntry(record(id, { provider: "oidc" }), undefined)).toBe("foreign_issuer");
    expect(backfillEntry(record(id, { email: undefined }), undefined)).toBe("no_email");
    expect(backfillEntry(record(id, { email: "nope" }), undefined)).toBe("bad_email");
    expect(backfillEntry(record(id, { provider: "google" }), undefined)).toBe("method_not_indexed");
    expect(backfillEntry(record(id, { revoked: true }), undefined)).toBe("revoked");
    expect(backfillEntry({ pk: "SESSION#x", sk: "META" }, undefined)).toBe("not_a_record");
    expect(backfillEntry(record("short"), undefined)).toBe("not_a_record");
  });
});

/** An in-memory table of N identities, paged by an integer cursor; state kept like the real row. */
function memoryIo(count: number, written: string[] = [], kept: { state?: BackfillState } = {}, clock?: { advance: () => void }): BackfillIo {
  const rows = Array.from({ length: count }, (_, index) => record(`${(index + 1).toString(16).padStart(64, "0")}`, { email: `p${index}@example.test` }));
  return {
    async scan(cursor, limit) {
      clock?.advance();
      const from = typeof cursor?.at === "number" ? cursor.at : 0;
      const items = rows.slice(from, from + limit);
      return { items, ...(from + limit < rows.length ? { next: { at: from + limit } } : {}) };
    },
    async index(input) { written.push(`${input.identityId}:${input.method}:${input.hash}`); },
    async loadState() { return kept.state; },
    async saveState(state) { kept.state = state; },
  };
}

describe("the backfill is resumable, bounded and idempotent", () => {
  it("stops inside its budget, saves its cursor after every page, resumes where it stopped, and ends done", async () => {
    let now = 1_000_000;
    const written: string[] = [];
    const kept: { state?: BackfillState } = {};
    const io = memoryIo(25, written, kept, { advance: () => { now += 400; } });
    const options = { pageSize: 10, now: () => now, installOidcIssuer: undefined };
    const first = await runVerifiedEmailBackfill(io, { ...options, budgetMs: 500 });
    expect(first.done).toBe(false);
    expect(first.scannedThisRun).toBe(20);
    expect(kept.state).toMatchObject({ scanned: 20, indexed: 20, runs: 1 });
    expect(kept.state?.cursor).toEqual({ at: 20 });
    const second = await runVerifiedEmailBackfill(io, { ...options, budgetMs: 500 });
    expect(second).toMatchObject({ done: true, scannedThisRun: 5 });
    expect(kept.state).toMatchObject({ scanned: 25, indexed: 25, runs: 2 });
    expect(kept.state?.doneAt).toBeDefined();
    expect(new Set(written).size).toBe(25);
    // A finished backfill does nothing again unless restarted; a restart indexes the same rows with the same values.
    expect(await runVerifiedEmailBackfill(io, { ...options, budgetMs: 500 })).toMatchObject({ done: true, scannedThisRun: 0 });
    const again: string[] = [];
    await runVerifiedEmailBackfill(memoryIo(25, again, kept), { ...options, budgetMs: 10_000, restart: true });
    expect([...again].sort()).toEqual([...new Set(written)].sort());
  });

  it("a pass that is cut by its page cap leaves a cursor and the next pass goes on", async () => {
    const kept: { state?: BackfillState } = {};
    const io = memoryIo(30, [], kept);
    const options = { pageSize: 10, now: () => 5, installOidcIssuer: undefined, budgetMs: 1_000_000 };
    expect((await runVerifiedEmailBackfill(io, { ...options, maxPages: 1 })).done).toBe(false);
    expect((await runVerifiedEmailBackfill(io, { ...options, maxPages: 1 })).state.scanned).toBe(20);
    expect((await runVerifiedEmailBackfill(io, options)).done).toBe(true);
    expect(BACKFILL_STATE_KEY).toEqual({ pk: "IDENTITY_EMAIL_BACKFILL", sk: "STATE" });
  });
});

describe("the operator scripts", () => {
  it("the backfill refuses missing and bad flags, and a dry run writes nothing", async () => {
    const lines: string[] = [];
    expect(await backfillMain([], (line) => lines.push(line))).toBe(1);
    expect(lines.join("\n")).toContain("--profile is required");
    expect(await backfillMain(["--profile", "p", "--region", "r", "--signin-table", "t", "--page-size", "0"], (line) => lines.push(line))).toBe(1);
    const sent: string[] = [];
    const client = { send: async (command: { constructor: { name: string } }) => { sent.push(command.constructor.name); return { Items: [record("2".repeat(64))] }; } };
    lines.length = 0;
    expect(await backfillMain(["--profile", "p", "--region", "r", "--signin-table", "t"], (line) => lines.push(line), () => client)).toBe(0);
    expect(new Set(sent)).toEqual(new Set(["ScanCommand"]));
    expect(lines.join("\n")).toContain("dry run");
    expect(lines.join("\n")).not.toContain("example.test");
    sent.length = 0;
    expect(await backfillMain(["--profile", "p", "--region", "r", "--signin-table", "t", "--apply"], (line) => lines.push(line), () => client)).toBe(0);
    expect(new Set(sent)).toEqual(new Set(["GetCommand", "ScanCommand", "TransactWriteCommand", "PutCommand"]));
  });

  it("the release command is a dry run unless --apply, prints every refusal, and never prints an email", async () => {
    const lines: string[] = [];
    expect(await releaseMain(["--profile", "p"], (line) => lines.push(line))).toBe(1);
    const sent: string[] = [];
    const client = { send: async (command: { constructor: { name: string } }) => { sent.push(command.constructor.name); return {}; } };
    lines.length = 0;
    const args = ["--profile", "p", "--region", "r", "--signin-table", "t", "--state-table", "s", "--identity", "3".repeat(64), "--operator", "ops", "--reason", "mistake"];
    expect(await releaseMain(args, (line) => lines.push(line), () => client)).toBe(2);
    expect(lines.join("\n")).toContain("identity_not_found");
    expect(sent.every((name) => name === "GetCommand")).toBe(true);
  });
});

describe("the offer under the synthesized sign-in role and on the broker routes", () => {
  it("every sign-in table call the index, the offer, the proof, and the finish make is allowed by the role (no scan, one delete-free path)", async () => {
    const app = buildAgentXApp({ agentxEnv: "staging" });
    const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === "agentx-staging-control-plane")!;
    const policy = signInRolePolicy({ template: Template.fromStack(stack).toJSON() });
    const w = identityLinkWorld();
    const seen: Array<TableCall & { allowed: boolean }> = [];
    (w.db as unknown as { send: unknown }).send = underSignInRole({ send: w.db.send.bind(w.db) }, policy, "signin", seen).send;
    const github = await w.githubMember();
    w.tick(1_000);
    const alone = await w.slackAlone();
    expect(await w.status(alone.access)).toMatchObject({ body: { state: "offered" } });
    const { location } = await w.prove(alone.access);
    expect((await w.finish(alone.access, location!)).status).toBe(200);
    expect((await w.access(github)).status).toBe(200);
    expect((await w.signIn("U0LINKME1", { slackTeam: TEAM })).refused).toBeUndefined();
    const shape = (call: TableCall) => `${call.action} ${call.pk.replace(/org_[0-9a-z]{20}/gu, "<org>").replace(/[a-f0-9]{64}|[0-9a-f-]{36}/gu, "<id>").replace(/(idl_|IDLINK#|IDLINK_SESSION#)[A-Za-z0-9_-]+/gu, "$1<id>")}`;
    expect(seen.filter((call) => !call.allowed).map(shape)).toEqual([]);
    const shapes = new Set(seen.map(shape));
    for (const needed of ["dynamodb:PutItem IDLINK#<id>", "dynamodb:UpdateItem IDLINK#<id>", "dynamodb:GetItem VEMAIL#<id>", "dynamodb:Query SIGNIN_LINKS#<id>", "dynamodb:ConditionCheckItem COMPANY_MEMBER#<id>"]) expect([...shapes].filter((one) => one.startsWith(needed.split(" ")[0]!) && one.includes(needed.split(" ")[1]!.split("<")[0]!)).length, needed).toBeGreaterThan(0);
    expect([...shapes].filter((one) => one.startsWith("dynamodb:DeleteItem"))).toEqual([]);
    expect([...shapes].filter((one) => one.startsWith("dynamodb:Scan"))).toEqual([]);
  });

  it("the routes validate every body strictly: a method outside the contract, a bad return address, a malformed code or an extra field is invalid", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    const alone = await w.slackAlone();
    expect((await w.start(alone.access, "slack", { method: "email" })).status).toBe(400);
    expect((await w.api("POST", "/v1/dev/me/identity-link/start", alone.access, { method: "github", challenge: "x", returnTo: "https://x", state: "s" })).status).toBe(400);
    expect((await w.api("POST", "/v1/dev/me/identity-link/finish", alone.access, { linkId: "idl_x", linkCode: "idc_y", verifier: "z" })).status).toBe(400);
    expect((await w.api("POST", "/v1/dev/me/identity-link/decline", alone.access, { extra: 1 })).status).toBe(400);
    expect((await w.api("DELETE", "/v1/dev/me/identity-link", alone.access)).status).toBeGreaterThanOrEqual(400);
    expect(IDENTITY_LINK_TEXT.invalid.length).toBeGreaterThan(0);
  });

  it("Slack from another workspace is indexed nowhere and a GitHub record is indexed once, under its own provider", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    await w.slackAlone("U0AWAY001", OTHER_TEAM);
    expect(w.db.find((row) => row.entityType === "VERIFIED_EMAIL" && row.provider !== "oidc").map((row) => [row.provider, row.identityId])).toEqual([["github", P]]);
    expect(gid(2001)).toBe(P);
    expect(sid("U0AWAY001")).toBeDefined();
    expect(X).toBeDefined();
  });
});
