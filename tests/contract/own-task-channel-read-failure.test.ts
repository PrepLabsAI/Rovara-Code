// MEMBERSHIP-READ-FAILS-SAFE: the task's OWN person on an OLD-ENGINE task (no engine stamp) holds it through the start's own test, which also admits fresh bound-channel membership
// (`taskReaderPerson` with `ownTask`, then `checkProjectAccess`). A membership read that FAILS anywhere on that path is the retryable 503 (membership-read.ts), never "not your task":
// the person is either held (as before the failure) or told to try again, whichever of the path's reads fails.
import { describe, expect, it } from "vitest";
import { developerTaskRouteDependencies, type DeveloperCaller } from "../../packages/broker/src/aws/developer-routes.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { companyRouteHarness, PERSON, TASK } from "../support/company-route-harness.js";
import { TEST_COMPANY } from "../support/slack-broker.js";

const caller: DeveloperCaller = { developerId: PERSON, sessionId: "session", amr: "slack", name: "Test Person", slackUserId: "U0SHARED" };

describe("an old-engine task's own person, held by the bound channel (no grant), when one membership read fails", () => {
  it("is held, or told the retryable 503 for the failed read: never 'not your task' (mayStart false)", async () => {
    const h = companyRouteHarness();
    // #1650: the project, the task and the channel binding are a named company's (its own partition).
    h.project(TEST_COMPANY, "channel"); h.task(TASK, TEST_COMPANY);
    h.db.set({ pk: `ORG#${TEST_COMPANY}#SLACK_BINDING#T0SHARED`, sk: "CHANNEL#C0SHARED", teamId: "T0SHARED", channelId: "C0SHARED", projectName: "shared-project", updatedAt: "2026-11-14T12:00:00.000Z" });
    // The company's Slack workspace (its team, T0SHARED, bound to it), so the channel of its own Slack partition can be checked.
    h.deps.workspaces = { requireCompany: async () => TEST_COMPANY };
    h.db.set({ pk: `ORG#${TEST_COMPANY}#SLACK_WORKSPACES`, sk: "TEAM#T0SHARED", entityType: "COMPANY_SLACK_WORKSPACE_VIEW", companyId: TEST_COMPANY, teamId: "T0SHARED", boundAt: "2026-11-14T12:00:00.000Z", boundBy: "operator" });
    // The harness stamps every task as the core's (D1-2); this path is the unstamped task's, so the stamp is taken off.
    h.db.delete(coreTaskMarkKey(TASK).pk, coreTaskMarkKey(TASK).sk);
    const state = { count: 0, failAt: 0 };
    h.deps.companies = { companyOf: async () => { state.count += 1; if (state.count === state.failAt) throw new Error("the store failed"); return TEST_COMPANY; } };
    const ask = () => developerTaskRouteDependencies(h.deps, caller).taskReaderPerson!(PERSON, "shared-project", TEST_COMPANY, { ownTask: true, taskId: TASK });
    // Control: with every read working, the channel holds the old-engine task's own person.
    expect(await ask()).toMatchObject({ projectMember: false, mayStart: true });
    const reads = state.count;
    expect(reads, "the path reads membership more than once, so a later read can fail on its own").toBeGreaterThan(1);
    const answers: string[] = [];
    for (let failAt = 1; failAt <= reads; failAt += 1) {
      state.count = 0; state.failAt = failAt;
      const answer = await ask().then((value) => `held:${String(value?.mayStart)}`, (error: { code?: string }) => `error:${String(error.code)}`);
      if (answer !== "held:true" && answer !== "error:RUNTIME_UNAVAILABLE") answers.push(`read #${String(failAt)} of ${String(reads)} failed -> ${answer}`);
    }
    expect(answers).toEqual([]);
  });
});
