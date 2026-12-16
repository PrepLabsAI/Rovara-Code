// Owner go 2026-12-13 (FABLE-REVIEW-1213B-UIUX U2 to U5, U10; INTENT I-13, I-14): unproven work is never offered as a routine merge. ONE table (`merge-ask.ts`) says the ask, the headline and the button kind by how much of the pull
// request is proven; the task view, the list rows, Slack and Linear carry it, and none of them words a merge ask of its own.
import { describe, expect, it } from "vitest";
import { MERGE_ASK_TABLE, MERGE_PROOF_STATES, TaskRowViewSchema, TaskViewSchema, TaskViewActionSchema, actionableProof, actionableReasonOf, checkFailedUnexplainedWords, mergeAskOf, mergeHeadlineOf, mergeProofStateOf, reviewerWordsOf, withMergeAsk, type ProofRequirement, type ProofSummary, type TaskView, type TaskViewCore } from "@agentx/contracts";
import { assembleTaskView } from "../../packages/broker/src/core/task-view/view-record.js";
import { mergeApprovalOf, mergeRowOf, needsOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { storedStandingsOf } from "../support/stored-standings.js";

const TASK = "7c01d95b-4740-491b-b856-f83581953b08";
const NOW = "2026-12-13T12:36:00.000Z";
const requirement = (id: string, state: "proven" | "not_proven" | "could_not_check" | "failed", extra: Partial<ProofRequirement> = {}): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state === "proven" ? "proven" : "not_proven", state,
  evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}), ...extra,
});
const proofOf = (states: Array<"proven" | "not_proven" | "could_not_check" | "failed">, checks: ProofSummary["checks"] = []): ProofSummary => ({
  level: states.every((state) => state === "proven") ? "proven" : "not_proven", requirements: states.map((state, index) => requirement(String(index + 1), state)), checks, pictures: [], notChecked: [],
});
const TEN = (proven: number): Array<"proven" | "not_proven"> => Array.from({ length: 10 }, (_, index) => (index < proven ? "proven" : "not_proven"));

const mergeCore = (status: TaskViewCore["status"] = "needs_you"): TaskViewCore => ({
  stage: "pull_request", status, headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
  action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
  secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
});
const record = { taskId: TASK, project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: NOW, client: "app", origin: "web", workflow: undefined } as never;

describe("the merge ask table: one row per proof state", () => {
  it("fully proven keeps the routine merge: Ready to merge, the primary button, one press", () => {
    const ask = mergeAskOf(proofOf(["proven", "proven"]));
    expect(ask.state).toBe("proven");
    expect(ask.headline).toBe("Ready to merge: review the pull request and merge it.");
    expect(ask).toMatchObject({ ask: "Merge the pull request", oneTap: true, primary: true });
  });

  it("0 of 10 proven: Review needed, never Ready to merge, never one press", () => {
    const ask = mergeAskOf(proofOf(TEN(0)));
    expect(ask.state).toBe("none");
    expect(ask.headline).toBe("Review needed: 0 of 10 requirements proven. Read the proof, then merge, ask for changes, or close.");
    expect(ask).toMatchObject({ ask: "Review before merging", oneTap: false, primary: false, openLabel: "Review and merge" });
  });

  it("some proven: partly; some could not be checked (and none proven): couldn't check; a failure beats both", () => {
    expect(mergeProofStateOf(proofOf(TEN(6))).state).toBe("partly");
    expect(mergeAskOf(proofOf(TEN(6))).headline).toMatch(/^Review needed: 6 of 10 requirements proven\./u);
    const unchecked = mergeAskOf(proofOf(["could_not_check", "could_not_check", "not_proven"]));
    expect(unchecked.state).toBe("could_not_check");
    expect(unchecked.headline).toMatch(/^Review needed: Rovara couldn't check 2 of 3 requirements\./u);
    const failed = mergeAskOf(proofOf(["proven", "failed", "could_not_check"]));
    expect(failed).toMatchObject({ state: "failed", ask: "A requirement failed", oneTap: false, primary: false, mergeLabel: "Merge anyway" });
    expect(failed.headline).toBe("Not safe to merge yet: 1 requirement failed. Ask Rovara to fix it, or merge and say why.");
  });

  it("every requirement proven but a check gave no result, or a check failed, is not fully proven", () => {
    const noResult = mergeAskOf(proofOf(["proven", "proven"], [{ name: "Tests", result: "could_not_run", link: "" }]));
    expect(noResult.state).toBe("could_not_check");
    expect(noResult.headline).toMatch(/all 2 requirements proven, but 1 check gave no result/u);
    const checkFailed = mergeAskOf(proofOf(["proven"], [{ name: "Tests", result: "fail", link: "" }]));
    expect(checkFailed.state).toBe("failed");
    // Only a check failed: the ask says so, never "A requirement failed".
    expect(checkFailed.ask).toBe("A check failed");
    expect(checkFailed.headline).toBe("Not safe to merge yet: 1 check failed. Ask Rovara to fix it, or merge and say why.");
  });

  it("no requirement at all, and a proof that cannot be read, are reviews, never ready", () => {
    expect(mergeAskOf(proofOf([])).state).toBe("none");
    expect(mergeAskOf(proofOf([])).headline).toMatch(/names no requirement/u);
    const unread = mergeAskOf(undefined);
    expect(unread).toMatchObject({ state: "could_not_check", oneTap: false, primary: false });
    expect(unread.headline).toMatch(/^Review needed: Rovara has not finished reading the proof/u);
  });

  it("the table has a row for every state; only the proven row says ready or merges in one press; a headline never says Ready to merge elsewhere", () => {
    expect(Object.keys(MERGE_ASK_TABLE)).toEqual([...MERGE_PROOF_STATES]);
    for (const state of MERGE_PROOF_STATES) {
      const row = MERGE_ASK_TABLE[state];
      expect(row.oneTap).toBe(state === "proven");
      expect(row.primary).toBe(state === "proven");
      const words = mergeHeadlineOf(state, { total: 10, proven: state === "proven" ? 10 : 4, couldNotCheck: 2, failed: 1, failedChecks: 0, noResultChecks: 1 });
      expect(/ready to merge/iu.test(words)).toBe(state === "proven");
      expect(words.length).toBeLessThanOrEqual(140);
    }
  });
});

describe("a core that asks for the merge says the table's words", () => {
  it("unproven: the headline, a secondary Merge, mergeAsk for the lists; the close stays", () => {
    const core = withMergeAsk(mergeCore(), mergeAskOf(proofOf(TEN(0))));
    expect(core.headline).toMatch(/^Review needed: 0 of 10/u);
    expect(core.action).toMatchObject({ id: "task.merge", label: "Merge", kind: "secondary", allowed: true });
    expect(core.mergeAsk).toEqual({ state: "none", ask: "Review before merging", oneTap: false, openLabel: "Review and merge" });
    expect(core.secondary.map((action) => action.id)).toEqual(["task.close"]);
  });

  it("proven: the primary Merge; failed: the merge is Merge anyway and quiet", () => {
    expect(withMergeAsk(mergeCore(), mergeAskOf(proofOf(["proven"]))).action).toMatchObject({ label: "Merge", kind: "primary" });
    expect(withMergeAsk(mergeCore(), mergeAskOf(proofOf(["failed"]))).action).toMatchObject({ label: "Merge anyway", kind: "secondary" });
  });

  it("a reader who does not decide the merge keeps the in-review words; a core that is not a merge is untouched", () => {
    const others: TaskViewCore = { ...mergeCore("waiting"), headline: "The pull request is in review." };
    expect(withMergeAsk(others, mergeAskOf(proofOf(TEN(0)))).headline).toBe("The pull request is in review.");
    const plan: TaskViewCore = { ...mergeCore(), action: { id: "plan.approve", label: "Approve", allowed: true }, wait: { code: "PLAN_APPROVAL", role: "task owner" } as never };
    expect(withMergeAsk(plan, mergeAskOf(proofOf(TEN(0))))).toBe(plan);
  });

  it("the view schema keeps mergeAsk and the action kind; a state a newer Code adds reads as could not check, never proven", () => {
    const view = assembleTaskView(record, mergeCore(), { proof: proofOf(TEN(3)) });
    const parsed = TaskViewSchema.parse(JSON.parse(JSON.stringify(view)));
    expect(parsed.mergeAsk).toMatchObject({ state: "partly", oneTap: false });
    expect(parsed.action?.kind).toBe("secondary");
    const newer = TaskViewSchema.parse({ ...JSON.parse(JSON.stringify(view)), mergeAsk: { state: "half_proven", ask: "Look", oneTap: true, openLabel: "Look" } });
    expect(newer.mergeAsk?.state).toBe("could_not_check");
    // A state this build does not know never merges in one press, whatever the sender said.
    expect(newer.mergeAsk?.oneTap).toBe(false);
    expect(TaskViewSchema.parse({ ...JSON.parse(JSON.stringify(view)), mergeAsk: { state: "partly", ask: "Look", oneTap: true, openLabel: "Look" } }).mergeAsk?.oneTap).toBe(false);
    expect(TaskViewSchema.parse({ ...JSON.parse(JSON.stringify(view)), mergeAsk: { state: "proven", ask: "Merge the pull request", oneTap: true, openLabel: "Merge" } }).mergeAsk?.oneTap).toBe(true);
    expect(TaskViewActionSchema.parse({ id: "task.merge", label: "Merge", allowed: true, kind: "weird" }).kind).toBeUndefined();
  });
});

describe("the full view and a list row say the same thing", () => {
  it("assembleTaskView: unproven asks for a review; with no proof read it still never says ready", () => {
    const none = assembleTaskView(record, mergeCore(), { proof: proofOf(TEN(0)) });
    expect(none.headline).toMatch(/^Review needed: 0 of 10 requirements proven\./u);
    expect(none.action?.kind).toBe("secondary");
    const unread = assembleTaskView(record, mergeCore());
    expect(unread.headline).toMatch(/^Review needed: Rovara has not finished reading the proof/u);
    expect(assembleTaskView(record, mergeCore(), { proof: proofOf(["proven", "proven"]) }).headline).toBe("Ready to merge: review the pull request and merge it.");
  });

  it("mergeRowOf: a merge row carries the table's words and the proof counts for its chips; any other row is returned as it is", () => {
    const proof = { ...proofOf(TEN(4)), summary: { counts: { total: 10, proven: 4, notProven: 6, couldNotCheck: 0, failed: 0 }, safe: "x", tone: "check" as const } };
    const row = mergeRowOf(mergeCore(), proof, { stored: storedStandingsOf(proof), nowMs: 2 });
    expect(row.view.headline).toMatch(/^Review needed: 4 of 10/u);
    expect(row.view.mergeAsk?.oneTap).toBe(false);
    expect(row.rowProof).toEqual({ level: "not_proven", counts: { total: 10, proven: 4, notProven: 6, couldNotCheck: 0, failed: 0 } });
    expect(TaskRowViewSchema.parse({ id: TASK, version: 1, ...row.view, rowProof: row.rowProof }).mergeAsk?.ask).toBe("Review before merging");
    // No standing stored yet (Batch C C1): the row says Checking, never the live proof's words.
    expect(mergeRowOf(mergeCore(), undefined).view.headline).toMatch(/^Checking/u);
    expect(mergeRowOf(mergeCore(), proof).view.headline).toMatch(/^Checking/u);
    const working = { ...mergeCore("working"), wait: undefined } as TaskViewCore;
    expect(mergeRowOf(working, proof).view).toBe(working);
  });

  it("Home's one-press merge needs a fully proven pull request as well as a low-risk merge", () => {
    const offers = [{ id: "task.merge", label: "Merge", risk: "routine" }] as never;
    const core = { status: "needs_you" as const, wait: { code: "READY_TO_MERGE", role: "task owner" } as never, stop: undefined, action: mergeCore().action };
    const base = { taskId: TASK, mergeRisk: "low" as const, offers };
    expect(needsOf(core, { ...base, mergeOneTap: true })?.actionId).toBe("task.merge");
    expect(needsOf(core, { ...base, mergeOneTap: false })?.actionId).toBeUndefined();
    expect(needsOf(core, { ...base, mergeOneTap: false })?.href).toBe(`/app/tasks/${TASK}`);
    expect(needsOf(core, base)?.actionId).toBeUndefined();
    // Home says "ready" only for a fully proven pull request; anything else asks for a review.
    expect(needsOf(core, { ...base, mergeOneTap: true })?.reason).toBe("The pull request is ready for you to merge.");
    expect(needsOf(core, { ...base, mergeOneTap: false })?.reason).toBe("The pull request needs your review before it is merged.");
  });

  it("beside a failed requirement Rovara's fix is the primary button, and the not-proven rows carry the actionable reason", () => {
    const failing = { ...proofOf(["failed", "not_proven"]), requirements: [requirement("1", "failed"), requirement("2", "not_proven", { reason: "Not proven: the test does not name what the requirement names" })] };
    const approval = mergeApprovalOf(mergeCore(), failing, [{ id: "work.send-back", label: "Send back" }] as never);
    expect(approval?.askToFix).toMatchObject({ id: "work.send-back", kind: "primary" });
    expect(approval?.notProven?.[1]?.reason).toBe("Not proven: Rovara could not link any test to this requirement. Ask for a test that checks it, or accept it unproven.");
  });
});

describe("Slack and Linear never offer a one-press merge of unproven work", () => {
  const unproven = (): TaskView => assembleTaskView(record, mergeCore(), { proof: proofOf(TEN(0)) });
  const proven = (): TaskView => assembleTaskView(record, mergeCore(), { proof: proofOf(["proven", "proven"]) });
  const ctx = { taskUrl: "https://app.rovara.example/app/tasks/x" };
  const buttons = (view: TaskView) => renderMessage(view, ctx).parts.flatMap((part) => (part.type === "actions" ? part.actions : []));

  it("the chat message says Review needed and links to the task; no Merge button", () => {
    const message = renderMessage(unproven(), ctx);
    expect(message.text).toContain("Needs you: Review needed: 0 of 10 requirements proven.");
    expect(message.text).not.toMatch(/ready to merge/iu);
    const merge = buttons(unproven()).find((button) => button.type === "link" && button.label === "Review and merge");
    expect(merge).toMatchObject({ type: "link", url: ctx.taskUrl });
    expect(buttons(unproven()).some((button) => button.type === "button" && button.label === "Merge")).toBe(false);
  });

  it("a fully proven pull request keeps its routine words and its merge button", () => {
    const message = renderMessage(proven(), ctx);
    expect(message.text).toContain("Ready to merge");
    expect(buttons(proven()).some((button) => button.type === "button" && button.label === "Merge")).toBe(true);
  });

  it("Linear: the elicitation says Review needed and the link says Review and merge", () => {
    const activity = renderLinearActivity(unproven(), ctx);
    expect(activity.type).toBe("elicitation");
    expect((activity as { body: string }).body).toContain("Needs you: Review needed: 0 of 10");
    expect((activity as { body: string }).body).toContain("Review and merge: https://app.rovara.example/app/tasks/x");
    expect((activity as { body: string }).body).not.toMatch(/\nMerge:/u);
  });
});

describe("reasons a person can act on", () => {
  it("the reviewed-test and no-link sentences say what happened and what to do", () => {
    expect(actionableReasonOf("Not proven: the test does not name what the requirement names")).toBe("Not proven: Rovara could not link any test to this requirement. Ask for a test that checks it, or accept it unproven.");
    expect(actionableReasonOf("Not proven: the check does not name what the requirement names.")).toMatch(/could not link any check/u);
    expect(actionableReasonOf("Not proven: Rovara's test didn't pass review (it does not check what the requirement asks)")).toBe("Not proven: an independent review of the test said it does not check what the requirement asks. Ask for a better test, or accept it unproven.");
    expect(actionableReasonOf("Not proven: Rovara's test didn't pass review (the test never starts the app, so startup behaviour isn't exercised)")).toMatch(/said the test never starts the app/u);
    expect(actionableReasonOf("Not proven: on the unchanged code the test could not load, so it did not show the requirement failing")).toMatch(/does not build on the old code/u);
    // The "being reviewed" sentence is not rewritten: the task page compares it to say "checking".
    expect(actionableReasonOf("Rovara's test is being reviewed")).toBe("Rovara's test is being reviewed");
  });

  it("a reason this table does not know stays as it is; nothing is invented", () => {
    expect(actionableReasonOf("Not proven: no check covers it")).toBe("Not proven: no check covers it");
    expect(actionableReasonOf(undefined)).toBeUndefined();
  });

  it("the reviewer's own words ride apart, redacted, only for a failed review of a requirement that is not proven", () => {
    const verdict = { checks: { pass: false, reason: "the example only uses spaces, token=abcd1234secretvalue" }, failsForRightReason: { pass: true, reason: "" }, real: { pass: true, reason: "" } };
    const reviewed: ProofRequirement = requirement("1", "not_proven", { reason: "Not proven: Rovara's test didn't pass review (it does not check what the requirement asks)", testReview: { ran: true, verdict } });
    expect(reviewerWordsOf(reviewed)).toContain("the example only uses spaces");
    expect(reviewerWordsOf(reviewed)).not.toContain("abcd1234secretvalue");
    const proof = actionableProof({ ...proofOf([]), requirements: [reviewed, requirement("2", "proven", { testReview: { ran: true, verdict } })] });
    expect(proof.requirements[0]?.reviewerWords).toContain("only uses spaces");
    expect(proof.requirements[0]?.reason).toMatch(/^Not proven: an independent review of the test said/u);
    expect(proof.requirements[1]?.reviewerWords).toBeUndefined();
    const same = proofOf(["proven"]);
    expect(actionableProof(same)).toBe(same);
    expect(reviewerWordsOf(requirement("3", "not_proven", { testReview: { ran: false, failure: "model_error" } }))).toBeUndefined();
  });

  it("the stopped-check sentence is said once and shorter, and says what Rovara could not tell", () => {
    const words = checkFailedUnexplainedWords("Tests");
    expect(words).toBe(`The check "Tests" failed, and Rovara could not tell whether it was already failing before this change.`);
    expect(`Stopped. ${words}`.length).toBeLessThanOrEqual(140);
    expect(checkFailedUnexplainedWords(undefined)).toMatch(/^A check failed/u);
  });
});
