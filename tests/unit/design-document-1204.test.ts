// G1204-186: the design document of a Full task is a real design (approach, changes with reasons, interfaces, alternatives, risks, requirements covered), not the requirements' claim list again.
// Proved here: the design of a small fixture task has an approach and changes and is not the requirements list; the schema validates (and refuses what it should); a design written before the member reads, serves and renders as before;
// the prompt asks for the member only of a Rovara Code version 2 design; a design without it is asked for once by the worker and kept in the older shape by the broker; the next document is not shown a member it may not write; the served answer reads with the Code API row's schema.
import { PLAN_DESIGN_SENTENCE, PlanDesignSchema, asksForDesignMember, canonicalPlanJson, designMissingParts, planDocumentMarkdown, parsePlanDocument, readCanonicalPlan, repositoryRelativeArea, type PlanDocument } from "@agentx/contracts";
import { PlanDocumentWireSchema } from "@preplabsai/rovara-code-api";
import { describe, expect, it } from "vitest";
import { renderPlanDocument } from "../../packages/broker/src/aws/plan-page/render-plan.js";
import { readTaskPlanDocument } from "../../packages/broker/src/aws/task-plan-document.js";
import { readPlanAnswer } from "../../packages/broker/src/core/plan/answer.js";
import { structuredPlanIntro } from "../../packages/broker/src/core/plan/prompts.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { readsAsRow } from "../support/code-api-row-read.js";
import { pageTask } from "../support/page-tasks.js";
import { designMember, designPlanDocument, planAnswer, planDocument } from "../support/plan-documents.js";

const repositories = [{ name: "demo", path: "repo/demo" }];
const task = { taskId: "11111111-1111-4111-8111-111111111111", requestText: "Retry failed payments", developerName: "Priya" };
const read = (plan: PlanDocument, over: { definitionVersion?: "1.0.0" | "1.1.0"; kind?: "design" | "plan" | "requirements" } = {}) =>
  readPlanAnswer({ kind: over.kind ?? "design", workflow: { definitionVersion: over.definitionVersion ?? "1.1.0" }, task, repositories, earlier: [], content: planAnswer(plan) });

describe("a design for a small fixture task", () => {
  const requirements = planDocument();
  // The planner names the file as the workspace shows it (repo/<name>/...).
  const prefixed = designMember();
  prefixed.changes[0] = { ...prefixed.changes[0]!, area: "repo/demo/payments/src/charge.ts" };
  const answer = read(designPlanDocument({ design: prefixed }));

  it("has an approach and changes, each with its reason", () => {
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const { design } = answer.plan;
    expect(design?.approach.length ?? 0).toBeGreaterThan(40);
    expect(design?.changes.length).toBeGreaterThan(0);
    for (const change of design!.changes) expect([change.area, change.change, change.why].every((words) => words.length > 0)).toBe(true);
  });

  it("is not the requirements list: no design sentence is a requirement's words, and requirements are covered by number", () => {
    if (!answer.ok) throw new Error("the design should be readable");
    const requirementWords = new Set(requirements.claims.flatMap((claim) => [claim.text, ...(claim.children ?? []).map((child) => child.text)]));
    const designWords = [answer.plan.design!.approach, ...answer.plan.design!.changes.flatMap((entry) => [entry.change, entry.why]), ...answer.plan.design!.covers.map((entry) => entry.how)];
    expect(designWords.filter((words) => requirementWords.has(words))).toEqual([]);
    expect(answer.plan.design).not.toEqual({ claims: requirements.claims });
    expect(answer.plan.design!.covers.map((entry) => entry.requirementId)).toEqual(["1", "2"]);
    expect(JSON.stringify(answer.plan.design)).not.toContain("Payments that fail with a timeout are retried.");
  });

  it("names files from the repository root, without the workspace's repo/<name>/ prefix", () => {
    if (!answer.ok) throw new Error("the design should be readable");
    expect(answer.plan.design!.changes[0]!.area).toBe("payments/src/charge.ts");
    expect(answer.plan.design!.changes[1]!.area).toBe("the payments settings");
    expect(repositoryRelativeArea("/mnt/workspace/repo/demo/src/x.ts")).toBe("src/x.ts");
    expect(repositoryRelativeArea("repo/demo")).toBe("repo/demo");
    expect(repositoryRelativeArea("src/repo/x.ts")).toBe("src/repo/x.ts");
  });
});

describe("the design schema", () => {
  it("validates a full design and a short one (a small docs task)", () => {
    expect(PlanDesignSchema.safeParse(designMember()).success).toBe(true);
    const small = { approach: "Add one line to the README.", changes: [{ area: "README.md", change: "Add the install command.", why: "It is the first thing a reader looks for." }], covers: [{ requirementId: "1", how: "the new line" }] };
    expect(PlanDesignSchema.safeParse(small).success).toBe(true);
  });

  it("refuses a design with no changes, no covered requirement, more than 2 alternatives, or an unknown member", () => {
    const bad = (over: Record<string, unknown>) => PlanDesignSchema.safeParse({ ...designMember(), ...over }).success;
    expect(bad({ changes: [] })).toBe(false);
    expect(bad({ covers: [] })).toBe(false);
    expect(bad({ approach: "" })).toBe(false);
    expect(bad({ alternatives: [1, 2, 3].map((n) => ({ option: `Option ${n}`, whyNot: "No." })) })).toBe(false);
    expect(bad({ copyOfRequirements: ["x"] })).toBe(false);
  });

  it("is read from the planner's answer on a design, refused on any other document, and must cover a requirement the plan has", () => {
    const withDesign = designPlanDocument();
    expect(parsePlanDocument(planAnswer(withDesign), { kind: "design" }).ok).toBe(true);
    for (const kind of ["requirements", "plan"] as const) {
      const refused = parsePlanDocument(planAnswer(withDesign), { kind });
      expect(refused).toMatchObject({ ok: false, errors: ["the plan: the design member belongs only in the design"] });
    }
    const stray = parsePlanDocument(planAnswer(designPlanDocument({ design: designMember({ covers: [{ requirementId: "9", how: "x" }] }) })), { kind: "design" });
    expect(stray).toMatchObject({ ok: false, errors: ["design: it covers requirement 9, which the plan does not have"] });
  });
});

describe("a design written before the member", () => {
  const old = planDocument();
  it("still reads, with no design member, and its Markdown copy has no Design section", () => {
    const stored = readCanonicalPlan(canonicalPlanJson(old));
    expect(stored).toBeDefined();
    expect(stored!.design).toBeUndefined();
    expect(planDocumentMarkdown(stored!, { kind: "design", version: 1, sha256: "a".repeat(64) })).not.toContain("## Design");
  });

  it("is still accepted on a version 1 task and on a version 2 task alike", () => {
    expect(parsePlanDocument(planAnswer(old), { kind: "design" }).ok).toBe(true);
    expect(read(old, { definitionVersion: "1.0.0" }).ok).toBe(true);
    expect(designMissingParts(old)).toHaveLength(1);
    // The worker asked once; a design that still has no member is kept in the older shape, not failed or sent back for a second paid run (G1204-186).
    expect(read(old).ok).toBe(true);
  });

  it("is served whole with the plan row's schema, and so is one that has the member", async () => {
    for (const plan of [old, designPlanDocument()]) {
      const fixture = pageTask({ path: "FULL", reviewPhase: "DESIGN" });
      fixture.addVersion("design", plan);
      const record = fixture.db.get(`DEVTASK#${fixture.taskId}`, "META") as never;
      const served = await readTaskPlanDocument(record, async (key) => fixture.objects.get(key), { document: "design" });
      const body = JSON.parse(JSON.stringify({ plan: served })) as { plan: { content: { claims: unknown[]; design?: unknown } } };
      expect(body.plan.content.claims.length).toBeGreaterThan(0);
      expect(body.plan.content.design !== undefined).toBe(plan.design !== undefined);
      readsAsRow("tasks.plan", body);
    }
  });

  it("renders as before, and with the design's sections when it has them", async () => {
    const input = { anchor: "design" as const, kind: "design" as const, version: 1, approved: false, current: true, openWhatChanged: false };
    const before = await renderPlanDocument({ ...input, plan: old });
    expect(before).not.toContain("design-approach");
    const after = await renderPlanDocument({ ...input, plan: designPlanDocument() });
    for (const heading of ["Approach", "Changes", "Alternatives considered", "Design risks", "Requirements covered"]) expect(after).toContain(`<h3>${heading}</h3>`);
    expect(after).not.toContain("Interfaces and data");
  });
});

describe("the wire shape", () => {
  it("reads a design member, nothing dropped, and refuses one of the wrong type", () => {
    const content = JSON.parse(JSON.stringify(designPlanDocument())) as unknown;
    const parsed = PlanDocumentWireSchema.safeParse(content);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(content);
    expect(PlanDocumentWireSchema.safeParse({ ...(content as object), design: { changes: "none" } }).success).toBe(false);
    expect(PlanDocumentWireSchema.safeParse({ claims: [] }).success).toBe(true);
  });
});

describe("the Markdown copy", () => {
  it("has a Design section with the approach, the changes, the alternatives, the risks and the requirements covered", () => {
    const copy = planDocumentMarkdown(designPlanDocument(), { kind: "design", version: 1, sha256: "a".repeat(64) });
    expect(copy).toContain("### Approach");
    expect(copy).toContain("- payments/src/charge.ts: Wrap the gateway call in a bounded retry. (why:");
    expect(copy).toContain("not chosen because The same rule would be copied");
    expect(copy).toContain("### Requirements covered\n- 1: the retry in charge.ts");
    expect(copy).not.toContain("### Interfaces and data");
  });
});

describe("what the planner is asked", () => {
  it("asks a Rovara Code version 2 design for the member, in the words the worker looks for", () => {
    const text = planDocumentInstructions({ kind: "design", path: "FULL", requiredParts: true });
    expect(text).toContain("type PlanDesign = {");
    expect(text).toContain("design: PlanDesign;");
    expect(asksForDesignMember(text)).toBe(true);
    expect(text).toContain(PLAN_DESIGN_SENTENCE);
    expect(text).toContain("not the requirements again");
  });

  it("leaves every other prompt as it was", () => {
    for (const input of [{ kind: "design" as const, path: "FULL" as const }, { kind: "requirements" as const, path: "FULL" as const, requiredParts: true }, { kind: "plan" as const, path: "FULL" as const, requiredParts: true }, { kind: "plan" as const, path: "QUICK" as const, requiredParts: true }]) {
      const text = planDocumentInstructions(input);
      expect(asksForDesignMember(text)).toBe(false);
      expect(text).not.toContain("PlanDesign");
    }
  });

  it("does not show the coding plan a design member it may not write, and gives it the design's words instead", () => {
    const building = structuredPlanIntro({ kind: "plan", previous: { kind: "design", version: 1, plan: designPlanDocument(), chosen: [] } });
    expect(building).not.toContain('"design"');
    expect(building).toContain("The approved design, in words");
    expect(building).toContain("- payments/src/charge.ts: Wrap the gateway call");
    const revising = structuredPlanIntro({ kind: "design", previous: { kind: "design", version: 1, plan: designPlanDocument(), chosen: [] } });
    expect(revising).toContain('"design"');
  });

  it("names what a design without the member is missing, in the words the worker asks with", () => {
    expect(designMissingParts(designPlanDocument())).toEqual([]);
    expect(designMissingParts(planDocument())).toHaveLength(1);
  });
});
