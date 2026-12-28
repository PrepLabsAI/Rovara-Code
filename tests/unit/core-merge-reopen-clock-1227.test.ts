// Follow-up (2026-12-27): a pull request closed and opened again on the SAME head kept the CI wait of its first life. Rovara's heads count the wait from `lastRovaraPushAt`, a person's from `ciMissingSince`: both were
// carried over, so a reopened pull request whose checks had not started yet could read "No CI ran" at once, when the wait for them (fifteen minutes) was over long ago. Reopening restarts those waits (the answer can only come
// later, never earlier). A head that had settled "no CI" before it closed starts the wait over too (review of the lane, 2026-12-27: reopening is a common way to start CI that never ran): it is never ready or mergeable as
// "no CI" until a whole wait after the reopening has passed with nothing reported.
import { describe, expect, it } from "vitest";
import type { ChangeRequestStatus, CodeHost } from "@agentx/contracts";
import type { MergeTrackingItem } from "@agentx/contracts";
import { afterReopening, CI_REQUIRED_MISSING_AFTER_MS, readyToMerge, trackPullRequest, trackTask, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/index.js";
import type { FakeHostModel } from "@agentx/broker/fakes";
import { CLOCK, TASK_ID, githubShapedHost, mergeWorld } from "../support/merge-world.js";

const WAIT = CI_REQUIRED_MISSING_AFTER_MS;
const MIN = 60_000;
const PERSON_HEAD = "e".repeat(40);

function hostWithWorkflowFiles(): (model: FakeHostModel) => CodeHost {
  return (model) => {
    const host = githubShapedHost(model);
    return Object.create(host, {
      changeRequestStatus: { value: async (...args: Parameters<CodeHost["changeRequestStatus"]>): Promise<ChangeRequestStatus> => ({ ...(await host.changeRequestStatus(...args)), headDefinesChecks: true }) },
    }) as CodeHost;
  };
}

async function world(options: { person?: boolean } = {}) {
  const w = await mergeWorld({ codeHost: hostWithWorkflowFiles() });
  const pr = w.prs[0]!;
  pr.model.setChecks(pr.head, []);
  pr.model.getChangeRequest(String(pr.number)).draft = true;
  let tracking: MergeTrackingDependencies = w.tracking;
  if (options.person === true) {
    // A head the task's record does not hold as Rovara's: someone pushed it.
    const stored = await w.task();
    await w.setWorkflow({ pullRequests: (stored.workflow.pullRequests ?? []).map((entry) => ({ ...entry, headSha: PERSON_HEAD })) });
    tracking = { ...w.tracking, recordedHead: async () => PERSON_HEAD };
  }
  const pass = () => trackPullRequest(tracking, TASK_ID);
  const trackingDeps = () => tracking;
  const row = async () => (await w.trackingOf(pr))!;
  const setState = (state: "open" | "closed") => { pr.model.update(String(pr.number), { state }); };
  return { w, pr, pass, row, setState, tracking: trackingDeps };
}

describe.each([["Rovara's own head", false], ["a head a person pushed", true]] as const)("a pull request closed and opened again on the same head (%s)", (_name, person) => {
  it("counts the wait for its checks from the reopening, not from its first life", async () => {
    const { w, pass, row, setState } = await world({ person });
    await pass();
    expect(await row()).toMatchObject({ ci: "pending", headByRovara: !person });
    w.now.value = CLOCK + 1 * MIN;
    setState("closed");
    await pass();
    expect(await row()).toMatchObject({ state: "closed" });
    // An hour later it is opened again: the wait of its first life is long over, and is not the wait of this one.
    const reopenedAt = CLOCK + 60 * MIN;
    w.now.value = reopenedAt;
    setState("open");
    await pass();
    const reopened = await row();
    expect(reopened).toMatchObject({ state: "open", ci: "pending", checksEverSeen: false });
    expect(reopened["ciNoneReason"]).toBeUndefined();
    for (const minutes of [5, 14]) {
      w.now.value = reopenedAt + minutes * MIN;
      await pass();
      expect(await row(), `${String(minutes)} minutes after reopening`).toMatchObject({ ci: "pending", draft: true });
    }
    // The wait is the same wait as for any head, counted from the reopening: past it, nothing having reported, the answer is the usual one.
    w.now.value = reopenedAt + WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
  });

  it("a check that reports after the reopening is read normally, and a reopening changes nothing for a head that never closed", async () => {
    const { w, pr, pass, row, setState } = await world({ person });
    await pass();
    w.now.value = CLOCK + 2 * WAIT;
    await pass();
    // Never closed: the wait is over and says so (this is the same answer as before this change).
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
    setState("closed");
    w.now.value += MIN;
    await pass();
    setState("open");
    w.now.value += MIN;
    await pass();
    // The answer the head settled before it closed does not carry over: the wait starts again from the reopening, and the pull request is not "no CI" (so not ready) before it ends.
    expect(await row()).toMatchObject({ state: "open", ci: "pending", checksEverSeen: false });
    expect((await row())["ciNoneReason"]).toBeUndefined();
    expect(readyToMerge((await w.trackingOf(pr)) as never, "passed")).toBe(false);
    const reopenedAt = w.now.value;
    for (const minutes of [5, 14]) {
      w.now.value = reopenedAt + minutes * MIN;
      await pass();
      expect(await row(), `${String(minutes)} minutes after reopening`).toMatchObject({ ci: "pending" });
      expect(readyToMerge((await w.trackingOf(pr)) as never, "passed")).toBe(false);
    }
    w.now.value = reopenedAt + WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
    w.now.value += MIN;
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "failure", required: false, url: "", runId: "41" }]);
    await pass();
    expect(await row()).toMatchObject({ ci: "failing", checksEverSeen: true });
  });
});

describe("a closed pull request that had settled \"no CI\", opened again on the same head", () => {
  it.each([["Rovara's own head", true], ["a head a person pushed", false]] as const)("is not \"no CI\", ready or mergeable before a whole wait after the reopening (%s)", async (_name, byRovara) => {
    const { w, pr, pass, row, setState, tracking } = await world({ person: !byRovara });
    const settledAt = new Date(CLOCK - 3 * 60 * MIN).toISOString();
    // The row as the first life left it: settled "no CI", ready (a stamp and all), and closed.
    await w.seedTracking({ state: "closed", ci: "none", ciNoneReason: "nothing_ran", checksEverSeen: false, headByRovara: byRovara, readyAt: settledAt, draft: false, ...(byRovara ? { lastRovaraPushAt: settledAt } : { ciMissingSince: settledAt }) });
    setState("open");
    pr.model.getChangeRequest(String(pr.number)).draft = false;
    // The first read after the reopening names the end of the whole wait as the time to look again (the settled answer would have named the short one of a head that has nothing to wait for).
    w.now.value = CLOCK;
    expect((await trackTask(tracking(), TASK_ID)).recheckAt).toBe(CLOCK + WAIT);
    for (const minutes of [0, 6, 14]) {
      w.now.value = CLOCK + minutes * MIN;
      await pass();
      expect(await row(), `${String(minutes)} minutes after reopening`).toMatchObject({ state: "open", ci: "pending" });
      expect(readyToMerge((await w.trackingOf(pr)) as never, "passed"), `${String(minutes)} minutes after reopening`).toBe(false);
    }
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
  });
});

// What `afterReopening` does and does not touch, one rule at a time (each of these fails when its line is taken out of the function).
describe("afterReopening", () => {
  const HEAD = "a".repeat(40);
  const AT = "2026-11-09T09:00:00.000Z";
  const NOW = Date.parse("2026-11-09T12:00:00.000Z");
  const closed = (over: Partial<MergeTrackingItem> = {}): MergeTrackingItem => ({
    orgId: "org_testaaaaaaaaaaaaaaaa", taskId: TASK_ID, repositoryId: "app", number: 1, headSha: HEAD, draft: true, state: "closed", baseBranch: "main", ci: "pending", ciBasis: "all_checks", checksEverSeen: false, failingChecks: [],
    review: "not_requested", branch: "up_to_date", headByRovara: false, nudges: { count: 0 }, syncs: { day: "2026-11-09", count: 0 }, version: 3, decisionDigest: "d", observedAt: AT,
    ciMissingSince: AT, ciMarkedSince: AT, ciEvalSince: AT, ciUnreadableSince: AT, ...over,
  } as MergeTrackingItem);
  const open = { state: "open" as const, headRevision: HEAD };

  it("drops each of the four clocks of the first life, and keeps everything else on the row", () => {
    const item = closed({ review: "approved", nudges: { count: 2 } });
    const after = afterReopening(item, open, NOW)!;
    for (const clock of ["ciMissingSince", "ciMarkedSince", "ciEvalSince", "ciUnreadableSince"] as const) expect(after[clock], clock).toBeUndefined();
    expect(after).toMatchObject({ version: 3, review: "approved", nudges: { count: 2 }, headSha: HEAD });
  });

  it("starts the push clock of a head Rovara pushed at the reopening, and sets none for a person's head", () => {
    expect(afterReopening(closed({ headByRovara: true, lastRovaraPushAt: AT }), open, NOW)!.lastRovaraPushAt).toBe(new Date(NOW).toISOString());
    expect(afterReopening(closed({ headByRovara: false }), open, NOW)!.lastRovaraPushAt).toBeUndefined();
  });

  it("changes nothing for a different head (a new head's clocks are its own), for a pull request that is still closed, or for one that was never closed", () => {
    const item = closed({ headByRovara: true, lastRovaraPushAt: AT });
    expect(afterReopening(item, { state: "open", headRevision: "b".repeat(40) }, NOW)).toBe(item);
    expect(afterReopening(item, { state: "closed", headRevision: HEAD }, NOW)).toBe(item);
    const never = closed({ state: "open", headByRovara: true, lastRovaraPushAt: AT });
    expect(afterReopening(never, open, NOW)).toBe(never);
    expect(afterReopening(undefined, open, NOW)).toBeUndefined();
  });

  it("takes a settled \"no CI\" answer (and its reason) back to waiting, and keeps the reason of any other answer", () => {
    const settled = afterReopening(closed({ ci: "none", ciNoneReason: "nothing_ran" }), open, NOW)!;
    expect(settled.ci).toBe("pending");
    expect(settled.ciNoneReason).toBeUndefined();
    // A pull request that had checks before is not a settled "no CI": its row is as it was, minus the clocks.
    expect(afterReopening(closed({ ci: "none", checksEverSeen: true, ciNoneReason: "nothing_ran" }), open, NOW)).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
    expect(afterReopening(closed({ ci: "passing" }), open, NOW)!.ci).toBe("passing");
  });
});
