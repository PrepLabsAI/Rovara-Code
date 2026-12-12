// G1204-108: a task's activity said "Pull request opened" and then "Pull request: <address>" for the one pull request (its moment and its links are two log entries of the same milestone). The timeline says it once, however
// many times the milestone is heard (a retried delivery, a resumed one), and a genuinely new pull request has its own line.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, type CodeMilestone } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";
import { taskLogMilestoneHandler } from "../../../packages/broker/src/core/task-log/index.js";
import { taskKey } from "../../../packages/broker/src/core/task-flow/keys.js";
import { coreTimeline } from "../../../packages/broker/src/aws/core-task-rule-routes.js";

const COMPANY = IMPLICIT_COMPANY_ID;
const TASK = "11111111-1111-4111-8111-111111111111";
const pr = (number: number) => ({ repository: "demo", number, url: `https://github.com/example/demo/pull/${String(number)}` });
const milestone = (at: string, number: number, over: Partial<CodeMilestone> = {}): CodeMilestone => ({ kind: "pr_ready", orgId: COMPANY, taskId: TASK, at, text: "ready", pullRequests: [pr(number)], ...over });

async function setup() {
  const store = new MemoryDocumentStore({ indexes: [] });
  await store.put({ item: { ...taskKey(TASK), orgId: COMPANY, companyId: COMPANY, project: "payments", title: "T" } });
  return { store, handler: taskLogMilestoneHandler({ store }) };
}
const lines = async (store: MemoryDocumentStore) => (await coreTimeline(store, COMPANY, { taskId: TASK } as never, 50)).map((event) => event.text);

describe("the pull request on a task's activity", () => {
  it("is one line for one pull request, also after a retried or resumed delivery", async () => {
    const { store, handler } = await setup();
    await handler.on(milestone("2026-12-04T15:10:00.000Z", 13));
    // The retry hears it again, and a resumed delivery hears it later with another time.
    await handler.on(milestone("2026-12-04T15:10:00.000Z", 13));
    await handler.on(milestone("2026-12-04T15:12:30.000Z", 13));
    expect(await lines(store)).toEqual(["Pull request ready for review: https://github.com/example/demo/pull/13"]);
  });

  it("keeps a line for a pull request that is really new", async () => {
    const { store, handler } = await setup();
    await handler.on(milestone("2026-12-04T15:10:00.000Z", 13));
    await handler.on(milestone("2026-12-04T15:20:00.000Z", 14));
    expect(await lines(store)).toEqual(["Pull request ready for review: https://github.com/example/demo/pull/13", "Pull request ready for review: https://github.com/example/demo/pull/14"]);
  });

  it("says a link once even when two sets of pull requests name it, and still says the moment when no link is safe to show", async () => {
    const { store, handler } = await setup();
    await handler.on(milestone("2026-12-04T15:10:00.000Z", 13));
    await handler.on(milestone("2026-12-04T15:11:00.000Z", 13, { pullRequests: [pr(13), pr(15)] }));
    await handler.on(milestone("2026-12-04T15:30:00.000Z", 16, { pullRequests: [{ repository: "demo", number: 16, url: "http://insecure.example/16" }] }));
    const said = await lines(store);
    expect(said.filter((text) => text.includes("/pull/13"))).toHaveLength(1);
    expect(said).toContain("Pull request ready for review: https://github.com/example/demo/pull/15");
    expect(said.at(-1)).toBe("Pull request ready for review");
  });
});
