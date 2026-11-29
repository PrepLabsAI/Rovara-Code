// #1647: `GET /v1/dev/company/preapprovals`, the company's invites for a live owner or admin, through the real in-process sign-in service.
import { eventsOf } from "../support/staged-events.js";
import { expect, it } from "vitest";
import { COMPANY_INVITE_LINK_PREFIX, CompanyPreapprovalListSchema, companyInviteEmailHash } from "@agentx/contracts";
import { inviteCompanyWorld } from "../support/signin-company-world.js";
import { COMPANY_A, COMPANY_B } from "../../packages/testing/src/isolation/two-company.js";
import { emailIndexKey } from "../../packages/broker/src/developer/store.js";
import { COMPANY_INVITES_UNAVAILABLE, companyPreapprovalListThroughLambda, preapprovalListView } from "../../packages/broker/src/aws/company-preapproval-list.js";

const A = COMPANY_A.orgId, B = COMPANY_B.orgId;
const path = "/v1/dev/company/preapprovals";
const email = "invited@example.test";
const hash = emailIndexKey(email).pk.slice(6);

async function listWorld() {
  const h = await inviteCompanyWorld();
  h.deps.now = h.identity.now;
  h.deps.developer.companyPreapprovalList = companyPreapprovalListThroughLambda(async (payload) => {
    const event = JSON.parse(Buffer.from(payload).toString()) as Parameters<typeof h.identity.handler>[0]; h.forwarded.push(event);
    return { Payload: Buffer.from(JSON.stringify(await h.identity.handler(event))) };
  });
  const list = async () => {
    const answer = await h.read(path, { method: "GET" });
    const body = Object.fromEntries(Object.entries(JSON.parse(answer.body) as Record<string, unknown>).filter(([key]) => key !== "requestId"));
    return { status: answer.statusCode, body };
  };
  return { ...h, list };
}

it("the hash the CLI finds an invite by is the one the sign-in table stores", () => {
  expect(companyInviteEmailHash("  Invited@Example.TEST ")).toBe(hash);
});

it("an admin lists the company's invites: the email's hash, role, status and times, never the link or who made it", async () => {
  const h = await listWorld();
  expect((await h.post()).statusCode).toBe(200);
  const answer = await h.list();
  expect(answer.status).toBe(200);
  const list = CompanyPreapprovalListSchema.parse(answer.body);
  expect(list.more).toBe(false);
  const invite = list.invites.find((row) => row.emailHash === hash)!;
  expect(invite).toMatchObject({ role: "member", status: "pending" });
  expect(Date.parse(invite.expiresAt)).toBe(Math.floor(h.identity.now() / 1000) * 1000 + 24 * 3_600_000);
  const text = JSON.stringify(answer.body);
  const stored = h.identity.db.find((row) => row.entityType === "COMPANY_PREAPPROVAL" && row.sk === `EMAIL#${hash}`)[0]!;
  for (const secretish of [String(stored.inviteHash), COMPANY_INVITE_LINK_PREFIX, String(stored.createdBy), email]) expect(text).not.toContain(secretish);
  // Only the caller's live company is asked for, and the read is in that company's log.
  expect(h.forwarded.at(-1)).toEqual({ kind: "company-preapprovals-list", companyId: A });
  expect(eventsOf(h.identity.db, "company.preapprovals_listed").filter((event) => event.company === A)).toHaveLength(1);
});

it("shows an invite that ran out as expired, and a withdrawn one as withdrawn", async () => {
  const h = await listWorld();
  expect((await h.post({ email, role: "member", expiresInHours: 1 })).statusCode).toBe(200);
  expect((await h.post({ email: "other@example.test", role: "member", expiresInHours: 1 })).statusCode).toBe(200);
  expect((await h.withdraw(emailIndexKey("other@example.test").pk.slice(6))).statusCode).toBe(200);
  h.identity.tick(3_600_001);
  const list = CompanyPreapprovalListSchema.parse((await h.list()).body);
  expect(Object.fromEntries(list.invites.map((row) => [row.emailHash, row.status]))).toMatchObject({ [hash]: "expired", [emailIndexKey("other@example.test").pk.slice(6)]: "withdrawn" });
});

it("a plain member is refused like the other invite routes; another company's admin sees only their own company's invites", async () => {
  const h = await listWorld();
  expect((await h.post()).statusCode).toBe(200);
  h.member(A, "member");
  const refused = await h.list();
  expect(refused.status).toBe(404);
  h.member(B, "admin");
  const other = CompanyPreapprovalListSchema.parse((await h.list()).body);
  expect(other.invites.filter((row) => row.emailHash === hash)).toEqual([]);
  expect(h.forwarded.at(-1)).toEqual({ kind: "company-preapprovals-list", companyId: B });
});

it("a sign-in service that cannot answer is the retryable 503 in fixed words", async () => {
  const h = await listWorld();
  h.deps.developer.companyPreapprovalList = companyPreapprovalListThroughLambda(async () => ({ FunctionError: "Unhandled" }));
  const answer = await h.list();
  expect(answer.status).toBe(503);
  expect(answer.body).toMatchObject({ error: { message: COMPANY_INVITES_UNAVAILABLE } });
  h.deps.developer.companyPreapprovalList = companyPreapprovalListThroughLambda(async () => ({ Payload: Buffer.from(JSON.stringify({ ok: true, preapprovals: [{ emailHash: "nope" }], more: false })) }));
  expect((await h.list()).status).toBe(503);
});

it("puts the newest first and keeps a used invite's join time", () => {
  const view = preapprovalListView({ more: true, preapprovals: [
    { emailHash: "a".repeat(64), role: "member", status: "used", expiresAt: 2_000_000_000, createdAt: "2026-11-01T00:00:00.000Z", usedAt: "2026-11-02T00:00:00.000Z" },
    { emailHash: "b".repeat(64), role: "admin", status: "live", expiresAt: 2_000_000_000, createdAt: "2026-11-20T00:00:00.000Z" },
  ] }, Date.parse("2026-11-28T00:00:00.000Z"));
  expect(view).toEqual({ more: true, invites: [
    { emailHash: "b".repeat(64), role: "admin", status: "pending", expiresAt: new Date(2_000_000_000_000).toISOString(), createdAt: "2026-11-20T00:00:00.000Z" },
    { emailHash: "a".repeat(64), role: "member", status: "used", expiresAt: new Date(2_000_000_000_000).toISOString(), createdAt: "2026-11-01T00:00:00.000Z", usedAt: "2026-11-02T00:00:00.000Z" },
  ] });
});
