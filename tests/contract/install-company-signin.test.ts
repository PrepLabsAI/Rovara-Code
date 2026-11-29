// #1612: a person signing in with the install's own Slack workspace or OIDC, with no membership anywhere, joins the install's own company. The first to sign in with the owner's
// verified email is its owner (once); everyone else is a member. Anyone already in a company keeps it, a removed member stays refused, and other Slack workspaces join nothing.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, SLACK_OIDC_ISSUER } from "@agentx/contracts";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { INSTALL_COMPANY_KEY, InstallCompanyStore } from "../../packages/broker/src/developer/install-company.js";
import { TEAM } from "../support/developer-fakes.js";
import { person, sharedSignInWorld, X } from "../support/company-shared-signin-world.js";

const INSTALL = "org_" + "i".repeat(20);
const OTHER = "T0OTHER9";
const slackId = (subject: string) => ownerKeyForSubject(SLACK_OIDC_ISSUER, subject);
const slackUsers = [
  { userId: "U0INSTALL", name: "Install Person", email: "install@example.test", emailVerified: true },
  { userId: "U0FOREIGN", teamId: OTHER, name: "Foreign Person", email: "foreign@other.test", emailVerified: true },
];

function world(options: { administrator?: boolean } = {}) {
  const w = sharedSignInWorld({ slackUsers, ...options });
  const install = new InstallCompanyStore({ company: w.company, documentClient: w.db, tableName: "signin", now: w.now, newCompanyId: () => INSTALL });
  w.deps.installCompany = install;
  const membership = (id: string) => w.db.get(membershipKey(id).pk, "COMPANY");
  return { ...w, install, membership };
}

describe("signing in to the install's own company (#1612)", () => {
  it("makes the owner's email the owner, once, and everyone else from the install's OIDC a member", async () => {
    const w = world();
    await w.install.ensure({ name: "Acme", ownerEmail: "owner@example.test" });
    const owner = await w.signIn("owner");
    expect(owner.refused).toBeUndefined();
    expect(w.membership(person("owner"))).toMatchObject({ companyId: INSTALL, role: "owner", joinedVia: "install" });
    expect(w.db.get(INSTALL_COMPANY_KEY.pk, INSTALL_COMPANY_KEY.sk)).toMatchObject({ ownerClaimedBy: person("owner") });
    expect((await w.access(owner.access)).body).toMatchObject({ companyId: INSTALL });

    const carol = await w.signIn("carol", { cli: true });
    expect(carol.refused).toBeUndefined();
    expect(w.membership(person("carol"))).toMatchObject({ companyId: INSTALL, role: "member", joinedVia: "install" });
    // Signing in again changes nothing.
    await w.signIn("owner", { cli: true });
    expect(w.membership(person("owner"))).toMatchObject({ role: "owner" });
  });

  it("tells a person whose join could not be written to try again, never that they are not invited (#1643)", async () => {
    const w = world();
    await w.install.ensure({ name: "Acme" });
    const logs: Array<Record<string, unknown>> = [];
    const log = w.deps.log;
    w.deps.log = (entry) => { logs.push(entry); log(entry); };
    const send = w.db.send.bind(w.db);
    // As the sign-in role answered 0.5.12's member join: the transaction is denied.
    (w.db as unknown as { send: unknown }).send = async (command: object) => {
      if (command.constructor.name === "TransactWriteCommand") throw Object.assign(new Error("not authorized"), { name: "AccessDeniedException" });
      return await send(command as never);
    };
    expect((await w.signIn("carol", { cli: true })).refused).toBe("Rovara could not finish signing you in; start signing in again");
    expect(w.membership(person("carol"))).toBeUndefined();
    expect(logs).toContainEqual(expect.objectContaining({ event: "signin.join_failed", developerId: person("carol") }));
    expect(logs.filter((entry) => entry["event"] === "signin.refused")).toEqual([]);
    // Once the write goes through, the same person joins.
    (w.db as unknown as { send: unknown }).send = send;
    expect((await w.signIn("carol", { cli: true })).refused).toBeUndefined();
    expect(w.membership(person("carol"))).toMatchObject({ role: "member", joinedVia: "install" });
  });

  it("joins a person from the install's own Slack workspace, and nobody from another workspace", async () => {
    const w = world();
    await w.install.ensure({ name: "Acme" });
    const own = await w.signIn("U0INSTALL", { slackTeam: TEAM, cli: true });
    expect(own.refused).toBeUndefined();
    expect(w.membership(slackId("U0INSTALL"))).toMatchObject({ companyId: INSTALL, role: "member", joinedVia: "install" });
    expect((await w.signIn("U0FOREIGN", { slackTeam: OTHER, cli: true })).refused).toBe("not invited");
    expect(w.membership(slackId(`${OTHER}:U0FOREIGN`))).toBeUndefined();
  });

  it("never moves a person who is already in another company, and keeps a removed member refused", async () => {
    const w = world();
    await w.setup(); // owner makes company X by self-serve
    await w.install.ensure({ name: "Acme" });
    await w.signIn("owner", { cli: true });
    expect(w.membership(person("owner"))).toMatchObject({ companyId: X });

    await w.signIn("carol", { cli: true });
    expect(w.membership(person("carol"))).toMatchObject({ companyId: INSTALL });
    expect(await w.company.setRevoked(INSTALL, person("carol"), true)).toBe(true);
    expect((await w.signIn("carol", { cli: true })).refused).toBeDefined();
    expect(w.membership(person("carol"))).toMatchObject({ companyId: INSTALL });
    expect(w.membership(person("carol"))?.revokedAt).toBeDefined();
  });

  it("joins nobody into a company before the install has one", async () => {
    const w = world();
    expect((await w.signIn("carol", { cli: true })).refused).toBe("not invited");
    expect(w.membership(person("carol"))).toBeUndefined();
  });

  it("keeps the install administrator's flag in the install's own company", async () => {
    const w = world({ administrator: true });
    await w.install.ensure({ name: "Acme", ownerEmail: "owner@example.test" });
    const owner = await w.signIn("owner");
    expect((await w.access(owner.access)).body).toMatchObject({ companyId: INSTALL, administrator: true });
  });
});

describe("the built-in placeholder company at sign-in (#1650)", () => {
  const placeholderMember = (w: ReturnType<typeof world>, subject: string) => w.db.set({ ...membershipKey(person(subject)), entityType: "COMPANY_MEMBERSHIP", personId: person(subject),
    companyId: IMPLICIT_COMPANY_ID, role: "member", joinedAt: "2026-01-01T00:00:00.000Z", joinedVia: "legacy" });
  const placeholderRows = (w: ReturnType<typeof world>) => w.db.find((row) => String(row.pk).includes(IMPLICIT_COMPANY_ID));

  it("refuses a placeholder-only member as not invited, with no session, and never moves them to the install's company", async () => {
    const w = world();
    await w.install.ensure({ name: "Acme" });
    placeholderMember(w, "legacy");
    const before = JSON.stringify(placeholderRows(w));
    for (const cli of [true, false]) expect((await w.signIn("legacy", { cli })).refused).toBe("not invited");
    expect(w.sessionOf(person("legacy"))).toEqual([]);
    expect(w.db.find((row) => String(row.pk).startsWith("CODE#"))).toEqual([]);
    expect(w.membership(person("legacy"))).toMatchObject({ companyId: IMPLICIT_COMPANY_ID });
    expect(JSON.stringify(placeholderRows(w)), "nothing is written under the placeholder").toBe(before);
  });

  it("writes nobody into the placeholder: a person with no membership and no install company is not invited, and a live session's refresh writes nothing either", async () => {
    const w = world();
    expect((await w.signIn("carol", { cli: true })).refused).toBe("not invited");
    await w.install.ensure({ name: "Acme" });
    const dana = await w.signIn("dana", { cli: true });
    expect(dana.refused).toBeUndefined();
    expect((await w.refresh(dana.refresh!, true)).status).toBe(200);
    expect(w.membership(person("carol"))).toBeUndefined();
    expect(w.membership(person("dana"))).toMatchObject({ companyId: INSTALL });
    expect(w.db.find((row) => row.entityType === "COMPANY_MEMBERSHIP" && row.companyId === IMPLICIT_COMPANY_ID)).toEqual([]);
    expect(placeholderRows(w)).toEqual([]);
  });

  it("refuses a pre-approval for the placeholder, so nobody joins it that way", async () => {
    const w = world();
    expect(await w.operator({ kind: "company-preapprove", companyId: IMPLICIT_COMPANY_ID, email: "carol@example.test", role: "member", expiresInHours: 24 })).toEqual({ ok: false, error: "invalid_request" });
    expect(placeholderRows(w)).toEqual([]);
  });

  it("grants the install administrator's flag only in the install's own company", async () => {
    const w = world({ administrator: true });
    // No install company: not invited, and no session at all (never an administrator with no company).
    expect((await w.signIn("carol", { cli: true })).refused).toBe("not invited");
    // A member of another company keeps it, without the flag.
    await w.setup();
    await w.install.ensure({ name: "Acme" });
    const owner = (await w.access((await w.signIn("owner")).access)).body;
    expect(owner).toMatchObject({ companyId: X, administrator: false });
    // A placeholder-only member is refused, flag or not.
    placeholderMember(w, "legacy");
    expect((await w.signIn("legacy", { cli: true })).refused).toBe("not invited");
    const dana = await w.signIn("dana");
    expect((await w.access(dana.access)).body).toMatchObject({ companyId: INSTALL, administrator: true });
  });
});
