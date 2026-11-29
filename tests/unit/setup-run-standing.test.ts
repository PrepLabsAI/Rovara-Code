// standingMay (ROLES PR 2b): a person's live standing on a project (`SetupRunStanding`, read by the wiring) asked against the capability table. The browser-testing and system-runs rows are the company's owner or admin, NOT the
// project's own administrator, although that person manages the project's setup run.
import { describe, expect, it } from "vitest";
import { standingMay } from "../../packages/broker/src/core-host/setup-run-standing.js";
import type { SetupRunStanding } from "../../packages/broker/src/core-host/setup-run-routes.js";

const manage = (basis: "company-owner" | "company-admin" | "project-admin"): SetupRunStanding => ({ access: "manage", basis });

describe("standingMay", () => {
  it("lets every person who manages a project's setup manage it, and nobody who only views or has no access", () => {
    expect((["company-owner", "company-admin", "project-admin"] as const).map((basis) => standingMay(manage(basis), "project.manage"))).toEqual([true, true, true]);
    expect([{ access: "view" }, { access: "none" }, undefined].map((standing) => standingMay(standing as SetupRunStanding | undefined, "project.manage"))).toEqual([false, false, false]);
  });

  it("refuses the project's administrator the rows that are the company's owner or admin only", () => {
    for (const row of ["project.browser_testing", "company.system_runs"] as const) {
      expect((["company-owner", "company-admin", "project-admin"] as const).map((basis) => standingMay(manage(basis), row)), row).toEqual([true, true, false]);
    }
  });

  it("reads a standing it does not recognise as nothing: an unknown reason, no reason, a view that names one", () => {
    for (const standing of [{ access: "manage", basis: "company-root" }, { access: "manage" }, { access: "view", basis: "company-owner" }, { access: "bogus" }, {}, null]) {
      expect(standingMay(standing as unknown as SetupRunStanding, "project.manage"), JSON.stringify(standing)).toBe(false);
    }
  });
});

// Q5 (ROLES PR 2c): the wiring hands the live company role and project grant to the consumers; they ask the table from those, and the basis word is the audit word only.
describe("standingMay from the live company role and grant", () => {
  const live = (companyRole: "owner" | "admin" | "member", grant: "developer" | "administrator" | undefined, basis: "company-owner" | "company-admin" | "project-admin"): SetupRunStanding => ({ access: "manage", basis, companyRole, grant });

  it("asks the table from the facts, whatever the basis word says", () => {
    // A basis that claims a company owner, on facts that are a member with a developer grant: nothing is allowed.
    expect(standingMay(live("member", "developer", "company-owner"), "project.manage")).toBe(false);
    expect(standingMay(live("member", "developer", "company-owner"), "project.browser_testing")).toBe(false);
    // A basis that claims the project's administrator, on facts that are a company admin: the company rows pass.
    expect(standingMay(live("admin", undefined, "project-admin"), "project.browser_testing")).toBe(true);
  });

  it("gives the project's administrator the project rows and refuses it the company-only rows, from the grant", () => {
    expect(["project.manage", "project.browser_testing", "company.system_runs"].map((row) => standingMay(live("member", "administrator", "project-admin"), row as never))).toEqual([true, false, false]);
    expect(["project.manage", "project.browser_testing", "company.system_runs"].map((row) => standingMay(live("owner", undefined, "company-owner"), row as never))).toEqual([true, true, true]);
  });
});
