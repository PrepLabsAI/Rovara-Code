// Spec 051 Task 5 (FR-008, D-2, D-7/P-2): a remaining regression opens a draft pull request with a checks section, the
// workspace keeps its latest task report, and with nothing to report the pull request is exactly as before.
// #1650: those checks rode the old engine's Slack thread workspaces, whose task and pull-request routes find the project by name alone, which no company holds, so
// they refuse (and the thread routes no longer make such a workspace: tests/contract/slack-lazy-workspace.test.ts); #1662 deletes them. What stays here: the
// pull-request route's refusal, and the reply's words.
import { randomUUID } from "node:crypto";
import { AGENTX_PREAMBLE_VERSION, SLACK_THREAD_OWNER_ISSUER, agentxPreambleSha256, checksReplyPrefix, type CheckEntry, type CheckReport } from "@agentx/contracts";
import { beforeAll, describe, expect, it, type vi } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { SLACK_CHANNEL, SLACK_TEAM, createBroker, loadSlackBroker, seedCompanyProject, serviceCall } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const threadTs = "1695500000.000002";
const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/${threadTs}`;
const user = "U0123456789";
const at = "2026-11-28T12:00:00.000Z";

const entry = (overrides: Partial<CheckEntry> = {}): CheckEntry => ({
  id: "readiness:0", label: "npm test (in repo/demo)", source: "project", before: "passed", after: "passed", class: "passing",
  output: "ok", durationMs: 5, ...overrides,
});
const report = (overrides: Partial<CheckReport> = {}): CheckReport => ({
  status: "verified", source: "project", preambleVersion: AGENTX_PREAMBLE_VERSION, preambleSha256: agentxPreambleSha256(),
  checks: [entry()], extraTry: "not_needed", agentClaim: "success", ...overrides,
});

// The first import of the broker module transforms its whole dependency graph (the AWS SDK clients included), which
// can pass vitest's 10 s hook default when many files load at once. The fixtures themselves are in-memory and fast.
beforeAll(loadSlackBroker, 60_000);

describe("the old engine's pull-request route (#1650)", () => {
  it("refuses a thread workspace's pull request with no company, and opens nothing", async () => {
    // #1650: the team is its company's, so the thread caller passes the Slack company check and the refusal is the route's own project lookup (a team with no company is
    // refused earlier, with the web sign-in notice). The company's channel binding is seedCompanyProject's; an old-engine workspace of the thread names its project alone.
    const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { handler, db, brokerInput } = createBroker({ extra: { workspaces, companies } });
    seedCompanyProject(db);
    const workspaceId = randomUUID();
    const ownerKey = ownerKeyForSubject(SLACK_THREAD_OWNER_ISSUER, thread);
    db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey, projectName: "payments", projectRevision: 1,
      deploymentMode: "ec2-ebs", rootPath: "/mnt/workspace", status: "READY", fence: 1, createdAt: at, updatedAt: at });
    const before = structuredClone([...db.items]);
    const answer = await serviceCall(handler, thread, user, "POST", `/v1/service/workspaces/${workspaceId}/pull-requests`, {
      requestId: randomUUID(), repository: "demo", title: "Fix the bug",
    });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    expect([...db.items]).toEqual(before);
    expect(brokerInput.githubPullRequests.reconcilePullRequest as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });
});

describe("standing failures across tasks (spec 051 Ruling Y)", () => {
  const agentReport = (checks: CheckEntry[], overrides: Partial<CheckReport> = {}): CheckReport => report({ source: "agent_commands", checks, ...overrides });

  it("does not say Checks passed in the reply for a task that ran no tests (C-1a)", () => {
    expect(checksReplyPrefix([agentReport([], { status: "not_verified", notVerifiedReason: "no_checks", source: "none" })])).not.toContain("Checks passed");
  });
});
