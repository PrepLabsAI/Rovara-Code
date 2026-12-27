// Follow-up (2026-12-27): a pull request closed and opened again on the SAME head kept the CI wait of its first life. Rovara's heads count the wait from `lastRovaraPushAt`, a person's from `ciMissingSince`: both were
// carried over, so a reopened pull request whose checks had not started yet could read "No CI ran" at once, when the wait for them (fifteen minutes) was over long ago. Reopening restarts those waits (the answer can only come
// later, never earlier); a head that settled "no CI" before it closed keeps that answer until a check shows.
import { describe, expect, it } from "vitest";
import type { ChangeRequestStatus, CodeHost } from "@agentx/contracts";
import { CI_REQUIRED_MISSING_AFTER_MS, trackPullRequest, type MergeTrackingDependencies } from "../../packages/broker/src/core/merge/index.js";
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
  const row = async () => (await w.trackingOf(pr))!;
  const setState = (state: "open" | "closed") => { pr.model.update(String(pr.number), { state }); };
  return { w, pr, pass, row, setState };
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
    // The answer the head settled before it closed stays until a check shows (never a flip to pending and back).
    expect(await row()).toMatchObject({ state: "open", ci: "none", ciNoneReason: "nothing_ran" });
    w.now.value += MIN;
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "failure", required: false, url: "", runId: "41" }]);
    await pass();
    expect(await row()).toMatchObject({ ci: "failing", checksEverSeen: true });
  });
});
