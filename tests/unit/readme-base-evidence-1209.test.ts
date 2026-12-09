// Beta retest 1208g: "Add one line to the end of README.md" (PR #12 of the test repository). The diff's tier was documents only (#2006), the plan's dry run recorded the end-of-file check FAILED on the
// unchanged code, yet the description said "0 of 1 requirements proven" and "Checked, not proven: it passed, but nothing shows it would fail without the change".
// Cause: the plan check ran before the task's tier was known, so it called requirement 1 "static-only" and sent the plan back once; the revision added a second reader for the same requirement,
// `git grep -q -F <line> HEAD -- README.md`. The dry run never tries `git` (and tries only built-in file checks while the install is pending), so that check has no run on the unchanged code. The proof
// table then asked EVERY check of the requirement to be a reader with a recorded failing run, and the one with no record sank the proof the built-in check had given.
// Now: a requirement of a documents-only change is proven by reading when one of its checks reads a changed document and is recorded failing on the unchanged code, and every other check of it only reads
// files and passed. A check beside it that runs code, did not run, or failed keeps the strict rule; no recorded failing run, a forecast alone, or a change with code are still not proven.
import { describe, expect, it } from "vitest";
import type { ChangeRequestFile, CodeHost, DirectoryRead, PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { estimateTier, recordTier, tierFromDiff } from "../../packages/broker/src/core/decisions/change-tier.js";
import { readHeadFacts, tierFilesOfRead } from "../../packages/broker/src/core/merge/change-tier-read.js";
import { isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { buildProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { isStaticReaderCommand } from "../../packages/broker/src/developer/plan-quality.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const REPO = "seller-intel";
const HEAD = "44fca711e9f4bbc49d3ce01a642a3fdf2c68971b";
const BASE = "31f7f0f5b1514baa872e78b91ddea7c747816bf2";
const now = "2026-12-09T00:51:35.102Z";
const LINE = "Slack proof retest 1208g";

// The approved plan as the beta stored it (plan-documents/b536bd92-f1ef-40f4-b49c-edfe5c0f8da4.json), unchanged.
const ENDS_WITH_SCRIPT = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test -f \"$2\" && test -r \"$2\" && test ! -L \"$2\" && [ \"$(tail -n 1 -- \"$2\" | wc -c)\" -eq \"$(tail -n 1 -- \"$2\" | tr -d '\\000' | wc -c)\" ] && l=\"$(tail -n 1 -- \"$2\")\" && r=\"$(printf '\\r')\" && [ \"${l%\"$r\"}\" = \"$1\" ]";
const CONTAINS_SCRIPT = "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test ! -L \"$2\" && grep -qF -e \"$1\" -- \"$2\"";
const cwd = "repo/seller-intel";
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Append retest line to README.md",
  why: [{ author: "Rovara member", text: `Add one line to the end of README.md: "${LINE}". No other changes. (Beta release retest 1208g)` }],
  claims: [{ id: "1", text: `README.md ends with the line "${LINE}".`, evidence: [{ kind: "code", path: "repo/seller-intel/README.md", startLine: 282, endLine: 284, anchor: "## License", note: "Current end of file; the new line goes after the last line." }] }],
  notChanging: ["All other README.md content stays as it is.", "No source code or scripts change (src and scripts are untouched)."],
  risks: ["None"], decisions: [], filesChanged: ["repo/seller-intel/README.md"],
  checks: {
    expectOnBase: { "proposed-1": "fail", "proposed-2": "fail", "proposed-3": "pass", "proposed-4": "pass" },
    proposed: [
      { id: "proposed-1", label: "README ends with the new line", command: { executable: "sh", args: ["-c", ENDS_WITH_SCRIPT, "sh", LINE, "README.md"], cwd, timeoutSeconds: 600 } },
      { id: "proposed-2", label: "Committed README holds the new line", command: { executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "README.md"], cwd, timeoutSeconds: 600 } },
      { id: "proposed-3", label: "README keeps its license line", command: { executable: "sh", args: ["-c", CONTAINS_SCRIPT, "sh", "Personal use. Not intended for commercial distribution.", "README.md"], cwd, timeoutSeconds: 600 } },
      { id: "proposed-4", label: "src and scripts unchanged since base", command: { executable: "git", args: ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", "src", "scripts"], cwd, timeoutSeconds: 600 } },
    ],
    proves: { "proposed-1": ["1"], "proposed-2": ["1"], "proposed-3": ["nc1"], "proposed-4": ["nc2"] },
  },
};
// The plan's dry run on the unchanged code as `.quality.json` recorded it (`tried`): proposed-1 failed, proposed-2 and proposed-4 "not-checked" (git is never tried), proposed-3 passed.
// `readPlanSelfCheck` keeps only passed / failed / broken.
const BASE_RUNS = { "proposed-1": "failed", "proposed-3": "passed" } as const;

const PATCH = `@@ -282,3 +282,4 @@ To use this for a different house:\n ## License\n \n Personal use. Not intended for commercial distribution.\n+${LINE}`;
const HOST_FILES = [{ path: "README.md", status: "modified", additions: 1, deletions: 0, patch: PATCH, entry: { head: "file", base: "file" } }] as unknown as ChangeRequestFile[];
const README_AT_HEAD = [...Array.from({ length: 280 }, (_, index) => `Line ${String(index + 1)} of the guide.`), "To use this for a different house:", "## License", "", "Personal use. Not intended for commercial distribution.", LINE].join("\n");
const REPO_FILES: Record<string, string> = {
  "README.md": README_AT_HEAD,
  "CLAUDE.md": "# Seller intel\n\nPython project. Run the collector with scripts/collect.sh.\n",
  ".claude/commands/collect.md": "Run the collector and summarise what it found.\n",
};
const TREE: Record<string, DirectoryRead> = {
  ".claude": { entries: [{ name: "commands", kind: "dir" }], complete: true },
  ".claude/commands": { entries: [{ name: "collect.md", kind: "file" }], complete: true },
};
const HOST = {
  fileAtRevision: async (_repository: unknown, path: string) => REPO_FILES[path],
  pathKind: async (_repository: unknown, path: string) => (path in TREE ? "dir" : path in REPO_FILES ? "file" : "none"),
  directoryEntries: async (_repository: unknown, path: string) => { const read = TREE[path]; if (read === undefined) throw new Error("not a folder"); return read; },
} as unknown as CodeHost;

async function diffTier(): Promise<ReturnType<typeof tierFromDiff>> {
  const read = tierFilesOfRead(REPO, { files: HOST_FILES, complete: true });
  const head = await readHeadFacts([{ host: HOST, repositoryId: REPO, repositoryUrl: "https://github.com/acme/seller-intel.git", number: 12, headSha: HEAD }], read.files, { orgId: "org" });
  return tierFromDiff({ files: read.files, complete: read.complete }, { headSha: HEAD, mergeBase: BASE, at: now, head });
}

const CODE = createCandidateManifest([{ repositoryId: REPO, commitSha: HEAD, treeSha: "e24ed7ebffad7d3af302cad4e9448f9f9709ceb2", baseCommitSha: BASE }]);
function workflowAt(tier: ReturnType<typeof tierFromDiff> | undefined): WorkflowSnapshot {
  // The forecast (made from the plan's files before any code, 00:48:45.930Z), then the tier read from the diff, as the beta task recorded them.
  const forecast = recordTier(undefined, estimateTier({ plannedPaths: ["repo/seller-intel/README.md"] }, { at: "2026-12-09T00:48:45.930Z" })).flow;
  const flow = tier === undefined ? forecast : recordTier(forecast, tier).flow;
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: role === "CRITIC" ? "2c0be7b9-dff6-4deb-aef7-b1e6af542862" : "2c0be7b9-dff6-4deb-aef7-b1e6af542863", candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const proposed = PLAN.checks!.proposed;
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "2ecdfdda-24fe-4c5a-bbbc-54a1f4b1f524", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    // The four results as the beta recorded them (workflow.verification.results): every check passed.
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "7848794c-98fe-41b9-ac2b-a9563d87b65b", recordedAt: "2026-12-09T00:50:43.351Z", results: proposed.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow,
  });
}
const CHANGED = { files: [{ repository: REPO, path: "README.md", added: 1, removed: 0 }], complete: true };
const bodyOf = (workflow: WorkflowSnapshot, options: { plan?: PlanDocument; baseRuns?: Record<string, "passed" | "failed" | "broken">; changed?: typeof CHANGED } = {}) =>
  workflowPullRequestBody({ title: "Docs" }, workflow, "# Plan\n", undefined, { changedFiles: options.changed ?? CHANGED, proof: { plan: options.plan ?? PLAN, planOnly: true, checkBaseRuns: options.baseRuns ?? BASE_RUNS } } as never);
const proofLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";

/** The plan with one more check for requirement 1. */
const withExtraCheck = (check: NonNullable<PlanDocument["checks"]>["proposed"][number]): PlanDocument => ({
  ...PLAN, checks: { ...PLAN.checks!, proposed: [...PLAN.checks!.proposed, check], proves: { ...PLAN.checks!.proves, [check.id]: ["1"] } },
});

describe("beta retest 1208g: a README append whose requirement has a second reader with no base run", () => {
  it("the change is documents only (the precondition #2006 fixed)", async () => {
    expect(isContentOnlyChange(workflowAt(await diffTier()), CHANGED)).toBe(true);
  });

  it("the pull request says 1 of 1 requirements proven, by reading the file the built-in check showed failing on the unchanged code", async () => {
    const body = bodyOf(workflowAt(await diffTier()));
    expect(proofLine(body)).toContain("1 of 1 requirements proven.");
    expect(body).not.toContain("nothing shows it would fail without the change");
  });

  it("the row is proven by reading the file, with both checks as its evidence", () => {
    const table = buildProofTable({ plan: PLAN, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: BASE_RUNS, checkResults: PLAN.checks!.proposed.map((check) => ({ checkId: check.id, status: "PASS" as const })), scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    expect(table.rows).toEqual([expect.objectContaining({ claimId: "1", result: "proven", basis: "file_content", readOnly: true })]);
    expect(table.rows[0]!.evidence.map((item) => item.state)).toEqual(["passed", "passed"]);
  });
});

describe("the owner's rules stay", () => {
  it("no recorded failing base run for any check of the requirement is not proven", async () => {
    const workflow = workflowAt(await diffTier());
    expect(proofLine(bodyOf(workflow, { baseRuns: { "proposed-3": "passed" } }))).toContain("0 of 1 requirements proven.");
    expect(proofLine(bodyOf(workflow, { baseRuns: { "proposed-1": "passed", "proposed-3": "passed" } }))).toContain("0 of 1 requirements proven.");
    expect(proofLine(bodyOf(workflow, { baseRuns: { "proposed-1": "broken", "proposed-3": "passed" } }))).toContain("0 of 1 requirements proven.");
  });

  it("a failing base run the plan did not predict (expectOnBase pass) is not proven", async () => {
    const plan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, expectOnBase: { ...PLAN.checks!.expectOnBase, "proposed-1": "pass" } } };
    expect(proofLine(bodyOf(workflowAt(await diffTier()), { plan }))).toContain("0 of 1 requirements proven.");
  });

  it("a forecast alone (no tier from the diff) is not proven", () => {
    const forecastOnly = workflowAt(undefined);
    expect(isContentOnlyChange(forecastOnly, CHANGED)).toBe(false);
    expect(proofLine(bodyOf(forecastOnly))).toContain("0 of 1 requirements proven.");
  });

  it("a change of a document and code is not proven", async () => {
    const mixed = { files: [...CHANGED.files, { repository: REPO, path: "src/app.py", added: 1, removed: 0 }], complete: true };
    const workflow = workflowAt(await diffTier());
    expect(isContentOnlyChange(workflow, mixed)).toBe(false);
    expect(proofLine(bodyOf(workflow, { changed: mixed }))).toContain("0 of 1 requirements proven.");
  });

  it("a check beside the failing reader that runs code keeps the strict rule", async () => {
    const plan = withExtraCheck({ id: "proposed-5", label: "Docs build", command: { executable: "npm", args: ["run", "docs"], cwd, timeoutSeconds: 600 } });
    const table = buildProofTable({ plan, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: BASE_RUNS, checkResults: plan.checks!.proposed.map((check) => ({ checkId: check.id, status: "PASS" as const })), scenarioRows: [], testProof: undefined, candidateDigest: undefined });
    expect(table.rows[0]).toMatchObject({ result: "passed" });
  });

  it("a second reader whose pass is doubted, or a scenario that passed beside the reader, keeps the strict rule", () => {
    const table = (extra: { doubtedCheckIds?: string[]; plan?: PlanDocument; scenarioRows?: Array<{ scenarioId: string; title: string; status: "PASSED" }> }) => buildProofTable({
      plan: extra.plan ?? PLAN, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: BASE_RUNS, checkResults: PLAN.checks!.proposed.map((check) => ({ checkId: check.id, status: "PASS" as const })),
      scenarioRows: extra.scenarioRows ?? [], testProof: undefined, candidateDigest: undefined, ...(extra.doubtedCheckIds === undefined ? {} : { doubtedCheckIds: extra.doubtedCheckIds }),
    }).rows[0]!;
    expect(table({ doubtedCheckIds: ["proposed-2"] }).result).not.toBe("proven");
    expect(table({ plan: { ...PLAN, scenarioProves: { "readme-shown": ["1"] } }, scenarioRows: [{ scenarioId: "readme-shown", title: "The README is shown", status: "PASSED" }] }).result).toBe("passed");
  });

  it("a second reader that failed, or did not run, is never hidden by the proof beside it", () => {
    const run = (status: "FAILED" | "UNKNOWN") => buildProofTable({ plan: PLAN, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: BASE_RUNS, checkResults: PLAN.checks!.proposed.map((check) => ({ checkId: check.id, status: check.id === "proposed-2" ? status : ("PASS" as const) })), scenarioRows: [], testProof: undefined, candidateDigest: undefined }).rows[0]!;
    expect(run("FAILED").result).toBe("failed");
    expect(run("UNKNOWN").result).not.toBe("proven");
  });
});

// Review of #2009: the checks beside the failing reader need only "read files" (`isStaticReaderCommand`), so that rule must not take a command that runs a program for a reader.
describe("a check that only looks like a reader runs a program, so it is never a reader", () => {
  const sh = (script: string) => ({ executable: "sh", args: ["-c", script] });
  it.each([
    ["git grep with a pager (-O)", { executable: "git", args: ["grep", "-O./run.sh", "x", "HEAD", "--", "README.md"] }],
    ["git grep --open-files-in-pager", { executable: "git", args: ["grep", "--open-files-in-pager=./run.sh", "x"] }],
    ["git -c core.fsmonitor status", { executable: "git", args: ["-c", "core.fsmonitor=./run.sh", "status"] }],
    ["git -c diff.external diff", { executable: "git", args: ["-c", "diff.external=./run.sh", "diff", "HEAD~1"] }],
    ["git --config-env", { executable: "git", args: ["--config-env=core.pager=X", "log", "-p"] }],
    ["git --git-dir", { executable: "git", args: ["--git-dir=docs/x", "grep", "y"] }],
    ["git diff --ext-diff", { executable: "git", args: ["diff", "--ext-diff", "HEAD~1"] }],
    ["git show --textconv", { executable: "git", args: ["show", "--textconv", "HEAD:README.md"] }],
    ["git log --output", { executable: "git", args: ["log", "--output=README.md"] }],
    ["an environment assignment before git", sh("GIT_EXTERNAL_DIFF=./run.sh git diff HEAD~1")],
    ["git config from the environment", sh("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=./run.sh git status")],
    ["a PATH set before a reader", sh("PATH=.:$PATH; grep -q x README.md")],
    ["BASH_ENV before an inner shell", sh("BASH_ENV=./run.sh bash -c 'cat README.md'")],
    ["the repository's own grep", { executable: "./grep", args: ["x", "README.md"] }],
    ["the repository's own shell", { executable: "./sh", args: ["-c", "cat README.md"] }],
    ["rg --pre", { executable: "rg", args: ["--pre", "./run.sh", "x", "README.md"] }],
    ["sort --compress-program", { executable: "sort", args: ["-S1", "--compress-program=./run.sh", "README.md"] }],
    ["sort -o", { executable: "sort", args: ["-o", "README.md", "README.md"] }],
    ["sed's e command", { executable: "sed", args: ["-n", "1e ./run.sh", "README.md"] }],
    ["sed's e flag", { executable: "sed", args: ["-n", "s/.*/.\\/run.sh/ep", "README.md"] }],
    ["sed's w command", { executable: "sed", args: ["-n", "1w out", "README.md"] }],
    ["sed -f", { executable: "sed", args: ["-f", "x.sed", "README.md"] }],
    ["awk piping to a command in a variable", { executable: "awk", args: ["BEGIN{c=\"./run.sh\"; print \"x\" | c}"] }],
    ["awk writing a file", { executable: "awk", args: ["{print $0 > \"README.md\"}", "x"] }],
    ["awk -f", { executable: "awk", args: ["-f", "x.awk", "README.md"] }],
    ["find -fls", { executable: "find", args: [".", "-fls", "out"] }],
  ])("%s", (_name, command) => {
    expect(isStaticReaderCommand(command)).toBe(false);
  });

  it.each([
    ["git grep at HEAD (the beta check)", { executable: "git", args: ["grep", "-q", "-F", LINE, "HEAD", "--", "README.md"] }],
    ["git -C a folder", { executable: "git", args: ["-C", "repo/a", "grep", "-q", "x", "HEAD", "--", "README.md"] }],
    ["git --no-pager log", { executable: "git", args: ["--no-pager", "log", "-1", "--", "README.md"] }],
    ["git diff --quiet", { executable: "git", args: ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", "src"] }],
    ["a system grep by path", { executable: "/usr/bin/grep", args: ["-q", "x", "README.md"] }],
    ["a locale before grep", sh("LC_ALL=C grep -q x README.md")],
    ["sed -n with a range", { executable: "sed", args: ["-n", "/^## Use/,/^## /p", "README.md"] }],
    ["sed -n s///p", { executable: "sed", args: ["-n", "s/one/two/p", "README.md"] }],
    ["awk NR>1", { executable: "awk", args: ["NR>1", "README.md"] }],
    ["sort -u", { executable: "sort", args: ["-u", "README.md"] }],
  ])("still a reader: %s", (_name, command) => {
    expect(isStaticReaderCommand(command)).toBe(true);
  });

  const tableWith = (plan: PlanDocument, baseRuns: Record<string, "passed" | "failed"> = BASE_RUNS) => buildProofTable({
    plan, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: baseRuns,
    checkResults: plan.checks!.proposed.map((check) => ({ checkId: check.id, status: "PASS" as const })), scenarioRows: [], testProof: undefined, candidateDigest: undefined,
  }).rows[0]!;

  it("a check beside the failing reader that hides a program behind git options keeps the strict rule", () => {
    for (const command of [{ executable: "git", args: ["-c", "core.fsmonitor=./run.sh", "status"] }, { executable: "git", args: ["grep", "-O./run.sh", LINE, "--", "README.md"] }]) {
      expect(tableWith(withExtraCheck({ id: "proposed-5", label: "Status", command: { ...command, cwd, timeoutSeconds: 600 } })).result).toBe("passed");
    }
  });

  it("extra readers that assert nothing (cat, test -f) neither give nor take the proof: without a failing reader the row is not proven", () => {
    const trivial = [
      { id: "proposed-5", label: "Show the README", command: { executable: "cat", args: ["README.md"], cwd, timeoutSeconds: 600 } },
      { id: "proposed-6", label: "README is there", command: { executable: "test", args: ["-f", "README.md"], cwd, timeoutSeconds: 600 } },
    ];
    const plan = trivial.reduce<PlanDocument>((current, check) => ({ ...current, checks: { ...current.checks!, proposed: [...current.checks!.proposed, check], proves: { ...current.checks!.proves, [check.id]: ["1"] } } }), PLAN);
    expect(tableWith(plan).result).toBe("proven");
    expect(tableWith(plan, { "proposed-3": "passed" }).result).toBe("passed");
    // A trivial reader predicted and recorded failing on the unchanged code is still the only thing that can carry the proof; one that passes there (README.md was always there) carries nothing.
    const onlyTrivial: PlanDocument = { ...plan, checks: { ...plan.checks!, expectOnBase: { ...plan.checks!.expectOnBase, "proposed-5": "fail", "proposed-6": "fail" }, proves: { ...plan.checks!.proves, "proposed-1": ["nc1"], "proposed-2": ["nc1"] } } };
    expect(tableWith(onlyTrivial, { "proposed-3": "passed", "proposed-5": "passed", "proposed-6": "passed" }).result).toBe("passed");
  });
});

// The follow-up #2009 named: the plan self-check ran before the tier estimate was written (00:48:45.810Z against .930Z), so a first README plan was called "static-only" and spent its one revision.
describe("the plan self-check reads the plan's own tier, not the task's tier from before the plan", () => {
  const operation = (taskId: string): OperationRecord => ({
    pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
    kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
  } as unknown as OperationRecord);
  async function settle(evidencePaths: readonly string[], flow?: WorkflowSnapshot["flow"]) {
    const h = createHarness();
    await h.registerProject();
    const created = createWorkflowSnapshot({
      taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
    });
    const workflow = flow === undefined ? created : { ...created, flow };
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w" } as unknown as TaskRecord;
    const claims = [{ id: "1", text: `README.md ends with the line "${LINE}".`, evidence: evidencePaths.map((path) => ({ kind: "code" as const, path, startLine: 1, endLine: 2, note: "The file." })) }];
    const checks = { checks: [{ label: "README has the new line", cwd: "repo/demo", kind: "file-contains", path: "README.md", text: LINE, proves: ["1", "nc1"], expectOnBase: "fail" }], none_reason: null };
    const answer = { content: planAnswer(planDocument({ claims, decisions: [], notChanging: ["None"] }), { checks: checks as never }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
    return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation: operation(task.taskId), answer });
  }

  it("a first plan that changes only README.md is taken as it is: no 'static-only' revision is spent", async () => {
    const result = await settle(["repo/demo/README.md"]);
    expect(result.kind === "plan_again" ? result.prompt : result.kind).toBe("planned");
  });

  it("a plan that also names code is still sent back for a claim proved only by reading", async () => {
    const result = await settle(["repo/demo/README.md", "repo/demo/src/app.py"]);
    expect(result.kind === "plan_again" ? result.prompt : result.kind).toContain("claim-static-only");
  });

  it("a tier from a diff with code stands: a README-only revision of that task is not documents only", async () => {
    const real = recordTier(undefined, { level: "standard", kinds: ["code_config", "docs"], source: "diff", reasons: [], at: now } as never).flow;
    const result = await settle(["repo/demo/README.md"], real);
    expect(result.kind === "plan_again" ? result.prompt : result.kind).toContain("claim-static-only");
  });
});
