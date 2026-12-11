// ONE-PLAN 1211: every channel shows the ONE proof record. The notifier's view is assembled with the proof the task page reads (`proofSummaryOfTask`), so a Linear activity or a Slack message never says a proof line the page contradicts.
import { describe, expect, it, vi } from "vitest";
import { EMPTY_PROOF, proofLineForChannels, type ProofSummary, type TaskViewCore } from "@agentx/contracts";
import { hostedNotifier } from "../../packages/broker/src/aws/hosted-notifier.js";
import { rememberLinearSession } from "../../packages/broker/src/core/notifier/index.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import type { LinearAgentActivityInput } from "../../packages/broker/src/plugins/tracker/linear/api.js";
import { COMPANY } from "../support/task-flow-harness.js";
import { TASK_ID, seed } from "../support/task-actions-world.js";

/** The proof record the task page reads, as the test's stand-in: one requirement, proven by a test. The checks-only fallback a view without it gets says something else. */
const PAGE_PROOF = { level: "proven", requirements: [{ id: "r1", text: "x", status: "proven", evidence: [{ kind: "test", label: "refund suite", detail: "" }] }], checks: [], pictures: [], notChecked: [] } as unknown as ProofSummary;
const asked: string[] = [];
vi.mock("../../packages/broker/src/core/build-step/requirement-proof.js", async (original) => ({
  ...await original<object>(),
  proofSummaryOfTask: async (_deps: unknown, task: { taskId: string }) => { asked.push(task.taskId); return PAGE_PROOF; },
}));

const DONE = { stage: "done", status: "done", outcome: "merged", headline: "Merged.", move: { who: "nobody" }, secondary: [] } as unknown as TaskViewCore;

describe("the notifier's view carries the task page's proof record", () => {
  it("a Linear activity says the proof line of the record `proofSummaryOfTask` builds, which is not the checks-only summary a view without it falls back to", async () => {
    const sessionId = taskSessionId(TASK_ID);
    const w = await seed({ task: { sessionId } });
    await rememberLinearSession(w.h.store, COMPANY, { sessionId, linearSessionId: "lin-1" }, () => w.h.clock.now);
    const page = PAGE_PROOF;
    expect(proofLineForChannels(page)).not.toBe(proofLineForChannels(EMPTY_PROOF));
    const calls: LinearAgentActivityInput[] = [];
    const notifier = hostedNotifier({
      companyId: COMPANY, store: w.h.store, flow: w.h.deps, origin: () => "https://app.example.test",
      linearActivity: async (input) => { calls.push(input); return true; },
      ownerStanding: async () => ({ view: DONE, prChecks: "none", standing: {} as never, statusView: {} as never }), now: () => w.h.clock.now, log: () => undefined,
    });
    await notifier.notify(TASK_ID);
    const said = calls.map((call) => ("body" in call ? call.body : "")).join("\n");
    expect(asked).toContain(TASK_ID);
    expect(said).toContain(proofLineForChannels(page)!);
  });
});
