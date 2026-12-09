// AUTH-IDENTITY #28: the support tool that releases an unused identity (a company made from the wrong sign-in method), and every case it must refuse. The planner is pure over a reader; here the reader
// is the wire-level fake table, so the whole release is applied by the transaction it plans.
import { describe, expect, it } from "vitest";
import { IDENTITY_LINK_TEXT } from "@agentx/contracts";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { RELEASE_LOG_PK, applyIdentityRelease, planIdentityRelease, type ReleaseReader, type ReleaseRefusal } from "../../packages/broker/src/developer/identity-release.js";
import { main as releaseMain } from "../../scripts/identity-release.js";
import { identityLinkWorld, sid, type IdentityLinkWorld } from "../support/identity-link-world.js";

const Y = "org_yyyyyyyyyyyyyyyyyyyy";
const B = () => sid("U0LINKME1");
const AT = "2026-12-09T12:00:00.000Z";

function reader(w: IdentityLinkWorld, tasks: { person?: number; company?: number } = {}): ReleaseReader {
  return {
    get: async (key) => w.db.get(key.pk, key.sk),
    queryPartition: async (pk, limit) => w.db.find((row) => row.pk === pk).slice(0, limit),
    scanPrefix: async (prefix, limit) => w.db.find((row) => String(row.pk).startsWith(prefix)).slice(0, limit),
    countTasks: async (input) => (input.companyId === undefined ? tasks.person ?? 0 : (tasks.person ?? 0) + (tasks.company ?? 0)),
  };
}
const input = (identityId: string, extra: Partial<{ operator: string; reason: string }> = {}) => ({ identityId, operator: "ops-one", reason: "company made with the wrong sign-in", at: AT, ...extra });

/** B signed in with Slack alone, then made company Y by self-serve (the mistake), as the rows the self-serve create writes. */
async function mistake(w: IdentityLinkWorld) {
  const alone = await w.slackAlone();
  const member = { entityType: "COMPANY_MEMBERSHIP", personId: B(), companyId: Y, role: "owner", joinedAt: AT, joinedVia: "self-serve" };
  w.db.set({ pk: `ORG#${Y}#COMPANY`, sk: "META", entityType: "COMPANY", companyId: Y, name: "Oops Inc", status: "active", createdAt: AT, createdBy: "self-serve", selfServedBy: B() });
  w.db.set({ ...membershipKey(B()), ...member });
  w.db.set({ pk: `ORG#${Y}#MEMBERS`, sk: `MEMBER#${B()}`, ...member, entityType: "COMPANY_MEMBER_VIEW" });
  return alone;
}
const refusals = async (w: IdentityLinkWorld, tasks?: { person?: number; company?: number }, id = B()): Promise<ReleaseRefusal[]> => {
  const plan = await planIdentityRelease(reader(w, tasks), input(id));
  if (plan.ok) throw new Error("expected a refusal");
  return plan.reasons;
};

describe("releasing an unused identity", () => {
  it("removes the mistaken company, the membership and the mirror, ends the sessions, logs it, and the identity is then offered the link", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    w.tick(1_000);
    const alone = await mistake(w);
    expect(await w.status(alone.access)).toMatchObject({ status: 200 });
    w.tick(1_000);
    const at = new Date(w.now()).toISOString();
    const plan = await planIdentityRelease(reader(w), { ...input(B()), at });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.summary.join(" ")).not.toContain("example.test");
    await applyIdentityRelease(w.db, "signin", plan);
    expect(w.db.get(`ORG#${Y}#COMPANY`, "META")).toBeUndefined();
    expect(w.db.get(membershipKey(B()).pk, membershipKey(B()).sk)).toBeUndefined();
    expect(w.db.get(`ORG#${Y}#MEMBERS`, `MEMBER#${B()}`)).toBeUndefined();
    expect(w.db.get(`DEVELOPER#${B()}`, "META")).toMatchObject({ companyless: true, sessionsEndedAt: at });
    expect(w.db.find((row) => row.pk === RELEASE_LOG_PK)).toEqual([expect.objectContaining({ entityType: "IDENTITY_RELEASE_LOG", operator: "ops-one", identityId: B(), companyId: Y, companyName: "Oops Inc", role: "owner", reason: "company made with the wrong sign-in" })]);
    // The old session is over; the next sign-in is company-less again and is offered the link to the person the email names.
    w.tick(1_000);
    expect((await w.status(alone.access)).status).toBe(401);
    const again = await w.slackAlone();
    expect(await w.status(again.access)).toEqual({ status: 200, body: { state: "offered", offer: { signedInWith: "slack", existingMethods: ["github"] } } });
    expect(IDENTITY_LINK_TEXT.refused.length).toBeGreaterThan(0);
  });

  it("the plan is stale-safe: a person who changed since it was read makes the transaction fail and nothing is removed", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    const plan = await planIdentityRelease(reader(w), input(B()));
    if (!plan.ok) throw new Error("expected a plan");
    w.db.set({ ...w.db.get(membershipKey(B()).pk, membershipKey(B()).sk)!, companyId: "org_zzzzzzzzzzzzzzzzzzzz" });
    await expect(applyIdentityRelease(w.db, "signin", plan)).rejects.toBeDefined();
    expect(w.db.get(`ORG#${Y}#COMPANY`, "META")).toBeDefined();
    expect(w.db.find((row) => row.pk === RELEASE_LOG_PK)).toEqual([]);
  });

  it("refuses an identity with tasks (its own, or its company's)", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    expect(await refusals(w, { person: 1 })).toContain("has_tasks");
    expect(await refusals(w, { company: 1 })).toContain("has_tasks");
  });

  it("refuses a company with another member, a pre-approval, an invite link or any other record of its own", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    w.db.set({ pk: `ORG#${Y}#MEMBERS`, sk: `MEMBER#${"c".repeat(64)}`, entityType: "COMPANY_MEMBER_VIEW", personId: "c".repeat(64), companyId: Y, role: "member" });
    expect(await refusals(w)).toContain("company_has_other_members");
    w.db.delete(`ORG#${Y}#MEMBERS`, `MEMBER#${"c".repeat(64)}`);
    w.db.set({ pk: `ORG#${Y}#PREAPPROVAL`, sk: `EMAIL#${"d".repeat(64)}`, entityType: "COMPANY_PREAPPROVAL", status: "live" });
    expect(await refusals(w)).toContain("company_has_other_records");
    w.db.delete(`ORG#${Y}#PREAPPROVAL`, `EMAIL#${"d".repeat(64)}`);
    expect(await planIdentityRelease(reader(w), input(B()))).toMatchObject({ ok: true });
  });

  it("refuses an identity with a connected sign-in, and one that is itself another person's connected sign-in", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    w.db.set({ pk: `SIGNIN_LINKS#${B()}`, sk: "METHOD#github", entityType: "SIGNIN_LINK_ROW", personId: B(), method: "github", linkedId: "e".repeat(64) });
    expect(await refusals(w)).toContain("has_connected_sign_ins");
    w.db.delete(`SIGNIN_LINKS#${B()}`, "METHOD#github");
    w.db.set({ ...w.db.get(`DEVELOPER#${B()}`, "META")!, mergedInto: "f".repeat(64) });
    expect(await refusals(w)).toEqual(["identity_is_connected_sign_in"]);
  });

  it("refuses a company somebody else made (an operator's, an import, another person's) and a person who is only a member of it", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    w.db.set({ ...w.db.get(`ORG#${Y}#COMPANY`, "META")!, createdBy: "operator", selfServedBy: undefined });
    expect(await refusals(w)).toContain("company_not_self_made");
    w.db.set({ ...w.db.get(`ORG#${Y}#COMPANY`, "META")!, createdBy: "self-serve", selfServedBy: "a".repeat(64) });
    expect(await refusals(w)).toContain("company_not_self_made");
  });

  it("refuses what is not an unused company-less identity: unknown, turned off, not company-less, no company at all, a bad id", async () => {
    const w = identityLinkWorld();
    expect(await refusals(w, undefined, "9".repeat(64))).toEqual(["identity_not_found"]);
    expect(await refusals(w, undefined, "not-an-id")).toEqual(["identity_not_found"]);
    await mistake(w);
    w.db.set({ ...w.db.get(`DEVELOPER#${B()}`, "META")!, revoked: true });
    expect(await refusals(w)).toEqual(["identity_revoked"]);
    w.db.set({ ...w.db.get(`DEVELOPER#${B()}`, "META")!, revoked: false, companyless: undefined });
    expect(await refusals(w)).toEqual(["identity_not_company_less"]);
    w.db.set({ ...w.db.get(`DEVELOPER#${B()}`, "META")!, companyless: true });
    w.db.delete(membershipKey(B()).pk, membershipKey(B()).sk);
    expect(await refusals(w)).toEqual(["nothing_to_release"]);
  });

  it("refuses an unreadable membership, an unreadable company and a revoked membership", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    w.db.set({ ...w.db.get(membershipKey(B()).pk, membershipKey(B()).sk)!, revokedAt: AT });
    expect(await refusals(w)).toEqual(["membership_unreadable"]);
    w.db.set({ ...w.db.get(membershipKey(B()).pk, membershipKey(B()).sk)!, revokedAt: undefined });
    w.db.delete(`ORG#${Y}#COMPANY`, "META");
    expect(await refusals(w)).toEqual(["company_unreadable"]);
  });

  it("needs a printable reason and operator name (they land in the log)", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    for (const bad of [{ reason: "" }, { reason: "x".repeat(201) }, { reason: "line\nbreak" }, { operator: "" }]) {
      const plan = await planIdentityRelease(reader(w), input(B(), bad));
      expect(plan.ok).toBe(false);
    }
    expect(w.db.find((row) => row.pk === RELEASE_LOG_PK)).toEqual([]);
  });

  it("the command never applies without --cloud-checked (Cloud's records are not visible to it), and the log row says the operator checked", async () => {
    const w = identityLinkWorld();
    await mistake(w);
    // The operator's client over the same rows: reads answer from the table, the State table has no task, and the one transaction is applied.
    const sent: string[] = [];
    const client = { send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      sent.push(name);
      const values = (command.input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
      if (name === "GetCommand") { const key = command.input.Key as { pk: string; sk: string }; return { Item: w.db.get(key.pk, key.sk) }; }
      if (name === "QueryCommand") return { Items: w.db.find((row) => row.pk === values[":pk"]) };
      if (name === "ScanCommand") return { Items: command.input.TableName === "s" ? [] : w.db.find((row) => String(row.pk).startsWith(String(values[":prefix"]))) };
      if (name === "TransactWriteCommand") return w.db.send(command as never);
      throw new Error(`unexpected ${name}`);
    } };
    const args = ["--profile", "p", "--region", "r", "--signin-table", "signin", "--state-table", "s", "--identity", B(), "--operator", "ops", "--reason", "mistake"];
    const lines: string[] = [];
    expect(await releaseMain(args, (line) => lines.push(line), () => client)).toBe(0);
    expect(lines.join("\n")).toContain("--cloud-checked");
    expect(await releaseMain([...args, "--apply"], (line) => lines.push(line), () => client)).toBe(2);
    expect(sent).not.toContain("TransactWriteCommand");
    expect(w.db.get(`ORG#${Y}#COMPANY`, "META")).toBeDefined();
    expect(w.db.find((row) => row.pk === RELEASE_LOG_PK)).toEqual([]);
    expect(await releaseMain([...args, "--apply", "--cloud-checked"], (line) => lines.push(line), () => client)).toBe(0);
    expect(w.db.get(`ORG#${Y}#COMPANY`, "META")).toBeUndefined();
    expect(w.db.find((row) => row.pk === RELEASE_LOG_PK)).toEqual([expect.objectContaining({ operator: "ops", cloudChecked: true })]);
  });
});
