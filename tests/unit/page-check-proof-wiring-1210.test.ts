// Rung 2 of the zero-setup browser proof: how a signed-out page check's verdict reaches the requirement proof. The executor's verdicts are kept in the pack's browser-evidence check (ids and results only), read back for exactly this
// code (`pageAssertionOutcomesOfPack`), judged by `pageCheckProofOf`, and shown as evidence of the requirement in the proof table and the description's Proof section under one fixed phrase.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BROWSER_EVIDENCE_CHECK_ID, EvidencePackV2Schema, addBrowserEvidenceToPack, browserEvidenceCheck, pageAssertionOutcomesOfPack, type BrowserEvidenceOutcome, type EvidencePackV2, type PageCheck, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { PAGE_CHECK_PROVEN_LABEL, buildProofTable, pageCheckInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { proofSection } from "../../packages/broker/src/core/proof/proof-section.js";
import { pageAssertionsOfTask, proofContextWithBaseRuns } from "../../packages/broker/src/core/build-step/plan-input.js";
import { pageChecksDigestOf, pageChecksDigestOfDispatch, withPageChecksDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";

const DIGEST = "c".repeat(64);
/** The digest of the page checks of the plan the verdicts below were kept for (what the broker stores beside them). */
const CHECKS_DIGEST = pageChecksDigestOf([{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }] }])!;
const exportButton = { kind: "visible", by: { role: "button", name: "Export CSV" } } as const;
const pageCheck = (over: Partial<PageCheck> = {}): PageCheck => ({ id: "pc1", proves: ["1"], route: "/", expect: [exportButton], ...over });
const plan = (pageChecks: PageCheck[] | undefined = [pageCheck()], extra: Partial<PlanDocument> = {}): PlanDocument => ({
  schemaVersion: 1, title: "Export orders", why: [{ text: "People need the data.", author: "Priya" }],
  claims: [{ id: "1", text: 'The orders page has an "Export CSV" button' }, { id: "2", text: "A payment is never charged twice." }],
  notChanging: [], risks: [], decisions: [], ...(pageChecks === undefined ? {} : { pageChecks }), ...extra,
});
const table = (over: { plan?: PlanDocument; results?: ReadonlyArray<{ id: string; before: "pass" | "fail" | "not_run" | "needs_sign_in"; after: "pass" | "fail" | "not_run" | "needs_sign_in" }> | undefined; checkResults?: Array<{ checkId: string; status: "PASS" | "FAILED" }> } = {}) => {
  const p = over.plan ?? plan();
  return buildProofTable({ plan: p, checkResults: over.checkResults ?? [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...pageCheckInputOf(p, "results" in over ? over.results : [{ id: "pc1.1", before: "fail", after: "pass" }]) });
};
const noChecks = (): PlanDocument => { const bare = plan(); delete bare.pageChecks; return bare; };
const rowOf = (result: ReturnType<typeof table>, id: string) => result.rows.find((row) => row.claimId === id)!;

describe("a page check in the proof table", () => {
  it("a positive check that failed on the base code and passes on the change proves the requirement, under one fixed phrase", () => {
    expect(rowOf(table(), "1")).toMatchObject({ result: "proven", evidence: [{ kind: "page_check", label: "Proven: browser check (signed out)", state: "proven" }] });
    expect(PAGE_CHECK_PROVEN_LABEL).toBe("Proven: browser check (signed out)");
  });

  it("a check that passes without the change is checked, not proven; one that fails on the change fails the requirement", () => {
    expect(rowOf(table({ results: [{ id: "pc1.1", before: "pass", after: "pass" }] }), "1")).toMatchObject({ result: "passed", evidence: [{ kind: "page_check", state: "passed" }] });
    expect(rowOf(table({ results: [{ id: "pc1.1", before: "fail", after: "fail" }] }), "1")).toMatchObject({ result: "failed", evidence: [{ kind: "page_check", state: "failed" }] });
  });

  it("a check that could not run (no verdicts at all, or a blank or too-short page) never proves: the requirement is not tested", () => {
    for (const results of [undefined, [{ id: "pc1.1", before: "not_run" as const, after: "not_run" as const }], [{ id: "pc1.1", before: "not_run" as const, after: "pass" as const }]]) {
      const row = rowOf(table({ results }), "1");
      expect(row.result).toBe("not_tested");
      expect(row.evidence).toMatchObject([{ kind: "page_check", state: "not_checked" }]);
    }
  });

  it("weakest wins beside another method: a failing check beside a proven page check fails the requirement; one that did not run leaves it partly tested", () => {
    const withCheck = plan([pageCheck()], { checks: { proposed: [{ id: "unit", label: "Unit tests", command: { cwd: "repo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], proves: { unit: ["1"] } } });
    expect(rowOf(table({ plan: withCheck, checkResults: [{ checkId: "unit", status: "FAILED" }] }), "1").result).toBe("failed");
    expect(rowOf(table({ plan: withCheck, checkResults: [{ checkId: "unit", status: "PASS" }] }), "1").result).toBe("proven");
    expect(rowOf(table({ plan: withCheck, checkResults: [{ checkId: "unit", status: "PASS" }], results: [{ id: "pc1.1", before: "fail", after: "not_run" }] }), "1").result).toBe("partly_tested");
  });

  it("a requirement no page check names, and a plan with no page check, are exactly what they were", () => {
    expect(rowOf(table(), "2")).toMatchObject({ result: "not_tested", evidence: [] });
    const bare = noChecks();
    expect(pageCheckInputOf(bare, undefined)).toEqual({});
    expect(buildProofTable({ plan: bare, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...pageCheckInputOf(bare, undefined) })).toEqual(buildProofTable({ plan: bare, checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined }));
  });

  it("a check that names another thing than the requirement does not prove it", () => {
    const other = plan([pageCheck({ proves: ["2"] })]);
    expect(rowOf(table({ plan: other }), "2")).toMatchObject({ result: "passed", evidence: [{ kind: "page_check", state: "passed" }] });
  });
});

describe("from the pack to the description", () => {
  const outcome = (assertions: BrowserEvidenceOutcome["assertions"]): BrowserEvidenceOutcome => ({ isolation: "sandbox", durationMs: 900, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page", ...(assertions === undefined ? {} : { assertions, assertionsFor: CHECKS_DIGEST }) });
  const basePack = (): EvidencePackV2 => ({
    schemaVersion: 2, candidate: { digest: DIGEST, repositories: [] }, producer: { edition: "code", isolation: "sandbox" }, level: { reached: "sandbox_only", required: [] }, result: "verified",
    checks: [{ id: "unit", kind: "test", label: "Unit tests", before: "failed", after: "passed", class: "fixed", durationMs: 10 }], notTested: [],
  });

  it("the verdicts are kept in the browser-evidence check (ids and results only), still a valid pack, and read back for this code only", () => {
    const pack = addBrowserEvidenceToPack(basePack(), outcome([{ id: "pc1.1", before: "fail", after: "pass" }]));
    expect(EvidencePackV2Schema.safeParse(pack).success).toBe(true);
    expect(browserEvidenceCheck(outcome([{ id: "pc1.1", before: "fail", after: "pass" }])).check).toMatchObject({ id: BROWSER_EVIDENCE_CHECK_ID, kind: "visual", assertions: [{ id: "pc1.1", before: "fail", after: "pass" }] });
    expect(pageAssertionOutcomesOfPack(pack, DIGEST, CHECKS_DIGEST)).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(pageAssertionOutcomesOfPack(pack, "d".repeat(64), CHECKS_DIGEST)).toBeUndefined();
    expect(pageAssertionOutcomesOfPack(addBrowserEvidenceToPack(basePack(), outcome(undefined)), DIGEST, CHECKS_DIGEST)).toBeUndefined();
  });

  it("a row that is not an assertion id or a verdict makes the whole answer none, never a guess", () => {
    const pack = addBrowserEvidenceToPack(basePack(), outcome([{ id: "pc1.1", before: "fail", after: "pass" }]));
    const forged = (rows: unknown) => ({ ...pack, checks: pack.checks.map((entry) => (entry.id === BROWSER_EVIDENCE_CHECK_ID ? { ...entry, assertions: rows } : entry)) }) as unknown as EvidencePackV2;
    expect(pageAssertionOutcomesOfPack(forged([{ id: "x1", before: "fail", after: "pass" }]), DIGEST, CHECKS_DIGEST)).toBeUndefined();
    expect(pageAssertionOutcomesOfPack(forged([{ id: "pc1.1", before: "fail", after: "maybe" }]), DIGEST, CHECKS_DIGEST)).toBeUndefined();
    expect(pageAssertionOutcomesOfPack(forged([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.1", before: "pass", after: "pass" }]), DIGEST, CHECKS_DIGEST)).toBeUndefined();
  });

  it("verdicts are read only for the page checks they were kept for: no digest stored, none asked, or another plan's digest reads as no verdicts", () => {
    const rows = [{ id: "pc1.1", before: "fail" as const, after: "pass" as const }];
    const pack = addBrowserEvidenceToPack(basePack(), outcome(rows));
    expect(browserEvidenceCheck(outcome(rows)).check).toMatchObject({ assertionsFor: CHECKS_DIGEST });
    expect(EvidencePackV2Schema.safeParse(pack).success).toBe(true);
    expect(pageAssertionOutcomesOfPack(pack, DIGEST, CHECKS_DIGEST)).toEqual(rows);
    expect(pageAssertionOutcomesOfPack(pack, DIGEST, "e".repeat(64))).toBeUndefined();
    expect(pageAssertionOutcomesOfPack(pack, DIGEST, undefined)).toBeUndefined();
    // A pack written without the digest (before this rule), or with verdicts and no digest, is never read.
    const legacy = addBrowserEvidenceToPack(basePack(), Object.fromEntries(Object.entries(outcome(rows)).filter(([key]) => key !== "assertionsFor")) as Omit<ReturnType<typeof outcome>, "assertionsFor">);
    expect(pageAssertionOutcomesOfPack(legacy, DIGEST, CHECKS_DIGEST)).toBeUndefined();
  });

  it("the broker ties the verdicts to the checks it sent: the worker's own digest is replaced, and verdicts with no readable dispatch are dropped", () => {
    const sent = [pageCheck()];
    const captured = { isolation: "sandbox" as const, durationMs: 1, routes: [], notShown: [], moreNotShown: 0, assertions: [{ id: "pc1.1", before: "fail" as const, after: "pass" as const }], assertionsFor: "f".repeat(64) };
    const digest = pageChecksDigestOfDispatch({ browserEvidencePageChecks: sent });
    expect(digest).toBe(pageChecksDigestOf(sent));
    expect(withPageChecksDigest(captured, digest)).toMatchObject({ assertions: captured.assertions, assertionsFor: digest });
    for (const payload of [{}, undefined, { browserEvidencePageChecks: [{ id: "nope" }] }]) {
      const kept = withPageChecksDigest(captured, pageChecksDigestOfDispatch(payload));
      expect(kept.assertions).toBeUndefined();
      expect(kept.assertionsFor).toBeUndefined();
    }
    expect(pageChecksDigestOf(undefined)).toBeUndefined();
    expect(pageChecksDigestOf([])).toBeUndefined();
    // Another expectation, another route or another claim is another digest; the order of keys is not.
    expect(pageChecksDigestOf([pageCheck({ route: "/reports" })])).not.toBe(pageChecksDigestOf(sent));
    expect(pageChecksDigestOf([pageCheck({ proves: ["2"] })])).not.toBe(pageChecksDigestOf(sent));
    expect(pageChecksDigestOf([{ expect: [exportButton], route: "/", proves: ["1"], id: "pc1" }])).toBe(pageChecksDigestOf(sent));
  });

  it("a plan approved again with other page checks on the same code is not answered by the old verdicts: the requirement is not proven", async () => {
    const task = { taskId: "t1" } as never;
    const stored = addBrowserEvidenceToPack(basePack(), outcome([{ id: "pc1.1", before: "fail", after: "pass" }]));
    const deps = { browserEvidence: { pageAssertionsOf: async (_task: unknown, candidateDigest: string, checksDigest: string | undefined) => pageAssertionOutcomesOfPack(stored, candidateDigest, checksDigest) } } as never;
    // The plan the verdicts were kept for.
    expect(await pageAssertionsOfTask(deps, task, DIGEST, { structured: plan() })).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    // Re-approved with a different check under the same id (pc1.1): the old verdicts are ignored.
    const changed = plan([pageCheck({ expect: [{ kind: "visible", by: { role: "button", name: "Download PDF" } }] })]);
    const read = await pageAssertionsOfTask(deps, task, DIGEST, { structured: changed });
    expect(read).toBeUndefined();
    const claim = (result: typeof read) => table({ plan: changed, results: result }).rows.find((row) => row.claimId === "1")!;
    expect(claim(read).result).toBe("not_tested");
    expect(claim(read).evidence).toMatchObject([{ kind: "page_check", state: "not_checked" }]);
    // A plan with no page checks reads none either.
    expect(await pageAssertionsOfTask(deps, task, DIGEST, { structured: noChecks() })).toBeUndefined();
    expect(await pageAssertionsOfTask(deps, task, DIGEST, undefined)).toBeUndefined();
  });

  it("end to end: the kept verdicts reach the description's Proof section as 'Proven: browser check (signed out)'", async () => {
    const results = pageAssertionOutcomesOfPack(addBrowserEvidenceToPack(basePack(), outcome([{ id: "pc1.1", before: "fail", after: "pass" }])), DIGEST, CHECKS_DIGEST);
    const candidate = createCandidateManifest([{ repositoryId: "web", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
    const now = "2026-12-10T12:00:00.000Z";
    const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: candidate.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
    const workflow = WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
      stage: "PULL_REQUEST", state: "READY", candidate,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: candidate.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: [{ checkId: "lint", status: "PASS" }] },
      reviews: [review("CRITIC"), review("SECURITY")],
    });
    const context = await proofContextWithBaseRuns(undefined, workflow, undefined, { structured: plan() }, results);
    expect(context?.pageAssertions).toEqual(results);
    const text = proofSection(workflow, context)!(0).join("\n");
    expect(text).toContain("Proven: browser check (signed out)");
    expect(text).toMatch(/\| 1: The orders page has an "Export CSV" button \| Proven: browser check \(signed out\) \| ✅ Proven: browser check \(signed out\) \|/u);
    // Without the verdicts the same plan says it could not be checked, never proven.
    const without = proofSection(workflow, await proofContextWithBaseRuns(undefined, workflow, undefined, { structured: plan() }))!(0).join("\n");
    expect(without).not.toContain("Proven: browser check");
    expect(without).toContain("Browser check (signed out)");
  });
});

// ---- one mapping: how a requirement the rule proves is said to be proven, on the proof record as much as in the table (Opus review 1210: "Proven: test" beside "Proven: browser check (signed out)")
describe("the proof record says how, from the same kinds as the table", () => {
  const summaryOf = (built: ReturnType<typeof table>) => buildProofSummary({ table: built, checkResults: [], pictures: [] }).requirements.find((requirement) => requirement.id === "1")!;
  const scenarioInput = { scenarios: [{ scenarioId: "s1", assertions: [{ kind: "visible" as const, testId: "export-csv", equals: true }, { kind: "text" as const, testId: "export-csv", equals: "Export CSV" }] }], scenarioProves: { s1: ["1"] },
    claims: [{ claimId: "1", text: 'The orders page has an "Export CSV" button' }], baseline: { status: "FAILED" as const, rows: [{ scenarioId: "s1", status: "FAILED" as const, failedAssertion: { kind: "visible" as const, expected: "visible" as const } }] },
    candidate: { status: "PASSED" as const, rows: [{ scenarioId: "s1", status: "PASSED" as const }] } };
  const scenarioTable = (scenario: Record<string, unknown>) => {
    const p = plan(undefined, { scenarioProves: { s1: ["1"] }, e2e: { scenarios: [{ scenarioId: "s1", ...scenario }] } as never });
    const built = buildProofTable({ plan: p, checkResults: [], scenarioRows: [{ scenarioId: "s1", title: "Export button", status: "PASSED" }], testProof: undefined, candidateDigest: undefined, testRules: { reviews: {}, testSources: [], changedSources: [], scenarios: scenarioInput } });
    // NOT a production path: the rule proves it by the scenario alone ("failed before, passes now"), but the table's row stays "passed" for scenario-only evidence (a scenario row is never "proven" evidence; only a passing check beside it lifts the row). The row is set to "proven" by hand here so the label mapping (summary provenBy from the rule's kinds) is exercised on its own.
    expect(rowOf(built, "1").ruleVerdict).toMatchObject({ result: "proven", provenBy: ["scenario"] });
    return { ...built, rows: built.rows.map((row) => ({ ...row, result: "proven" as const })) };
  };

  it("a requirement only a signed-out page check proves is 'browser-signed-out' on the record, never 'test'", () => {
    expect(rowOf(table(), "1").ruleVerdict).toMatchObject({ result: "proven", provenBy: ["page"] });
    expect(summaryOf(table())).toMatchObject({ status: "proven", provenBy: "browser-signed-out" });
  });

  // Kills (12-11): a parent requirement labelled "signed-in" because a requirement UNDER it was proven by a signed-in scenario (the label read the parent's whole covered set, not its own scenarios).
  it("a requirement is labelled signed-in only by its own scenarios, never by a child's", () => {
    const text = 'The orders page has an "Export CSV" button';
    const assertions = [{ kind: "visible" as const, testId: "export-csv", equals: true }, { kind: "text" as const, testId: "export-csv", equals: "Export CSV" }];
    const p = plan(undefined, {
      claims: [{ id: "1", text, children: [{ id: "1.1", text }] }] as never,
      scenarioProves: { s1: ["1"], s2: ["1.1"] },
      e2e: { scenarios: [{ scenarioId: "s1" }, { scenarioId: "s2", sessionPath: "c", role: "admin" }] } as never,
    });
    const failedAt = { kind: "visible" as const, expected: "visible" as const };
    const built = buildProofTable({
      plan: p, checkResults: [], scenarioRows: [{ scenarioId: "s1", title: "Parent", status: "PASSED" }, { scenarioId: "s2", title: "Child", status: "PASSED" }], testProof: undefined, candidateDigest: undefined,
      testRules: { reviews: {}, testSources: [], changedSources: [], scenarios: {
        scenarios: [{ scenarioId: "s1", assertions }, { scenarioId: "s2", assertions }], scenarioProves: { s1: ["1"], s2: ["1.1"] }, claims: [{ claimId: "1", text }, { claimId: "1.1", text }],
        baseline: { status: "FAILED" as const, rows: [{ scenarioId: "s1", status: "FAILED" as const, failedAssertion: failedAt }, { scenarioId: "s2", status: "FAILED" as const, failedAssertion: failedAt }] },
        candidate: { status: "PASSED" as const, rows: [{ scenarioId: "s1", status: "PASSED" as const }, { scenarioId: "s2", status: "PASSED" as const }] },
      } },
    });
    expect(rowOf(built, "1.1").ruleVerdict).toMatchObject({ provenBy: ["scenario"], scenarioSignedIn: true });
    expect(rowOf(built, "1").ruleVerdict).toMatchObject({ provenBy: ["scenario"] });
    expect(rowOf(built, "1").ruleVerdict?.scenarioSignedIn).toBeUndefined();
  });

  it("a requirement only a scenario proves is a browser check on the record: signed out without a session path, signed in with one", () => {
    expect(summaryOf(scenarioTable({}))).toMatchObject({ status: "proven", provenBy: "browser-signed-out" });
    expect(summaryOf(scenarioTable({ sessionPath: "c", role: "admin" }))).toMatchObject({ status: "proven", provenBy: "browser-signed-in" });
  });
});
