// G1204-100 / G1204-109 (same bug as prod G1204-66): the pull request body said "0 of N requirements proven ... not tested" while the task page said "N of N criteria proven", for a README-only change whose requirements
// are about the file's text. The rule: for a change with no runtime behaviour, a passing check that reads the file proves a requirement about its text; a requirement about behaviour keeps the strict rule. The two real-shaped
// cases are the beta Quick task (one requirement) and the beta Full task (six requirements, a parent with children).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, provenRequirementCount, rovaraCheckOf, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { CHANGED_FILES_LIST_MAX, commandNamesDocument, isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { VERIFIED_FILES_KEPT_MAX } from "../../packages/broker/src/core/build-step/changed-files.js";
import { failedOnBase } from "../support/recorded-base-runs.js";
import { FILE_CONTENT_PROOF_EXPLANATION, buildProofTable as buildProofTableOf, type ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import { PROOF_LEVEL_LAST, proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofIndexOf } from "../../packages/broker/src/core-host/app/proof-index.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";

/** The proof table with the plan's dry run on the unchanged code recorded: each check the plan predicted to fail failed there. */
const buildProofTable = (input: ProofTableInput) => buildProofTableOf({ checkBaseRuns: failedOnBase(input.plan), ...input });
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-04T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample-agent-py";
/* Rovara's own file check, as the planner writes it (the scripts before #1993 read their file and text as shell arguments, which never prove by reading). */
const reads = (id: string, label: string, text: string, path = "README.md") => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path, text }), timeoutSeconds: 30 } });
const absent = (id: string, label: string, text: string, path: string) => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-not-contains", cwd, path, text }), timeoutSeconds: 30 } });
const onlyReadme = { id: "only", label: "Only README.md changed", command: { cwd, executable: "git", args: ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)README.md"], timeoutSeconds: 30 } };
const runner = { id: "run", label: "Documented test command works", command: { cwd, executable: "uv", args: ["run", "pytest", "-q"], timeoutSeconds: 60 } };

/** A plan's checks as the planner writes them for proof by reading: each is predicted to FAIL on the unchanged code (`expectOnBase: "fail"`), so reading it is a proof of the change (a reader that passes there too proves nothing). */
const expectingFail = <T extends NonNullable<PlanDocument["checks"]>>(checks: T): T => ({ ...checks, expectOnBase: Object.fromEntries(checks.proposed.map((check) => [check.id, "fail" as const])) });
function planOf(overrides: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides, ...(overrides.checks === undefined ? {} : { checks: expectingFail(overrides.checks) }) };
}
/** The tier the code host's diff gives a README-only change (verifyPublishedChanges records it beside the list). */
const DOCS_DIFF_FLOW = { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } };
const docsDiff = { flow: { tier: { kinds: ["docs"], source: "diff", level: "small" } } };
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>, statuses: Record<string, "PASS" | "FAILED"> = {}, extra: Record<string, unknown> = {}): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: statuses[item.id] ?? "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: DOCS_DIFF_FLOW, ...extra,
  });
}
const readme = { files: [{ repository: "sample", path: "README.md", added: 5, removed: 0 }], complete: true };
const readmeAndCode = { files: [{ repository: "sample", path: "README.md", added: 5, removed: 0 }, { repository: "sample", path: "src/app.py", added: 2, removed: 1 }], complete: true };
const task = { title: "Docs" } as never;
const bodyOf = (workflow: WorkflowSnapshot, plan: PlanDocument, changedFiles: unknown) => workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles, proof: { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } } as never);
const proofLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";

/** Evidence 1: the Quick task, PR #12. One requirement, proved by a check that reads README.md. */
const QUICK_CHECKS = [reads("q1", "README.md contains the new line", "Beta check Quick 1204d."), reads("q2", "Existing README.md content preserved", "# sample-agent-py"), onlyReadme];
const QUICK_PLAN = planOf({
  claims: [{ id: "1", text: "README.md contains the new line" }], notChanging: ["The rest of README.md", "Every other file"],
  checks: { proposed: QUICK_CHECKS, proves: { q1: ["1"], q2: ["nc1"], only: ["nc2"] } },
});

/** Evidence 2: the Full task, PR #13. Six requirements (a parent, three levels), five checks that read files, one that runs the documented command. */
const FULL_CHECKS = [
  reads("f1", "README has Running checks heading", "## Running checks"), reads("f2", "README has test command explanation", "To run tests: 'uv run pytest'"), runner,
  reads("f3", "Existing README content unchanged", "# sample-agent-py"), absent("f4", "pyproject.toml unchanged", "## Running checks", "pyproject.toml"), onlyReadme,
];
const FULL_PLAN = planOf({
  claims: [{ id: "1", text: "README.md ends with a Running checks section", children: [
    { id: "1.1", text: "A new section is appended to repo/sample-agent-py/README.md", children: [{ id: "1.1.1", text: "The heading '## Running checks' is added" }, { id: "1.1.2", text: "The test command 'uv run pytest' is documented in the section" }] },
    { id: "1.2", text: "The section uses standard Markdown heading syntax" },
    { id: "1.3", text: "The documented test command actually works" },
  ] }],
  notChanging: ["Existing README content", "pyproject.toml", "Every file but README.md"],
  checks: { proposed: FULL_CHECKS, proves: { f1: ["1.1.1", "1.2"], f2: ["1.1.2"], run: ["1.3"], f3: ["nc1"], f4: ["nc2"], only: ["nc3"] } },
});

describe("file-content requirements in a change with no runtime behaviour (G1204-100, G1204-109)", () => {
  it("Quick task, 1 requirement: the body says 1 of 1 proven, with no 'not tested' item, and the task page's count is the same number", () => {
    const workflow = workflowWith(QUICK_CHECKS);
    const body = bodyOf(workflow, QUICK_PLAN, readme);
    expect(proofLine(body)).toContain("1 of 1 requirements proven.");
    expect(proofLine(body)).not.toContain("not tested");
    expect(body).not.toContain("A requirement is not tested");
    expect(body).not.toContain("its checks only read files; nothing ran the code");
    expect(body).toContain("| 1: README.md contains the new line | README.md contains the new line (passed) | ✅ Proven: file contents read |");
    expect(body).toContain(FILE_CONTENT_PROOF_EXPLANATION);
    // The evidence index sends the count from the very table the body uses.
    const parts = proofParts(workflow, { plan: QUICK_PLAN, planOnly: true, checkBaseRuns: failedOnBase(QUICK_PLAN) }, readme);
    const summary = requirementSummaryOf(parts)!;
    expect(summary).toMatchObject({ total: 1, proven: 1, results: [{ id: "1", result: "proven", basis: "file_content" }] });
    expect(proofIndexOf("t1", workflow, undefined, QUICK_PLAN, summary).requirements).toEqual(summary);
  });

  it("Full task, 6 requirements: file-reading requirements and the parent of proven children are proven; the one that runs the command stays 'passed'", () => {
    const workflow = workflowWith(FULL_CHECKS);
    const parts = proofParts(workflow, { plan: FULL_PLAN, planOnly: true, checkBaseRuns: failedOnBase(FULL_PLAN) }, readme)!;
    const results = Object.fromEntries(parts.table.rows.map((row) => [row.claimId, row.result]));
    expect(results).toEqual({ "1": "passed", "1.1": "proven", "1.1.1": "proven", "1.1.2": "proven", "1.2": "proven", "1.3": "passed" });
    // Nothing is called "not tested" or "partly tested" when every row lists passing checks.
    expect(parts.table.notTested).toEqual([]);
    const body = bodyOf(workflow, FULL_PLAN, readme);
    // The plan has one requirement with criteria under it: the count is the plan's unit (1), whose result is no better than its weakest criterion (the one that runs the command). The criteria's rows still say how each was proven.
    expect(proofLine(body)).toBe("**Proven** 0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change). 3 of 3 \"Not changing\" items checked.");
    expect(body.split("\n").filter((line) => line.includes("✅ Proven: file contents read"))).toHaveLength(4);
    expect(body).not.toContain("its checks only read files; nothing ran the code");
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 1, proven: 0 });
  });

  it("a parent whose children are all proven is proven, and keeps no 'partly tested'", () => {
    const plan = planOf({
      claims: [{ id: "1", text: "README.md documents running checks", children: [{ id: "1.1", text: "The heading is added" }, { id: "1.2", text: "The command is documented" }] }],
      checks: { proposed: FULL_CHECKS.slice(0, 2), proves: { f1: ["1.1"], f2: ["1.2"] } },
    });
    const table = buildProofTable({ plan, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "f1", status: "PASS" }, { checkId: "f2", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(table.rows.map((row) => [row.claimId, row.result, row.basis])).toEqual([["1", "proven", "file_content"], ["1.1", "proven", "file_content"], ["1.2", "proven", "file_content"]]);
    // One child with no check: the parent is partly tested, never proven.
    const partly = buildProofTable({ plan: { ...plan, checks: expectingFail({ proposed: FULL_CHECKS.slice(0, 1), proves: { f1: ["1.1"] } }) }, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "f1", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(partly.rows.map((row) => [row.claimId, row.result])).toEqual([["1", "partly_tested"], ["1.1", "proven"], ["1.2", "not_tested"]]);
  });

  it("does not weaken proof: a change that touches code keeps 'not tested' for a requirement only file checks prove", () => {
    const workflow = workflowWith(QUICK_CHECKS);
    const body = bodyOf(workflow, QUICK_PLAN, readmeAndCode);
    expect(proofLine(body)).toContain("0 of 1 requirements proven.");
    expect(proofLine(body)).toContain("Not proven: no check covers 1 requirement.");
    expect(body).toContain("its checks only read files; nothing ran the code");
    expect(body).not.toContain("Proven: file contents read");
    // No host list and no recorded tier: unknown is never read as documents only.
    expect(proofLine(bodyOf(workflow, QUICK_PLAN, undefined))).toContain("0 of 1 requirements proven.");
    // An incomplete host list is not read as documents only either.
    expect(proofLine(bodyOf(workflow, QUICK_PLAN, { ...readme, complete: false }))).toContain("0 of 1 requirements proven.");
  });

  it("a failing or unrun file check never proves; a check that runs something is not proven by reading", () => {
    const failed = proofParts(workflowWith(QUICK_CHECKS, { q1: "FAILED" }, { stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results", reviews: undefined }), { plan: QUICK_PLAN, planOnly: true, checkBaseRuns: failedOnBase(QUICK_PLAN) }, readme)!;
    expect(failed.table.rows[0]).toMatchObject({ result: "failed" });
    expect(failed.table.rows[0]!.basis).toBeUndefined();
    const behaviour = planOf({ claims: [{ id: "1", text: "The command works" }], checks: { proposed: [runner], proves: { run: ["1"] } } });
    const table = buildProofTable({ plan: behaviour, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "run", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(table.rows[0]).toMatchObject({ result: "passed" });
    // A reader that did not run leaves the requirement unproven.
    const unrun = buildProofTable({ plan: QUICK_PLAN, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "q1", status: "PASS", couldNotRun: true }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(unrun.rows[0]!.result).not.toBe("proven");
    // A check that reads files behind a Rovara-made mock is never proof.
    const mocked = buildProofTable({ plan: QUICK_PLAN, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "q1", status: "PASS" }], checkDependencies: new Map([["q1", [{ dependencyId: "svc", trust: "made_by_rovara" as const }]]]), scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(mocked.rows[0]!.result).not.toBe("proven");
  });

  it("keeps the explanation and the 'proven by reading' words at every shrink level of the section", () => {
    const parts = proofParts(workflowWith(FULL_CHECKS), { plan: FULL_PLAN, planOnly: true, checkBaseRuns: failedOnBase(FULL_PLAN) }, readme)!;
    for (let level = 0; level <= PROOF_LEVEL_LAST; level += 1) {
      const text = parts.render(level).requirements.join("\n");
      expect(text, `level ${level}`).toContain(FILE_CONTENT_PROOF_EXPLANATION);
      // The folded line never claims a file-read row "also fails on the original code".
      expect(text, `level ${level}`).not.toContain("also fail");
    }
  });
});

describe("provenRequirementCount", () => {
  it("counts a proven requirement only when no mock or unconfirmed scripted reply stands behind it", () => {
    expect(provenRequirementCount([{ result: "proven" }, { result: "passed" }, { result: "proven", notProvenReason: "made_by_rovara" }, { result: "not_tested" }])).toEqual({ total: 4, proven: 1 });
  });
});

describe("isContentOnlyChange", () => {
  const tier = (...kinds: string[]) => ({ flow: { tier: { kinds, source: "diff" } } });
  it("accepts documents by the host's complete list, or by a tier of docs and install_link; refuses anything else", () => {
    expect(isContentOnlyChange(docsDiff, readme)).toBe(true);
    expect(isContentOnlyChange({}, readme)).toBe(false);
    expect(isContentOnlyChange(tier("docs"))).toBe(true);
    expect(isContentOnlyChange(tier("docs", "install_link"))).toBe(true);
    expect(isContentOnlyChange(tier("docs", "install_link"), readme)).toBe(true);
    expect(isContentOnlyChange({})).toBe(false);
    expect(isContentOnlyChange(docsDiff, { ...readme, complete: false })).toBe(true);
    expect(isContentOnlyChange(docsDiff, readmeAndCode)).toBe(false);
    expect(isContentOnlyChange(tier("docs", "code_config"))).toBe(false);
    expect(isContentOnlyChange(tier("ci_file"))).toBe(false);
    // Each source can only lower it: a tier that names code is not overruled by a file list of documents, nor a file list with code by a docs tier.
    expect(isContentOnlyChange(tier("docs", "code_config"), readme)).toBe(false);
    expect(isContentOnlyChange(tier("docs"), readmeAndCode)).toBe(false);
    // Documents of a kind that can change behaviour are not documents here.
    for (const path of ["pyproject.toml", ".github/workflows/ci.yml", "CLAUDE.md", "AGENTS.md", "scripts/install.sh", "package.json"]) {
      expect(isContentOnlyChange(docsDiff, { files: [{ repository: "sample", path }], complete: true }), path).toBe(false);
    }
  });
});

describe("what cannot slip through as documents only (pre-review of #1870)", () => {
  const tier = (source: string, level: string, ...kinds: string[]) => ({ flow: { tier: { kinds, source, level } } });

  it("a forecast tier proves nothing: only the code host's diff does", () => {
    // A plan that names only a README forecasts documents; the worker may change anything.
    expect(isContentOnlyChange(tier("estimate", "small", "docs"))).toBe(false);
    expect(isContentOnlyChange(tier("estimate", "small", "docs"), readmeAndCode)).toBe(false);
    // The list alone carries a change whose snapshot holds only the forecast (and the forecast cannot overrule it).
    expect(isContentOnlyChange(tier("estimate", "small", "code_config"), readme)).toBe(false);
    expect(isContentOnlyChange(tier("diff", "small", "docs"))).toBe(true);
    expect(isContentOnlyChange(tier("merge", "small", "docs"))).toBe(true);
    // A tier with no source at all is not one read from the diff.
    expect(isContentOnlyChange({ flow: { tier: { kinds: ["docs"] } } })).toBe(false);
  });

  it("a risky diff tier is not documents only, even with only document kinds (a document that could not be read, or holds a credential)", () => {
    expect(isContentOnlyChange(tier("diff", "risky", "docs", "install_link"))).toBe(false);
    expect(isContentOnlyChange(tier("diff", "risky", "docs"), readme)).toBe(false);
    expect(isContentOnlyChange(tier("diff", "standard", "docs"), readme)).toBe(true);
  });

  it("a list that long may have been cut by the kept-list limit: never read as whole", () => {
    const many = (count: number) => ({ files: Array.from({ length: count }, (_, index) => ({ repository: "sample", path: `docs/page-${String(index)}.md` })), complete: true });
    expect(CHANGED_FILES_LIST_MAX).toBe(VERIFIED_FILES_KEPT_MAX);
    expect(isContentOnlyChange(docsDiff, many(CHANGED_FILES_LIST_MAX - 1))).toBe(true);
    expect(isContentOnlyChange(docsDiff, many(CHANGED_FILES_LIST_MAX))).toBe(false);
  });

  it("scripts, configuration, CI files, manifests, Dockerfiles, Makefiles and renames out of code are never documents", () => {
    const paths = ["docs/run.sh", "docs/a.js", "docs/Makefile", "docs/Dockerfile", "docs/package.json", "README", "README.md.sh", ".github/workflows/ci.yml", "docs/.github/workflows/x.md", "Makefile", "Dockerfile", "docs/conftest.py", "docs/a.mdx", "docs/skills/x.md", "docs/.husky/pre-commit.md", "docs/CLAUDE.md"];
    for (const path of paths) expect(isContentOnlyChange(docsDiff, { files: [{ repository: "sample", path }], complete: true }), path).toBe(false);
    expect(isContentOnlyChange(docsDiff, { files: [{ repository: "sample", path: "README.md", renamedFrom: "scripts/install.sh" }], complete: true })).toBe(false);
    expect(isContentOnlyChange(docsDiff, { files: [{ repository: "sample", path: "docs/a.md", renamedFrom: "src/index.js" }], complete: true })).toBe(false);
    // One script among documents spoils the whole change.
    expect(isContentOnlyChange(docsDiff, { files: [readme.files[0]!, { repository: "sample", path: "docs/build.sh" }], complete: true })).toBe(false);
  });

  it("a file-reading check proves the change's own text only when it reads a document the change changed", () => {
    const behaviour = planOf({ claims: [{ id: "1", text: "Login rejects a wrong password" }], checks: { proposed: [reads("auth", "auth source mentions rejection", "reject", "src/auth.ts")], proves: { auth: ["1"] } } });
    const table = (documents?: readonly string[], plan = behaviour) => buildProofTable({ plan, docsOnly: true, ...(documents === undefined ? {} : { changedDocuments: documents }), checkResults: [{ checkId: "auth", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    // Reading source that the change did not touch says nothing about a behaviour claim.
    expect(table(["README.md"]).rows[0]).toMatchObject({ result: "passed" });
    expect(table(["README.md"]).rows[0]!.basis).toBeUndefined();
    // The same check on the document it reads is the proof the rule allows; with no list (a change judged by its tier alone) no reader counts.
    const text = planOf({ claims: [{ id: "1", text: "README.md says it" }], checks: { proposed: [reads("auth", "README says it", "it", "README.md")], proves: { auth: ["1"] } } });
    expect(table(["README.md"], text).rows[0]).toMatchObject({ result: "proven", basis: "file_content" });
    expect(table(["packages/a/README.md"], text).rows[0]).toMatchObject({ result: "proven", basis: "file_content" });
    expect(table(["docs/other.md"], text).rows[0]).toMatchObject({ result: "passed" });
    expect(table(undefined, text).rows[0]).toMatchObject({ result: "passed" });
    // Which arguments count as naming the document.
    expect(commandNamesDocument({ executable: "grep", args: ["-q", "x", "src/app.ts"] }, ["docs/x.md"])).toBe(false);
    expect(commandNamesDocument({ executable: "git", args: ["diff", "--quiet", "A", "HEAD", "--", ":(exclude)README.md"] }, ["README.md"])).toBe(false);
  });

  it("the description and the evidence index agree (nothing proven by reading) for a task whose snapshot holds only a forecast, with or without a list", () => {
    const forecast = workflowWith(QUICK_CHECKS, {}, { flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "estimate", reasons: [], at: now } } });
    expect(proofLine(bodyOf(forecast, QUICK_PLAN, readme))).toContain("0 of 1 requirements proven.");
    expect(proofLine(bodyOf(forecast, QUICK_PLAN, undefined))).toContain("0 of 1 requirements proven.");
    expect(proofLine(bodyOf(forecast, QUICK_PLAN, readmeAndCode))).toContain("0 of 1 requirements proven.");
    const summary = (files: unknown) => requirementSummaryOf(proofParts(forecast, { plan: QUICK_PLAN, planOnly: true, checkBaseRuns: failedOnBase(QUICK_PLAN) }, files as never));
    expect(summary(readme)).toMatchObject({ total: 1, proven: 0 });
    expect(summary(undefined)).toMatchObject({ total: 1, proven: 0 });
    expect(summary(readmeAndCode)).toMatchObject({ total: 1, proven: 0 });
  });
});

describe("the headline says whose checks passed, and the Check says it is still running (G1204-100)", () => {
  it("the description's heading is never a bare 'Checks passed'", () => {
    const body = bodyOf(workflowWith(QUICK_CHECKS), QUICK_PLAN, readme);
    const heading = body.split("\n").find((line) => line.startsWith("## "))!;
    // 2.9: a document proven by reading says so; it never says "checks passed" beside nothing that ran.
    expect(heading).toMatch(/^## 1 of 1 requirements proven\. Proven: file contents read\. · /u);
    expect(body).not.toMatch(/^## Checks passed/mu);
  });

  it("never says 'No tests ran' when a check ran the project's code beside the ones that read files (review of #1939)", () => {
    const body = bodyOf(workflowWith(FULL_CHECKS), FULL_PLAN, readme);
    const heading = body.split("\n").find((line) => line.startsWith("## "))!;
    expect(heading).not.toMatch(/No tests ran/u);
    expect(heading).not.toMatch(/proven by reading the changed/u);
  });

  it("the in-progress Check says the result is not final above the verdict; the finished Check does not", () => {
    const verdict = { resultKind: "checks_passed", heading: "Rovara's checks passed · Low risk", body: ["**Proven** 1 of 1 requirements proven."] };
    const base = { proof: { kind: "not_judged" as const }, ci: "pending" as const, ciMode: "their_ci_fix" as const, fullSuite: "not_needed" as const, firstSeenAtMs: 1_000, nowMs: 2_000, verdict };
    const running = rovaraCheckOf(base);
    expect(running.status).toBe("in_progress");
    expect(running.text.indexOf("Still running")).toBeGreaterThan(-1);
    expect(running.text.indexOf("Still running")).toBeLessThan(running.text.indexOf("Rovara's checks passed"));
    const done = rovaraCheckOf({ ...base, proof: { kind: "proceed" as const, provenCount: 0, warns: false, reasons: [], relaxed: false }, ci: "passing" });
    expect(done.status).toBe("completed");
    expect(done.text).not.toContain("Still running");
  });
});

describe("final review of #1870: no proof by reading without the diff tier AND the host's list", () => {
  const diffTier = (level: string, ...kinds: string[]) => ({ flow: { tier: { kinds, source: "diff", level } } });

  it("a list of documents with no tier read from the diff is not documents only (a README.md that is a symlink is only seen by the diff tier)", () => {
    expect(isContentOnlyChange({}, readme)).toBe(false);
    expect(isContentOnlyChange({ flow: { tier: { kinds: ["code_config"], source: "estimate", level: "small" } } }, readme)).toBe(false);
    expect(isContentOnlyChange(diffTier("risky", "docs"), readme)).toBe(false);
    expect(isContentOnlyChange(diffTier("small", "docs"), readme)).toBe(true);
    // The body says so too: a task with only a forecast and a list of documents proves nothing by reading.
    const forecast = workflowWith(QUICK_CHECKS, {}, { flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "estimate", reasons: [], at: now } } });
    expect(proofLine(bodyOf(forecast, QUICK_PLAN, readme))).toContain("0 of 1 requirements proven.");
  });

  it("a docs tier with no host list never proves by reading, so the task page (list unread) can never count more than the body (list read)", () => {
    const docs = workflowWith(QUICK_CHECKS, {}, { flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } } });
    expect(requirementSummaryOf(proofParts(docs, { plan: QUICK_PLAN, planOnly: true, checkBaseRuns: failedOnBase(QUICK_PLAN) }, undefined))).toMatchObject({ total: 1, proven: 0 });
    expect(requirementSummaryOf(proofParts(docs, { plan: QUICK_PLAN, planOnly: true, checkBaseRuns: failedOnBase(QUICK_PLAN) }, readme))).toMatchObject({ total: 1, proven: 1 });
    // A reader of a file the change did not touch proves nothing even when the change is judged by its tier alone.
    const behaviour = planOf({ claims: [{ id: "1", text: "Login rejects a wrong password" }], checks: { proposed: [reads("auth", "auth source mentions rejection", "reject", "src/auth.ts")], proves: { auth: ["1"] } } });
    const table = buildProofTable({ plan: behaviour, docsOnly: true, changedDocuments: ["README.md"], checkResults: [{ checkId: "auth", status: "PASS" }], scenarioRows: [], testProof: undefined, candidateDigest: CODE.digest });
    expect(table.rows[0]).toMatchObject({ result: "passed" });
    expect(table.rows[0]!.basis).toBeUndefined();
  });
});
