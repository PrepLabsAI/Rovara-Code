// FX3 item 6 (CW, beta 12-22; DEEP-CHECK-FX2-1222 Issue 6). RE and BV-06 cards showed final counts under "Checking" and "Draft pull request open · checking whether this repository has CI to wait for": every requirement result was in,
// and only the pull request's wait for CI was left, but the card did not say so. Now, in that one state, the line says "Results are in · checking whether this repository has CI to wait for." Every other line is as it was.
import { describe, expect, it } from "vitest";
import {
  CI_SETTLING_WORDS, EMPTY_PROOF, PULL_REQUEST_CHECKING_WORDS, PULL_REQUEST_OPEN_LABEL, RESULTS_ARE_IN_LABEL, proofCountLine, proofResultsAreIn, stageActionOf, statusWordOf,
  type ProofRequirement, type ProofSummary, type TaskViewCore,
} from "../../packages/contracts/src/index.js";
import { assembleTaskView } from "../../packages/broker/src/core/task-view/view-record.js";
import { renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";

const row = (id: string, state: NonNullable<ProofRequirement["state"]>): ProofRequirement => ({ id, text: `Requirement ${id}`, status: state === "proven" ? "proven" : "not_proven", state, ...(state === "proven" ? { provenBy: "test" as const, evidence: [{ kind: "check" as const, label: "unit test", link: "" }] } : { evidence: [] }) });
const proofOf = (requirements: ProofRequirement[], over: Partial<ProofSummary> = {}): ProofSummary => ({ ...EMPTY_PROOF, level: "not_proven", requirements, checks: [], ...over });
const FINAL = proofOf([row("1", "proven"), row("2", "not_proven"), row("3", "could_not_check")]);
const STILL = proofOf([row("1", "proven"), row("2", "checking")]);
const core = (pullRequestOpen: "draft" | "open", headline: string): TaskViewCore => ({ stage: "pull_request", status: "working", pullRequestOpen, headline, move: { who: "rovara" }, secondary: [], firstStepStarted: true } as never);
const DRAFT_LINE = `${PULL_REQUEST_OPEN_LABEL.draft} · ${CI_SETTLING_WORDS}.`;
const record = { taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", project: "demo", developerId: "dev-1", developerName: "Ada", title: "Add a badge", requestText: "add a badge", updatedAt: "2026-12-22T12:36:00.000Z", client: "app", origin: "web", workflow: undefined } as never;

describe("a draft pull request waiting to learn about CI, with every result in", () => {
  // Kills: the words not changed, or changed to something else than the owner's.
  it("says 'Results are in · checking whether this repository has CI to wait for.'", () => {
    const view = assembleTaskView(record, core("draft", DRAFT_LINE), { proof: FINAL });
    expect(view.headline).toBe("Results are in · checking whether this repository has CI to wait for.");
    expect(RESULTS_ARE_IN_LABEL).toBe("Results are in");
    expect(stageActionOf(view)).toBe("Results are in");
    expect(statusWordOf(view)).toBe("Checking");
  });
  // Kills: the words changed while a requirement result is still coming in (it would say "in" when it is not), or the counts touched.
  it("keeps the old line while any requirement still reads Checking, and never touches the counts", () => {
    const view = assembleTaskView(record, core("draft", DRAFT_LINE), { proof: STILL });
    expect(view.headline).toBe(DRAFT_LINE);
    expect(stageActionOf(view)).toBe("Draft pull request open");
    expect(proofCountLine(view.proof)).toMatch(/^Still checking/u);
    expect(proofCountLine(assembleTaskView(record, core("draft", DRAFT_LINE), { proof: FINAL }).proof)).toBe(proofCountLine(FINAL));
  });
  // Kills: a record of an earlier version (a fix round is building the replacement) or no requirement at all read as "results are in".
  it("an earlier version's record, or one with no requirement, is not 'results are in'", () => {
    expect(proofResultsAreIn(proofOf([row("1", "proven")], { earlierVersion: true }))).toBe(false);
    expect(proofResultsAreIn(proofOf([]))).toBe(false);
    expect(proofResultsAreIn(FINAL)).toBe(true);
    expect(assembleTaskView(record, core("draft", DRAFT_LINE), { proof: proofOf([]) }).headline).toBe(DRAFT_LINE);
  });
  // Kills: the change leaking to the other states: the open pull request's wait for checks, a line with its own reason, any other status.
  it("changes no other state's words", () => {
    const open = `${PULL_REQUEST_OPEN_LABEL.open} · ${PULL_REQUEST_CHECKING_WORDS}.`;
    expect(assembleTaskView(record, core("open", open), { proof: FINAL }).headline).toBe(open);
    expect(stageActionOf(assembleTaskView(record, core("open", open), { proof: FINAL }))).toBe("Pull request open");
    const own = "Draft pull request open. This change grew, so Rovara is running the standard checks.";
    expect(assembleTaskView(record, core("draft", own), { proof: FINAL }).headline).toBe(own);
    expect(stageActionOf({ stage: "build", proof: FINAL })).toBe("Building");
  });
  // Kills: Slack and Linear still saying the old step words for the same view.
  it("Slack and Linear say the same words", () => {
    const view = assembleTaskView(record, core("draft", DRAFT_LINE), { proof: FINAL });
    expect(JSON.stringify(renderMessage(view))).toContain("Results are in · checking whether this repository has CI to wait for");
    expect(renderLinearActivity(view)).toMatchObject({ type: "action", action: "Results are in" });
  });
});
