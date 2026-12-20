// BV6: the proof rule of signed-in measure checks (`signedInMeasureProofOf`), the units a plan's checks make, the review input, and the strict reading of the step's measure lines. Pure: no browser (the real Chromium is in
// signed-in-measures-chromium-bv6-1219.test.ts). The rule must never make a false Proven: every rule of the top of signed-in-measure.ts has a case that stops it, and a property run (V6) checks that a Proven always rests on a
// measured base failure, a measured pass on the change for every assertion, a role contrast and a qualifying review.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PageMeasureReviewVerdictSchema, SIGNED_IN_MEASURE_WORDS, SignedInMeasureSideSchema, signedInMeasureProofOf, signedInMeasureReviewInputOf, signedInMeasureUnitsOf,
  type PageMeasureReviewVerdict, type PageMeasureSide, type PageMeasuredValue, type SignedInMeasureCheck, type SignedInMeasureRead, type SignedInMeasureSide,
} from "@agentx/contracts";
import { SignedInStepPlanSchema, parseSignedInStepOutput } from "../../packages/verifier/src/executor/signed-in-step.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const DESKTOP = { width: 1280, height: 720 };
const opener = { role: "button", name: "Open settings" } as const;
const CLAIM = "Admins can open the team settings dialog, which keeps focus inside it; members do not see the Open settings button.";
const CHECKS: SignedInMeasureCheck[] = [
  {
    id: "sm1", role: "admin", proves: ["1"], route: "/settings", steps: [{ do: "click", target: opener }],
    expect: [{ kind: "state", test: { op: "expanded", by: opener, value: true } }, { kind: "focusTrap", dialog: { role: "dialog", name: "Team settings" }, opener, tabs: 4 }, { kind: "hidden", by: { text: "Access denied" } }],
  },
  // The member's check is read after the same steps as the admin's (rule 6): a member who has no opener to click reads it `absent`, a pass for its `hidden`.
  { id: "sm2", role: "member", proves: ["1"], route: "/settings", steps: [{ do: "click", target: opener }], expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }, { kind: "hidden", by: opener }] },
];
const CLAIMS = [{ claimId: "1", text: CLAIM }];
const UNIT = signedInMeasureUnitsOf(CHECKS, CLAIMS)[0]!.unit;

const twice = (read: PageMeasuredValue): PageMeasureSide => ({ result: "pass", reads: [read, read] });
const failing = (read: PageMeasuredValue): PageMeasureSide => ({ result: "fail", reads: [read, read] });
const flag = (value: boolean): PageMeasuredValue => ({ type: "flag", value });
const TRAP_OK: PageMeasuredValue = { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true };
const TRAP_LEAKS: PageMeasuredValue = { type: "focusTrap", stayedInside: false, wrapped: false, escapeClosed: false, focusReturned: false };
const ABSENT: PageMeasuredValue = { type: "absent", what: "element" };
const read = (side: PageMeasureSide, over: Partial<SignedInMeasureRead> = {}): SignedInMeasureRead => ({ viewport: DESKTOP, side, ...over });

type Reads = Record<"sm1.1" | "sm1.2" | "sm1.3" | "sm2.1" | "sm2.2", SignedInMeasureRead>;
const sideOf = (reads: Reads, over: Partial<SignedInMeasureSide> = {}): SignedInMeasureSide => ({
  app: "ready", policyId: policy.id, egressAttempts: 0,
  roles: { admin: { signIn: "ok", measures: { "sm1.1": reads["sm1.1"], "sm1.2": reads["sm1.2"], "sm1.3": reads["sm1.3"] } }, member: { signIn: "ok", measures: { "sm2.1": reads["sm2.1"], "sm2.2": reads["sm2.2"] } } },
  ...over,
});
/** Base: the button is not expanded and focus leaves the dialog. Candidate: both hold. The member sees the heading and not the button on both. */
const BASE_READS: Reads = { "sm1.1": read(failing(flag(false))), "sm1.2": read(failing(TRAP_LEAKS)), "sm1.3": read(twice(ABSENT)), "sm2.1": read(twice(flag(true))), "sm2.2": read(twice(ABSENT)) };
const CANDIDATE_READS: Reads = { "sm1.1": read(twice(flag(true))), "sm1.2": read(twice(TRAP_OK)), "sm1.3": read(twice(ABSENT)), "sm2.1": read(twice(flag(true))), "sm2.2": read(twice(ABSENT)) };
const AGREES: PageMeasureReviewVerdict = { status: "reviewed", claimId: "1", reviewerId: "review-call-1", policyId: policy.id, verdict: "agrees", checkIds: ["sm1", "sm2"] };

const proofOf = (over: Partial<Parameters<typeof signedInMeasureProofOf>[0]> = {}) => signedInMeasureProofOf({
  unit: UNIT, checks: CHECKS, base: sideOf(BASE_READS), candidate: sideOf(CANDIDATE_READS), reviews: [AGREES], notReviewers: ["builder-call", "planner-call"], policy, ...over,
});

describe("the units of a plan's signed-in measure checks", () => {
  it("one unit per requirement: two roles, every positive kept, exactly one hidden each", () => {
    expect(UNIT?.roles).toEqual(["admin", "member"]);
    expect(UNIT?.assertions.map((assertion) => `${assertion.role}:${assertion.id}`)).toEqual(["admin:sm1.1", "admin:sm1.2", "admin:sm1.3", "member:sm2.1", "member:sm2.2"]);
    expect(UNIT?.assertions[0]?.steps).toEqual([{ do: "click", target: opener }]);
  });
  it("is no unit for one role, a role with two hidden expectations, or a role with five positives", () => {
    expect(signedInMeasureUnitsOf([CHECKS[0]!], CLAIMS)[0]?.unit).toBeUndefined();
    expect(signedInMeasureUnitsOf([CHECKS[0]!, { ...CHECKS[1]!, expect: [{ kind: "hidden", by: opener }, { kind: "hidden", by: { text: "x" } }] }], CLAIMS)[0]?.unit).toBeUndefined();
    const five = ["a", "b", "c", "d", "e"].map((text) => ({ kind: "visible" as const, by: { text } }));
    expect(signedInMeasureUnitsOf([{ ...CHECKS[0]!, expect: [...five, { kind: "hidden", by: { text: "x" } }] }, CHECKS[1]!], CLAIMS)[0]?.unit).toBeUndefined();
    expect(proofOf({ unit: undefined })).toMatchObject({ status: "couldnt_check", reason: "check_shape" });
  });
});

describe("the rule", () => {
  it("is Proven when the positives fail on the base, everything passes on the change, the member's hidden is the admin's element, and the review agrees", () => {
    expect(proofOf()).toEqual({ status: "proven", reason: "proven", sentence: SIGNED_IN_MEASURE_WORDS.proven, checkIds: ["sm1"] });
  });
  it("is not proven when any assertion, a second positive included, fails on the change", () => {
    expect(proofOf({ candidate: sideOf({ ...CANDIDATE_READS, "sm1.2": read(failing(TRAP_LEAKS)) }) })).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
    expect(proofOf({ candidate: sideOf({ ...CANDIDATE_READS, "sm2.2": read(failing(flag(true))) }) })).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  });
  it("is not proven when no positive fails on the base", () => {
    expect(proofOf({ base: sideOf(CANDIDATE_READS) })).toMatchObject({ status: "not_proven", reason: "passes_without_the_change" });
  });
  it("a failed sign-in on the base is couldn't check, never a failed positive", () => {
    const base = sideOf(BASE_READS);
    expect(proofOf({ base: { ...base, roles: { ...base.roles, admin: { signIn: "failed", measures: {} } } } })).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  });
  it("an app that did not start, or an attempted connection out, is couldn't check", () => {
    expect(proofOf({ base: sideOf(BASE_READS, { app: "app_did_not_start" }) })).toMatchObject({ status: "couldnt_check", reason: "app_did_not_start" });
    expect(proofOf({ candidate: sideOf(CANDIDATE_READS, { egressAttempts: 1 }) })).toMatchObject({ status: "couldnt_check", reason: "egress_attempted" });
  });
  it("a side measured under another policy, or one that names no policy, is couldn't check", () => {
    expect(proofOf({ candidate: sideOf(CANDIDATE_READS, { policyId: "page-measure-policy/v0" }) })).toMatchObject({ status: "couldnt_check", reason: "policy_mismatch" });
    const noPolicy: SignedInMeasureSide = { ...sideOf(BASE_READS) };
    delete noPolicy.policyId;
    expect(proofOf({ base: noPolicy })).toMatchObject({ status: "couldnt_check", reason: "policy_mismatch" });
  });
  it("a check naming a screen size the policy does not have is couldn't check", () => {
    const checks = [{ ...CHECKS[0]!, viewport: { preset: "watch" } }, CHECKS[1]!];
    expect(proofOf({ checks, unit: signedInMeasureUnitsOf(checks, CLAIMS)[0]!.unit })).toMatchObject({ status: "couldnt_check", reason: "unknown_policy_term" });
  });
  it("a base that needed sign-in, a step that could not be taken, or a read at another screen size is couldn't check, never a failure", () => {
    for (const side of [{ result: "could_not_check", reason: "needs_sign_in" }, { result: "could_not_check", reason: "step_not_actionable" }] as PageMeasureSide[]) {
      // BVW2: a session that ended during the visit says so ("needs sign-in"); any other read that could not be taken is "a measurement could not be read". Both couldn't check.
      expect(proofOf({ base: sideOf({ ...BASE_READS, "sm1.1": read(side), "sm1.2": read(side) }) }), side.result).toMatchObject({ status: "couldnt_check", reason: side.result === "could_not_check" && side.reason === "needs_sign_in" ? "needs_sign_in" : "assertion_not_run" });
    }
    expect(proofOf({ candidate: sideOf({ ...CANDIDATE_READS, "sm1.1": read(twice(flag(true)), { viewport: { width: 375, height: 812 } }) }) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
  });
  it("an executor's 'pass' that its own reads do not support is couldn't check (the reads decide, never the word)", () => {
    expect(proofOf({ candidate: sideOf({ ...CANDIDATE_READS, "sm1.1": read({ result: "pass", reads: [flag(false), flag(false)] }) }) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
    expect(proofOf({ candidate: sideOf({ ...CANDIDATE_READS, "sm1.1": read({ result: "pass", reads: [flag(true)] }) }) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
  });
  it("is not proven without a role contrast: the other role's hidden is about another element", () => {
    const checks = [CHECKS[0]!, { ...CHECKS[1]!, expect: [CHECKS[1]!.expect[0]!, { kind: "hidden" as const, by: { text: "Billing" } }] }];
    expect(proofOf({ checks, unit: signedInMeasureUnitsOf(checks, CLAIMS)[0]!.unit })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
  });
  it("is not proven when the other role's hidden was not read after the witness's steps (a dialog nobody opened is hidden for every role)", () => {
    const dialog = { role: "dialog", name: "Team settings" } as const;
    const checks: SignedInMeasureCheck[] = [
      { ...CHECKS[0]!, expect: [{ kind: "state", test: { op: "expanded", by: opener, value: true } }, { kind: "focusTrap", dialog, opener, tabs: 4 }, { kind: "hidden", by: { text: "Access denied" } }] },
      { id: "sm2", role: "member", proves: ["1"], route: "/settings", expect: [{ kind: "visible", by: { role: "heading", name: "Settings" } }, { kind: "hidden", by: dialog }] },
    ];
    expect(proofOf({ checks, unit: signedInMeasureUnitsOf(checks, CLAIMS)[0]!.unit, reviews: [AGREES] })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
    // The same hidden read after the same click, on the same page, contrasts.
    const sameWay: SignedInMeasureCheck[] = [checks[0]!, { ...checks[1]!, steps: [{ do: "click", target: opener }] }];
    expect(proofOf({ checks: sameWay, unit: signedInMeasureUnitsOf(sameWay, CLAIMS)[0]!.unit })).toMatchObject({ status: "proven" });
    // On another page it does not.
    const otherPage: SignedInMeasureCheck[] = [checks[0]!, { ...sameWay[1]!, route: "/team" }];
    expect(proofOf({ checks: otherPage, unit: signedInMeasureUnitsOf(otherPage, CLAIMS)[0]!.unit })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
  });
  it("a witness about the page (fits) has no element to contrast", () => {
    const checks: SignedInMeasureCheck[] = [{ ...CHECKS[0]!, steps: undefined, expect: [{ kind: "fits" }, { kind: "hidden", by: { text: "Access denied" } }] }, CHECKS[1]!];
    const reads = (fits: SignedInMeasureRead): Reads => ({ ...CANDIDATE_READS, "sm1.1": fits, "sm1.2": read(twice(ABSENT)) });
    const overflow = (width: number): PageMeasuredValue => ({ type: "overflow", scrollWidth: width, clientWidth: 1280, inside: [] });
    const base = sideOf(reads(read(failing(overflow(1500)))));
    const candidate = sideOf(reads(read(twice(overflow(1280)), { canary: "caught" })));
    const strip = (side: SignedInMeasureSide): SignedInMeasureSide => ({ ...side, roles: { ...side.roles, admin: { signIn: "ok", measures: { "sm1.1": side.roles["admin"]!.measures["sm1.1"]!, "sm1.2": side.roles["admin"]!.measures["sm1.2"]! } } } });
    expect(proofOf({ checks, unit: signedInMeasureUnitsOf(checks, CLAIMS)[0]!.unit, base: strip(base), candidate: strip(candidate) })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
  });
  it("every assertion of a canary kind needs its canary caught on the change", () => {
    const checks: SignedInMeasureCheck[] = [{ ...CHECKS[0]!, expect: [...CHECKS[0]!.expect.slice(0, 2), { kind: "style", by: opener, property: "font-weight", test: { op: "atLeast", value: 600 } }, CHECKS[0]!.expect[2]!] }, CHECKS[1]!];
    const unit = signedInMeasureUnitsOf(checks, CLAIMS)[0]!.unit;
    const bold = (canary?: SignedInMeasureRead["canary"]) => read(twice({ type: "number", value: 700 }), canary === undefined ? {} : { canary });
    const withStyle = (reads: Reads, style: SignedInMeasureRead): SignedInMeasureSide => {
      const side = sideOf(reads);
      return { ...side, roles: { ...side.roles, admin: { signIn: "ok", measures: { "sm1.1": reads["sm1.1"], "sm1.2": reads["sm1.2"], "sm1.3": style, "sm1.4": reads["sm1.3"] } } } };
    };
    const base = withStyle(BASE_READS, bold());
    expect(proofOf({ checks, unit, base, candidate: withStyle(CANDIDATE_READS, bold("not_caught")) })).toMatchObject({ status: "not_proven", reason: "canary_not_caught" });
    expect(proofOf({ checks, unit, base, candidate: withStyle(CANDIDATE_READS, bold()) })).toMatchObject({ status: "couldnt_check", reason: "canary_not_run" });
    expect(proofOf({ checks, unit, base, candidate: withStyle(CANDIDATE_READS, bold("caught")) })).toMatchObject({ status: "proven" });
  });
  it("needs a qualifying review: none, the builder's, another policy's, other checks', or a disagreement does not prove", () => {
    expect(proofOf({ reviews: undefined })).toMatchObject({ status: "couldnt_check", reason: "review_not_asked" });
    expect(proofOf({ reviews: [{ status: "not_set_up", claimId: "1" }] })).toMatchObject({ status: "couldnt_check", reason: "review_not_set_up" });
    expect(proofOf({ reviews: [{ ...AGREES, reviewerId: "builder-call" }] })).toMatchObject({ status: "couldnt_check", reason: "review_not_asked" });
    expect(proofOf({ reviews: [{ ...AGREES, policyId: "page-measure-policy/v0" }] })).toMatchObject({ status: "couldnt_check", reason: "review_not_asked" });
    expect(proofOf({ reviews: [{ ...AGREES, checkIds: ["sm1"] }] })).toMatchObject({ status: "couldnt_check", reason: "review_not_asked" });
    expect(proofOf({ reviews: [{ ...AGREES, checkIds: ["pm1", "pm2"] }] })).toMatchObject({ status: "couldnt_check", reason: "review_not_asked" });
    expect(proofOf({ reviews: [AGREES, { ...AGREES, reviewerId: "review-call-2", verdict: "disagrees" }] })).toMatchObject({ status: "not_proven", reason: "review_disagrees" });
  });
  it("a review verdict may name signed-in measure checks (sm) as well as signed-out ones (pm), and nothing else", () => {
    expect(PageMeasureReviewVerdictSchema.safeParse(AGREES).success).toBe(true);
    expect(PageMeasureReviewVerdictSchema.safeParse({ ...AGREES, checkIds: ["sc1"] }).success).toBe(false);
  });
});

const sideRead = (side: SignedInMeasureSide, id: keyof Reads): SignedInMeasureRead | undefined => side.roles[id.startsWith("sm1") ? "admin" : "member"]?.measures[id];

describe("V6 properties: a Proven rests on every rule, over many generated runs", () => {
  /** Per assertion: its passing read, its failing read, two "couldn't check" sides, and a "pass" its reads do not support. */
  const cnc = (reason: "needs_sign_in" | "unstable_read"): SignedInMeasureRead => read({ result: "could_not_check", reason });
  const pools: Record<keyof Reads, SignedInMeasureRead[]> = {
    "sm1.1": [read(twice(flag(true))), read(failing(flag(false))), cnc("needs_sign_in"), cnc("unstable_read"), read({ result: "pass", reads: [flag(false), flag(false)] })],
    "sm1.2": [read(twice(TRAP_OK)), read(failing(TRAP_LEAKS)), cnc("needs_sign_in"), cnc("unstable_read"), read({ result: "pass", reads: [TRAP_LEAKS, TRAP_LEAKS] })],
    "sm1.3": [read(twice(ABSENT)), read(failing(flag(true))), cnc("needs_sign_in"), read({ result: "pass", reads: [flag(true), flag(true)] })],
    "sm2.1": [read(twice(flag(true))), read(failing(ABSENT)), cnc("unstable_read"), read({ result: "pass", reads: [flag(true)] })],
    "sm2.2": [read(twice(ABSENT)), read(failing(flag(true))), cnc("needs_sign_in"), read({ result: "pass", reads: [flag(true), flag(false)] })],
  };
  it("never Proven without a measured base failure of a positive, a measured pass of every assertion on the change, both sign-ins and a qualifying review", () => {
    let seed = 7;
    const next = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed >>> 4; };
    const pick = (id: keyof Reads): SignedInMeasureRead => pools[id][next() % pools[id].length]!;
    let proven = 0;
    for (let run = 0; run < 5_000; run += 1) {
      const reads = (): Reads => ({ "sm1.1": pick("sm1.1"), "sm1.2": pick("sm1.2"), "sm1.3": pick("sm1.3"), "sm2.1": pick("sm2.1"), "sm2.2": pick("sm2.2") });
      const base = sideOf(reads());
      const candidate = sideOf(reads());
      const reviews = next() % 3 === 0 ? undefined : [AGREES];
      const result = proofOf({ base, candidate, reviews });
      if (result.status !== "proven") continue;
      proven += 1;
      expect(reviews).toBeDefined();
      // The change: every assertion's own passing read. The base: a positive's own failing read.
      for (const id of Object.keys(pools) as Array<keyof Reads>) expect(sideRead(candidate, id), id).toBe(pools[id][0]);
      // The only positive another role's hidden contrasts is the admin's opener (the member must not see it): it must have failed on the base, by its own failing read.
      expect(sideRead(base, "sm1.1")).toBe(pools["sm1.1"][1]);
    }
    expect(proven).toBeGreaterThan(0);
  });
});

describe("the review input", () => {
  it("names each check's role, its screen size and the reads of both sides; it holds no page text", () => {
    const input = signedInMeasureReviewInputOf({ unit: UNIT!, checks: CHECKS, base: sideOf(BASE_READS), candidate: sideOf(CANDIDATE_READS), policy });
    expect(input.checks.map((check) => [check.id, check.role, check.viewport])).toEqual([["sm1", "admin", DESKTOP], ["sm2", "member", DESKTOP]]);
    expect(input.measured.map((entry) => `${entry.role ?? ""}:${entry.id}:${entry.before.result}>${entry.after.result}`)).toEqual(["admin:sm1.1:fail>pass", "admin:sm1.2:fail>pass", "admin:sm1.3:pass>pass", "member:sm2.1:pass>pass", "member:sm2.2:pass>pass"]);
    expect(SignedInMeasureSideSchema.safeParse(sideOf(BASE_READS)).success).toBe(true);
  });
});

// ---- the step's measure lines, read strictly

const VIEW = { width: 1280, height: 720 };
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const measureLine = (id: string, over: Record<string, unknown> = {}) => line({ t: "measure", id, policyId: policy.id, viewport: VIEW, side: twice(flag(true)), ...over });
const parse = (rows: string[], measures = ["sm1.1", "sm1.2"]) => parseSignedInStepOutput(Buffer.from(rows.join(""), "utf8"), ["pc1.1"], measures);
const SIGNED_IN = line({ t: "signin", status: "ok" });

describe("the step's measure lines are read strictly", () => {
  it("keeps one read per asked measure assertion after a sign-in that worked, and the policy", () => {
    const output = parse([SIGNED_IN, line({ t: "verdict", id: "pc1.1", result: "pass" }), measureLine("sm1.1"), measureLine("sm1.2", { canary: "caught" }), line({ t: "blocked", count: 0 })]);
    expect(output?.measures.get("sm1.1")).toEqual({ viewport: VIEW, side: twice(flag(true)) });
    expect(output?.measures.get("sm1.2")?.canary).toBe("caught");
    expect(output?.measurePolicyId).toBe(policy.id);
  });
  it("is no answer at all for a measure line before the sign-in, after a failed one, for an id not asked, twice, under two policies, or with page text in it", () => {
    expect(parse([measureLine("sm1.1"), SIGNED_IN])).toBeUndefined();
    expect(parse([line({ t: "signin", status: "failed" }), measureLine("sm1.1")])).toBeUndefined();
    expect(parse([SIGNED_IN, measureLine("sm1.3")])).toBeUndefined();
    expect(parse([SIGNED_IN, measureLine("sm1.1"), measureLine("sm1.1")])).toBeUndefined();
    expect(parse([SIGNED_IN, measureLine("sm1.1"), measureLine("sm1.2", { policyId: "page-measure-policy/v0" })])).toBeUndefined();
    expect(parse([SIGNED_IN, measureLine("sm1.1", { text: "Team settings" })])).toBeUndefined();
    expect(parse([SIGNED_IN, measureLine("sm1.1", { side: { result: "pass", reads: [{ type: "text", value: "Team settings" }] } })])).toBeUndefined();
  });
  it("a step asked for no measures takes none", () => {
    expect(parseSignedInStepOutput(Buffer.from([SIGNED_IN, measureLine("sm1.1")].join(""), "utf8"), ["pc1.1"])).toBeUndefined();
  });
});

describe("the step plan's measure fields", () => {
  const base = {
    schemaVersion: "signed-in-step/v1", side: "candidate", port: 4311, readyPath: "/health", path: "a", roleProfileId: "admin", runMs: 60_000,
    recipe: { schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: "rovara-accounts-file/v1", sessionPath: "a", form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" }, roles: [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }], network: "internal", egress: "none" },
    assertions: [] as unknown[],
    measures: [{ id: "sm1.1", route: "/settings", steps: [{ do: "click", target: opener }], expectation: { kind: "state", test: { op: "expanded", by: opener, value: true } } }],
  };
  it("takes measure assertions with no page check, and the base side's first reads on the change's side", () => {
    expect(SignedInStepPlanSchema.safeParse(base).success).toBe(true);
    expect(SignedInStepPlanSchema.safeParse({ ...base, measureBase: [{ id: "sm1.1", read: flag(false) }] }).success).toBe(true);
  });
  it("refuses a step with nothing to read, a base read on the base side or of another id, a repeated id, and a selector or script in a step", () => {
    expect(SignedInStepPlanSchema.safeParse({ ...base, measures: undefined }).success).toBe(false);
    expect(SignedInStepPlanSchema.safeParse({ ...base, side: "base", measureBase: [{ id: "sm1.1", read: flag(false) }] }).success).toBe(false);
    expect(SignedInStepPlanSchema.safeParse({ ...base, measureBase: [{ id: "sm1.2", read: flag(false) }] }).success).toBe(false);
    expect(SignedInStepPlanSchema.safeParse({ ...base, measures: [...base.measures, base.measures[0]] }).success).toBe(false);
    expect(SignedInStepPlanSchema.safeParse({ ...base, measures: [{ ...base.measures[0], steps: [{ do: "click", target: { selector: "#o" } }] }] }).success).toBe(false);
    expect(SignedInStepPlanSchema.safeParse({ ...base, measures: [{ ...base.measures[0], steps: [{ do: "eval", script: "x" }] }] }).success).toBe(false);
  });
});
