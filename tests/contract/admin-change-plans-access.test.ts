import { describe, expect, it, vi } from "vitest";
import { planChange, stateHash, type PlanDependencies } from "../../packages/broker/src/aws/admin-change-plans.js";
import { createAdminReadBroker } from "../support/admin-read-broker.js";
import { MAYA } from "../support/developer-task-broker.js";

const admin = { issuer: "https://identity.example.test", subject: "admin-subject", ownerKey: "", isAdministrator: true, claims: {} };
async function harness() {
  const endDeveloperSessions = vi.fn(async () => ({ ok: true as const }));
  const broker = await createAdminReadBroker({ developerExtra: { endDeveloperSessions } });
  const module = await import("../../packages/broker/src/aws/broker.js") as unknown as { createPlanDependencies(input: never): PlanDependencies };
  const deps = module.createPlanDependencies(broker.brokerInput as never);
  const membership = broker.db.find((item) => item.entityType === "MEMBERSHIP" && item.role === "administrator")[0]!;
  return { ...broker, deps, endDeveloperSessions, membership, identity: { ...admin, ownerKey: String(membership.ownerKey) } };
}


describe("project access (E7, E8, FR-013.1)", () => {

  // #1650: these name-only admin plans find a project by name alone, with no company, so none is found: even the company's own project (the harness seeds payments)
  // is "not registered" here. A company's people change grants on the company's own routes; #1662 removes these planners.
  it("refuses a grant or revoke for any project name, the company's own included, and one whose name is not a project name", async () => {
    const { deps, identity, db } = await harness();
    const before = db.find((item) => item.entityType === "MEMBERSHIP" || item.entityType === "PROJECT_MEMBER").length;
    for (const project of ["payments", "ledger"]) {
      await expect(planChange(deps, identity, { kind: "grant_project_access", project, developer: "U0NEW00001" })).rejects.toMatchObject({ code: "NOT_FOUND", message: `NOT_FOUND: project ${project} is not registered; check the project's name, or register it with agentx admin project register` });
      await expect(planChange(deps, identity, { kind: "revoke_project_access", project, developer: MAYA.developerId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(planChange(deps, identity, { kind: "revoke_project_access", project: "pay#ments", developer: MAYA.developerId })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(db.find((item) => item.entityType === "MEMBERSHIP" || item.entityType === "PROJECT_MEMBER")).toHaveLength(before);
  });

});

describe("ending a sign-in (E9, Q3)", () => {
  it("says every session ends at once and that they may sign in again", async () => {
    const { deps, identity } = await harness();
    expect((await planChange(deps, identity, { kind: "revoke_signin", developer: MAYA.developerId })).effect).toBe("End every Rovara sign-in session of Maya Chen (signs in with Slack). Their AI tools stop reaching Rovara at once; they may sign in again with agentx login. Their running tasks keep running.");
    await expect(planChange(deps, identity, { kind: "revoke_signin", developer: "U0NEW00001" })).rejects.toMatchObject({ code: "NOT_FOUND", message: "NOT_FOUND: Slack user U0NEW00001 has never signed in to Rovara, so there is no sign-in to end" });
  });

  it("needs the admin claim, moves the hash when sessions were ended since, and applies through the sign-in service", async () => {
    const { deps, identity, db, endDeveloperSessions } = await harness();
    await expect(planChange(deps, { ...identity, isAdministrator: false }, { kind: "revoke_signin", developer: MAYA.developerId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const plan = await planChange(deps, identity, { kind: "revoke_signin", developer: MAYA.developerId });
    db.set({ ...db.get(`DEVELOPER#${MAYA.developerId}`, "META")!, sessionsEndedAt: "2026-10-02T09:00:00.000Z" });
    expect(stateHash((await planChange(deps, identity, { kind: "revoke_signin", developer: MAYA.developerId })).snapshot)).not.toBe(stateHash(plan.snapshot));
    expect(endDeveloperSessions).not.toHaveBeenCalled();
    await plan.apply(identity);
    expect(endDeveloperSessions).toHaveBeenCalledWith(expect.objectContaining({ kind: "end-developer-sessions", developerId: MAYA.developerId }));
  });
});

describe("a GitHub person in a change plan (DEC 254p (a))", () => {
  it("is named by their GitHub name and sign-in method, with hostile text made plain, and a Slack person's text is untouched", async () => {
    const { deps, identity, db } = await harness();
    const developerId = "b".repeat(64);
    db.set({ pk: `DEVELOPER#${developerId}`, sk: "META", developerId, provider: "github", issuer: "https://github.com", subject: "2001", displayName: "Octo Named" });
    const named = await planChange(deps, identity, { kind: "revoke_signin", developer: developerId });
    expect(named.effect).toBe("End every Rovara sign-in session of Octo Named (signs in with GitHub). Their AI tools stop reaching Rovara at once; they may sign in again with agentx login. Their running tasks keep running.");
    db.set({ pk: `DEVELOPER#${developerId}`, sk: "META", developerId, provider: "github", issuer: "https://github.com", subject: "2001", displayName: `<img src=x onerror=alert(1)>[a](https://evil.example)${"q".repeat(400)}` });
    const hostile = await planChange(deps, identity, { kind: "revoke_signin", developer: developerId });
    expect(hostile.effect).not.toMatch(/[<>[\]`]/u);
    expect(hostile.effect.length).toBeLessThan(400);
    expect(hostile.effect).toContain("(signs in with GitHub)");
  });
});

describe("the workspace limits (E19, FR-053)", () => {
  it("shows the current and new limits, the counts, and who is at or over the new limit", async () => {
    const { deps, identity, db } = await harness();
    db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: "MEMBER#U0PRIYA001", count: 3 });
    db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: "MEMBER#U0OMAR0001", count: 1 });
    db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: "ORGANIZATION", count: 4 });
    const plan = await planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 2 });
    expect(plan.effect).toBe("Set the workspace limits to 2 per person (now 3) and 20 for the organization (unchanged). Open workspaces: 4 of 20. At or over 2 per person: Slack member U0PRIYA001 (3 open). Existing workspaces keep running; a new one is refused while its person or the organization is at the limit.");
    await expect(planChange(deps, identity, { kind: "set_workspace_limits" })).rejects.toMatchObject({ code: "CONFIG_INVALID", message: "CONFIG_INVALID: give per_person, per_organization or both" });
    await expect(planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 30, perOrganization: 20 })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });

  it("needs the admin claim, refuses out-of-bounds limits, and applies the setting", async () => {
    const { deps, identity, db } = await harness();
    await expect(planChange(deps, { ...identity, isAdministrator: false }, { kind: "set_workspace_limits", perPerson: 5 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 0 })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(planChange(deps, identity, { kind: "set_workspace_limits", perOrganization: 1_001 })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    const plan = await planChange(deps, identity, { kind: "set_workspace_limits", perOrganization: 40 });
    expect(plan.effect).toContain("Set the workspace limits to 3 per person (unchanged) and 40 for the organization (now 20).");
    expect(db.get("SETTINGS", "WORKSPACE_LIMITS")).toBeUndefined();
    await plan.apply(identity);
    expect(db.get("SETTINGS", "WORKSPACE_LIMITS")).toMatchObject({ perPerson: 3, perOrganization: 40 });
  });

  it("says that people who use only an AI tool count in the total but are not named, when there are some (final review T6)", async () => {
    const { deps, identity, db } = await harness();
    db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: "ORGANIZATION", count: 2 });
    const without = await planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 5 });
    expect(without.effect).not.toContain("only an AI tool");
    db.set({ pk: "DEVELOPER_LIMIT#ORGANIZATION", sk: "ORGANIZATION", count: 3 });
    const plan = await planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 5 });
    expect(plan.effect).toContain("Open workspaces: 5 of 20. People who use only an AI tool count in the total but are not named. Existing workspaces keep running;");
  });

  it("says when the organization is already at or over its new limit, and caps the named people", async () => {
    const { deps, identity, db } = await harness();
    for (let index = 0; index < 14; index += 1) db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: `MEMBER#U0PERSON${String(index).padStart(2, "0")}`, count: 2 });
    db.set({ pk: "SLACK_LIMIT#T0BSHLLUGBD", sk: "ORGANIZATION", count: 28 });
    const plan = await planChange(deps, identity, { kind: "set_workspace_limits", perPerson: 2, perOrganization: 25 });
    expect(plan.effect).toContain("Open workspaces: 28 of 25.");
    expect(plan.effect).toContain("Slack member U0PERSON09 (2 open), and 4 more.");
    expect(plan.effect).toContain("The organization is at or over its new limit.");
    expect(plan.details).toMatchObject({ organizationCount: 28, over: 14 });
  });
});
