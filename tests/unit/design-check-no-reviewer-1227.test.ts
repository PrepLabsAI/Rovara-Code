// OP-FIX-PROOFWORDS 1227 (item 7): the design card's check counted reviewers as "N of M reviewers could be checked, so the review ran only in part" even when N was 0, so a review no reviewer of which could be checked read
// "0 of 3 reviewers could be checked ... ran only in part". "In part" is for some reviewers checked; none is the design panel's own sentence.
import { describe, expect, it } from "vitest";
import { designCheckOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { designPanelOf } from "../../packages/broker/src/core/design-review/panel.js";

const run = (role: string, verified: boolean) => ({ role, model: { provider: "amazon-bedrock", modelId: "m" }, sessionId: verified ? "s" : "none", modelKeyId: "k", packetDigest: "d", verified, packet: [], filesRead: [] });
const workflowOf = (verified: number, roles = ["comprehension", "critic", "codebase"]) => ({
  reviewPhase: "DESIGN",
  designReview: { status: "done", tier: "standard", reasons: [], spentUsd: 0, rounds: [{ round: 1, findings: [], resolutions: [], reviewers: roles.map((role, index) => run(role, index < verified)) }] },
}) as never;
const texts = (verified: number): string[] => (designCheckOf(workflowOf(verified))?.lines ?? []).map((line) => line.text);

describe("the design card's check says how many reviewers could be checked", () => {
  it("none: the design panel's own sentence, never '0 of 3 ... ran only in part'", () => {
    expect(texts(0)).toEqual(["No reviewer could be checked."]);
    expect(designPanelOf(workflowOf(0), { allowSkip: true })?.facts[0]).toBe("No reviewer could be checked.");
  });
  it("some: the count and 'only in part', as before", () => {
    expect(texts(1)).toEqual(["1 of 3 reviewers could be checked, so the review ran only in part."]);
  });
  it("all: no coverage line, the 'found no open problems' line", () => {
    expect(texts(3)).toEqual(["3 fresh reviewers read the design and found no open problems."]);
  });
});
