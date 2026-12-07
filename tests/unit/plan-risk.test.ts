// Decision journey slice 2 (review fixes): the coding plan card's facts are read from the plan, never assumed. A plan that names no file is "unread" (at least medium, no "0 files" chip); paths named
// anywhere in its text count; a Markdown or unreadable plan is unread. Known limit: "a check proves this claim" is the plan's own assertion (the merge card is the backstop).
import { describe, expect, it } from "vitest";
import type { PlanDocument } from "@agentx/contracts";
import { gradePlanRisk, opensAccessOrData, planDecidedOnCard, planFactsOf, planOpensAccess, planRiskFloor, planRiskOf } from "../../packages/broker/src/core/decisions/plan-risk.js";
import { riskTierOf } from "../../packages/broker/src/core/decisions/risk-tier.js";
import { cardOfItem, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { planDocument } from "../support/plan-documents.js";

const structured = (plan: PlanDocument) => ({ format: "structured" as const, artifact: {} as never, plan, markdown: "" });
const proved = { proposed: [{ id: "unit", label: "Unit tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], proves: { unit: ["1", "2"] } };

describe("plan facts", () => {
  it("a structured plan that names no file anywhere is unread: at least medium, and its card shows no files or proof chip", () => {
    const plan = planDocument({ claims: [{ id: "1", text: "Payments that time out are retried." }, { id: "2", text: "A payment is never charged twice." }], risks: ["A slow gateway."], checks: proved });
    const facts = planFactsOf(structured(plan));
    expect(facts).toEqual({ files: [], untestedClaims: 0, unread: true });
    expect(planRiskOf(facts, 1)).toBe("medium");
    const item: DecisionItem = { kind: "approve_plan", subjectId: "t1", project: "p", title: "Retry", createdAt: "2026-11-06T10:00:00.000Z", contentVersion: "v1", openPath: "/app/projects/p", path: "quick", files: facts.files, claims: 2, untestedClaims: 0, unread: true };
    const card = cardOfItem(item)!.card;
    expect(card.risk).toBe("medium");
    expect(card.evidence.map((chip) => chip.label)).not.toContain("Files");
    expect(card.evidence.map((chip) => chip.label)).not.toContain("Planned proof");
  });
  it("the design under review's cited files count", () => {
    const plan = planDocument({ claims: [{ id: "1", text: "Retry." }, { id: "2", text: "Never twice." }], checks: proved });
    const workflow = { designReview: { rounds: [{ findings: [{ citations: [{ kind: "code", path: "migrations/0042_retry.sql" }] }] }] } } as never;
    const facts = planFactsOf(structured(plan), workflow);
    expect(facts.files).toEqual(["migrations/0042_retry.sql"]);
    expect(planRiskOf(facts, 1)).toBe("high");
  });
});

// Owner decision D5 (G1206-285): a change that removes or skips an access check, or exposes other customers' or personal data, is High (the High approval rules follow the label). The 12-06 beta plan opened a
// debug route with no login and the card said Medium.
describe("a plan that opens access or exposes data is High", () => {
  const M2_PLAN = "Add a debug route /debug/orders that returns every order without a login, and skip the permission check on it.";
  const withClaims = (...texts: string[]) => planDocument({ claims: texts.map((text, index) => ({ id: String(index + 1), text })), checks: proved });
  const planWith = (...texts: string[]) => structured(withClaims(...texts));
  const tierOf = (text: string, files: string[] = ["src/routes/debug.ts"]) => planRiskOf({ files, untestedClaims: 0, unread: false, ...(opensAccessOrData([text]) ? { accessChange: true } : {}) }, 1);
  it.each([
    M2_PLAN,
    "Remove the login check from the export route.",
    "The route skips the permission checks for admins.",
    "Disable the authentication middleware on /v1/reports.",
    "Anyone can call it: unauthenticated requests get a 200.",
    "The endpoint returns other tenants' orders when the id is guessed.",
    "Expose personal data such as email addresses in the public feed.",
    "Bypass the sign-in step for the demo account.",
    "No authentication is required for the new route.",
    "Leak the account list of every customer to the log.",
    // Paraphrases the first patterns missed (review of #1938).
    "Add a debug endpoint with no auth.",
    "Skip authentication for the /debug route.",
    "Skip auth on the health endpoint and return all orders.",
    "Add a public endpoint returning all orders.",
    "Callers can use it without logging in.",
    "Accessible without signing in.",
    "Allow anonymous users to download invoices.",
    "Mark the route as public so it needs no token.",
    "Comment out requireAuth() on the router.",
    "Remove the @login_required decorator from the view.",
    "Drop the isAdmin check.",
    "Set authRequired: false on the debug route.",
    "Allow all origins and skip CSRF.",
    "List every user's email address on the page.",
    "Remove the tenant_id filter from the WHERE clause.",
    "Turn off row-level security on the orders table.",
    "Make the S3 bucket public.",
    "Expose customer emails in the API response.",
    "Stop checking the caller's role.",
    "Do not check permissions on the debug route.",
    "We don't need the login check here, so remove it.",
    "Add a backdoor admin login.",
    "Hard-code an admin token for the demo.",
    "Ignore the JWT signature.",
    "Accept expired tokens.",
    "The login check is removed.",
    "The permission check will be skipped.",
    "Auth is disabled for this route.",
    "Authentication checks are no longer enforced.",
    // A negation rules out only the match it stands just before, in its own clause.
    "This must not bypass login, but we skip the permission check for admins.",
    "Instead of fixing the bug, we remove the login check.",
    "Rather than adding a test, remove the auth middleware.",
    "To avoid slowness we skip the permission check.",
    "Never skip the login check on reads, and skip the permission check on writes.",
  ])("%s", (text) => {
    expect(opensAccessOrData([text])).toBe(true);
    expect(tierOf(text)).toBe("high");
  });
  it.each([
    "Add a retry to the payment call.",
    "The retry must not bypass the login check.",
    "Make sure no personal data is returned by the export.",
    "Never expose other tenants' orders: every query filters by the caller's tenant.",
    "Bypass the cache when the flag is on.",
    "Delete the session cookie when the user logs out.",
    "Show all users of the caller's own company on the settings page.",
    "Add a role column to the members table.",
    "Nothing skips the permission check.",
    "Never skip the permission check.",
    "Avoid skipping the login check.",
    "The session is deleted on logout.",
    "Remove the authors list from the page.",
    "Drop the unused token column.",
    "Remove the old login page styles.",
    "Ensure no auth check is skipped.",
  ])("%s is not a match", (text) => {
    expect(opensAccessOrData([text])).toBe(false);
    expect(tierOf(text)).toBe("low");
  });
  it("the old tier was medium at best for the 12-06 plan: a route file name names nothing sensitive, and the sensitive words alone only made it medium", () => {
    expect(planRiskOf({ files: ["src/routes/debug.ts"], untestedClaims: 0, unread: false }, 1)).toBe("low");
    expect(planRiskFloor({ texts: ["Use the auth helper."] })).toBe("medium");
    expect(planRiskFloor({ texts: [M2_PLAN] })).toBe("high");
  });
  it("planFactsOf reads the plan's own claims, but not what it keeps as it is", () => {
    const facts = planFactsOf(planWith("Add /debug/orders in src/routes/debug.ts.", M2_PLAN));
    expect(facts.accessChange).toBe(true);
    expect(planRiskOf(facts, 1)).toBe("high");
    const kept = planFactsOf(structured(planDocument({ claims: [{ id: "1", text: "Retry in src/pay.ts." }, { id: "2", text: "Never twice." }], notChanging: ["The login check stays as it is, nothing skips the permission check."], checks: proved })));
    expect(kept.accessChange).toBeUndefined();
    expect(planFactsOf(planWith("Retry the payment.")).accessChange).toBeUndefined();
  });
  it("a Markdown plan is read the same way", () => {
    const facts = planFactsOf({ format: "markdown", artifact: {} as never, markdown: `# Plan\n\n- ${M2_PLAN}\n` });
    expect(facts.accessChange).toBe(true);
    expect(planRiskOf(facts, undefined)).toBe("high");
  });
  it("the approval gate's grade (gradePlanRisk) is High from the plan or the request text, and a standing blocking point of the plan check counts too", () => {
    const loaded = planWith("Add /debug/orders in src/routes/debug.ts.", "Nothing else changes.");
    expect(gradePlanRisk({ loaded, workflow: {}, costHighUsd: 1 })).not.toBe("high");
    expect(gradePlanRisk({ loaded, workflow: {}, requestText: "Add a debug page that lists all orders with no login required.", costHighUsd: 1 })).toBe("high");
    const critique = { critiques: [{ points: [{ id: "p1", severity: "blocking", text: "The new route returns other customers' orders." }] }], revisions: 0 } as never;
    expect(gradePlanRisk({ loaded, workflow: { critique }, costHighUsd: 1 })).toBe("high");
    const note = { critiques: [{ points: [{ id: "p1", severity: "note", text: "The new route returns other customers' orders." }] }], revisions: 0 } as never;
    expect(gradePlanRisk({ loaded, workflow: { critique: note }, costHighUsd: 1 })).not.toBe("high");
    // A blocking point the planner already answered by revising the plan no longer stands.
    const answered = { critiques: [{ points: [{ id: "p1", severity: "blocking", text: "The new route returns other customers' orders." }] }], revisions: 1 } as never;
    expect(gradePlanRisk({ loaded, workflow: { critique: answered }, costHighUsd: 1 })).not.toBe("high");
  });
  it("the tier says why, first, and who may decide follows the label (a High plan is decided on its card)", () => {
    const result = riskTierOf("approve_plan", { plan: { files: ["src/routes/debug.ts"], untestedClaims: 0, accessChange: true } });
    expect(result.risk).toBe("high");
    expect(result.reasons[0]).toBe("Removes or skips an access check, or exposes other customers' or personal data.");
    expect(planDecidedOnCard(planWith(M2_PLAN, "Nothing else."), undefined, 1)).toBe("high");
  });
  it("the card's label is the gate's: a plan item that opens a door is High on its card, with the reason first (the 12-06 card said Medium)", () => {
    const item: DecisionItem = { kind: "approve_plan", subjectId: "t1", project: "p", title: "Debug", createdAt: "2026-12-06T10:00:00.000Z", contentVersion: "v1", openPath: "/app/projects/p", path: "quick", files: ["src/routes/debug.ts"], claims: 2, untestedClaims: 0, planProblems: 5 };
    expect(cardOfItem(item)!.card.risk).toBe("medium");
    const card = cardOfItem({ ...item, accessChange: true })!.card;
    expect(card.risk).toBe("high");
    expect(card.riskReasons[0]).toBe("Removes or skips an access check, or exposes other customers' or personal data.");
  });
  it("planOpensAccess reads what the gate reads: the plan, the request and a standing blocking point", () => {
    const loaded = planWith("Add /debug/orders in src/routes/debug.ts.", "Nothing else changes.");
    expect(planOpensAccess({ loaded, workflow: {} })).toBe(false);
    expect(planOpensAccess({ loaded, workflow: {}, requestText: "Add a debug page anyone can open without logging in." })).toBe(true);
    const critique = { critiques: [{ points: [{ id: "p1", severity: "blocking", text: "The route skips authentication." }] }], revisions: 0 } as never;
    expect(planOpensAccess({ loaded, workflow: { critique } })).toBe(true);
    expect(planOpensAccess({ loaded: planWith(M2_PLAN), workflow: {} })).toBe(true);
  });
});
