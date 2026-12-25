// Owner decision 2026-12-13 (close all the merge-gate gaps found in the review of the merge ask): the merge ask table says "Review needed" in three cases where the SERVER asked no accept tick, and Merge was not refused while a test review
// was still being asked. A direct API call, a typed Linear "merge confirm" comment or a stale Slack button could merge on the confirm alone. Now, in the ONE merge core (`pressMergeAsPerson`, so on every route):
//   1. the plan names no requirement                                  "no requirements were written for this change"
//   2. every requirement proven but a check gave no result            "a check gave no result"
//   3. the task has no proof record                                   "Rovara has no proof record for this change"
//      each needs the same accept tick (`accept_unchecked`, whose value is the count) as "Couldn't check" and "Not proven";
//   4. a test review still being asked refuses Merge outright ("Rovara is still checking the tests; try again in a minute."), whatever was ticked; the merge ask table shows "checking…" and offers no Merge.
// The route x case table of the tests: the merge core, the direct API (`POST /v1/app/tasks/{id}/merge`), the web action door (the page and Today press it), Slack's button, and a Linear comment ("merge confirm"), each for each case:
// refused without the tick / while pending, allowed with the tick / after the review lands; fully proven work is unchanged.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_PROOF, MERGE_GAP_WORDS, MERGE_PROOF_ACCEPTED_AUDIT, MERGE_PROOF_STATES, MERGE_PROOF_WORDS, NO_PROOF_RECORD_STANDING, TaskViewSchema, change, mergeAskOf, mergeProofInputsOf, mergeProofRefusal, mergeProofStandingOf, mergeProofStateOf, tickBasisOf, withMergeAsk,
  type ActionResult, type ProofRequirement, type ProofSummary, type TaskView, type TaskViewCore,
} from "@agentx/contracts";
import type * as RequirementProof from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { pressFromTicketComment, type PressCaller } from "../../packages/broker/src/core/sources/ticket-press.js";
import type { TaskDoorPress } from "../../packages/broker/src/core-host/task-action-routes.js";
import { prepareMerge, type MergeDependencies } from "../../packages/broker/src/core/merge/index.js";
import { assembleTaskView } from "../../packages/broker/src/core/task-view/view-record.js";
import { mergeApprovalOf, mergeRowOf, needsOf, taskPagePath } from "../../packages/broker/src/core/task-view/view-more.js";
import { renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { CREATOR, LINEAR_USER, TEAM, person, world } from "../support/merge-real-host-world.js";
import { OWNER_PERSON_ID, mergeWorld, pressAsOwner, TASK_ID } from "../support/merge-world.js";
import { ORG } from "../support/service-host.js";
import { storedStandingsOf } from "../support/stored-standings.js";

// The proof the test says the task has: absent means "the real one" (this world's own proof names no requirement). `proofSummaryOfTask` is the only thing replaced.
const held = vi.hoisted(() => ({ proof: undefined as ProofSummary | undefined }));
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (importOriginal) => {
  const actual = await importOriginal<typeof RequirementProof>();
  return { ...actual, proofSummaryOfTask: async (...args: Parameters<typeof actual.proofSummaryOfTask>) => held.proof ?? actual.proofSummaryOfTask(...args) };
});

// ---- the proofs the cases are made of
const PROVEN: ProofRequirement = { id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] };
const PENDING: ProofRequirement = { id: "2", text: "It keeps working", status: "not_checked", state: "could_not_check", evidence: [], reason: "Rovara's test is being reviewed" };
const PASSING = { name: "Lint", result: "pass", link: "" } as const;
const NO_RESULT = { name: "The test suite", result: "could_not_run", reason: "missing DATABASE_URL", link: "" } as const;
const proofOf = (requirements: ProofRequirement[], checks: ProofSummary["checks"] = []): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks });
const CLEAN = proofOf([PROVEN], [PASSING]);
/** The words of the tick for each gap, and the refusal that asks it. */
const tickLabel = (words: string): string => `I accept that ${words}`;
const needsTick = (words: string): string => `Tick the box to accept that ${words}, then merge.`;

interface GapCase { name: string; words: string; proof: ProofSummary | undefined; noRecord?: true }
const GAPS: GapCase[] = [
  { name: "the plan names no requirement", words: MERGE_GAP_WORDS.noRequirements, proof: proofOf([]) },
  { name: "every requirement is proven but a check gave no result", words: MERGE_GAP_WORDS.noResultChecks(1), proof: proofOf([PROVEN], [NO_RESULT]) },
  { name: "the task has no proof record", words: MERGE_GAP_WORDS.noProofRecord, proof: undefined, noRecord: true },
];
const PENDING_PROOF = proofOf([PROVEN, PENDING]);

describe("the words and the standing: three more cases ask the one tick, a pending review refuses", () => {
  it("each gap is its own fixed words, in the tick and in the refusal", () => {
    expect(MERGE_GAP_WORDS.noRequirements).toBe("no requirements were written for this change");
    expect(MERGE_GAP_WORDS.noResultChecks(1)).toBe("a check gave no result");
    expect(MERGE_GAP_WORDS.noProofRecord).toBe("Rovara has no proof record for this change");
    expect(MERGE_PROOF_WORDS.reviewPending).toBe("Rovara is still checking the tests; try again in a minute.");
    for (const gap of GAPS) {
      const standing = gap.proof === undefined ? NO_PROOF_RECORD_STANDING : mergeProofStandingOf(gap.proof);
      expect(mergeProofInputsOf(standing)).toEqual([{ id: "accept_unchecked", kind: "tick", label: tickLabel(gap.words), required: true, value: "1" }]);
      expect(mergeProofRefusal(standing, {})).toEqual({ kind: "needs_input", words: needsTick(gap.words) });
      expect(mergeProofRefusal(standing, { acceptUnchecked: 2 })).toEqual({ kind: "changed", words: MERGE_PROOF_WORDS.changed });
      expect(mergeProofRefusal(standing, { acceptUnchecked: 1 })).toBeUndefined();
    }
  });

  it("the standing: no requirement, a check with no result beside proven requirements (with or without CI), no record; a fully proven proof asks nothing", () => {
    expect(mergeProofStandingOf(proofOf([]))).toEqual({ couldNotCheck: 0, failed: 0, noRequirements: true });
    expect(mergeProofStandingOf(proofOf([PROVEN], [NO_RESULT]))).toEqual({ couldNotCheck: 0, failed: 0, noResultChecks: 1 });
    expect(mergeProofStandingOf(proofOf([PROVEN], [NO_RESULT, { ...NO_RESULT, name: "Type check", result: "failing_before" }]))).toEqual({ couldNotCheck: 0, failed: 0, noResultChecks: 2 });
    // No CI: a check that covers no requirement is already named on the tick, and is not counted twice.
    expect(mergeProofStandingOf(proofOf([PROVEN], [{ ...NO_RESULT, coversNoRequirement: true }]), { noCi: true })).toEqual({ couldNotCheck: 0, failed: 0, uncheckedChecks: ["The test suite couldn't run (missing DATABASE_URL)."] });
    expect(mergeProofStandingOf(CLEAN)).toEqual({ couldNotCheck: 0, failed: 0 });
    expect(mergeProofInputsOf(mergeProofStandingOf(CLEAN))).toEqual([]);
    expect(NO_PROOF_RECORD_STANDING).toEqual({ couldNotCheck: 0, failed: 0, noProofRecord: true });
  });

  it("a requirement not proven, or one that failed, already asks its own input: the gap is not added on top", () => {
    const unproven = proofOf([PROVEN, { ...PENDING, reason: "Not proven: the test does not name what the requirement names" }], [NO_RESULT]);
    expect(mergeProofStandingOf(unproven)).toEqual({ couldNotCheck: 1, failed: 0, uncheckedIds: ["2"] });
    expect(mergeProofStandingOf(proofOf([], [{ name: "Tests", result: "fail", link: "" }]))).toEqual({ couldNotCheck: 0, failed: 1, failedChecks: 1 });
  });

  it("the tick's words join with the requirement counts and the no-CI checks, in one voice", () => {
    expect(MERGE_PROOF_WORDS.acceptUnchecked(0, 0, 0, { noRequirements: true, noResultChecks: 2 })).toBe("I accept that no requirements were written for this change and 2 checks gave no result");
    expect(MERGE_PROOF_WORDS.acceptUnchecked(0, 1, 0, { noRequirements: true })).toBe("I accept that no requirements were written for this change, and merging without 1 check");
    expect(MERGE_PROOF_WORDS.needsAccept(0, 0, 0, { noProofRecord: true })).toBe("Tick the box to accept that Rovara has no proof record for this change, then merge.");
    // Unchanged for the old inputs.
    expect(MERGE_PROOF_WORDS.acceptUnchecked(1)).toBe("I accept that 1 requirement couldn't be checked");
    expect(MERGE_PROOF_WORDS.needsAccept(2)).toBe("Tick the box to accept that 2 requirements couldn't be checked, then merge.");
  });

  it("a pending review refuses first, whatever the person ticked or typed, and a count that is not the count now is never reached", () => {
    const pending = mergeProofStandingOf(PENDING_PROOF);
    expect(pending).toMatchObject({ reviewPending: 1 });
    expect(mergeProofRefusal(pending, {})).toEqual({ kind: "pending", words: MERGE_PROOF_WORDS.reviewPending });
    expect(mergeProofRefusal({ ...pending, couldNotCheck: 2, failed: 1 }, { acceptUnchecked: 3, failedReason: "a perfectly good reason" })).toEqual({ kind: "pending", words: MERGE_PROOF_WORDS.reviewPending });
    // Once the review has landed the same proof is read as it is.
    expect(mergeProofRefusal(mergeProofStandingOf(CLEAN), {})).toBeUndefined();
  });

  // Kills: pending matched from the reason's words only (a rewording of "Rovara's test is being reviewed" switched the refusal off).
  it("the pending refusal reads the record's structural flag, not the displayed words: a reworded reason still refuses, a flag on a proven requirement never does", () => {
    const reworded = proofOf([PROVEN, { ...PENDING, reason: "Checking: an independent reviewer is reading Rovara's test", reviewPending: true }]);
    expect(mergeProofStandingOf(reworded)).toMatchObject({ reviewPending: 1 });
    expect(mergeProofRefusal(mergeProofStandingOf(reworded), { acceptUnchecked: 1 })).toEqual({ kind: "pending", words: MERGE_PROOF_WORDS.reviewPending });
    expect(mergeAskOf(reworded).state).toBe("checking");
    expect(mergeProofStandingOf(proofOf([{ ...PROVEN, reviewPending: true }])).reviewPending).toBeUndefined();
  });
});

describe("the merge ask table: a pending review shows \"checking\" and offers no Merge; the other gaps read Review needed", () => {
  const core = (): TaskViewCore => ({
    stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
    action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
    secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
  });

  it("the state, the ask and the headline", () => {
    expect(MERGE_PROOF_STATES).toContain("checking");
    const ask = mergeAskOf(PENDING_PROOF);
    expect(ask).toMatchObject({ state: "checking", ask: "Checking the tests…", oneTap: false, primary: false, openLabel: "Open the task" });
    expect(ask.headline).toBe("Checking: Rovara is still checking the tests; try again in a minute.");
    expect(/ready to merge/iu.test(ask.headline)).toBe(false);
    // It comes before everything else, a failure included (the proof is not final).
    expect(mergeProofStateOf(proofOf([{ ...PENDING }, { ...PROVEN, id: "3", status: "not_proven", state: "failed" }])).state).toBe("checking");
    for (const gap of GAPS) expect(mergeAskOf(gap.proof, { noRecord: gap.noRecord }), gap.name).toMatchObject({ oneTap: false, primary: false });
    expect(mergeAskOf(undefined, { noRecord: true }).headline).toBe("Review needed: Rovara has no proof record for this change. Open the task to see it.");
    expect(mergeAskOf(CLEAN)).toMatchObject({ state: "proven", oneTap: true });
  });

  it("the card carries no Merge while checking (the other moves stay); every other state keeps its Merge", () => {
    const checking = withMergeAsk(core(), mergeAskOf(PENDING_PROOF));
    expect(checking.action).toBeUndefined();
    expect(checking.secondary.map((action) => action.id)).toEqual(["task.close"]);
    expect(checking.mergeAsk).toMatchObject({ state: "checking", oneTap: false });
    expect(checking.headline).toMatch(/^Checking: /u);
    for (const gap of GAPS) expect(withMergeAsk(core(), mergeAskOf(gap.proof, { noRecord: gap.noRecord })).action?.id, gap.name).toBe("task.merge");
    expect(withMergeAsk(core(), mergeAskOf(CLEAN)).action).toMatchObject({ id: "task.merge", kind: "primary" });
  });

  it("a list row of a pending pull request says checking and is not a one-tap merge; Home opens the task for every gap", () => {
    // A judged standing whose test review is still being asked: the quiet Merge is drawn but cannot be pressed, and says why (D2, W9 review); never the one-press Ready merge. (Rovara not having judged the head yet is
    // another "Checking": it keeps a quiet Merge that can be pressed, `keepMerge`.)
    const row = mergeRowOf(core(), PENDING_PROOF, { stored: storedStandingsOf(PENDING_PROOF), nowMs: 2 });
    expect(row.view.action).toMatchObject({ id: "task.merge", kind: "secondary", allowed: false, whyNot: "Rovara is still checking the tests; try again in a minute." });
    expect(row.view.mergeAsk).toMatchObject({ state: "checking", oneTap: false });
    expect(mergeRowOf(core(), PENDING_PROOF).view.action).toMatchObject({ id: "task.merge", kind: "secondary" });
    for (const gap of GAPS) {
      const ask = mergeAskOf(gap.proof, { noRecord: gap.noRecord });
      const needs = needsOf(core(), { taskId: TASK_ID, mergeRisk: "low", mergeOneTap: ask.oneTap, offers: [{ id: "task.merge", label: "Merge", risk: "irreversible" } as never] });
      expect(needs, gap.name).toMatchObject({ href: taskPagePath(TASK_ID) });
      expect(needs?.actionId, gap.name).toBeUndefined();
    }
  });

  it("the task view carries the tick for each gap, and Slack and Linear offer a link, never a Merge button", () => {
    const record = { taskId: TASK_ID, project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: "2026-12-13T12:36:00.000Z", client: "app", origin: "web", workflow: undefined } as never;
    const ctx = { taskUrl: "https://app.rovara.example/app/tasks/x" };
    const buttons = (view: TaskView) => renderMessage(view, ctx).parts.flatMap((part) => (part.type === "actions" ? part.actions : []));
    for (const gap of GAPS) {
      const approval = mergeApprovalOf(core(), gap.proof, [], { noRecord: gap.noRecord });
      expect(approval?.fields, gap.name).toEqual([{ id: "accept_unchecked", kind: "tick", label: tickLabel(gap.words), required: true, value: "1" }]);
      expect(approval?.form, gap.name).toMatchObject([{ id: "accept_unchecked", options: [{ value: "1", label: tickLabel(gap.words) }] }]);
      const view = assembleTaskView(record, core(), { ...(gap.proof === undefined ? {} : { proof: gap.proof }), mergeAsk: mergeAskOf(gap.proof, { noRecord: gap.noRecord }), ...(approval === undefined ? {} : { mergeApproval: approval }) });
      expect(TaskViewSchema.parse(JSON.parse(JSON.stringify(view))).mergeApproval?.fields, gap.name).toHaveLength(1);
      expect(buttons(view).some((button) => button.type === "button" && button.label === "Merge"), gap.name).toBe(false);
      expect(buttons(view).find((button) => button.type === "link" && button.label === "Review and merge"), gap.name).toMatchObject({ url: ctx.taskUrl });
      expect(renderMessage(view, ctx).text, gap.name).not.toMatch(/ready to merge/iu);
      expect((renderLinearActivity(view, ctx) as { body: string }).body, gap.name).not.toMatch(/\nMerge:/u);
    }
    // A pending review: no Merge anywhere, the headline says checking.
    const checking = assembleTaskView(record, core(), { proof: PENDING_PROOF, mergeAsk: mergeAskOf(PENDING_PROOF) });
    expect(buttons(checking).some((button) => button.type === "button" && button.label === "Merge")).toBe(false);
    expect(renderMessage(checking, ctx).text).toContain("Checking: Rovara is still checking the tests");
    expect(renderMessage(checking, ctx).text).not.toMatch(/ready to merge/iu);
    expect(mergeApprovalOf(core(), undefined, [], {})).toBeUndefined();
    expect(mergeApprovalOf(core(), CLEAN, [])?.fields).toEqual([]);
  });
});

// ---- the merge core, the one path every route reaches
async function coreWorld(standing: NonNullable<MergeDependencies["proofStanding"]>) {
  const w = await mergeWorld();
  await w.seedTracking();
  const deps: MergeDependencies = { ...w.deps, proofStanding: standing };
  const prepared = await prepareMerge(deps, { taskId: TASK_ID, requestId: w.requestId() });
  const open = (): string => w.prs[0]!.model.getChangeRequest(String(w.prs[0]!.number)).state;
  const accepted = (): Array<Record<string, unknown>> => (w.audit.events as unknown as Array<Record<string, unknown>>).filter((event) => event["action"] === MERGE_PROOF_ACCEPTED_AUDIT);
  return { w, deps, prepared, open, accepted };
}
const rejects = async (run: () => Promise<unknown>): Promise<{ code?: string; message: string }> => {
  try { await run(); } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { ...(code === undefined ? {} : { code }), message: code !== undefined && message.startsWith(`${code}: `) ? message.slice(code.length + 2) : message };
  }
  throw new Error("expected a refusal");
};

describe("route: the merge core (pressMergeAsPerson)", () => {
  for (const gap of GAPS) {
    it(`${gap.name}: refused without the tick (nothing merged or audited), a different count is changed, the tick merges and is audited with the words`, async () => {
      const standing = gap.proof === undefined ? NO_PROOF_RECORD_STANDING : mergeProofStandingOf(gap.proof);
      const t = await coreWorld(async () => standing);
      expect(await rejects(() => pressAsOwner(t.deps, t.prepared))).toEqual({ code: "TASK_ACTION_NEEDS_INPUT", message: needsTick(gap.words) });
      expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 0 }))).toMatchObject({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed });
      expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 2 }))).toMatchObject({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed });
      expect(t.open()).toBe("open");
      expect(await t.w.auditRows()).toHaveLength(0);
      expect((await pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 1 })).status).toBe("MERGED");
      expect(t.accepted()).toHaveLength(1);
      expect(t.accepted()[0]).toMatchObject({ actor: { type: "person", id: OWNER_PERSON_ID }, details: { acceptedUnchecked: 0, acceptedGaps: [gap.words], failed: 0 } });
    });
  }

  it("a pending test review: refused whatever was ticked, nothing merged or audited; once the review has landed the same press merges with no tick", async () => {
    const live = { standing: mergeProofStandingOf(PENDING_PROOF) };
    const t = await coreWorld(async () => live.standing);
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared))).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.reviewPending });
    expect(await rejects(() => pressAsOwner(t.deps, t.prepared, { acceptUnchecked: 1, failedReason: "a perfectly good reason" }))).toEqual({ code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.reviewPending });
    expect(t.open()).toBe("open");
    expect(await t.w.auditRows()).toHaveLength(0);
    live.standing = mergeProofStandingOf(CLEAN);
    expect((await pressAsOwner(t.deps, t.prepared)).status).toBe("MERGED");
    expect(t.accepted()).toHaveLength(0);
  });

  it("fully proven work is unchanged: no tick, nothing recorded about the proof", async () => {
    const t = await coreWorld(async () => mergeProofStandingOf(CLEAN));
    expect((await pressAsOwner(t.deps, t.prepared)).status).toBe("MERGED");
    expect(t.accepted()).toHaveLength(0);
  });
});

// ---- the hosted routes, on the REAL hosted merge world (tests/support/merge-real-host-world.ts)
type World = Awaited<ReturnType<typeof world>>;
const CALLER: PressCaller = { developerId: CREATOR, sessionId: "ses_1", name: "Creator" };

/** The task as a person finds it: its proof is the case's (or has no record). */
async function ready(gap: GapCase | "pending" | "clean"): Promise<World> {
  held.proof = undefined;
  const w = await world("approver");
  if (gap === "pending") held.proof = PENDING_PROOF;
  else if (gap === "clean") held.proof = CLEAN;
  else if (gap.noRecord === true) await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.remove(["workflow", "candidate"])] });
  else held.proof = gap.proof;
  return w;
}
const refused = (result: ActionResult) => { expect(result.status).toBe("refused"); return result as Extract<ActionResult, { status: "refused" }>; };

/** The web's action door: the page's Merge and Today's press the same call. First press: the confirm (with the tick), then the yes with its digest and the values. */
async function webPress(w: World, values?: Record<string, string>) {
  const task = await w.world.task();
  const door = (extra: Partial<TaskDoorPress>) => w.routes.taskDoor({ runtime: w.runtime, wiring: w.wiring }, { companyId: ORG, role: "member" }, { principal: person(CREATOR), client: "web", webApp: true },
    { taskId: TASK_ID, actionId: "task.merge", requestId: randomUUID(), version: task.workflow.revision, ...extra });
  const first = await door({});
  if (first.kind !== "confirm") return { first, second: undefined };
  return { first, second: await door({ confirmed: true, confirmDigest: first.digest, ...(values === undefined ? {} : { values }) }) };
}
/** A Linear comment, through the same door Slack uses (the ticket press adds no rule of its own). */
const linear = (w: World, text = "merge confirm") => pressFromTicketComment({
  taskActions: async (_caller: unknown, taskId: string) => w.routes.taskActions(w.caller(CREATOR), taskId),
  taskAction: async (_caller: unknown, input: unknown) => w.routes.taskAction(w.caller(CREATOR), input as never),
}, { connector: "linear", tenant: TEAM, accountId: LINEAR_USER.creator, taskId: TASK_ID, ticket: { key: "ENG-1", container: "ENG" }, commentId: randomUUID(), text, caller: CALLER, taskUrl: "https://app.example.test/tasks/1" });
/** The direct API: POST the heads and risk the page was shown, with what the person ticked. */
async function api(w: World, extra: Record<string, unknown> = {}) {
  const shown = (await w.mergeRoute("GET", "creator")).body;
  return w.mergeRoute("POST", "creator", { requestId: randomUUID(), expectedHeads: shown["heads"], risk: shown["risk"], ...extra });
}

describe.each(GAPS)("$name", (gap) => {
  it("web action (the page, and Today): the confirm carries the tick; the yes without it is refused; with it Merge goes through", async () => {
    const w = await ready(gap);
    const before = await w.snapshot();
    const unticked = await webPress(w);
    expect(unticked.first).toMatchObject({ kind: "confirm", fields: [{ id: "accept_unchecked", required: true, checkbox: true, options: [{ value: "1", label: tickLabel(gap.words) }] }] });
    expect(unticked.first.kind === "confirm" && unticked.first.lines.lines).toContain(`${gap.words.slice(0, 1).toUpperCase()}${gap.words.slice(1)}.`);
    expect(unticked.second).toMatchObject({ kind: "result", result: { status: "refused", code: "TASK_ACTION_NEEDS_INPUT", reason: "needs_input", writes: "none", said: needsTick(gap.words) } });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    const wrong = await webPress(w, { accept_unchecked: "2" });
    expect(wrong.second).toMatchObject({ kind: "result", result: { status: "refused" } });
    expect(w.merges).not.toHaveBeenCalled();
    expect((await webPress(w, { accept_unchecked: "1" })).second).toMatchObject({ kind: "result", result: { status: "done" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("Slack's button (also a stale one): the confirm carries the tick; the press with the confirm's digest and no tick is refused, with it Merge goes through", async () => {
    const w = await ready(gap);
    const described = (await w.describe("creator")) as Extract<Awaited<ReturnType<World["describe"]>>, { status: "ok" }>;
    expect(described.status).toBe("ok");
    expect(described.spec.fields).toMatchObject([{ id: "accept_unchecked", required: true, options: [{ value: "1", label: tickLabel(gap.words) }] }]);
    const before = await w.snapshot();
    expect(refused(await w.perform("creator", described.confirmDigest))).toMatchObject({ code: "TASK_ACTION_NEEDS_INPUT", reason: "needs_input", writes: "none", said: needsTick(gap.words) });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    expect(await w.perform("creator", described.confirmDigest, randomUUID(), undefined, { accept_unchecked: "1" })).toMatchObject({ status: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("a Linear \"merge confirm\" comment: refused (the tick cannot be typed in a comment, so the person is sent to the task page); nothing is merged or written. Once the proof is clean the same comment merges", async () => {
    const w = await ready(gap);
    const before = await w.snapshot();
    const out = await linear(w);
    expect(out).toMatchObject({ outcome: "refused", reason: "needs_web" });
    expect((out as { said: string }).said).toContain("https://app.example.test/tasks/1");
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    // (A task with no proof record has no proof to become clean: its tick is the task page's.)
    if (gap.noRecord === true) return;
    held.proof = CLEAN;
    expect(await linear(w)).toMatchObject({ outcome: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("direct API: a POST with no tick is needs_input, a tick that is not the count is refused as changed, the right tick merges", async () => {
    const w = await ready(gap);
    const before = await w.snapshot();
    expect((await w.mergeRoute("GET", "creator")).body["proof"]).toMatchObject(gap.noRecord === true ? { noProofRecord: true } : { couldNotCheck: 0 });
    expect(await api(w)).toMatchObject({ status: 400, body: { error: { code: "TASK_ACTION_NEEDS_INPUT", message: needsTick(gap.words), writes: "none" } } });
    expect(await api(w, { acceptUnchecked: 0 })).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed } } });
    expect(await api(w, { acceptUnchecked: 5 })).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed } } });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    expect(await api(w, { acceptUnchecked: 1 })).toMatchObject({ status: 200, body: { status: "MERGED" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
});

describe("a test review is still pending: Merge is refused on every route, and goes through once the review has landed", () => {
  const WORDS = MERGE_PROOF_WORDS.reviewPending;
  const landed = (): void => { held.proof = CLEAN; };

  it("web action (the page, and Today): no confirm is offered, the refusal says why; after the review the confirm has no tick and Merge goes through", async () => {
    const w = await ready("pending");
    const before = await w.snapshot();
    expect((await w.mergeRoute("GET", "creator")).body).toMatchObject({ ready: false, message: WORDS });
    const waiting = await webPress(w);
    expect(waiting.first).toMatchObject({ kind: "result", result: { status: "refused", code: "TASK_ACTION_NOT_OFFERED", reason: "not_offered", writes: "none" } });
    expect(JSON.stringify(waiting.first)).toContain(WORDS);
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    landed();
    const after = await webPress(w);
    expect(after.first).toMatchObject({ kind: "confirm" });
    expect((after.first as { fields?: unknown[] }).fields).toBeUndefined();
    expect(after.second).toMatchObject({ kind: "result", result: { status: "done" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("Slack's button (also a stale one): the describe and a press with any digest and the tick are refused with the words; after the review it goes through", async () => {
    const w = await ready("pending");
    const before = await w.snapshot();
    const waiting = await w.describe("creator");
    expect(waiting).toMatchObject({ status: "refused", code: "TASK_ACTION_NOT_OFFERED" });
    expect(JSON.stringify(waiting)).toContain(WORDS);
    expect(refused(await w.perform("creator", "0".repeat(64), randomUUID(), undefined, { accept_unchecked: "1" }))).toMatchObject({ reason: "not_offered", writes: "none" });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    landed();
    const described = (await w.describe("creator")) as Extract<Awaited<ReturnType<World["describe"]>>, { status: "ok" }>;
    expect(described.status).toBe("ok");
    expect(await w.perform("creator", described.confirmDigest)).toMatchObject({ status: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("a Linear \"merge confirm\" comment: refused with the words, nothing merged; after the review the same comment merges", async () => {
    const w = await ready("pending");
    const before = await w.snapshot();
    const out = await linear(w);
    expect(out).toMatchObject({ outcome: "refused" });
    expect((out as { said: string }).said).toContain(WORDS);
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    landed();
    expect(await linear(w)).toMatchObject({ outcome: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("direct API: a POST is refused as not ready with the words, even with a tick and a reason; after the review it merges", async () => {
    const w = await ready("pending");
    const before = await w.snapshot();
    expect(await api(w)).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: WORDS } } });
    expect(await api(w, { acceptUnchecked: 1, failedReason: "a perfectly good reason" })).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: WORDS } } });
    expect(w.merges).not.toHaveBeenCalled();
    expect(await w.snapshot()).toBe(before);
    landed();
    expect(await api(w)).toMatchObject({ status: 200, body: { status: "MERGED" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
});

describe("fully proven work is unchanged on every route: no tick, no form", () => {
  it("web action", async () => {
    const w = await ready("clean");
    const pressed = await webPress(w);
    expect((pressed.first as { fields?: unknown[] }).fields).toBeUndefined();
    expect(pressed.second).toMatchObject({ kind: "result", result: { status: "done" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
  it("Slack's button", async () => {
    const w = await ready("clean");
    const described = (await w.describe("creator")) as Extract<Awaited<ReturnType<World["describe"]>>, { status: "ok" }>;
    expect(described.spec.fields).toEqual([]);
    expect(await w.perform("creator", described.confirmDigest)).toMatchObject({ status: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
  it("a Linear comment", async () => {
    const w = await ready("clean");
    expect(await linear(w)).toMatchObject({ outcome: "done" });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
  it("direct API", async () => {
    const w = await ready("clean");
    expect((await w.mergeRoute("GET", "creator")).body["proof"]).toEqual({ couldNotCheck: 0, failed: 0 });
    expect(await api(w)).toMatchObject({ status: 200, body: { status: "MERGED" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
});

describe("the hosted proof the press reads", () => {
  it("a task with no proof record reads as the no-record standing, never as a clean one", async () => {
    const w = await ready({ name: "none", words: "", proof: undefined, noRecord: true });
    expect((await w.mergeRoute("GET", "creator")).body["proof"]).toEqual({ couldNotCheck: 0, failed: 0, noProofRecord: true });
  });
});

// OP-TICK 1225: "2 couldn't be checked" and "2 not proven" tick the same number. What the person was shown first is what they accept, on every real route; a proof that turned the one into the other merges nothing until they look again.
describe("the same number for another reason (2 couldn't be checked, then 2 not proven) never merges on the old look", () => {
  const unchecked = (id: string): ProofRequirement => ({ id, text: `Part ${id}`, status: "not_checked", state: "could_not_check", evidence: [], reason: "the check gave no result" });
  const unproven = (id: string): ProofRequirement => ({ id, text: `Part ${id}`, status: "not_checked", state: "not_proven", evidence: [], reason: "the test does not check it" });
  const SHOWN = proofOf([PROVEN, unchecked("2"), unchecked("3")], [PASSING]);
  const NOW_READS = proofOf([PROVEN, unproven("2"), unproven("3")], [PASSING]);
  const TICK = { accept_unchecked: "2" };
  const shown = async (): Promise<World> => { const w = await ready("clean"); held.proof = SHOWN; return w; };

  it("web action: the yes to the old confirm shows the new one; the yes to that one merges", async () => {
    const w = await shown();
    const { revision } = (await w.world.task()).workflow;
    const door = (extra: Partial<TaskDoorPress>) => w.routes.taskDoor({ runtime: w.runtime, wiring: w.wiring }, { companyId: ORG, role: "member" }, { principal: person(CREATOR), client: "web", webApp: true },
      { taskId: TASK_ID, actionId: "task.merge", requestId: randomUUID(), version: revision, ...extra });
    const first = await door({}) as { kind: string; digest: string };
    expect(first.kind).toBe("confirm");
    held.proof = NOW_READS;
    const second = await door({ confirmed: true, confirmDigest: first.digest, values: TICK }) as { kind: string; digest: string; lines: { lines: string[] } };
    expect(second.kind).toBe("confirm_changed");
    expect(second.lines.lines).toContain("2 requirements are not proven.");
    expect(w.merges).not.toHaveBeenCalled();
    expect(await door({ confirmed: true, confirmDigest: second.digest, values: TICK })).toMatchObject({ kind: "result", result: { status: "done" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });

  it("Slack: the press with the old confirm's digest is stale and nothing merges", async () => {
    const w = await shown();
    const described = (await w.describe("creator")) as Extract<Awaited<ReturnType<World["describe"]>>, { status: "ok" }>;
    held.proof = NOW_READS;
    expect(refused(await w.perform("creator", described.confirmDigest, randomUUID(), undefined, TICK))).toMatchObject({ reason: "stale", writes: "none" });
    expect(w.merges).not.toHaveBeenCalled();
  });

  it("direct API: the old basis and a bare number are refused as changed; the basis the readiness answer gives now merges", async () => {
    const w = await shown();
    const basis = (await w.mergeRoute("GET", "creator")).body["tickBasis"];
    held.proof = NOW_READS;
    const changed = { status: 409, body: { error: { code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed } } };
    expect(await api(w, { acceptUnchecked: 2, acceptedBasis: basis })).toMatchObject(changed);
    // OP-REPOS 1225: the number alone is refused with the words that name what to send.
    expect(await api(w, { acceptUnchecked: 2 })).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.needsBasis } } });
    expect(w.merges).not.toHaveBeenCalled();
    const now = (await w.mergeRoute("GET", "creator")).body["tickBasis"];
    expect(await api(w, { acceptUnchecked: 2, acceptedBasis: now })).toMatchObject({ status: 200, body: { status: "MERGED" } });
    expect(w.merges).toHaveBeenCalledTimes(1);
  });
});

// OP-REPOS 1225: the same counts for ANOTHER requirement. "1 not proven" is requirement 2 when the person looks and requirement 3 at the press (a late review moved the gap): the counts and the parts by kind are the same, so the ids of the
// requirements the tick accepts ride in the confirm's digest (the standing it binds) and a short hash of them in the basis.
describe("a swap of WHICH requirement is unproven, at the same counts, never merges on the old look", () => {
  const as = (state: "could_not_check" | "not_proven", id: string): ProofRequirement => ({ id, text: `Part ${id}`, status: "not_checked", state, evidence: [], reason: "the test does not check it" });
  const proven = (id: string): ProofRequirement => ({ ...PROVEN, id });
  const KINDS = [["not_proven", "1 requirement is not proven."], ["could_not_check", "1 requirement couldn't be checked."]] as const;
  for (const [state, words] of KINDS) {
    const SHOWN = proofOf([proven("1"), as(state, "2"), proven("3")], [PASSING]);
    const SWAPPED = proofOf([proven("1"), proven("2"), as(state, "3")], [PASSING]);
    const TICK = { accept_unchecked: "1" };
    const shown = async (): Promise<World> => { const w = await ready("clean"); held.proof = SHOWN; return w; };

    it(`${state}: the standing and the basis name which one`, () => {
      expect(mergeProofStandingOf(SHOWN).uncheckedIds).toEqual(["2"]);
      expect(mergeProofStandingOf(SWAPPED).uncheckedIds).toEqual(["3"]);
      expect(tickBasisOf(mergeProofStandingOf(SHOWN))).not.toBe(tickBasisOf(mergeProofStandingOf(SWAPPED)));
      expect(tickBasisOf(mergeProofStandingOf(SHOWN))).toBe(tickBasisOf(mergeProofStandingOf(SHOWN)));
      // The counts alone are the same: that is the swap this closes.
      expect({ ...mergeProofStandingOf(SHOWN), uncheckedIds: undefined }).toEqual({ ...mergeProofStandingOf(SWAPPED), uncheckedIds: undefined });
    });

    it(`${state}: web action: the yes to the old confirm shows the new one; the yes to that one merges`, async () => {
      const w = await shown();
      const { revision } = (await w.world.task()).workflow;
      const door = (extra: Partial<TaskDoorPress>) => w.routes.taskDoor({ runtime: w.runtime, wiring: w.wiring }, { companyId: ORG, role: "member" }, { principal: person(CREATOR), client: "web", webApp: true },
        { taskId: TASK_ID, actionId: "task.merge", requestId: randomUUID(), version: revision, ...extra });
      const first = await door({}) as { kind: string; digest: string };
      expect(first.kind).toBe("confirm");
      held.proof = SWAPPED;
      const second = await door({ confirmed: true, confirmDigest: first.digest, values: TICK }) as { kind: string; digest: string; lines: { lines: string[] } };
      expect(second.kind).toBe("confirm_changed");
      expect(second.lines.lines).toContain(words);
      expect(second.digest).not.toBe(first.digest);
      expect(w.merges).not.toHaveBeenCalled();
      expect(await door({ confirmed: true, confirmDigest: second.digest, values: TICK })).toMatchObject({ kind: "result", result: { status: "done" } });
      expect(w.merges).toHaveBeenCalledTimes(1);
    });

    it(`${state}: Slack: the press with the old confirm's digest is stale and nothing merges`, async () => {
      const w = await shown();
      const described = (await w.describe("creator")) as Extract<Awaited<ReturnType<World["describe"]>>, { status: "ok" }>;
      held.proof = SWAPPED;
      expect(refused(await w.perform("creator", described.confirmDigest, randomUUID(), undefined, TICK))).toMatchObject({ reason: "stale", writes: "none" });
      expect(w.merges).not.toHaveBeenCalled();
    });

    it(`${state}: direct API: the old basis is refused as changed, the basis the readiness answer gives now merges`, async () => {
      const w = await shown();
      const basis = (await w.mergeRoute("GET", "creator")).body["tickBasis"];
      held.proof = SWAPPED;
      expect(await api(w, { acceptUnchecked: 1, acceptedBasis: basis })).toMatchObject({ status: 409, body: { error: { code: "MERGE_NOT_READY", message: MERGE_PROOF_WORDS.changed } } });
      expect(w.merges).not.toHaveBeenCalled();
      const now = (await w.mergeRoute("GET", "creator")).body["tickBasis"];
      expect(now).not.toBe(basis);
      expect(await api(w, { acceptUnchecked: 1, acceptedBasis: now })).toMatchObject({ status: 200, body: { status: "MERGED" } });
      expect(w.merges).toHaveBeenCalledTimes(1);
    });
  }
});

// OP-REPOS 1225: a bare number the API does not take names what to send.
describe("the refusal of a bare number names what to send", () => {
  it("acceptedBasis and tickBasis are in the words, and the kind is still 'changed'", () => {
    expect(MERGE_PROOF_WORDS.needsBasis).toContain("acceptedBasis");
    expect(MERGE_PROOF_WORDS.needsBasis).toContain("tickBasis");
    expect(mergeProofRefusal({ couldNotCheck: 0, notProvenCount: 1, failed: 0 }, { acceptUnchecked: 1 })).toEqual({ kind: "changed", words: MERGE_PROOF_WORDS.needsBasis });
    // A count that is not the count now is still "it changed", and a bare number that is taken (nothing not proven) is still taken.
    expect(mergeProofRefusal({ couldNotCheck: 0, notProvenCount: 1, failed: 0 }, { acceptUnchecked: 2 })).toEqual({ kind: "changed", words: MERGE_PROOF_WORDS.changed });
    expect(mergeProofRefusal({ couldNotCheck: 2, failed: 0 }, { acceptUnchecked: 2 })).toBeUndefined();
  });
});
