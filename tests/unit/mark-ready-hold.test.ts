// MARK-READY: a draft Rovara does not take out of draft says why. The tracking pass logs which condition held it (the autonomy, a head that is not Rovara's, GitHub refusing the step) and records it on the item, and the
// merge refusal says it in plain words. Nothing here changes what the autonomy allows: the same drafts stay drafts as before.
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_AGENT_GUARDRAILS, MERGE_NOT_READY_MESSAGES as M, ReadyHoldSchema, agentGuardrailsKey, agentXError, mergeTrackingKey, type JsonValue } from "@agentx/contracts";
import { NO_CI_GRACE_MS, mergeStateOf, readMergeTracking, refusalDetailOf, registerMergeActionDecider, trackPullRequest, trackingItemOf } from "../../packages/broker/src/core/merge/index.js";
import { mergeReadiness, type MergePullRequestFacts, type ReadinessInput } from "../../packages/broker/src/core/merge/merge.js";
import { hostedAutonomy } from "../../packages/broker/src/core-host/reviewer-authority.js";
import { sweepLogEntryOf } from "../../packages/broker/src/aws/core-job-services.js";
import { installBranchSyncDeciders, uninstallBranchSyncDeciders } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { createMergeTrackingService, createMilestoneService } from "../../packages/broker/src/services/merge-tracking.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { ORG, TASK_ID, mergeWorld, wrapStore } from "../support/merge-world.js";
import { createHarness } from "../support/task-flow-harness.js";
import { host } from "../support/service-host.js";

afterEach(() => uninstallBranchSyncDeciders());

type Logged = { event: string; fields: Record<string, unknown> };

/** The service host's one pull request as a no-CI draft, tracked by the real service whose flow answers `autonomy` as given (the company's reader: `hostedAutonomy` or a stub). */
async function hostedDraft(autonomy: NonNullable<Parameters<typeof createMergeTrackingService>[0]["flow"]["autonomy"]>) {
  installBranchSyncDeciders(registerMergeActionDecider);
  const w = await host();
  const pr = w.world.prs[0]!;
  pr.model.setChecks(pr.head, []);
  pr.model.getChangeRequest(String(pr.number)).draft = true;
  const logged: Logged[] = [];
  const tracking = createMergeTrackingService({
    flow: { ...w.h.deps, autonomy }, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms,
    log: (entry) => { const kept = sweepLogEntryOf(entry); if (kept !== undefined) logged.push({ event: String(kept["event"]), fields: kept }); },
  });
  // Two passes, a grace period apart, read the repository as "No CI" (the first is only "pending").
  const sweep = async () => { w.clock.ms += NO_CI_GRACE_MS + 1_000; await tracking.sweep({ budgetMs: 5_000 }); };
  const draft = () => pr.model.getChangeRequest(String(pr.number)).draft;
  const item = async () => (await readMergeTracking(w.h.store, TASK_ID, ORG))[0]!;
  const words = async () => (await mergeStateOf(w.world.deps, (await w.world.task()), await readMergeTracking(w.h.store, TASK_ID, ORG), "owner-1"))!.view.message;
  return { w, pr, logged, sweep, draft, item, words };
}

describe("a no-CI draft held by the autonomy says so (logged, recorded, and in the refusal's words)", () => {
  it("suggest only: stays a draft, the log names the autonomy, the item records it, the page says it", async () => {
    const { sweep, draft, logged, item, words } = await hostedDraft(async () => ({ autonomy: "suggest" }));
    await sweep(); await sweep();
    expect(draft()).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_autonomy")).toMatchObject([{ event: "merge_tracking.ready_held_autonomy", fields: { taskId: TASK_ID, number: 1, reason: "autonomy_suggest", autonomy: "suggest" } }]);
    expect((await item()).readyHold).toEqual({ reason: "autonomy_suggest" });
    expect(await words()).toBe("Rovara can't mark the pull request ready: what Rovara may do is set to Suggest only, so it only proposes. A company admin can change that under Admin, then Settings, What Rovara may do. You can also mark it ready on GitHub.");
    expect(await words()).not.toMatch(/AI permission|\u2014/u);
  });
  it("a setting that cannot be read (the flow says unreadable): stays a draft, logged with the error class and code, recorded, said", async () => {
    const { sweep, draft, logged, item, words } = await hostedDraft(async () => ({ autonomy: "suggest", unreadable: true }));
    await sweep(); await sweep();
    expect(draft()).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_autonomy")).toMatchObject([{ event: "merge_tracking.ready_held_autonomy", fields: { reason: "autonomy_unreadable", error: "AgentXError", code: "RUNTIME_UNAVAILABLE" } }]);
    expect((await item()).readyHold).toEqual({ reason: "autonomy_unreadable" });
    expect(await words()).toContain("couldn't read what Rovara may do (Admin, then Settings, What Rovara may do)");
    expect(await words()).toContain("It will try again");
  });
  it("a task tied to no company (the flow says noCompany): its own reason and honest words, not 'unreadable' and not 'it will try again'", async () => {
    const { sweep, draft, logged, item, words } = await hostedDraft(async () => ({ autonomy: "suggest", noCompany: true }));
    await sweep(); await sweep();
    expect(draft()).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_autonomy")).toMatchObject([{ event: "merge_tracking.ready_held_autonomy", fields: { reason: "autonomy_no_company", error: "AgentXError", code: "FORBIDDEN" } }]);
    expect((await item()).readyHold).toEqual({ reason: "autonomy_no_company" });
    expect(ReadyHoldSchema.safeParse({ reason: "autonomy_no_company" }).success).toBe(true);
    const said = await words();
    expect(said).toBe(M.readyHeld({ reason: "autonomy_no_company" }));
    expect(said).toContain("isn't tied to a company");
    expect(said).not.toMatch(/try again\b(?!\s+won't)|couldn't read|\u2014/iu);
    expect(M.readyHeld({ reason: "autonomy_unreadable" })).not.toBe(said);
  });
  it("rollback: the no-company hold is STORED in a shape the build before it reads, and a stored hold this build cannot read drops only the hold", async () => {
    const { w, sweep, item } = await hostedDraft(async () => ({ autonomy: "suggest", noCompany: true }));
    await sweep(); await sweep();
    const key = mergeTrackingKey(TASK_ID, w.world.prs[0]!.repositoryId, w.world.prs[0]!.number);
    const raw = (await w.h.store.get(key))!;
    // The hold reasons of the first build that stored holds (strict enum): a reason outside them would make that build read no item and then fail to create one (tracking stuck).
    const olderHold = z.object({ reason: z.enum(["autonomy_suggest", "autonomy_unreadable", "head_not_rovara", "mark_ready_refused"]), detail: z.string().min(1).max(120).optional() }).strict();
    expect(olderHold.safeParse(raw["readyHold"]).success).toBe(true);
    expect(raw["readyHold"]).toEqual({ reason: "autonomy_unreadable", detail: "autonomy_no_company" });
    expect((await item()).readyHold).toEqual({ reason: "autonomy_no_company" });
    // A hold reason from a later build: this build still reads the item (without the hold), so tracking goes on.
    await w.h.store.put({ item: { ...raw, readyHold: { reason: "a_later_reason" } } });
    expect(trackingItemOf(await w.h.store.get(key), ORG, TASK_ID)).toMatchObject({ taskId: TASK_ID, ci: raw["ci"] });
    expect(trackingItemOf(await w.h.store.get(key), ORG, TASK_ID)!.readyHold).toBeUndefined();
  });
  it("a guardrails read that throws (the hosted reader): the same hold, and nothing from the error's message is logged", async () => {
    const throwing = { get: async () => { throw new Error("private-canary ghs_SECRET"); } } as never;
    const { sweep, draft, logged, item, words } = await hostedDraft(hostedAutonomy({ store: throwing, companyId: ORG }));
    await sweep(); await sweep();
    expect(draft()).toBe(true);
    expect((await item()).readyHold).toEqual({ reason: "autonomy_unreadable" });
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_autonomy")).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toMatch(/canary|ghs_/u);
    expect(await words()).toBe(M.readyHeld({ reason: "autonomy_unreadable" }));
  });
  it("prepare: marked ready, no hold on the item, no hold logged, and the ready time is recorded", async () => {
    const { sweep, draft, logged, item, words } = await hostedDraft(async () => ({ autonomy: "prepare" }));
    await sweep(); await sweep();
    expect(draft()).toBe(false);
    const stored = await item();
    expect(stored.readyHold).toBeUndefined();
    expect(stored.readyAt).toBeDefined();
    expect(logged.filter((entry) => entry.event.startsWith("merge_tracking.ready_held"))).toEqual([]);
    expect(String(await words())).not.toMatch(/can't mark the pull request ready/u);
  });
  it("a hold is logged when it first appears, not on every pass", async () => {
    const { sweep, logged } = await hostedDraft(async () => ({ autonomy: "suggest" }));
    await sweep(); await sweep(); await sweep(); await sweep();
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_autonomy")).toHaveLength(1);
  });
  it("raising the autonomy clears the hold: the draft is marked ready and the item no longer holds it", async () => {
    const level = { now: "suggest" as "suggest" | "prepare" };
    const { sweep, draft, item } = await hostedDraft(async () => ({ autonomy: level.now }));
    await sweep(); await sweep();
    expect((await item()).readyHold).toEqual({ reason: "autonomy_suggest" });
    level.now = "prepare";
    await sweep(); await sweep();
    expect(draft()).toBe(false);
    expect((await item()).readyHold).toBeUndefined();
  });
});

describe("the hosted guardrails reader, end to end", () => {
  const storeAt = async (maxAutonomy?: string) => {
    const store = createHarness().store;
    if (maxAutonomy !== undefined) await store.put({ item: { ...agentGuardrailsKey(ORG), revision: 1, guardrails: JSON.parse(JSON.stringify({ ...DEFAULT_AGENT_GUARDRAILS, maxAutonomy })) as JsonValue } });
    return store;
  };
  it("a company saved at suggest holds the draft", async () => {
    const held = await hostedDraft(hostedAutonomy({ store: await storeAt("suggest"), companyId: ORG }));
    await held.sweep(); await held.sweep();
    expect(held.draft()).toBe(true);
    expect((await held.item()).readyHold).toEqual({ reason: "autonomy_suggest" });
  });
  it("a company that never saved its guardrails is on prepare and the draft is marked ready", async () => {
    const fresh = await hostedDraft(hostedAutonomy({ store: await storeAt(), companyId: ORG }));
    await fresh.sweep(); await fresh.sweep();
    expect(fresh.draft()).toBe(false);
    expect((await fresh.item()).readyHold).toBeUndefined();
  });
});

describe("a head Rovara did not record holds the draft and says so", () => {
  it("a person's push after Rovara: logged, recorded, said", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    const cr = pr.model.getChangeRequest(String(pr.number));
    cr.draft = true;
    // The new head has passing checks (a head a person pushed never reads as "No CI": it is pending until checks report), so only the head is what holds it.
    const head = pr.model.commit(cr.sourceBranch, { "src/b.ts": "export const b = 2;\n" });
    pr.model.setChecks(head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" }]);
    const logged: Logged[] = [];
    const deps = { ...world.tracking, log: (event: string, fields: Record<string, unknown>) => { const kept = sweepLogEntryOf({ event, ...fields }); if (kept !== undefined) logged.push({ event, fields: kept }); } };
    await trackPullRequest(deps, TASK_ID);
    expect(cr.draft).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_head")).toMatchObject([{ event: "merge_tracking.ready_held_head", fields: { taskId: TASK_ID, number: pr.number, reason: "head_not_rovara", detail: "head differs from the recorded one" } }]);
    expect(await world.trackingOf(pr)).toMatchObject({ headByRovara: false, readyHold: { reason: "head_not_rovara" } });
    const state = await mergeStateOf(world.deps, await world.task(), await readMergeTracking(world.store, TASK_ID, ORG), "owner-1");
    expect(state!.view.message).toBe(M.readyHeld({ reason: "head_not_rovara" }));
  });
});

describe("a pull request with no recorded head at all says so (the log's detail is reachable)", () => {
  it("a workflow record without a head and no recorded head: held, logged as 'no head recorded', never as 'differs'", async () => {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    const cr = pr.model.getChangeRequest(String(pr.number));
    cr.draft = true;
    pr.model.setChecks(pr.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" }]);
    const stored = (await world.task()).workflow.pullRequests ?? [];
    await world.setWorkflow({ pullRequests: stored.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "headSha"))) });
    const logged: Logged[] = [];
    const deps = { ...world.tracking, recordedHead: async () => undefined, log: (event: string, fields: Record<string, unknown>) => { const kept = sweepLogEntryOf({ event, ...fields }); if (kept !== undefined) logged.push({ event, fields: kept }); } };
    await trackPullRequest(deps, TASK_ID);
    expect(cr.draft).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.ready_held_head")).toMatchObject([{ fields: { reason: "head_not_rovara", detail: "no head recorded" } }]);
    expect(await world.trackingOf(pr)).toMatchObject({ headByRovara: false, readyHold: { reason: "head_not_rovara" } });
  });
});

describe("GitHub refusing to mark ready is surfaced and tried again", () => {
  /** A draft with no CI whose host throws on `markReady` for as long as `failing.on` is set. */
  async function refusing(error: () => Error) {
    const world = await mergeWorld();
    const pr = world.prs[0]!;
    pr.model.setChecks(pr.head, []);
    pr.model.getChangeRequest(String(pr.number)).draft = true;
    const failing = { on: true, calls: 0 };
    const repository: typeof world.tracking.repository = async (...args) => {
      const home = await world.tracking.repository(...args);
      if (home === undefined) return home;
      return { ...home, codeHost: wrapStore(home.codeHost, { markReady: async (...rest: Parameters<NonNullable<typeof home.codeHost.markReady>>) => { failing.calls += 1; if (failing.on) throw error(); return home.codeHost.markReady!(...rest); } }) };
    };
    const logged: Logged[] = [];
    const deps = { ...world.tracking, repository, log: (event: string, fields: Record<string, unknown>) => { const kept = sweepLogEntryOf({ event, ...fields }); if (kept !== undefined) logged.push({ event, fields: kept }); } };
    const pass = async () => { world.now.value += NO_CI_GRACE_MS; await trackPullRequest(deps, TASK_ID); };
    const draft = () => pr.model.getChangeRequest(String(pr.number)).draft;
    return { world, pr, failing, logged, pass, draft, deps };
  }

  it("an AgentXError from markReady: logged with its code and short detail (never its message), recorded, said, and the next pass tries again", async () => {
    const { world, pr, failing, logged, pass, draft, deps } = await refusing(() => agentXError("RUNTIME_UNAVAILABLE", "GitHub pull request lookup failed with HTTP 403 private-canary ghs_SECRET"));
    await trackPullRequest(deps, TASK_ID);
    await pass();
    expect(draft()).toBe(true);
    expect(logged.filter((entry) => entry.event === "merge_tracking.step_refused")).toMatchObject([{ event: "merge_tracking.step_refused", fields: { taskId: TASK_ID, number: pr.number, step: "mark_ready", code: "RUNTIME_UNAVAILABLE", detail: "it answered HTTP 403" } }]);
    expect(JSON.stringify(logged)).not.toMatch(/canary|ghs_/u);
    expect(await world.trackingOf(pr)).toMatchObject({ draft: true, readyHold: { reason: "mark_ready_refused", detail: "it answered HTTP 403" } });
    expect(await world.trackingOf(pr)).not.toHaveProperty("readyAt");
    const state = await mergeStateOf(world.deps, await world.task(), await readMergeTracking(world.store, TASK_ID, ORG), "owner-1");
    expect(state!.view.message).toBe("Rovara tried to mark the pull request ready but GitHub refused: it answered HTTP 403. You can mark it ready on GitHub.");
    // Retried as before: still refused on the next pass (another attempt, another line), then GitHub lets it through and the hold goes.
    const before = failing.calls;
    await pass();
    expect(failing.calls).toBeGreaterThan(before);
    failing.on = false;
    await pass();
    expect(draft()).toBe(false);
    const stored = await world.trackingOf(pr);
    expect(stored).not.toHaveProperty("readyHold");
    expect(stored).toHaveProperty("readyAt");
  });
  it("a GraphQL error type is kept as a fixed word; an error with nothing to say reads 'it returned an error'", async () => {
    expect(refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub feedback read refused: thread lookup incomplete (FORBIDDEN)"))).toBe("the Rovara GitHub app does not have the access it needs");
    expect(refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub feedback read refused: thread lookup incomplete (NOT_FOUND, FORBIDDEN)"))).toBe("the Rovara GitHub app does not have the access it needs");
    expect(refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub feedback read refused: thread lookup incomplete (NOT_FOUND, RATE_LIMITED)"))).toBe("it answered NOT_FOUND, RATE_LIMITED");
    expect(refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub did not take the pull request out of draft"))).toBe("it left the pull request a draft");
    // Three long types would pass the schema's 120 characters and make the stored item unreadable: only the first is kept, and the hold still parses.
    const long = `${"A".repeat(40)}, ${"B".repeat(40)}, ${"C".repeat(40)}`;
    const detail = refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", `GitHub feedback read refused: thread lookup incomplete (${long})`));
    expect(detail).toBe(`it answered ${"A".repeat(40)}`);
    expect(ReadyHoldSchema.safeParse({ reason: "mark_ready_refused", detail }).success).toBe(true);
    expect(refusalDetailOf(agentXError("GITHUB_NOT_CONNECTED", "secret words"))).toBe("the Rovara GitHub app does not have the access it needs");
    expect(refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "something else with a path /home/x"))).toBe("it returned an error");
  });
  it("a configuration error is still not swallowed", async () => {
    const { deps, pass } = await refusing(() => agentXError("CONFIG_INVALID", "bad"));
    await trackPullRequest(deps, TASK_ID);
    await expect(pass()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
  it("a successful markReady records readyAt and no hold", async () => {
    const { world, pr, failing, pass, draft, deps } = await refusing(() => new Error("unused"));
    failing.on = false;
    await trackPullRequest(deps, TASK_ID);
    await pass();
    expect(draft()).toBe(false);
    const stored = await world.trackingOf(pr);
    expect(stored).toHaveProperty("readyAt");
    expect(stored).not.toHaveProperty("readyHold");
  });
});

describe("the words and the job's log", () => {
  const facts = (overrides: Partial<MergePullRequestFacts>): MergePullRequestFacts => ({
    repositoryId: "app", number: 1, headSha: "a".repeat(40), state: "open", draft: true, baseBranch: "main", ci: "none", branch: "up_to_date", behindRequired: false, ...overrides,
  });
  const input = (pr: MergePullRequestFacts): ReadinessInput => ({
    pullRequests: [pr], approvals: new Map([["app#1", { approved: true as const, commitId: "a".repeat(40), by: { hostUserId: "1", login: "priya" }, approvers: [{ hostUserId: "1", login: "priya" }] }]]),
    workflow: { stage: "WAIT_FOR_MERGE", state: "WAITING" }, recordedBases: new Map([["app#1", "main"]]), presser: { hostUserId: "2" }, allowSelfApproval: true, requesterName: "Priya",
  });
  it("a draft nothing holds keeps the existing words; a held draft says its reason; no em dash anywhere", () => {
    expect(mergeReadiness(input(facts({})))).toEqual({ ready: false, message: M.draftNoCi });
    expect(mergeReadiness(input(facts({ ci: "passing" })))).toEqual({ ready: false, message: M.draft });
    for (const hold of [{ reason: "autonomy_suggest" }, { reason: "autonomy_unreadable" }, { reason: "autonomy_no_company" }, { reason: "head_not_rovara" }, { reason: "mark_ready_refused", detail: "it answered HTTP 403" }, { reason: "mark_ready_refused" }] as const) {
      expect(mergeReadiness(input(facts({ readyHold: hold })))).toEqual({ ready: false, message: M.readyHeld(hold) });
      expect(M.readyHeld(hold)).not.toMatch(/—|–/u);
    }
    // GitHub's FORBIDDEN reads in plain words: Rovara's GitHub app lacked the access, and the person may mark it ready on GitHub.
    const forbidden = { reason: "mark_ready_refused", detail: refusalDetailOf(agentXError("RUNTIME_UNAVAILABLE", "GitHub feedback read refused: thread lookup incomplete (FORBIDDEN)")) } as const;
    expect(M.readyHeld(forbidden)).toBe("Rovara tried to mark the pull request ready but GitHub refused: the Rovara GitHub app does not have the access it needs. You can mark it ready on GitHub.");
    // A pull request a person marked ready is not held: the stored hold is only read for a draft.
    expect(mergeReadiness(input(facts({ draft: false, ci: "passing", readyHold: { reason: "autonomy_suggest" } }))).ready).toBe(true);
  });
  it("the deployed job forwards the hold and refusal lines with their fixed fields, and still drops anything else", () => {
    expect(sweepLogEntryOf({ component: "merge_tracking", event: "merge_tracking.step_refused", taskId: "t1", number: 7, step: "mark_ready", code: "RUNTIME_UNAVAILABLE", detail: "it answered HTTP 403", message: "free text", token: "ghs_SECRET" }))
      .toEqual({ component: "merge_tracking", event: "merge_tracking.step_refused", taskId: "t1", number: 7, step: "mark_ready", code: "RUNTIME_UNAVAILABLE", detail: "it answered HTTP 403" });
    expect(sweepLogEntryOf({ event: "merge_tracking.ready_held_autonomy", taskId: "t1", reason: "autonomy_suggest", autonomy: "suggest", nested: { a: 1 } })).toEqual({ event: "merge_tracking.ready_held_autonomy", taskId: "t1", reason: "autonomy_suggest", autonomy: "suggest" });
    expect(sweepLogEntryOf({ event: "merge_tracking.ready_held_head", taskId: "t1", reason: "head_not_rovara" })).toBeDefined();
    expect(sweepLogEntryOf({ event: "merge_tracking.autonomy_unreadable", taskId: "t1", error: "AgentXError" })).toBeDefined();
    expect(sweepLogEntryOf({ event: "merge_tracking.pass_failed", taskId: "t1" })).toBeUndefined();
  });
});
