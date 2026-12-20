// Review of PR #2306 (BVW2, REVIEW-BVW2-2306.md):
//   BVW2-1: the role contrast compared the route and the steps but not the screen size. A member's `hidden` read at a phone width, where the admin's opener is folded into a menu (its step target not shown: `absent`, a pass for
//           `hidden`), contrasted the admin's desktop witness, so a member who CAN open the dialog at the admin's width still read Proven. The contrast now also needs the same screen size.
//   BVW2-3: the leak scan of a measure unit covers its measure sides (the PR's test of it named a leak but sent none, so dropping the sides from the scan survived).
//   BVW2-2: the signed-in measure verdict's reason set held reasons rung 3 has too (`proven` among them), so a signed-in PAGE check's Proven row was worded "measured failing before". Shared reasons keep rung 3's words.
import { describe, expect, it } from "vitest";
import {
  E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, DEFAULT_PAGE_MEASURE_POLICY, SIGNED_IN_MEASURE_WORDS, requirementProofWords, signedInProofWords, signedInMeasureProofOf, signedInMeasureUnitsOf,
  type PageMeasureReviewVerdict, type PageMeasureSide, type PageMeasuredValue, type SignedInMeasureCheck, type SignedInMeasureRead, type SignedInMeasureSide,
} from "@agentx/contracts";
import { runSignedInCheck, type SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 375, height: 812 };
const opener = { role: "button", name: "Open settings" } as const;
const dialog = { role: "dialog", name: "Team settings" } as const;
const openIt = [{ do: "click" as const, target: opener }];
const twice = (value: PageMeasuredValue): PageMeasureSide => ({ result: "pass", reads: [value, value] });
const failing = (value: PageMeasuredValue): PageMeasureSide => ({ result: "fail", reads: [value, value] });
const flag = (value: boolean): PageMeasuredValue => ({ type: "flag", value });
const ABSENT_STEP: PageMeasuredValue = { type: "absent", what: "step_target" };
const ABSENT: PageMeasuredValue = { type: "absent", what: "element" };

describe("BVW2-1: the role contrast needs the same screen size", () => {
  const checksAt = (memberViewport: SignedInMeasureCheck["viewport"]): SignedInMeasureCheck[] => [
    { id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "visible", by: dialog }, { kind: "hidden", by: { text: "Access denied" } }] },
    { id: "sm2", role: "member", proves: ["1"], route: "/settings", ...(memberViewport === undefined ? {} : { viewport: memberViewport }), steps: openIt, expect: [{ kind: "hidden", by: dialog }] },
    { id: "sm3", role: "member", proves: ["1"], route: "/settings", expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }] },
  ];
  const at = (size: { width: number; height: number }, side: PageMeasureSide): SignedInMeasureRead => ({ viewport: size, side });
  const side = (admin: PageMeasureSide, memberSize: { width: number; height: number }): SignedInMeasureSide => ({
    app: "ready", policyId: policy.id, egressAttempts: 0,
    roles: {
      admin: { signIn: "ok", measures: { "sm1.1": at(DESKTOP, admin), "sm1.2": at(DESKTOP, twice(ABSENT)) } },
      member: { signIn: "ok", measures: { "sm2.1": at(memberSize, twice(ABSENT_STEP)), "sm3.1": at(DESKTOP, twice(flag(true))) } },
    },
  });
  const AGREES: PageMeasureReviewVerdict = { status: "reviewed", claimId: "1", reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds: ["sm1", "sm2", "sm3"] };
  const proofFor = (memberViewport: SignedInMeasureCheck["viewport"], memberSize: { width: number; height: number }) => {
    const checks = checksAt(memberViewport);
    const unit = signedInMeasureUnitsOf(checks, [{ claimId: "1", text: "Only admins can open the Team settings dialog" }])[0]!.unit;
    return signedInMeasureProofOf({ unit, checks, base: side(failing(ABSENT), memberSize), candidate: side(twice(flag(true)), memberSize), reviews: [AGREES], notReviewers: [], policy });
  };
  it("a member's hidden read at a phone width does not contrast the admin's desktop witness, even with an agreeing review", () => {
    expect(proofFor({ preset: "phone" }, PHONE).reason).toBe("no_role_contrast");
    expect(proofFor({ width: 414 }, { width: 414, height: policy.customViewportHeight }).reason).toBe("no_role_contrast");
  });
  it("the same screen size still contrasts (the default and `desktop` are the same size)", () => {
    expect(proofFor(undefined, DESKTOP)).toMatchObject({ status: "proven", checkIds: ["sm1"] });
    expect(proofFor({ preset: "desktop" }, DESKTOP)).toMatchObject({ status: "proven", checkIds: ["sm1"] });
  });
});

describe("BVW2-2: a reason rung 3 has too keeps rung 3's words", () => {
  it("a signed-in page check's Proven row is never worded as measured", () => {
    expect(requirementProofWords({ kind: "signed_in", reason: "proven", review: undefined })).toBe(signedInProofWords("proven"));
  });
  it("the signed-in measure rule's own reasons keep their own words", () => {
    expect(requirementProofWords({ kind: "signed_in", reason: "needs_sign_in", review: undefined })).toBe(SIGNED_IN_MEASURE_WORDS.needs_sign_in);
    expect(requirementProofWords({ kind: "signed_in", reason: "review_gave_up", review: undefined })).toBe(SIGNED_IN_MEASURE_WORDS.review_gave_up);
    expect(requirementProofWords({ kind: "signed_in", reason: "candidate_fails", review: undefined })).toBe(signedInProofWords("candidate_fails"));
  });
});

describe("BVW2-3: the leak scan covers the measure sides", () => {
  const recipe = SignedInRecipeSchema.parse({
    schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a", form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" },
    roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }], network: "internal", egress: "none",
  });
  const CHECKS: SignedInMeasureCheck[] = [
    { id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "visible", by: dialog }, { kind: "hidden", by: { text: "Access denied" } }] },
    { id: "sm2", role: "member", proves: ["1"], route: "/settings", steps: openIt, expect: [{ kind: "hidden", by: dialog }] },
    { id: "sm3", role: "member", proves: ["1"], route: "/settings", expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }] },
  ];
  const LEAK = "issuedsessionvalue-qwertyuiopzx";
  const driver = (readValue: PageMeasuredValue): SignedInDriver<{ role: string }> => ({
    startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0,
    signIn: async ({ roleProfileId }) => ({ status: "ok", session: { role: roleProfileId }, issued: [{ kind: "cookie", name: "sid", value: LEAK, httpOnly: true, minted: false }] }),
    evaluate: async () => "not_run", closeSession: async () => undefined,
    measureRole: async (_session, assertions) => ({ policyId: policy.id, reads: new Map(assertions.map((assertion) => [assertion.id, { viewport: DESKTOP, side: twice(readValue) }])) }),
  });
  const runWith = (readValue: PageMeasuredValue) => {
    const unit = signedInMeasureUnitsOf(CHECKS, [{ claimId: "1", text: "Only admins can open the Team settings dialog" }])[0]!.unit!;
    return runSignedInCheck({ recipe, assertions: [], roleChecks: [], measures: unit.assertions, claimText: "t", appEnv: {}, secrets: createSignedInSecrets(createSignedInRunMaterial(recipe)), driver: driver(readValue) });
  };
  it("a value of the run inside a measured read drops the run and keeps no sides", async () => {
    const leaked = await runWith({ type: "keyword", value: LEAK });
    expect(leaked.output.reason).toBe("output_leak");
    expect(leaked.measureSides).toBeUndefined();
  });
  it("a clean measured read keeps its sides", async () => {
    const clean = await runWith(flag(true));
    expect(clean.measureSides?.candidate.policyId).toBe(policy.id);
  });
});
