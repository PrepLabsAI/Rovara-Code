// roleMay (ROLES PR 2a): the one question the company, people and connection sites ask. It answers from a live company role and, for a project row, the person's role in that project. It never says "other company" or
// "key not allowed": the site compares the company itself, and keys are stopped before these sites.
import { describe, expect, it } from "vitest";
import { roleMay } from "../../packages/broker/src/developer/role-may.js";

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
