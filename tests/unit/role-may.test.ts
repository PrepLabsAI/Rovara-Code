// roleMay (ROLES PR 2a): the one question the company, people and connection sites ask. It answers from a live company role and, for a project row, the person's role in that project. It never says "other company" or
// "key not allowed": the site compares the company itself, and keys are stopped before these sites.
import { describe, expect, it } from "vitest";
import { creatorMayUseProject, engineProjectRole, grantMay, holdsAdministratorGrant, relationMay, roleMay, taskMay } from "../../packages/broker/src/developer/role-may.js";

describe("roleMay", () => {
  it("lets a company owner or admin through the company rows, and the owner alone through the owner rows", () => {
    expect(["owner", "admin", "member", undefined, "auditor", "constructor"].map((role) => roleMay(role, "company.rename"))).toEqual([true, true, false, false, false, false]);
    expect(["owner", "admin", "member"].map((role) => roleMay(role, "company.disconnect"))).toEqual([true, false, false]);
  });

  it("lets a member through a project row only with the project's administrator role, in the words each reader uses", () => {
    for (const row of ["project.linear_team", "project.slack_channel", "project.knowledge", "project.upkeep"] as const) {
      expect(roleMay("member", row), row).toBe(false);
      expect(roleMay("member", row, { name: "web", role: undefined }), row).toBe(false);
      expect(roleMay("member", row, { name: "web", role: "developer" }), row).toBe(false);
      expect(roleMay("member", row, { name: "web", role: "administrator" }), row).toBe(true);
    }
    expect(roleMay("member", "project.knowledge", { name: "web", role: "maintainer" })).toBe(true);
    expect(roleMay("member", "project.knowledge", { name: "web", role: "contributor" })).toBe(false);
  });

  it("lets any project role read the project and refuses a member with none", () => {
    expect(roleMay("member", "project.read", { name: "web", role: "developer" })).toBe(true);
    expect(roleMay("member", "project.read", { name: "web", role: undefined })).toBe(false);
    expect(roleMay("admin", "project.read")).toBe(true);
  });

  it("refuses an unparseable company role even with an administrator grant, and an unknown row", () => {
    expect(roleMay("auditor", "project.slack_channel", { name: "web", role: "administrator" })).toBe(false);
    expect(roleMay("owner", "no.such.row" as never)).toBe(false);
  });
});

// grantMay (ROLES PR 2b): for the sites that have always let the project grant alone decide when the person has no live company role of the company asked about.
describe("grantMay", () => {
  it("lets the project's administrator grant decide when there is no company role, and a company owner or admin pass a company row as before", () => {
    expect(grantMay(undefined, "project.manage", { name: "web", role: "administrator" })).toBe(true);
    expect(grantMay(null, "project.manage", { name: "web", role: "administrator" })).toBe(true);
    expect(grantMay(undefined, "project.manage", { name: "web", role: "developer" })).toBe(false);
    expect(grantMay(undefined, "project.manage", { name: "web", role: undefined })).toBe(false);
    expect(["owner", "admin", "member"].map((role) => grantMay(role, "project.manage", { name: "web", role: undefined }))).toEqual([true, true, false]);
  });

  it("does not rescue a company role that is present but unknown, and gives a company-only row to no grant", () => {
    expect(grantMay("auditor", "project.manage", { name: "web", role: "administrator" })).toBe(false);
    expect(grantMay(undefined, "project.browser_testing", { name: "web", role: "administrator" })).toBe(false);
  });

  it("keeps the per-task budget for a company admin and every other setting for the project's administrator", () => {
    expect(roleMay("admin", "project.settings.budget", { name: "web", role: "developer" })).toBe(true);
    expect(roleMay("admin", "project.settings.change", { name: "web", role: "developer" })).toBe(false);
    expect(grantMay(undefined, "project.settings.change", { name: "web", role: "administrator" })).toBe(true);
  });

  it("works without a project name, for a caller that has none to hand", () => {
    expect(roleMay("member", "project.manage", { role: "administrator" })).toBe(true);
    expect(roleMay("member", "project.manage", { role: "developer" })).toBe(false);
  });
});

// taskMay and relationMay (ROLES PR 2c): a person's company role together with their relation to ONE task.
describe("taskMay and relationMay", () => {
  it("shows a task's cost to the requester and to a company owner or admin, and to no other member or company role", () => {
    expect(["owner", "admin", "member", undefined, "auditor", "constructor"].map((role) => taskMay(role, "task.money.view", "requester"))).toEqual([true, true, true, false, false, false]);
    expect(["owner", "admin", "member", undefined].map((role) => taskMay(role, "task.money.view", undefined))).toEqual([true, true, false, false]);
    expect(["owner", "member"].map((role) => taskMay(role, "task.money.view", "owner"))).toEqual([true, false]);
  });

  it("lets only the task's owner name its readers, whatever the company role, and nobody without a live company role", () => {
    expect(["member", "admin", "owner"].map((role) => taskMay(role, "task.readers", "owner"))).toEqual([true, true, true]);
    expect(["member", "admin", "owner"].map((role) => taskMay(role, "task.readers", "reader"))).toEqual([false, false, false]);
    expect(["member", "admin", "owner"].map((role) => taskMay(role, "task.readers", undefined))).toEqual([false, false, false]);
    expect(taskMay(undefined, "task.readers", "owner")).toBe(false);
  });

  it("relationMay passes only a person who gets in by the relation alone, not an owner or admin who passes by their company role", () => {
    expect(["owner", "admin", "member", undefined, "auditor"].map((role) => relationMay(role, "task.money.view", "requester"))).toEqual([false, false, true, false, false]);
    expect(relationMay("member", "task.money.view", "owner")).toBe(false);
  });
});

// engineProjectRole: the engine's two working words for a person, from the table (a company owner or admin, or the project's administrator, maintains; a contributor works).
describe("engineProjectRole", () => {
  it("gives a company owner or admin the maintainer role whatever grant they hold, and a member the role their grant gives", () => {
    expect(["owner", "admin"].flatMap((role) => [undefined, "developer", "administrator"].map((grant) => engineProjectRole(role, grant)))).toEqual(Array(6).fill("maintainer"));
    expect([undefined, "developer", "administrator", "viewer", "root"].map((grant) => engineProjectRole("member", grant))).toEqual([undefined, "contributor", "maintainer", undefined, undefined]);
  });

  it("reads a grant alone when there is no company role to hand, and gives nothing to an unparseable company role", () => {
    expect([undefined, "developer", "administrator"].map((grant) => engineProjectRole(undefined, grant))).toEqual([undefined, "contributor", "maintainer"]);
    expect(["auditor", "constructor", 7].map((role) => engineProjectRole(role, "administrator"))).toEqual([undefined, undefined, undefined]);
  });

  it("answers whether a stored grant makes its holder the project's administrator", () => {
    expect(["administrator", "developer", undefined, "root"].map((grant) => holdsAdministratorGrant(grant))).toEqual([true, false, false, false]);
  });
});

// creatorMayUseProject: a key's creator reaches a project by their company role (no grant read) or, failing that, by their live grant.
describe("creatorMayUseProject", () => {
  it("lets a company owner or admin through without reading a grant, and anyone else by their live grant", async () => {
    let reads = 0;
    const grant = (held: boolean) => async () => { reads += 1; return held; };
    expect([await creatorMayUseProject("owner", grant(false)), await creatorMayUseProject("admin", grant(false))]).toEqual([true, true]);
    expect(reads).toBe(0);
    expect([await creatorMayUseProject("member", grant(true)), await creatorMayUseProject("member", grant(false)), await creatorMayUseProject(undefined, grant(true))]).toEqual([true, false, true]);
    expect(reads).toBe(3);
  });
});
