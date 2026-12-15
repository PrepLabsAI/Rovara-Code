// Owner rule 12-14 (RERUN-cells W1, R3): a failed IMPLEMENTATION-DETAIL requirement (a leaf that says how the code is written, by the plan check's own classifier `namesCodeStructure`) no longer keeps its PARENT behaviour
// requirement from Proven. It still reads Not proven on its own row, with the note "implementation detail: does not decide the parent". A parent is still only Proven on its own proof and its behaviour parts: one whose parts are
// all implementation details keeps them all unless the rule proved the parent itself. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, proofNote, testReviewKey, testReviewKeyForRequirement, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { decidingParts, describesPlacementOrStyle, heldByPartWords, isImplementationDetail, leftOutNotProven } from "../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-14T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "slugify tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const OK = "test/index.test.js::slugify";
const OLD = "test/index.test.js::an old test nobody changed";
const NOTE = "implementation detail: does not decide the parent";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const PASS: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const FAIL: TestReviewOutcome = { ran: true, verdict: { checks: answer(false), failsForRightReason: answer(true), real: answer(true) } };

const workflow = (): WorkflowSnapshot => {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);

/** The table rows for a claim tree whose every requirement is linked to the one test check; `failed` lists the requirements whose own test review failed; `links` overrides a requirement's linked test. */
const rows = (claims: PlanClaim[], failed: string[], options: { links?: Record<string, string[]>; proves?: string[]; reviews?: Record<string, TestReviewOutcome> } = {}) => {
  const ids = flat(claims).map((claim) => claim.id);
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Slugify", why: [{ text: "Callers need slugs.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: [SUITE], proves: { "proposed-1": options.proves ?? ids }, expectOnBase: { "proposed-1": "fail" } },
    provesTests: { ...Object.fromEntries(ids.map((id) => [id, [OK]])), ...options.links },
  };
  const patched = [{ path: "test/index.test.js", status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"slugify\", () => { assert.equal(slugify(\"A b\"), \"a-b\"); });" }];
  const reviews = { [testReviewKey("proposed-1")]: PASS, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), options.reviews?.[id] ?? (failed.includes(id) ? FAIL : PASS)])) };
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "test", test: OK, verdict: "proves_change", reason: "assertion_failed_on_old" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "src/index.js", added: 6, removed: 1 }, { repository: "app", path: "test/index.test.js", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow(), proof, files)!.table.rows;
};
const results = (built: ReturnType<typeof rows>) => built.map((row) => [row.claimId, row.result]);
const notesOf = (built: ReturnType<typeof rows>, id: string) => built.find((row) => row.claimId === id)?.notes ?? [];

// W1 (fx-node-small#21): rows 1, 1.1, 1.2 behaviour; 1.3 says where the function is defined.
const W1: PlanClaim[] = [
  { id: "1", text: "Callers can turn text into a lowercase, hyphen-separated slug by importing slugify from the package.", children: [
    { id: "1.1", text: "Runs of characters that are not letters or digits become a single hyphen." },
    { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    { id: "1.3", text: "slugify is defined in src/index.js and exported next to greet." },
  ] },
];
// R3 (fx-rp-slugify-charmap#5): 1 > 1.1 behaviour > 1.1.1 says how the reduce step is written.
const R3: PlanClaim[] = [
  { id: "1", text: "A character mapped to an empty string is removed from the slug, with or without the remove option.", children: [
    { id: "1.1", text: "The lookup takes the locale or character-map entry when it is defined, even if it is empty.", children: [
      { id: "1.1.1", text: "Replace the `||` chain in the reduce step of slugify.js with undefined checks." },
    ] },
  ] },
];

describe("an implementation-detail part does not decide its parent", () => {
  // Kills: the parent still rolled up from every part (`notBetterThanPartsOf(underRule, childResults)`), or the detail row losing its own Not proven.
  it("W1: the behaviour parts proven and the detail leaf failing review, the parent is Proven; the leaf reads Not proven with the note", () => {
    const built = rows(W1, ["1.3"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"], ["1.3", "passed"]]);
    const leaf = built.find((row) => row.claimId === "1.3")!;
    expect(leaf.ruleVerdict?.reason).toBe("review_failed");
    expect(leaf.notes).toContain(NOTE);
    expect(proofNote("implementation_detail")).toBe(NOTE);
    // The parent shows its own verdict, never the leaf's reason.
    expect(built[0]!.ruleVerdict?.result).toBe("proven");
    for (const id of ["1", "1.1", "1.2"]) expect(notesOf(built, id)).not.toContain(NOTE);
  });

  // Kills: a deeper detail leaf still sinking its grandparent through the middle row, or the umbrella reading (`verdictFromParts`) taking a detail part.
  it("R3: a detail leaf two levels down fails review, the behaviour rows 1 and 1.1 stay Proven", () => {
    const built = rows(R3, ["1.1.1"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.1.1", "passed"]]);
    expect(notesOf(built, "1.1.1")).toContain(NOTE);
  });

  // Kills: a parent whose test did not change (an umbrella) reading Proven from its behaviour part while the detail part is left in, or taking the detail part's reading.
  it("an umbrella reads from its behaviour parts only", () => {
    const built = rows(R3, ["1.1.1"], { links: { "1": [OLD] } });
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.1.1", "passed"]]);
  });

  // Kills: the umbrella reading (`verdictFromParts`) taking the detail part: the umbrella's own test did not change, so it reads from its parts, and only the behaviour ones.
  it("W1 as an umbrella (its own test did not change): the detail part does not decide it", () => {
    const built = rows(W1, ["1.3"], { links: { "1": [OLD] } });
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"], ["1.3", "passed"]]);
    expect(built[0]!.ruleVerdict?.result).toBe("proven");
  });

  // Kills: an umbrella with only detail parts treated as proved by itself: it reads them all (here every part is proven, so it is Proven with the parts' reading).
  it("an umbrella whose parts are all details reads them all", () => {
    const claims: PlanClaim[] = [{ id: "1", text: W1[0]!.text, children: [{ id: "1.1", text: "price() delegates to private helpers for tax and discount." }, { id: "1.2", text: "The module declares its public names in __all__." }] }];
    const proven = rows(claims, [], { links: { "1": [OLD] } });
    expect(proven[0]!.result).toBe("proven");
    expect(proven[0]!.ruleVerdict?.result).toBe("proven");
    const held = rows(claims, ["1.2"], { links: { "1": [OLD] } });
    expect(held[0]!.result).toBe("passed");
    expect(notesOf(held, "1.2")).not.toContain(NOTE);
  });

  // Kills: a parent held back by a behaviour part saying the detail part's reason (the detail part listed first, both not proven for different reasons).
  it("a parent held back by a behaviour part says that part's reason, never the detail part's", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Callers can import slugify from the package.", children: [
      { id: "1.1", text: "slugify is defined in src/index.js and exported next to greet." },
      { id: "1.2", text: "Hyphens at the start and end of the result are removed." },
    ] }];
    const wrongReason: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(false), real: answer(true) } };
    const built = rows(claims, ["1.1"], { reviews: { "1.2": wrongReason } });
    expect(built[0]!.result).toBe("passed");
    // Issue 8c (12-14): the part's own words, with the part named.
    expect(built[0]!.ruleVerdict?.words).toBe(heldByPartWords("1.2", built.find((row) => row.claimId === "1.2")!.ruleVerdict!.words));
    expect(built[0]!.ruleVerdict?.words).not.toBe(built.find((row) => row.claimId === "1.1")!.ruleVerdict?.words);
  });

  // Kills: a behaviour part dropped along with the detail one: a failing behaviour part still keeps the parent from Proven.
  it("a behaviour part that fails review still holds the parent back, whatever the detail part reads", () => {
    const built = rows(W1, ["1.1", "1.3"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "passed"], ["1.2", "proven"], ["1.3", "passed"]]);
    expect(built[0]!.ruleVerdict?.reason).toBe("review_failed");
  });

  // Kills: a classifier wider than `namesCodeStructure`: behaviour that names a function is still a part that decides.
  it("a behaviour leaf that names a function (\"parse_duration('1h') returns 3600\") is still counted", () => {
    const claims: PlanClaim[] = [{ id: "1", text: "Durations are read in seconds.", children: [
      { id: "1.1", text: "parse_duration('1h') returns 3600" },
      { id: "1.2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1" },
    ] }];
    const built = rows(claims, ["1.1"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "passed"], ["1.2", "proven"]]);
    expect(notesOf(built, "1.1")).not.toContain(NOTE);
  });

  // Kills: the note written on every detail row: a proven one carries none.
  it("the note is only on a detail row that is not proven; a proven one carries none", () => {
    expect(notesOf(rows(W1, []), "1.3")).not.toContain(NOTE);
  });
});

describe("False Proven stays 0: a parent needs its own proof", () => {
  const ONLY_DETAIL: PlanClaim[] = [{ id: "1", text: "The price code is tidier.", children: [
    { id: "1.1", text: "price() delegates to private helpers for tax and discount." },
    { id: "1.2", text: "The module declares its public names in __all__." },
  ] }];

  // Kills: `decidingParts` returning the (empty) behaviour list when the parent has no proof of its own: the parent would read Proven on nothing.
  it("a parent whose parts are all details, with no proof of its own, is not Proven when one part fails", () => {
    const built = rows(ONLY_DETAIL, ["1", "1.2"]);
    expect(results(built)).toEqual([["1", "passed"], ["1.1", "proven"], ["1.2", "passed"]]);
    expect(notesOf(built, "1.2")).not.toContain(NOTE);
  });

  // Kills: the same, where no check names the parent at all (its only evidence is its parts' check): it stays not proven.
  it("a parent no check names, with only detail parts and one failing, is not Proven", () => {
    const built = rows(ONLY_DETAIL, ["1.2"], { proves: ["1.1", "1.2"], links: { "1": [] } });
    expect(built.find((row) => row.claimId === "1")!.result).not.toBe("proven");
    expect(notesOf(built, "1.2")).not.toContain(NOTE);
  });

  // Kills: `ownProven` ignored the other way (all-detail parts always kept): a parent the rule proved itself is decided by its own proof.
  it("a parent with only detail parts that the rule proved itself is Proven, and the failing detail row says it does not decide it", () => {
    const built = rows(ONLY_DETAIL, ["1.2"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "passed"]]);
    expect(notesOf(built, "1.2")).toContain(NOTE);
  });

  // Kills: a parent made Proven by its behaviour parts when its OWN review failed: the parent's own reading still decides.
  it("the parent's own failed review keeps it Not proven even with every behaviour part proven", () => {
    const built = rows(W1, ["1", "1.3"]);
    expect(built[0]!.result).toBe("passed");
    expect(built[0]!.ruleVerdict?.reason).toBe("review_failed");
  });
});

describe("False Proven stays 0: behaviour that names a file or a code word still decides its parent", () => {
  const BEHAVIOUR_LEAVES = [
    "src/app.js serves GET /health returning ok",
    "The CLI uses `--json` to print the result as JSON.",
    "The charmap maps `ü` to `ue` in the slug.",
    "Requests using an expired `Authorization` header get 401.",
    "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1",
  ];
  // Kills: the observable-behaviour exclusion dropped (each of these matches `namesCodeStructure`).
  it.each(BEHAVIOUR_LEAVES)("%s: failing its review keeps the parent, and an umbrella, from Proven", (text) => {
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    expect(rows(claims, ["1.2"])[0]!.result).not.toBe("proven");
    expect(rows(claims, ["1.2"], { links: { "1": [OLD] } })[0]!.result).not.toBe("proven");
    expect(rows(claims, [], { proves: ["1.1"], links: { "1": [], "1.2": [] } })[0]!.result).not.toBe("proven");
  });
});

describe("isImplementationDetail and decidingParts", () => {
  const leaf = (text: string): PlanClaim => ({ id: "x", text });
  // Kills: the classifier applied to a parent, a file-text requirement, a process requirement, or in a docs-only change.
  it("only a leaf about code structure, outside a docs-only change, not about a file's text or a process", () => {
    expect(isImplementationDetail(leaf("slugify is defined in src/index.js and exported next to greet."), false)).toBe(true);
    expect(isImplementationDetail(leaf("slugify is defined in src/index.js and exported next to greet."), true)).toBe(false);
    expect(isImplementationDetail({ ...leaf("slugify is defined in src/index.js."), children: [leaf("It lowercases.")] }, false)).toBe(false);
    expect(isImplementationDetail(leaf("The docstring in app/durations.py explains the units."), false)).toBe(false);
    expect(isImplementationDetail(leaf("parse_duration('1h') returns 3600"), false)).toBe(false);
  });

  // Kills: each branch of the selection.
  it("keeps every part unless one is a detail; all details only with the parent's own proof", () => {
    const detail = { child: leaf("price() delegates to private helpers.") };
    const behaviour = { child: leaf("Totals include tax.") };
    const isDetail = (claim: PlanClaim) => isImplementationDetail(claim, false);
    expect(decidingParts([behaviour, detail], isDetail, false)).toEqual([behaviour]);
    expect(decidingParts([behaviour], isDetail, false)).toEqual([behaviour]);
    expect(decidingParts([detail], isDetail, false)).toEqual([detail]);
    expect(decidingParts([detail], isDetail, true)).toEqual([]);
  });

  // Kills: the note on a left-out part that is proven, or one that FAILED (a failure still fails the parent: it decides it).
  it("only a left-out part that is not proven and did not fail is marked", () => {
    const part = (result: "proven" | "passed" | "failed" | "not_tested" | "partly_tested") => ({ child: leaf(result), result });
    const parts = [part("proven"), part("passed"), part("failed"), part("not_tested"), part("partly_tested")];
    expect(leftOutNotProven(parts, []).map((entry) => entry.result)).toEqual(["passed", "not_tested", "partly_tested"]);
    expect(leftOutNotProven(parts, parts)).toEqual([]);
  });
});

// N1b (PROVEN-RATE-ANALYSIS-1214): placement, style and test-tidiness wordings that name no file and no code word, from the real plans of R3, X1, X7 and W4.
describe("N1b: placement, style and test-tidiness leaves are implementation details", () => {
  const DETAIL_WORDINGS = [
    "The test clears the module cache and re-requires the module after extend(), as the existing extend tests do, so 'ъ' keeps its other mappings in other tests.", // R3 1.2.2
    "The method is added to the Strings class after reverse.", // X1 1.4
    "Tests are added to the existing test class.", // X1 2.1
    "A new EchoControllerTest uses MockMvc in the same style as GreetingControllerTest.", // X7 3.1
    "EchoControllerTest uses standalone MockMvc like GreetingControllerTest.", // X7 (fx-spring-boot#3) 3.1
    "Tests use seeded orders 1001 (2999 cents, two items), 1003 (empty) and unknown 9999, in the existing request style.", // W4 3.1's wording
    "The isPalindrome method sits after reverse.",
    "Test methods testHoursOnly and testMinutesOnly are added.",
    "The tests reset the mocks after each case.",
  ];
  // Kills: any one wording dropped from `describesPlacementOrStyle`.
  it.each(DETAIL_WORDINGS)("%s: a detail leaf", (text) => {
    expect(describesPlacementOrStyle(text)).toBe(true);
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(true);
    // The leaf guards still hold: never a parent, never in a docs-only change.
    expect(isImplementationDetail({ id: "x", text, children: [{ id: "y", text: "Totals include tax." }] }, false)).toBe(false);
    expect(isImplementationDetail({ id: "x", text }, true)).toBe(false);
  });

  // Kills: the wider classifier not reaching the roll-up: X1's 1.4 and 2.1 failing review no longer hold 1 and 2.
  it("X1: the placement leaves 1.4 and 2.1 fail review, the behaviour parents 1 and 2 stay Proven", () => {
    const X1: PlanClaim[] = [
      { id: "1", text: "A caller can test whether a text is a palindrome, ignoring case, punctuation and spaces.", children: [
        { id: "1.1", text: "A phrase such as \"A man, a plan, a canal: Panama\" is a palindrome; a non-palindrome is not." },
        { id: "1.4", text: "The method is added to the Strings class after reverse." },
      ] },
      { id: "2", text: "JUnit tests cover the palindrome cases and run with the existing Gradle tests.", children: [{ id: "2.1", text: "Tests are added to the existing test class." }] },
    ];
    const built = rows(X1, ["1.4", "2.1"]);
    expect(results(built)).toEqual([["1", "proven"], ["1.1", "proven"], ["1.4", "passed"], ["2", "proven"], ["2.1", "passed"]]);
    expect(notesOf(built, "1.4")).toContain(NOTE);
    expect(notesOf(built, "2.1")).toContain(NOTE);
  });

  // Kills: the same for a deeper test-tidiness leaf (R3 #6): 1.2.2 failing review no longer holds 1.2 and 1.
  it("R3: the test-tidiness leaf 1.2.2 fails review, 1.2 and 1 stay Proven", () => {
    const R3b: PlanClaim[] = [{ id: "1", text: "A character mapped to an empty string is removed from the slug, with or without the remove option.", children: [
      { id: "1.2", text: "A new test covers the empty replacement in the default call and with a custom remove option.", children: [
        { id: "1.2.1", text: "The test in test/slugify.js calls slugify.extend({'ъ': ''}), then checks the default call and a call with remove: /[*+~]/g, both giving 'ya'." },
        { id: "1.2.2", text: DETAIL_WORDINGS[0]! },
      ] },
    ] }];
    const built = rows(R3b, ["1.2.2"]);
    expect(built.find((row) => row.claimId === "1")!.result).toBe("proven");
    expect(built.find((row) => row.claimId === "1.2")!.result).toBe("proven");
    expect(notesOf(built, "1.2.2")).toContain(NOTE);
  });

  // Kills: a parent made Proven on nothing: X7's 3 has only the style leaf, so without its own proof it keeps it (and a failing one holds it).
  it("X7: 3's only part is the style leaf; 3 is decided by its own proof, never Proven on nothing", () => {
    const X7: PlanClaim[] = [{ id: "3", text: "Automated tests cover the 200 answer, the empty text case and the missing parameter 400.", children: [{ id: "3.1", text: DETAIL_WORDINGS[3]! }] }];
    expect(rows(X7, ["3.1"])[0]!.result).toBe("proven");
    expect(rows(X7, ["3", "3.1"])[0]!.result).not.toBe("proven");
    expect(rows(X7, ["3.1"], { proves: ["3.1"], links: { "3": [] } })[0]!.result).not.toBe("proven");
  });
});

describe("False Proven stays 0: behaviour with placement, style or order words still decides its parent", () => {
  const BEHAVIOUR_WITH_ORDER_WORDS = [
    "The list is shown in date order.",
    "Errors appear after the field.",
    "Errors appear after submit.",
    "The new export page uses the same style as the import page.",
    "A new SettingsPage is written like the existing ProfilePage.",
    "The item is added to the cart after checkout.",
    "Users are added to the class after enrolment.",
    "Tests run in alphabetical order after the build.",
    "The handler returns results in date order after sorting.",
    "The method rejects input after the limit.",
    "The controller logs the request after the answer goes out.",
    "The module is loaded after startup.",
    "The CSV export keeps the same column order as the old export.",
    // Integration review 1214c (with #2206 N4): a requirement to keep behaviour that names a file or a code name is behaviour, never a detail.
    "The parseDuration function in src/duration.ts keeps working as before.",
    "Existing behaviour of src/app.js is unchanged.",
    "The `slugify` helper is unchanged in src/slug.ts.",
    "src/utils.ts still uses the same `UNITS` table as before.",
    "Sessions expire after inactivity.",
    "The test page is added to the menu after Settings.",
    "A new EchoController returns the text and its length, written like the existing greeting controller.", // X7 1.2: "returns"
    "The route handler sends 404 not_found, in the same style as the existing order route.",
    "Notifications are kept in the order they arrived.",
    "The function sorts the orders by date, newest first.",
    // Merge-gate review (3bc4c01a9): passive and access wordings.
    "An error is shown after the field.",
    "The list is sorted in date order.",
    "Members are placed after admins.",
    "The method is placed after the admin check.",
    "Tests are added to the existing test class and the error is displayed after submit.",
  ];
  // Kills: a wider classifier taking any "after"/"style"/"order" sentence, the code-subject or visible-thing guard dropped, or the behaviour-word exclusion skipped for the new wordings.
  it.each(BEHAVIOUR_WITH_ORDER_WORDS)("%s: not a detail, and failing its review keeps the parent from Proven", (text) => {
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    expect(rows(claims, ["1.2"])[0]!.result).not.toBe("proven");
    expect(rows(claims, ["1.2"], { links: { "1": [OLD] } })[0]!.result).not.toBe("proven");
    expect(notesOf(rows(claims, ["1.2"]), "1.2")).not.toContain(NOTE);
  });

  // Kills: the behaviour-word exclusion applied before (instead of after) the wider classifier: a placement sentence with a behaviour word stays behaviour.
  it("a placement wording that also says what the caller sees, or who may do what, stays behaviour", () => {
    for (const text of [
      "The method is added to the Strings class and returns true for a palindrome.",
      "Tests are added to the existing test class and expect 400.",
      "The method is added to the Session class after the password check.",
      "The helper is moved into the auth module before the token is read.",
      "Tests are added to the existing test class for the admin role.",
      "The method is added to the Orders class after cancel, so members cannot cancel.",
      "A new OrdersControllerTest uses MockMvc in the same style as GreetingControllerTest and validates the input.",
      "The test clears the module cache so requests without credentials are denied.",
    ]) expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    // Wordings the placement reader itself still takes: only the guards on top keep them behaviour.
    for (const text of [
      "The method is added to the Strings class after authorize.",
      "Tests are added to the existing test class for the admin role.",
      "A new OrdersControllerTest uses MockMvc in the same style as GreetingControllerTest and validates the input.",
      "Tests use the 404 fixture like OrdersTest.",
    ]) {
      expect(describesPlacementOrStyle(text)).toBe(true);
      expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    }
  });

  // Q2 review 1214: behaviour said by a code subject beside a placement or style wording. Each one, failing its review, still keeps the parent from Proven.
  // Kills: the product-code wordings matched anywhere in the sentence (not the whole sentence), the order-sensitive guard dropped, the test-behaviour guard dropped, or a test style wording allowed for any verb.
  const BEHAVIOUR_BESIDE_PLACEMENT = [
    "The function writes the file in the same way as exportCsv.",
    "The new ReportExporter writes CSV like CsvExporter.",
    "The ImportJob adds rows like ExportJob.",
    "The handler retries three times like FetchClient.",
    "The controller logs the request id in the same style as UserController.",
    "The SyncWorker is idempotent like ImportWorker.",
    "The CacheModule expires entries after 60 seconds like RedisCache.",
    "The UploadHandler writes the file to disk like DownloadHandler.",
    "A new MetricsCollector records latency like RequestTimer.",
    "The function is written like the existing parseDate and accepts ISO strings.",
    "The class follows the pattern of Repository and caches lookups.",
    "The handler mirrors the existing retry and backs off exponentially.",
    "The method is added to the Strings class and handles null.",
    "The method is added to the Strings class after reverse and caches results.",
    "The function is moved into the utils module and memoises results.",
    "The constant is defined in the config module with a value of 30.",
    "The function is kept in the same file and called twice.",
    "The handler is put in the same module and logs every call.",
    "The handler is added to the router after auth.",
    "The middleware is placed after cors.",
    "The migration is placed after createUsers.",
    "The test clears the cache and checks the counter is 0.",
    "The tests restore the env so PORT defaults to 3000.",
    "Tests are added to the existing test class and pass.",
    "The test resets the state so the second import adds no rows.",
    "The tests reset the cache after each case and the cache expires entries after 60 s.",
    "Test cases that create two orders are added.",
    "The new ImportTest writes the file in the same style as ExportTest.",
    "The ImportTest deletes the rows in the same style as ExportTest.",
  ];
  it.each(BEHAVIOUR_BESIDE_PLACEMENT)("%s: not a detail, and failing its review keeps the parent from Proven", (text) => {
    expect(describesPlacementOrStyle(text)).toBe(false);
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    expect(rows(claims, ["1.2"])[0]!.result).not.toBe("proven");
    expect(notesOf(rows(claims, ["1.2"]), "1.2")).not.toContain(NOTE);
  });

  // Q2 review 1214: a leaf that states a value or quantity says what the code does, even when the plan check's structure reader takes it.
  // Kills: the value guard dropped from `isImplementationDetail`, or any one of its wordings (set to, value of, defaults to, a number, a number word, a bound).
  it.each([
    "The constant is set to 30 in the same style as TIMEOUT.",
    "MAX_RETRIES is 5.",
    "The TIMEOUT constant defaults to 30 s.",
    "The `retry` helper uses `RETRY_DELAY` with a value of 2000.",
    "The `fetchAll` helper uses `PAGE_SIZE` of 100 rows.",
    "The `poll` helper uses `INTERVAL` and waits 2.5 seconds.",
    "The `send` helper uses `MAX_ATTEMPTS` for three attempts.",
    "The `retry` helper uses `BACKOFF` and retries twice.",
    "The `queue` helper uses `CAPACITY` for at most fifty items.",
    "The `upload` helper uses `MAX_SIZE` up to 10 MB.",
    "The `cache` helper uses `TTL` equal to a day.",
  ])("%s: states a value, never a detail, and keeps its parent from Proven", (text) => {
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(false);
    const claims: PlanClaim[] = [{ id: "1", text: "The service answers its callers.", children: [{ id: "1.1", text: "Totals include tax." }, { id: "1.2", text }] }];
    expect(rows(claims, ["1.2"])[0]!.result).not.toBe("proven");
    expect(notesOf(rows(claims, ["1.2"]), "1.2")).not.toContain(NOTE);
  });
  // The same structure wordings with no value stay details.
  it.each([
    "The `retry` helper uses `RETRY_DELAY`.",
    "The `fetchAll` helper uses `PAGE_SIZE`.",
  ])("%s: no value, still a detail", (text) => {
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(true);
  });

  // The whole-sentence product-code wordings still take pure placement and style.
  it.each([
    "The function is written like the existing parseDate.",
    "The function is written in the same way as parseDate.",
    "The class follows the pattern of Repository.",
    "The helper mirrors the existing slugify helper.",
    "The constant is defined in the same module.",
    "The `isPalindrome` method is added to the `Strings` class after `reverse`.",
    "The function is moved into the utils module.",
  ])("%s: still a detail", (text) => {
    expect(describesPlacementOrStyle(text)).toBe(true);
    expect(isImplementationDetail({ id: "x", text }, false)).toBe(true);
  });
});
