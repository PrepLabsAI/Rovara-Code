// RERUN diagnosis 14 Dec 2026 (W5, X3, X9, W10): a pull request whose repository has no CI settled to "No CI" (the card said ready), Rovara posted its own "Rovara" Check on the head, and the next sweep read turned the card
// back to "Waiting on CI" with no time to look again. Two fixes in the merge core:
//  1. a settled "no CI" for the same head is never undone by a read that shows no check of the customer's (Rovara's own Check is taken out; a read that only says "the head may define checks" is no news);
//  2. a pending read names a time to look again (a no-CI wait that is not running gives one wait from now), so a row is never left with no time set.
import { describe, expect, it } from "vitest";
import { ROVARA_CHECK_NAME, type ChangeRequestStatus, type CodeHost } from "../../packages/contracts/src/index.js";
import { CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, readCi, settledNoCiOf, statusKeepingSettledNoCi, trackPullRequest, type MergeTrackingDependencies, type SummaryCheckSource } from "../../packages/broker/src/core/merge/index.js";
import type { FakeHostModel } from "@agentx/broker/fakes";
import { TASK_ID, githubShapedHost, mergeWorld } from "../support/merge-world.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-14T16:00:00.000Z");
const check = (name: string, conclusion: string) => ({ name, state: "completed", conclusion, required: false, url: "" }) as ChangeRequestStatus["checks"][number];
const status = (overrides: Partial<ChangeRequestStatus> = {}): ChangeRequestStatus => ({
  id: "7", state: "open", draft: false, headRevision: HEAD, targetBranch: "main", mergeableState: "blocked", mergeable: true, behindBy: 0, checks: [],
  requiredChecks: [], targetHasRequiredChecks: false, headDefinesChecks: false, requestedReviewers: 0, reviews: [], ...overrides,
});
const own = { checksEverSeen: false, lastRovaraPushAt: NOW - 10 * NO_CI_GRACE_MS, now: NOW };
/** The same head 10 minutes after Rovara's push: past the sweep wait, inside the 15 minutes a head with workflow files waits. */
const young15 = { checksEverSeen: false, lastRovaraPushAt: NOW - 2 * NO_CI_GRACE_MS, now: NOW };

/** What the tracking pass reads: the status, with the settled answer applied when the row already said none for this head. */
const read = (given: ChangeRequestStatus, input: Parameters<typeof readCi>[1], settled: boolean) => readCi(statusKeepingSettledNoCi(given, settled), input);

describe("readCi: a settled no-CI answer for this head is kept", () => {
  it("a read with no check of the customer's and a head that may define checks stays none when this head was already settled none", () => {
    expect(read(status({ headDefinesChecks: true }), own, true)).toEqual({ ci: "none", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
    // Without the settled answer the same read is pending, as before, for the first 15 minutes (owner 2026-12-27: past them it is `none` with the reason "nothing ran": core-merge-no-ci-ran-1227).
    expect(read(status({ headDefinesChecks: true }), young15, false).ci).toBe("pending");
  });
  it("only a check of the customer's, a required check, a marked check, or a pull request that had checks reopens it", () => {
    expect(read(status({ headDefinesChecks: true, checks: [check("unit", "success")] }), own, true).ci).toBe("passing");
    expect(read(status({ headDefinesChecks: true, checks: [check("unit", "failure")] }), own, true).ci).toBe("failing");
    expect(read(status({ headDefinesChecks: true, requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true }), own, true).ci).toBe("required_missing");
    expect(read(status({ headDefinesChecks: true }), { ...own, marked: [{ name: "unit" }] }, true).ci).toBe("pending");
    expect(read(status({ headDefinesChecks: true }), { ...own, checksEverSeen: true }, true).ci).toBe("pending");
  });
  it("unreadable checks are still unreadable, never none", () => {
    expect(read(status({ checksUnavailable: true }), own, true).ci).toBe("pending");
    expect(read(status({ checksUnavailable: true }), { ...own, unreadableSince: NOW - 2 * NO_CI_GRACE_MS }, true).ci).toBe("unreadable");
  });
  it("the status is changed only when the row is settled, no check stands on the head and it said it may define checks", () => {
    const base = status({ headDefinesChecks: true });
    expect(statusKeepingSettledNoCi(base, false)).toBe(base);
    expect(statusKeepingSettledNoCi(base, true).headDefinesChecks).toBe(false);
    const withCheck = status({ headDefinesChecks: true, checks: [check("unit", "success")] });
    expect(statusKeepingSettledNoCi(withCheck, true)).toBe(withCheck);
  });
  it("settledNoCiOf: none, nothing ever reported, and the same head, nothing else", () => {
    const row = { headSha: HEAD, ci: "none", checksEverSeen: false } as const;
    expect(settledNoCiOf(row, HEAD)).toBe(true);
    expect(settledNoCiOf(row, "b".repeat(40))).toBe(false);
    expect(settledNoCiOf({ ...row, checksEverSeen: true }, HEAD)).toBe(false);
    expect(settledNoCiOf({ ...row, ci: "pending" }, HEAD)).toBe(false);
    expect(settledNoCiOf(undefined, HEAD)).toBe(false);
  });
});

describe("readCi: every pending read names a time to look again", () => {
  it("a head that may define checks, with none reporting, is looked at again when its wait ends", () => {
    expect(readCi(status({ headDefinesChecks: true }), young15)).toMatchObject({ ci: "pending", recheckAt: young15.lastRovaraPushAt + CI_REQUIRED_MISSING_AFTER_MS });
  });
  it("a pull request that had checks before, none reporting now, is looked at again one wait from now", () => {
    expect(readCi(status(), { ...own, checksEverSeen: true })).toMatchObject({ ci: "pending", recheckAt: NOW + NO_CI_GRACE_MS });
  });
  it("a marked check that has not reported is looked at again one wait from now", () => {
    expect(readCi(status(), { ...own, marked: [{ name: "unit" }] })).toMatchObject({ ci: "pending", recheckAt: NOW + NO_CI_GRACE_MS });
  });
  it("the no-CI wait that is still running keeps its own end as the time", () => {
    const young = { checksEverSeen: false, lastRovaraPushAt: NOW - 1000, now: NOW };
    expect(readCi(status(), young)).toMatchObject({ ci: "pending", recheckAt: NOW - 1000 + NO_CI_GRACE_MS });
  });
});

/** A GitHub-shaped fake host whose status read says what the test says about the workflow files (the old client's shortcut, or a refused read, said "this head defines checks" once ANY check stood on it). */
function hostWhere(definesChecks: { value: boolean }): (model: FakeHostModel) => CodeHost {
  return (model) => {
    const host = githubShapedHost(model);
    return Object.create(host, {
      changeRequestStatus: {
        value: async (...args: Parameters<CodeHost["changeRequestStatus"]>): Promise<ChangeRequestStatus> => {
          const read = await host.changeRequestStatus(...args);
          return { ...read, headDefinesChecks: definesChecks.value };
        },
      },
    }) as CodeHost;
  };
}
const SOURCE: SummaryCheckSource = { enabled: () => true, personName: async () => "Priya", detailsUrl: () => "https://rovara.example.test/tasks/1" };

describe("the beta sequence through the real tracking pass: none, Rovara posts its Check, a re-read, the card stays", () => {
  async function world() {
    const definesChecks = { value: false };
    const w = await mergeWorld({ codeHost: hostWhere(definesChecks) });
    const pr = w.prs[0]!;
    pr.model.setChecks(pr.head, []);
    const tracking: MergeTrackingDependencies = { ...w.tracking, summaryCheck: SOURCE };
    return { w, pr, tracking, definesChecks };
  }

  it("keeps `none`, the ready time and the one ready line when the next read sees only Rovara's own Check and a head that may define checks", async () => {
    const { w, pr, tracking, definesChecks } = await world();
    // 1. The first read: nothing reports, the wait has not run out.
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "pending" });
    // 2. A wait later: "no CI", the card is ready.
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    const settled = (await w.trackingOf(pr))!;
    expect(settled).toMatchObject({ ci: "none", checksEverSeen: false });
    // 3. Rovara's own Check is on the head (it posts it in the pass), and the host now reads "the head may define checks".
    expect(pr.model.checksOf(pr.head).some((entry) => entry.name === ROVARA_CHECK_NAME)).toBe(true);
    definesChecks.value = true;
    // 4. Re-reads, a sweep apart, more than once: the card stays.
    for (let read = 0; read < 3; read += 1) {
      w.now.value += NO_CI_GRACE_MS;
      await trackPullRequest(tracking, TASK_ID);
      expect(await w.trackingOf(pr), `read ${String(read + 1)}`).toMatchObject({ ci: "none", checksEverSeen: false, headSha: pr.head });
    }
    const after = (await w.trackingOf(pr))!;
    expect(after["readyAt"]).toBe(settled["readyAt"]);
    expect(w.milestones.written.filter((entry) => entry.kind === "pr_ready")).toHaveLength(1);
  });

  it("without the fix's rule the same sequence would have flipped: the read alone, with no settled row, is pending (the guard is the row)", async () => {
    const { w, pr, tracking, definesChecks } = await world();
    definesChecks.value = true;
    await trackPullRequest(tracking, TASK_ID);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    // No settled `none` was ever written for this head, and a head that may define checks is waited for.
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "pending" });
  });

  it("a check of the customer's that appears afterwards reopens it, and so does a new head", async () => {
    const { w, pr, tracking, definesChecks } = await world();
    await trackPullRequest(tracking, TASK_ID);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "none" });
    definesChecks.value = true;
    // The customer's CI starts reporting on the same head.
    pr.model.setChecks(pr.head, [{ name: "unit", state: "pending", required: false, url: "" }]);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "pending", checksEverSeen: true });
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "21" }]);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "passing", checksEverSeen: true });
  });

  it("a new head (a push after the settle) is read afresh: pending until its own wait is over", async () => {
    const { w, pr, tracking, definesChecks } = await world();
    await trackPullRequest(tracking, TASK_ID);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "none" });
    definesChecks.value = true;
    const cr = pr.model.getChangeRequest(String(pr.number));
    const next = pr.model.commit(cr.sourceBranch, { "src/b.ts": "export const b = 2;\n" });
    pr.model.setChecks(next, []);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ headSha: next, ci: "pending" });
  });
});
