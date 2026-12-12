// Beta 1208e (Slack Quick task, documents only): "Add one line to the end of README.md". The plan proved it with Rovara's own built-in `file-ends-with` check (#1993's script), the check passed, and the pull request said
// "No tests ran. 0 of 1 requirements proven. 1 not tested (its checks only read files; nothing ran the code)".
// The built-in script IS read as a reader of README.md (`builtinFileCheckOf` runs before the shell parser), so recognition was not the cause. Two things were:
//   1. No diff tier was recorded: the broker's read of the pull request's changed files ran out of its pass allowance (GithubBudgetExhaustedError), and the description was built from the forecast. With only a forecast
//      the proof stays strict by design (#1870: readme-proof-1204.test.ts, core-proof-file-content-1204.test.ts): "not tested". Not changed here.
//   2. Since #1995 reading proves only with a RECORDED failing run on the unchanged code. The planning worker skipped its whole dry run while the install was pending, and a Quick task plans before its install, so the
//      record said "None of the proposed checks were tried": even with the diff tier the row could only be "checked, not proven". The worker now tries the built-in file checks then (worker-plan-dry-run.test.ts).
// This file runs the real data flow: the stored plan's exact commands, the dry-run report the worker sends for them, the self-check record the broker writes and reads back, and the description.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, builtinFileCheckOf, planDryRunCommandSha256, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { estimateTier, factKey, recordTier, tierFromDiff, type TierFile } from "../../packages/broker/src/core/decisions/change-tier.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { isStaticReaderCommand, readerArgumentsUnchecked } from "../../packages/broker/src/developer/plan-quality.js";
import { commandNamesDocument } from "../../packages/broker/src/core/proof/content-only.js";
import { readPlanDryRunOutcome } from "../../packages/broker/src/developer/plan-dry-run-results.js";
import { readPlanSelfCheck } from "../../packages/broker/src/developer/plan-self-check.js";
import { PLAN_DRY_RUN_FEATURE } from "../../packages/contracts/src/index.js";
import { withPlainEntries } from "../support/tier-entries.js";

const now = "2026-12-08T19:22:29.000Z";
const HEAD = "f".repeat(40);
const CODE = createCandidateManifest([{ repositoryId: "sample-docs", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample-docs";
const LINE = "Slack proof retest 1208e";
const LICENSE = "Licensed under the MIT license.";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// The two commands exactly as the beta plan document stored them (`checks.proposed[].command.args`).
const STORED_ENDS_WITH = ["-c", "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test -f \"$2\" && test -r \"$2\" && test ! -L \"$2\" && [ \"$(tail -n 1 -- \"$2\" | wc -c)\" -eq \"$(tail -n 1 -- \"$2\" | tr -d '\\000' | wc -c)\" ] && l=\"$(tail -n 1 -- \"$2\")\" && r=\"$(printf '\\r')\" && [ \"${l%\"$r\"}\" = \"$1\" ]", "sh", LINE, "README.md"];
const STORED_CONTAINS = ["-c", "p=\"$2\"; while [ \"$p\" != \"${p%/*}\" ]; do p=\"${p%/*}\"; test ! -L \"$p\" || exit 1; done; test ! -L \"$2\" && grep -qF -e \"$1\" -- \"$2\"", "sh", LICENSE, "README.md"];

type Command = { cwd: string; executable: string; args: string[]; timeoutSeconds: number };
const check = (id: string, label: string, args: readonly string[]): { id: string; label: string; command: Command } => ({ id, label, command: { cwd, executable: "sh", args: [...args], timeoutSeconds: 600 } });
const ENDS = check("proposed-1", "README ends with the new line", STORED_ENDS_WITH);
const KEEPS = check("proposed-2", "README keeps License line", STORED_CONTAINS);
const PLAN = {
  schemaVersion: 1, title: "Append retest line to README.md", why: [{ text: "Add one line.", author: "A member" }], claims: [{ id: "1", text: `README.md ends with the line "${LINE}".` }],
  notChanging: ["The existing README.md content, including the License section, stays as it is."], risks: ["None"], decisions: [], filesChanged: [`${cwd}/README.md`],
  checks: { proposed: [ENDS, KEEPS], proves: { "proposed-1": ["1"], "proposed-2": ["nc1"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" } },
} as PlanDocument;

const hostFile = (path: string, added: string[]): TierFile => ({ path, status: "modified", additions: added.length, deletions: 0, patch: `@@ -282,3 +282,${3 + added.length} @@\n ## License\n\n ${LICENSE}\n${added.map((line) => `+${line}`).join("\n")}` });
const DIFF_TIER = tierFromDiff(withPlainEntries({ files: [hostFile("README.md", [LINE])], complete: true }), { headSha: HEAD, at: now, head: { text: new Map([[factKey(undefined, "README.md"), `## License\n\n${LICENSE}\n${LINE}`]]) } });
const FORECAST = recordTier(undefined, estimateTier({ plannedPaths: [`${cwd}/README.md`] }, { at: now })).flow;
const DOCS_FLOW = recordTier(FORECAST, DIFF_TIER).flow;

function workflowWith(flow: unknown): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [ENDS, KEEPS] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow,
  });
}
const README_CHANGED = { files: [{ repository: "sample-docs", path: "README.md", added: 1, removed: 0 }], complete: true };

const PLAN_TEXT = "the plan as the planner saved it";
const ARTIFACT_SHA = "c".repeat(64);
/**
 * The broker's side of the dry run for the stored commands: the worker's report (`classes`, one per check, matched by the command's digest; undefined = no report, as beta's planning run sent none), read by
 * `readPlanDryRunOutcome`, written in the self-check record and read back (`readPlanSelfCheck(...).tried` is the description's `checkBaseRuns`).
 */
function recordedBaseRuns(classes: readonly ("failed" | "passed")[] | undefined) {
  const events = classes === undefined ? [] : [{ type: "progress", payload: { planDryRun: { schemaVersion: "workflow-plan-dry-run/v1", status: "COMPLETE", planSha256: sha256(PLAN_TEXT), totalMs: 5,
    checks: [ENDS, KEEPS].map((item, index) => ({ commandSha256: planDryRunCommandSha256(item.command), class: classes[index]!, durationMs: 1 })) } } }];
  const outcome = readPlanDryRunOutcome({ events, planText: PLAN_TEXT, proposed: [ENDS, KEEPS], workerFeatures: [PLAN_DRY_RUN_FEATURE] });
  const tried = outcome.status === "TRIED" ? outcome.results.map((result) => ({ checkId: result.checkId, class: result.class })) : [];
  const record = { schemaVersion: 1, status: "checked", artifactId: randomUUID(), artifactSha256: ARTIFACT_SHA, checkedAt: now, findings: [], notes: [], autoRevisions: 0, ...(tried.length === 0 ? {} : { tried }) };
  return readPlanSelfCheck(JSON.stringify(record), ARTIFACT_SHA).tried;
}

function bodyOf(flow: unknown, baseRuns: Record<string, string>): string {
  return workflowPullRequestBody({ title: "Docs" }, workflowWith(flow), "# Plan\n", undefined,
    { changedFiles: README_CHANGED, proof: { plan: PLAN, planOnly: true, ...(Object.keys(baseRuns).length === 0 ? {} : { checkBaseRuns: baseRuns }) } } as never);
}
const headline = (body: string) => body.split("\n").find((line) => line.startsWith("## ")) ?? "";
const provenLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";
const row = (body: string) => body.split("\n").find((line) => line.startsWith("| 1: ")) ?? "";

describe("the stored command is read as Rovara's built-in file check, a reader of README.md", () => {
  it("the stored arguments are exactly what Rovara writes, and every reader rule takes them as the built-in check of README.md", () => {
    expect(builtinFileCheckCommand({ kind: "file-ends-with", cwd, path: "README.md", text: LINE }).args).toEqual(STORED_ENDS_WITH);
    expect(builtinFileCheckCommand({ kind: "file-contains", cwd, path: "README.md", text: LICENSE }).args).toEqual(STORED_CONTAINS);
    expect(builtinFileCheckOf(ENDS.command)).toEqual({ kind: "file-ends-with", text: LINE, path: "README.md" });
    expect(isStaticReaderCommand(ENDS.command)).toBe(true);
    expect(readerArgumentsUnchecked(ENDS.command)).toBe(false);
    expect(commandNamesDocument(ENDS.command, ["README.md"])).toBe(true);
    expect(commandNamesDocument(ENDS.command, ["NOTES.md"])).toBe(false);
  });
});

describe("a documents-only README append (diff tier recorded) and the plan's dry run", () => {
  it("with a recorded failing run of the built-in check on the unchanged code: 1 of 1 proven by reading the file", () => {
    const baseRuns = recordedBaseRuns(["failed", "passed"]);
    expect(baseRuns).toEqual({ "proposed-1": "failed", "proposed-2": "passed" });
    const body = bodyOf(DOCS_FLOW, baseRuns);
    expect(headline(body)).toContain("1 of 1 requirements proven. Proven: file contents read.");
    expect(provenLine(body)).toContain("1 of 1 requirements proven.");
    expect(row(body)).toContain("✅ Proven: file contents read");
  });

  it("with no dry-run report (beta's planning run, made before the install, sent none): checked, not proven, with #1995's reason", () => {
    const baseRuns = recordedBaseRuns(undefined);
    expect(baseRuns).toEqual({});
    const body = bodyOf(DOCS_FLOW, baseRuns);
    expect(provenLine(body)).toContain("0 of 1 requirements proven. 1 not proven (it passed, but nothing shows it would fail without the change).");
    expect(row(body)).toContain("Not proven: it passed, but nothing shows it would fail without the change");
    expect(body).not.toContain("its checks only read files");
  });

  it("a built-in check that PASSED on the unchanged code proves nothing", () => {
    const body = bodyOf(DOCS_FLOW, recordedBaseRuns(["passed", "passed"]));
    expect(provenLine(body)).toContain("0 of 1 requirements proven.");
    expect(row(body)).not.toContain("✅");
  });

  it("beta's own state: no diff tier (only the forecast) stays strict by design (#1870), whatever the dry run recorded", () => {
    const body = bodyOf(FORECAST, recordedBaseRuns(["failed", "passed"]));
    expect(provenLine(body)).toContain("0 of 1 requirements proven. Not proven: no check covers 1 requirement.");
    expect(body).toContain("its checks only read files; nothing ran the code");
  });
});
