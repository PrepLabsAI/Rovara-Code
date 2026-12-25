import { describe, expect, it } from "vitest";
import type { TaskView } from "@agentx/contracts";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { checkedCandidate } from "../../packages/broker/src/core-host/checked-candidate.js";

const candidate = "b".repeat(64);
const task = (result = {}, run = {}) => ({
  taskId: "task", developerId: "owner", workspaceId: "workspace",
  workflow: { candidate: { digest: candidate, repositories: [{}] }, verification: {
    producer: "agentx-worker-checks", candidateDigest: candidate, environmentId: "workspace",
    results: [{ checkId: "case", status: "PASS", ...result }, { checkId: "second", status: "FAILED" }], ...run,
  } },
} as unknown as TaskRecord);
const view = { id: "task", source: { kind: "web", requestedBy: { id: "owner" } }, proof: { checks: [{ name: "suite", result: "pass" }, { name: "another", result: "fail" }] } } as unknown as TaskView;
describe("viewed check eligibility", () => {
  it("ties measured worker rows to the current candidate, reader and displayed outcomes", () => {
    expect(checkedCandidate(task(), view)).toEqual({ candidate, rows: [0, 1] });
    for (const flag of ["broken", "programNotFound", "neverStarted", "alreadyFailing", "madeByRovara"]) expect(checkedCandidate(task({ [flag]: true }), view)?.rows).toEqual([1]);
    for (const status of ["UNKNOWN", "FAILED"]) expect(checkedCandidate(task({ status }), view)?.rows).toEqual([1]);
    expect(checkedCandidate({ ...task(), developerId: "other" }, view)).toBeUndefined();
    expect(checkedCandidate(task(), { ...view, proof: { ...view.proof, earlierVersion: true } })).toBeUndefined();
    for (const run of [{ reviewOnly: true }, { candidateDigest: "old" }, { producer: "fixture" }, { environmentId: "other" }]) expect(checkedCandidate(task({}, run), view)).toBeUndefined();
  });
});
