// Batch B2 (DEEP-CHECK-1215 cluster D): the proof table reads the planner's requirement kind tag (`PlanClaim.kind`) to pick a row's rule. The SAFETY direction: a tag only picks a rule as strict as the word reading or stricter
// (`core/proof/row-kind.ts`): detail, keep and file-text are looser rules and need the words to agree; behaviour is the strict rule and needs only the tag. The property test at the end checks it over random plans: a WRONG tag never
// makes a row Proven, or leaves a row out of its parent's decision, where the word reading would not. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, REQUIREMENT_KINDS, testReviewKey, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../../packages/broker/src/core/proof/proof-section.js";
import { decidingByKind, keepReadingOf, ruleCheckProves, type ProofRow } from "../../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { looserRuleApplies } from "../../../packages/broker/src/core/proof/row-kind.js";
import { kindWarningsOf, wordKindOf } from "../../../packages/broker/src/core/proof/row-kind-words.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-16T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "slugify tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const READER = { id: "proposed-2", label: "README holds the line", command: { cwd: "app", executable: "grep", args: ["-q", "Run the tests with npm test.", "README.md"], timeoutSeconds: 30 } };
const OK = "test/index.test.js::slugify";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const PASS: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const FAIL: TestReviewOutcome = { ran: true, verdict: { checks: answer(false), failsForRightReason: answer(true), real: answer(true) } };

const workflow = (): WorkflowSnapshot => {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE, READER] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);

interface Scenario {
  claims: PlanClaim[];
  /** Requirements whose own test review failed. */
  failed?: readonly string[];
  /** What the plan predicted the test check does on the unchanged code, and what the test proof measured there. */
  expect?: "pass" | "fail";
  /** `mixed`: the check is read per test; the requirement's linked test failed on the unchanged code and another test of the same check passed there (so the check is not "failed on old" as a whole). */
  measured?: "failed_on_old" | "passed_on_old" | "mixed";
  /** Requirements the test check proves (default: all) and the ones the README reader proves (default: none). */
  testProves?: readonly string[];
  readerProves?: readonly string[];
}

/** The proof table's rows for a scenario, through the same path the pull request and the card read (`proofParts`). */
function rows(scenario: Scenario): ProofRow[] {
  const ids = flat(scenario.claims).map((claim) => claim.id);
  const expect = scenario.expect ?? "fail";
  const measured = scenario.measured ?? "failed_on_old";
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims: scenario.claims,
    checks: { proposed: [SUITE, READER], proves: { "proposed-1": [...(scenario.testProves ?? ids)], "proposed-2": [...(scenario.readerProves ?? [])] }, expectOnBase: { "proposed-1": expect, "proposed-2": "fail" } },
    provesTests: Object.fromEntries(ids.map((id) => [id, [OK]])),
  };
  const patched = [{ path: "test/index.test.js", status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"slugify\", () => { assert.equal(slugify(\"A b\"), \"a-b\"); });" }];
  const reviews = { [testReviewKey("proposed-1")]: PASS, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), (scenario.failed ?? []).includes(id) ? FAIL : PASS])) };
  const item = measured !== "passed_on_old"
    ? { checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "proves_change", reason: "assertion_failed_on_old" }
    : { checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "does_not_prove", reason: "passed_on_old" };
  const other = { checkId: "readiness:0", label: SUITE.label, granularity: "test", test: "test/index.test.js::greet", verdict: "does_not_prove", reason: "passed_on_old" };
  const items = measured === "mixed" ? [{ ...item, verdict: "proves_change", reason: "assertion_failed_on_old" }, other] : [item];
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": measured === "passed_on_old" ? "passed" : "failed", "proposed-2": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [...items, { checkId: "readiness:1", label: READER.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/index.js", added: 6, removed: 1 }, { repository: "app", path: "test/index.test.js", added: 9, removed: 0 }, { repository: "app", path: "README.md", added: 1, removed: 0 }], complete: true };
  return proofParts(workflow(), proof, files)!.table.rows;
}

const resultOf = (built: readonly ProofRow[], id: string) => built.find((row) => row.claimId === id)?.result;
const tagged = (claims: readonly PlanClaim[], kinds: Readonly<Record<string, RequirementKind | undefined>>): PlanClaim[] =>
  claims.map((claim) => ({ ...claim, ...(kinds[claim.id] === undefined ? {} : { kind: kinds[claim.id] }), ...(claim.children === undefined ? {} : { children: tagged(claim.children, kinds) }) }));

// W1 (fx-node-small#21): 1.3 says where the function is defined (a detail by the words).
const W1: PlanClaim[] = [
  { id: "1", text: "Callers can turn text into a lowercase, hyphen-separated slug by importing slugify from the package.", children: [
    { id: "1.1", text: "Runs of characters that are not letters or digits become a single hyphen." },
    { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    { id: "1.3", text: "slugify is defined in src/index.js and exported next to greet." },
  ] },
];

describe("the proof table reads the kind tag (Batch B2)", () => {
  it("looserRuleApplies: no tag is the words alone; a tag needs the words for a looser rule; another tag never gets it", () => {
    expect(looserRuleApplies({}, "detail", true)).toBe(true);
    expect(looserRuleApplies({}, "detail", false)).toBe(false);
    expect(looserRuleApplies({ kind: "detail" }, "detail", true)).toBe(true);
    // Kills: a detail tag alone leaving a part out (the tag would lower the parent's bar).
    expect(looserRuleApplies({ kind: "detail" }, "detail", false)).toBe(false);
    // Kills: the words still granting a looser rule to a row the planner tagged behaviour.
    for (const kind of ["behaviour", "keep", "file-text"] as const) expect(looserRuleApplies({ kind }, "detail", true), kind).toBe(false);
  });

  // Kills: the tag ignored (the words' detail reading kept for a row tagged behaviour).
  it("W1 with 1.3 tagged behaviour: the failing 1.3 decides the parent, which is no longer Proven", () => {
    const untaggedRows = rows({ claims: W1, failed: ["1.3"] });
    expect(resultOf(untaggedRows, "1")).toBe("proven");
    const built = rows({ claims: tagged(W1, { "1": "behaviour", "1.1": "behaviour", "1.2": "behaviour", "1.3": "behaviour" }), failed: ["1.3"] });
    expect(resultOf(built, "1")).not.toBe("proven");
    expect(built.find((row) => row.claimId === "1.3")?.implementationDetail).toBeUndefined();
  });

  it("W1 with 1.3 tagged detail (the words agree): left out as before, with the flag on its own row", () => {
    const built = rows({ claims: tagged(W1, { "1": "behaviour", "1.1": "behaviour", "1.2": "behaviour", "1.3": "detail" }), failed: ["1.3"] });
    expect(resultOf(built, "1")).toBe("proven");
    expect(built.find((row) => row.claimId === "1.3")?.implementationDetail).toBe(true);
  });

  // Kills: a detail tag alone hiding behaviour (the words name no code structure: "become a single hyphen" is behaviour).
  it("a behaviour leaf WRONGLY tagged detail still decides its parent", () => {
    const built = rows({ claims: tagged(W1, { "1.1": "detail" }), failed: ["1.1"] });
    expect(resultOf(built, "1")).not.toBe("proven");
    expect(built.find((row) => row.claimId === "1.1")?.implementationDetail).toBeUndefined();
  });

  // Kills: a detail part whose own test FAILED being left out (a detail never hides a failure).
  it("a detail whose check failed still fails its parent", () => {
    const claims = tagged(W1, { "1.3": "detail" });
    const plan = rows({ claims, testProves: ["1", "1.1", "1.2"], readerProves: ["1.3"] });
    expect(resultOf(plan, "1.3")).not.toBe("failed");
    // The decision helper itself: a failed part decides whatever its kind (`leftOutNotProven` never takes a failed part; the caller reads failures from every part).
    const parts = [{ child: claims[0]!.children![0]!, result: "proven" as const }, { child: claims[0]!.children![2]!, result: "failed" as const }];
    const deciding = decidingByKind(parts, (claim) => claim.kind === "detail", () => true, false);
    expect(deciding.map((part) => part.child.id)).toEqual(["1.1", "1.3"]);
  });

  // Kills: a part tagged behaviour beside word details turning the words' "every part decides" into leaving the other parts out (the parent would then be Proven on one part).
  it("decidingByKind leaves a part out only when the tags and the words both do", () => {
    const a: PlanClaim = { id: "1.1", text: "price() delegates to private helpers for tax and discount.", kind: "behaviour" };
    const b: PlanClaim = { id: "1.2", text: "The module declares its public names in __all__.", kind: "detail" };
    const parts = [{ child: a }, { child: b }];
    const words = (): boolean => true;
    const tags = (claim: PlanClaim): boolean => looserRuleApplies(claim, "detail", words());
    // By the words both are details, so with no proof of the parent's own both decide; the tags alone would leave b out.
    expect(decidingByKind(parts, tags, words, false).map((part) => part.child.id)).toEqual(["1.1", "1.2"]);
  });
});

describe("keep reading with tags", () => {
  const plan = (kind: RequirementKind | undefined, text: string, expect: "pass" | "fail"): PlanDocument => ({
    claims: [{ id: "1", text, ...(kind === undefined ? {} : { kind }) }], notChanging: [],
    checks: { proposed: [SUITE], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": expect } },
  }) as unknown as PlanDocument;
  const proves = { "proposed-1": ["1"] };

  it("a keep tag with a pass prediction is one to keep; behaviour, detail and file-text tags never are (the W1/X3 shape is fixed by the tag)", () => {
    expect(keepReadingOf(plan("keep", "slugify output stays the same for existing callers", "pass"), proves, "1").keeps).toBe(true);
    // P3 (owner D3, C3d): the keep tag alone picks the keep reading the reviewer is told, whatever the words ("now"); a Proven of it stands only where the reviewer reads the row as keep too (row-kind-confirmed-1216.test.ts).
    expect(keepReadingOf(plan("keep", "Callers now get a slug for new titles", "pass"), proves, "1").keeps).toBe(true);
    // Kills: a "passes today" prediction alone reading as keep for a row tagged behaviour (W1, W4, X3: new behaviour with a name filter that matched nothing).
    for (const kind of ["behaviour", "detail", "file-text"] as const) expect(keepReadingOf(plan(kind, "Callers can turn text into a slug", "pass"), proves, "1").keeps, kind).toBe(false);
  });

  // Kills: a behaviour tag escaping the keep rule where the words say behaviour stays the same and the test FAILED on the unchanged code (combined review 1215 false Proven: its behaviour changed, never read as new and shown).
  it("measured failing on the unchanged code: either reading as one to keep holds it (the stricter rule), whatever the tag", () => {
    const failed = new Set(["proposed-1"]);
    expect(keepReadingOf(plan("behaviour", "The behaviour of truncate callers is unchanged.", "pass"), proves, "1", new Set(), failed).keeps).toBe(true);
    expect(keepReadingOf(plan("keep", "Callers can turn text into a slug.", "pass"), proves, "1", new Set(), failed).keeps).toBe(true);
    // Neither says keep: new behaviour, read as any other (failed before, passes now, then the review).
    expect(keepReadingOf(plan("behaviour", "Callers can turn text into a slug.", "pass"), proves, "1", new Set(), failed).keeps).toBe(false);
  });

  // Review 1216 (false Proven): the requirement's own linked test FAILED on the unchanged code while another test of the same check passed there, so the check is not "failed on old" as a whole (`failedOnOldChecksOf`). The words
  // read the row as one to keep (a pass prediction, "unchanged"), and a keep row is never proven by a test that failed on the old code; a behaviour tag must not lift that.
  it("measured failing per test (a mixed check): a behaviour tag never escapes the words' keep rule", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "The behaviour of word_count is unchanged." }];
    expect(resultOf(rows({ claims, expect: "pass", measured: "mixed" }), "1")).not.toBe("proven");
    for (const kind of REQUIREMENT_KINDS) expect(resultOf(rows({ claims: tagged(claims, { "1": kind }), expect: "pass", measured: "mixed" }), "1"), kind).not.toBe("proven");
  });

  // Kills: the tag turning a "fail" prediction into a keep (the word reading's prediction-wrong path is not taken for a tagged row).
  it("a keep tag with a fail prediction is not one to keep, even when measured passing", () => {
    expect(keepReadingOf(plan("keep", "The behaviour of truncate callers is unchanged.", "fail"), proves, "1", new Set(["proposed-1"]), new Set())).toEqual({ keeps: false, predictionWrong: false });
  });

  // Kills: the tag overruling the words that ask for something new without the reviewer's confirmation (the fail-safe demotion now sits in ruleVerdictsOf, P3).
  it("a keep tag on a row that asks for something new is not Proven by a pass before and after unless the reviewer confirms keep", () => {
    expect(keepReadingOf(plan("keep", "The API is unchanged but adds a total field.", "pass"), proves, "1").keeps).toBe(true);
    const claims: PlanClaim[] = [{ id: "1", text: "The API is unchanged but adds a total field.", kind: "keep" }];
    expect(resultOf(rows({ claims, expect: "pass", measured: "passed_on_old" }), "1")).not.toBe("proven");
  });
});

describe("file-text reading with tags", () => {
  const README: PlanClaim[] = [{ id: "1", text: "A comment 'Run the tests with npm test.' is at the top of README.md" }];
  it("a file-text row (tag and words agree) is proven by the passing reader of its file only with a text review (D4); untagged by the reader alone", () => {
    expect(resultOf(rows({ claims: tagged(README, { "1": "file-text" }), testProves: [], readerProves: ["1"] }), "1")).not.toBe("proven");
    expect(resultOf(rows({ claims: README, testProves: [], readerProves: ["1"] }), "1")).toBe("proven");
  });
  // Kills: the words still granting the reading rule to a row the planner tagged behaviour.
  it("the same row tagged behaviour is never proven by reading", () => {
    expect(resultOf(rows({ claims: tagged(README, { "1": "behaviour" }), testProves: [], readerProves: ["1"] }), "1")).not.toBe("proven");
  });
  // Kills: a file-text tag alone granting the reading rule to behaviour ("users can sign in" read from a file).
  it("a behaviour row WRONGLY tagged file-text is never proven by reading", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Users can sign in with their email address.", kind: "file-text" }];
    expect(resultOf(rows({ claims, testProves: [], readerProves: ["1"] }), "1")).not.toBe("proven");
  });
});

describe("suite runs: the tag never moves a run of the test suite in or out of a row's evidence", () => {
  // Review 1216: a file-text tag on a row whose words say behaviour took the parent's suite run out of its evidence, so a FAILED run no longer failed it (and, in a docs-only change, a reader alone then proved it).
  it("a row tagged file-text whose words do not name a file's text still inherits its parent's suite run", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Install works.", children: [{ id: "1.1", text: "The install guide tells users to run npm ci.", kind: "file-text" }, { id: "1.2", text: "A comment 'Run the tests with npm test.' is at the top of README.md", kind: "behaviour" }] }];
    const plan = { claims, notChanging: [], checks: { proposed: [SUITE], proves: { "proposed-1": ["1"] } } } as unknown as PlanDocument;
    const untagged = { ...plan, claims: [{ ...claims[0]!, children: claims[0]!.children!.map((child) => ({ id: child.id, text: child.text })) }] } as PlanDocument;
    const suite = { checks: new Map([["proposed-1", "app"]]) };
    expect(ruleCheckProves(plan, suite)["proposed-1"]).toEqual(ruleCheckProves(untagged, suite)["proposed-1"]);
    expect(ruleCheckProves(plan, suite)["proposed-1"]).toContain("1.1");
  });
});

describe("consistency warning: words that contradict a tag are reported, not acted on", () => {
  it("wordKindOf folds the classifiers; kindWarningsOf lists only tagged rows whose words differ", () => {
    const plan = { claims: tagged(W1, { "1": "behaviour", "1.1": "behaviour", "1.3": "behaviour" }), notChanging: [] } as unknown as PlanDocument;
    expect(wordKindOf(plan, W1[0]!.children![2]!, false)).toBe("detail");
    expect(kindWarningsOf(plan, false)).toEqual([{ claimId: "1.3", tag: "behaviour", words: "detail" }]);
    expect(kindWarningsOf({ claims: W1, notChanging: [] } as unknown as PlanDocument, false)).toEqual([]);
  });
});

// ---- The property: a wrong tag never produces Proven (or a left-out part) where the word reading would not.

/** A small seeded generator, so a failure names its seed and reproduces. */
function generator(seed: number): { next: () => number; pick: <T>(items: readonly T[]) => T; chance: (p: number) => boolean } {
  let state = seed >>> 0;
  const next = (): number => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
  return { next, pick: (items) => items[Math.floor(next() * items.length)]!, chance: (p) => next() < p };
}

/** Requirement wordings of every kind the classifiers know, from beta plans (W1, R3, X1, X3, S3, D1, the corpus). */
const WORDINGS = [
  "Callers can turn text into a lowercase, hyphen-separated slug.",
  "Runs of characters that are not letters or digits become a single hyphen.",
  "slugify is defined in src/index.js and exported next to greet.",
  "Replace the `||` chain in the reduce step of slugify.js with undefined checks.",
  "The method is added to the Strings class after reverse.",
  "price() delegates to private helpers for tax and discount.",
  "The behaviour of word_count is unchanged.",
  "Existing /brands endpoints continue to behave exactly as before.",
  "A text of at most max_chars characters comes back unchanged.",
  "The API is unchanged but adds a total field.",
  "A comment 'Run the tests with npm test.' is at the top of README.md",
  "README.md ends with the line 'Run the tests with npm test.'",
  "A member is refused when calling the export directly.",
  "GET /health returns 200 with JSON { status: 'ok' }.",
  "Tests are added to the existing test class.",
  "The constant MAX_RETRIES is set to 5 in src/config.ts.",
];

function randomTree(random: ReturnType<typeof generator>): PlanClaim[] {
  const tops = 1 + Math.floor(random.next() * 2);
  return Array.from({ length: tops }, (_, top) => {
    const id = String(top + 1);
    const children = random.chance(0.75) ? Array.from({ length: 1 + Math.floor(random.next() * 3) }, (_, index) => {
      const childId = `${id}.${index + 1}`;
      const grand = random.chance(0.25) ? [{ id: `${childId}.1`, text: random.pick(WORDINGS) }] : undefined;
      return { id: childId, text: random.pick(WORDINGS), ...(grand === undefined ? {} : { children: grand }) };
    }) : undefined;
    return { id, text: random.pick(WORDINGS), ...(children === undefined ? {} : { children }) };
  });
}

describe("property: a wrong tag never makes a row Proven, or not deciding, where the word reading would not", () => {
  const ROUNDS = 600;
  it(`holds over ${ROUNDS} random plans, tags, reviews, predictions and measurements`, () => {
    let compared = 0;
    let tagChanged = 0;
    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const random = generator(seed);
      const claims = randomTree(random);
      const ids = flat(claims).map((claim) => claim.id);
      const base: Scenario = {
        claims,
        failed: ids.filter(() => random.chance(0.3)),
        expect: random.pick(["pass", "fail"] as const),
        measured: random.pick(["failed_on_old", "passed_on_old", "mixed"] as const),
        testProves: ids.filter(() => random.chance(0.8)),
        readerProves: ids.filter(() => random.chance(0.25)),
      };
      // Any tag on any row, including no tag: most are wrong for the words.
      const kinds = Object.fromEntries(ids.map((id) => [id, random.chance(0.15) ? undefined : random.pick(REQUIREMENT_KINDS)]));
      const words = rows(base);
      const withTags = rows({ ...base, claims: tagged(claims, kinds) });
      for (const row of withTags) {
        const old = words.find((entry) => entry.claimId === row.claimId)!;
        compared += 1;
        if (row.result !== old.result || row.implementationDetail !== old.implementationDetail) tagChanged += 1;
        // False Proven: the tagged row is Proven only where the words already read it Proven.
        if (row.result === "proven") expect(old.result, `seed ${seed} row ${row.claimId}: tag ${String(kinds[row.claimId])}`).toBe("proven");
        // False Ready: a row that does not hold Ready (Proven, or a detail left out of its parent) never holds it less than by the words.
        if (row.result === "proven" || row.implementationDetail === true) expect(old.result === "proven" || old.implementationDetail === true, `seed ${seed} row ${row.claimId}`).toBe(true);
      }
    }
    expect(compared).toBeGreaterThan(ROUNDS * 2);
    // The tags did change readings (the property is not empty): stricter rules picked on their own.
    expect(tagChanged).toBeGreaterThan(0);
  }, 120_000);
});
