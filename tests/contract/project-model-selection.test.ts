// #1650: the Slack service's project model routes (`/v1/service/project/models`, `/v1/service/project/model`) and the old engine's workspace tasks that carried the selection
// find the channel's project by name alone, which no company holds, so they refuse; #1662 deletes them. The definition's model rules stay.
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { ProjectDefinitionSchema } from "../../packages/contracts/src/project-node.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { createBroker, loadSlackBroker, seedCompanyProject, serviceCall, SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const user = "U0123456789";
const models = {
  default: { provider: "amazon-bedrock", modelId: "default-model", label: "Balanced" },
  approved: [
    { provider: "amazon-bedrock", modelId: "default-model", label: "Balanced" },
    { provider: "amazon-bedrock", modelId: "fast-model", label: "Fast" },
  ],
};

beforeAll(loadSlackBroker);

describe("project worker model selection", () => {
  it("requires a unique approved default and labels", () => {
    const base = {
      name: "payments", revision: 1,
      repositories: [{ name: "demo", url: "https://github.com/example/demo", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [], readiness: [], orchestratorInstructions: "Delegate.",
    };
    expect(ProjectDefinitionSchema.safeParse({ ...base, models }).success).toBe(true);
    expect(ProjectDefinitionSchema.safeParse({ ...base, models: { ...models, default: { provider: "x", modelId: "missing" } } }).success).toBe(false);
    expect(ProjectDefinitionSchema.safeParse({ ...base, models: { ...models, approved: [...models.approved, { provider: "x", modelId: "x", label: "FAST" }] } }).success).toBe(false);
  });

  it("refuses the Slack service's project model list and selection with no company, and stores no selection", async () => {
    // #1650: the team is its company's and the channel's binding is in the company's partition, so the thread caller passes the Slack company check (a team with no company
    // is refused before either route, with the web sign-in notice). The list then meets its name-only project lookup; a selection from Slack is refused outright, since a
    // company's project model is chosen on the website.
    const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { handler, db } = createBroker({ extra: { workspaces, companies } });
    seedCompanyProject(db, { models });
    expect(await serviceCall(handler, thread, user, "GET", "/v1/service/project/models")).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN", message: NO_COMPANY_REFUSED } } });
    const selected = await serviceCall(handler, thread, user, "PUT", "/v1/service/project/model", { provider: "amazon-bedrock", modelId: "fast-model" });
    expect(selected).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE } } });
    expect(db.find((item) => item.entityType === "PROJECT_MODEL_SELECTION")).toEqual([]);
  });
});
