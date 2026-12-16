// E2E-C alarm 2 (W9), part a: the "Rovara" Check is completed exactly when the card is final. A standing that is still "checking" (a test review pending) is an in-progress Check, never a completed neutral one; it ends,
// like every in-progress Check, as neutral "could not finish in time" past ROVARA_CHECK_STALE_MS (Batch C, C1), and the card then says "couldn't finish" (final). Exhaustive over every standing state and the facts that colour it.
import { describe, expect, it } from "vitest";
import { MERGE_PROOF_STATES, MERGE_PROOF_WORDS, ROVARA_CHECK_STALE_MS, rovaraCheckOf, type RovaraCheckInput, type TaskViewCore } from "../../packages/contracts/src/index.js";
import { personMergeView } from "../../packages/broker/src/core/merge/merge-standing.js";
import { mergeRowOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { headStanding, standing, type StandingProof } from "../support/rovara-check-proof.js";

const T0 = Date.parse("2026-12-16T10:00:00.000Z");
const CIS = ["none", "pending", "passing", "failing", "required_missing"] as const;
const MODES = ["sandbox_only", "their_ci_watch", "their_ci_fix", "rovara_real_run"] as const;
const RERUNS = [undefined, "failed", "partly"] as const;

function proofsOf(state: (typeof MERGE_PROOF_STATES)[number]): StandingProof[] {
  const counted = standing(state, { total: 4, proven: state === "proven" ? 4 : 2, couldNotCheck: state === "could_not_check" ? 2 : 0, failed: state === "failed" ? 1 : 0 });
  return [counted, { ...counted, notReady: true }, { kind: "standing", state }, { kind: "standing", state, noRecord: true }];
}
const cells = MERGE_PROOF_STATES.flatMap((state) => proofsOf(state).flatMap((proof) => CIS.flatMap((ci) => MODES.flatMap((ciMode) => RERUNS.map((agentRerun) => ({ proof, ci, ciMode, agentRerun }))))));

describe("W9: Check completed <=> standing final, over every standing state", () => {
  it("covers every state", () => {
    expect(new Set(cells.map((cell) => cell.proof.state))).toEqual(new Set(MERGE_PROOF_STATES));
  });
  it("inside its time: a checking standing is in progress (no conclusion); every other judged standing is completed", () => {
    for (const cell of cells) {
      const input: RovaraCheckInput = { ...cell, fullSuite: "not_needed", firstSeenAtMs: T0, nowMs: T0 + 60_000 };
      const check = rovaraCheckOf(input);
      if (cell.proof.state === "checking") {
        expect(check.status, JSON.stringify(cell)).toBe("in_progress");
        expect(check.conclusion).toBeUndefined();
      } else {
        expect(check.status, JSON.stringify(cell)).toBe("completed");
        expect(check.conclusion).toBeDefined();
      }
    }
  });
  it("past its time, or once Rovara stopped following: every standing is completed, and a checking one is neutral 'could not finish', never success", () => {
    for (const cell of cells) {
      for (const late of [{ nowMs: T0 + ROVARA_CHECK_STALE_MS + 1 }, { nowMs: T0 + 60_000, stopped: true }]) {
        const check = rovaraCheckOf({ ...cell, fullSuite: "not_needed", firstSeenAtMs: T0, ...late });
        expect(check.status, JSON.stringify(cell)).toBe("completed");
        if (cell.proof.state === "checking") {
          expect(check.conclusion).toBe("neutral");
          expect(check.title.startsWith("Rovara could not finish")).toBe(true);
        }
      }
    }
  });
  it("the card agrees with the Check: Checking (not final) while the review is pending, then a final, honest couldn't-finish", () => {
    const pending = headStanding(standing("checking", { total: 5, proven: 0, couldNotCheck: 5 }));
    expect(pending.ready).toBe(false);
    const stored = { standings: [{ repositoryId: "app", number: 49, standing: { ...pending, at: T0 }, checkConfirmed: true, firstSeenAtMs: T0 }], complete: true, open: 1 };
    const early = personMergeView(stored, { nowMs: T0 + 60_000 });
    // The table's "checking" words, and the quiet Merge every Checking card keeps (owner, Batch C). The merge core refuses a press while the review is pending, so the button is drawn and says why, never a silent refusal.
    expect(early).toMatchObject({ final: false, kind: "checking", ask: { state: "checking", oneTap: false, primary: false, keepMerge: true, whyNot: MERGE_PROOF_WORDS.reviewPending } });
    const card: TaskViewCore = {
      stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
      action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
      secondary: [], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
    };
    const row = mergeRowOf(card, undefined, { stored, nowMs: T0 + 60_000 }).view;
    expect(row.action).toMatchObject({ id: "task.merge", kind: "secondary", allowed: false, whyNot: MERGE_PROOF_WORDS.reviewPending });
    expect(row.mergeAsk).toMatchObject({ state: "checking", oneTap: false });
    // A reader who could not press it anyway keeps their own reason.
    const reader = mergeRowOf({ ...card, action: { ...card.action!, allowed: false, whyNot: "Only the task owner can merge." } }, undefined, { stored, nowMs: T0 + 60_000 }).view;
    expect(reader.action).toMatchObject({ allowed: false, whyNot: "Only the task owner can merge." });
    // Once the review lands (a finished standing), the Merge is pressable again: the hold is the review's only.
    const landed = headStanding(standing("partly", { total: 5, proven: 3, couldNotCheck: 2 }));
    const after = mergeRowOf(card, undefined, { stored: { ...stored, standings: [{ ...stored.standings[0]!, standing: { ...landed, at: T0 } }] }, nowMs: T0 + 60_000 }).view;
    expect(after.action).toMatchObject({ id: "task.merge", allowed: true });
    expect(after.action?.whyNot).toBeUndefined();
    const late = personMergeView(stored, { nowMs: T0 + ROVARA_CHECK_STALE_MS + 1 });
    expect(late).toMatchObject({ final: true, kind: "review", ask: { state: "could_not_check", oneTap: false } });
  });
});
