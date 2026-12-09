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

  it("a second reader that failed, or did not run, is never hidden by the proof beside it", () => {
    const run = (status: "FAILED" | "UNKNOWN") => buildProofTable({ plan: PLAN, docsOnly: true, changedDocuments: ["README.md"], checkBaseRuns: BASE_RUNS, checkResults: PLAN.checks!.proposed.map((check) => ({ checkId: check.id, status: check.id === "proposed-2" ? status : ("PASS" as const) })), scenarioRows: [], testProof: undefined, candidateDigest: undefined }).rows[0]!;
    expect(run("FAILED").result).toBe("failed");
    expect(run("UNKNOWN").result).not.toBe("proven");
  });
});
