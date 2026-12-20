// Batch TL: the merge ask (the bold ask of a list row, `mergeAsk.ask`) names what Rovara waits on while a review is pending, with the headline's own words:
// "Checking the tests…", "Checking the screenshots…", "Checking the browser checks…", or each kind joined ("Checking the tests and screenshots…"). A standing stored before the kinds keeps "Checking the tests…".
// Every place the ask is built is read: the table's proof path (`mergeAskOf`), the stored standing's path (`mergeAskOfStanding`), the task card and the Today / list row (`personMergeView`, `mergeRowOf`). No other state's ask changes.
import { describe, expect, it } from "vitest";
import {
  EMPTY_PROOF, MERGE_ASK_TABLE, MERGE_PROOF_STATES, MergeAskSchema, mergeAskOf, mergeAskOfStanding, mergePendingAskOf, mergePendingWordsOf, type ProofRequirement, type ProofSummary, type TaskViewCore,
} from "../../packages/contracts/src/index.js";
import { computeMergeStanding, personMergeView, readTaskStandings, summaryCheckKey } from "../../packages/broker/src/core/merge/index.js";
import { mergeRowOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { ORG, TASK_ID, mergeWorld } from "../support/merge-world.js";

const PROVEN: ProofRequirement = { id: "1", text: "It works", status: "proven", state: "proven", provenBy: "test", evidence: [{ kind: "check", label: "unit test", link: "" }] };
type Kind = "tests" | "screenshots" | "browser checks";
/** One requirement held on a pending review of the given kind. */
const held = (id: string, kind: Kind): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: "not_checked", state: "could_not_check", evidence: [], reviewPending: true,
  ...(kind === "screenshots" ? { picturePending: true as const } : kind === "browser checks" ? { measurePending: true as const } : {}),
});
const proofOf = (...kinds: Kind[]): ProofSummary => ({ ...EMPTY_PROOF, level: "not_proven", requirements: [PROVEN, ...kinds.map((kind, index) => held(String(index + 2), kind))], checks: [] });

const MIXES: Array<{ kinds: Kind[]; ask: string }> = [
  { kinds: ["tests"], ask: "Checking the tests…" },
  { kinds: ["screenshots"], ask: "Checking the screenshots…" },
  { kinds: ["browser checks"], ask: "Checking the browser checks…" },
  { kinds: ["tests", "screenshots"], ask: "Checking the tests and screenshots…" },
  { kinds: ["tests", "browser checks"], ask: "Checking the tests and browser checks…" },
  { kinds: ["screenshots", "browser checks"], ask: "Checking the screenshots and browser checks…" },
  { kinds: ["tests", "screenshots", "browser checks"], ask: "Checking the tests, screenshots and browser checks…" },
  // The same kind twice is still one kind.
  { kinds: ["screenshots", "screenshots"], ask: "Checking the screenshots…" },
];
const core = (): TaskViewCore => ({
  stage: "pull_request", status: "needs_you", headline: "Ready to merge: review the pull request and merge it.", move: { who: "you" },
  action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } },
  secondary: [{ id: "task.close", label: "Close the task", allowed: true }], wait: { code: "READY_TO_MERGE", role: "task owner" } as never, firstStepStarted: true,
});

describe("the merge ask of a proof record names what is pending", () => {
  for (const mix of MIXES) {
    it(`${mix.kinds.join(" + ")}: "${mix.ask}", the words the headline says`, () => {
      const ask = mergeAskOf(proofOf(...mix.kinds));
      expect(ask).toMatchObject({ state: "checking", ask: mix.ask, oneTap: false, openLabel: "Open the task" });
      expect(MergeAskSchema.parse(ask).ask).toBe(mix.ask);
      // The ask and the headline name the same kinds: the headline is "Checking: Rovara is still checking the <kinds>; ...".
      const kinds = mix.ask.replace(/^Checking the /u, "").replace(/…$/u, "");
      expect(ask.headline).toContain(`checking the ${kinds}`);
      expect(mergePendingAskOf({ reviewPending: mix.kinds.length, picturePending: mix.kinds.filter((kind) => kind === "screenshots").length, measurePending: mix.kinds.filter((kind) => kind === "browser checks").length })).toBe(mix.ask);
    });
  }
  it("a pending count with no kind (a standing read before the kinds) keeps the tests' words", () => {
    expect(mergePendingAskOf({ reviewPending: 2 })).toBe("Checking the tests…");
    expect(mergePendingAskOf({})).toBe("Checking the tests…");
    expect(MERGE_ASK_TABLE.checking.ask).toBe("Checking the tests…");
  });
});

describe("the merge ask of a stored standing", () => {
  const counts = { total: 2, proven: 1, couldNotCheck: 1, failed: 0, failedChecks: 0, noResultChecks: 0 } as const;
  it("reads the stored kinds, in the table's order", () => {
    expect(mergeAskOfStanding({ state: "checking", counts: { ...counts, pendingKinds: ["screenshots"] } }, { ready: false }).ask).toBe("Checking the screenshots…");
    expect(mergeAskOfStanding({ state: "checking", counts: { ...counts, pendingKinds: ["browser checks", "tests"] } }, { ready: false }).ask).toBe("Checking the tests and browser checks…");
    expect(mergeAskOfStanding({ state: "checking", counts: { ...counts, pendingKinds: ["tests", "screenshots", "browser checks"] } }, { ready: false }).ask).toBe("Checking the tests, screenshots and browser checks…");
  });
  it("an old stored standing (no kinds, or no counts) keeps 'Checking the tests…'", () => {
    expect(mergeAskOfStanding({ state: "checking", counts }, { ready: false }).ask).toBe("Checking the tests…");
    expect(mergeAskOfStanding({ state: "checking" }, { ready: false }).ask).toBe("Checking the tests…");
  });
  it("no other state's ask changes, whatever kinds the counts carry", () => {
    for (const state of MERGE_PROOF_STATES) {
      if (state === "checking" || state === "failed" || state === "host_blocked") continue;
      expect(mergeAskOfStanding({ state, counts: { ...counts, pendingKinds: ["screenshots", "browser checks"] } }, { ready: true }).ask).toBe(MERGE_ASK_TABLE[state].ask);
    }
    expect(mergeAskOfStanding({ state: "failed", counts: { ...counts, failed: 1, pendingKinds: ["screenshots"] } }, { ready: false }).ask).toBe("A requirement failed");
    expect(mergeAskOfStanding({ state: "host_blocked", counts: { ...counts, pendingKinds: ["screenshots"] } }, { ready: false, hostHold: "needs_review" }).ask).toBe("Waiting on a GitHub review");
  });
  it("a proof record with nothing pending says what it said before", () => {
    expect(mergeAskOf(proofOf()).ask).toBe("Merge the pull request");
    const partly: ProofSummary = { ...EMPTY_PROOF, level: "not_proven", requirements: [PROVEN, { id: "2", text: "x", status: "not_proven", state: "not_proven", evidence: [] }], checks: [] };
    expect(mergeAskOf(partly).ask).toBe("Review before merging");
  });
});

describe("the Today list row and the task card say what is pending", () => {
  const facts = (proof: ProofSummary) => ({ proof: { kind: "summary" as const, summary: proof }, taskWaits: true, pullRequestsReady: true, growthOwed: false, noCi: false, judged: true, ci: "passing" as const, ciMode: "their_ci_fix" as const, fullSuite: "not_needed" as const });
  async function stored(proof: ProofSummary, strip?: boolean) {
    const standing = computeMergeStanding(facts(proof))!;
    if (strip === true) { const counts = { ...standing.proof.counts! }; delete (counts as { pendingKinds?: unknown }).pendingKinds; standing.proof = { ...standing.proof, counts }; }
    const w = await mergeWorld();
    await w.seedTracking({});
    const pr = w.prs[0]!;
    await w.store.put({ item: { ...summaryCheckKey(ORG, TASK_ID, pr.repositoryId, pr.number), entityType: "ROVARA_CHECK", orgId: ORG, taskId: TASK_ID, repositoryId: pr.repositoryId, number: pr.number, headSha: pr.head, firstSeenAtMs: 1_000, standing: { ...standing, at: 1_000 }, checkOff: true, digest: "d", version: 1 } as never });
    return readTaskStandings(w.store, ORG, TASK_ID);
  }
  for (const mix of MIXES) {
    it(`${mix.kinds.join(" + ")}: the row, the card and the refusal say "${mix.ask}"`, async () => {
      const read = await stored(proofOf(...mix.kinds));
      const view = personMergeView(read, { nowMs: 2_000 });
      expect(view).toMatchObject({ kind: "checking", ask: { state: "checking", ask: mix.ask, oneTap: false } });
      const row = mergeRowOf(core(), undefined, { stored: read, nowMs: 2_000 }).view;
      expect(row.mergeAsk).toEqual({ state: "checking", ask: mix.ask, oneTap: false, openLabel: "Open the task" });
      // The Merge button's reason is the headline's kinds too.
      const waiting = proofOf(...mix.kinds).requirements.slice(1);
      expect(view.ask.whyNot).toBe(mergePendingWordsOf({ reviewPending: waiting.length, picturePending: waiting.filter((requirement) => requirement.picturePending === true).length, measurePending: waiting.filter((requirement) => requirement.measurePending === true).length }));
    });
  }
  it("an old stored standing (no kinds) reads 'Checking the tests…' on the row", async () => {
    const read = await stored(proofOf("screenshots"), true);
    expect(mergeRowOf(core(), undefined, { stored: read, nowMs: 2_000 }).view.mergeAsk?.ask).toBe("Checking the tests…");
  });
  it("a head with no standing stored yet keeps its own words (not a pending review)", async () => {
    expect(mergeRowOf(core(), undefined, { stored: undefined, nowMs: 2_000 }).view.mergeAsk?.ask).toBe("Checking this pull request");
  });
});
