// ONE-PLAN 1210 (plan card): the planner is offered SIGNED-IN browser scenarios only when the project profile's auth says Rovara can sign in to the app in its sandbox. A scenario that carries a `sessionPath` and a `role` is the one the card
// calls a signed-in check; a signed-out page and an app Rovara cannot sign in to never get one.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { E2EScenarioSchema, E2E_SCENARIO_SESSION_PATHS, E2E_SIGNED_IN_ROLES, SESSION_PATHS, canonicalJson, createCandidateManifest, type AuthFacts, type E2EPolicy, type E2ESourceSnapshot, type PlanDocument } from "@agentx/contracts";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";
import { describeSignedInScenarios, signedInOfferOf } from "../../packages/broker/src/e2e/feature-plan-signed-in.js";
import { buildFeatureE2EPlanningContext, type FeatureE2EPlanningContext } from "../../packages/broker/src/e2e/feature-plan-planning-context.js";
import { planDocument } from "../support/plan-documents.js";

const auth = (over: Partial<AuthFacts>): AuthFacts => ({ library: "django.contrib.auth", stack: "django", sessionKind: "db", env: [], signUp: false, repoLogin: [], confirmed: true, ...over });
const django = auth({});
const clerk = auth({ library: "clerk", stack: "nextjs", sessionKind: "hosted", provider: "clerk" });
const bare = auth({ library: "express-session", stack: "express", sessionKind: "memory", signUp: false });

const scenario = (over: Record<string, unknown> = {}) => ({
  scenarioId: "s1", requirementId: "1", requestedTargetIds: ["web-1"], required: true, accountProfileId: "synthetic", minimumEvidence: "runtime" as const, requiredRealComponentIds: [],
  steps: [{ kind: "navigate" as const, path: "/orders" }], assertions: [{ kind: "visible" as const, testId: "export-button", equals: true }], ...over,
});

describe("the scenario schema's signed-in members", () => {
  it("accepts a session path with a role, and refuses one without the other or a path that is not a, b or c", () => {
    expect(E2EScenarioSchema.safeParse(scenario({ sessionPath: "c", role: "admin" })).success).toBe(true);
    expect(E2EScenarioSchema.safeParse(scenario({ sessionPath: "c" })).success).toBe(false);
    expect(E2EScenarioSchema.safeParse(scenario({ role: "member" })).success).toBe(false);
    expect(E2EScenarioSchema.safeParse(scenario({ sessionPath: "d", role: "member" })).success).toBe(false);
    expect(E2EScenarioSchema.safeParse(scenario({ sessionPath: "a", role: "Not A Role" })).success).toBe(false);
  });

  it("leaves a scenario without them exactly as it was: no key is added, so no digest moves", () => {
    const parsed = E2EScenarioSchema.parse(scenario());
    expect(Object.keys(parsed)).not.toContain("sessionPath");
    expect(Object.keys(parsed)).not.toContain("role");
    expect(canonicalJson(parsed)).toBe(canonicalJson(scenario()));
  });

  it("names the same session paths as the signed-in runner", () => {
    expect([...E2E_SCENARIO_SESSION_PATHS]).toEqual([...SESSION_PATHS]);
    expect([...E2E_SIGNED_IN_ROLES]).toEqual(["admin", "member"]);
  });
});

describe("what the planner is offered, from the project profile's auth", () => {
  it("offers path c with an admin and a member for a Django app whose sessions Rovara can mint", () => {
    expect(signedInOfferOf(django)).toEqual({ sessionPath: "c", roles: ["admin", "member"] });
  });

  it("offers path b for an app with a sign-up and no helper for its stack", () => {
    expect(signedInOfferOf(auth({ library: "express-session", stack: "express", sessionKind: "memory", signUp: true }))).toEqual({ sessionPath: "b", roles: ["admin", "member"] });
  });

  it("falls back for a hosted provider and for a stack with no way in, and says nothing when the profile has no auth", () => {
    expect(signedInOfferOf(clerk)).toEqual({ sessionPath: null, why: "hosted" });
    expect(signedInOfferOf(bare)).toEqual({ sessionPath: null, why: "no-path" });
    expect(signedInOfferOf(undefined)).toBeUndefined();
    expect(describeSignedInScenarios(undefined)).toBe("");
  });
});

describe("the planner prompt", () => {
  const sourceRefs = [{ path: "package.json", sha256: "1".repeat(64) }];
  const base: FeatureE2EPlanningContext = {
    status: "available",
    source: { origin: "approved-setup", commitSha: "a".repeat(40), treeSha: "b".repeat(40), candidateDigest: "c".repeat(64), preparedCommitStatus: "UNKNOWN", preparedCommitSha: null, currentCheckoutUnverified: true },
    baselineScenarioIds: [], targets: [{ targetId: "web-1", applicationId: "orders", kind: "web", accountProfileId: "synthetic" }],
    runtimeRefs: [{ targetId: "web-1", applicationId: "orders", recipeDigest: "2".repeat(64), sourceRefs, runtimeProfileId: "linux-x64-web-api-v1", accountProfileId: "synthetic" }],
    unavailableTargetRefs: [], portableOperations: [], mockFixtures: [], unavailableReasons: [],
    runtimeAccountRefs: [{ applicationId: "orders", profileId: "synthetic", revision: 1, definitionDigest: "3".repeat(64) }],
    executableKinds: [{ kind: "web", steps: ["navigate", "fill", "click"], assertions: ["text", "visible"] }],
    accountContextRefs: [{ applicationId: "orders", profileId: "synthetic", sourcePath: "package.json", sourceSha256: "1".repeat(64) }],
  };
  const prompt = (signedIn: FeatureE2EPlanningContext["signedIn"]) => planDocumentInstructions({ kind: "plan", path: "FULL", e2ePlanningContext: signedIn === undefined ? base : { ...base, signedIn } });

  it("tells the planner to plan admin and member scenarios for a gated page when the profile is Django", () => {
    const text = prompt(signedInOfferOf(django));
    expect(text).toContain("Signed-in browser checks ARE available for this project (sign-in path c)");
    expect(text).toContain("`sessionPath` exactly \"c\", `role` one of \"admin\", \"member\"");
    expect(text).toContain("a page or an action behind sign-in, or is a permission or role requirement");
    expect(text).toContain("an admin who sees it and a member who does not");
    expect(text).toContain("A requirement that a member cannot see something (the UI half of a permission) gets the member's signed-in browser scenario.");
  });

  it("keeps a signed-out page out of it", () => {
    expect(prompt(signedInOfferOf(django))).toContain("A requirement about a page a signed-out visitor sees, or about a signed-out target (`rovara-anonymous`), gets no `sessionPath` and no `role`");
  });

  it("falls back to the test-only proof and the hosted-auth sentence when Rovara cannot sign in", () => {
    const text = prompt(signedInOfferOf(clerk));
    expect(text).toContain("Signed-in browser checks are NOT available for this project");
    expect(text).toContain("(it signs in through a hosted provider)");
    expect(text).toContain("Do not set `sessionPath` or `role` on any scenario");
    expect(text).toContain("`noCheck` with kind `hosted_auth`");
    expect(text).not.toContain("ARE available");
    expect(prompt(signedInOfferOf(bare))).toContain("Do not set `sessionPath` or `role`");
  });

  it("leaves the prompt exactly as it was when the profile says nothing about auth", () => {
    const plain = prompt(undefined);
    expect(plain).not.toContain("Signed-in browser checks");
    expect(plain).not.toContain("sessionPath");
  });
});

describe("the planning context", () => {
  const candidate = createCandidateManifest([{ repositoryId: "ordinary-orders", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }]);
  const files = { "package.json": JSON.stringify({ name: "orders-web", type: "module", scripts: { start: "node src/index.mjs" } }), "src/index.mjs": "export const orders = 1;\n" };
  const snapshot: E2ESourceSnapshot = { candidate, commitSha: candidate.repositories[0]!.commitSha, treeSha: candidate.repositories[0]!.treeSha, treeComplete: true, treePaths: Object.keys(files),
    sources: Object.entries(files).map(([path, text]) => { const bytes = Buffer.from(text); return { path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes, kind: "blob" as const }; }) };
  const webTarget = { targetId: "web-1", applicationId: "orders-web", runtimeProfileId: "web-phase-unavailable", accountProfileId: "synthetic", kind: "web" as const, browser: "chromium" as const, viewport: { width: 1280, height: 720 } };
  const policy: E2EPolicy = { schemaVersion: 1, policyRevision: 1, executionMode: "trusted-scenarios", baselineScenarioIds: [], targets: [webTarget], defaultSandboxProfileId: "default-sandbox",
    fallback: "mock-unconnected", modelRouteRevision: null, capture: { screenshots: false, traces: false, video: false, downloads: false },
    limits: { runTimeoutMs: 60_000, startupTimeoutMs: 10_000, preparationTimeoutMs: 10_000, caseTimeoutMs: 10_000, maxActionsPerCase: 10, maxModelRequests: 1, maxInputTokens: 1, maxOutputTokens: 1, maxSpendUsd: null } };
  const identity = { origin: "approved-setup" as const, preparedCommitSha: null };

  it("carries the offer beside a web target, and nothing when the profile says nothing about auth", () => {
    const offered = buildFeatureE2EPlanningContext(policy, snapshot, { ...identity, signedIn: signedInOfferOf(django) });
    expect(offered).toMatchObject({ status: "available", signedIn: { sessionPath: "c", roles: ["admin", "member"] } });
    const hosted = buildFeatureE2EPlanningContext(policy, snapshot, { ...identity, signedIn: signedInOfferOf(clerk) });
    expect(hosted).toMatchObject({ status: "available", signedIn: { sessionPath: null, why: "hosted" } });
    const none = buildFeatureE2EPlanningContext(policy, snapshot, { ...identity, signedIn: signedInOfferOf(undefined) });
    expect(none.status).toBe("available");
    expect(Object.keys(none)).not.toContain("signedIn");
    expect(Object.keys(buildFeatureE2EPlanningContext(policy, snapshot, identity))).not.toContain("signedIn");
  });
});

describe("the card of a plan the planner wrote under those instructions", () => {
  const claims = [{ id: "1", text: "An admin sees the export button" }, { id: "2", text: "A member does not see the export button" }, { id: "3", text: "Anyone sees the sign-in page" }];
  const proofInWords = { "1": "opens the orders page as an admin and finds the button", "2": "opens the orders page as a member and finds no button", "3": "opens the sign-in page as a visitor and finds the form" };
  const planWith = (scenarios: Array<Record<string, unknown>>, scenarioProves: Record<string, string[]>): PlanDocument => planDocument({
    claims, proofInWords, e2e: { schemaVersion: 2, scenarios } as never, scenarioProves, checks: undefined,
  } as never);

  it("reads a Django plan's admin and member scenarios as signed-in checks, and a signed-out page as a plain browser check", () => {
    const admin = E2EScenarioSchema.parse(scenario({ scenarioId: "admin-sees", requirementId: "1", sessionPath: "c", role: "admin" }));
    const member = E2EScenarioSchema.parse(scenario({ scenarioId: "member-hidden", requirementId: "2", sessionPath: "c", role: "member", assertions: [{ kind: "visible", testId: "export-button", equals: false }] }));
    const visitor = E2EScenarioSchema.parse(scenario({ scenarioId: "visitor-sees-form", requirementId: "3", requestedTargetIds: ["web-1-anonymous"], accountProfileId: "rovara-anonymous", steps: [{ kind: "navigate", path: "/sign-in" }] }));
    const card = planOneScreen(planWith([admin, member, visitor] as never, { "admin-sees": ["1"], "member-hidden": ["2"], "visitor-sees-form": ["3"] }), { kind: "plan", risk: "Medium" });
    expect(card.requirements.map((requirement) => requirement.signedIn)).toEqual([true, true, undefined]);
    expect(card.requirements[0]!.how).toContain("Browser check as a test admin and a test member");
    expect(card.requirements[2]!.how).toBe("Browser check on /sign-in: opens the sign-in page as a visitor and finds the form.");
  });

  it("keeps the test-only proof for an app Rovara cannot sign in to: no scenario carries a path or a role, so nothing reads as signed in", () => {
    const plain = [scenario({ scenarioId: "admin-sees", requirementId: "1" }), scenario({ scenarioId: "member-hidden", requirementId: "2" })].map((item) => E2EScenarioSchema.parse(item));
    const card = planOneScreen(planWith(plain as never, { "admin-sees": ["1"], "member-hidden": ["2"] }), { kind: "plan", risk: "Medium" });
    expect(card.requirements.some((requirement) => requirement.signedIn === true)).toBe(false);
  });
});
