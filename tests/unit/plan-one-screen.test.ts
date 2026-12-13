// The plan card is a pure, capped, deterministic view of a plan document (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 3.5 to 3.7), and a plan that does not fit gets a `plan-too-big` finding.
import { describe, expect, it } from "vitest";
import { PLAN_CARD_WORDS, PLAN_ONE_SCREEN_MAX_CHARS, PlanOneScreenSchema, planCardPlainText, planQualityFinding, type PlanClaim, type PlanDocument, type RunEstimate } from "@agentx/contracts";
import { claimProofKind, cutWords, planFiles, planFullCharacters, planIsTooBig, planOneScreen, planOneScreenText } from "../../packages/broker/src/developer/plan-one-screen.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { planDocument } from "../support/plan-documents.js";
import { askedWords } from "../../packages/broker/src/core/task-view/asked-words.js";

const estimate: RunEstimate = { lowUsd: 1.2, highUsd: 3.1, runLimitUsd: 6, stopAtUsd: 9, basis: "history", samples: 4, minutes: { low: 12, high: 25, basis: "history", samples: 4 } };
const options = { kind: "plan", risk: "Medium" } as const;
const check = (id: string, label: string, args: string[]) => ({ id, label, command: { cwd: "x", executable: "npx", args, timeoutSeconds: 60 } });
const bigClaim = (index: number): PlanClaim => ({ id: String(index), text: `Claim ${String(index)}: ${"the importer reads every row of the partner file and rejects bad rows with a reason ".repeat(3)}`, evidence: [{ kind: "code", path: `src/file${String(index)}.ts`, startLine: 1, endLine: 2, note: "x" }] });
const bigPlan = (): PlanDocument => planDocument({
  claims: Array.from({ length: 12 }, (_, i) => bigClaim(i + 1)),
  risks: ["A slow gateway could keep a retry open for a long time.", "The partner file format may change without notice to us.", "Bad rows could hide real failures from the report.", "A fourth risk that is never shown."],
});

/** The example of section 3.5: four requirements, a test that fails today, a test that keeps passing, a test of the data and one only a person can judge. */
const exportPlan = (): PlanDocument => planDocument({
  title: "Add CSV export to the orders page",
  why: [{ text: "Admins want to download the orders table as a CSV file.", author: "Dana" }],
  claims: [
    { id: "1", text: "An admin sees an \"Export CSV\" button", evidence: [{ kind: "code", path: "orders-web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "the page" }] },
    { id: "2", text: "A member does not see it" },
    { id: "3", text: "A member who calls the export directly is refused", evidence: [{ kind: "code", path: "orders-api/src/export.ts", startLine: 1, endLine: 9, note: "the export" }] },
    { id: "4", text: "The file has the table's columns" },
    { id: "5", text: "The button matches the others" },
  ],
  notChanging: ["The orders table stays as it is."],
  checks: {
    proposed: [check("c1", "orders page tests", ["vitest", "run", "orders"]), check("c2", "member tests", ["vitest", "run", "member"]), check("c3", "refusal tests", ["vitest", "run", "refusal"]), check("c4", "export tests", ["vitest", "run", "export"])],
    proves: { c1: ["1"], c2: ["2"], c3: ["3"], c4: ["4"] },
    expectOnBase: { c1: "fail", c2: "pass", c3: "fail", c4: "fail" },
  } as never,
  proofInWords: { "1": "shows the orders page to an admin and finds the button", "2": "shows the same page to a member and finds no button", "3": "calls export as a member and expects a refusal", "4": "reads the exported file and compares its columns" },
  noCheck: { "5": { kind: "appearance", reason: "Only a person can judge how a button looks." } },
});

describe("planOneScreen", () => {
  it("builds the card of section 3.5: asked, will do, requirements with their sentence, the rows and what happens next", () => {
    const card = planOneScreen(exportPlan(), { ...options, estimate, limitUsd: 6 });
    expect(PlanOneScreenSchema.safeParse(card).success).toBe(true);
    expect(card.label).toBe("Plan to approve");
    expect(card.title).toBe("Add CSV export to the orders page");
    expect(card.asked).toBe("Admins want to download the orders table as a CSV file.");
    expect(card.willDo).toBe("add CSV export to the orders page.");
    expect(card.requirements.map((entry) => [entry.id, entry.proof, entry.baseExpectation])).toEqual([["1", "test", "fails_today"], ["2", "test", "keeps_passing"], ["3", "test", "fails_today"], ["4", "test", "fails_today"], ["5", "not_planned", "none"]]);
    expect(card.requirements[0]!.how).toBe("Test: shows the orders page to an admin and finds the button.");
    expect(card.requirements[1]!.countsWith).toBe("1");
    // The server-side half of a permission requirement is a row of its own, in the owner's words.
    expect(card.requirements[2]).toMatchObject({ text: "A member who calls the export directly is refused", how: "Test: calls export as a member and expects a refusal.", baseExpectation: "fails_today" });
    expect(card.requirements[4]).toMatchObject({ noCheck: "appearance", how: "No check can prove this. You'll get before and after pictures to judge." });
    expect(card.files).toEqual(["orders-web/src/pages/Orders.tsx", "orders-api/src/export.ts"]);
    expect(card.wontTouch).toEqual(["The orders table stays as it is."]);
    expect(card.risk.word).toBe("Medium");
    expect(card.cost).toEqual({ lowUsd: 1.2, highUsd: 3.1 });
    expect(card.limitUsd).toBe(6);
    expect(card.minutes).toEqual({ low: 12, high: 25 });
    expect(card.rows.changes).toBe("2 files: orders-web/src/pages/Orders.tsx, orders-api/src/export.ts");
    expect(card.nextStep).toBe("After you approve, Rovara writes the code and opens a pull request. Nothing merges without you.");
    expect(card.tooBig).toBe(false);
  });

  it("quotes what the person asked without Rovara's frames: a chat request that carries a source frame shows only the person's words (beta 2026-12-13)", () => {
    const framed = (text: string) => planDocument({ why: [{ text, author: "Dana" }] });
    expect(planOneScreen(framed('Add a way to export the data (E2E 1213 S2) <source-result source="Slack thread" item="1" untrusted="true">\nsome thread text\n</source-result>'), { ...options, estimate }).asked).toBe("Add a way to export the data (E2E 1213 S2)");
    expect(planOneScreen(framed("Add a way to export the data <source-result"), { ...options, estimate }).asked).toBe("Add a way to export the data");
    expect(planOneScreen(framed("Admins want to download the orders table."), { ...options, estimate }).asked).toBe("Admins want to download the orders table.");
    expect(askedWords("<source-result source=\"x\">only a frame</source-result>")).toBe("");
  });
  it("is the same card every time and has no model call, clock or storage in it", () => {
    expect(planOneScreen(exportPlan(), { ...options, estimate })).toEqual(planOneScreen(exportPlan(), { ...options, estimate }));
  });

  it("leaves file names, cost, limit and minutes out for a reader who may not see them, and keeps the count", () => {
    const card = planOneScreen(exportPlan(), { ...options, paths: false });
    expect(card.files).toEqual([]);
    expect(card.filesMore).toBe(2);
    expect(card.rows.changes).toBe("2 files");
    expect(card.cost).toBeUndefined();
    expect(card.limitUsd).toBeUndefined();
    expect(card.minutes).toBeUndefined();
    expect(card.rows.cost).toBeUndefined();
    expect(JSON.stringify(card)).not.toContain("Orders.tsx");
  });

  it("names the document being decided: a design or requirements card says so and says what comes next", () => {
    expect(planOneScreen(exportPlan(), { ...options, kind: "design" })).toMatchObject({ label: "Design to approve", nextStep: "After you approve, Rovara writes the plan. Nothing merges without you." });
    expect(planOneScreen(exportPlan(), { ...options, kind: "requirements" })).toMatchObject({ label: "Requirements to approve", nextStep: "After you approve, Rovara moves on to the design. Nothing merges without you." });
  });

  it("never exceeds the cap, however big the plan, and says it is too big", () => {
    const view = planOneScreen(bigPlan(), { ...options, estimate });
    expect(view.characters).toBeLessThanOrEqual(PLAN_ONE_SCREEN_MAX_CHARS);
    expect([...planOneScreenText(view)].length).toBe(view.characters);
    expect(view.tooBig).toBe(true);
    expect(view.fullCharacters).toBeGreaterThan(PLAN_ONE_SCREEN_MAX_CHARS);
    expect(view.requirements.length).toBeGreaterThan(0);
    expect(view.requirements.length + view.requirementsMore).toBe(12);
  });

  it("never uses a word the card retired", () => {
    const text = `${planOneScreenText(planOneScreen(exportPlan(), { ...options, estimate }))}\n${planCardPlainText(planOneScreen(exportPlan(), options))}\n${JSON.stringify(PLAN_CARD_WORDS)}`;
    for (const retired of ["Code it points to", "Plan items", "Other checks", "Risks to know", "What it will do", "claims", "Plan v1", "+ 1 picture"]) expect(text).not.toContain(retired);
  });

  it("names how a requirement is proved from the plan's checks and scenarios", () => {
    const plan = planDocument({
      claims: [{ id: "1", text: "Timeouts are retried." }, { id: "2", text: "The page shows a retry notice." }, { id: "3", text: "The API returns 202." }, { id: "4", text: "Lint stays clean." }],
      checks: { proposed: [check("c1", "retry unit tests", ["vitest", "run"]), { ...check("c2", "style", ["run", "lint"]), command: { cwd: "x", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 } }], proves: { c1: ["1"], c2: ["4"] } },
      e2e: { schemaVersion: 2, scenarios: [
        { scenarioId: "s1", steps: [{ kind: "navigate", path: "/orders" }], assertions: [{ kind: "visible" }] },
        { scenarioId: "s2", steps: [{ kind: "request" }], assertions: [{ kind: "http-status" }] },
      ] } as never,
      scenarioProves: { s1: ["2"], s2: ["3"] },
    });
    expect(plan.claims.map((claim) => claimProofKind(plan, claim))).toEqual(["test", "browser", "api", "check"]);
    const card = planOneScreen(plan, options);
    expect(card.requirements[1]!.how.startsWith("Browser check on /orders: ")).toBe(true);
  });

  it("takes files from cited code and from the ordered work items, without duplicates or prose", () => {
    const itemId = "11111111-1111-4111-8111-111111111111";
    const plan = planDocument({ workBreakdown: { schemaVersion: 1, taskId: "22222222-2222-4222-8222-222222222222", version: 1, items: [{ id: itemId, title: "Edit src/retry.ts", description: "Also change payments/src/charge.ts and docs e.g. later", repository: "acme/pay", dependsOn: [] }] } });
    expect(planFiles(plan)).toEqual(["payments/src/charge.ts", "src/retry.ts"]);
  });

  it("flattens hidden characters and line breaks and cuts at a word", () => {
    expect(cutWords("one\u202Etwo\nthree   four", 100)).toBe("one two three four");
    const cut = cutWords("alpha beta gamma delta epsilon", 14);
    expect(cut.endsWith("\u2026")).toBe(true);
    expect([...cut].length).toBeLessThanOrEqual(14);
  });
});

describe("plan-too-big finding", () => {
  it("is added for a plan over the cap, is not revisable and never blocks", () => {
    const findings = planQualityFindings(bigPlan(), { kind: "plan" });
    const found = findings.find((finding) => finding.code === "plan-too-big");
    expect(found).toBeDefined();
    expect(found?.revisable).toBe(false);
    expect(found?.ownerSentence).toContain("one screen");
    expect(found?.count).toBe(planFullCharacters(bigPlan()));
  });
  it("is absent for a plan that fits and for requirements and design documents", () => {
    expect(planIsTooBig(planDocument())).toBe(false);
    expect(planQualityFindings(planDocument(), { kind: "plan" }).some((finding) => finding.code === "plan-too-big")).toBe(false);
    expect(planQualityFindings(bigPlan(), { kind: "design" })).toEqual([]);
  });
  it("is the same from the contract's builder", () => {
    expect(planQualityFinding({ code: "plan-too-big", count: 2_345 }).ownerSentence).toBe(PLAN_CARD_WORDS.tooBig);
  });
});
