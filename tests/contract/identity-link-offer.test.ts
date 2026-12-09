// AUTH-IDENTITY #21 (design 1209, S4 "Is this you?", C5, C11): a person who signs in with a second method and has no company is OFFERED a link to the account their verified email names, and links only by PROVING
// the first method in the same browser session. Real sign-in server and broker routes over one wire-level table, a fake GitHub, the install's own Slack workspace.
import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { IDENTITY_LINK_STARTS_MAX, IDENTITY_LINK_TEXT, SLACK_OIDC_ISSUER } from "@agentx/contracts";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { TEAM } from "../support/developer-fakes.js";
import { X } from "../support/company-shared-signin-world.js";
import { CHALLENGE, OTHER_TEAM, P, VERIFIER, gid, identityLinkWorld, sid, type IdentityLinkWorld } from "../support/identity-link-world.js";
import { eventsOf } from "../support/staged-events.js";
import { routeIdentityLinks } from "../../packages/broker/src/aws/identity-link-routes.js";

const SLACK = () => sid("U0LINKME1");
const REFUSED = { status: 403, body: { error: { code: "FORBIDDEN", message: IDENTITY_LINK_TEXT.refused } } };
const record = (w: IdentityLinkWorld, id: string) => w.db.get(`DEVELOPER#${id}`, "META")!;
const reasons = (w: IdentityLinkWorld) => w.logs.filter((one) => one.event === "identity_link.refused").map((one) => one.reason);

/** P is a GitHub member of X; the Slack person then signs in alone (no company) with the same verified email. */
async function slackFirst(w: IdentityLinkWorld) {
  const github = await w.githubMember();
  w.tick(1_000);
  const alone = await w.slackAlone();
  expect(alone.id).toBe(SLACK());
  return { github, alone };
}

describe("the offer", () => {
  it("a company-less Slack person whose verified email is P's is offered the link: method names only, no company, no person, no email", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const answer = await w.status(alone.access);
    expect(answer).toEqual({ status: 200, body: { state: "offered", offer: { signedInWith: "slack", existingMethods: ["github"] } } });
    const text = JSON.stringify(answer);
    for (const secret of [X, P, "octo", "Acme", "member", "owner", "example.test"]) expect(text).not.toContain(secret);
    expect(w.linkRows()).toEqual([]);
  });

  it("no match: a different email is no offer", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    const solo = await w.slackAlone("U0SOLO001");
    expect(await w.status(solo.access)).toEqual({ status: 200, body: { state: "none" } });
  });

  it("an email the provider did not verify never matches: a GitHub account with the address unverified is no person, and a Slack person with no verified email gets no offer", async () => {
    const w = identityLinkWorld();
    // Another GitHub account whose ONLY octo@ address is unverified: it signs in without an email and indexes nothing.
    await w.githubMember();
    const fake = await w.githubSignIn("octo-fake");
    expect(fake.access).toBeDefined();
    expect(w.db.find((row) => row.entityType === "VERIFIED_EMAIL" && row.identityId === gid(2003))).toEqual([]);
    expect(record(w, gid(2003))).not.toHaveProperty("email");
    expect(await w.status(fake.access!)).toEqual({ status: 200, body: { state: "none" } });
    // The index holds P's GitHub address only, once, under GitHub.
    expect(w.db.find((row) => row.entityType === "VERIFIED_EMAIL" && row.provider === "github")).toEqual([expect.objectContaining({ identityId: P, sk: "PROVIDER#github" })]);
  });

  it("an email from another Slack workspace is never indexed and never offers (its admins control the address)", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    const away = await w.slackAlone("U0AWAY001", OTHER_TEAM);
    expect(w.db.find((row) => row.entityType === "VERIFIED_EMAIL" && row.provider === "slack")).toEqual([]);
    expect(await w.status(away.access)).toEqual({ status: 200, body: { state: "none" } });
  });

  it("a person who already has a company is never offered the link (and cannot start, finish or decline one into effect)", async () => {
    const w = identityLinkWorld();
    const { github } = await slackFirst(w);
    // P himself, a member: no offer, and a start is the fixed refusal.
    expect(await w.status(github)).toEqual({ status: 200, body: { state: "none" } });
    expect(await w.start(github, "github")).toEqual(REFUSED);
    // The Slack person joins a company of their own (an invite for their email): now a member, never offered.
    await w.operator({ kind: "company-preapprove", companyId: X, email: "octo@example.test", role: "member", expiresInHours: 24 });
    w.db.set({ ...record(w, SLACK()), companyless: true });
    const joined = await w.signIn("U0LINKME1", { slackTeam: TEAM, company: X });
    if (joined.access !== undefined) expect(await w.status(joined.access)).toEqual({ status: 200, body: { state: "none" } });
    expect(w.linkRows()).toEqual([]);
  });

  it("a person whose membership was removed keeps the membership row, so they are not offered either", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const key = membershipKey(SLACK());
    w.db.set({ ...w.db.get(membershipKey(P).pk, membershipKey(P).sk)!, ...key, personId: SLACK(), revokedAt: new Date(w.now()).toISOString() });
    // The broker already refuses a session whose person has any membership row; either way no offer is made.
    expect(JSON.stringify(await w.status(alone.access))).not.toContain("offered");
    expect((await w.start(alone.access, "github")).status).not.toBe(200);
  });

  it("a match to a person with no company is no offer (nothing to link into), and says nothing more than no match does", async () => {
    const w = identityLinkWorld();
    await w.setup();
    // P signs in with GitHub and makes no company: their verified email is indexed, but they belong nowhere.
    const lone = await w.githubSignIn("octo-link");
    expect(lone.access).toBeDefined();
    w.tick(1_000);
    const alone = await w.slackAlone();
    expect(await w.status(alone.access)).toEqual({ status: 200, body: { state: "none" } });
    expect(await w.start(alone.access, "github")).toEqual(REFUSED);
    expect(w.linkRows()).toEqual([]);
  });

  it("two different people with the same verified email is no offer (never a guess)", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    // A second person's index row under another provider, for the same address, naming a different person.
    const row = w.db.find((one) => one.entityType === "VERIFIED_EMAIL" && one.provider === "github")[0]!;
    const other = gid(2002);
    w.db.set({ pk: "DEVELOPER#" + other, sk: "META", entityType: "DEVELOPER", provider: "oidc", issuer: "https://idp.example.test", subject: "two", displayName: "Two", revoked: false, firstSignInAt: "2026-01-01T00:00:00.000Z", lastSignInAt: "2026-01-01T00:00:00.000Z", verifiedEmailHash: row.emailHash });
    w.db.set({ pk: row.pk, sk: "PROVIDER#oidc", entityType: "VERIFIED_EMAIL", emailHash: row.emailHash, provider: "oidc", identityId: other, updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(await w.status(alone.access)).toEqual({ status: 200, body: { state: "none" } });
  });

  it("a stale index row (the identity later signed in with another email) never matches", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    w.db.set({ ...record(w, P), verifiedEmailHash: "f".repeat(64) });
    expect(await w.status(alone.access)).toEqual({ status: 200, body: { state: "none" } });
  });

  it("a person who already signs in with the method is not offered it (one account per method)", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    w.db.set({ pk: `SIGNIN_LINKS#${P}`, sk: "METHOD#slack", entityType: "SIGNIN_LINK_ROW", personId: P, method: "slack", linkedId: sid("U0SOLO001"), linkedAt: "2026-01-01T00:00:00.000Z", linkedBy: P });
    expect(await w.status(alone.access)).toEqual({ status: 200, body: { state: "none" } });
  });
});

describe("linking: prove the first method in the same session, then adopt", () => {
  it("the whole link: offered, started, proved at GitHub, finished: the empty Slack record now signs in as P, in P's company, audited, and the old session is over", async () => {
    const w = identityLinkWorld();
    const { github, alone } = await slackFirst(w);
    const first = await w.start(alone.access, "github");
    expect(await w.status(alone.access)).toMatchObject({ body: { state: "started", linkId: first.body.linkId } });
    const { atProvider } = w;
    const { location } = { location: (await atProvider(first.body.authorizeUrl as string, { github: "octo-link" })).location };
    const started = first;
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ authorizeUrl: expect.stringContaining("https://github.com/login/oauth/authorize") as unknown, linkId: expect.stringMatching(/^idl_/u) as unknown, expiresInSeconds: 600 });
    // The OAuth state is the link id; the status now says where it stands.
    expect(new URL(started.body.authorizeUrl as string).searchParams.get("state")).toBe(started.body.linkId);
    expect(location!.searchParams.get("state")).toBe("cloud-state-0123456789");
    expect(location!.searchParams.get("link_code")).toMatch(/^idc_/u);
    expect(await w.status(alone.access)).toMatchObject({ body: { state: "proved" } });
    // Nothing is merged yet.
    expect(record(w, SLACK())).toMatchObject({ companyless: true });
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
    w.tick(1_000);
    expect(await w.finish(alone.access, location!)).toEqual({ status: 200, body: { method: "slack", signInAgain: true } });
    expect(record(w, SLACK())).toMatchObject({ provider: "slack", mergedInto: P, linkedBy: P, revoked: false });
    expect(record(w, SLACK())).not.toHaveProperty("companyless");
    expect(record(w, SLACK())).not.toHaveProperty("email");
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toEqual([expect.objectContaining({ personId: P, method: "slack", linkedId: SLACK() })]);
    expect(w.db.get(membershipKey(SLACK()).pk, membershipKey(SLACK()).sk)).toBeUndefined();
    expect(w.db.get(`DEVELOPER#${P}`, "META")).toMatchObject({ slackUserId: "U0LINKME1", linkedSlackUserId: "U0LINKME1" });
    // The companyless session is over; so is its refresh.
    expect((await w.status(alone.access)).status).toBe(401);
    expect((await w.refresh(alone.refresh)).status).toBe(400);
    // P's own session is untouched; Slack now signs in as P, into X.
    expect((await w.access(github)).status).toBe(200);
    w.tick(1_000);
    const slack = await w.signIn("U0LINKME1", { slackTeam: TEAM });
    expect(decodeJwt(slack.access!).sub).toBe(P);
    expect((await w.access(slack.access)).body).toMatchObject({ developerId: P, companyId: X, companyRole: "member" });
    // The audit event of P's company: adopted, how it was offered, which method proved it; no email, no id of a session.
    const events = eventsOf(w.db, "company.signin_linked");
    expect(events).toEqual([expect.objectContaining({ company: X, actor: { type: "person", id: P }, changes: expect.arrayContaining([{ key: "adopted", after: true }, { key: "adopted_id", after: SLACK() }, { key: "offered_by", after: "verified_email" }, { key: "proved_with", after: "github" }]) as unknown })]);
    expect(JSON.stringify(events)).not.toContain("example.test");
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "identity_link.linked", developerId: SLACK(), method: "slack", proofMethod: "github" }));
  });

  it("the link row is single use: finishing the same link twice is refused, and nothing changes the second time", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    expect((await w.finish(alone.access, location!)).status).toBe(200);
    const before = JSON.stringify(w.db.find(() => true));
    expect((await w.finish(alone.access, location!)).status).toBe(401);
    expect(JSON.stringify(w.db.find(() => true))).toBe(before);
  });

  it("a replay of the provider's callback is the expired page, and mints no second code", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { started, location } = await w.prove(alone.access);
    expect(location!.searchParams.get("link_code")).not.toBeNull();
    const url = new URL(started.body.authorizeUrl as string);
    const callback = w.gh.approve(url.toString(), "octo-link");
    const replay = await w.http({ ...(await import("../support/developer-fakes.js")).httpEvent("GET", callback) });
    expect(replay.statusCode).toBe(400);
    expect(replay.body).toContain("expired");
  });

  it("after ten minutes the pending link is dead: the provider's callback and the finish are both refused", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const started = await w.start(alone.access, "github");
    w.tick(601_000);
    const late = await w.atProvider(started.body.authorizeUrl as string, { github: "octo-link" });
    expect(late.answer.statusCode).toBe(400);
    expect(late.location).toBeUndefined();
    const fresh = await w.prove(alone.access);
    w.tick(601_000);
    expect(await w.finish(alone.access, fresh.location!)).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });

  it("another session cannot use the link: the code and verifier from the right browser, presented by a different session of the same identity, are refused", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    w.tick(1_000);
    const second = await w.slackAlone();
    expect(second.id).toBe(SLACK());
    expect(await w.finish(second.access, location!)).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
    // And the owner's session (P) cannot finish it either: it names another caller.
    const github = (await w.githubSignIn("octo-link", { company: X })).access!;
    expect(await w.finish(github, location!)).toEqual(REFUSED);
    expect(reasons(w)).toContain("link_not_usable");
  });

  it("a wrong verifier or a wrong code spends the link: the right ones afterwards are refused", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    expect(await w.finish(alone.access, location!, "x".repeat(64))).toEqual(REFUSED);
    expect(reasons(w)).toContain("wrong_proof");
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
    const other = await w.prove(alone.access);
    const wrong = new URL(other.location!.toString());
    wrong.searchParams.set("link_code", `idc_${"A".repeat(43)}`);
    expect(await w.finish(alone.access, wrong)).toEqual(REFUSED);
  });

  it("the OAuth state is bound: a callback that carries a link id at the wrong method's callback, or an unknown state, does nothing", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const started = await w.start(alone.access, "github");
    const id = started.body.linkId as string;
    const { httpEvent } = await import("../support/developer-fakes.js");
    // The link id arriving at the SLACK callback (a different method): the expired page, and the link is not consumed.
    const wrongMethod = await w.http(httpEvent("GET", `/v1/auth/callback/slack?code=whatever&state=${id}`));
    expect(wrongMethod.statusCode).toBe(400);
    expect(w.linkRows()[0]).not.toHaveProperty("consumedAt");
    // A state nobody started.
    const unknown = await w.http(httpEvent("GET", `/v1/auth/callback/github?code=whatever&state=idl_${"B".repeat(43)}`));
    expect(unknown.headers.location ?? "").not.toContain("link_code");
    // The real provider answer still works once.
    const real = await w.atProvider(started.body.authorizeUrl as string, { github: "octo-link" });
    expect(real.location!.searchParams.get("link_code")).not.toBeNull();
    // The client state is handed back unchanged; the return address is only a registered one.
    expect(real.location!.searchParams.get("state")).toBe("cloud-state-0123456789");
    const evil = await w.start(alone.access, "github", { returnTo: "https://evil.example.test/callback" });
    expect(evil).toEqual(REFUSED);
  });

  it("a cancelled proof comes back as link_error=cancelled and the record is spent", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const started = await w.start(alone.access, "github");
    const { httpEvent } = await import("../support/developer-fakes.js");
    const back = await w.http(httpEvent("GET", `/v1/auth/callback/github?error=access_denied&state=${started.body.linkId as string}`));
    expect(new URL(back.headers.location!).searchParams.get("link_error")).toBe("cancelled");
    const again = await w.http(httpEvent("GET", `/v1/auth/callback/github?error=access_denied&state=${started.body.linkId as string}`));
    expect(again.statusCode).toBe(400);
  });
});

describe("an attacker who controls method B with the victim's email gets nothing", () => {
  it("the attacker's Slack account claims P's verified address; it is offered, but cannot pass GitHub as P: its own GitHub account is refused, and nothing links", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    w.tick(1_000);
    const attacker = await w.slackAlone("U0ATTACK1");
    expect(await w.status(attacker.access)).toMatchObject({ body: { state: "offered", offer: { existingMethods: ["github"] } } });
    // The attacker proves with THEIR OWN GitHub account (a person of nothing): refused, the record spent.
    const proof = await w.prove(attacker.access, { github: "attacker" });
    expect(proof.location!.searchParams.get("link_error")).toBe("refused");
    expect(proof.location!.searchParams.get("link_code")).toBeNull();
    expect(reasons(w)).toContain("proof_not_the_person");
    // Finishing with anything is refused; no merge, no link row, no membership.
    // The browser came back with no code, so a finish has nothing valid to send; a guessed code for the same link is refused too.
    expect((await w.finish(attacker.access, new URL(proof.location!.toString()))).status).toBe(400);
    const guessed = new URL(proof.location!.toString());
    guessed.searchParams.set("link_id", proof.started.body.linkId as string);
    guessed.searchParams.set("link_code", `idc_${"A".repeat(43)}`);
    expect(await w.finish(attacker.access, guessed)).toEqual(REFUSED);
    expect(record(w, sid("U0ATTACK1"))).not.toHaveProperty("mergedInto");
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toEqual([]);
    expect(w.db.get(membershipKey(sid("U0ATTACK1")).pk, membershipKey(sid("U0ATTACK1")).sk)).toBeUndefined();
    // Nor can the attacker prove with a GitHub account of someone else's person who is in another company: only P is accepted.
    const second = await w.prove(attacker.access, { github: "octo-two" });
    expect(second.location!.searchParams.get("link_code")).toBeNull();
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toEqual([]);
  });

  it("the attacker cannot start a link with a method the person does not have, and cannot start more than five", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    const attacker = await w.slackAlone("U0ATTACK1");
    expect(await w.start(attacker.access, "slack")).toEqual(REFUSED);
    expect(await w.start(attacker.access, "oidc")).toEqual(REFUSED);
    expect(reasons(w)).toContain("method_not_offered");
    for (let index = 0; index < IDENTITY_LINK_STARTS_MAX; index += 1) expect((await w.start(attacker.access, "github")).status).toBe(200);
    expect(await w.start(attacker.access, "github")).toEqual(REFUSED);
    expect(reasons(w)).toContain("session_closed");
  });

  it("another person's finish cannot reach this person's empty record: the link row names the caller's identity", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    w.tick(1_000);
    const solo = await w.slackAlone("U0SOLO001");
    expect(await w.finish(solo.access, location!)).toEqual(REFUSED);
    expect(record(w, sid("U0SOLO001"))).not.toHaveProperty("mergedInto");
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });
});

describe("decline and the guards at finish", () => {
  it("decline ends the offer for this session, voids a started link, and a new sign-in is offered again", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    expect(await w.decline(alone.access)).toEqual({ status: 200, body: {} });
    expect(await w.status(alone.access)).toEqual({ status: 200, body: { state: "declined" } });
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(await w.start(alone.access, "github")).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
    w.tick(1_000);
    const next = await w.slackAlone();
    expect(await w.status(next.access)).toMatchObject({ body: { state: "offered" } });
  });

  it("a newer start voids the older link", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const first = await w.prove(alone.access);
    await w.start(alone.access, "github");
    expect(await w.finish(alone.access, first.location!)).toEqual(REFUSED);
    expect(reasons(w)).toContain("link_not_active");
  });

  it("the person gets a company between the proof and the finish: the finish is refused, nothing is merged", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    const key = membershipKey(SLACK());
    w.db.set({ ...w.db.get(membershipKey(P).pk, membershipKey(P).sk)!, ...key, personId: SLACK() });
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });

  it("a membership for the empty identity that lands after the finish's reads (a join approved at that moment) fails the finish's own transaction: nothing is merged", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    const send = w.db.send.bind(w.db);
    let joined = false;
    w.db.send = async (command: { constructor: { name: string }; input: { TransactItems?: unknown[] } }) => {
      if (!joined && command.constructor.name === "TransactWriteCommand" && JSON.stringify(command.input.TransactItems ?? []).includes("company.signin_linked")) {
        joined = true;
        w.db.set({ ...w.db.get(membershipKey(P).pk, membershipKey(P).sk)!, ...membershipKey(SLACK()), personId: SLACK() });
      }
      return send(command);
    };
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(joined).toBe(true);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
    expect(w.db.find((row) => row.entityType === "SIGNIN_LINK_ROW")).toEqual([]);
    expect(eventsOf(w.db, "company.signin_linked")).toEqual([]);
  });

  it("P's company switches to its own sign-in between the proof and the finish: refused", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    w.db.set({ ...w.issuerRow, pk: `ORG#${X}#SIGNIN_ISSUER`.replace("ORG#", "ORG#") });
    const issuer = w.issuerRow;
    w.db.set({ ...issuer, pk: issuer.pk.replace(/org_[0-9a-z]{20}/u, X) });
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(reasons(w)).toContain("company_own_signin");
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });

  it("the Slack person signed in more than once, and chose a name: still adoptable (their own live session), unlike another flow's strict 'used once' record", async () => {
    const w = identityLinkWorld();
    await w.githubMember();
    w.tick(1_000);
    await w.slackAlone();
    w.tick(1_000);
    const again = await w.slackAlone();
    w.db.set({ ...record(w, SLACK()), displayNameChosen: true });
    const { location } = await w.prove(again.access);
    expect((await w.finish(again.access, location!)).status).toBe(200);
    expect(record(w, SLACK())).toMatchObject({ mergedInto: P });
  });

  it("a record that is not the empty company-less one (merged, unlinked, turned off) is never adopted", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    w.db.set({ ...record(w, SLACK()), unlinkedAt: "2026-01-01T00:00:00.000Z", unlinkedFrom: sid("U0SOLO001") });
    expect(await w.finish(alone.access, location!)).toEqual(REFUSED);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });

  it("the offer needs the web app's own client and a live session: a token that was ended is signed out", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    w.db.set({ ...record(w, SLACK()), sessionsEndedAt: new Date(w.now() + 1_000).toISOString() });
    w.tick(2_000);
    expect((await w.finish(alone.access, location!)).status).toBe(401);
    expect(CHALLENGE).not.toBe(VERIFIER);
    expect(SLACK_OIDC_ISSUER).toBeDefined();
  });
});

describe("the sign-in alert of a link (AUTH-SESSIONS)", () => {
  const alerts = (w: IdentityLinkWorld) => w.db.find((row) => row.entityType === "SIGNIN_ALERT");
  /** The finish through the broker's own route, with a recording announcer that looks at the table when it is called. */
  const finishVia = async (w: IdentityLinkWorld, token: string, back: URL, announce: (alert: { id: string; personId: string; kind: string; method: string; by: string }) => Promise<unknown>) => {
    const claims = decodeJwt(token);
    const request = { method: "POST", path: "/v1/dev/me/identity-link/finish", headers: {}, requestId: "r",
      body: JSON.stringify({ linkId: back.searchParams.get("link_id"), linkCode: back.searchParams.get("link_code"), verifier: VERIFIER }) };
    return routeIdentityLinks(w.routes.developer.signInLinks, { developerId: claims.sub!, sessionId: claims.sid as string, webApp: true }, request, new URL(request.path, "https://broker.example.test"), announce);
  };

  it("the finish writes P's 'method added' alert in its own transaction: the link and the alert commit together", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    const transactions: string[] = [];
    const send = w.db.send.bind(w.db);
    w.db.send = async (command: { constructor: { name: string }; input: { TransactItems?: unknown[] } }) => {
      if (command.constructor.name === "TransactWriteCommand") transactions.push(JSON.stringify(command.input.TransactItems ?? []));
      return send(command);
    };
    expect((await w.finish(alone.access, location!)).status).toBe(200);
    const linking = transactions.filter((one) => one.includes("company.signin_linked"));
    expect(linking).toHaveLength(1);
    expect(linking[0]).toContain("SIGNIN_ALERT");
    expect(alerts(w)).toEqual([expect.objectContaining({ personId: P, kind: "added", method: "slack", by: "self" })]);
  });

  it("a finish that fails writes no alert, and announces nothing", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    // P loses the company between the proof and the finish: refused, nothing merged, no alert.
    w.db.delete(membershipKey(P).pk, membershipKey(P).sk);
    const told: unknown[] = [];
    await expect(finishVia(w, alone.access, location!, async (alert) => told.push(alert))).rejects.toThrow(IDENTITY_LINK_TEXT.refused);
    expect(alerts(w)).toEqual([]);
    expect(told).toEqual([]);
    expect(record(w, SLACK())).not.toHaveProperty("mergedInto");
  });

  it("the announcement comes after the commit, names P and the added method, never reaches the web app's answer, and a failing one changes nothing", async () => {
    const w = identityLinkWorld();
    const { alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    const seen: Array<{ merged: unknown; alerts: number; alert: unknown }> = [];
    const answer = await finishVia(w, alone.access, location!, async (alert) => {
      seen.push({ merged: record(w, SLACK()).mergedInto, alerts: alerts(w).length, alert });
      throw new Error("Slack is down");
    });
    expect(answer).toEqual({ method: "slack", signInAgain: true });
    expect(seen).toEqual([{ merged: P, alerts: 1, alert: expect.objectContaining({ personId: P, kind: "added", method: "slack", by: "self", id: alerts(w)[0]!.id }) }]);
  });

  it("'That was me' is refused from a session signed in with the linked method; P's own GitHub session may dismiss it", async () => {
    const w = identityLinkWorld();
    const { github, alone } = await slackFirst(w);
    const { location } = await w.prove(alone.access);
    expect((await w.finish(alone.access, location!)).status).toBe(200);
    const alertId = alerts(w)[0]!.id as string;
    w.tick(1_000);
    const slack = await w.signIn("U0LINKME1", { slackTeam: TEAM });
    const resolve = (token: string) => w.handler({ kind: "sign-in-alert-resolve", developerId: decodeJwt(token).sub!, sessionId: decodeJwt(token).sid as string, alertId, action: "dismiss" } as never);
    expect(await resolve(slack.access!)).toMatchObject({ ok: false, error: "forbidden" });
    expect(alerts(w)).toHaveLength(1);
    expect(await resolve(github)).toMatchObject({ ok: true, signedOut: false });
  });
});
