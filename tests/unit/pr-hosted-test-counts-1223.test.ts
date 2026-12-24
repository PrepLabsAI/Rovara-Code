// PRC 12-23 (DEEP-CHECK-FX4-1223 issue 5). A hosted description never gets a Testing view (`context.testing` has no producer on that path), so its Checks table is written from `checkRowsOf`, which never read the per-test pack:
// real pull requests said "passed" with no count while the goldens (which build the Testing view themselves) said "176 passed". `checkRowsOf` now takes the pack, through the one FX3 mapping, whole or nothing, and only adds
// `passedTests` to a passed row. These cases are the hosted wiring (no Testing view; the pack rides in `proof.runPack`) and the fail-closed edges.
import { describe, expect, it } from "vitest";
import type { EvidencePack, WorkflowSnapshot } from "@agentx/contracts";
import { checkRowsOf } from "../../packages/broker/src/core/proof/pull-request-layout.js";
import type { PullRequestBodyContext } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { exceptionsScenario, greenScenario, SCENARIO_PLAN_TEXT, SCENARIO_SESSION, SCENARIO_TASK } from "../support/pr-body-scenarios.js";

const hosted = () => {
  const scenario = greenScenario("today", {}, true);
  const { workflow, context } = scenario.inputs;
  return { scenario, workflow, context, pack: context.proof!.runPack as EvidencePack };
};
const bodyOf = (workflow: WorkflowSnapshot, context: PullRequestBodyContext): string => workflowPullRequestBody(SCENARIO_TASK, workflow, SCENARIO_PLAN_TEXT(), SCENARIO_SESSION, context, []);
const withoutPack = (context: PullRequestBodyContext): PullRequestBodyContext => ({ ...context, proof: { ...context.proof!, runPack: undefined } });
const statusesOf = (rows: ReturnType<typeof checkRowsOf>) => rows.map(({ label, status, reason }) => ({ label, status, reason }));

describe("a hosted description shows the per-test counts", () => {
  // Kills: the table falling back to rows that never read the pack (the beta result: "Tests · npm run test · passed", no count).
  it("the hosted shape has no Testing view and its description says the counts", () => {
    const { context, workflow, pack } = hosted();
    expect(context.testing).toBeUndefined();
    expect(context.proof?.evidence).toBeUndefined();
    const body = bodyOf(workflow, context);
    // The drawer's summary (the verdict's) and the table (the layout's) read the same rows.
    expect(body).toContain("<summary>Checks: 4 of 4 passed (214 tests)</summary>");
    expect(body).toContain("| Unit tests | `npm test` | ✅ 176 passed |");
    expect(body).toContain("| Integration tests | `npm run test:integration` | ✅ 38 passed |");
    expect(checkRowsOf(workflow, pack).map((row) => row.passedTests)).toEqual([176, 38, undefined, undefined]);
  });

  // Kills: a count added to a row that did not pass, or a status read from the pack. Statuses and reasons are exactly what they were without the pack.
  it("only counts are added: every status and reason is as without the pack, in both scenarios", () => {
    const { workflow, pack } = hosted();
    expect(statusesOf(checkRowsOf(workflow, pack))).toEqual(statusesOf(checkRowsOf(workflow)));
    const failing = exceptionsScenario().inputs;
    const failingPack = failing.context.proof!.evidence!.pack!;
    const rows = checkRowsOf(failing.workflow, failingPack);
    expect(statusesOf(rows)).toEqual(statusesOf(checkRowsOf(failing.workflow)));
    expect(rows.find((row) => row.status === "failed")).not.toHaveProperty("passedTests");
    expect(rows.find((row) => row.status === "passed")).toHaveProperty("passedTests", 181);
  });

  // Kills: a throwing, missing or unmapped pack changing anything but the counts.
  it("no pack: the description is exactly as before, bare passed", () => {
    const { workflow, context, pack } = hosted();
    const bare = bodyOf(workflow, withoutPack(context));
    expect(bare).toContain("| Unit tests | `npm test` | ✅ passed |");
    expect(bare).not.toMatch(/\d+ passed \|/u);
    expect(checkRowsOf(workflow, undefined)).toEqual(checkRowsOf(workflow));
    // the same table with the pack differs only in the counts
    expect(bodyOf(workflow, context).replace(/ (176|38) passed \|/gu, " passed |").replace(/ \(214 tests\)/u, "")).toContain("✅ passed |");
    expect(pack.checks).toHaveLength(4);
  });

  // Kills: the mapping read by position or by plan id, or per row (FX3: whole or nothing).
  it.each([
    ["a pack with one check fewer", (pack: EvidencePack): EvidencePack => ({ ...pack, checks: pack.checks.slice(0, 3) })],
    ["a pack with one check too many", (pack: EvidencePack): EvidencePack => ({ ...pack, checks: [...pack.checks, { ...pack.checks[0]!, checkId: "readiness:4" }] })],
    ["a pack keyed by plan ids", (pack: EvidencePack): EvidencePack => ({ ...pack, checks: pack.checks.map((check, index) => ({ ...check, checkId: ["unit", "int", "lint", "types"][index]! })) })],
    ["a pack naming a check twice", (pack: EvidencePack): EvidencePack => ({ ...pack, checks: pack.checks.map((check, index) => (index === 1 ? { ...check, checkId: "readiness:0" } : check)) })],
    ["a non-canonical id", (pack: EvidencePack): EvidencePack => ({ ...pack, checks: pack.checks.map((check, index) => (index === 0 ? { ...check, checkId: "readiness:00" } : check)) })],
  ])("%s gives no count on any row", (_name, make) => {
    const { workflow, pack } = hosted();
    const rows = checkRowsOf(workflow, make(pack));
    expect(rows.some((row) => row.passedTests !== undefined)).toBe(false);
    expect(statusesOf(rows)).toEqual(statusesOf(checkRowsOf(workflow)));
  });

  // Kills: a pack of the previous code printing its counts on this code (`runPackOf` binds the pack to the candidate digest).
  it("a pack for other code is not read by the description", () => {
    const { workflow, context, pack } = hosted();
    const other = { ...context, proof: { ...context.proof!, runPack: { ...pack, candidateDigest: "f".repeat(64) } } };
    expect(bodyOf(workflow, other)).toBe(bodyOf(workflow, withoutPack(context)));
  });

  // Kills: results recorded for other code lending their ids to this code's pack.
  it("results recorded for other code map nothing", () => {
    const { workflow, pack } = hosted();
    const stale = { ...workflow, verification: { ...workflow.verification!, candidateDigest: "e".repeat(64) } } as WorkflowSnapshot;
    expect(checkRowsOf(stale, pack).some((row) => row.passedTests !== undefined)).toBe(false);
  });

  // Kills: a count printed for a check whose own report says it did not pass (a count may never say more than was proven; the recorded result stays the status).
  it.each([
    ["a check the pack reads failed", (check: EvidencePack["checks"][number]) => ({ ...check, after: "failed" as const })],
    ["a check with a failed test", (check: EvidencePack["checks"][number]) => ({ ...check, tests: { ...check.tests!, failed: 1, total: check.tests!.total + 1 } })],
    ["a check with an errored test", (check: EvidencePack["checks"][number]) => ({ ...check, tests: { ...check.tests!, errored: 1, total: check.tests!.total + 1 } })],
  ])("%s gives that row no count, the others keep theirs", (_name, make) => {
    const { workflow, pack } = hosted();
    const rows = checkRowsOf(workflow, { ...pack, checks: pack.checks.map((check, index) => (index === 0 ? make(check) : check)) });
    expect(rows.map((row) => row.passedTests)).toEqual([undefined, 38, undefined, undefined]);
    expect(statusesOf(rows)).toEqual(statusesOf(checkRowsOf(workflow)));
  });
});
