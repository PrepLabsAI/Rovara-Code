// Batch B2 (DEEP-CHECK-1215 cluster D): the planner tags each requirement's kind; the plan check validates the tag against the requirement's OWN links and predictions (never its words), as the revisable finding
// `requirement-kind-mismatch`. The tag also says which claims `keep-claim-expects-fail` and `implementation-claim-test-linked` read, so a tagged plan is judged by its tags and an untagged one by its words, as before.
// The finding cannot loop: every claim always has a kind its links accept (`kindsLinksAccept`), and retagging to it raises no other finding. Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { REQUIREMENT_KINDS, parsePlanDocument, planFromWire, planWireSchema, revisablePlanQualityFindings, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import { kindsLinksAccept, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { REQUIREMENT_KIND_GUIDANCE, asksForRequirementKinds, withoutRequirementKindsText } from "../../packages/broker/src/developer/plan-instructions.js";
import { KIND_RULE, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";

const TEST = { id: "proposed-1", label: "slug tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/slug.test.ts"], timeoutSeconds: 120 } };
const OLD_TESTS = { id: "proposed-2", label: "existing tests", command: { cwd: "repo/app", executable: "npx", args: ["vitest", "run", "test/index.test.ts"], timeoutSeconds: 120 } };
const README = { id: "proposed-3", label: "README line", command: { cwd: "repo/app", executable: "grep", args: ["-q", "Run the tests with npm test.", "README.md"], timeoutSeconds: 30 } };

const plan = (claims: PlanClaim[], proves: Record<string, string[]>, expectOnBase: Record<string, "pass" | "fail"> = { "proposed-1": "fail", "proposed-2": "pass", "proposed-3": "fail" }): PlanDocument => ({
  schemaVersion: 1, title: "Add slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], notChanging: ["None"], risks: ["None"], decisions: [], claims,
  checks: { proposed: [TEST, OLD_TESTS, README], proves, expectOnBase },
});
const kindFindings = (doc: PlanDocument) => planQualityFindings(doc, { kind: "plan" }).filter((finding) => finding.code === "requirement-kind-mismatch");
const flaggedIds = (doc: PlanDocument) => kindFindings(doc).flatMap((finding) => finding.claimIds ?? []);

describe("requirement-kind-mismatch: the tag against the claim's own links", () => {
  const claims: PlanClaim[] = [
    { id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", kindReason: "a new function" },
    { id: "2", text: "Existing greet callers get the same answer.", kind: "keep", kindReason: "greet does not change" },
    { id: "3", text: "README.md says to run the tests with npm test.", kind: "file-text", kindReason: "a README line" },
  ];
  const good = plan(claims, { "proposed-1": ["1"], "proposed-2": ["2"], "proposed-3": ["3"] });

  it("a plan whose tags match their links has no finding", () => {
    expect(kindFindings(good)).toEqual([]);
  });

  // Kills: the W1/X3 shape passing the plan check (new behaviour proved by a check predicted to pass today).
  it("a behaviour claim whose runs are all predicted to pass today is sent back", () => {
    expect(flaggedIds(plan(claims, { "proposed-2": ["1", "2"], "proposed-3": ["3"] }))).toEqual(["1"]);
  });
  it("a behaviour claim proved only by reading a file is sent back", () => {
    expect(flaggedIds(plan(claims, { "proposed-3": ["1", "3"], "proposed-2": ["2"] }))).toEqual(["1"]);
  });
  // Kills: a keep claim proved only by reading (the keep rule needs a run of today's tests) or by runs that disagree.
  it("a keep claim proved only by reading, or by runs predicted both ways, is sent back", () => {
    expect(flaggedIds(plan(claims, { "proposed-1": ["1"], "proposed-3": ["2", "3"] }))).toEqual(["2"]);
    expect(flaggedIds(plan(claims, { "proposed-1": ["1", "2"], "proposed-2": ["2"], "proposed-3": ["3"] }))).toEqual(["2"]);
  });
  it("a keep claim whose runs are ALL predicted to fail is left to keep-claim-expects-fail, which reads the tag (one finding per fault)", () => {
    const doc = plan(claims, { "proposed-1": ["1", "2"], "proposed-3": ["3"] });
    expect(flaggedIds(doc)).toEqual([]);
    expect(planQualityFindings(doc, { kind: "plan" }).find((finding) => finding.code === "keep-claim-expects-fail")?.claimIds).toEqual(["2"]);
  });
  it("a file-text claim proved only by a test run is sent back", () => {
    expect(flaggedIds(plan(claims, { "proposed-1": ["1", "3"], "proposed-2": ["2"] }))).toEqual(["3"]);
  });
  // Kills: a top-level detail (it would decide nothing and leave the ask unproved), or a detail with a behaviour part (that part would decide nothing above the detail), passing.
  it("a detail is a sub-claim, and any part under it is a detail too", () => {
    const top: PlanClaim[] = [{ id: "1", text: "slugify is defined in src/index.js.", kind: "detail" }];
    expect(flaggedIds(plan(top, { "proposed-1": ["1"] }))).toEqual(["1"]);
    const sub: PlanClaim[] = [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", children: [{ id: "1.1", text: "slugify is defined in src/index.js.", kind: "detail" }] }];
    expect(flaggedIds(plan(sub, { "proposed-1": ["1"] }))).toEqual([]);
    const nested: PlanClaim[] = [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", children: [{ id: "1.1", text: "slugify is defined in src/index.js.", kind: "detail", children: [{ id: "1.1.1", text: "It sits next to greet.", kind: "detail" }] }] }];
    expect(flaggedIds(plan(nested, { "proposed-1": ["1"] }))).toEqual([]);
    const hiding: PlanClaim[] = [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", children: [{ id: "1.1", text: "slugify is defined in src/index.js.", kind: "detail", children: [{ id: "1.1.1", text: "Runs of spaces become one hyphen.", kind: "behaviour" }] }] }];
    expect(flaggedIds(plan(hiding, { "proposed-1": ["1"] }))).toEqual(["1.1"]);
  });
  it("a claim with no links of its own is left to the coverage rules", () => {
    expect(flaggedIds(plan([{ id: "1", text: "Callers can turn text into a slug.", kind: "keep" }], {}))).toEqual([]);
  });
  // Kills: a project check with no prediction (a whole-suite run) read as "passes today" for a behaviour claim.
  it("a run with no prediction is never read as passing today", () => {
    expect(flaggedIds(plan(claims, { "proposed-2": ["1", "2"], "proposed-3": ["3"] }, { "proposed-3": "fail" }))).toEqual([]);
  });
  it("is revisable, and its sentences hold fixed text and the claim IDs only", () => {
    const [finding] = kindFindings(plan(claims, { "proposed-2": ["1", "2"], "proposed-3": ["3"] }));
    expect(finding!.revisable).toBe(true);
    expect(finding!.plannerLine).toContain("requirement-kind-mismatch: the kind of 1 does not match");
    expect(finding!.ownerSentence).not.toContain("Callers");
  });
  // Kills: an untagged plan judged by tags (old plans would gain findings).
  it("an untagged plan gets no kind finding, and the kind-named rules read its words as before", () => {
    const untagged = plan(claims.map((claim) => ({ id: claim.id, text: claim.text })), { "proposed-1": ["1", "2"], "proposed-3": ["3"] });
    expect(kindFindings(untagged)).toEqual([]);
    // Its words say claim 2 keeps behaviour ("the same answer"), and both its runs are predicted to fail: the word reading flags it, as it always did.
    expect(planQualityFindings(untagged, { kind: "plan" }).find((finding) => finding.code === "keep-claim-expects-fail")?.claimIds).toEqual(["2"]);
  });
  it("implementation-claim-test-linked reads the tag: a detail on a test is sent back, a claim tagged behaviour that names code is not", () => {
    const detail: PlanClaim[] = [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", children: [{ id: "1.1", text: "Runs of spaces become one hyphen.", kind: "detail" }] }];
    expect(planQualityFindings(plan(detail, { "proposed-1": ["1", "1.1"] }), { kind: "plan" }).find((finding) => finding.code === "implementation-claim-test-linked")?.claimIds).toEqual(["1.1"]);
    const named: PlanClaim[] = [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", children: [{ id: "1.1", text: "slugify in src/index.ts returns a-b for A b.", kind: "behaviour" }] }];
    expect(planQualityFindings(plan(named, { "proposed-1": ["1", "1.1"] }), { kind: "plan" }).some((finding) => finding.code === "implementation-claim-test-linked")).toBe(false);
  });
});

describe("the finding cannot loop", () => {
  /** A small seeded generator, so a failure names its seed. */
  const generator = (seed: number) => { let state = seed >>> 0; return () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 4_294_967_296; }; };
  const CHECK_IDS = ["proposed-1", "proposed-2", "proposed-3"];
  it("over 600 random tagged plans: every claim has a kind its links accept, and retagging every flagged claim to it clears the finding and adds no other revisable finding", () => {
    for (let seed = 1; seed <= 600; seed += 1) {
      const next = generator(seed);
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
      const ids = ["1", "1.1", "1.1.1", "1.2", "2"];
      const kind = (): RequirementKind => pick(REQUIREMENT_KINDS);
      const claims: PlanClaim[] = [
        { id: "1", text: "Callers can turn text into a slug.", kind: kind(), children: [{ id: "1.1", text: "Runs of spaces become one hyphen.", kind: kind(), children: [{ id: "1.1.1", text: "It sits next to greet.", kind: kind() }] }, { id: "1.2", text: "slugify is defined in src/index.js.", kind: kind() }] },
        { id: "2", text: "README.md says to run the tests with npm test.", kind: kind() },
      ];
      const proves = Object.fromEntries(CHECK_IDS.map((checkId) => [checkId, ids.filter(() => next() < 0.35)]));
      const expectOnBase = Object.fromEntries(CHECK_IDS.filter(() => next() < 0.85).map((checkId) => [checkId, pick(["pass", "fail"] as const)]));
      const doc = plan(claims, proves, expectOnBase);
      // Review 1216: compared per claim, not per code, so a retag that raises a finding already present on ANOTHER claim is caught too.
      const pairsOf = (found: ReturnType<typeof planQualityFindings>): string[] => revisablePlanQualityFindings(found).flatMap((finding) => (finding.claimIds ?? ["-"]).map((id) => `${finding.code}:${id}`));
      const before = new Set(pairsOf(planQualityFindings(doc, { kind: "plan" })));
      const flagged = new Set(flaggedIds(doc));
      const retag = (list: readonly PlanClaim[], top: boolean): PlanClaim[] => list.map((claim) => {
        const accepted = kindsLinksAccept(doc, claim, top);
        expect(accepted.length, `seed ${seed} claim ${claim.id}`).toBeGreaterThan(0);
        return { ...claim, ...(flagged.has(claim.id) ? { kind: accepted[0] } : {}), ...(claim.children === undefined ? {} : { children: retag(claim.children, false) }) };
      });
      const fixed = { ...doc, claims: retag(doc.claims, true) };
      expect(flaggedIds(fixed), `seed ${seed}`).toEqual([]);
      // PLAN ROWS 1227: a detail row is sent back to be MOVED (structure-claim-not-requirement, asked-place-not-placement), which no kind rule reads: it is not a retag problem, and once the row is out of the claims no kind finding names it.
      const after = pairsOf(planQualityFindings(fixed, { kind: "plan" })).filter((pair) => !before.has(pair) && !/^(?:structure-claim-not-requirement|asked-place-not-placement):/u.test(pair));
      expect(after, `seed ${seed}: a retag raised another finding`).toEqual([]);
    }
  });
});

describe("the tag on the wire, in the reader, in the prompt and in the critic", () => {
  it("the answer tool carries kind and kindReason, and the reader keeps them on the claim", () => {
    const wire = { title: "Add slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], claims: [{ id: "1", text: "Callers can turn text into a slug.", kind: "behaviour", kindReason: "a new function" }], notChanging: ["None"], risks: ["None"], decisions: [] };
    expect(planWireSchema("plan").safeParse(wire).success).toBe(true);
    const read = parsePlanDocument(`\`\`\`agentx-plan\n${JSON.stringify(planFromWire(wire))}\n\`\`\``, { kind: "plan" });
    expect(read.ok && read.plan.claims[0]).toMatchObject({ kind: "behaviour", kindReason: "a new function" });
  });
  // Kills: an unknown or misspelt kind refusing the whole plan (a retry costs money) instead of leaving the row on the word reading.
  it("the reader takes other spellings of a kind, and leaves an unknown one untagged", () => {
    const block = (claim: Record<string, unknown>) => `\`\`\`agentx-plan\n${JSON.stringify({ schemaVersion: 1, title: "t", why: [{ text: "w", author: "a" }], claims: [{ id: "1", text: "x", ...claim }], notChanging: ["None"], risks: ["None"], decisions: [] })}\n\`\`\``;
    const kindOf = (claim: Record<string, unknown>) => { const read = parsePlanDocument(block(claim), { kind: "plan" }); return read.ok ? read.plan.claims[0]!.kind ?? "none" : "refused"; };
    expect(kindOf({ kind: "behavior" })).toBe("behaviour");
    expect(kindOf({ kind: "File_Text" })).toBe("file-text");
    expect(kindOf({ kind: "implementation" })).toBe("none");
    expect(kindOf({ kind: 3 })).toBe("none");
    expect(kindOf({ kind_reason: "why", kind: "keep" })).toBe("keep");
  });
  it("the planner is asked for the kinds, and an older worker's prompt has none of it", () => {
    const prompt = `Plan quality guidance:\n- ${REQUIREMENT_KIND_GUIDANCE}\n- next`;
    expect(asksForRequirementKinds(prompt)).toBe(true);
    expect(withoutRequirementKindsText(prompt)).toBe("Plan quality guidance:\n- next");
    expect(REQUIREMENT_KIND_GUIDANCE).toContain("never makes a claim proven");
  });
  it("the critic reads the kind", () => {
    expect(planCritiquePrompt({ plan: "{}" })).toContain(KIND_RULE);
  });
});
