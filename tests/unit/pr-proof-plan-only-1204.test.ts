// G1204-66 and G1204-68 (the prod walk of a finished Quick task): a task with no design review still tells the pull request which of the plan's requirements its checks covered. The Proof table's input
// was the design review's context alone, so a plan with claims and checks that prove them was lost at publish and the description said "not matched to individual checks".
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalPlanJson, type PlanDocument } from "@agentx/contracts";
import { approvedCodingPlan, proofContextOf } from "../../packages/broker/src/core/build-step/plan-input.js";
import { notChangingCounts } from "../../packages/broker/src/core/proof/proof-table.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { descriptionContextOf, descriptionInputsOf } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { SCENARIOS } from "../support/pr-body-scenarios.js";
import { TASK_ID } from "../support/merge-world.js";
import { host } from "../support/service-host.js";

const plan = (proves: Record<string, string[]>): PlanDocument => ({
  schemaVersion: 1, title: "Append a line", why: [{ text: "The README should end with the line.", author: "Priya N." }],
  claims: [{ id: "1", text: "README.md ends with the line Beta check." }], notChanging: ["Nothing else in README.md changes."], risks: ["The line could be added twice."], decisions: [],
  checks: { proposed: Object.keys(proves).map((id) => ({ id, label: `Check ${id}`, command: { cwd: "repo/demo", executable: "npm", args: ["run", "lint"], timeoutSeconds: 30 } })), proves },
});
const artifactOf = (document: PlanDocument) => {
  const text = canonicalPlanJson(document);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: "2026-11-09T10:00:00.000Z", format: "structured" };
  return { artifact, reader: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
};
const approvalOf = (sha256: string) => ({ decision: "APPROVE", artifactDigest: sha256, source: "GATE" });
const approvedOf = async (document: PlanDocument, approved = true) => {
  const { artifact, reader } = artifactOf(document);
  return approvedCodingPlan(reader, { artifacts: [artifact], decisions: approved ? [approvalOf(artifact.sha256)] : [] } as never);
};

describe("the proof context of a task with no design review", () => {
  it("is the approved plan alone, with its claims and the checks that prove them", async () => {
    const document = plan({ unit: ["1"] });
    const approved = await approvedOf(document);
    expect(approved.structured).toEqual(document);
    expect(proofContextOf(undefined, approved)).toEqual({ plan: document, planOnly: true });
  });
  it("is the plan a person approved for its digest: a plan with no approval for it (a draft or a replan that came later) is not listed", async () => {
    const approved = await approvedOf(plan({ unit: ["1"] }), false);
    expect(approved.structured).toBeUndefined();
    expect(proofContextOf(undefined, approved)).toBeUndefined();
    const { artifact, reader } = artifactOf(plan({ unit: ["1"] }));
    const other = await approvedCodingPlan(reader, { artifacts: [artifact], decisions: [approvalOf("0".repeat(64)), { decision: "REQUEST_CHANGES", artifactDigest: artifact.sha256, source: "GATE" }] } as never);
    expect(other.structured).toBeUndefined();
  });
  it("is the design review's context when there is one, and nothing when the plan is not structured or has no claims", async () => {
    const approved = await approvedOf(plan({ unit: ["1"] }));
    const designed = { plan: plan({}), design: { line: "Design approved.", linksFor: () => new Map() } };
    expect(proofContextOf(designed, approved)).toBe(designed);
    expect(proofContextOf(undefined, undefined)).toBeUndefined();
    expect(proofContextOf(undefined, { text: "1. A Markdown plan." } as never)).toBeUndefined();
    expect(proofContextOf(undefined, { structured: { ...plan({}), claims: [] } })).toBeUndefined();
  });
});

describe("the description of a task whose proof context is the plan alone", () => {
  const inputs = SCENARIOS[1]!.build().inputs;
  const bodyWith = (proof: unknown) => workflowPullRequestBody({ title: "Task" }, { ...inputs.workflow, artifacts: [...inputs.workflow.artifacts, { type: "plan" }] } as unknown as typeof inputs.workflow, "Append a line.\n", undefined,
    { ...inputs.context, proof: proof as never, testing: undefined, evidenceWriter: undefined }, []);
  const planOnly = (document: PlanDocument) => proofContextOf(undefined, { structured: document });

  it("says which requirement its check covered, and never that the plan is not matched to checks", () => {
    const body = bodyWith(planOnly(plan({ unit: ["1"] })));
    expect(body).toContain("**Proven** 0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change).");
    expect(body).not.toContain("not matched to individual checks");
    expect(body).toContain("| 1: README.md ends with the line Beta check. |");
    expect(body).toContain("| Not proven: this check runs code, so it can't show the text is there |");
  });
  it("counts the Not changing item beside the requirement, as the plan card lists it (G1204-68)", () => {
    const body = bodyWith(planOnly(plan({ unit: ["1"], int: ["nc1"] })));
    expect(body).toContain('**Proven** 0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change). 1 of 1 "Not changing" item checked.');
    expect(bodyWith(planOnly(plan({ unit: ["1"] })))).not.toContain("Not changing");
  });
  it("adds nothing else to the description: no weakening note, no extra thing to check", () => {
    const without = bodyWith(undefined);
    const withPlan = bodyWith(planOnly(plan({ unit: ["1"], int: ["nc1"] })));
    expect(withPlan).not.toContain("Test weakening");
    const heading = (text: string) => text.split("\n").find((line) => line.startsWith("## "))!;
    // The plan's requirement is checked but not proven: the heading says "Not proven · 0 of 1 requirements proven", never "checks passed" beside "0 of 1 proven". Everything after the result words is as it was.
    expect(heading(withPlan)).toBe(heading(without).replace("Rovara's checks passed", "Not proven · 0 of 1 requirements proven"));
  });
  it("keeps the honest words when the plan's requirements really are not matched to checks (a plan that is not structured)", () => {
    const body = bodyWith(undefined);
    expect(body).toContain("**Proven** The plan's requirements are not matched to individual checks.");
  });
  it("a Not changing item whose check failed is counted as failed, never as checked", () => {
    const failing = { ...inputs.workflow, verification: { ...inputs.workflow.verification!, results: inputs.workflow.verification!.results.map((result) => (result.checkId === "int" ? { ...result, status: "FAILED" as const } : result)) } };
    const body = workflowPullRequestBody({ title: "Task" }, { ...failing, artifacts: [...failing.artifacts, { type: "plan" }] } as unknown as typeof inputs.workflow, "Append a line.\n", undefined,
      { ...inputs.context, proof: planOnly(plan({ unit: ["1"], int: ["nc1"] })) as never, testing: undefined, evidenceWriter: undefined }, []);
    expect(body).toContain('0 of 1 "Not changing" item checked. 1 failed.');
    expect(body).not.toContain('1 of 1 "Not changing"');
  });
});

describe("the Not changing items a check covers (never more than the checks showed)", () => {
  const two = { ...plan({ a: ["nc1"], b: ["nc1"], c: ["nc2"] }), notChanging: ["One.", "Two.", "Three."] };
  const result = (checkId: string, status: "PASS" | "FAILED", couldNotRun?: true) => ({ checkId, label: checkId, status, ...(couldNotRun === undefined ? {} : { couldNotRun }) });
  it("counts an item checked only when every check that covers it passed", () => {
    expect(notChangingCounts({ plan: two, checkResults: [result("a", "PASS"), result("b", "PASS"), result("c", "PASS")] })).toEqual({ total: 3, checked: 2, failed: 0 });
    // b did not run, so item 1 is not claimed; c is missing, so item 2 is not claimed; item 3 has no check.
    expect(notChangingCounts({ plan: two, checkResults: [result("a", "PASS"), result("b", "PASS", true)] })).toEqual({ total: 3, checked: 0, failed: 0 });
    expect(notChangingCounts({ plan: two, checkResults: [result("a", "PASS"), result("b", "FAILED"), result("c", "PASS")] })).toEqual({ total: 3, checked: 1, failed: 1 });
    expect(notChangingCounts({ plan: { ...two, notChanging: [] }, checkResults: [] })).toBeUndefined();
  });
});

// The wiring: the description's inputs (and so the publish step, which reads the same plan) carry the plan-only context when the install has no design review.
describe("the description's inputs for a task with no design review", () => {
  it("hold the approved plan's claims for the Proof table, and nothing when the plan is not structured", async () => {
    const w = await host();
    const task = (await readTask(w.h.deps, TASK_ID))!;
    const document = plan({ unit: ["1"] });
    const { artifact, reader } = artifactOf(document);
    const workflow = { ...task.workflow!, artifacts: [...task.workflow!.artifacts, artifact], decisions: [...task.workflow!.decisions, approvalOf(artifact.sha256)] } as unknown as typeof task.workflow & object;
    const deps = { ...w.h.deps, artifacts: reader, designReview: undefined } as unknown as typeof w.h.deps;
    const inputs = await descriptionInputsOf(deps, task, workflow, workflow.candidate!.digest);
    expect(inputs.proof).toEqual({ plan: document, planOnly: true });
    expect(descriptionContextOf(inputs, { mergeOrderLines: [], lessonsUsed: undefined }).proof).toEqual({ plan: document, planOnly: true });
    const markdown = { ...artifact, format: "markdown", sha256: createHash("sha256").update("1. Do it.", "utf8").digest("hex"), objectKey: "plans/m.md" };
    const readMarkdown = { get: async (key: string) => (key === "plans/m.md" ? new TextEncoder().encode("1. Do it.") : undefined) };
    const plain = await descriptionInputsOf({ ...deps, artifacts: readMarkdown }, task, { ...workflow, artifacts: [...task.workflow!.artifacts, markdown] } as typeof workflow, workflow.candidate!.digest);
    expect(plain.proof).toBeUndefined();
  });
});
