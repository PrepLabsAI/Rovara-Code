// #759 batch fix, #1650: the install's own Slack team (the deployment's SlackTeamId) used to give the built-in placeholder company its channel projects. Every project
// belongs to a named company now, so the placeholder company reaches no project through that team, and another company's project is never listed or usable through it.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID } from "@agentx/contracts";
import { companyRouteHarness } from "../support/company-route-harness.js";

const OTHER = `org_${"b".repeat(20)}`;

describe("the install's own Slack team with the workspace service wired", () => {
  it("gives the built-in placeholder company no project through its team (#1650)", async () => {
    const { createSlackWorkspaceBindings } = await import("../../packages/broker/src/aws/slack-workspace-binding.js");
    const h = companyRouteHarness();
    h.deps.companies = { companyOf: async () => IMPLICIT_COMPANY_ID };
    h.deps.workspaces = createSlackWorkspaceBindings({ client: h.deps.documentClient, tableName: h.deps.tableName, legacyTeamId: "T0SHARED" });
    h.project(undefined, "channel");
    const answer = await h.read("/v1/dev/projects");
    expect(JSON.stringify(JSON.parse(answer.body))).not.toContain("shared-project");
  });
});

describe("the install's own team never reaches another company's project (#759 REVIEW-GOLDEN-FIX H1, M1)", () => {
  async function setup(companyId: string, projectCompany?: string) {
    const h = companyRouteHarness();
    h.deps.companies = { companyOf: async () => companyId };
    h.project(projectCompany, "channel");
    return h;
  }
  const listed = async (h: Awaited<ReturnType<typeof setup>>, path: string) => JSON.stringify(JSON.parse((await h.read(path)).body));

  it("never lists another company's project on /v1/dev/workspaces or /v1/dev/projects, even through the install's team", async () => {
    const h = await setup(IMPLICIT_COMPANY_ID, OTHER);
    expect(await listed(h, "/v1/dev/projects")).not.toContain("shared-project");
    expect(await listed(h, "/v1/dev/workspaces")).not.toContain("shared-project");
    expect(await listed(await setup(OTHER), "/v1/dev/workspaces")).not.toContain("shared-project");
  });

  it("refuses the channel access check for the placeholder company, another company, and a foreign team", async () => {
    const { checkProjectAccess } = await import("../../packages/broker/src/aws/developer-routes.js");
    const caller = { developerId: "d".repeat(64), slackUserId: "U0SHARED" };
    await expect(checkProjectAccess((await setup(IMPLICIT_COMPANY_ID)).deps, caller, "shared-project")).rejects.toThrow();
    await expect(checkProjectAccess((await setup(OTHER)).deps, caller, "shared-project")).rejects.toThrow();
    const foreignTeam = await setup(IMPLICIT_COMPANY_ID);
    foreignTeam.deps.workspace = { companyId: IMPLICIT_COMPANY_ID, teamId: "T0FOREIGN" };
    await expect(checkProjectAccess(foreignTeam.deps, caller, "shared-project")).rejects.toThrow();
  });
});
