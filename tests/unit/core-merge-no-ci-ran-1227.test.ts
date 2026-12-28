// Owner 2026-12-27 (seen on prod): a pull request in a repository whose only workflow runs on `push` to the main branch (or on `workflow_dispatch`) never gets a check. Its head "defines checks", so CI read `pending` with no
// end: the pull request stayed a draft, the "Rovara" Check stayed in progress and the task said "Waiting on CI" for good.
//
// The rule: when nothing has reported FIFTEEN minutes after the push (the clock of `CI_REQUIRED_MISSING_AFTER_MS`), no check is required by the base branch, none is marked by the customer and no check was ever seen on the pull
// request, CI reads `none` with a stored reason (`ciNoneReason: "nothing_ran"`), Rovara takes the pull request out of draft and every surface says "No CI ran on this pull request". It is NEVER a CI pass: a merge from Rovara
// needs its own checks and reviews to have passed on this head, exactly as for a repository with no CI at all. A check that appears later on the same head is read normally.
import { describe, expect, it } from "vitest";
import {
  CI_NOTHING_RAN_WORDS, PULL_REQUEST_NO_CI_RAN_LINE, CI_STATE_WORDS, MERGE_NOT_READY_MESSAGES as M, ROVARA_CHECK_NAME, ciNoneWords, noCiOwnChecksWords, rovaraCheckOf, ROVARA_PROOF_UNREAD,
  change, type ChangeRequestStatus, type CodeHost, type MergeTrackingItem,
} from "../../packages/contracts/src/index.js";
import {
  CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, ciAllowsMerge, ciAllowsReady, ciCountsAsPassing, noCiSettled, readCi, readyToMerge, settledNoCiOf, statusKeepingSettledNoCi, trackPullRequest, trackedCiOf,
  type MergeTrackingDependencies, type SummaryCheckSource,
} from "../../packages/broker/src/core/merge/index.js";
import { draftStateOf } from "../../packages/broker/src/core/merge/draft-reason.js";
import { factsFromItem, mergeReadiness, type ReadinessInput } from "../../packages/broker/src/core/merge/merge.js";
import { readHostHold } from "../../packages/broker/src/core/merge/host-hold.js";
import { computeMergeStanding } from "../../packages/broker/src/core/merge/merge-standing.js";
import { ROVARA_STATUS_END, ROVARA_STATUS_START } from "../../packages/broker/src/developer/pull-request-feedback-section.js";
import { syncNoCiLine, type NoCiLineSink } from "../../packages/broker/src/core/merge/no-ci-line.js";
import { pullRequestRecordKey, pullRequestRecordOf } from "../../packages/broker/src/core/build-step/records.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { trackingItemOf } from "../../packages/broker/src/core/merge/store.js";
import { PROVEN_6_OF_6 } from "../support/rovara-check-proof.js";
import type { FakeHostModel } from "@agentx/broker/fakes";
import { CLOCK, ORG, TASK_ID, githubShapedHost, mergeWorld, pressAsOwner } from "../support/merge-world.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-27T10:00:00.000Z");
const WAIT = CI_REQUIRED_MISSING_AFTER_MS;
const check = (name: string, conclusion: string) => ({ name, state: "completed", conclusion, required: false, url: "" }) as ChangeRequestStatus["checks"][number];
const running = { name: "unit", state: "pending", required: false, url: "" } as ChangeRequestStatus["checks"][number];
const status = (overrides: Partial<ChangeRequestStatus> = {}): ChangeRequestStatus => ({
  id: "7", state: "open", draft: true, headRevision: HEAD, targetBranch: "main", mergeableState: "blocked", mergeable: true, behindBy: 0, checks: [],
  requiredChecks: [], targetHasRequiredChecks: false, headDefinesChecks: true, requestedReviewers: 0, reviews: [], ...overrides,
});
const own = { checksEverSeen: false, lastRovaraPushAt: NOW };
const NOT_REPO_WORDS = CI_STATE_WORDS.none;

describe("readCi: workflow files, nothing ever reported (the push-to-main-only repository)", () => {
  it("is pending until fifteen minutes after Rovara's push, with the end of the wait as the time to look again", () => {
    expect(readCi(status(), { ...own, now: NOW })).toMatchObject({ ci: "pending", recheckAt: NOW + WAIT });
    expect(readCi(status(), { ...own, now: NOW + NO_CI_GRACE_MS })).toMatchObject({ ci: "pending", recheckAt: NOW + WAIT });
    expect(readCi(status(), { ...own, now: NOW + WAIT - 1 })).toMatchObject({ ci: "pending", recheckAt: NOW + WAIT });
  });
  it("is none with the reason 'nothing ran' at fifteen minutes and after, and says nothing about the repository", () => {
    for (const later of [0, 1, 60 * 60_000]) {
      expect(readCi(status(), { ...own, now: NOW + WAIT + later })).toEqual({ ci: "none", ciBasis: "all_checks", failingChecks: [], failingDetails: [], noCiReason: "nothing_ran" });
    }
  });
  it("a repository with no workflow files keeps today's shorter wait and today's reason (none: no CI on the repository)", () => {
    expect(readCi(status({ headDefinesChecks: false }), { ...own, now: NOW + NO_CI_GRACE_MS - 1 }).ci).toBe("pending");
    expect(readCi(status({ headDefinesChecks: false }), { ...own, now: NOW + NO_CI_GRACE_MS })).toEqual({ ci: "none", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
  });
  it("the clock is the head's own for a head a person pushed (first seen), never an older Rovara push", () => {
    const person = { checksEverSeen: false, lastRovaraPushAt: NOW - 10 * WAIT, headByRovara: false as const };
    expect(readCi(status(), { ...person, now: NOW })).toMatchObject({ ci: "pending", missingSince: NOW, recheckAt: NOW + WAIT });
    expect(readCi(status(), { ...person, now: NOW + WAIT - 1, missingSince: NOW }).ci).toBe("pending");
    expect(readCi(status(), { ...person, now: NOW + WAIT, missingSince: NOW })).toMatchObject({ ci: "none", noCiReason: "nothing_ran" });
  });
  it("a required check is still required_missing at its own wait, and a marked check keeps CI pending: neither is 'nothing ran'", () => {
    const required = { requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true };
    expect(readCi(status(required), { ...own, now: NOW + WAIT })).toMatchObject({ ci: "required_missing", missingChecks: ["deploy-gate"] });
    expect(readCi(status(), { ...own, now: NOW + 10 * WAIT, marked: [{ name: "unit" }] }).ci).toBe("pending");
    // A base that says it requires checks but names none the host can list is not a base that requires none.
    expect(readCi(status({ targetHasRequiredChecks: true }), { ...own, now: NOW + 10 * WAIT }).ci).toBe("pending");
  });
  it("a pull request that had checks before stays pending: its CI exists and may be slow to start", () => {
    expect(readCi(status(), { ...own, checksEverSeen: true, now: NOW + 10 * WAIT }).ci).toBe("pending");
  });
  it("checks that cannot be read are never 'nothing ran': pending for a wait, then unreadable", () => {
    expect(readCi(status({ checksUnavailable: true }), { ...own, now: NOW + WAIT }).ci).toBe("pending");
    expect(readCi(status({ checksUnavailable: true }), { ...own, now: NOW + WAIT, unreadableSince: NOW })).toMatchObject({ ci: "unreadable" });
    expect(readCi(status({ checksUnavailable: true }), { ...own, now: NOW + WAIT, unreadableSince: NOW }).noCiReason).toBeUndefined();
  });
  it("a check that appears later, on the same head, is read normally: pending, failing or passing, with no reason left", () => {
    const later = { ...own, checksEverSeen: true, now: NOW + 2 * WAIT };
    expect(readCi(status({ checks: [running] }), later)).toEqual({ ci: "pending", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
    expect(readCi(status({ checks: [check("unit", "failure")] }), later)).toMatchObject({ ci: "failing", failingChecks: ["unit"] });
    expect(readCi(status({ checks: [check("unit", "success")] }), later)).toEqual({ ci: "passing", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
  });
});

describe("a settled 'nothing ran' answer keeps its reason when a later read shows nothing new", () => {
  const settledRow = { headSha: HEAD, ci: "none", checksEverSeen: false, ciNoneReason: "nothing_ran" } as MergeTrackingItem;
  const late = { checksEverSeen: false, lastRovaraPushAt: NOW, now: NOW + 3 * WAIT };
  it("a read with no check and a head that may define checks (Rovara's own Check taken out, or a refused file read) is still none, still 'nothing ran'", () => {
    expect(settledNoCiOf(settledRow, HEAD)).toBe(true);
    expect(trackedCiOf(status(), settledRow, late)).toMatchObject({ ci: "none", noCiReason: "nothing_ran" });
    // The same read on a row that settled "no CI on the repository" keeps that reason, and a pending row is not settled.
    expect(trackedCiOf(status(), { ...settledRow, ciNoneReason: undefined }, late)).toEqual({ ci: "none", ciBasis: "all_checks", failingChecks: [], failingDetails: [] });
  });
  it("a new head, a check of the customer's, a required check or a marked check reopens it, and the reason is gone", () => {
    expect(trackedCiOf(status({ headRevision: "b".repeat(40) }), settledRow, { ...late, now: NOW + WAIT - 1 }).ci).toBe("pending");
    expect(trackedCiOf(status({ checks: [check("unit", "failure")] }), settledRow, late)).toMatchObject({ ci: "failing" });
    expect(trackedCiOf(status({ checks: [check("unit", "success")] }), settledRow, late)).toMatchObject({ ci: "passing" });
    expect(trackedCiOf(status({ checks: [check("unit", "success")] }), settledRow, late).noCiReason).toBeUndefined();
    expect(trackedCiOf(status({ requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true }), settledRow, late).ci).toBe("required_missing");
    expect(trackedCiOf(status(), settledRow, { ...late, marked: [{ name: "unit" }] }).ci).toBe("pending");
    expect(trackedCiOf(status(), settledRow, { ...late, checksEverSeen: true }).ci).toBe("pending");
    expect(statusKeepingSettledNoCi(status({ checks: [check("unit", "success")] }), true).checks).toHaveLength(1);
  });
});

describe("never a CI pass: every reader treats it as `none`, the same as a repository with no CI", () => {
  const none = { ci: "none", checksEverSeen: false } as const;
  it("is ready only where Rovara's own checks and reviews passed on this head, never looser", () => {
    const row = { state: "open", draft: false, ci: "none", checksEverSeen: false, review: "approved", branch: "up_to_date", headByRovara: true } as const;
    expect(noCiSettled(none)).toBe(true);
    expect(readyToMerge({ ...row, ciNoneReason: "nothing_ran" } as typeof row, "passed")).toBe(true);
    expect(readyToMerge({ ...row, ciNoneReason: "nothing_ran" } as typeof row, "not_passed")).toBe(false);
    expect(readyToMerge({ ...row, ciNoneReason: "nothing_ran" } as typeof row, "other_head")).toBe(false);
    // A pull request that had checks is not "none", reason or not.
    expect(readyToMerge({ ...row, checksEverSeen: true }, "passed")).toBe(false);
  });
  it("allows ready for a draft in every mode and a merge only on its own checks; counts as a pass only where the project does not rely on CI", () => {
    for (const mode of ["sandbox_only", "their_ci_watch", "their_ci_fix", "rovara_real_run"] as const) {
      expect(ciAllowsReady("none", mode)).toBe(true);
      expect(ciCountsAsPassing("none", mode)).toBe(mode === "sandbox_only");
    }
    expect(ciAllowsMerge("none")).toBe(true);
  });
  it("is not a host hold", () => {
    expect(readHostHold({ state: "open", mergeableState: "clean" }, { review: "approved", ci: "none" })).toBe("clear");
  });
});

describe("the words say what happened, on every surface (and 'No CI on this repository' is wrong here)", () => {
  const ranWords = CI_NOTHING_RAN_WORDS;
  it("the helpers", () => {
    expect(ranWords).toBe("No CI ran on this pull request");
    expect(ciNoneWords("nothing_ran")).toBe(ranWords);
    expect(ciNoneWords(undefined)).toBe(NOT_REPO_WORDS);
    expect(noCiOwnChecksWords("nothing_ran")).toBe("No CI ran on this pull request: only Rovara's own checks ran.");
    expect(noCiOwnChecksWords()).toBe("No CI on this repository: only Rovara's own checks ran.");
  });
  const row = (over: Partial<MergeTrackingItem> = {}) => ({ state: "open", draft: true, ci: "none", checksEverSeen: false, readyHold: undefined, ...over }) as MergeTrackingItem;
  it("the draft reason (the task page's merge card, the sessions)", () => {
    expect(draftStateOf(row({ ciNoneReason: "nothing_ran" }))).toMatchObject({ code: "own_checks", words: M.draftNoCiRan });
    expect(M.draftNoCiRan).toContain(ranWords);
    expect(M.draftNoCiRan).not.toContain(NOT_REPO_WORDS);
    expect(draftStateOf(row())).toMatchObject({ words: M.draftNoCi });
  });
  it("the merge refusals, from the stored item", () => {
    const item = (over: Partial<MergeTrackingItem> = {}) => ({
      repositoryId: "app", number: 1, headSha: HEAD, state: "open", draft: false, baseBranch: "main", ci: "none", ciNoneReason: "nothing_ran", branch: "up_to_date", checksEverSeen: false, review: "approved", ...over,
    }) as MergeTrackingItem;
    const readiness = (pr: MergeTrackingItem, owned: "passed" | "other_head" | "not_passed", draftOwed?: string) => {
      const input = {
        pullRequests: [factsFromItem(pr)], approvals: new Map([["app#1", { approved: true as const, approver: { hostUserId: "1", login: "priya" }, commitId: HEAD }]]),
        workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING", ...(owned === "passed" ? { candidate: { digest: "c".repeat(64) }, verification: { candidateDigest: "c".repeat(64), results: [], reviewOnly: true }, pullRequests: [{ repositoryId: "app", number: 1, headSha: HEAD, candidateDigest: "c".repeat(64) }] }
          : owned === "other_head" ? { candidate: { digest: "c".repeat(64) }, verification: { candidateDigest: "c".repeat(64), results: [], reviewOnly: true }, pullRequests: [{ repositoryId: "app", number: 1, headSha: "d".repeat(40), candidateDigest: "c".repeat(64) }] } : {}) },
        recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: "2" }, requirePresserAccount: false, allowSelfApproval: true, requesterName: "Priya", requirePassingCi: true,
        ...(draftOwed === undefined ? {} : { growthOwedWords: draftOwed }),
      } as unknown as ReadinessInput;
      return mergeReadiness(input);
    };
    const refused = readiness(item(), "not_passed");
    expect(refused).toMatchObject({ ready: false, message: M.noCiRan });
    expect(M.noCiRan).toContain(ranWords);
    expect(M.noCiRan).not.toContain(NOT_REPO_WORDS);
    expect(readiness(item(), "other_head")).toMatchObject({ ready: false, message: M.noCiNewHeadRan });
    expect(M.noCiNewHeadRan).toContain(ranWords);
    expect(M.noCiNewHeadRan).not.toContain(NOT_REPO_WORDS);
    // Today's reason keeps today's words.
    expect(readiness(item({ ciNoneReason: undefined }), "not_passed")).toMatchObject({ ready: false, message: M.noCi });
    // A draft is refused in the draft's words.
    expect(readiness(item({ draft: true }), "not_passed")).toMatchObject({ ready: false, message: M.draftNoCiRan });
  });
  it("the 'Rovara' Check's title and the standing it is made from", () => {
    const input = { proof: PROVEN_6_OF_6, ci: "none", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 0, nowMs: 1 } as const;
    expect(rovaraCheckOf({ ...input, noCiReason: "nothing_ran" })).toMatchObject({ conclusion: "success" });
    expect(rovaraCheckOf({ ...input, noCiReason: "nothing_ran" }).title).toContain("; no CI ran on this pull request");
    expect(rovaraCheckOf({ ...input, noCiReason: "nothing_ran" }).title).not.toContain("no CI on this repository");
    expect(rovaraCheckOf(input).title).toContain("; no CI on this repository");
    expect(rovaraCheckOf({ ...input, noCiReason: "nothing_ran" }).text).toContain("No CI ran on this pull request.");
    const facts = { taskWaits: true, pullRequestsReady: true, growthOwed: false, proof: { kind: "no_record" as const }, noCi: true, judged: true, ci: "none" as const, ciMode: "their_ci_fix" as const, fullSuite: "not_needed" as const };
    expect(computeMergeStanding({ ...facts, noCiReason: "nothing_ran" })?.check).toMatchObject({ ci: "none", noCiReason: "nothing_ran" });
    // Rows written before carry no reason: their stored standing and its digest are exactly what they were.
    expect(computeMergeStanding(facts)?.check).toEqual({ ci: "none", ciMode: "their_ci_fix", fullSuite: "not_needed" });
    expect(ROVARA_PROOF_UNREAD.kind).toBe("standing");
  });
  it("a stored row from before this change parses and means 'no CI on the repository'; one with the reason parses; a build that does not know it ignores it", () => {
    const base = {
      orgId: ORG, taskId: TASK_ID, repositoryId: "app", number: 1, version: 1, headSha: HEAD, draft: false, state: "open", baseBranch: "main", ci: "none", ciBasis: "all_checks", checksEverSeen: false, failingChecks: [],
      review: "approved", branch: "up_to_date", headByRovara: true, nudges: { count: 0 }, syncs: { day: "2026-12-27", count: 0 }, decisionDigest: "d".repeat(64), observedAt: "2026-12-27T10:00:00.000Z",
    };
    expect(trackingItemOf(base, ORG, TASK_ID)?.ciNoneReason).toBeUndefined();
    expect(trackingItemOf({ ...base, ciNoneReason: "nothing_ran" }, ORG, TASK_ID)).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
    // The state itself is the one every build knows: no new enum value.
    expect(trackingItemOf({ ...base, ci: "none", ciNoneReason: "something_later" }, ORG, TASK_ID)).toBeUndefined();
  });
});

// ---- through the real tracking pass, with the fake host standing for a repository whose workflow never runs on a pull request

/** A GitHub-shaped fake host whose status read says the head defines workflow files (what the real client says when it found them, or when GitHub refused the read: "there may be some"). */
function hostWithWorkflowFiles(): (model: FakeHostModel) => CodeHost {
  return (model) => {
    const host = githubShapedHost(model);
    return Object.create(host, {
      changeRequestStatus: {
        value: async (...args: Parameters<CodeHost["changeRequestStatus"]>): Promise<ChangeRequestStatus> => ({ ...(await host.changeRequestStatus(...args)), headDefinesChecks: true }),
      },
    }) as CodeHost;
  };
}
const SOURCE: SummaryCheckSource = { enabled: () => true, personName: async () => "Priya", detailsUrl: () => "https://rovara.example.test/tasks/1" };

async function pushOnlyWorld() {
  const w = await mergeWorld({ codeHost: hostWithWorkflowFiles() });
  const pr = w.prs[0]!;
  pr.model.setChecks(pr.head, []);
  const cr = pr.model.getChangeRequest(String(pr.number));
  cr.draft = true;
  const tracking: MergeTrackingDependencies = { ...w.tracking, summaryCheck: SOURCE };
  const pass = () => trackPullRequest(tracking, TASK_ID);
  const row = async () => (await w.trackingOf(pr))!;
  return { w, pr, cr, tracking, pass, row };
}

describe("the pull request's description says once that no CI ran", () => {
  const LINE = PULL_REQUEST_NO_CI_RAN_LINE;
  const BODY = ["Quote.", "", ROVARA_STATUS_START, "## Verified", "", "**Changed** x.", "**Proven** 1 of 1 proven.", "**Risk** Low.", ROVARA_STATUS_END, "", "Closing."].join("\n");
  const said = (text: string) => text.split(LINE).length - 1;
  /** The push-only world with the pull request's own record and a description of Rovara's; `calls` counts what the host is asked about the description. */
  async function described(body = BODY, options: { refuse?: () => boolean; noWorkflows?: boolean } = {}) {
    const world = await pushOnlyWorld();
    const { w, pr, cr } = world;
    cr.body = body;
    const calls = { read: 0, write: 0 };
    const repository: MergeTrackingDependencies["repository"] = async (...args) => {
      const found = await w.host.repository(...args);
      if (found === undefined) return undefined;
      const codeHost = Object.create(found.codeHost, {
        ...(options.noWorkflows === true ? { changeRequestStatus: { value: async (...a: Parameters<CodeHost["changeRequestStatus"]>) => ({ ...(await found.codeHost.changeRequestStatus(...a)), headDefinesChecks: false }) } } : {}),
        getChangeRequest: { value: async (...a: Parameters<CodeHost["getChangeRequest"]>) => { calls.read += 1; return found.codeHost.getChangeRequest(...a); } },
        updateChangeRequest: { value: async (...a: Parameters<CodeHost["updateChangeRequest"]>) => { calls.write += 1; if (options.refuse?.() === true) throw new Error("refused"); return found.codeHost.updateChangeRequest(...a); } },
      }) as CodeHost;
      return { ...found, codeHost };
    };
    const deps = { store: w.store, companyId: ORG };
    const key = pullRequestRecordKey((await workspaceKeys(deps, "ws-1")).workspaceKey, pr.repositoryId, pr.number);
    await w.store.put({ item: { ...key, entityType: "PULL_REQUEST", repository: pr.repositoryId, number: pr.number, body: BODY, title: "Add a", state: "OPEN" } });
    const pass = () => trackPullRequest({ ...world.tracking, repository }, TASK_ID);
    const record = () => pullRequestRecordOf(deps, "ws-1", pr.repositoryId, pr.number);
    return { ...world, pass, calls, record };
  }
  it("nothing before fifteen minutes and no host call for it; then one line under Proven, written once; a check that reports late takes it out", async () => {
    const { w, pr, cr, pass, calls, record } = await described();
    await pass();
    w.now.value = CLOCK + 14 * 60_000;
    await pass();
    expect(cr.body).toBe(BODY);
    expect(calls).toEqual({ read: 0, write: 0 });
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(cr.body).toContain(`**Proven** 1 of 1 proven.\n  - ${LINE}`);
    expect(calls).toEqual({ read: 2, write: 1 });
    // Kills: the record left behind, so the next rewrite takes Rovara's own line for a person's edit.
    expect(await record()).toMatchObject({ noCiLine: true, body: cr.body });
    for (let read = 0; read < 3; read += 1) { w.now.value += NO_CI_GRACE_MS; await pass(); }
    expect(said(cr.body)).toBe(1);
    // One more read, once: the first later pass sees the host still holds it, and nothing is owed any more.
    expect(calls).toEqual({ read: 3, write: 1 });
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "31" }]);
    w.now.value += NO_CI_GRACE_MS;
    await pass();
    expect(cr.body).toBe(BODY);
    expect(await record()).toMatchObject({ noCiLine: false, body: BODY });
  });
  it("a description a person edited keeps their words, and its record still shows it was edited", async () => {
    const edited = BODY.replace("Closing.", "Closing, by Priya.");
    const { w, cr, pass, record } = await described(edited);
    await pass();
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(cr.body).toContain("Closing, by Priya.");
    expect(said(cr.body)).toBe(1);
    // The record is not taken for the host's text: the next rewrite leaves the person's alone.
    expect((await record())?.body).not.toBe(cr.body);
    expect((await record())?.body).not.toContain("by Priya");
  });
  it("a description without Rovara's block is left alone and not read again", async () => {
    const { w, cr, pass, calls } = await described("My own words.");
    await pass();
    w.now.value = CLOCK + WAIT;
    await pass();
    w.now.value += NO_CI_GRACE_MS;
    await pass();
    expect(cr.body).toBe("My own words.");
    expect(calls).toEqual({ read: 1, write: 0 });
  });
  it("a host that refuses is asked again after a growing wait, never given up on, and the tracking pass still settles", async () => {
    let refuse = false;
    const { w, pr, cr, pass, calls, row } = await described(BODY, { refuse: () => refuse });
    await pass();
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(said(cr.body)).toBe(1);
    // CI passes, and the host refuses the removal for four hours.
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "31" }]);
    refuse = true;
    const before = calls.write;
    for (let minute = 0; minute < 240; minute += 5) { w.now.value += 5 * 60_000; await pass(); }
    expect(await row()).toMatchObject({ ci: "passing" });
    expect(said(cr.body)).toBe(1);
    expect(calls.write - before).toBeGreaterThan(5);
    expect(calls.write - before).toBeLessThan(15);
    // Kills: a limit of tries that leaves an untrue line for good.
    refuse = false;
    w.now.value += 61 * 60_000;
    await pass();
    expect(cr.body).toBe(BODY);
  });
  it("a repository with no workflow files never gets the line (it has no CI, so nothing failed to run)", async () => {
    const { w, pr, cr, pass, row } = await described(BODY, { noWorkflows: true });
    pr.model.setChecks(pr.head, []);
    await pass();
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "none" });
    expect(cr.body).toBe(BODY);
  });

  /** The line's own function over the same world, with a hook that runs at a named step. */
  async function line(hooks: { beforeWrite?: () => Promise<void>; afterFirstRead?: () => Promise<void> } = {}) {
    const world = await described();
    const { w, pr, cr } = world;
    const host = (await w.host.repository("web", 1, pr.repositoryId, ORG))!.codeHost;
    let reads = 0;
    const sink = (over: Partial<NoCiLineSink> = {}): NoCiLineSink => ({
      host: {
        getChangeRequest: async (...a) => { const found = await host.getChangeRequest(...a); reads += 1; if (reads === 1) await hooks.afterFirstRead?.(); return found; },
        updateChangeRequest: async (...a) => { const run = hooks.beforeWrite; delete hooks.beforeWrite; await run?.(); await host.updateChangeRequest(...a); },
      },
      store: w.store, companyId: ORG, workspaceId: "ws-1", repositoryId: pr.repositoryId, number: pr.number, scope: { orgId: ORG },
      ref: { repository: { url: "https://github.com/acme/app" }, id: String(pr.number), url: pr.model.crUrl(String(pr.number)) }, now: () => w.now.value, ...over,
    });
    const key = pullRequestRecordKey((await workspaceKeys({ store: w.store, companyId: ORG }, "ws-1")).workspaceKey, pr.repositoryId, pr.number);
    /** What `writeDescription` does: the host's text, then the record's. */
    const rewrite = async (body: string) => { cr.body = body; await w.store.update({ key, ops: [change.set("body", body)] }); };
    return { ...world, sink, rewrite };
  }
  const NEWER = BODY.replace("1 of 1 proven", "0 of 1 proven");
  it("a newer description written while the line is being written is never put back to the older one", async () => {
    for (const hook of ["beforeWrite", "afterFirstRead"] as const) {
      const hooks: Parameters<typeof line>[0] = {};
      const { w, cr, sink, rewrite, record } = await line(hooks);
      hooks[hook] = () => rewrite(NEWER);
      for (let pass = 0; pass < 3; pass += 1) { await syncNoCiLine(sink(), true); w.now.value += 6 * 60_000; }
      expect(cr.body, hook).toContain("0 of 1 proven");
      expect(said(cr.body), hook).toBe(1);
      expect(await record(), hook).toMatchObject({ body: cr.body, noCiLine: true });
      expect((await record())?.textOwedAt, hook).toBeUndefined();
    }
  });
  it("a write the host made but answered with an error is found again: the line goes when CI reports, and the record is in step", async () => {
    const { w, cr, sink, record } = await line();
    const { host } = sink();
    const lost = { ...host, updateChangeRequest: async (...a: Parameters<typeof host.updateChangeRequest>) => { await host.updateChangeRequest(...a); throw new Error("timeout"); } };
    expect(await syncNoCiLine(sink({ host: lost }), true)).toBe("failed");
    expect(said(cr.body)).toBe(1);
    expect(await record()).toMatchObject({ body: cr.body, noCiLine: true, textTries: 1 });
    expect((await record())?.textOwedAt).toBeDefined();
    expect(await syncNoCiLine(sink(), false)).toBe("written");
    expect(cr.body).toBe(BODY);
    w.now.value += 6 * 60_000;
    expect(await syncNoCiLine(sink(), false)).toBe("settled");
    expect(await record()).toMatchObject({ body: BODY, noCiLine: false });
    expect((await record())?.textOwedAt).toBeUndefined();
  });
  it("a rewrite that started before the line was taken out and landed after is corrected", async () => {
    const { cr, sink, rewrite } = await line();
    await syncNoCiLine(sink(), true);
    const withLine = cr.body;
    await syncNoCiLine(sink(), false);
    await rewrite(withLine);
    await syncNoCiLine(sink(), false);
    expect(cr.body).toBe(BODY);
  });
  it("an ended pull request is not written, and a pass limit goes up with the line still owed", async () => {
    const { cr, sink, record } = await line();
    const limit = Object.assign(new Error("budget"), { name: "GithubBudgetExhaustedError" });
    await expect(syncNoCiLine(sink({ budget: { beforeRequest: () => { throw limit; } } as never }), true)).rejects.toBe(limit);
    expect(await record()).toMatchObject({ noCiLine: true, textOwedAt: expect.any(String) as string });
    expect((await record())?.textTries).toBeUndefined();
    cr.state = "closed";
    expect(await syncNoCiLine(sink(), true)).toBe("settled");
    expect(cr.body).toBe(BODY);
  });
});

describe("end to end: a workflow that never runs on a pull request, nothing reports, fifteen minutes pass", () => {
  it("waits as pending and a draft for fourteen minutes, then Rovara takes the pull request out of draft and says 'No CI ran on this pull request'", async () => {
    const { w, cr, pass, row } = await pushOnlyWorld();
    await pass();
    expect(await row()).toMatchObject({ ci: "pending", draft: true });
    for (const minutes of [5, 10, 14]) {
      w.now.value = CLOCK + minutes * 60_000;
      await pass();
      expect(await row(), `at ${String(minutes)} minutes`).toMatchObject({ ci: "pending", draft: true, checksEverSeen: false });
      expect(cr.draft).toBe(true);
    }
    expect(w.milestones.written.filter((entry) => entry.kind === "pr_ready")).toHaveLength(0);
    w.now.value = CLOCK + WAIT;
    await pass();
    const settled = await row();
    expect(settled).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran", checksEverSeen: false, draft: false });
    expect(cr.draft).toBe(false);
    const ready = w.milestones.written.filter((entry) => entry.kind === "pr_ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]!.text).toContain("No CI ran on this pull request: only Rovara's own checks ran.");
    expect(ready[0]!.text).not.toContain("No CI on this repository");
    // Never a CI pass: the stored reading is `none`, which Merge treats as "its own checks and reviews must have passed on this head".
    expect(settled["ci"]).not.toBe("passing");
    expect(readyToMerge({ ...(settled as unknown as MergeTrackingItem) }, "not_passed")).toBe(false);
  });

  it("the settled answer survives re-reads that show only Rovara's own Check, then a late FAILING check takes readiness away", async () => {
    const { w, pr, pass, row } = await pushOnlyWorld();
    const start = CLOCK;
    await pass();
    w.now.value = start + WAIT;
    await pass();
    const settled = await row();
    expect(settled).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran", draft: false });
    // Rovara's own Check is on the head now; re-reads a sweep apart keep the answer, its reason and the one ready line.
    expect(pr.model.checksOf(pr.head).some((entry) => entry.name === ROVARA_CHECK_NAME)).toBe(true);
    for (let read = 0; read < 3; read += 1) {
      w.now.value += NO_CI_GRACE_MS;
      await pass();
      expect(await row(), `re-read ${String(read + 1)}`).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran", checksEverSeen: false });
    }
    expect((await row())["readyAt"]).toBe(settled["readyAt"]);
    expect(w.milestones.written.filter((entry) => entry.kind === "pr_ready")).toHaveLength(1);
    expect(readyToMerge(await row() as unknown as MergeTrackingItem, "passed")).toBe(true);
    // A check of the customer's reports late, on the same head, and fails.
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "failure", required: false, url: "", runId: "31" }]);
    w.now.value += NO_CI_GRACE_MS;
    await pass();
    const failed = await row();
    expect(failed).toMatchObject({ ci: "failing", checksEverSeen: true, headSha: pr.head, failingChecks: ["unit"] });
    expect(failed["ciNoneReason"]).toBeUndefined();
    expect(readyToMerge(failed as unknown as MergeTrackingItem, "passed")).toBe(false);
    expect(noCiSettled(failed as unknown as MergeTrackingItem)).toBe(false);
    // And if its checks vanish again the pull request waits (the repository has CI that reported once); it is never "no CI" again.
    pr.model.setChecks(pr.head, []);
    w.now.value += 10 * WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "pending", checksEverSeen: true });
    expect((await row())["ciNoneReason"]).toBeUndefined();
  });

  it("a late PASSING or still-running check is read normally too", async () => {
    for (const [next, expected] of [[running, "pending"], [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "32" }, "passing"]] as const) {
      const { w, pr, pass, row } = await pushOnlyWorld();
      await pass();
      w.now.value = CLOCK + WAIT;
      await pass();
      expect(await row()).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
      pr.model.setChecks(pr.head, [next]);
      w.now.value += NO_CI_GRACE_MS;
      await pass();
      expect(await row()).toMatchObject({ ci: expected, checksEverSeen: true });
    }
  });

  it("a check that reports inside the fifteen minutes is read normally and the pull request is never 'no CI'", async () => {
    const { w, pr, cr, pass, row } = await pushOnlyWorld();
    await pass();
    pr.model.setChecks(pr.head, [running]);
    w.now.value = CLOCK + 10 * 60_000;
    await pass();
    expect(await row()).toMatchObject({ ci: "pending", checksEverSeen: true });
    pr.model.setChecks(pr.head, []);
    w.now.value += 2 * WAIT;
    await pass();
    expect(await row()).toMatchObject({ ci: "pending", checksEverSeen: true });
    expect(cr.draft).toBe(true);
  });

  it("where the base requires a check, nothing reported is required_missing as before, not 'nothing ran'", async () => {
    const w = await mergeWorld({
      codeHost: (model) => {
        const host = hostWithWorkflowFiles()(model);
        const read = host.changeRequestStatus.bind(host);
        return Object.create(host, { changeRequestStatus: { value: async (...args: Parameters<typeof read>) => ({ ...(await read(...args)), requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true }) } }) as CodeHost;
      },
    });
    const pr = w.prs[0]!;
    pr.model.setChecks(pr.head, []);
    await trackPullRequest(w.tracking, TASK_ID);
    w.now.value += WAIT;
    await trackPullRequest(w.tracking, TASK_ID);
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "required_missing", ciMissingChecks: ["deploy-gate"] });
    expect((await w.trackingOf(pr))!["ciNoneReason"]).toBeUndefined();
  });

  it("the merge press reads the same CI as the view: it refuses in 'nothing ran' words until Rovara's own checks and reviews have passed on this head", async () => {
    const { w, pr, pass } = await pushOnlyWorld();
    await pass();
    w.now.value = CLOCK + WAIT;
    await pass();
    expect(await w.trackingOf(pr)).toMatchObject({ ci: "none", ciNoneReason: "nothing_ran" });
    const prepared = await w.prepare();
    const refused = await pressAsOwner({ ...w.deps, requirePassingCi: true }, prepared).then(() => "merged", (error: Error) => error.message);
    expect(refused).toContain(M.noCiRan);
    expect(refused).not.toContain(NOT_REPO_WORDS);
    expect(pr.model.getChangeRequest(String(pr.number)).state).toBe("open");
  });

  it("a head with no workflow files at all keeps today's behaviour exactly: none after one sweep interval, no reason, 'No CI on this repository'", async () => {
    const w = await mergeWorld();
    const pr = w.prs[0]!;
    pr.model.setChecks(pr.head, []);
    pr.model.getChangeRequest(String(pr.number)).draft = true;
    await trackPullRequest(w.tracking, TASK_ID);
    w.now.value += NO_CI_GRACE_MS;
    await trackPullRequest(w.tracking, TASK_ID);
    const row = (await w.trackingOf(pr))!;
    expect(row).toMatchObject({ ci: "none", draft: false });
    expect(row["ciNoneReason"]).toBeUndefined();
    const ready = w.milestones.written.filter((entry) => entry.kind === "pr_ready");
    expect(ready[0]!.text).toContain("No CI on this repository: only Rovara's own checks ran.");
    expect(ready[0]!.text).not.toContain(CI_NOTHING_RAN_WORDS);
  });
});
