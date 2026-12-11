// ONE-PLAN 1210 Part 3: the plan card's plan check (a requirement needs a check with a sentence or an explicit "no check" with a reason; a role or permission requirement needs its server-side claim), the planner's new fields,
// the task view's card (and its guard: an open approval never shows beside an "Approved" badge), and the plain-text renders of Slack, Linear and the pull request with their goldens.
import { describe, expect, it } from "vitest";
import {
  PLAN_CARD_WORDS, PlanCardViewSchema, planCardNoCheckWords, planCardProofLabel, parsePlanDocument, planCardPlainText, planFromWire, readCanonicalPlan, canonicalPlanJson, type PlanDocument, type RunEstimate, type TaskViewCore,
} from "@agentx/contracts";
import { createWorkflowSnapshot, WorkflowSnapshotSchema } from "../../packages/contracts/src/task-workflow-node.js";
import { planQualityFindings, isPermissionClaim, isServerRefusalClaim } from "../../packages/broker/src/developer/plan-quality.js";
import { planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { planCardViewOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { planCardTicketLines } from "../../packages/broker/src/core/ticket-updates/thread-render.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { planSummaryEntryOf, statusEntryOf } from "../../packages/broker/src/core/task-log/entries.js";
import { renderReplies, renderRoot } from "../../packages/broker/src/core/ticket-updates/thread-render.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const estimate: RunEstimate = { lowUsd: 0.4, highUsd: 0.9, runLimitUsd: 6, stopAtUsd: 9, basis: "history", samples: 4, minutes: { low: 10, high: 20, basis: "history", samples: 4 } };
const check = (id: string, label: string, args: string[]) => ({ id, label, command: { cwd: "x", executable: "npx", args, timeoutSeconds: 60 } });
const codingInput = { kind: "plan" as const, checks: { repositoryPaths: ["repo"], required: [] } };

/** The example of section 3.5 with both halves of its permission requirement: the screen and the server. */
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

const codes = (plan: PlanDocument): string[] => planQualityFindings(plan, { kind: "plan" }).map((finding) => finding.code);

describe("the plan check: how every requirement is proved", () => {
  it("refuses a requirement with no check and no reason, and says which one", () => {
    const plan = { ...exportPlan(), noCheck: undefined } as PlanDocument;
    delete plan.noCheck;
    const finding = planQualityFindings(plan, { kind: "plan" }).find((entry) => entry.code === "proof-sentence-missing");
    expect(finding).toBeDefined();
    expect(finding?.claimIds).toEqual(["5"]);
    expect(finding?.revisable).toBe(true);
    expect(finding?.plannerLine).toContain("noCheck");
  });

  it("refuses a requirement whose check has no sentence", () => {
    const plan = { ...exportPlan(), proofInWords: { "1": "shows the orders page to an admin and finds the button" } } as PlanDocument;
    expect(planQualityFindings(plan, { kind: "plan" }).find((entry) => entry.code === "proof-sentence-missing")?.claimIds).toEqual(["2", "3", "4"]);
  });

  it("accepts a check with a sentence and an explicit no check with a reason", () => {
    expect(codes(exportPlan())).not.toContain("proof-sentence-missing");
  });

  it("takes a plan that says no check applies at all as having said it for every requirement", () => {
    const plan = planDocument({ checks: { proposed: [], proves: {}, noneReason: "A wording change; nothing runs." } as never });
    expect(codes(plan)).not.toContain("proof-sentence-missing");
  });

  it("is asked of a coding plan only", () => {
    expect(planQualityFindings(planDocument(), { kind: "design" })).toEqual([]);
    expect(planQualityFindings(planDocument(), { kind: "requirements" })).toEqual([]);
  });
});

describe("the plan check: a role or permission requirement is two claims", () => {
  it("knows a permission claim from an ordinary one", () => {
    for (const text of ["Only admins can export the table", "A member does not see it", "The export is admin-only", "Exporting requires the manager role", "A viewer cannot delete an order"]) expect(isPermissionClaim({ id: "1", text }), text).toBe(true);
    for (const text of ["Payments that fail with a timeout are retried.", "A payment is never charged twice.", "The file has the table's columns", "The button matches the others"]) expect(isPermissionClaim({ id: "1", text }), text).toBe(false);
    expect(isServerRefusalClaim({ id: "3", text: "A member who calls the export directly is refused" })).toBe(true);
    expect(isServerRefusalClaim({ id: "2", text: "A member does not see it" })).toBe(false);
  });

  it("refuses a plan that proves only what a member sees and has no server-side claim", () => {
    const plan = { ...exportPlan(), claims: exportPlan().claims.filter((claim) => claim.id !== "3") } as PlanDocument;
    const finding = planQualityFindings(plan, { kind: "plan" }).find((entry) => entry.code === "permission-server-claim-missing");
    expect(finding?.claimIds).toEqual(["2"]);
    expect(finding?.revisable).toBe(true);
    expect(finding?.plannerLine).toContain("refused when they call it directly");
    expect(finding?.ownerSentence).toContain("refused when they call it directly");
  });

  it("accepts the server-side claim proved by a check, and accepts it as an explicit no check that reads Not proven", () => {
    expect(codes(exportPlan())).not.toContain("permission-server-claim-missing");
    const unproved = { ...exportPlan(), noCheck: { ...exportPlan().noCheck, "3": { kind: "other", reason: "No test can call the export as a member here." } } } as PlanDocument;
    const checks = { ...unproved.checks!, proves: { c1: ["1"], c2: ["2"], c4: ["4"] }, proposed: unproved.checks!.proposed.filter((entry) => entry.id !== "c3") };
    const proofInWords = { ...unproved.proofInWords }; delete proofInWords["3"];
    const plan = { ...unproved, checks, proofInWords } as PlanDocument;
    expect(codes(plan)).not.toContain("permission-server-claim-missing");
    expect(codes(plan)).not.toContain("proof-sentence-missing");
    const card = planOneScreen(plan, { kind: "plan", risk: "Medium" });
    expect(card.requirements[2]).toMatchObject({ proof: "not_planned", noCheck: "other", how: PLAN_CARD_WORDS.noCheckOther });
  });

  it("leaves a plan with no permission requirement as it was", () => {
    const plan = planDocument({ noCheck: { "1": { kind: "other", reason: "A wording change." }, "2": { kind: "other", reason: "A wording change." } } });
    expect(codes(plan)).not.toContain("permission-server-claim-missing");
    expect(codes(plan)).not.toContain("proof-sentence-missing");
    expect(planDocument().claims.some((claim) => isPermissionClaim(claim))).toBe(false);
  });

  it("shows both rows on the card, the server half in the owner's words", () => {
    const card = planOneScreen(exportPlan(), { kind: "plan", risk: "Medium" });
    expect(card.requirements.map((entry) => entry.text)).toEqual(["An admin sees an \"Export CSV\" button", "A member does not see it", "A member who calls the export directly is refused", "The file has the table's columns", "The button matches the others"]);
    const text = planCardPlainText(card);
    expect(text).toContain("3. A member who calls the export directly is refused · proved by a test");
    expect(card.requirements[2]!.how).toBe("Test: calls export as a member and expects a refusal.");
    expect(card.requirements[2]!.baseExpectation).toBe("fails_today");
  });

  it("is asked of the planner in the planner's instructions", () => {
    const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true });
    expect(asked).toContain("TWO top-level claims");
    expect(asked).toContain("calls <action> as a member and expects a refusal");
    expect(asked).toContain("proofInWords");
    expect(asked).toContain("noCheck");
    expect(planDocumentInstructions({ kind: "plan", path: "FULL" })).not.toContain("TWO top-level claims");
  });
});

describe("the planner's new fields", () => {
  it("reads proofInWords and noCheck from the answer, and keeps them in the stored plan", () => {
    const parsed = parsePlanDocument(planAnswer(exportPlan()), codingInput);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.plan.proofInWords?.["3"]).toBe("calls export as a member and expects a refusal");
    expect(parsed.plan.noCheck?.["5"]).toEqual({ kind: "appearance", reason: "Only a person can judge how a button looks." });
    const stored = readCanonicalPlan(canonicalPlanJson(parsed.plan));
    expect(stored?.proofInWords).toEqual(parsed.plan.proofInWords);
    expect(stored?.noCheck).toEqual(parsed.plan.noCheck);
  });

  it("refuses a sentence over 90 characters, a key that is not a top-level claim and a claim with both", () => {
    const long = parsePlanDocument(planAnswer({ ...exportPlan(), proofInWords: { "1": "x".repeat(91) } } as PlanDocument), codingInput);
    expect(long.ok).toBe(false);
    const stray = parsePlanDocument(planAnswer({ ...exportPlan(), proofInWords: { "9": "shows a thing" } } as PlanDocument), codingInput);
    expect(stray.ok).toBe(false);
    if (!stray.ok) expect(stray.errors.join("\n")).toContain("not a top-level claim");
    const both = parsePlanDocument(planAnswer({ ...exportPlan(), proofInWords: { ...exportPlan().proofInWords, "5": "looks right" } } as PlanDocument), codingInput);
    expect(both.ok).toBe(false);
  });

  it("takes the planner's answer-tool lists (claim id and words) into the keyed fields", () => {
    const wire = planFromWire({ title: "T", proofInWords: [{ claimId: "1", words: "shows a page" }], noCheck: [{ claimId: "2", kind: "other", reason: "none can" }] }) as Record<string, unknown>;
    expect(wire["proofInWords"]).toEqual({ "1": "shows a page" });
    expect(wire["noCheck"]).toEqual({ "2": { kind: "other", reason: "none can" } });
  });

  it("leaves a plan from before the fields as it was", () => {
    const plan = planDocument();
    expect(readCanonicalPlan(canonicalPlanJson(plan))).toEqual(plan);
  });
});

describe("signed-in browser checks (R3-8 words)", () => {
  const signedIn = (): PlanDocument => planDocument({
    claims: [{ id: "1", text: "An admin sees the export button" }, { id: "2", text: "A member does not see the button" }, { id: "3", text: "A member who calls the export directly is refused" }],
    e2e: { schemaVersion: 2, scenarios: [{ scenarioId: "s1", sessionPath: "a", requestedTargetIds: ["orders-admin-web", "orders-member-web"], steps: [{ kind: "navigate", path: "/orders" }], assertions: [{ kind: "visible" }] }] } as never,
    scenarioProves: { s1: ["1", "2"] },
    checks: { proposed: [check("c1", "refusal tests", ["vitest", "run", "refusal"])], proves: { c1: ["3"] }, expectOnBase: { c1: "fail" } } as never,
    proofInWords: { "1": "shows the orders page to an admin and finds the button", "2": "shows the same page to a member and finds no button", "3": "calls export as a member and expects a refusal" },
  });

  it("uses the label and the muted line for a browser check signed in as two roles, and only then", () => {
    const card = planOneScreen(signedIn(), { kind: "plan", risk: "Medium" });
    expect(card.requirements[0]).toMatchObject({ proof: "browser", signedIn: true, how: "Browser check as a test admin and a test member: shows the orders page to an admin and finds the button." });
    expect(card.requirements[2]!.signedIn).toBeUndefined();
    expect(planCardPlainText(card)).toContain("Signed in with accounts Rovara made in its own sandbox. Not your live site.");
    expect(planCardPlainText(planOneScreen(exportPlan(), { kind: "plan", risk: "Medium" }))).not.toContain("Signed in with accounts");
  });

  it("reads signed-in from the planned check (a session path or a role), never from the number of targets", () => {
    const withScenario = (scenario: Record<string, unknown>) => planOneScreen({ ...signedIn(), e2e: { schemaVersion: 2, scenarios: [{ scenarioId: "s1", requestedTargetIds: ["orders-web"], steps: [{ kind: "navigate", path: "/orders" }], assertions: [{ kind: "visible" }], ...scenario }] } as never }, { kind: "plan", risk: "Medium" });
    // Two targets on a signed-out page: still a plain browser check, no signed-in label, no muted line.
    const signedOut = withScenario({ requestedTargetIds: ["orders-web", "orders-admin-web", "orders-member-web"] });
    expect(signedOut.requirements[0]).toMatchObject({ proof: "browser", how: "Browser check on /orders: shows the orders page to an admin and finds the button." });
    expect(signedOut.requirements[0]!.signedIn).toBeUndefined();
    expect(planCardPlainText(signedOut)).not.toContain("Signed in with accounts");
    expect(planCardPlainText(signedOut)).not.toContain("as a test admin and a test member");
    // One target with a session path, or with a role: signed in.
    for (const scenario of [{ sessionPath: "c" }, { role: "admin" }]) {
      const card = withScenario(scenario);
      expect(card.requirements[0]).toMatchObject({ signedIn: true, how: expect.stringContaining("Browser check as a test admin and a test member") });
      expect(planCardPlainText(card)).toContain("Signed in with accounts Rovara made in its own sandbox. Not your live site.");
    }
    // A session path that is not one of a, b or c, and an empty role, are not a signed-in check.
    expect(withScenario({ sessionPath: "z", role: "" }).requirements[0]!.signedIn).toBeUndefined();
  });

  it("maps \"Proven: signed-in browser check\" to the label and says the hosted-auth sentence when no stand-in could be used", () => {
    expect(planCardProofLabel("Proven: signed-in browser check")).toBe("Browser check as a test admin and a test member");
    expect(planCardProofLabel("Proven: something else")).toBe("Proven: something else");
    expect(planCardNoCheckWords("hosted_auth")).toBe("Not proven in a browser: this app signs in through another service, and Rovara's sandbox could not stand in for it.");
    const plan = { ...exportPlan(), noCheck: { ...exportPlan().noCheck, "2": { kind: "hosted_auth", reason: "Sign-in is a hosted provider." } } } as PlanDocument;
    const checks = { ...plan.checks!, proves: { c1: ["1"], c3: ["3"], c4: ["4"] }, proposed: plan.checks!.proposed.filter((entry) => entry.id !== "c2") };
    const proofInWords = { ...plan.proofInWords }; delete proofInWords["2"];
    const card = planOneScreen({ ...plan, checks, proofInWords } as PlanDocument, { kind: "plan", risk: "Medium" });
    expect(card.requirements[1]).toMatchObject({ noCheck: "hosted_auth", how: PLAN_CARD_WORDS.hostedAuth });
    expect(planCardPlainText(card)).toContain("2. A member does not see it · not proven in a browser");
  });
});

describe("the task view's card and its guard", () => {
  const card = planOneScreen(exportPlan(), { kind: "plan", risk: "Medium", estimate, limitUsd: 6 });
  const core = (over: Record<string, unknown>): Pick<TaskViewCore, "status" | "wait" | "action"> => ({ status: "needs_you", wait: { code: "PLAN_APPROVAL" }, action: { id: "plan.approve", label: "Approve and build", allowed: true } as never, ...over }) as never;

  it("serves the card with the buttons only to a reader who may decide", () => {
    const view = planCardViewOf(card, core({}));
    expect(view?.approval).toEqual({ state: "needs_you" });
    expect(PlanCardViewSchema.safeParse(view).success).toBe(true);
  });

  it("serves a reader who may not decide the sentence and no buttons", () => {
    const view = planCardViewOf(card, core({ status: "waiting", action: undefined, wait: { code: "PLAN_APPROVAL", who: { name: "Dana" } } }));
    expect(view?.approval).toEqual({ state: "waiting_on", waitingOn: "Waiting on Dana to approve. You can read the plan." });
  });

  it("is not served in any other wait, so an open approval never shows beside an Approved badge", () => {
    for (const code of ["QUESTION", "REVIEW_FINDINGS", "READY_TO_MERGE", "CI_RUNNING"]) expect(planCardViewOf(card, core({ wait: { code } })), code).toBeUndefined();
    expect(planCardViewOf(card, core({ wait: undefined }))).toBeUndefined();
    expect(planCardViewOf(undefined, core({}))).toBeUndefined();
    // The view has no "approved" state to draw: the shape itself refuses one.
    expect(PlanCardViewSchema.safeParse({ ...card, approval: { state: "approved" } }).success).toBe(false);
  });

  it("changes no permission: whether the Approve button is offered is the view's own action, not the card's", () => {
    expect(planCardViewOf(card, core({ action: { id: "plan.approve", label: "Approve and build", allowed: false } as never }))?.approval.state).toBe("waiting_on");
  });
});

describe("the renders of Slack, Linear and the pull request", () => {
  const slackCard = planOneScreen(exportPlan(), { kind: "plan", risk: "Medium", estimate, paths: false });
  const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: "2026-12-10T12:00:00.000Z", definitionVersion: "1.1.0" }), stage: "PLAN_REVIEW", state: "WAITING" });

  it("Slack: the card's plain text (no file names), then the buttons Approve and build and Ask for changes", () => {
    expect(planCardPlainText(slackCard)).toBe([
      "Plan ready: Add CSV export to the orders page",
      "Rovara will add CSV export to the orders page.",
      "",
      "1. An admin sees an \"Export CSV\" button · proved by a test",
      "2. A member does not see it · proved by a test",
      "3. A member who calls the export directly is refused · proved by a test",
      "4. The file has the table's columns · proved by a test",
      "5. The button matches the others · no check, pictures to judge",
      "",
      "2 files · Medium risk · about $0.40 to $0.90 · 10 to 20 minutes",
    ].join("\n"));
    expect(PLAN_CARD_WORDS.approve).toBe("Approve and build");
    expect(PLAN_CARD_WORDS.askForChanges).toBe("Ask for changes");
  });

  it("Linear: the same lines, inert and with no money", () => {
    expect(planCardTicketLines(slackCard)).toEqual([
      "Plan ready: Add CSV export to the orders page",
      "Rovara will add CSV export to the orders page.",
      "",
      "1. An admin sees an \"Export CSV\" button · proved by a test",
      "2. A member does not see it · proved by a test",
      "3. A member who calls the export directly is refused · proved by a test",
      "4. The file has the table's columns · proved by a test",
      "5. The button matches the others · no check, pictures to judge",
      "",
      "2 files · Medium risk · 10 to 20 minutes",
    ]);
  });

  it("Linear: the ticket's root and its plan-ready reply draw the card and none of the older plan wording", () => {
    const at = "2026-12-10T12:00:00.000Z";
    const entries = [
      statusEntryOf({ kind: "plan_ready", at })!,
      planSummaryEntryOf({ revision: 1, at, needed: "Decide the plan", lines: ["Older line one", "Older line two"], risk: "medium", card: slackCard })!,
    ];
    const root = renderRoot({ title: "Add CSV export", level: "plan_decisions", entries });
    expect(root).toContain("Rovara will add CSV export to the orders page.\n\n1. An admin sees an \"Export CSV\" button · proved by a test");
    expect(root).not.toContain("Older line");
    expect(root).not.toContain("Risk: medium");
    expect(root).not.toContain("$");
    const reply = renderReplies({ title: "Add CSV export", level: "full", entries, taskUrl: "https://app.example.test/tasks/1" }).find((entry) => entry.reserved)!;
    expect(reply.text).toContain("2 files · Medium risk · 10 to 20 minutes");
    expect(reply.text.endsWith("Approve and build or ask for changes on the Rovara page: https://app.example.test/tasks/1")).toBe(true);
    // An entry stored before the card keeps its older lines.
    const old = renderRoot({ title: "Add CSV export", level: "plan_decisions", entries: [entries[0]!, planSummaryEntryOf({ revision: 1, at, needed: "Decide the plan", lines: ["Older line one"], risk: "medium" })!] });
    expect(old).toContain("Plan: Decide the plan\n1. Older line one\nRisk: medium.");
  });

  it("the pull request: the same layout under no heading, with no file names and no money", () => {
    const body = workflowPullRequestBody({ title: "Add CSV export to the orders page" } as never, workflow, { format: "structured", plan: exportPlan(), markdown: "", artifact: {} as never }, undefined, undefined);
    const quoted = body.split("\n").filter((line) => line.startsWith("> ")).join("\n");
    expect(quoted).toContain("> Rovara will add CSV export to the orders page.");
    expect(quoted).toContain("> 3. A member who calls the export directly is refused · proved by a test");
    expect(quoted).toContain("2 files · Medium risk");
    expect(body).not.toContain("Orders.tsx");
    expect(body).not.toContain("$");
    expect(body).not.toContain("Plan ready:");
  });
});
