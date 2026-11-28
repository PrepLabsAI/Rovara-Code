// #1650: the old engine's hosted Slack routes (thread workspaces, their GitHub MCP and connector routes, closure, tasks and pull requests) found the channel's project
// by name alone, which no company holds, so they refuse now (tests/contract/slack-lazy-workspace.test.ts, github-mcp-broker.test.ts, generic-connector-routes.test.ts);
// #1662 deletes them. What stays here: the retired schedules, the orchestrator identity checks, and the name-only admin channel binding routes' refusal.
import { randomUUID } from "node:crypto";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { isAssumedRoleOf } from "../../packages/broker/src/aws/lambda.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import {
  SLACK_CHANNEL, SLACK_TEAM, TEST_COMPANY, account, call, createBroker, ensureWorkspace, loadSlackBroker, orchestratorPrincipal, orchestratorRoleArn, seedCompanyProject,
} from "../support/slack-broker.js";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";

const team = SLACK_TEAM;
const threadOne = `${team}/${SLACK_CHANNEL}/1695500000.000001`;
const pratik = "U0123456789";

// Loading the broker takes ~4 s on a Mac but went past the default 10 s hook budget on CI's 2-vCPU runners (batch 8, rovaracli 44011631599; DEFERRED-CHECKS 0517-REPIN-WEB-DIST-FOR-INFRA-TESTS).
beforeAll(async () => {
  await loadSlackBroker();
}, 60_000);

const admin = { subject: "admin-subject", admin: true };

describe("the retired workflow engine's schedules (D1)", () => {
  it("are gone from the control plane: no schedule or role for the merge recovery, dispatch recovery or webhook recovery events", () => {
    const template = Template.fromStack(new ControlPlaneStack(new App(), "RetiredSchedulesControlPlane"));
    const schedules = Object.values(template.findResources("AWS::Scheduler::Schedule") as Record<string, { Properties: Record<string, unknown> }>).map((resource) => JSON.stringify(resource.Properties.Target ?? {}));
    for (const source of ["agentx.workflow-merge-recovery", "agentx.github-webhook-recovery", "agentx.workflow-dispatch-recovery"]) {
      expect(schedules.some((target) => target.includes(source))).toBe(false);
    }
  });
});

describe("Slack service identity", () => {
  it("matches only an assumed session of the configured orchestrator role", () => {
    expect(isAssumedRoleOf(orchestratorPrincipal, orchestratorRoleArn)).toBe(true);
    expect(isAssumedRoleOf(orchestratorPrincipal, `arn:aws:iam::${account}:role/service/AgentXSlackOrchestrator-TaskRole`)).toBe(true);
    expect(isAssumedRoleOf(orchestratorPrincipal, `arn:aws:iam::999988887777:role/AgentXSlackOrchestrator-TaskRole`)).toBe(false);
    expect(isAssumedRoleOf(orchestratorPrincipal, `arn:aws:iam::${account}:role/OtherRole`)).toBe(false);
    expect(isAssumedRoleOf(`arn:aws:iam::${account}:user/AgentXSlackOrchestrator-TaskRole`, orchestratorRoleArn)).toBe(false);
  });

  it("rejects callers other than the orchestrator, malformed thread headers, and unbound channels", async () => {
    const { db, handler } = createBroker();
    seedCompanyProject(db);
    const path = "/v1/service/threads/workspace";
    const body = { requestId: randomUUID() };
    expect((await call(handler, { method: "POST", path, body, service: { thread: threadOne, slackUser: pratik } })).status).toBe(403);
    expect((await call(handler, {
      method: "POST",
      path,
      body,
      service: { principal: `arn:aws:sts::${account}:assumed-role/OtherRole/session`, thread: threadOne, slackUser: pratik },
    })).status).toBe(403);
    expect((await call(handler, { method: "POST", path, body, service: { principal: orchestratorPrincipal, thread: "not-a-thread", slackUser: pratik } })).status).toBe(400);
    expect((await call(handler, { method: "POST", path, body, service: { principal: orchestratorPrincipal, thread: threadOne, slackUser: "B0123456789" } })).status).toBe(400);
    const unbound = await ensureWorkspace(handler, `${team}/C0999999999/1695500000.000001`, pratik);
    expect(unbound.status).toBe(403);

    const { handler: disabled } = createBroker({ slack: false });
    expect((await ensureWorkspace(disabled, threadOne, pratik)).status).toBe(404);
  });
});

describe("Slack channel bindings (#1650)", () => {
  it("refuses the name-only admin bind and unbind routes, still refuses a non-administrator, and leaves the company's binding alone", async () => {
    const { db, handler } = createBroker();
    seedCompanyProject(db);
    const companyBinding = structuredClone(db.get(`ORG#${TEST_COMPANY}#SLACK_BINDING#${team}`, `CHANNEL#${SLACK_CHANNEL}`));
    expect(companyBinding).toMatchObject({ projectName: "payments" });

    // An install-level binding the old routes read, so the unbind reaches its administrator check.
    const legacy = { pk: `SLACK_BINDING#${team}`, sk: `CHANNEL#${SLACK_CHANNEL}`, entityType: "SLACK_BINDING", channelId: SLACK_CHANNEL, teamId: team, projectName: "payments", updatedBy: "operator", updatedAt: "2026-11-28T12:00:00.000Z" };
    db.set(legacy);

    const denied = await call(handler, { method: "PUT", path: `/v1/admin/slack/bindings/${team}/C0222222222`, user: { subject: "developer" }, body: { projectName: "payments" } });
    expect(denied.status).toBe(403);
    for (const answer of [
      await call(handler, { method: "PUT", path: `/v1/admin/slack/bindings/${team}/C0222222222`, user: admin, body: { projectName: "payments" } }),
      await call(handler, { method: "DELETE", path: `/v1/admin/slack/bindings/${team}/${SLACK_CHANNEL}`, user: admin }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    }
    expect(db.get(`SLACK_BINDING#${team}`, "CHANNEL#C0222222222")).toBeUndefined();
    expect(db.get(legacy.pk, legacy.sk)).toEqual(legacy);
    expect(db.get(`ORG#${TEST_COMPANY}#SLACK_BINDING#${team}`, `CHANNEL#${SLACK_CHANNEL}`)).toEqual(companyBinding);
  });
});
