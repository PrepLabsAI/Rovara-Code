// Review of the "nothing ran" rule (owner 2026-12-27): the two clocks that made it wrong (a person's head went back to pending on every other read; a push recorded late was called "nothing ran" within a minute), and what happens to a pull
// request that was stuck long before the rule existed.
import { describe, expect, it } from "vitest";
import type { ChangeRequestStatus, CodeHost } from "../../packages/contracts/src/index.js";
import { CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, plain, prepareMerge, trackPullRequest, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/index.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import type { FakeHostModel } from "@agentx/broker/fakes";
import { CLOCK, TASK_ID, githubShapedHost, mergeWorld, pressAsOwner } from "../support/merge-world.js";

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

// Kills: a later push timed from the workflow's record of the EARLIER push (tracking read the new head before the workflow recorded it): "no CI ran" seconds after the push, out of draft, and a person's press merged it.
describe("a second push read before the workflow records it", () => {
  it.each([[true, WAIT], [false, NO_CI_GRACE_MS]] as const)("workflow files %s: waits its own whole time, stays a draft and cannot be merged before", async (definesChecks, wait) => {
    const { w, pr, row } = await worldOf(definesChecks);
    const id = String(pr.number);
    const at = (head: string): MergeTrackingDependencies => ({ ...w.tracking, recordedHead: async () => head });
    await trackPullRequest(w.tracking, TASK_ID);
    let head = pr.head;
    let pushedAt = CLOCK;
    for (const [value, start] of [[2, CLOCK + 60_000], [3, CLOCK + 2 * 60 * 60_000]] as const) {
      pushedAt = start;
      w.now.value = start;
      await w.setWorkflow({ stage: "PULL_REQUEST", state: "RUNNING" });
      const next = pr.model.commit(pr.model.getChangeRequest(id).sourceBranch, { "src/a.ts": `export const a = ${String(value)};\n` });
      pr.model.setChecks(next, []);
      w.now.value = start + 1_000;
      await trackPullRequest(at(head), TASK_ID);
      const entry = (await w.task()).workflow.pullRequests![0]!;
      await w.setWorkflow({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequestUpdatedAt: new Date(start + 5_000).toISOString(), pullRequests: [{ ...entry, headSha: next }] });
      head = next;
      w.now.value = start + 6_000;
      await trackPullRequest(at(head), TASK_ID);
      expect(await row(), `push ${String(value)}`).toMatchObject({ headSha: next, ci: "pending", draft: true });
      expect(Date.parse(String((await row())["lastRovaraPushAt"]))).toBeGreaterThanOrEqual(start);
    }
    // Everything else a merge needs is there: an approval, and Rovara's own checks and reviews passed on this code.
    pr.model.addReview(id, { login: "priya", state: "APPROVED" });
    const digest = "c".repeat(64);
    await w.setWorkflow({ candidate: { digest, repositories: [] }, verification: { candidateDigest: digest, results: [], reviewOnly: true }, reviews: [] });
    w.now.value = pushedAt + wait - 1_000;
    await trackPullRequest(at(head), TASK_ID);
    expect(await row()).toMatchObject({ ci: "pending", draft: true });
    expect(pr.model.getChangeRequest(id).draft).toBe(true);
    const deps = { ...w.deps, requirePassingCi: true };
    const press = async () => pressAsOwner(deps, await prepareMerge(deps, { taskId: TASK_ID, requestId: w.requestId() }));
    await expect(press()).rejects.toThrow();
    expect(pr.model.getChangeRequest(id).state).not.toBe("merged");
    w.now.value = pushedAt + wait + 10_000;
    await trackPullRequest(at(head), TASK_ID);
    expect(await row()).toMatchObject({ ci: "none", draft: false });
  });
});

// Kills: a first read that takes a time of the TASK (when its first pull request opened, or its last recorded push) for a head it does not belong to: the wait was over at once.
describe("the first read of a pull request never takes another push's time", () => {
  const HOURS = 60 * 60_000;
  const digest = "c".repeat(64);
  const passed = { candidate: { digest, repositories: [] }, verification: { candidateDigest: digest, results: [], reviewOnly: true }, reviews: [] };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const opened = { ...recoveryRowKey(TASK_ID), entityType: "WORKFLOW_MERGE_RECOVERY", taskId: TASK_ID, kind: "tracking", createdAt: iso(CLOCK), updatedAt: iso(CLOCK), attempts: 0, nextAttemptAt: CLOCK };

  it.each([["nothing recorded", undefined], ["an older push recorded", CLOCK + HOURS]] as const)("a second repository's pull request opened two hours later waits its own time: %s", async (_name, recorded) => {
    const w = await mergeWorld({ codeHost: host(true), pullRequests: [{ repositoryId: "app", number: 1 }, { repositoryId: "web", number: 1 }] });
    await w.store.put({ item: plain(opened) });
    const [first, second] = [w.prs[0]!, w.prs[1]!];
    for (const pr of [first, second]) { pr.model.setChecks(pr.head, []); pr.model.getChangeRequest(String(pr.number)).draft = true; }
    const both = (await w.task()).workflow.pullRequests!;
    await w.setWorkflow({ stage: "PULL_REQUEST", state: "READY", pullRequests: [both[0]!], ...(recorded === undefined ? {} : { pullRequestUpdatedAt: iso(recorded) }) });
    w.now.value = CLOCK + 1_000;
    await trackPullRequest(w.tracking, TASK_ID);
    const openedAt = CLOCK + 2 * HOURS;
    await w.setWorkflow({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: both, ...passed });
    for (const at of [openedAt + 5_000, openedAt + WAIT - 1_000]) {
      w.now.value = at;
      await trackPullRequest(w.tracking, TASK_ID);
      expect(await w.trackingOf(second), iso(at)).toMatchObject({ ci: "pending", draft: true });
      expect(second.model.getChangeRequest(String(second.number)).draft).toBe(true);
    }
    const deps = { ...w.deps, requirePassingCi: true };
    await expect((async () => pressAsOwner(deps, await prepareMerge(deps, { taskId: TASK_ID, requestId: w.requestId(), orderOverride: true })))()).rejects.toThrow();
    expect(second.model.getChangeRequest(String(second.number)).state).not.toBe("merged");
    w.now.value = openedAt + WAIT + 10_000;
    await trackPullRequest(w.tracking, TASK_ID);
    expect(await w.trackingOf(second)).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
  });

  it("a first read that comes hours late, on a second push not recorded yet, waits from that read", async () => {
    const { w, pr, row } = await worldOf(true);
    await w.store.put({ item: plain(opened) });
    const id = String(pr.number);
    const pushedAt = CLOCK + 2 * HOURS;
    await w.setWorkflow({ stage: "PULL_REQUEST", state: "RUNNING" });
    const next = pr.model.commit(pr.model.getChangeRequest(id).sourceBranch, { "src/a.ts": "export const a = 9;\n" });
    pr.model.setChecks(next, []);
    w.now.value = pushedAt + 1_000;
    await trackPullRequest(w.tracking, TASK_ID);
    const entry = (await w.task()).workflow.pullRequests![0]!;
    await w.setWorkflow({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequestUpdatedAt: iso(pushedAt + 5_000), pullRequests: [{ ...entry, headSha: next }] });
    for (const at of [pushedAt + 6_000, pushedAt + WAIT - 1_000]) {
      w.now.value = at;
      await trackPullRequest({ ...w.tracking, recordedHead: async () => next }, TASK_ID);
      expect(await row(), iso(at)).toMatchObject({ headSha: next, ci: "pending", draft: true });
    }
    expect(pr.model.getChangeRequest(id).draft).toBe(true);
  });
});
