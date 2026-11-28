// #1612, #1659: an install's unbound GitHub App installations are claimed for the install's own company and its Slack workspace is bound to it. A preview writes nothing; a run
// writes once; a second run writes nothing; nothing bound to another company (or to the built-in one) is touched, and nothing in the old no-company layout is read.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID } from "@agentx/contracts";
import { companyInstallationKey } from "../../packages/broker/src/aws/github-credentials.js";
import { linkInstallConnections } from "../../packages/broker/src/aws/install-company-connections.js";
import { companyWorkspaceKey, markerKey, teamKey } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { CompanySignInStore } from "../../packages/broker/src/developer/company-membership.js";
import { InstallCompanyStore } from "../../packages/broker/src/developer/install-company.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const INSTALL = "org_" + "i".repeat(20);
const OTHER = "org_" + "o".repeat(20);
const TEAM = "T0INSTALL1";
const at = "2026-11-27T12:00:00.000Z";
const now = () => Date.parse(at);
const binding = (installationId: number, companyId: string) => ({ pk: `GITHUB_INSTALLATION#${installationId}`, sk: "BINDING", entityType: "GITHUB_INSTALLATION_BINDING", installationId, accountLogin: `acct${installationId}`, companyId, boundAt: at, boundBy: "operator-lambda" });
const installations = [1, 2, 3, 4].map((id) => ({ installationId: id, accountLogin: `acct${id}` }));

async function world() {
  const db = new FakeDynamoDb();
  const install = new InstallCompanyStore({ company: new CompanySignInStore({ documentClient: db, tableName: "signin", now }), documentClient: db, tableName: "signin", now, newCompanyId: () => INSTALL });
  await install.ensure({ name: "Acme" });
  db.set(binding(1, IMPLICIT_COMPANY_ID));   // the built-in company's: never moved
  // 2: no binding yet: claimed for the install's company
  db.set(binding(3, INSTALL));               // already the install's: left
  db.set(binding(4, OTHER));                 // another company's: never moved
  const deps = { documentClient: db, tableName: "state", signInTableName: "signin", now };
  return { db, deps };
}
const input = (apply: boolean) => ({ companyId: INSTALL, slackTeamId: TEAM, installations, apply });

describe("linking the install's connections to its company", () => {
  it("previews every write and writes nothing", async () => {
    const { db, deps } = await world();
    const before = JSON.stringify(db.find(() => true));
    expect(await linkInstallConnections(deps, input(false))).toEqual({ companyId: INSTALL, apply: false, failed: false, githubInstallations: { found: 4, claimed: 1, existing: 1, conflicts: 2 }, slackWorkspace: "bound" });
    expect(JSON.stringify(db.find(() => true))).toBe(before);
  });

  it("claims the unbound installation and binds the workspace, once", async () => {
    const { db, deps } = await world();
    expect(await linkInstallConnections(deps, input(true))).toMatchObject({ failed: false, githubInstallations: { claimed: 1, existing: 1, conflicts: 2 }, slackWorkspace: "bound" });
    expect(db.get("GITHUB_INSTALLATION#2", "BINDING")).toMatchObject({ companyId: INSTALL });
    expect(db.get(companyInstallationKey(INSTALL, 2).pk, companyInstallationKey(INSTALL, 2).sk)).toBeDefined();
    expect(db.get("GITHUB_INSTALLATION#1", "BINDING")).toMatchObject({ companyId: IMPLICIT_COMPANY_ID });
    expect(db.get("GITHUB_INSTALLATION#4", "BINDING")).toMatchObject({ companyId: OTHER });
    expect(db.get(markerKey.pk, markerKey.sk)).toBeDefined();
    expect(db.get(teamKey(TEAM).pk, teamKey(TEAM).sk)).toMatchObject({ companyId: INSTALL, boundBy: "operator.install_link" });
    expect(db.get(companyWorkspaceKey(INSTALL, TEAM).pk, companyWorkspaceKey(INSTALL, TEAM).sk)).toBeDefined();

    expect(await linkInstallConnections(deps, input(true))).toMatchObject({ failed: false, githubInstallations: { claimed: 0, existing: 2, conflicts: 2 }, slackWorkspace: "existing" });
  });

  it("binds a workspace after the bindings are already marked complete", async () => {
    const { db, deps } = await world();
    db.set({ ...markerKey });
    expect((await linkInstallConnections(deps, input(true))).slackWorkspace).toBe("bound");
    expect(db.get(teamKey(TEAM).pk, teamKey(TEAM).sk)).toMatchObject({ companyId: INSTALL });
  });

  it.each([OTHER, IMPLICIT_COMPANY_ID])("never moves a workspace bound to another company (%s)", async (owner) => {
    const { db, deps } = await world();
    db.set({ ...markerKey });
    db.set({ ...teamKey(TEAM), entityType: "SLACK_WORKSPACE_BINDING", teamId: TEAM, companyId: owner, boundAt: at, boundBy: "operator" });
    expect((await linkInstallConnections(deps, input(true))).slackWorkspace).toBe("conflict");
    expect(db.get(teamKey(TEAM).pk, teamKey(TEAM).sk)).toMatchObject({ companyId: owner });
  });

  it("refuses a company that is not the install's own before reading or writing anything else", async () => {
    const { db, deps } = await world();
    const before = JSON.stringify(db.find(() => true));
    expect(await linkInstallConnections(deps, { ...input(true), companyId: OTHER })).toMatchObject({ failed: true, githubInstallations: { found: 0 } });
    expect(JSON.stringify(db.find(() => true))).toBe(before);
  });
});
