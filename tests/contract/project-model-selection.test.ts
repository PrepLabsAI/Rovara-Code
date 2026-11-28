// #1650: the Slack service's project model routes (`/v1/service/project/models`, `/v1/service/project/model`) and the old engine's workspace tasks that carried the selection
// find the channel's project by name alone, which no company holds, so they refuse; #1662 deletes them. The definition's model rules stay.
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { ProjectDefinitionSchema } from "../../packages/contracts/src/project-node.js";
import { createBroker, loadSlackBroker, seedCompanyProject, serviceCall, SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";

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
    const { handler, db } = createBroker();
    seedCompanyProject(db, { models });
    // The install's unscoped channel binding the old routes read, so the refusal is the project lookup's.
    db.set({ pk: `SLACK_BINDING#${SLACK_TEAM}`, sk: `CHANNEL#${SLACK_CHANNEL}`, entityType: "SLACK_BINDING", channelId: SLACK_CHANNEL, teamId: SLACK_TEAM,
      projectName: "payments", updatedBy: "operator", updatedAt: "2026-11-28T12:00:00.000Z" });
    for (const answer of [
      await serviceCall(handler, thread, user, "GET", "/v1/service/project/models"),
      await serviceCall(handler, thread, user, "PUT", "/v1/service/project/model", { provider: "amazon-bedrock", modelId: "fast-model" }),
    ]) {
      expect(answer).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN", message: NO_COMPANY_REFUSED } } });
    }
    expect(db.find((item) => item.entityType === "PROJECT_MODEL_SELECTION")).toEqual([]);
  });
});
