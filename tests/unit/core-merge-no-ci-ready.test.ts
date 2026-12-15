// MARK-READY (owner 2026-11-30, design b): where the repository has no CI at all, Rovara itself takes its draft pull request out of draft once ITS OWN checks and reviews are done, through the one
// ready-for-review path it already has. It never does so when Rovara's own work is not finished, a hold applies, the head is not the recorded one, the checks are merely unreadable, or the project's autonomy is "suggest".
import { PROVEN_6_OF_6 } from "../support/rovara-check-proof.js";
import { describe, expect, it } from "vitest";
import { CI_STATE_WORDS, MERGE_NOT_READY_MESSAGES as M, NO_CI_OWN_CHECKS_WORDS } from "../../packages/contracts/src/index.js";
import { mergeReadiness, type MergePullRequestFacts, type ReadinessInput } from "../../packages/broker/src/core/merge/merge.js";
import { NO_CI_GRACE_MS, ciAllowsReady, mergeStateOf, readMergeTracking, trackPullRequest, type ProjectCiMode } from "../../packages/broker/src/core/merge/index.js";
import { rovaraCheckOf } from "../../packages/contracts/src/rovara-check.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

/** A task whose one pull request is a draft and whose repository has no CI at all; two passes, a grace period apart, read it as "No CI". */
async function noCiDraft(extra: Record<string, unknown> = {}, mode?: ProjectCiMode) {
  const world = await mergeWorld();
  const pr = world.prs[0]!;
  pr.model.setChecks(pr.head, []);
  pr.model.getChangeRequest(String(pr.number)).draft = true;
  const deps = { ...world.tracking, ...(mode === undefined ? {} : { ciMode: () => mode }), ...extra };
  const pass = async (between?: () => void) => { await trackPullRequest(deps, TASK_ID); world.now.value += NO_CI_GRACE_MS; between?.(); await trackPullRequest(deps, TASK_ID); };
  const draft = () => pr.model.getChangeRequest(String(pr.number)).draft;
  return { world, pr, deps, pass, draft };
}

describe("a draft with no CI, in the default mode", () => {
  it("is taken out of draft by Rovara, and the ready line says only Rovara's own checks ran", async () => {
    const { world, pr, pass, draft } = await noCiDraft();
    await pass();
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "none", draft: false });
    expect(draft()).toBe(false);
    const ready = world.milestones.written.filter((entry) => entry.kind === "pr_ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]!.text).toContain(NO_CI_OWN_CHECKS_WORDS);
  });
  it.each(["prepare", "run"] as const)("is marked ready at autonomy %s", async (autonomy) => {
    const { pass, draft } = await noCiDraft({ autonomy: () => autonomy });
    await pass();
    expect(draft()).toBe(false);
  });
  it("stays a draft at autonomy suggest, and when the autonomy cannot be read", async () => {
    const suggest = await noCiDraft({ autonomy: () => "suggest" });
    await suggest.pass();
    expect(suggest.draft()).toBe(true);
    expect(suggest.world.milestones.written.filter((entry) => entry.kind === "pr_ready")).toHaveLength(0);
    // The autonomy cannot be read at the moment Rovara decides on the no-CI draft (the first read after the grace period), and is fine after.
    const broken = { on: false };
    const unreadable = await noCiDraft({ autonomy: () => { if (broken.on) { broken.on = false; throw new Error("no answer"); } return "prepare" as const; } });
    await unreadable.pass(() => { broken.on = true; });
    expect(unreadable.draft()).toBe(true);
  });
  it("stays a draft while Rovara's own work is not finished (not waiting for the merge, blocked, being fixed)", async () => {
    for (const patch of [{ stage: "VERIFY" }, { state: "BLOCKED" }, { state: "RUNNING" }]) {
      const { world, pass, draft } = await noCiDraft();
      await world.setWorkflow(patch);
      await pass();
      expect(draft(), JSON.stringify(patch)).toBe(true);
    }
  });
  it("stays a draft on a hold (grown risk), and on a head Rovara did not record", async () => {
    const held = await noCiDraft({ readyHold: async () => true });
    await held.pass();
    expect(held.draft()).toBe(true);
    const moved = await noCiDraft();
    // A person pushed to the branch after Rovara: the head on GitHub is not the one Rovara recorded.
    const cr = moved.pr.model.getChangeRequest(String(moved.pr.number));
    const head = moved.pr.model.commit(cr.sourceBranch, { "src/b.ts": "export const b = 2;\n" });
    moved.pr.model.setChecks(head, []);
    await moved.pass();
    expect(await moved.world.trackingOf(moved.pr)).toMatchObject({ headByRovara: false });
    expect(moved.draft()).toBe(true);
  });
  it("is ready only for the first pass after the grace period: a slow-starting check is pending, never 'no CI'", async () => {
    const { world, pr, deps, draft } = await noCiDraft();
    await trackPullRequest(deps, TASK_ID);
    expect(await world.trackingOf(pr)).toMatchObject({ ci: "pending" });
    expect(draft()).toBe(true);
  });
  it("the modes: none allows ready in every mode, unreadable only where the project checks in the sandbox alone", () => {
    for (const mode of ["sandbox_only", "their_ci_watch", "their_ci_fix", "rovara_real_run"] as const) {
      expect(ciAllowsReady("none", mode)).toBe(true);
      expect(ciAllowsReady("unreadable", mode)).toBe(mode === "sandbox_only");
    }
  });
});

describe("what the card and the Check say", () => {
  const facts = (overrides: Partial<MergePullRequestFacts>): MergePullRequestFacts => ({
    repositoryId: "app", number: 1, headSha: "a".repeat(40), state: "open", draft: false, baseBranch: "main", ci: "passing", branch: "up_to_date", behindRequired: false, ...overrides,
  });
  const input = (pr: MergePullRequestFacts, more: Partial<ReadinessInput> = {}): ReadinessInput => ({
    pullRequests: [pr], approvals: new Map([["app#1", { approved: true as const, commitId: "a".repeat(40), by: { hostUserId: "1", login: "priya" }, approvers: [{ hostUserId: "1", login: "priya" }] }]]),
    workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" }, recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: "2" }, allowSelfApproval: true, requesterName: "Priya", ...more,
  });
  it("a no-CI draft and a ready no-CI pull request both say only Rovara's own checks ran, and neither says 'Checks haven't passed' or asks for the Checks permission", () => {
    const draft = mergeReadiness(input(facts({ draft: true, ci: "none" })));
    expect(draft).toEqual({ ready: false, message: M.draftNoCi });
    expect(M.draftNoCi).toContain(NO_CI_OWN_CHECKS_WORDS);
    expect(M.draftNoCi).not.toMatch(/code host/iu);
    const hosted = mergeReadiness(input(facts({ ci: "none" }), { requirePassingCi: true }));
    expect(hosted).toEqual({ ready: false, message: M.noCi });
    // Round 2: with no CI and nothing recorded of Rovara's own checks, the refusal says exactly that (a pass of Rovara's own checks is what lets a person press Merge there).
    expect(M.noCi.startsWith(CI_STATE_WORDS.none)).toBe(true);
    expect(M.noCi).toContain("own checks and reviews");
    expect(M.noCi).not.toBe(M.checks);
    expect(NO_CI_OWN_CHECKS_WORDS.startsWith(CI_STATE_WORDS.none)).toBe(true);
    for (const words of [M.draftNoCi, M.noCi]) expect(words).not.toMatch(/Checks.*access|org owner/iu);
  });
  it("only a real checks-permission refusal carries the code the page needs to show the permission help", async () => {
    expect(mergeReadiness(input(facts({ ci: "unreadable" })))).toEqual({ ready: false, message: M.ciNotReadable, code: "ci_unreadable" });
    expect(mergeReadiness(input(facts({ draft: true, ci: "unreadable" })))).toEqual({ ready: false, message: M.ciNotReadable, code: "ci_unreadable" });
    for (const ci of ["none", "failing", "pending"] as const) expect(mergeReadiness(input(facts({ ci }), { requirePassingCi: true })).ready === false && "code" in mergeReadiness(input(facts({ ci }), { requirePassingCi: true }))).toBe(false);
    const world = await mergeWorld();
    await world.seedTracking({ ci: "unreadable" });
    const state = await mergeStateOf(world.deps, await world.task(), await readMergeTracking(world.store, TASK_ID, ORG), "owner-1");
    expect(state).toMatchObject({ view: { ready: false, message: M.ciNotReadable }, code: "ci_unreadable" });
    await world.seedTracking({ ci: "none" });
    const none = await mergeStateOf({ ...world.deps, requirePassingCi: true }, await world.task(), await readMergeTracking(world.store, TASK_ID, ORG), "owner-1");
    expect(none).toMatchObject({ view: { ready: false, message: M.noCi } });
    expect(none).not.toHaveProperty("code");
  });
  it("the Rovara Check on a proven no-CI head is green and says there is no CI; one that is not proven stays grey (owner 2026-12-14)", () => {
    const payload = rovaraCheckOf({ proof: PROVEN_6_OF_6, ci: "none", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2 });
    expect(payload.conclusion).toBe("success");
    expect(payload.title).toBe("Proven 6 of 6 by Rovara's checks; no CI on this repository");
    expect(payload.text).toContain("No CI ran on this pull request.");
    expect(rovaraCheckOf({ proof: { kind: "standing", state: "could_not_check" }, ci: "none", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2 }).conclusion).toBe("neutral");
  });
});
