// #1650: the Slack orchestrator's workspace connector routes (`/v1/service/workspaces/{id}/connectors/{name}`) find the workspace's project by name alone, which no
// company holds, so discovery and calls refuse before any credential read or vendor connection; #1662 deletes these routes. The thread workspace routes that created
// these workspaces refuse too (tests/contract/slack-lazy-workspace.test.ts).
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { githubConnectorType, type ConnectorType } from "../../packages/broker/src/aws/connector-types.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { SLACK_CHANNEL, SLACK_TEAM, call, createBroker, loadSlackBroker, orchestratorPrincipal, seedCompanyProject } from "../support/slack-broker.js";
import { trackerConnectorType } from "../support/tracker-connector.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const service = { principal: orchestratorPrincipal, thread, slackUser: "U0123456789" };

beforeAll(async () => {
  await loadSlackBroker();
});

describe("Slack orchestrator workspace connector routes (#1650)", () => {
  it("refuses discovery and calls with no company, and connects to nothing", async () => {
    const connect = vi.fn();
    const tracker: ConnectorType = { type: "tracker", resolve: (config, project, context) => trackerConnectorType.resolve(config, project, { ...context, connect: connect as never }) };
    const secrets = { read: vi.fn(async () => JSON.stringify({ apiKey: "tracker-api-key-value" })) };
    const githubConnect = vi.fn();
    const fake = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { db, handler } = createBroker({
      githubMcp: { credentials: vi.fn(), connect: githubConnect },
      connectorTypes: { github: githubConnectorType, tracker },
      connectorCredentials: { secrets, githubApp: { ref: "github-app", secretName: "agentx/connectors/github-app" } },
      // #1650: the team is its company's (every Slack caller is a company member now, or refused before any route runs), so the refusal is the project lookup's.
      extra: { workspaces: fake.workspaces, companies: fake.companies },
    });
    seedCompanyProject(db);
    const at = "2026-11-28T12:00:00.000Z";
    const workspaceId = randomUUID();
    db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: ownerKeyForSubject("slack-thread", thread), deploymentMode: "ec2-ebs",
      projectName: "payments", projectRevision: 1, rootPath: "/mnt/workspace", status: "READY", fence: 1, createdAt: at, updatedAt: at });
    const path = `/v1/service/workspaces/${workspaceId}/connectors/tracker`;
    for (const answer of [
      await call(handler, { method: "GET", path: `${path}/tools`, service }),
      await call(handler, { method: "POST", path: `${path}/call`, service, body: { requestId: randomUUID(), scope: "payments", tool: "list_items", schemaHash: "a".repeat(64), arguments: {} } }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    }
    expect(connect).not.toHaveBeenCalled();
    expect(githubConnect).not.toHaveBeenCalled();
    expect(secrets.read).not.toHaveBeenCalled();
  });
});
