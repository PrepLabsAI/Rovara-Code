// Beta retest 2026-12-13 afternoon (R1213-RT1): a task held at its own spending limit names the limit and the spend, offers no Retry that cannot work, and never reads "$0.00" for a few thousandths of a dollar.
import { describe, expect, it } from "vitest";
import { CHECKS_NOT_PASSED_REASON, STATUS_LINES, checkFailedUnexplainedWords, limitStopHeadline, sameStopWords, spentOfLimitWords, stopWords, workflowStopOf, type ActionOffer } from "@agentx/contracts";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";

const offer = (id: string, label = id): ActionOffer => ({ id, label, risk: "routine", needsDialog: false, binding: { revision: 5 } }) as ActionOffer;
const base: Omit<StandingFacts, "workflow"> = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false };
const atLimit = (figures?: { spentMicros: number; limitMicros: number }): StandingWorkflow => {
  const stop = { limit: "keep_going" as const, ...figures };
  return { stage: "IMPLEMENT", state: "BLOCKED", path: "QUICK", definitionVersion: "1.1.0", revision: 5, blockReason: stopWords(stop), stop };
};
const viewOf = (workflow: StandingWorkflow, reader: { offers?: string[]; owner?: boolean; admin?: boolean; needed?: boolean }) => {
  const facts: StandingFacts = { ...base, workflow };
  const state = stateOf(facts);
  return { state, core: projectTaskViewCore({ facts, state, needed: reader.needed ?? false, actions: (reader.offers ?? []).map((id) => offer(id)), owner: { id: "d", name: "Ada" }, readerIsOwner: reader.owner === true, readerIsAdmin: reader.admin === true }) };
};

describe("R1213-RT1: the spending-limit stop says which limit and what was spent", () => {
  it("the owner reads the limit and the spend, and the one move that works", () => {
    const { core } = viewOf(atLimit({ spentMicros: 3_000, limitMicros: 100_000 }), { offers: ["task.keep-going", "task.close"], owner: true, needed: true });
    expect(core.headline).toBe("Stopped: reached this task's $0.10 spending limit (spent under $0.01). Raise the limit and continue, or close the task.");
    expect(core.headline).not.toMatch(/Retry|ask for changes|blocked/iu);
  });
  it("names a spend of a few cents as the cent figure", () => {
    const { core } = viewOf(atLimit({ spentMicros: 38_000, limitMicros: 100_000 }), { offers: ["task.keep-going", "task.close"], owner: true, needed: true });
    expect(core.headline).toMatch(/^Stopped: reached this task's \$0\.10 spending limit \(spent \$0\.04\)\./u);
  });
  it("a reader who may not see the task's money reads the limit named, with no figure", () => {
    const { core } = viewOf(atLimit({ spentMicros: 38_000, limitMicros: 100_000 }), { offers: [] });
    expect(core.headline).toBe("Stopped: reached this task's spending limit. Waiting for the task owner.");
  });
  it("a stop with no figures names the limit alone, and a reader offered no raise is told only of the close", () => {
    const { core } = viewOf(atLimit(), { offers: ["task.close"], owner: true, needed: true });
    expect(core.headline).toBe("Stopped: reached this task's spending limit. The limit can't be raised from here. Close the task, or start a new one.");
  });
  it("the person-free status (Slack, Linear, the list) no longer says the task is blocked", () => {
    const { state } = viewOf(atLimit({ spentMicros: 3_000, limitMicros: 100_000 }), { offers: ["task.keep-going"], owner: true, needed: true });
    expect(state.status).toMatchObject({ state: "needs_you", reason: STATUS_LINES.pausedAtLimit.reason, next: STATUS_LINES.pausedAtLimit.next });
    expect(`${state.status.reason} ${state.status.next}`).not.toMatch(/Retry|ask for changes|blocked/iu);
  });
  it("the words alone: planning has its own, and an unreadable figure is left out", () => {
    expect(limitStopHeadline({ limit: "planning" }, true)).toBe("Stopped: planning reached its spending limit.");
    expect(limitStopHeadline({ limit: "keep_going", spentMicros: 5_000_000, limitMicros: 5_000_000 }, true)).toBe("Stopped: reached this task's $5.00 spending limit (spent $5.00).");
    expect(limitStopHeadline({ limit: "keep_going" }, true)).toBe("Stopped: reached this task's spending limit.");
  });
});

describe("R1213-RT1: spend under half a cent is never '$0.00'", () => {
  it("says under $0.01, with no 'about'", () => {
    expect(spentOfLimitWords(0, 100_000)).toBe("under $0.01 spent of $0.10");
    expect(spentOfLimitWords(4_999, 100_000)).toBe("under $0.01 spent of $0.10");
    expect(spentOfLimitWords(5_000, 100_000)).toBe("about $0.01 spent of $0.10");
    expect(spentOfLimitWords(38_000, 100_000)).toBe("about $0.04 spent of $0.10");
  });
  it("the stop's own words carry it", () => {
    expect(stopWords({ limit: "keep_going", spentMicros: 2_000, limitMicros: 100_000 })).toContain("(under $0.01 spent of $0.10)");
  });
});

describe("R1213-RT1: a task already blocked with the old '$0.00' words is still the same stop", () => {
  it("is read as the keep-going stop, and so still offers Raise the limit", () => {
    const stop = { limit: "keep_going" as const, spentMicros: 2_000, limitMicros: 100_000 };
    const old = stopWords(stop).replace("under $0.01 spent of", "about $0.00 spent of");
    expect(old).toContain("(about $0.00 spent of $0.10)");
    expect(sameStopWords(old, stop)).toBe(true);
    expect(sameStopWords(stopWords(stop), stop)).toBe(true);
    expect(sameStopWords("Stopped: something else", stop)).toBe(false);
    expect(workflowStopOf({ state: "BLOCKED", blockReason: old, stop })).toMatchObject({ limit: "keep_going" });
    const { core } = viewOf({ ...atLimit(stop), blockReason: old }, { offers: ["task.keep-going", "task.close"], owner: true, needed: true });
    expect(core.headline).toMatch(/^Stopped: reached this task's \$0\.10 spending limit \(spent under \$0\.01\)\. Raise the limit and continue/u);
  });
});

describe("R1213-RT6 (W7): a stop at a failed check says why Rovara stops, by the rule that is configured", () => {
  const digest = "d".repeat(64);
  const verify = (results: Array<Record<string, unknown>>, blockReason = CHECKS_NOT_PASSED_REASON): StandingWorkflow => ({
    stage: "VERIFY", state: "BLOCKED", path: "QUICK", definitionVersion: "1.1.0", revision: 5, blockReason, candidate: { digest },
    checkPolicy: { required: [{ id: "tests", label: "Tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: digest, producer: "agentx-broker", environmentId: "ci", recordedAt: "2026-12-13T12:00:00.000Z", results },
  }) as unknown as StandingWorkflow;
  const stoppedAt = (workflow: StandingWorkflow) => {
    const facts: StandingFacts = { ...base, workflow, failedChecks: true };
    const state = stateOf(facts);
    return projectTaskViewCore({ facts, state, needed: true, actions: [offer("step.retry")], owner: { id: "d", name: "Ada" }, readerIsOwner: true }).headline;
  };
  it("names the check and why it cannot be set aside, never only 'Some checks failed or couldn't be run'", () => {
    const headline = stoppedAt(verify([{ checkId: "tests", status: "FAILED" }]));
    expect(headline).toContain(checkFailedUnexplainedWords("Tests"));
    expect(headline).toContain(`The check "Tests" failed, and Rovara could not tell whether it was already failing before this change`);
    expect(headline).not.toContain("Some checks failed or couldn't be run");
  });
  it("a check that could not run, or one that names a missing secret, keeps its own words", () => {
    expect(stoppedAt(verify([{ checkId: "tests", status: "FAILED", missingSecrets: ["E2E_DUMMY_API_TOKEN"] }]))).not.toContain("could not tell whether it was already failing");
    expect(stoppedAt(verify([{ checkId: "tests", status: "UNKNOWN" }]))).not.toContain("could not tell whether it was already failing");
  });
  it("a stop for another reason keeps its stored words (the rule itself is unchanged: a failed check is set aside only with a stored baseline)", () => {
    expect(stoppedAt(verify([{ checkId: "tests", status: "FAILED" }], "another reason"))).not.toContain("could not tell whether it was already failing");
  });
});
