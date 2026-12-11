// journey-gate: 1
// Gap lane 1 "proof truth": ONE proof record feeds the pull request and the task page. The planner's plan (three numbered lines: 1, 1.1 and 2) goes through the worker's result to the proof record, and the pull request's body
// and the task view say the same requirement rows, states and counts.
import { afterEach, describe, expect, it } from "vitest";
import { createJourneyWorld, type JourneyWorld } from "./harness/hosted-core.js";
import { buildUntilPullRequest, planUntilCard, startTask } from "./harness/task.js";
import { hostedProofLineOf } from "../../packages/broker/src/core-host/proof-line.js";
import { proofReasonOf, proofShownWords, shownProofStateOf, type ProofSummary } from "@agentx/contracts";
import { planAnswer, planDocument } from "../support/plan-documents.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

/** Three numbered lines: 1, its criterion 1.1, and 2. Checks that run code prove 1.1 and 2. */
const THREE_LINES = planAnswer(
  planDocument({ title: "Add the health endpoint", claims: [
    { id: "1", text: "The service answers /health.", children: [{ id: "1.1", text: "The change is in health.txt, and tests/health.test.ts covers it." }] },
    { id: "2", text: "The service answers /health quickly." },
  ] }),
  { checks: { checks: [{ label: "node runs", cwd: "repo/demo", executable: "node", args: ["--version"], proves: ["1.1", "2", "nc1"] }], none_reason: null } },
);

/** The pull request's requirement table as rows: the id, the result's state word and the reason after it. */
function tableRowsOf(body: string): Array<{ id: string; state: string; reason: string }> {
  return body.split("\n").flatMap((line) => {
    const cells = /^\| (\S+): .* \| .* \| (.*) \|$/u.exec(line);
    if (cells === null || cells[1] === "Requirement") return [];
    const result = cells[2]!.replace(/^[^A-Za-z]+/u, "");
    const [state = "", ...rest] = result.split(": ");
    return [{ id: cells[1]!, state, reason: rest.join(": ") }];
  });
}

describe("journey: one proof record, two surfaces", () => {
  it("a plan of 1, 1.1 and 2 reads three requirements, with the same rows, states and reasons, in the pull request, the task view and the channel line", async () => {
    world = await createJourneyWorld();
    const taskId = await startTask(world);
    await planUntilCard(world, taskId, { plan: THREE_LINES });
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    const body = pullRequest.draft.body ?? "";
    const read = await world.maya("GET", `/v1/dev/tasks/${taskId}`);
    const view = (read.body.task as { view: { proof: ProofSummary & { summary?: { counts: { total: number; proven: number } } }; proofHere: string; wait?: { code: string } } }).view;

    // the same rows: every numbered line (1, 1.1 and 2), in the plan's order
    const rows = tableRowsOf(body);
    expect(rows.map((row) => row.id)).toEqual(["1", "1.1", "2"]);
    expect(view.proof.requirements.map((requirement) => requirement.id)).toEqual(["1", "1.1", "2"]);
    // the same states and the same reasons, row by row
    for (const row of rows) {
      const requirement = view.proof.requirements.find((entry) => entry.id === row.id)!;
      expect(row.state, `row ${row.id}'s state`).toBe(proofShownWords(shownProofStateOf(requirement.status)));
      expect(row.reason, `row ${row.id}'s reason`).toBe(proofReasonOf(requirement.reason));
    }
    // the same count, in the words of each surface: 3 requirements, none proven
    expect(view.proof.summary?.counts).toMatchObject({ total: 3, proven: 0 });
    expect(body).toContain("0 of 3 requirements proven");
    expect(view.proof.summary?.safe).toContain("0 of 3 requirements proven");
    const flow = world.harness.runtime.flow.deps;
    const line = await hostedProofLineOf(flow)(flow.companyId, taskId);
    expect(line, "the channel line").toContain("3 requirements");
    // a channel and a ticket are read by everyone: the line names no check and no file
    for (const leaked of ["node runs", "health.txt", "tests/health.test.ts", "node --version"]) expect(line, `the channel line leaks "${leaked}"`).not.toContain(leaked);
    // the page's own sentence about what the proof here is, from the same record
    expect(view.proofHere).toBe("Proof here: tests.");
    world.proof.assertAllCore();
  }, 180_000);
});
