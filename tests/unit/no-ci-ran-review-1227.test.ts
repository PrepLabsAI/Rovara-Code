// Review of the "nothing ran" rule (owner 2026-12-27): the two clocks that made it wrong (a person's head went back to pending on every other read; a push recorded late was called "nothing ran" within a minute), and what happens to a pull
// request that was stuck long before the rule existed.
import { describe, expect, it } from "vitest";
import type { ChangeRequestStatus, CodeHost } from "../../packages/contracts/src/index.js";
import { CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, trackPullRequest, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/index.js";
import type { FakeHostModel } from "@agentx/broker/fakes";
import { CLOCK, TASK_ID, githubShapedHost, mergeWorld } from "../support/merge-world.js";

const WAIT = CI_REQUIRED_MISSING_AFTER_MS;
const host = (definesChecks: boolean) => (model: FakeHostModel): CodeHost => {
  const inner = githubShapedHost(model);
  return Object.create(inner, {
    changeRequestStatus: { value: async (...args: Parameters<CodeHost["changeRequestStatus"]>): Promise<ChangeRequestStatus> => ({ ...(await inner.changeRequestStatus(...args)), headDefinesChecks: definesChecks }) },
  }) as CodeHost;
};

async function worldOf(definesChecks: boolean) {
  const w = await mergeWorld({ codeHost: host(definesChecks) });
  const pr = w.prs[0]!;
  pr.model.setChecks(pr.head, []);
  pr.model.getChangeRequest(String(pr.number)).draft = true;
  const row = async () => (await w.trackingOf(pr))!;
  return { w, pr, row };
}

describe("a head a person pushed: a settled no-CI answer does not go back to pending", () => {
  it.each([[true, WAIT], [false, NO_CI_GRACE_MS]] as const)("workflow files %s: none on every later read, and Rovara never takes it out of draft", async (definesChecks, wait) => {
    const { w, pr, row } = await worldOf(definesChecks);
    // Nothing Rovara recorded pushing is on the head: it is a person's.
    await w.setWorkflow({ pullRequests: [{ ...(await w.task()).workflow.pullRequests![0]!, headSha: "e".repeat(40) }] });
    const tracking: MergeTrackingDependencies = { ...w.tracking, recordedHead: async () => "e".repeat(40) };
    await trackPullRequest(tracking, TASK_ID);
    expect(await row()).toMatchObject({ ci: "pending", headByRovara: false });
    w.now.value = CLOCK + wait;
    const seen: unknown[] = [];
    for (let read = 0; read < 5; read += 1) {
      await trackPullRequest(tracking, TASK_ID);
      seen.push([(await row())["ci"], (await row())["ciNoneReason"]]);
      w.now.value += NO_CI_GRACE_MS;
    }
    expect(seen).toEqual(Array.from({ length: 5 }, () => ["none", definesChecks ? "nothing_ran" : undefined]));
    expect(pr.model.getChangeRequest(String(pr.number)).draft).toBe(true);
  });
});

describe("a push first taken for a person's and then recorded as Rovara's", () => {
  it("waits fifteen minutes from when that head was first seen, never from Rovara's push of an earlier head", async () => {
    const { w, pr, row } = await worldOf(true);
    await trackPullRequest(w.tracking, TASK_ID);
    // Two hours on, a new head: at first no record says it is Rovara's.
    w.now.value = CLOCK + 2 * 60 * 60_000;
    const seenAt = w.now.value;
    const next = pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/a.ts": "export const a = 2;\n" });
    pr.model.setChecks(next, []);
    await trackPullRequest(w.tracking, TASK_ID);
    expect(await row()).toMatchObject({ headSha: next, ci: "pending", headByRovara: false });
    const mine: MergeTrackingDependencies = { ...w.tracking, recordedHead: async () => next };
    for (const minutes of [1, 6, 14]) {
      w.now.value = seenAt + minutes * 60_000;
      await trackPullRequest(mine, TASK_ID);
      expect(await row(), `${String(minutes)} minutes`).toMatchObject({ ci: "pending", headByRovara: true, draft: true });
    }
    w.now.value = seenAt + WAIT;
    await trackPullRequest(mine, TASK_ID);
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
  });
});

describe("a draft that was already stuck on pending when this rule arrived", () => {
  const DAYS = 24 * 60 * 60_000;
  async function stuck(over: Partial<MergeTrackingDependencies> = {}) {
    const made = await worldOf(true);
    await trackPullRequest(made.w.tracking, TASK_ID);
    expect(await made.row()).toMatchObject({ ci: "pending", draft: true });
    made.w.now.value = CLOCK + 14 * DAYS;
    const pass = () => trackPullRequest({ ...made.w.tracking, ...over }, TASK_ID);
    const ready = () => made.w.milestones.written.filter((entry) => entry.kind === "pr_ready").length;
    return { ...made, pass, ready };
  }
  it("leaves draft on the first read after it, and is said once", async () => {
    const { w, pr, row, pass, ready } = await stuck();
    for (let read = 0; read < 3; read += 1) {
      await pass();
      expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran", draft: false });
      w.now.value += NO_CI_GRACE_MS;
    }
    expect(pr.model.getChangeRequest(String(pr.number)).draft).toBe(false);
    expect(ready()).toBe(1);
  });
  it("stays a draft where the autonomy is 'suggest', with nothing said", async () => {
    const { pr, row, pass, ready } = await stuck({ autonomy: () => "suggest" });
    await pass();
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran", draft: true, readyHold: { reason: "autonomy_suggest" } });
    expect(pr.model.getChangeRequest(String(pr.number)).draft).toBe(true);
    expect(ready()).toBe(0);
  });
});
