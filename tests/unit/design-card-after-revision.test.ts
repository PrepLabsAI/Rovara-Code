// LIVE-BUG (beta matrix trial 3, 2026-12-12): after one design revision the plan card was blank and no approval form was drawn. The planner's answer to the reviewers is stored as the design template's Markdown
// (`designResolveOutcome`), and the card read only structured documents. A reviewed design that is Markdown now has a card made from the requirements it covers, with its own title and the files it names.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalPlanJson } from "@agentx/contracts";
import { CARD_UNAVAILABLE, planCardResultOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { planDocument } from "../support/plan-documents.js";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const OWNER = "owner-key";
const WORKSPACE = "ws-1";
const prefix = `private/${OWNER}/${WORKSPACE}/`;

const REVISED = "# Retry failed payments, with a cap\n\n## §1 Problem and goal\nR1 and R2.\n\n## §3 Proposed design\nChange `payments/src/retry.ts` to cap the retries.\n";

function world(options: { revised?: boolean; structuredBase?: boolean } = {}) {
  const objects = new Map<string, string>();
  const structured = canonicalPlanJson(planDocument());
  const artifacts: Array<Record<string, unknown>> = [];
  if (options.structuredBase !== false) {
    objects.set(`${prefix}plan-documents/d1.json`, structured);
    artifacts.push({ id: "d1", type: "design", version: 1, sha256: sha(structured), producer: "x", objectKey: `${prefix}plan-documents/d1.json`, createdAt: "2026-12-12T10:00:00.000Z", format: "structured" });
  }
  if (options.revised !== false) {
    objects.set(`${prefix}plan-documents/d2.md`, REVISED);
    artifacts.push({ id: "d2", type: "design", version: 2, sha256: sha(REVISED), producer: "x", objectKey: `${prefix}plan-documents/d2.md`, createdAt: "2026-12-12T11:00:00.000Z", format: "markdown" });
  }
  const task = { taskId: "t-1", ownerKey: OWNER, workspaceId: WORKSPACE, companyId: "c", requestText: "Retry failed payments",
    workflow: { stage: "PLAN_REVIEW", state: "WAITING", path: "FULL", reviewPhase: "DESIGN", revision: 9, artifacts, decisions: [],
      designReview: { decidedBy: "auto", reasons: [], status: "done", tier: "standard", spentUsd: 0.5, rounds: [] } } };
  return { task: task as never, read: async (key: string) => objects.get(key) };
}

describe("a reviewed design the planner revised (stored as Markdown)", () => {
  it("has a card: the requirements it covers, its own title and the files it names", async () => {
    const w = world();
    const result = await planCardResultOf(w.read, w.task, { paths: true, money: undefined });
    expect(result.unavailable).toBeUndefined();
    expect(result.card).toMatchObject({ kind: "design", title: "Retry failed payments, with a cap" });
    expect(result.card!.requirements.length).toBeGreaterThan(0);
    expect(result.card!.files).toContain("payments/src/retry.ts");
  });

  it("keeps the file names back from a reader who may not read source", async () => {
    const w = world();
    const result = await planCardResultOf(w.read, w.task, { paths: false, money: undefined });
    expect(result.card!.files).toEqual([]);
  });

  it("has no card, in plain words, when the task holds no structured document to take the requirements from", async () => {
    const w = world({ structuredBase: false });
    const result = await planCardResultOf(w.read, w.task, { paths: true, money: undefined });
    expect(result.card).toBeUndefined();
    expect(result.unavailable).toEqual(CARD_UNAVAILABLE.markdown);
  });

  it("is still no card for a Markdown document that is not a reviewed design", async () => {
    const w = world();
    (w.task as unknown as { workflow: Record<string, unknown> }).workflow["designReview"] = undefined;
    const result = await planCardResultOf(w.read, w.task, { paths: true, money: undefined });
    expect(result.unavailable).toEqual(CARD_UNAVAILABLE.markdown);
  });
});
