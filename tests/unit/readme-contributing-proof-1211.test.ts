// Beta 1211 (task on fx-node-small, PR #1): "Add a `## Contributing` section to the README that says pull requests are welcome and that `npm test` must pass before opening one." The plan's three file checks were recorded
// FAILING on the unchanged code by the plan's dry run and PASSING on the change, the diff was README.md alone, yet the task page said 1 of 4 proven: 1, 1.1 and 1.2 read "Not proven" ("this kind of check can't prove it" on the
// page, "reading a file does not show what this requirement asks for" in the description) and only 1.1.1 was proven.
// Cause: the proof table proved all four by reading (documents-only change, a named-document reader recorded failing on the base), but the proof record then refused a file read for any requirement whose words held a
// behaviour word: "pull REQUESTS" (1, 1.2) and "placed AFTER the Tests section" (1.1). Those words name a thing the document talks about and where text sits in it, not behaviour. The record's `downgraded` rows then went to the
// page as "passed" with no reason, which the page words as "this kind of check can't prove it".
// Also: before the code host's list of changed files is read, a documents-only change cannot be told from one with code, so the count read 0 of 4 and then changed with the page open; no count is shown until the list is in.
// And: the merge move carries the proof summary (counts, what is not proven and why, why it is or is not safe), so "Ready to merge" is never drawn alone beside requirements that are not proven.
import { describe, expect, it } from "vitest";
import { EMPTY_PROOF, TaskViewMergeApprovalSchema, requirementIsAboutFileText, textRequirementFiles, type PlanDocument, type ProofRequirement, type ProofSummary } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { contentOnlyAwaitsFileList, isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { proofSummaryOfParts, requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { mergeApprovalOf } from "../../packages/broker/src/core/task-view/view-more.js";

const now = "2026-12-12T01:50:30.187Z";
const REPO = "fx-node-small";
const cwd = `repo/${REPO}`;
const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: "36eafedc12230dbf1d715b42ea80e3aaedc24e23", treeSha: "1ed3f3d52cbb1a9bd43014aa133f742c717bf8d3", baseCommitSha: "0d59b9cc9df2b5bb3861ebf5976d63529b100c1a" }]);
// The built-in file checks exactly as the approved plan stored them (plan-documents/6b231855-d5a5-4556-a710-d89ce62e83b5.json).
const CONTAINS = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test ! -L \"$2\" && grep -qF -e \"$1\" -- \"$2\"";
const ENDS = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test -f \"$2\" && test -r \"$2\" && test ! -L \"$2\" && [ \"$(tail -n 1 -- \"$2\" | wc -c)\" -eq \"$(tail -n 1 -- \"$2\" | tr -d '\\000' | wc -c)\" ] && l=\"$(tail -n 1 -- \"$2\")\" && r=\"$(printf '\\r')\" && [ \"${l%\"$r\"}\" = \"$1\" ]";
const fileCheck = (id: string, label: string, script: string, text: string) => ({ id, label, command: { executable: "sh", args: ["-c", script, "sh", text, "README.md"], cwd, timeoutSeconds: 600 } });
const PROPOSED = [
  fileCheck("proposed-1", "README has Contributing heading", CONTAINS, "## Contributing"),
  fileCheck("proposed-2", "README says pull requests are welcome", CONTAINS, "Pull requests are welcome."),
  fileCheck("proposed-3", "README ends with npm test requirement", ENDS, "`npm test` must pass before opening a pull request."),
  fileCheck("proposed-4", "Tests section stays", CONTAINS, "## Tests"),
];
const REQUIRED = [{ id: "required-1", kind: "test" as const, label: "Tests", command: { executable: "npm", args: ["run", "test"], cwd, timeoutSeconds: 1800 } }];
const TEXTS = {
  "1": "README has a Contributing section welcoming pull requests and requiring npm test to pass first",
  "1.1": "Section heading is `## Contributing`, placed after the Tests section",
  "1.1.1": "Append the section at the end of README.md, ending with the npm test sentence",
  "1.2": "Text says pull requests are welcome and `npm test` must pass before opening one",
} as const;
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Add a Contributing section to the README",
  why: [{ author: "Rovara member", text: "Add a `## Contributing` section to the README that says pull requests are welcome and that `npm test` must pass before opening one." }],
  claims: [{ id: "1", text: TEXTS["1"], children: [
    { id: "1.1", text: TEXTS["1.1"], children: [{ id: "1.1.1", text: TEXTS["1.1.1"], evidence: [{ kind: "code", path: `${cwd}/README.md`, startLine: 14, endLine: 16, anchor: "## Tests", note: "Tests section is currently the last section" }] }] },
    { id: "1.2", text: TEXTS["1.2"] },
  ] }],
  notChanging: ["Existing README sections (Usage, Tests) stay as they are."], risks: ["None"], decisions: [], filesChanged: [`${cwd}/README.md`],
  proofInWords: { "1": "Checks the README holds the heading and both required sentences." },
  checks: {
    alsoRun: REQUIRED, proposed: PROPOSED,
    expectOnBase: { "proposed-1": "fail", "proposed-2": "fail", "proposed-3": "fail", "proposed-4": "pass" },
    proves: { "proposed-1": ["1", "1.1"], "proposed-2": ["1.2"], "proposed-3": ["1.1.1", "1.2"], "proposed-4": ["nc1"] },
  },
};
// The plan's dry run on the unchanged code (the plan operation's `planDryRun` event): the three new-text checks failed, the "stays" check passed.
const BASE_RUNS = { "proposed-1": "failed", "proposed-2": "failed", "proposed-3": "failed", "proposed-4": "passed" } as const;
// The tier the beta recorded from the diff: README.md's `npm test` code span makes it `docs_not_plain` (kinds `code_config`), and the host's list says it is the only file.
const DIFF_TIER = { kinds: ["code_config"], level: "standard", reasons: [{ code: "docs_not_plain", path: "README.md" }], source: "diff", at: now, headSha: "057591b2ec4d3d4e051d50e69215bea9f20c9f3f", mergeBase: "0d59b9cc9df2b5bb3861ebf5976d63529b100c1a" };
const FORECAST_TIER = { kinds: ["docs"], level: "small", reasons: [], source: "estimate", at: "2026-12-12T01:47:39.515Z" };
const CHANGED = { files: [{ repository: REPO, path: "README.md", added: 5, removed: 0 }], complete: true };

function workflowAt(tier: Record<string, unknown>, statuses: Record<string, "PASS" | "FAILED"> = {}): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "5c203453-8f21-41af-96c2-0c6a0ff1ba0a" : "5c203453-8f21-41af-96c2-0c6a0ff1ba0b", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "70ded296-b945-45c4-a85f-99fa86c4b03b", ownerId: "f".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: Object.values(statuses).includes("FAILED") ? "VERIFY" : "PULL_REQUEST", state: Object.values(statuses).includes("FAILED") ? "BLOCKED" : "READY", candidate: CODE,
    checkPolicy: { required: REQUIRED, optional: [], selectedOptionalIds: [], proposed: PROPOSED },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "b5b35f81-96de-464b-b81d-d94d1dd98399", recordedAt: "2026-12-12T01:49:40.521Z", results: ["required-1", ...PROPOSED.map((check) => check.id)].map((checkId) => ({ checkId, status: statuses[checkId] ?? "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier },
  });
}
const proofOf = (baseRuns: Record<string, "passed" | "failed" | "broken"> | undefined) => ({ plan: PLAN, planOnly: true as const, ...(baseRuns === undefined ? {} : { checkBaseRuns: baseRuns }) });
const partsOf = (workflow: WorkflowSnapshot, baseRuns?: Record<string, "passed" | "failed" | "broken">, files: typeof CHANGED | undefined = CHANGED) => proofParts(workflow, proofOf(baseRuns), files);

describe("beta 1211: a README section whose file checks fail on the base and pass on the change", () => {
  it("the change is documents only (README.md alone, its only tier reason a code span)", () => {
    expect(isContentOnlyChange(workflowAt(DIFF_TIER), CHANGED)).toBe(true);
  });

  it("all four requirements are proven by reading the file, on the task page's count and in the proof record alike", () => {
    const workflow = workflowAt(DIFF_TIER);
    const parts = partsOf(workflow, BASE_RUNS);
    const summary = requirementSummaryOf(parts)!;
    expect(summary).toMatchObject({ total: 4, proven: 4 });
    expect(summary.results.map((result) => [result.id, result.result, result.basis])).toEqual([["1", "proven", "file_content"], ["1.1", "proven", "file_content"], ["1.1.1", "proven", "file_content"], ["1.2", "proven", "file_content"]]);
    const record = proofSummaryOfParts(workflow, parts, proofOf(BASE_RUNS), CHANGED);
    expect(record.requirements.map((requirement) => [requirement.id, requirement.status, requirement.provenBy])).toEqual([["1", "proven", "file-read"], ["1.1", "proven", "file-read"], ["1.1.1", "proven", "file-read"], ["1.2", "proven", "file-read"]]);
    expect(record.summary?.counts).toMatchObject({ total: 4, proven: 4 });
  });

  it("every requirement carries its own words, the nested 1.1.1 too: no page has to make up 'Requirement 1.1.1'", () => {
    const summary = requirementSummaryOf(partsOf(workflowAt(DIFF_TIER), BASE_RUNS))!;
    expect(Object.fromEntries(summary.results.map((result) => [result.id, result.title]))).toEqual(TEXTS);
  });

  it("the pull request says 4 of 4 and never 'reading a file does not show what this requirement asks for'", () => {
    const body = workflowPullRequestBody({ title: "Docs" }, workflowAt(DIFF_TIER), "# Plan\n", undefined, { changedFiles: CHANGED, proof: proofOf(BASE_RUNS) });
    expect(body.split("\n").find((line) => line.startsWith("**Proven**"))).toContain("4 of 4 requirements proven.");
    expect(body).not.toContain("reading a file does not show what this requirement asks for");
  });
});

describe("the proof rule is not weakened", () => {
  it("without a recorded failing run on the base, nothing is proven", () => {
    const summary = requirementSummaryOf(partsOf(workflowAt(DIFF_TIER), undefined))!;
    expect(summary.proven).toBe(0);
    expect(requirementSummaryOf(partsOf(workflowAt(DIFF_TIER), { "proposed-1": "passed", "proposed-2": "passed", "proposed-3": "passed", "proposed-4": "passed" }))!.proven).toBe(0);
  });

  it("a check that fails on the change fails its requirement", () => {
    const workflow = workflowAt(DIFF_TIER, { "proposed-2": "FAILED" });
    const results = requirementSummaryOf(partsOf(workflow, BASE_RUNS))!.results;
    expect(results.find((result) => result.id === "1.2")!.result).toBe("failed");
    expect(results.find((result) => result.id === "1")!.result).toBe("failed");
  });

  it("a requirement about what a person or code does is still not proven by reading a file", () => {
    for (const text of ["Users can open pull requests from the README", "After sign-in the page shows a banner", "The API returns 404 after the request fails", "Contributors can run npm test before opening a pull request"]) {
      expect(requirementIsAboutFileText(text), text).toBe(false);
    }
  });

  it("review 1211: 'pull requests' is plain words only beside words about a document, and a position phrase never swallows a behaviour word", () => {
    for (const text of [
      "The webhook handles pull requests", "The service validates merge requests", "The CI workflow triggers on pull requests", "Pull requests are labelled automatically",
      "Cache is cleared after a user saves the profile section", "After submit the confirmation line appears", "Logs are written after each request line",
      "The API returns results after login", "Users can open pull requests from the UI", "Show the banner above the page",
      "The handler is called after the first line", "The hook is invoked before the header line", "An event is triggered below the title section", "The webhook is fired after the last entry",
      "A receipt is sent after the summary paragraph", "The total is returned after the table", "A warning is emitted above the heading",
    ]) expect(requirementIsAboutFileText(text), text).toBe(false);
    for (const text of ["README welcomes pull requests", "The heading goes after the Tests section", "CONTRIBUTING.md says merge requests need one approval"]) expect(requirementIsAboutFileText(text), text).toBe(true);
  });

  it("names of things a document talks about, and where text sits in it, are not behaviour", () => {
    for (const text of Object.values(TEXTS)) expect(requirementIsAboutFileText(text), text).toBe(true);
    expect(requirementIsAboutFileText("The merge requests section sits below the Install heading")).toBe(true);
    // The plan check's own reading of a text requirement asks the same question.
    expect(textRequirementFiles("A comment above the handler in app/calc.py, placed after the imports line, says 'auth checked here'")).toEqual(["app/calc.py"]);
    expect(textRequirementFiles("A comment in app/calc.py says pull requests are welcome")).toEqual(["app/calc.py"]);
  });

  it("a requirement the record does not count as proven says the record's reason, never nothing", () => {
    const plan: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "Users can open pull requests once README.md has a Contributing section" }], checks: { ...PLAN.checks!, proves: { "proposed-1": ["1"] } } };
    const parts = proofParts(workflowAt(DIFF_TIER), { plan, planOnly: true, checkBaseRuns: BASE_RUNS }, CHANGED);
    const [result] = requirementSummaryOf(parts)!.results;
    expect(result).toMatchObject({ id: "1", result: "passed", reason: "reading a file does not show what this requirement asks for" });
  });
});

describe("the count does not change under a person's eyes", () => {
  it("before the code host's list is in, a change forecast as documents only (or a diff tier that waits on the list) shows no count", () => {
    expect(contentOnlyAwaitsFileList(workflowAt(FORECAST_TIER), undefined)).toBe(true);
    expect(contentOnlyAwaitsFileList(workflowAt(DIFF_TIER), undefined)).toBe(true);
    // Once the list is in, the count is the final one; a change with code never waits.
    expect(contentOnlyAwaitsFileList(workflowAt(DIFF_TIER), CHANGED)).toBe(false);
    expect(contentOnlyAwaitsFileList(workflowAt({ ...FORECAST_TIER, kinds: ["code_config"] }), undefined)).toBe(false);
    expect(contentOnlyAwaitsFileList(workflowAt({ ...DIFF_TIER, reasons: [{ code: "code_changed", path: "src/a.ts" }] }), undefined)).toBe(false);
  });

  it("the count that would have shown in that window (0 of 4) is the one the hold keeps off the page", () => {
    expect(requirementSummaryOf(partsOf(workflowAt(FORECAST_TIER), BASE_RUNS, undefined))!.proven).toBe(0);
    expect(requirementSummaryOf(partsOf(workflowAt(DIFF_TIER), BASE_RUNS, CHANGED))!.proven).toBe(4);
  });
});

describe("the merge move carries the proof summary", () => {
  const merge = { action: { id: "task.merge", label: "Merge", allowed: true } } as never;
  const req = (id: string, status: ProofRequirement["status"], state?: ProofRequirement["state"], reason?: string): ProofRequirement => ({ id, text: `requirement ${id}`, status, evidence: status === "proven" ? [{ kind: "file", label: "README has Contributing heading", link: "" }] : [], ...(status === "proven" ? { provenBy: "file-read" as const } : {}), ...(state === undefined ? {} : { state }), ...(reason === undefined ? {} : { reason }) });
  const proofOf = (requirements: ProofRequirement[]): ProofSummary => ({ ...EMPTY_PROOF, requirements, checks: [{ name: "Tests", result: "pass", link: "" }] });

  it("says the counts, why it is or is not safe, and lists what is not proven with the reason; Not proven asks the one tick (owner 2026-12-13)", () => {
    const approval = mergeApprovalOf(merge, proofOf([req("1", "not_proven", "not_proven", "it passed, but nothing shows it would fail without the change"), req("1.1", "proven"), req("1.2", "not_checked")]), [])!;
    expect(approval.fields).toEqual([{ id: "accept_unchecked", kind: "tick", label: "I accept that these 2 requirements are not proven", required: true, value: "2" }]);
    expect(approval.summary).toMatchObject({ counts: { total: 3, proven: 1, notProven: 2, couldNotCheck: 0, failed: 0 }, tone: "check" });
    expect(approval.summary!.safe).toContain("1 of 3 requirements proven");
    expect(approval.notProven).toEqual([
      { id: "1", text: "requirement 1", state: "not_proven", reason: "it passed, but nothing shows it would fail without the change" },
      { id: "1.2", text: "requirement 1.2", state: "not_proven" },
    ]);
  });

  it("review 1211: while the count waits on the code host's list, the merge move and its inputs still show; only the summary and the list wait", () => {
    const proof = proofOf([req("1", "not_checked", "could_not_check", "a reason"), req("1.1", "proven")]);
    const shown = mergeApprovalOf(merge, proof, [])!;
    const held = mergeApprovalOf(merge, proof, [], { countHeld: true })!;
    expect(held).toBeDefined();
    expect(held.fields).toEqual(shown.fields);
    expect(held.fields.length).toBeGreaterThan(0);
    expect({ couldNotCheck: held.couldNotCheck, failed: held.failed }).toEqual({ couldNotCheck: shown.couldNotCheck, failed: shown.failed });
    expect(held.summary).toBeUndefined();
    expect(held.notProven).toBeUndefined();
  });

  it("every requirement proven: the summary says safe and lists nothing", () => {
    const approval = mergeApprovalOf(merge, proofOf([req("1", "proven"), req("1.1", "proven")]), [])!;
    expect(approval.summary).toMatchObject({ tone: "safe", counts: { total: 2, proven: 2 } });
    expect(approval.notProven).toBeUndefined();
  });

  it("the task view's reader keeps the summary and the list, and drops a malformed row", () => {
    const approval = mergeApprovalOf(merge, proofOf([req("1", "not_proven", "not_proven", "a reason"), req("2", "proven")]), [])!;
    const parsed = TaskViewMergeApprovalSchema.parse({ ...approval, notProven: [...approval.notProven!, { id: "", text: "bad", state: "nope" }] });
    expect(parsed.summary).toEqual(approval.summary);
    expect(parsed.notProven).toEqual(approval.notProven);
    // An older Code that sends neither still reads.
    expect(TaskViewMergeApprovalSchema.parse({ couldNotCheck: 0, failed: 0, fields: [] })).toMatchObject({ couldNotCheck: 0, failed: 0 });
  });
});
