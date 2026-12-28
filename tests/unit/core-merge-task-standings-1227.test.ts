// Review of the 2026-12-27 tracking lane (item 6): a task with several pull requests stores each one's standing in the middle of the pass, from the tracking items as they stood THEN, so the pull request read first
// was judged from the others' items of the pass before ("Review needed: something else holds this pull request" until the next pass). It is never stated again from the items it read earlier in the pass (that used
// the CI read at the start of its turn: a CI that failed meanwhile was stored as Ready). When a later pull request changed, the task is read again by the next pass, which reads everything fresh: also for a pass cut
// midway and resumed at `trackingCursor`. Two pull requests that settle are not read again for it.
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, type ProofSummary } from "../../packages/contracts/src/index.js";
import { readMergeTracking, readTaskStandings, readyToMerge, trackTask, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/index.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { CLOCK, ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

const PROVEN: ProofSummary = { ...EMPTY_PROOF, level: "proven", requirements: [{ id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] }], checks: [] };
const PASS = { conclusion: "success" as const, state: "completed" as const, required: false, url: "" };
const FAIL = { ...PASS, conclusion: "failure" as const };
const PENDING = { state: "pending" as const, required: false, url: "" };
const MIN = 60_000;

async function pullRequests(repositories: readonly string[]) {
  const w = await mergeWorld({ pullRequests: repositories.map((repositoryId) => ({ repositoryId, number: 1 })) });
  await w.store.put({ item: { ...recoveryRowKey(TASK_ID), entityType: "RECOVERY" } });
  // The facts the card's own readers give: the task is ready when every pull request of it reads ready by the stored items.
  const tracking: MergeTrackingDependencies = {
    ...w.tracking, summaryCheck: { enabled: () => true },
    standingFacts: async (task) => {
      const items = await readMergeTracking(w.store, task.taskId, ORG);
      return { proof: { kind: "summary", summary: PROVEN }, pullRequestsReady: items.length === repositories.length && items.every((item) => item.state === "open" && readyToMerge(item, "passed")), growthOwed: false, noCi: false };
    },
  };
  const checks = (index: number, ...rows: Array<typeof PASS | typeof FAIL | typeof PENDING>) => w.prs[index]!.model.setChecks(w.prs[index]!.head, rows.map((row, at) => ({ ...row, name: `unit${String(at)}`, runId: String(100 + at) })));
  const pass = async (deps: MergeTrackingDependencies = tracking) => (await trackTask(deps, TASK_ID)).result;
  const standings = async () => (await readTaskStandings(w.store, ORG, TASK_ID)).standings;
  const row = async () => (await w.store.get(recoveryRowKey(TASK_ID)))!;
  return { w, tracking, checks, pass, standings, row };
}

describe("the standings of a task with several pull requests", () => {
  it("a pull request whose CI failed after it was read is never stored Ready because a later one became ready (the CI read at the start of its turn is not used again)", async () => {
    const { w, tracking, checks, pass, standings } = await pullRequests(["app", "web"]);
    checks(0, PASS);
    checks(1, FAIL);
    expect(await pass()).toBe("changed");
    expect((await standings()).some((entry) => entry.standing.ready)).toBe(false);
    // The second one's CI is fixed, and the first one's fails while the second is read (after the first was read, before the pass ends).
    checks(1, PASS);
    const web = (await tracking.repository("web", 1, "web", ORG))!;
    const status = web.codeHost.changeRequestStatus.bind(web.codeHost);
    web.codeHost.changeRequestStatus = async (...args) => { checks(0, FAIL); return status(...args); };
    w.now.value = CLOCK + 6 * MIN;
    await pass();
    // The first pull request's CI failed after its turn read it: it is never stored Ready for the CI of that read.
    expect((await standings()).find((entry) => entry.repositoryId === "app")?.standing.ready, "stored Ready from a CI read that is no longer true").toBe(false);
    // The next pass reads it fresh: the task is not ready.
    w.now.value += MIN;
    await pass();
    expect((await standings()).some((entry) => entry.standing.ready)).toBe(false);
  });

  it("a later pull request that changed has the task read again in one poll, and the next pass states every standing from the same fresh items; two that settled are not read again", async () => {
    const { w, checks, pass, standings, row } = await pullRequests(["app", "web"]);
    checks(0, PASS);
    checks(1, FAIL);
    await pass();
    checks(1, PASS);
    w.now.value = CLOCK + 6 * MIN;
    // The second pull request changed in this pass: the task says so (the sweep reads it again after one poll, reading both from the start).
    expect(await pass()).toBe("changed");
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
    const read = await standings();
    expect(read.length).toBe(2);
    expect(read.every((entry) => entry.standing.ready)).toBe(true);
    // Settled: nothing is queued again for it.
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
    expect((await row())["trackingChanged"]).toBeUndefined();
  });

  it("a pass cut midway and resumed does not forget that a pull request before the cursor was left stated from old items: the resumed pass says changed, the next one reads everything from the start", async () => {
    const { w, checks, pass, standings, row } = await pullRequests(["app", "docs", "lib"]);
    for (const index of [0, 1, 2]) checks(index, PASS);
    checks(1, FAIL);
    await pass();
    // The second one's CI is fixed. The job's allowance runs out when the third is read: the cursor stays on the third.
    checks(1, PASS);
    w.now.value = CLOCK + 6 * MIN;
    const get = w.store.get.bind(w.store);
    let cut = false;
    w.store.get = async (key) => { if (!cut && key.sk.startsWith("MERGE_TRACKING#") && key.sk.includes("lib")) { cut = true; throw new PassBudgetExhausted(); } return await get(key); };
    await expect(pass()).rejects.toThrow();
    expect(cut).toBe(true);
    expect((await row())["trackingCursor"]).toBe(2);
    // The resumed pass reads only the third, which did not change: it still says the task changed (the first two were stated before the second became ready).
    w.now.value += MIN;
    expect(await pass()).toBe("changed");
    expect((await row())["trackingCursor"] ?? 0).toBe(0);
    expect((await row())["trackingChanged"]).toBeUndefined();
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
    expect((await standings()).every((entry) => entry.standing.ready)).toBe(true);
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
  });

  it("the same when the job's own allowance ends the pass between two pull requests (its progress says cut), and a cut after nothing changed carries nothing", async () => {
    const { w, tracking, checks, pass, row } = await pullRequests(["app", "docs"]);
    checks(0, PASS);
    checks(1, PASS);
    await pass();
    const cutAfter = (turns: number): MergeTrackingDependencies => {
      let calls = 0;
      // The pass asks before and after each pull request; the job's cap is spent once `turns` of them are done.
      return { ...tracking, jobProgress: () => ({ commits: 0, cut: ++calls >= turns * 2 }) };
    };
    // Nothing changed before the cut: the resumed pass has nothing to carry.
    w.now.value = CLOCK + 6 * MIN;
    expect(await pass(cutAfter(2))).toBe("unchanged");
    expect((await row())["trackingCursor"]).toBe(1);
    expect((await row())["trackingChanged"]).toBeUndefined();
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
    expect((await row())["trackingCursor"] ?? 0).toBe(0);
    // The first pull request changed, and the pass is cut after it: the row says so until a pass finishes the task.
    checks(0, PASS, PENDING);
    w.now.value += MIN;
    expect(await pass(cutAfter(2))).toBe("changed");
    expect((await row())["trackingChanged"]).toBe(true);
    w.now.value += MIN;
    expect(await pass()).toBe("changed");
    expect((await row())["trackingChanged"]).toBeUndefined();
    w.now.value += MIN;
    expect(await pass()).toBe("unchanged");
  });

  it("a pass cut on the first pull request carries nothing (the next pass starts from it anyway)", async () => {
    const { w, tracking, checks, pass, row } = await pullRequests(["app", "docs"]);
    checks(0, PASS);
    checks(1, PASS);
    await pass();
    checks(0, PASS, PENDING);
    w.now.value = CLOCK + 6 * MIN;
    let calls = 0;
    await pass({ ...tracking, jobProgress: () => ({ commits: 0, cut: ++calls >= 2 }) });
    expect((await row())["trackingCursor"] ?? 0).toBe(0);
    expect((await row())["trackingChanged"]).toBeUndefined();
  });
});
