// AUTH-P1-FLOW (Code API 1.42): the access answer names how THIS session signed in, for the "Signed in as ... with ..." strip: `signInMethod`, `signInEmail` and (Slack) `slackTeamName`.
// Only on a check with the person's own token, from the record of the identity that signed in (never the survivor's, never anyone else's), best effort and shape-checked. A Code with no company layer answers as before (pinned by access-check-company and the sign-in goldens).
import { describe, expect, it } from "vitest";
import { AccessCheckResponseSchema } from "@agentx/contracts";
import { TEAM } from "../support/developer-fakes.js";
import { person, SECRET, sharedSignInWorld as world, X } from "../support/company-shared-signin-world.js";

const slackUsers = [{ userId: "U0STRIP01", name: "Strip", email: "strip@example.test" }];
const basic = `Basic ${Buffer.from(`web-app:${SECRET}`).toString("base64")}`;
const STRIP = ["signInMethod", "signInEmail", "slackTeamName"];

describe("the strip's facts in the access answer (API 1.42)", () => {
  it("an email sign-in names its method and the verified email, and no workspace", async () => {
    const w = world();
    await w.setup();
    const owner = await w.signIn("owner");
    const answer = (await w.access(owner.access)).body;
    expect(answer).toMatchObject({ companyId: X, signInMethod: "oidc", signInEmail: "owner@example.test" });
    expect(answer).not.toHaveProperty("slackTeamId");
    expect(answer).not.toHaveProperty("slackTeamName");
    expect(AccessCheckResponseSchema.safeParse(answer).success).toBe(true);
  });

  it("a Slack sign-in names Slack, its verified email, and its workspace's id and name", async () => {
    const w = world({ slackUsers });
    await w.setup();
    const signed = await w.signIn("U0STRIP01", { slackTeam: TEAM });
    const answer = (await w.access(signed.access)).body;
    expect(answer).toMatchObject({ signInMethod: "slack", signInEmail: "strip@example.test", slackTeamId: TEAM });
    // The name is the workspace's, when Slack gave one; whatever is stored is one short plain line.
    const stored = w.db.find((row) => row.entityType === "DEVELOPER" && row.developerId === slackIdOf("U0STRIP01"))[0];
    expect(answer["slackTeamName"] ?? undefined).toBe(stored?.["slackTeamName"] ?? undefined);
  });

  it("a person with no email on the identity gets none, and a stored value that is not an email is left out", async () => {
    const w = world();
    await w.setup();
    const bare = await w.signIn("noemail");
    expect(Object.keys((await w.access(bare.access)).body)).not.toContain("signInEmail");
    expect((await w.access(bare.access)).body).toMatchObject({ signInMethod: "oidc" });
    const record = w.db.get(`DEVELOPER#${person("noemail")}`, "META")!;
    for (const email of ["not an email", `${"a".repeat(260)}@x.test`, "a b@x.test", "x\u0007@y.test"]) {
      w.db.set({ ...record, email });
      expect(Object.keys((await w.access(bare.access)).body), email).not.toContain("signInEmail");
    }
    w.db.set({ ...record, slackTeamName: "Evil\nName", slackTeamId: TEAM });
    expect(Object.keys((await w.access(bare.access)).body)).not.toContain("slackTeamName");
  });

  it("is absent on the developer-id form (no person's own token): not even the method", async () => {
    const w = world();
    await w.setup();
    await w.signIn("owner");
    const answer = await w.callWith("POST", "/v1/dev/access", basic, { developerId: person("owner") });
    expect(answer.status).toBe(200);
    for (const key of STRIP) expect(answer.body, key).not.toHaveProperty(key);
  });

  it("a merged sign-in names the email of the identity that signed in, never the survivor's", async () => {
    const w = world();
    await w.setup();
    const owner = await w.signIn("owner");
    const survivor = person("owner");
    // The session was signed in through a connected identity (its own record, merged into the survivor).
    const first = "e".repeat(64);
    w.db.set({ pk: `DEVELOPER#${first}`, sk: "META", entityType: "DEVELOPER", developerId: first, provider: "oidc", displayName: "First", revoked: false, mergedInto: survivor, email: "first@example.test", slackTeamId: TEAM, slackTeamName: "Acme Team" });
    w.db.set({ ...w.db.get(`DEVELOPER#${survivor}`, "META")!, email: "survivor@example.test" });
    const session = w.db.find((row) => row.entityType === "SESSION" && row.developerId === survivor && row.companyId === X)[0]!;
    w.db.set({ ...session, signedInId: first });
    const answer = (await w.access(owner.access)).body;
    expect(answer).toMatchObject({ developerId: survivor, signInMethod: "oidc", signInEmail: "first@example.test" });
    // The workspace is a Slack sign-in's fact only: an email sign-in names none, whatever the record holds.
    expect(answer).not.toHaveProperty("slackTeamName");
    expect(JSON.stringify(answer)).not.toContain("survivor@example.test");
  });

  it("an identity record that walks to another person gives nothing of theirs (the check itself is refused)", async () => {
    const w = world();
    await w.setup();
    const owner = await w.signIn("owner");
    const other = "f".repeat(64), stray = "9".repeat(64);
    w.db.set({ pk: `DEVELOPER#${other}`, sk: "META", entityType: "DEVELOPER", developerId: other, provider: "oidc", displayName: "Other", revoked: false, email: "other@example.test" });
    w.db.set({ pk: `DEVELOPER#${stray}`, sk: "META", entityType: "DEVELOPER", developerId: stray, provider: "oidc", displayName: "Stray", revoked: false, mergedInto: other, email: "stray@example.test" });
    const session = w.db.find((row) => row.entityType === "SESSION" && row.developerId === person("owner") && row.companyId === X)[0]!;
    w.db.set({ ...session, signedInId: stray });
    const answer = await w.access(owner.access);
    expect(JSON.stringify(answer)).not.toContain("other@example.test");
    expect(JSON.stringify(answer)).not.toContain("stray@example.test");
  });

  it("an access rule can neither set nor clear them", async () => {
    const w = world();
    await w.setup();
    const owner = await w.signIn("owner");
    w.routes.developer.accessRules = [() => ({ signInEmail: "forged@example.test", signInMethod: "github" } as never), () => ({ projects: [] })];
    expect((await w.access(owner.access)).body).toMatchObject({ signInMethod: "oidc", signInEmail: "owner@example.test" });
  });

  it("the schema takes the three fields only in their shapes", () => {
    const base = { developerId: "a".repeat(64), displayName: "A", nameChosen: false, administrator: false, projects: [], notices: [] };
    expect(AccessCheckResponseSchema.safeParse({ ...base, signInMethod: "github", signInEmail: "a@b.test", slackTeamName: "Acme" }).success).toBe(true);
    for (const bad of [{ signInMethod: "password" }, { signInEmail: "" }, { signInEmail: "a".repeat(255) }, { slackTeamName: "" }, { slackTeamName: "x".repeat(101) }]) {
      expect(AccessCheckResponseSchema.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { SLACK_OIDC_ISSUER } from "@agentx/contracts";
function slackIdOf(subject: string): string { return ownerKeyForSubject(SLACK_OIDC_ISSUER, subject); }
