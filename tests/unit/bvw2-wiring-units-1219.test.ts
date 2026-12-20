// Lane BVW2: the pieces of the signed-in measure wiring, each on its own (the end-to-end path is bvw2-signed-in-measures-1219.test.ts):
//   - the plan member, its wire form and its plan check (the WHOLE role-contrast rule: route and steps; coverage only where the planner was asked);
//   - the planner's guidance: asked only with the signed-in and the measure checks where the host runs them, taken out for a worker without the feature;
//   - the worker: the feature goes with the runner and is withheld while the image lacks the measure code; its step plan members per role;
//   - the executor's run: the measure sides per role, a failed sign-in, a driver that cannot measure, roles measured under different policies, a leak;
//   - the runner's units: counted after the page units, and every unit kept as a row;
//   - the broker: the digest binding, the pack reader, the ledger, the picture covers (none for a signed-in measured row: owner 2026-12-20), the review's own row.
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_MEASURES_FEATURE, SignedInRecipeSchema, browserEvidenceCheck, parsePlanDocument, planFromWire, signedInMeasureProofOf, signedInMeasureRowsOfPack,
  signedInMeasureUnitsOf, type BrowserEvidenceCaptured, type PlanDocument, type SignedInDispatch, type SignedInMeasureCheck, type SignedInMeasureSide, type SignedInMeasureUnitRow,
} from "../../packages/contracts/src/index.js";
import { runSignedInCheck, type SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { runSignedInMeasureUnits, signedInMeasureRowOfResult } from "../../packages/verifier/src/host/signed-in-units-run.js";
import { measureBaseOf, roleMeasuresOf } from "../../packages/worker/src/signed-in-runner.js";
import { signedInRunnerFeatures } from "../../packages/worker/src/implemented-features.js";
import { checksRunFacts } from "../../packages/worker/src/proof-pack.js";
import { createApplicationChecksFeatureMonitor } from "../../packages/worker/src/workflow-e2e-application-runtime.js";
import {
  PAGE_MEASURES_GUIDANCE, ROLE_CONTRAST_RULE, SIGNED_IN_CHECKS_GUIDANCE, SIGNED_IN_MEASURES_GUIDANCE, asksForSignedInMeasures, planDocumentInstructions, withoutPageMeasuresText, withoutSignedInChecksText, withoutSignedInMeasuresText,
} from "../../packages/broker/src/developer/plan-instructions.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { structuredPlanRules } from "../../packages/broker/src/core/plan/prompts.js";
import { withoutUnsupportedSignedInChecks } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { signedInMeasuresDigestOf, signedInMeasuresDigestOfDispatch, withSignedInMeasuresDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { plannedChecksOf } from "../../packages/broker/src/core/proof/proof-ledger.js";
import { coveringPicturesOf, measurePicturesOf, pictureCoversOf } from "../../packages/broker/src/core/proof/proof-pictures.js";
import { signedInMeasureInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { pageMeasureReviewDigestOf, signedInMeasureReviewDigestOf } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const dialog = { role: "dialog", name: "Team settings" } as const;
const opener = { role: "button", name: "Open settings" } as const;
const openIt = [{ do: "click" as const, target: opener }];
const admin = (over: Partial<SignedInMeasureCheck> = {}): SignedInMeasureCheck => ({ id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "visible", by: dialog }, { kind: "hidden", by: { text: "Access denied" } }], ...over });
const memberHidden = (over: Partial<SignedInMeasureCheck> = {}): SignedInMeasureCheck => ({ id: "sm2", role: "member", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "hidden", by: dialog }], ...over });
const memberSees: SignedInMeasureCheck = { id: "sm3", role: "member", proves: ["1"], route: "/settings", expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }] };
const CHECKS = [admin(), memberHidden(), memberSees];
const settingsPlan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: "Only admins can open the Team settings dialog", evidence: [{ kind: "code", path: "repo/web/src/Settings.tsx", startLine: 1, endLine: 9, note: "the page" }] }],
  notChanging: ["None"], decisions: [], noCheck: undefined, signedInMeasures: CHECKS, proofInWords: { "1": "signs in as an admin and opens the dialog; as a member, finds no way to open it" }, ...over,
});

describe("the plan member and its wire form", () => {
  it("reads in a coding plan, refuses one in a design or one that proves a claim the plan does not have, and an old plan reads as before", () => {
    const parsed = parsePlanDocument(planAnswer(settingsPlan()), { kind: "plan" });
    expect(parsed.ok && parsed.plan.signedInMeasures).toEqual(CHECKS);
    expect(parsePlanDocument(planAnswer(settingsPlan()), { kind: "design" }).ok).toBe(false);
    const stray = parsePlanDocument(planAnswer(settingsPlan({ signedInMeasures: [admin({ proves: ["9"] })] })), { kind: "plan" });
    expect(stray.ok ? [] : stray.errors.join(" ")).toContain("signedInMeasures: sm1 proves claim 9");
    const old = parsePlanDocument(planAnswer(settingsPlan({ signedInMeasures: undefined })), { kind: "plan" });
    expect(old.ok && old.plan.signedInMeasures).toBeUndefined();
  });

  it("the answer tool's flat members are built back into the document's shape, with the role", () => {
    const wire = planFromWire({ signedInMeasures: [{ id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: [{ do: "click", role: "button", name: "Open settings" }], expect: [{ kind: "visible", role: "dialog", name: "Team settings" }] }] }) as { signedInMeasures?: Array<Record<string, unknown>> };
    expect(wire.signedInMeasures?.[0]).toMatchObject({ id: "sm1", role: "admin", route: "/settings", proves: ["1"] });
  });
});

describe("the plan check: the whole role-contrast rule (BV6-3), and coverage only where asked (BV3-1)", () => {
  const mismatch = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan" }).find((finding) => finding.code === "role-contrast-mismatch");
  it("flags a member's hidden read after other steps (or none) than the admin's positive, and on another route; not the plan that follows the rule", () => {
    expect(mismatch(settingsPlan())).toBeUndefined();
    // BV6-3's own example: the member's `hidden` with no click says nothing (the dialog starts closed for everyone).
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ steps: undefined }), memberSees] }))).toMatchObject({ claimIds: ["1"], revisable: true });
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ steps: [{ do: "click", target: { role: "button", name: "Settings" } }] }), memberSees] }))).toMatchObject({ claimIds: ["1"] });
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ route: "/team" }), memberSees] }))).toMatchObject({ claimIds: ["1"] });
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ route: "/team" }), memberSees] }))?.plannerLine).toContain("after the same `steps`");
  });

  it("review BVW2-1: flags a member's hidden read at another screen size than the admin's positive; the default and `desktop` are the same size", () => {
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ viewport: { preset: "phone" } }), memberSees] }))).toMatchObject({ claimIds: ["1"] });
    expect(mismatch(settingsPlan({ signedInMeasures: [admin({ viewport: { width: 414 } }), memberHidden(), memberSees] }))).toMatchObject({ claimIds: ["1"] });
    expect(mismatch(settingsPlan({ signedInMeasures: [admin(), memberHidden({ viewport: { preset: "desktop" } }), memberSees] }))).toBeUndefined();
    expect(mismatch(settingsPlan({ signedInMeasures: [admin({ viewport: { preset: "phone" } }), memberHidden({ viewport: { preset: "phone" } }), memberSees] }))).toBeUndefined();
  });

  it("a signed-in measure check counts as coverage only where the planner was asked for them", () => {
    const uncovered = (needs: object) => planQualityFindings(settingsPlan(), { kind: "plan", needs }).find((finding) => finding.code === "claim-not-covered")?.claimIds ?? [];
    expect(uncovered({})).not.toContain("1");
    expect(uncovered({ signedInMeasures: false })).toContain("1");
  });

  it("holds a signed-in measure check to the measure checks' own terms (a colour word the policy does not define)", () => {
    const plan = settingsPlan({ signedInMeasures: [admin({ expect: [{ kind: "style", by: dialog, property: "color", test: { op: "colourIs", colour: { family: "mauve" } } }, { kind: "hidden", by: { text: "Access denied" } }] }), memberHidden(), memberSees] });
    expect(planQualityFindings(plan, { kind: "plan" }).find((finding) => finding.code === "page-measure-invalid")).toMatchObject({ kinds: ["unknown-term"], checkIds: ["sm1"] });
  });
});

describe("the planner's guidance", () => {
  const full = (signedInMeasures: boolean) => planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signedInChecks: true, pageMeasures: true, signedInMeasures });
  it("carries the WHOLE role-contrast rule (route AND steps), and only with the signed-in and the measure checks", () => {
    expect(SIGNED_IN_MEASURES_GUIDANCE).toContain(ROLE_CONTRAST_RULE);
    expect(SIGNED_IN_MEASURES_GUIDANCE).toContain("the admin's steps");
    expect(full(true)).toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(full(false)).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signedInChecks: true, signedInMeasures: true })).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, pageMeasures: true, signedInMeasures: true })).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    // Today's step-less signed-in guidance still carries only the route half (BV3-2).
    expect(SIGNED_IN_CHECKS_GUIDANCE).not.toContain(ROLE_CONTRAST_RULE);
  });

  it("is asked of a coding plan only where the host runs them, and only with a sign-in and measure checks", () => {
    const rules = (input: object) => structuredPlanRules({ kind: "plan", path: "QUICK", rovaraV2: true, appStarts: true, ...input });
    expect(rules({ signedIn: true, pageMeasures: true, signedInMeasures: true })).toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(rules({ signedIn: true, pageMeasures: true })).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(rules({ signedIn: true, signedInMeasures: true })).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(rules({ pageMeasures: true, signedInMeasures: true })).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
  });

  it("is taken out for a worker that cannot run them, with the signed-in checks, and with the measure checks", () => {
    const prompt = full(true);
    expect(asksForSignedInMeasures(prompt)).toBe(true);
    expect(withoutSignedInMeasuresText(prompt)).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(withoutSignedInMeasuresText(prompt)).toContain(SIGNED_IN_CHECKS_GUIDANCE);
    expect(withoutSignedInMeasuresText(prompt)).toContain(PAGE_MEASURES_GUIDANCE);
    expect(withoutSignedInChecksText(prompt)).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(withoutPageMeasuresText(prompt)).not.toContain(SIGNED_IN_MEASURES_GUIDANCE);
    expect(withoutSignedInMeasuresText(full(false))).toBe(full(false));
  });
});

describe("the worker", () => {
  it("lists the feature with the runner only, and withholds it while the executor image lacks the measure code", async () => {
    expect(signedInRunnerFeatures(undefined)).not.toContain(SIGNED_IN_MEASURES_FEATURE);
    expect(signedInRunnerFeatures({})).toContain(SIGNED_IN_MEASURES_FEATURE);
    const image = "registry.example/agentx-e2e-executor@sha256:" + "a".repeat(64);
    const monitorOf = (label: string) => createApplicationChecksFeatureMonitor({ environment: { EXECUTOR_IMAGE: image }, platform: "linux", arch: "x64", intervalMs: 60_000,
      docker: { run: vi.fn(async (args: string[]) => ({ code: 0, stdout: args.includes("--format") && args.some((arg) => arg.includes(label)) ? "v1\n" : "", stderr: "" })) } });
    expect(monitorOf("browser-evidence.measures").executor.withholdableInvocationFeatures).toContain(SIGNED_IN_MEASURES_FEATURE);
    const lacking = monitorOf("browser-evidence.assertions");
    lacking.start();
    await vi.waitFor(() => expect((lacking.executor.withheldInvocationFeatures() as Record<string, unknown>)[SIGNED_IN_MEASURES_FEATURE]).toEqual({ status: "unavailable", reason: "executor-image-lacks-page-measures" }));
    lacking.stop();
    const measuring = monitorOf("browser-evidence.measures");
    measuring.start();
    await vi.waitFor(() => expect((measuring.executor.withheldInvocationFeatures() as Record<string, unknown>)[SIGNED_IN_MEASURES_FEATURE]).toBeUndefined());
    measuring.stop();
  });

  it("a step is sent its role's measure assertions, and on the change's side the base side's first reads (never on the base side)", () => {
    const unit = { measures: signedInMeasureUnitsOf(CHECKS, [{ claimId: "1", text: "t" }])[0]!.unit!.assertions };
    const member = roleMeasuresOf(unit, "member");
    expect(member.map((measure) => measure.id)).toEqual(["sm2.1", "sm3.1"]);
    expect(roleMeasuresOf({}, "member")).toEqual([]);
    const base = { signIn: "ok", issued: [], verdicts: new Map(), blocked: 0, contact: [], measures: new Map([["sm3.1", { viewport: { width: 1280, height: 720 }, side: { result: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] } }], ["sm2.1", { viewport: { width: 1280, height: 720 }, side: { result: "could_not_check", reason: "needs_sign_in" } }]]) } as never;
    expect(measureBaseOf("candidate", base, member)).toEqual({ measureBase: [{ id: "sm3.1", read: { type: "flag", value: true } }] });
    expect(measureBaseOf("base", base, member)).toEqual({});
  });

  it("reports the signed-in measure checks it was sent as signed-in checks in its ledger", () => {
    const facts = checksRunFacts({ candidateDigest: "d".repeat(64), entries: [], stopped: false, browserSaved: true, signedInRunners: [{}], payload: { browserEvidenceSignedIn: { measures: [{ id: "sm1" }, { id: "sm2" }] } } });
    expect(facts.signedIn).toEqual({ checks: ["sm1", "sm2"], runnerAvailable: true });
  });
});

// ---- the executor's run and the runner's units, over a fake driver

const recipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a", form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" },
  roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }], network: "internal", egress: "none",
});
const read = (value: boolean) => ({ viewport: { width: 1280, height: 720 }, side: { result: value ? "pass" as const : "fail" as const, reads: [{ type: "flag" as const, value }, { type: "flag" as const, value }] } });
type FakeSession = { role: string };
function fakeDriver(over: { failSignIn?: string; policies?: Record<string, string | undefined>; noMeasure?: true; leak?: string } = {}): SignedInDriver<FakeSession> {
  return {
    startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0,
    signIn: async ({ roleProfileId }) => (roleProfileId === over.failSignIn ? { status: "failed" } : { status: "ok", session: { role: roleProfileId }, issued: over.leak === undefined ? [] : [{ kind: "cookie", name: "sid", value: over.leak, httpOnly: true, minted: false }] }),
    evaluate: async () => "not_run", closeSession: async () => undefined,
    ...(over.noMeasure === true ? {} : { measureRole: async (session: FakeSession, assertions: readonly { id: string }[]) => ({ policyId: over.policies === undefined ? DEFAULT_PAGE_MEASURE_POLICY.id : over.policies[session.role], reads: new Map(assertions.map((assertion) => [assertion.id, read(true)])) }) }),
  };
}
const measureUnit = () => signedInMeasureUnitsOf(CHECKS, [{ claimId: "1", text: "Only admins can open the Team settings dialog" }])[0]!.unit!;
async function runWith(driver: SignedInDriver<FakeSession>) {
  const material = createSignedInRunMaterial(recipe);
  return runSignedInCheck({ recipe, assertions: [], roleChecks: [], measures: measureUnit().assertions, claimText: "t", appEnv: {}, secrets: createSignedInSecrets(material), driver });
}

describe("the executor's run of a measure unit", () => {
  it("keeps typed sides per role, under the one policy the roles were measured under", async () => {
    const result = await runWith(fakeDriver());
    expect(result.measureSides?.candidate.policyId).toBe(DEFAULT_PAGE_MEASURE_POLICY.id);
    expect(Object.keys(result.measureSides!.base.roles).sort()).toEqual(["admin", "member"]);
    expect(Object.keys(result.measureSides!.candidate.roles.member!.measures).sort()).toEqual(["sm2.1", "sm3.1"]);
    expect(signedInMeasureRowOfResult("1", result)).toMatchObject({ claimId: "1", status: "ran" });
  });

  it("a failed sign-in keeps no reads for the role (the rule reads 'couldn't check'); a driver that cannot measure keeps none at all", async () => {
    const failed = await runWith(fakeDriver({ failSignIn: "member" }));
    expect(failed.measureSides?.base.roles.member).toEqual({ signIn: "failed", measures: {} });
    const unmeasured = await runWith(fakeDriver({ noMeasure: true }));
    expect(unmeasured.measureSides?.base.roles.admin).toEqual({ signIn: "ok", measures: {} });
  });

  it("roles measured under different policies leave the side's policy unset, which the rule reads as 'couldn't check'", async () => {
    const mixed = await runWith(fakeDriver({ policies: { admin: DEFAULT_PAGE_MEASURE_POLICY.id, member: "page-measure-policy/v0" } }));
    expect(mixed.measureSides?.base.policyId).toBeUndefined();
    const unit = measureUnit();
    const proof = signedInMeasureProofOf({ unit, checks: CHECKS, base: mixed.measureSides!.base, candidate: mixed.measureSides!.candidate, reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY });
    expect(proof.reason).toBe("policy_mismatch");
  });

  it("a measure unit whose role is not a recipe role is refused before anything starts; a run whose value leaks keeps no sides", async () => {
    const material = createSignedInRunMaterial(recipe);
    const stranger = await runSignedInCheck({ recipe, assertions: [], roleChecks: [], measures: [{ ...measureUnit().assertions[0]!, role: "owner" }], claimText: "t", appEnv: {}, secrets: createSignedInSecrets(material), driver: fakeDriver() });
    expect(stranger.output.reason).toBe("recipe_refused");
    expect(stranger.measureSides).toBeUndefined();
    expect(signedInMeasureRowOfResult("1", stranger)).toEqual({ claimId: "1", status: "not_run", reason: "recipe_refused" });
  });
});

describe("the runner's measure units", () => {
  const dispatch = (over: Partial<SignedInDispatch>): SignedInDispatch => ({ schemaVersion: "signed-in-dispatch/v1", measures: CHECKS, claims: [{ claimId: "1", text: "Only admins can open the Team settings dialog" }], app: { start: "x", port: 3000, health: "/", pages: [], services: [], env: [] }, auth: {} as never, ...over });
  const signal = new AbortController().signal;
  it("keeps one row per requirement: no runner here, a runner that throws, a unit of the wrong shape, and one past the cap (counted after the page units)", async () => {
    expect(await runSignedInMeasureUnits({ dispatch: dispatch({}), run: undefined, signal })).toEqual([{ claimId: "1", status: "not_run", reason: "worker_cannot_run" }]);
    expect(await runSignedInMeasureUnits({ dispatch: dispatch({}), run: async () => { throw new Error("boom"); }, signal })).toEqual([{ claimId: "1", status: "not_run", reason: "host_failed" }]);
    expect(await runSignedInMeasureUnits({ dispatch: dispatch({ measures: [admin()] }), run: undefined, signal })).toEqual([{ claimId: "1", status: "not_run", reason: "check_shape" }]);
    const page = (id: string, claim: string) => [
      { id: `sc${id}`, proves: [claim], role: "admin" as const, route: "/a", expect: [{ kind: "visible" as const, by: { text: "A" } }, { kind: "hidden" as const, by: { text: "B" } }] },
      { id: `sc${String(Number(id) + 3)}`, proves: [claim], role: "member" as const, route: "/a", expect: [{ kind: "visible" as const, by: { text: "C" } }, { kind: "hidden" as const, by: { text: "A" } }] },
    ];
    const full = dispatch({ checks: [...page("1", "7"), ...page("2", "8"), ...page("3", "9")], claims: ["1", "7", "8", "9"].map((claimId) => ({ claimId, text: `requirement ${claimId}` })) });
    let ran = 0;
    expect(await runSignedInMeasureUnits({ dispatch: full, run: async () => { ran += 1; throw new Error("never"); }, signal })).toEqual([{ claimId: "1", status: "not_run", reason: "too_many_checks" }]);
    expect(ran).toBe(0);
  });

  it("an older worker is never sent the measures: stripped (and the claims only they prove) with the page checks kept", () => {
    const withPages = { workflowMode: "CHECKS", browserEvidenceSignedIn: dispatch({ checks: [{ id: "sc1", proves: ["7"], role: "admin", route: "/a", expect: [{ kind: "visible", by: { text: "A" } }] }], claims: [{ claimId: "1", text: "x" }, { claimId: "7", text: "y" }] }) };
    withoutUnsupportedSignedInChecks(withPages, ["task.browserEvidenceSignedIn.v1"], () => undefined);
    expect(withPages.browserEvidenceSignedIn).not.toHaveProperty("measures");
    expect(withPages.browserEvidenceSignedIn.claims).toEqual([{ claimId: "7", text: "y" }]);
    const kept = { workflowMode: "CHECKS", browserEvidenceSignedIn: dispatch({}) };
    withoutUnsupportedSignedInChecks(kept, ["task.browserEvidenceSignedIn.v1", SIGNED_IN_MEASURES_FEATURE], () => undefined);
    expect(kept.browserEvidenceSignedIn.measures).toEqual(CHECKS);
  });
});

// ---- the broker

const row: SignedInMeasureUnitRow = { claimId: "1", status: "not_run", reason: "worker_cannot_run" };
const captured = (over: Partial<BrowserEvidenceCaptured> = {}): BrowserEvidenceCaptured => ({ isolation: "sandbox", durationMs: 1, routes: [], notShown: [], moreNotShown: 0, ...over });
const CODE = "c".repeat(64);
const packOf = (outcome: BrowserEvidenceCaptured) => ({ candidate: { digest: CODE }, producer: { isolation: "sandbox" }, checks: [browserEvidenceCheck(outcome as never).check], notTested: [] }) as never;

describe("the broker's binding and reading of the rows", () => {
  it("binds the rows to the digest of the checks ITS dispatch carried, drops a row that does not read, and keeps none without a dispatch", () => {
    const stored = { browserEvidenceSignedIn: { schemaVersion: "signed-in-dispatch/v1", measures: CHECKS, claims: [{ claimId: "1", text: "x" }], app: { start: "x", port: 3000, health: "/", pages: [], services: [], env: [] }, auth: { library: "x", stack: "x", sessionKind: "db", env: [], signUp: false, repoLogin: [], confirmed: false } } };
    const digest = signedInMeasuresDigestOfDispatch(stored);
    expect(digest).toBe(signedInMeasuresDigestOf(CHECKS));
    const bound = withSignedInMeasuresDigest(captured({ signedInMeasures: [row, { claimId: "2", status: "ran", sides: "page text" } as never], signedInMeasuresFor: "f".repeat(64) }), digest);
    expect(bound).toMatchObject({ signedInMeasures: [row], signedInMeasuresFor: digest });
    expect(withSignedInMeasuresDigest(captured({ signedInMeasures: [row as never] }), undefined)).not.toHaveProperty("signedInMeasures");
    expect(signedInMeasureRowsOfPack(packOf(bound), CODE, digest)).toEqual([row]);
    expect(signedInMeasureRowsOfPack(packOf(bound), CODE, "e".repeat(64))).toBeUndefined();
    expect(signedInMeasureRowsOfPack(packOf(bound), "d".repeat(64), digest)).toBeUndefined();
  });

  it("the ledger plans each signed-in measure check as a signed-in check", () => {
    expect(plannedChecksOf(settingsPlan()).map((check) => [check.checkId, check.kind])).toEqual([["sm1", "signed_in_check"], ["sm2", "signed_in_check"], ["sm3", "signed_in_check"]]);
  });

  it("a unit no run took says why (the ledger's reason), and a row that did not run reads Couldn't check", () => {
    const input = { reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY };
    expect(signedInMeasureInputOf(settingsPlan(), { ...input, rows: [row] }).signedInMeasures).toEqual([{ claimId: "1", result: "could_not_check", reason: "measure_row_worker_cannot_run" }]);
    expect(signedInMeasureInputOf(settingsPlan(), { ...input, rows: undefined }).signedInMeasures?.[0]).toMatchObject({ result: "could_not_check" });
    expect(signedInMeasureInputOf(settingsPlan({ signedInMeasures: undefined }), { ...input, rows: undefined })).toEqual({});
  });

  it("owner 2026-12-20 (BVW2-4): a signed-in measured row is never covered by the run's (signed-out) pictures; a signed-out measured row on the same page still is, at exactly its screen size", () => {
    const desktop = { page: "/settings" };
    const phone = { page: "/settings", viewport: "phone" };
    expect(pictureCoversOf(settingsPlan(), [desktop, phone])?.get("1")).toBeUndefined();
    expect(coveringPicturesOf(settingsPlan(), [desktop, phone]).get("1") ?? []).toEqual([]);
    expect(measurePicturesOf(settingsPlan())).toEqual([]);
    // The same requirement measured signed out: covered by its page's picture at its own size only.
    const signedOut = settingsPlan({ signedInMeasures: undefined, pageMeasures: [{ id: "pm1", proves: ["1"], route: "/settings", viewport: { preset: "phone" }, expect: [{ kind: "visible", by: dialog }] }] });
    expect(pictureCoversOf(signedOut, [desktop])?.get("1")).toBeUndefined();
    expect(coveringPicturesOf(signedOut, [desktop, phone]).get("1")).toEqual([phone]);
    expect(measurePicturesOf(signedOut)).toEqual([{ page: "/settings", viewport: "phone" }]);
  });

  it("the `sm` review's row is keyed by the checks AND the words they prove, and never by the signed-out measure checks' digest", () => {
    const digest = signedInMeasureReviewDigestOf(settingsPlan());
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(signedInMeasureReviewDigestOf(settingsPlan({ claims: [{ id: "1", text: "Only owners can open the Team settings dialog" }] }))).not.toBe(digest);
    expect(signedInMeasureReviewDigestOf(settingsPlan({ signedInMeasures: [admin(), memberHidden(), { ...memberSees, route: "/team" }] }))).not.toBe(digest);
    expect(pageMeasureReviewDigestOf(settingsPlan())).toBeUndefined();
    expect(signedInMeasureReviewDigestOf(settingsPlan({ signedInMeasures: undefined }))).toBeUndefined();
  });
});

describe("the signed-in measure rule: a session that ended during the check", () => {
  it("reads 'needs sign-in', never a pass of the member's hidden and never a failure", () => {
    const unit = measureUnit();
    const side = (member: Record<string, unknown>): SignedInMeasureSide => ({ app: "ready", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, egressAttempts: 0, roles: { admin: { signIn: "ok", measures: { "sm1.1": read(true), "sm1.2": { viewport: { width: 1280, height: 720 }, side: { result: "pass", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] } } } }, member: { signIn: "ok", measures: member as never } } });
    const out = { viewport: { width: 1280, height: 720 }, side: { result: "could_not_check" as const, reason: "needs_sign_in" as const } };
    const proof = signedInMeasureProofOf({ unit, checks: CHECKS, base: side({ "sm2.1": out, "sm3.1": read(true) }), candidate: side({ "sm2.1": out, "sm3.1": read(true) }), reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY });
    expect(proof).toMatchObject({ status: "couldnt_check", reason: "needs_sign_in" });
  });
});

