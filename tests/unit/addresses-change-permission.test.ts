// NETWORK-B round 2 (review M2): who may change a project's allowed addresses (Allow an ask, add, remove). A NEW row, `project.addresses.change`: a company owner or admin of THIS company, or this project's own administrator.
// The website-approval row `project.setup.website` (which browser testing also uses) is NOT widened. Read live at every use: a company member who is only a contributor, or a project administrator of another project, may read but not change.
import type { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { CAPABILITIES } from "@preplabsai/rovara-code-api";
import { grantKeyFor } from "../../packages/broker/src/aws/company-layout.js";
import { mayChangeAddresses } from "../../packages/broker/src/aws/developer-routes.js";
import { addressesChangeAllows, setupHostApproverAllows, type SetupApproverStanding } from "../../packages/broker/src/core/setup-agent/setup-risk.js";

const COMPANY = "org_testaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_COMPANY = "org_otherbbbbbbbbbbbbbbb";

type Role = "owner" | "admin" | "member";
/** `mayChangeAddresses` over a fake table that holds exactly the grants given (`person|project` to the stored role) and a membership reader. */
function asker(membership: { companyId: string; role: Role } | undefined, grants: Record<string, "developer" | "administrator">) {
  const deps = {
    documentClient: { send: async (command: GetCommand) => { const key = command.input.Key as { pk: string; sk: string }; const found = Object.entries(grants).find(([id]) => { const [person, project] = id.split("|"); const expected = grantKeyFor(COMPANY, person!, project!); return expected.pk === key.pk && expected.sk === key.sk; }); return found === undefined ? {} : { Item: { ...grantKeyFor(COMPANY, found[0].split("|")[0]!, found[0].split("|")[1]!), projectName: found[0].split("|")[1], role: found[1], grantedAt: "2026-11-01T00:00:00.000Z" } }; } },
    tableName: "t", developer: { signInTableName: "s" }, now: () => 0, companies: { membershipOf: async () => membership },
  };
  return (project: string) => mayChangeAddresses(deps as never, { developerId: "p1" } as never, COMPANY, COMPANY, project);
}

describe("the typed door: who may change a project's addresses", () => {
  it("a company owner or admin may, on any project of their company", async () => {
    for (const role of ["owner", "admin"] as const) expect(await asker({ companyId: COMPANY, role }, {})("shop"), role).toBe(true);
  });
  it("a project administrator may on THEIR project, and on no other project of the same company", async () => {
    const may = asker({ companyId: COMPANY, role: "member" }, { "p1|shop": "administrator" });
    expect(await may("shop")).toBe(true);
    expect(await may("ledger")).toBe(false);
  });
  it("a plain member, a contributor and a stranger may not", async () => {
    expect(await asker({ companyId: COMPANY, role: "member" }, {})("shop")).toBe(false);
    expect(await asker({ companyId: COMPANY, role: "member" }, { "p1|shop": "developer" })("shop")).toBe(false);
    expect(await asker(undefined, {})("shop")).toBe(false);
  });
  it("an owner or admin of ANOTHER company does not pass by role; only a grant read in THIS company does", async () => {
    expect(await asker({ companyId: OTHER_COMPANY, role: "owner" }, {})("shop")).toBe(false);
    expect(await asker({ companyId: OTHER_COMPANY, role: "admin" }, { "p1|shop": "administrator" })("shop")).toBe(true);
  });
});

describe("the approval's rule: the new row is its own, the website row is not widened", () => {
  const standing = (companyRole: Role, projectGrant?: "administrator" | "developer"): SetupApproverStanding => ({ companyRole, ...(projectGrant === undefined ? {} : { projectGrant }) });
  it("project.addresses.change: owner and admin, and a member who administers the project; not a contributor or a plain member; nothing for a missing standing", () => {
    expect([addressesChangeAllows(standing("owner")), addressesChangeAllows(standing("admin")), addressesChangeAllows(standing("member", "administrator"))]).toEqual([true, true, true]);
    expect([addressesChangeAllows(standing("member", "developer")), addressesChangeAllows(standing("member")), addressesChangeAllows(undefined)]).toEqual([false, false, false]);
  });
  it("project.setup.website (browser testing's rule) is still owner and admin only: a project administrator does not pass it", () => {
    expect(setupHostApproverAllows(standing("member", "administrator"))).toBe(false);
    expect([setupHostApproverAllows(standing("owner")), setupHostApproverAllows(standing("admin"))]).toEqual([true, true]);
    expect(CAPABILITIES["project.setup.website"]).toEqual({ company: ["owner", "admin"], words: expect.any(String) as string });
    expect(CAPABILITIES["project.addresses.change"]).toMatchObject({ company: ["owner", "admin"], project: ["project_admin"] });
  });
});
