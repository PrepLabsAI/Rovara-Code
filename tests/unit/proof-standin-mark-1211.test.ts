// FF rung 3 (FABLE-E2E-REVIEW-1211 3.10 and the coordinator's auth item): the stand-in mark is DATA, from the signed-in run to every surface that words a result; and what is dispatched to the worker of the profile's auth is the named fields only (the profile schema keeps no other key).
import { describe, expect, it } from "vitest";
import {
  PROVEN_BY, PROVEN_BY_WORDS, ProofRecordSchema, SignedInDispatchSchema, SignedInUnitRowSchema, ProjectProfileSchema, proofLine, provedByWords, provenByOfRuleKinds, provenByWordFor, requirementProofOf,
  type AuthFacts, type PlanDocument, type ProofSummary, type SignedInCheck, type SignedInUnitRow,
} from "../../packages/contracts/src/index.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary, type ProofAssertionInput } from "../../packages/broker/src/core/proof/proof-summary.js";
import { signedInAppOf } from "../../packages/broker/src/core/proof/signed-in-app.js";
import { signedInRowOfResult } from "../../packages/verifier/src/host/signed-in-units-run.js";
import { signedInCouldntCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { withSignedInDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { planDocument } from "../support/plan-documents.js";

const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const plan = (): PlanDocument => planDocument({ claims: [{ id: "1", text: CLAIM_TEXT }], signedInChecks: CHECKS });
const provenSides = {
  base: { app: "ready" as const, egressAttempts: 0, roles: { admin: { signIn: "ok" as const, assertions: { "pc1.1": "fail" as const, "pc1.2": "pass" as const } }, member: { signIn: "ok" as const, assertions: { "pc2.1": "pass" as const, "pc2.2": "pass" as const } } } },
  candidate: { app: "ready" as const, egressAttempts: 0, roles: { admin: { signIn: "ok" as const, assertions: { "pc1.1": "pass" as const, "pc1.2": "pass" as const } }, member: { signIn: "ok" as const, assertions: { "pc2.1": "pass" as const, "pc2.2": "pass" as const } } } },
};
const row = (signIn: Extract<SignedInUnitRow, { status: "ran" }>["signIn"]): SignedInUnitRow => ({ claimId: "1", status: "ran", sessionPath: "c", signIn, sides: provenSides });
const summaryFor = (rows: SignedInUnitRow[]) => buildProofSummary({ table: buildProofTable({ plan: plan(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(plan(), rows) }), checkResults: [], pictures: [] });

describe("the stand-in mark travels as data from the signed-in run to the proof record", () => {
  it("has its own proven-by value, ranked right after a real signed-in check (weaker) and before the others", () => {
    expect(PROVEN_BY.slice(0, 3)).toEqual(["browser-signed-in", "browser-signed-in-standin", "browser-signed-out"]);
    expect(PROVEN_BY_WORDS["browser-signed-in-standin"]).toBe("Proven: signed-in browser check (Rovara stand-in for the sign-in service)");
    expect(provenByWordFor("browser-signed-in-standin", [{ signIn: { by: "standin", provider: "auth0" } }])).toBe("Proven: signed-in browser check (Rovara stand-in for Auth0)");
    expect(provenByWordFor("browser-signed-in-standin", [{ signIn: { by: "standin", provider: "auth0" } }, { signIn: { by: "standin", provider: "clerk" } }])).toBe(PROVEN_BY_WORDS["browser-signed-in-standin"]);
    expect(provenByWordFor("browser-signed-in", [])).toBe("Proven: signed-in browser check");
  });

  it("the run's row, the rule's verdict, the table, the record and every sentence say the stand-in, with the service", () => {
    const standIn = { by: "standin", provider: "auth0" } as const;
    expect(SignedInUnitRowSchema.safeParse(row(standIn)).success).toBe(true);
    expect(SignedInUnitRowSchema.safeParse(row({ by: "standin" } as never)).success).toBe(false);
    const rows = [row(standIn)];
    const table = buildProofTable({ plan: plan(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(plan(), rows) });
    expect(table.rows[0]).toMatchObject({ result: "proven", evidence: [{ kind: "signed_in", label: "Proven: signed-in browser check (Rovara stand-in for Auth0); network limited by allow-list, not blocked" }], ruleVerdict: { kind: "signed_in", signIn: standIn } });
    const record = summaryFor(rows);
    expect(record.requirements[0]).toMatchObject({ status: "proven", provenBy: "browser-signed-in-standin", signIn: standIn });
    expect(ProofRecordSchema.parse(record).requirements[0]).toMatchObject({ provenBy: "browser-signed-in-standin", signIn: standIn });
    expect(provedByWords(record)).toContain("Proven: signed-in browser check (Rovara stand-in for Auth0)");
    expect(proofLine(record)).toContain("Rovara stand-in for Auth0");
    expect(proofLine(record)).not.toMatch(/Proven: signed-in browser check\./u);
  });

  it("the app's own sign-in is the plain signed-in browser check", () => {
    for (const rows of [[row({ by: "app" })]]) {
      const record = summaryFor(rows);
      expect(record.requirements[0]).toMatchObject({ status: "proven", provenBy: "browser-signed-in" });
      expect(record.requirements[0]?.signIn).toBeUndefined();
      expect(provedByWords(record)).toMatch(/^Proven: signed-in browser check - /u);
      expect(provedByWords(record)).not.toContain("stand-in");
    }
  });

  it("a ran row with no sign-in mark is refused, so an older executor's stand-in run never reads as the app's real sign-in", () => {
    const { signIn: _mark, ...unmarked } = row({ by: "app" }) as Extract<SignedInUnitRow, { status: "ran" }>;
    void _mark;
    expect(SignedInUnitRowSchema.safeParse(unmarked).success).toBe(false);
    expect(SignedInUnitRowSchema.safeParse(row({ by: "app" })).success).toBe(true);
    // The broker keeps only rows that read strictly as a unit's row, so the requirement reads "Couldn't check", not "Proven".
    const kept = withSignedInDigest({ isolation: "sandbox", durationMs: 1, routes: [], notShown: [], moreNotShown: 0, signedIn: [unmarked] }, "d".repeat(64));
    expect(kept.signedIn).toBeUndefined();
  });

  it("the rule's mapping: a stand-in signed-in check is the weaker label, and still weaker than itself when mixed with a test", () => {
    expect(provenByOfRuleKinds(["signed_in"], { signedInStandIn: true })).toBe("browser-signed-in-standin");
    expect(provenByOfRuleKinds(["signed_in"])).toBe("browser-signed-in");
    expect(provenByOfRuleKinds(["signed_in", "test"], { signedInStandIn: true })).toBe("test");
    expect(provenByOfRuleKinds(["signed_in", "page"], { signedInStandIn: true })).toBe("browser-signed-out");
    const verdict = requirementProofOf({ signedIn: [{ claimId: "1", result: "proven", reason: "proven", signIn: { by: "standin", provider: "clerk" } }] })[0];
    expect(verdict).toMatchObject({ result: "proven", signIn: { by: "standin", provider: "clerk" } });
    expect(requirementProofOf({ signedIn: [{ claimId: "1", result: "proven", reason: "proven" }] })[0]?.signIn).toBeUndefined();
  });

  it("an assertion that says browser-signed-in but names a stand-in is recorded as the stand-in, never as the real thing", () => {
    const base: ProofAssertionInput = { requirementId: "1", check: "Orders page test", target: "Export button", polarity: "positive", method: "browser-signed-in", result: "pass", base: "fail", ranAgainst: "c".repeat(64), frozenWith: "a".repeat(64) };
    const table = buildProofTable({ plan: planDocument({ claims: [{ id: "1", text: "An admin sees an Export button on /orders; a member does not" }], checks: { proposed: [], proves: {} } }), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    const build = (assertion: ProofAssertionInput): ProofSummary => buildProofSummary({ table, checkResults: [], pictures: [], assertions: [assertion], candidateDigest: "c".repeat(64), planDigest: "a".repeat(64) });
    expect(build({ ...base, signIn: { by: "standin", provider: "supabase" } }).requirements[0]).toMatchObject({ status: "proven", provenBy: "browser-signed-in-standin", signIn: { by: "standin", provider: "supabase" } });
    expect(build(base).requirements[0]).toMatchObject({ status: "proven", provenBy: "browser-signed-in" });
  });

  it("the runner's row carries the mark of the run, on a ran row", () => {
    const sides = provenSides;
    const ran = { proof: { status: "proven", reason: "proven", sentence: "x" }, diagnostics: [], output: { schemaVersion: "signed-in-run/v1", status: "proven", reason: "proven", sentence: "x", sessionPath: "c", signIn: { by: "standin", provider: "firebase" }, sides, blockedBrowserRequests: 0, egressAttempts: 0, sessionPathWords: "w" } } as never;
    expect(signedInRowOfResult("1", ran)).toMatchObject({ status: "ran", signIn: { by: "standin", provider: "firebase" } });
    expect(signedInCouldntCheck("c", "stand_in_failed", undefined, { by: "standin", provider: "clerk" }).output.signIn).toEqual({ by: "standin", provider: "clerk" });
  });
});

describe("what is dispatched of the profile's auth is the named fields only", () => {
  const auth: AuthFacts = { library: "next-auth", stack: "nextjs", sessionKind: "jwt", secretEnv: "NEXTAUTH_SECRET", env: [{ name: "NEXTAUTH_SECRET", kind: "rovara_makes" }], signUp: true, repoLogin: ["seed"], confirmed: true };
  const withExtras = { ...auth, secret: "sk_live_should_never_travel", token: "t0k3n", env: [{ name: "NEXTAUTH_SECRET", kind: "rovara_makes", value: "leak" }] } as unknown as AuthFacts;
  const profile = (facts: AuthFacts) => ({ units: [{ path: ".", language: ["typescript"], app: { state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: facts } }] }) as never;

  it("the broker's dispatch of a stored profile (read through its schema, as readProjectProfile does) carries no extra key", () => {
    const stored = ProjectProfileSchema.parse({ projectId: "alpha", version: 1, updatedAt: "2026-12-11T00:00:00Z", units: (profile(withExtras) as { units: unknown }).units });
    const app = signedInAppOf(stored);
    expect(app?.auth).toEqual(auth);
    expect(Object.keys(app!.auth).sort()).toEqual(["confirmed", "env", "library", "repoLogin", "secretEnv", "sessionKind", "signUp", "stack"]);
    expect(JSON.stringify(app)).not.toContain("sk_live");
  });

  it("the dispatch schema drops an extra key the profile carried, so a hand-built dispatch cannot pass one on either (the one schema drops it, at the top and inside an env entry)", () => {
    const parsed = SignedInDispatchSchema.parse({ schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], app: signedInAppOf(profile(auth))!.app, auth: withExtras });
    expect(parsed.auth).toEqual(auth);
    expect("secret" in parsed.auth).toBe(false);
    expect(JSON.stringify(parsed)).not.toMatch(/sk_live|t0k3n|leak/u);
  });
});
