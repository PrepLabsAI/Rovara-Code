// OP-RULES2 1228: the coding run of an approved plan carries the plan's test names (the wiring of `withPlannedTestNames` into the step that starts coding), in the prompt and in the plan kept for compaction.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OPERATION_PROMPT_MAX_BYTES, WORKER_INVOCATION_FEATURES, canonicalJson, plannedLinksOf, plannedTestsIn, type JsonValue, type WorkflowSnapshot } from "@agentx/contracts";
import { startChecksRerun, startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { workspaceOperations, readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { strengthenProblemLines, testStrengthItem, type StrengthenNeed } from "../../packages/broker/src/core/build-step/test-strengthening-evidence.js";
import { ciFixPromptWithoutOutput } from "../../packages/broker/src/core/ci-fix/ci-fix.js";
import { conflictFixPrompt } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { NO_PUBLISH_NOTE } from "../../packages/broker/src/core/build-step/prompts.js";
import { sessionNoteItems } from "../../packages/broker/src/core/sessions/notes.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const PLAN = canonicalJson({
  schemaVersion: 1, title: "Add tax", why: [{ text: "w", author: "A" }], claims: [{ id: "1", text: "The cart total adds tax." }], notChanging: ["none"], risks: ["none"], decisions: [],
  provesTests: { "1": ["src/cart.test.ts::cart total adds tax"] },
});

async function dispatched(plan: string, ownerNote?: string, lines: string[] = [], round?: { needs: StrengthenNeed[]; keepIds: string[]; lost?: boolean; as?: "ci" | "conflict" | "checks" | "plan"; message?: string }): Promise<{ prompt: string; approved: string }> {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  await h.registerProject(definition);
  h.deps.log = (entry: unknown) => { lines.push(JSON.stringify(entry)); };
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Change", workflow: true, workflowPath: "QUICK" });
  const answered = new Set<string>();
  for (let round = 0; round < 8; round++) {
    const current = (await readWorkspace(h.deps, started.task.workspaceId))!;
    if (current.status === "READY" && current.activeOperationId === null) break;
    await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(70);
    const after = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const job = after.machine === undefined ? undefined : h.machines.delivered(after.machine.machineId).find((entry) => !answered.has(entry.operationId));
    if (job === undefined) continue; answered.add(job.operationId);
    await h.flow.recordResult({ workspaceId: after.id, operationId: job.operationId, fence: job.fence ?? after.fence, status: "SUCCEEDED" });
  }
  const task = (await readTask(h.deps, started.task.taskId))!;
  const artifact = { type: "plan", version: 1, format: "structured", objectKey: "plan.json", sha256: createHash("sha256").update(plan, "utf8").digest("hex"), createdAt: "2026-12-28T00:00:00.000Z" };
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "READY", artifacts: [artifact], checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [] }, ...(round === undefined || round.as === "plan" ? {} : { ...(round.as === "checks" ? { stage: "VERIFY", state: "BLOCKED", blockReason: "The checks did not run." } : { fixSource: round.as ?? "tests", fixProblems: round.as === undefined ? strengthenProblemLines(round.needs) : ["src/cart.ts"] }) }) } as unknown as WorkflowSnapshot;
  if (round !== undefined && round.lost !== true && round.as === undefined) {
    const kept = testStrengthItem({ orgId: h.deps.companyId, taskId: task.taskId, revision: workflow.revision, needs: round.needs, keepIds: round.keepIds, before: task.workflow!, now: Date.now() });
    if (kept?.kind === "put") await h.store.put({ item: kept.item });
  }
  await h.store.update({ key: taskKey(task.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(workflow)) as JsonValue }] });
  if (round?.message !== undefined) {
    const note = sessionNoteItems((await readTask(h.deps, task.taskId)), { taskId: task.taskId, source: "app", developerId: "a".repeat(64), name: "Sam", isOwner: true, sessionId: "0000000000000001", messageId: `msg_${"1".repeat(20)}`, text: round.message }, h.deps.now!().getTime());
    if (note.outcome !== "write") throw new Error("the message was not kept");
    await h.store.transact(note.items);
  }
  h.deps.artifacts = { get: async (key) => (key === "plan.json" ? new TextEncoder().encode(plan) : undefined) };
  if (round?.as === "checks") expect(await startChecksRerun(h.deps, { taskId: task.taskId, workflowRevision: workflow.revision }, { requestId: newRequestId(), actorId: "a".repeat(64), ...(ownerNote === undefined ? {} : { manual: { requestId: newRequestId(), instructions: ownerNote } }) })).toBe("STARTED");
  else expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: workflow.revision }, ownerNote === undefined ? undefined : { requestId: newRequestId(), instructions: ownerNote })).toBe("STARTED");
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((entry) => entry.workflowMode === (round?.as === "checks" ? "CHECKS" : "IMPLEMENT"))!;
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id)!;
  const payload = job.payload as { prompt?: unknown; workflowApprovedPlan?: { markdown?: unknown } };
  return { prompt: String(payload.prompt), approved: String(payload.workflowApprovedPlan?.markdown) };
}

describe("the coding run of a plan that names tests", () => {
  it("is given the names, in the prompt and in the plan kept for compaction", async () => {
    const { prompt, approved } = await dispatched(PLAN);
    for (const text of [prompt, approved]) {
      expect(text).toContain("## Tests named for each requirement");
      expect(text).toContain("- Requirement 1: `src/cart.test.ts::cart total adds tax`");
    }
  });

  it("goes ahead without a list that is too big, and logs counts only", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `t/${"n".repeat(400)}${String(index)}.test.ts::secretive name`);
    const lines: string[] = [];
    const { prompt } = await dispatched(canonicalJson({ ...(JSON.parse(PLAN) as Record<string, unknown>), provesTests: { "1": names } }), undefined, lines);
    expect(prompt).not.toContain("## Tests named for each requirement");
    const line = lines.filter((entry) => entry.includes("build_step.test_names_left_out"));
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('"names":20');
    expect(line[0]).not.toContain("secretive");
  });

  it("goes ahead without the list when the list alone would take the prompt over what a step accepts", async () => {
    const small = (await dispatched(PLAN, "n")).prompt;
    // The owner's note fills the prompt to 100 bytes under the limit without the list: with it, over.
    const note = "n".repeat(OPERATION_PROMPT_MAX_BYTES - 100 - (Buffer.byteLength(small) - 1 - Buffer.byteLength(small.slice(small.indexOf("\n## Tests named for each requirement"), small.indexOf("total adds tax`\n") + "total adds tax`\n".length))));
    const lines: string[] = [];
    const { prompt } = await dispatched(PLAN, note, lines);
    expect(prompt).not.toContain("## Tests named for each requirement");
    expect(prompt).toContain(note);
    expect(lines.filter((entry) => entry.includes("build_step.test_names_left_out"))).toHaveLength(1);
  });

  it("is given no such section when the plan names none", async () => {
    const { provesTests: _named, ...rest } = JSON.parse(PLAN) as Record<string, unknown>;
    void _named;
    expect((await dispatched(canonicalJson(rest))).prompt).not.toContain("## Tests named for each requirement");
  });
});

// 2026-12-29: a requirement that keeps behaviour is proven by tests that pass before and after the change, so neither the coder nor the worker may be told that its tests must fail on the original code.
describe("the coding run of a plan with a requirement that keeps behaviour", () => {
  const command = (id: string) => ({ id, label: id, command: { cwd: "app", executable: "node", args: ["--test", `${id}.test.js`], timeoutSeconds: 60 } });
  const KEEPS = canonicalJson({
    schemaVersion: 1, title: "Add tax", why: [{ text: "w", author: "A" }], notChanging: ["none"], risks: ["none"], decisions: [], provesTests: { "1": ["src/cart.test.ts::cart total adds tax"], "2": ["src/cart.test.ts::an empty cart is free"] },
    claims: [{ id: "1", text: "The cart total adds tax." }, { id: "2", kind: "keep", text: "An empty cart still costs nothing." }], checks: { proposed: [command("proposed-1"), command("proposed-2")], proves: { "proposed-1": ["1"], "proposed-2": ["2"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" } },
  });
  const need = (claimId: string, text: string, keep?: true): StrengthenNeed => ({ claimId, text, reason: "never checks it", ...(keep === undefined ? {} : { keep }) });
  const NEW = need("1", "The cart total adds tax.");
  const KEEP = need("2", "An empty cart still costs nothing.", true);

  it("the first run marks it, in the prompt and in the plan the worker is sent", async () => {
    const { prompt, approved } = await dispatched(KEEPS);
    expect(prompt).toContain("- Requirement 2 (keep): `src/cart.test.ts::an empty cart is free`");
    expect(plannedTestsIn(approved)).toMatchObject({ onlyKeep: false, requirements: [{ id: "1", keep: false }, { id: "2", keep: true }] });
  });
  it("a strengthening round for it alone tells the worker that no test of the round must fail on the original code", async () => {
    const { prompt, approved } = await dispatched(KEEPS, undefined, [], { needs: [KEEP], keepIds: ["2"] });
    expect(prompt).not.toContain("so it fails on the original code for the right reason");
    expect(plannedTestsIn(approved).onlyKeep).toBe(true);
  });
  it("a mixed round says which rule is whose, to the coder and to the worker", async () => {
    const { prompt, approved } = await dispatched(KEEPS, undefined, [], { needs: [NEW, KEEP], keepIds: ["2"] });
    expect(prompt).toContain('- An entry with "rule":"new"');
    expect(prompt).toContain('- An entry with "rule":"keep"');
    expect(plannedTestsIn(approved)).toMatchObject({ onlyKeep: false, requirements: [{ keep: false }, { keep: true }] });
  });
  it("with the round's notes lost, the plan says it", async () => {
    const { prompt, approved } = await dispatched(KEEPS, undefined, [], { needs: [KEEP], keepIds: ["2"], lost: true });
    expect(prompt).not.toContain("so it fails on the original code for the right reason");
    expect(plannedTestsIn(approved).onlyKeep).toBe(true);
  });
  it("with the notes of a mixed round lost, the worker is not told that every test is to keep", async () => {
    expect(plannedTestsIn((await dispatched(KEEPS, undefined, [], { needs: [NEW, KEEP], keepIds: ["2"], lost: true })).approved)).toMatchObject({ onlyKeep: false, requirements: [{ keep: false }, { keep: true }] });
  });
  it("a round for new behaviour, and one kept before this rule, are told what they always were, with the plan beside the prompt and nothing marked to keep", async () => {
    const { prompt, approved } = await dispatched(KEEPS, undefined, [], { needs: [NEW], keepIds: [] });
    expect(prompt).toContain("so it fails on the original code for the right reason and passes now");
    expect(prompt).not.toContain('"rule"');
    expect(prompt).not.toContain("Tests named for each requirement");
    expect(plannedTestsIn(approved)).toEqual({ onlyKeep: false, requirements: [{ id: "1", keep: false, tests: ["src/cart.test.ts::cart total adds tax"] }, { id: "2", keep: false, tests: ["src/cart.test.ts::an empty cart is free"] }] });
  });

  // Review 1229, item 2: a round sent no plan kept other tests for the same code than the round before it.
  for (const as of ["ci", "conflict"] as const) {
    it(`a ${as} round is told what it always was, and carries the plan; it may test behaviour the plan does not name, so it is never "only to keep"`, async () => {
      const only = canonicalJson({ ...(JSON.parse(KEEPS) as Record<string, unknown>), claims: [{ id: "2", kind: "keep", text: "An empty cart still costs nothing." }], provesTests: { "2": ["src/cart.test.ts::an empty cart is free"] },
        checks: { proposed: [command("proposed-2")], proves: { "proposed-2": ["2"] }, expectOnBase: { "proposed-2": "pass" } } });
      const words = as === "ci" ? ciFixPromptWithoutOutput({ names: ["src/cart.ts"], notes: NO_PUBLISH_NOTE }) : conflictFixPrompt({ paths: ["src/cart.ts"], notes: NO_PUBLISH_NOTE });
      const { prompt, approved } = await dispatched(only, undefined, [], { needs: [], keepIds: [], as });
      expect(prompt.startsWith(words)).toBe(true);
      expect(prompt).not.toContain("an empty cart is free");
      expect(plannedTestsIn(approved)).toEqual({ onlyKeep: false, requirements: [{ id: "2", keep: true, tests: ["src/cart.test.ts::an empty cart is free"] }] });
    });
  }
  it("a rerun of the checks, which the protocol gives no plan, has the names under its words; a plan with none leaves the words alone", async () => {
    const { prompt, approved } = await dispatched(KEEPS, undefined, [], { needs: [], keepIds: [], as: "checks" });
    expect(approved).toBe("undefined");
    expect(plannedLinksOf(plannedTestsIn(prompt))).toEqual(["src/cart.test.ts::an empty cart is free", "src/cart.test.ts::cart total adds tax"]);
    const { provesTests: _named, ...rest } = JSON.parse(PLAN) as Record<string, unknown>;
    void _named;
    expect((await dispatched(canonicalJson(rest), undefined, [], { needs: [], keepIds: [], as: "checks" })).prompt).toBe("Run the task's selected checks again on the current code. Do not edit files.");
  });
  it("a list too long for the prompt still goes in the plan's own field, for the order of the kept tests", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `t/${"n".repeat(300)}${String(index)}.test.ts::x`);
    const { prompt, approved } = await dispatched(canonicalJson({ ...(JSON.parse(PLAN) as Record<string, unknown>), provesTests: { "1": names } }));
    expect(prompt).not.toContain("Tests named for each requirement");
    expect(plannedLinksOf(plannedTestsIn(approved))).toEqual(names);
  });
  it("a rerun of the checks starts without the names when they would take its words over what a step accepts", async () => {
    const note = "n".repeat(OPERATION_PROMPT_MAX_BYTES - 200);
    const { prompt } = await dispatched(KEEPS, note, [], { needs: [], keepIds: [], as: "checks" });
    expect(prompt).toContain(note);
    expect(plannedTestsIn(prompt).requirements).toEqual([]);
  });
  it("a message a person sent before the round may ask for more than the plan too: the marks stay, the run is not said to be only to keep", async () => {
    const only = canonicalJson({ ...(JSON.parse(KEEPS) as Record<string, unknown>), claims: [{ id: "2", kind: "keep", text: "An empty cart still costs nothing." }], provesTests: { "2": ["src/cart.test.ts::an empty cart is free"] },
      checks: { proposed: [command("proposed-2")], proves: { "proposed-2": ["2"] }, expectOnBase: { "proposed-2": "pass" } } });
    const { prompt, approved } = await dispatched(only, undefined, [], { needs: [], keepIds: [], as: "plan", message: "Also add a discount." });
    expect(prompt).toContain("Also add a discount.");
    expect(plannedTestsIn(approved)).toEqual({ onlyKeep: false, requirements: [{ id: "2", keep: true, tests: ["src/cart.test.ts::an empty cart is free"] }] });
  });
  it("a strengthening round the owner restarts with words of their own is not said to be only to keep", async () => {
    expect(plannedTestsIn((await dispatched(KEEPS, "Also add a discount.", [], { needs: [KEEP], keepIds: ["2"] })).approved)).toMatchObject({ onlyKeep: false, requirements: [{ keep: false }, { keep: true }] });
  });
  it("an owner's own words may ask for more than the plan: the run is not said to be only to keep", async () => {
    const only = canonicalJson({ ...(JSON.parse(KEEPS) as Record<string, unknown>), claims: [{ id: "2", kind: "keep", text: "An empty cart still costs nothing." }], provesTests: { "2": ["src/cart.test.ts::an empty cart is free"] },
      checks: { proposed: [command("proposed-2")], proves: { "proposed-2": ["2"] }, expectOnBase: { "proposed-2": "pass" } } });
    expect(plannedTestsIn((await dispatched(only)).approved).onlyKeep).toBe(true);
    expect(plannedTestsIn((await dispatched(only, "Also add a discount.")).approved).onlyKeep).toBe(false);
  });
});
