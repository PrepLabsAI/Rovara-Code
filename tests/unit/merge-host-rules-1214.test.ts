// Retest defect 6 (owner 2026-12-14): the merge card said "READY TO MERGE" with a blue Merge for a pull request GitHub refuses (its branch rule needs an approving review); the refusal only appeared after pressing, and was gone after a reload.
// Now the code host's own merge rules are read with the head (`hostHold` on the tracking item, per head, rewritten when a webhook wakes the pass), folded into the ONE merge ask table as `host_blocked`, and said the same way on the task
// page, a list row, Slack and Linear: a Merge that is not offered, no one-press merge, the reason kept after a reload. An unknown host state is never ready. Rovara never works around the rule.
import { describe, expect, it } from "vitest";
import {
  MERGE_HOST_HEADLINES, MERGE_NOT_READY_MESSAGES as M, TASK_VIEW_HEADLINE_MAX, MergeAskSchema, TaskViewSchema, mergeAskOf, withMergeAsk, EMPTY_PROOF,
  type ChangeRequestStatus, type MergeHostHoldState, type ProofRequirement, type ProofSummary, type TaskView, type TaskViewCore,
} from "../../packages/contracts/src/index.js";
import { HOST_UNKNOWN_RECHECK_MS, readHostHold } from "../../packages/broker/src/core/merge/host-hold.js";
import { publicTrackingItem, trackPullRequest, trackTask, trackingItemOf } from "../../packages/broker/src/core/merge/index.js";
import { mergeHostHoldOf } from "../../packages/broker/src/core/task-view/facts.js";
import { assembleTaskView } from "../../packages/broker/src/core/task-view/view-record.js";
import { mergeRowOf, needsOf, taskPagePath, MERGE_HOST_HELD_WORDS } from "../../packages/broker/src/core/task-view/view-more.js";
import { renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { ORG, TASK_ID, githubShapedHost, mergeWorld } from "../support/merge-world.js";
import { storedStandingsOf } from "../support/stored-standings.js";

const PR_URL = "https://github.com/acme/app/pull/1";
const NEEDS_REVIEW_WHY = `${M.hostNeedsReview} Open the pull request: ${PR_URL}`;

const PROVEN: ProofRequirement = { id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] };
const FAILED: ProofRequirement = { id: "2", text: "It fails", status: "not_proven", state: "failed", evidence: [] };
const PENDING: ProofRequirement = { id: "3", text: "Pending", status: "not_checked", state: "could_not_check", evidence: [], reason: "Rovara's test is being reviewed" };
const proofOf = (requirements: ProofRequirement[]): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks: [] });
const CLEAN = proofOf([PROVEN]);

const core = (): TaskViewCore => ({
  stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
  action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
  secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
});

const status = (overrides: Partial<ChangeRequestStatus> = {}): ChangeRequestStatus => ({
  id: "1", state: "open", draft: false, headRevision: "a".repeat(40), targetBranch: "main", mergeableState: "clean", mergeable: true, behindBy: 0, checks: [],
  requiredChecks: [], targetHasRequiredChecks: false, headDefinesChecks: false, requestedReviewers: 0, reviews: [], ...overrides,
});

describe("readHostHold: what the code host's own merge rules say", () => {
  const hold = (mergeableState: ChangeRequestStatus["mergeableState"], review: Parameters<typeof readHostHold>[1]["review"], ci: Parameters<typeof readHostHold>[1]["ci"] = "passing", state: ChangeRequestStatus["state"] = "open"): MergeHostHoldState =>
    readHostHold(status({ mergeableState, state }), { review, ci });
  it("the required-review case: blocked, checks fine, nobody who counts approved", () => {
    expect(hold("blocked", "not_requested")).toBe("needs_review");
    expect(hold("blocked", "requested")).toBe("needs_review");
    expect(hold("blocked", "not_requested", "none")).toBe("needs_review");
  });
  it("required checks pending, failing, missing or unreadable: the checks hold it, whatever the reviews say", () => {
    for (const ci of ["pending", "failing", "required_missing", "unreadable"] as const) expect(hold("blocked", "approved", ci), ci).toBe("checks_pending");
    expect(hold("blocked", "not_requested", "pending")).toBe("checks_pending");
  });
  it("blocked with an approval that counts is a rule Rovara cannot name; a request for changes is not a missing review", () => {
    expect(hold("blocked", "approved")).toBe("blocked");
    expect(hold("blocked", "changes_requested")).toBe("blocked");
  });
  it("mergeable: clean and unstable hold nothing", () => {
    expect(hold("clean", "approved")).toBe("clear");
    expect(hold("clean", "not_requested")).toBe("clear");
    expect(hold("unstable", "approved")).toBe("clear");
  });
  it("branch behind, a conflict and a draft are other gates' (Rovara's own), so the host's rules are not what holds them", () => {
    for (const state of ["behind", "conflicted", "draft"] as const) expect(hold(state, "not_requested"), state).toBe("clear");
  });
  it("an unknown host state is never ready, and neither is a state this code does not know", () => {
    expect(hold("unknown", "approved")).toBe("unknown");
    expect(readHostHold({ state: "open", mergeableState: "has_hooks" as never }, { review: "approved", ci: "passing" })).toBe("unknown");
  });
  it("a pull request that is not open holds nothing here", () => {
    expect(hold("blocked", "not_requested", "passing", "merged")).toBe("clear");
    expect(hold("unknown", "not_requested", "passing", "closed")).toBe("clear");
  });
});

describe("the tracking pass keeps the host's hold on the item, and reads an unknown state again soon", () => {
  const hostSaying = (patch: Partial<ChangeRequestStatus>) => (model: Parameters<typeof githubShapedHost>[0]) => {
    const host = githubShapedHost(model);
    const read = host.changeRequestStatus.bind(host);
    return Object.create(host, { changeRequestStatus: { value: async (...args: Parameters<typeof read>) => ({ ...(await read(...args)), ...patch }) } }) as typeof host;
  };
  it("blocked with no approval writes needs_review; the same pull request approved and clean writes clear", async () => {
    const world = await mergeWorld({ codeHost: hostSaying({ mergeableState: "blocked", reviews: [], requestedReviewers: 1 }) });
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(world.prs[0]!)).toMatchObject({ hostHold: "needs_review", review: "requested" });
    const open = await mergeWorld();
    await trackPullRequest(open.tracking, TASK_ID);
    expect(await open.trackingOf(open.prs[0]!)).toMatchObject({ hostHold: "clear", review: "approved" });
  });
  it("blocked while a required check has not passed writes checks_pending", async () => {
    const world = await mergeWorld({ codeHost: hostSaying({ mergeableState: "blocked", requiredChecks: [{ name: "deploy-gate" }], targetHasRequiredChecks: true }) });
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(world.prs[0]!)).toMatchObject({ hostHold: "checks_pending" });
  });
  it("an unknown merge state is written as unknown and the pass asks to run again in half a minute (a whole sweep is not waited)", async () => {
    const world = await mergeWorld({ codeHost: hostSaying({ mergeableState: "unknown" }) });
    const outcome = await trackTask(world.tracking, TASK_ID);
    expect(await world.trackingOf(world.prs[0]!)).toMatchObject({ hostHold: "unknown" });
    expect(outcome.recheckAt).toBe(world.now.value + HOST_UNKNOWN_RECHECK_MS);
    // A host that said something plain asks for no early read.
    const clear = await mergeWorld();
    expect((await trackTask(clear.tracking, TASK_ID)).recheckAt).toBeUndefined();
  });
  it("the hold follows the host: the review lands, the next pass writes clear", async () => {
    let blocked = true;
    const world = await mergeWorld({
      codeHost: (model) => {
        const host = githubShapedHost(model);
        const read = host.changeRequestStatus.bind(host);
        return Object.create(host, { changeRequestStatus: { value: async (...args: Parameters<typeof read>) => (blocked ? { ...(await read(...args)), mergeableState: "blocked", reviews: [] } : read(...args)) } }) as typeof host;
      },
    });
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(world.prs[0]!)).toMatchObject({ hostHold: "needs_review" });
    blocked = false;
    await trackPullRequest(world.tracking, TASK_ID);
    expect(await world.trackingOf(world.prs[0]!)).toMatchObject({ hostHold: "clear", review: "approved" });
  });
  it("is never sent to a client and an item written before the field reads as not read", async () => {
    const world = await mergeWorld();
    await world.seedTracking({ hostHold: "needs_review" });
    const item = trackingItemOf(await world.trackingOf(world.prs[0]!), ORG, TASK_ID)!;
    expect(item.hostHold).toBe("needs_review");
    expect("hostHold" in publicTrackingItem(item)).toBe(false);
    await world.seedTracking();
    expect(trackingItemOf(await world.trackingOf(world.prs[0]!), ORG, TASK_ID)!.hostHold).toBeUndefined();
  });
});

describe("mergeHostHoldOf: the view reads the kept hold, never GitHub", () => {
  const heldOf = async (overrides: Parameters<Awaited<ReturnType<typeof mergeWorld>>["seedTracking"]>[0]) => {
    const world = await mergeWorld();
    await world.seedTracking(overrides);
    const task = (await world.store.get({ pk: `DEVTASK#${TASK_ID}`, sk: "TASK" })) ?? (await world.task());
    return mergeHostHoldOf(world.store, ORG, task as never);
  };
  it("says the hold and the pull request's address; clear and not read say nothing", async () => {
    const held = await heldOf({ hostHold: "needs_review" });
    expect(held?.hostHold).toBe("needs_review");
    expect(held?.pullRequestUrl).toMatch(/^https:\/\//u);
    expect(await heldOf({ hostHold: "clear" })).toBeUndefined();
    expect(await heldOf({})).toBeUndefined();
  });
  it("an unknown state is a hold (never ready)", async () => {
    expect(await heldOf({ hostHold: "unknown" })).toMatchObject({ hostHold: "unknown" });
  });
  it("a merged pull request holds nothing", async () => {
    expect(await heldOf({ hostHold: "needs_review", state: "merged" })).toBeUndefined();
  });
});

describe("the merge ask table: host_blocked", () => {
  it("a required review: the merge core's own words (fix 5), no one-press merge, the quiet Merge, and the address beside the button", () => {
    const ask = mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: PR_URL });
    expect(ask).toMatchObject({ state: "host_blocked", oneTap: false, primary: false, ask: "Waiting on a GitHub review", headline: M.hostNeedsReview, whyNot: NEEDS_REVIEW_WHY });
    expect(ask.headline).toBe("GitHub needs an approving review before this can merge. Rovara never works around GitHub's rules, so get it approved on GitHub.");
    expect(/ready to merge/iu.test(ask.headline)).toBe(false);
    expect(`${ask.headline} ${ask.whyNot}`).not.toMatch(/bypass|override|force|admin/iu);
  });
  it("required checks pending, another rule, and an unknown state each have their own plain words; unknown is not ready", () => {
    expect(mergeAskOf(CLEAN, { hostHold: "checks_pending", pullRequestUrl: PR_URL })).toMatchObject({ headline: MERGE_HOST_HEADLINES.checks_pending, whyNot: `${MERGE_HOST_HEADLINES.checks_pending} Open the pull request: ${PR_URL}` });
    expect(mergeAskOf(CLEAN, { hostHold: "blocked", pullRequestUrl: PR_URL }).headline).toBe(MERGE_HOST_HEADLINES.blocked);
    const unknown = mergeAskOf(CLEAN, { hostHold: "unknown", pullRequestUrl: PR_URL });
    expect(unknown).toMatchObject({ state: "host_blocked", oneTap: false, primary: false, headline: MERGE_HOST_HEADLINES.unknown, ask: "Checking with GitHub" });
    expect(unknown.headline).toMatch(/not treating it as ready/u);
  });
  it("every headline fits the card (140) and every ask fits the row (80), so nothing is cut", () => {
    for (const hold of ["needs_review", "checks_pending", "blocked", "unknown"] as const) {
      const said = mergeAskOf(CLEAN, { hostHold: hold, pullRequestUrl: PR_URL });
      expect([...said.headline].length, hold).toBeLessThanOrEqual(TASK_VIEW_HEADLINE_MAX);
      expect([...said.whyNot!].length, hold).toBeLessThanOrEqual(200);
      expect(said.ask.length, hold).toBeLessThanOrEqual(80);
    }
  });
  it("without an address (or with one that is not plain https) the reason stands alone; an address that would cut the reason is left out", () => {
    expect(mergeAskOf(CLEAN, { hostHold: "needs_review" })).toMatchObject({ headline: M.hostNeedsReview, whyNot: M.hostNeedsReview });
    expect(mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: "javascript:alert(1)" }).whyNot).toBe(M.hostNeedsReview);
    expect(mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: `https://github.com/acme/app/pull/${"1".repeat(120)}` }).whyNot).toBe(M.hostNeedsReview);
  });
  it("no hold is today's table: a fully proven pull request is the one-tap primary Merge", () => {
    expect(mergeAskOf(CLEAN)).toMatchObject({ state: "proven", oneTap: true, primary: true });
  });
  it("it comes before how much is proven, but not before a test review being asked or a failed requirement", () => {
    expect(mergeAskOf(CLEAN, { hostHold: "needs_review" }).state).toBe("host_blocked");
    expect(mergeAskOf(proofOf([PROVEN, { ...PROVEN, id: "9", status: "not_checked", state: "could_not_check", evidence: [] }]), { hostHold: "needs_review" }).state).toBe("host_blocked");
    expect(mergeAskOf(proofOf([PROVEN, FAILED]), { hostHold: "needs_review" }).state).toBe("failed");
    expect(mergeAskOf(proofOf([PROVEN, PENDING]), { hostHold: "needs_review" }).state).toBe("checking");
  });
  it("the card keeps Merge in place but not pressable, with the reason, secondary; the other moves stay", () => {
    const card = withMergeAsk(core(), mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: PR_URL }));
    expect(card.headline).toBe(M.hostNeedsReview);
    expect(card.action).toMatchObject({ id: "task.merge", label: "Merge", allowed: false, kind: "secondary", whyNot: NEEDS_REVIEW_WHY });
    expect(card.mergeAsk).toMatchObject({ state: "host_blocked", oneTap: false });
    expect(card.secondary.map((action) => action.id)).toEqual(["task.close"]);
    expect("whyNot" in (card.mergeAsk ?? {})).toBe(false);
  });
  it("a reader who could not press Merge anyway keeps their own reason", () => {
    const other = { ...core(), action: { id: "task.merge", label: "Merge", allowed: false, whyNot: "Only the person who asked can merge." } };
    expect(withMergeAsk(other, mergeAskOf(CLEAN, { hostHold: "needs_review" })).action).toMatchObject({ allowed: false, whyNot: "Only the person who asked can merge." });
  });
  it("the reason is kept in the view a reload reads (it comes from the record, not from the press), and survives the wire", () => {
    const record = { taskId: TASK_ID, project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: "2026-12-14T12:36:00.000Z", client: "app", origin: "web", workflow: undefined } as never;
    const view = assembleTaskView(record, core(), { proof: CLEAN, mergeAsk: mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: PR_URL }) });
    const read = TaskViewSchema.parse(JSON.parse(JSON.stringify(view)));
    expect(read.headline).toBe(M.hostNeedsReview);
    expect(read.action).toMatchObject({ id: "task.merge", allowed: false, kind: "secondary", whyNot: NEEDS_REVIEW_WHY });
    expect(read.mergeAsk).toMatchObject({ state: "host_blocked", oneTap: false });
  });
  it("an older reader that does not know the state reads it as could-not-check and never one tap", () => {
    expect(MergeAskSchema.parse({ state: "host_blocked", ask: "Waiting on a GitHub review", oneTap: true, openLabel: "Open the task" })).toMatchObject({ state: "host_blocked", oneTap: false });
    expect(MergeAskSchema.parse({ state: "a_future_state", ask: "x", oneTap: true, openLabel: "y" })).toMatchObject({ state: "could_not_check", oneTap: false });
  });
});

describe("every surface says the same words and offers no Merge", () => {
  const record = { taskId: TASK_ID, project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: "2026-12-14T12:36:00.000Z", client: "app", origin: "web", workflow: undefined } as never;
  const ctx = { taskUrl: "https://app.rovara.example/app/tasks/x" };
  const held = (): TaskView => ({ ...assembleTaskView(record, core(), { proof: CLEAN, mergeAsk: mergeAskOf(CLEAN, { hostHold: "needs_review", pullRequestUrl: PR_URL }) }), prs: [{ repo: "acme/app", url: PR_URL, number: 1, state: "open", checks: "pass" }] });
  it("Slack: the headline carries the reason and the address, no Merge button, no second Merge line", () => {
    const message = renderMessage(held(), ctx);
    expect(message.text).toContain(`Needs you: ${M.hostNeedsReview}`);
    expect(message.text).toContain(`Open the pull request: ${PR_URL}`);
    expect(message.text).not.toMatch(/ready to merge/iu);
    expect(message.text).not.toMatch(/\nMerge:/u);
    const buttons = message.parts.flatMap((part) => (part.type === "actions" ? part.actions : []));
    expect(buttons.some((button) => "label" in button && (button.label === "Merge" || button.label === "Review and merge"))).toBe(false);
    expect(buttons.find((button) => button.type === "link")).toMatchObject({ url: ctx.taskUrl });
  });
  it("Linear: the same words, no merge link", () => {
    const body = (renderLinearActivity(held(), ctx) as { body: string }).body;
    expect(body).toBe(`Needs you: ${M.hostNeedsReview}\nOpen the pull request: ${PR_URL}`);
  });
  it("a list row: the ask is the reason, and it opens the task", () => {
    const row = mergeRowOf(core(), CLEAN, { stored: storedStandingsOf(CLEAN, { hostHold: "needs_review" }), pullRequestUrl: PR_URL, nowMs: 2 });
    expect(row.view.mergeAsk).toMatchObject({ state: "host_blocked", ask: "Waiting on a GitHub review", oneTap: false, openLabel: "Open the task" });
    expect(row.view.action).toMatchObject({ allowed: false, kind: "secondary" });
    expect(row.view.headline).toBe(M.hostNeedsReview);
  });
  it("Home's needs-you item opens the task and says GitHub holds it, never 'ready for you to merge'", () => {
    const ask = mergeAskOf(CLEAN, { hostHold: "needs_review" });
    const needs = needsOf(withMergeAsk(core(), ask), { taskId: TASK_ID, mergeRisk: "low", mergeOneTap: ask.oneTap, mergeHostHeld: ask.state === "host_blocked", offers: [{ id: "task.merge", label: "Merge", risk: "irreversible" } as never] });
    expect(needs).toMatchObject({ reason: MERGE_HOST_HELD_WORDS, href: taskPagePath(TASK_ID) });
    expect(needs?.actionId).toBeUndefined();
  });
});
