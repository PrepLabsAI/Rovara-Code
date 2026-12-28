// OP-RULES 1227 (H1): the text/kind review reads a CUT answer as the test review and the page review do (`cutAskOf`, `cutIsFailure`): never as a malformed reply, asked once more only where what is visible could still confirm the
// planner's kind, and a second cut is final. The reviewer is a script; no paid call.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { TierReviewAnswerCut, type CheckingModel } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { ANSWER_CUT, ANSWER_CUT_AGAIN } from "../../packages/broker/src/core/build-step/test-review.js";
import { reviewKinds, type KindReviewedRequirement } from "../../packages/broker/src/core/build-step/kind-review.js";
import { runKindReviews } from "../../packages/broker/src/core/build-step/kind-review-run.js";
import { claimTextsOf, readKeptRow } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { kindReviewKeyFor } from "../../packages/broker/src/core/proof/row-kind.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";

const MODEL: CheckingModel = { model: undefined, sameModelAsChecked: false };
const REQS: KindReviewedRequirement[] = [
  { id: "1", text: "The README has a Troubleshooting section", plannedKind: "file-text" },
  { id: "2", text: "The helper sits in one module", plannedKind: "detail" },
  { id: "3", text: "The docstring explains the flag", plannedKind: "file-text" },
];
const GOOD_TEXT = (id: string) => `{"id":"${id}","kind":"file-text","says":{"pass":true,"reason":"the section is there"}}`;
const GOOD_DETAIL = (id: string) => `{"id":"${id}","kind":"detail"}`;

/** What each requirement is kept as when the call's answer came back cut at `text`: asked again, or stopped. */
async function cutKept(text: string, requirements: readonly KindReviewedRequirement[] = REQS): Promise<Record<string, string>> {
  const answers = await reviewKinds({ call: async () => { throw new TierReviewAnswerCut(text); }, model: MODEL, requirements, addedText: "+x", meter: async () => true });
  return Object.fromEntries(requirements.map((requirement) => { const outcome = answers[requirement.id]!; return [requirement.id, outcome.ran ? "ran" : outcome.failure]; }));
}

describe("a cut answer of the text/kind review", () => {
  // Kills: the call not saying a cut answer is a failure (the hosted call would hand back half an answer as text, read as malformed).
  it("is asked for with the flag the test review uses", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await reviewKinds({ call: async (input) => { seen.push(input); return "{}"; }, model: MODEL, requirements: REQS.slice(0, 1), addedText: "+x", meter: async () => true });
    expect(seen[0]).toHaveProperty("cutIsFailure", true);
  });

  // Kills: any cut read as `malformed`, or any cut asked again whatever it shows.
  const table: Array<[string, string, Record<string, string>]> = [
    ["cut inside the opening", "{\"answ", { "1": ANSWER_CUT, "2": ANSWER_CUT, "3": ANSWER_CUT }],
    ["no text at all", "", { "1": ANSWER_CUT, "2": ANSWER_CUT, "3": ANSWER_CUT }],
    ["one complete entry that confirms, the rest not begun", `{"answers":[${GOOD_TEXT("1")},`, { "1": ANSWER_CUT, "2": ANSWER_CUT, "3": ANSWER_CUT }],
    ["a complete detail entry that confirms", `{"answers":[${GOOD_DETAIL("2")},`, { "1": ANSWER_CUT, "2": ANSWER_CUT, "3": ANSWER_CUT }],
    ["a complete entry whose text answer is a no", `{"answers":[{"id":"1","kind":"file-text","says":{"pass":false,"reason":"no bullets"}},`, { "1": ANSWER_CUT_AGAIN, "2": ANSWER_CUT, "3": ANSWER_CUT }],
    ["a complete entry that disputes the planner's kind", `{"answers":[{"id":"2","kind":"behaviour"},`, { "1": ANSWER_CUT, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT }],
    ["a detail entry read as placement (no confirmation)", `{"answers":[{"id":"2","kind":"placement"},`, { "1": ANSWER_CUT, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT }],
    ["an entry cut in the middle whose id is visible", `{"answers":[${GOOD_TEXT("1")},{"id":"2","kind":"det`, { "1": ANSWER_CUT, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT }],
    ["words before the format", `Here is my review: {"answers":[${GOOD_TEXT("1")},`, { "1": ANSWER_CUT_AGAIN, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT_AGAIN }],
    ["an id nobody asked", `{"answers":[{"id":"9","kind":"detail"},`, { "1": ANSWER_CUT_AGAIN, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT_AGAIN }],
    ["the same id twice", `{"answers":[${GOOD_DETAIL("2")},${GOOD_DETAIL("2")},`, { "1": ANSWER_CUT_AGAIN, "2": ANSWER_CUT_AGAIN, "3": ANSWER_CUT_AGAIN }],
    ["a file-text entry whose says does not read", `{"answers":[{"id":"1","kind":"file-text"},`, { "1": ANSWER_CUT_AGAIN, "2": ANSWER_CUT, "3": ANSWER_CUT }],
  ];
  it.each(table)("%s", async (_name, text, expected) => {
    expect(await cutKept(text)).toEqual(expected);
  });

  // Kills: a whole reply that merely arrives with the cut flag being read as whole (a cut answer is never a verdict).
  it("never reads a cut answer as a verdict, even when its text is a whole reply", async () => {
    const kept = await cutKept(`{"answers":[${GOOD_TEXT("1")},${GOOD_DETAIL("2")},${GOOD_TEXT("3")}]}`);
    expect(Object.values(kept).every((value) => value !== "ran")).toBe(true);
  });
});

// ---- the pass: one extra ask, whatever mix of outcomes
const taskId = "4f0a3c2e-7b1d-4e5f-9a8b-1c2d3e4f5a6b";
const now = "2026-12-27T05:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The test suite passes", command: { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 600 } };
const claims: PlanClaim[] = [{ id: "1", text: "The README has a Troubleshooting section", kind: "file-text" }, { id: "2", text: "The helper sits in one module", kind: "detail" }];
const plan: PlanDocument = { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims, checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] } } } as never;
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] }, verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const files = [{ path: "README.md", status: "modified", patch: "@@ -1 +1,3 @@\n+## Troubleshooting\n+- a question" }, { path: "src/util.js", status: "modified", patch: "@@ -1 +1,2 @@\n+export const helper = 1;" }];
const proofStamp = { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [] } as never;

function world(reviewer: (call: number) => string) {
  const store = new MemoryDocumentStore();
  let calls = 0;
  const deps = { store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async () => { calls += 1; return reviewer(calls); }, tierReviewMeter: async () => true } as never;
  const task = { taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const run = () => runKindReviews(deps, task, { workflow: workflowOf(), proof: { plan, planOnly: true, testProof: proofStamp }, read: { files: [], complete: true }, files } as never);
  const kept = async () => (await readKeptRow(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest, PROOF_RULES_VERSION, claimTextsOf(plan)))?.rules.reviews ?? {};
  return { run, kept, calls: () => calls };
}
const cutOnce = (): string => { throw new TierReviewAnswerCut("{\"answers\":["); };
const answersOf = JSON.stringify({ answers: [{ id: "1", kind: "file-text", says: { pass: true, reason: "there" } }, { id: "2", kind: "detail" }] });

describe("the kind review pass after a cut answer", () => {
  // Kills: a cut answer stored as final at once (the reviewer would never be asked again), or a re-ask that never reads the new answer.
  it("asks once more after a cut answer, and keeps the answer that comes", async () => {
    const w = world((call) => (call === 1 ? cutOnce() : answersOf));
    await w.run(); await w.run(); await w.run();
    expect(w.calls()).toBe(2);
    const kept = await w.kept();
    expect(kept[kindReviewKeyFor("1")]?.ran).toBe(true);
    expect(kept[kindReviewKeyFor("2")]?.ran).toBe(true);
  });

  // Kills: a third paid answer: cut twice is final ("couldn't check"), and later passes never ask again.
  it("a second cut is final: two calls, never a third", async () => {
    const w = world(() => cutOnce());
    for (let pass = 0; pass < 5; pass += 1) await w.run();
    expect(w.calls()).toBe(2);
    const kept = await w.kept();
    expect(kept[kindReviewKeyFor("1")]).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
    expect(kept[kindReviewKeyFor("2")]).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
  });

  // Kills: a cut answer that shows a "no" being asked again (a second draw at a no).
  it("a cut answer that already shows a no is final at once: one call", async () => {
    const w = world(() => { throw new TierReviewAnswerCut(`{"answers":[{"id":"1","kind":"file-text","says":{"pass":false,"reason":"no"}},{"id":"2","kind":"behaviour"},`); });
    for (let pass = 0; pass < 3; pass += 1) await w.run();
    expect(w.calls()).toBe(1);
    const kept = await w.kept();
    expect(kept[kindReviewKeyFor("1")]).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
    expect(kept[kindReviewKeyFor("2")]).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
  });
});
