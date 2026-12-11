// C-STOP (G1206-281, 284, 269): the ONE record that says why a task stopped and what the person can do (`task.blocked`). One fixture per kind, built from the real stage machine where the machine makes the stop (a plan that could not be
// read after its second try, a run that hit the task's limit, a step that failed) and from a workflow snapshot where a check or a review makes it. Each has a reason, a next step and at least one working action; each reads through the
// wire schema a client uses; and each is written to `tests/fixtures/blocked-record/<kind>.json`, the golden the Cloud web tests render (`now-bar-blocked`). A limit pause is not a failure.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { WORKFLOW_BLOCK_REASONS, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "@agentx/contracts";
import { BLOCKED_ACTION_IDS, BLOCKED_KINDS as WIRE_KINDS, TaskBlockedWireSchema } from "@preplabsai/rovara-code-api";
import { BLOCKED_KINDS, blockedWhyOf, type BlockedWhy } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { keepGoingOf } from "../../packages/broker/src/core/task-flow/keep-going.js";
import { hostedBlockedWhy } from "../../packages/broker/src/core-host/blocked-why.js";
import { BASE, finish, nextJob, taskOf, world, type World } from "../support/design-review-flow-world.js";

const NOW = "2026-12-07T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const CODE = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const GOLDENS = new URL("../fixtures/blocked-record/", import.meta.url).pathname;

/** The kinds a fixture below builds. `check_disputed` is the plan check's doubted-check stop (its own lane builds it); it is on the wire already so no client has to change when it arrives. */
const RESERVED = ["check_disputed"] as const;
const built = new Map<string, BlockedWhy>();

/** What every record must be, whatever the kind. */
function expectUsable(why: BlockedWhy | undefined, kind: string): BlockedWhy {
  expect(why, kind).toBeDefined();
  const record = why!;
  expect(record.kind).toBe(kind);
  expect(record.reason.trim().length, `${kind}: a reason`).toBeGreaterThan(10);
  expect(record.reason.length).toBeLessThanOrEqual(400);
  expect(record.next.trim().length, `${kind}: a next step`).toBeGreaterThan(10);
  expect(record.actions.length, `${kind}: an action`).toBeGreaterThan(0);
  if (record.primary !== undefined) expect(record.actions).toContain(record.primary);
  // Words a person reads: no ids, no raw codes.
  // (A setup stop names the secret the person must add, which is an upper-case name by nature.)
  expect(`${record.reason} ${record.next}`).not.toMatch(kind === "setup" ? /[0-9a-f]{8}-[0-9a-f]{4}/u : /[0-9a-f]{8}-[0-9a-f]{4}|[A-Z]+_[A-Z_]{3,}/u);
  // The wire schema the web reads keeps all of it.
  const wire = TaskBlockedWireSchema.parse(JSON.parse(JSON.stringify(record)));
  expect([wire.kind, wire.reason, wire.next, wire.actions, wire.primary]).toEqual([record.kind, record.reason, record.next, record.actions, record.primary]);
  built.set(kind, record);
  return record;
}

const blockedAt = (stage: WorkflowSnapshot["stage"], reason: string, extra: Record<string, unknown> = {}): WorkflowSnapshot => ({
  ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage, state: "BLOCKED", blockReason: reason, candidate: CODE, ...extra,
} as unknown as WorkflowSnapshot);

async function toRequirements(w: World) {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
  return nextJob(w);
}

describe("the stop record: one per kind, from the real stage machine where the machine makes the stop", () => {
  it("plan_format: a plan that could not be read after its second try says which part, that Rovara already tried twice, and offers Retry planning that works", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, { kind: "plan_unreadable", errors: ["checks: check 1 label is missing"], category: "checks-shape", autoRetried: true });
    const task = await taskOf(w);
    expect(task.workflow.state).toBe("BLOCKED");
    expect(task.workflow.blockReason).toBe(WORKFLOW_BLOCK_REASONS.planUnreadable);
    const why = expectUsable(blockedWhyOf({ workflow: task.workflow, taskId: w.taskId, planUnreadable: task.planUnreadable }), "plan_format");
    expect(why.reason).toBe("Rovara couldn't read the requirements it wrote: the checks it proposed did not match the required format. It tried once more by itself and got the same problem.");
    expect(why.actions).toEqual(["step.retry", "task.close"]);
    expect(why.primary).toBe("step.retry");
    // The hosted read gives the same record from the stored task (the failing task of 12-06 showed only "Needs a person").
    expect(await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task)).toEqual(why);
  });

  it("plan_format with no stored record still says the plan could not be read, never a blank", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, { kind: "plan_unreadable", errors: ["a problem"], category: "other" });
    const task = await taskOf(w);
    const why = blockedWhyOf({ workflow: task.workflow, taskId: w.taskId });
    expect(why?.kind).toBe("plan_format");
    expect(why?.reason).toMatch(/^Rovara couldn't read the .+ it wrote: its answer did not match the required format\.$/u);
  });

  it("paused_at_limit: a run that hit the task's limit is paused, not failed; its one action is Keep going and it is answered by the task's owner at any ceiling", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task", spentMicros: 9_980_000, limitMicros: 10_000_000 });
    const task = await taskOf(w);
    const more = await keepGoingOf(w.h.deps, task);
    expect(more?.answerer).toBe("task_owner");
    const why = expectUsable(blockedWhyOf({ workflow: task.workflow, taskId: w.taskId, keepGoing: { answerer: more!.answerer }, showMoney: true }), "paused_at_limit");
    expect(why.reason).toMatch(/^Paused at its limit \(about \$9\.98 spent of \$10\.00\)\./u);
    // A pause says the task has not failed; it never calls itself a failure.
    expect(why.reason).toMatch(/has not failed/u);
    expect(why.reason).not.toMatch(/\b(failed|failure)\b(?<!has not failed)/iu);
    expect(why.actions).toEqual(["keep_going"]);
    expect(why.primary).toBe("keep_going");
    expect(why.keepGoing).toEqual({ answerer: "task_owner", cardId: `approve_spend:${w.taskId}` });
    // No dollar amount of the card rides on the record: a member who may not see money reads it too.
    expect(JSON.stringify(why)).not.toMatch(/moreUsd|companyMax/u);
    expect(await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task, true)).toEqual(why);
    // A reader who may not see money gets the same record without the dollar figure (the task read's default).
    const hidden = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(hidden?.reason).toBe("Paused at its limit. The task has not failed: nothing was lost.");
    expect(JSON.stringify(hidden)).not.toMatch(/\$\d/u);
    expect({ ...hidden, reason: why.reason }).toEqual(why);
  });

  it("paused_at_limit at the most the company allows: the only action is Close, and it says why", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task" });
    const task = await taskOf(w);
    const why = blockedWhyOf({ workflow: task.workflow, taskId: w.taskId, keepGoing: "no_room" });
    expect(why?.kind).toBe("paused_at_limit");
    expect(why?.actions).toEqual(["task.close"]);
    expect(why?.next).toMatch(/at the company.s limit for one task/u);
    expect(why?.keepGoing).toBeUndefined();
  });

  it("step_failed: a step that ended in an error keeps the stored words and offers Retry", async () => {
    const w = await world({ mode: "never", quote: true });
    const requirements = await toRequirements(w);
    await finish(w, requirements.operation, undefined, "FAILED", "the worker stopped");
    const task = await taskOf(w);
    const why = expectUsable(blockedWhyOf({ workflow: task.workflow, taskId: w.taskId }), "step_failed");
    expect(why.actions).toEqual(["step.retry", "plan.change"]);
    expect(why.primary).toBe("step.retry");
  });

  it("checks_failed: the failed check's name, its last output lines, and why Rovara asked a person", () => {
    const workflow = blockedAt("VERIFY", WORKFLOW_BLOCK_REASONS.checkRunnerFailed, {
      checkPolicy: { required: [{ id: "required-1", label: "Unit tests", kind: "COMMAND" }], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: CODE.digest, results: [{ checkId: "required-1", status: "FAILED" }] },
    });
    const ask = { workflowRevision: workflow.revision, reason: "needs-a-person" as const, codes: ["check-failed" as const], at: NOW };
    const why = expectUsable(blockedWhyOf({ workflow, tail: "line one\nFAIL src/a.test.ts\n1 failed", autofixAsk: ask }), "checks_failed");
    expect(why.reason).toBe("The check \"Unit tests\" failed. Only a person can fix this; new code or a retry would not.");
    expect(why.detail).toEqual([{ label: "Unit tests", output: "line one\nFAIL src/a.test.ts\n1 failed" }]);
    expect(why.primary).toBe("step.retry");
    // An ask that belongs to another blocked revision says nothing.
    expect(blockedWhyOf({ workflow, autofixAsk: { ...ask, workflowRevision: workflow.revision + 1 } })?.reason).toBe("The check \"Unit tests\" failed.");
  });

  it("checks_failed and review_block: a change that touched files the plan did not name lists them in the reason", () => {
    const flow = { rulesVersion: 1, outsidePlanFiles: ["src/extra.ts", "test/extra.test.ts"] };
    const failed = blockedAt("VERIFY", WORKFLOW_BLOCK_REASONS.checkRunnerFailed, {
      checkPolicy: { required: [{ id: "required-1", label: "Unit tests", kind: "COMMAND" }], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: CODE.digest, results: [{ checkId: "required-1", status: "FAILED" }] }, flow,
    });
    expect(blockedWhyOf({ workflow: failed })?.reason).toBe("The check \"Unit tests\" failed. Changed 2 files the plan did not name: src/extra.ts, test/extra.test.ts.");
    const reviewed = blockedAt("REVIEW", "The review found problems.", {
      flow, reviews: [{ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: CODE.digest, role: "CRITIC", provider: "p", version: "1", status: "FINDINGS", readOnly: true, recordedAt: NOW,
        findings: [{ text: "Null deref on empty cart", origin: "INTRODUCED", severity: "HIGH", blocking: true, file: "src/cart.ts" }] }],
    });
    expect(blockedWhyOf({ workflow: reviewed })?.reason).toMatch(/Null deref on empty cart.*Changed 2 files the plan did not name: src\/extra\.ts, test\/extra\.test\.ts\.$/u);
    // no unplanned file: the reason is as it was
    expect(blockedWhyOf({ workflow: { ...failed, flow: { rulesVersion: 1 } } })?.reason).toBe("The check \"Unit tests\" failed.");
  });

  it("review_block: the findings that block, who may accept them, and the three moves", () => {
    const finding = { text: "Null deref on empty cart", origin: "INTRODUCED", severity: "HIGH", blocking: true, file: "src/cart.ts" };
    const workflow = blockedAt("REVIEW", "The code review did not pass.", { reviews: [{ operationId: "44444444-4444-4444-8444-444444444444", candidateDigest: CODE.digest, role: "CRITIC", provider: "p", version: "1", status: "FINDINGS", findings: [finding], readOnly: true, recordedAt: NOW }] });
    const why = expectUsable(blockedWhyOf({ workflow }), "review_block");
    expect(why.actions).toEqual(["findings.accept", "task.send_back", "task.close"]);
    expect(why.findings?.[0]).toMatchObject({ title: "Null deref on empty cart", file: "src/cart.ts" });
  });

  it("setup: a missing project secret is named (never its value), with Add the secret first", () => {
    const workflow = blockedAt("VERIFY", WORKFLOW_BLOCK_REASONS.checkRunnerFailed);
    const why = expectUsable(blockedWhyOf({ workflow, setupTail: "Project secret E2E_DUMMY_API_TOKEN is missing" }), "setup");
    expect(why.reason).toBe("Missing project secret E2E_DUMMY_API_TOKEN");
    expect(why.actions).toEqual(["secret.add", "step.retry"]);
    expect(why.primary).toBe("secret.add");
  });

  it("needs_reapproval: a message that asks for a change outside the approved plan says the plan has to be approved again", () => {
    const workflow = blockedAt("IMPLEMENT", WORKFLOW_BLOCK_REASONS.liveSteerReapprovalCoding);
    const why = expectUsable(blockedWhyOf({ workflow }), "needs_reapproval");
    expect(why.reason).toMatch(/outside the approved plan/u);
    expect(why.actions).toContain("step.retry");
  });

  it("the task read passes the reader's money standing to the record (the same rule that decides who reads `money`), so the pause's dollar figure reaches no one else", () => {
    const routes = readFileSync(new URL("../../packages/broker/src/core-host/dev-routes.ts", import.meta.url), "utf8");
    expect(routes).toMatch(/hostedBlockedWhy\([^)]*maySeeTaskMoney\(target, record, ctx\.caller, ctx\.membership\)/u);
  });

  it("a workflow that is not blocked, or waits for the company's budget, has no stop record", () => {
    expect(blockedWhyOf({ workflow: { ...blockedAt("PLAN", "x"), state: "RUNNING" } })).toBeUndefined();
    expect(blockedWhyOf({ workflow: blockedAt("IMPLEMENT", WORKFLOW_BLOCK_REASONS.budgetPaused) })).toBeUndefined();
    expect(blockedWhyOf({ workflow: undefined })).toBeUndefined();
  });

  it("every kind the wire names has a fixture above, except the reserved one; the lists agree; every action id is one the wire documents", () => {
    expect([...BLOCKED_KINDS]).toEqual([...WIRE_KINDS]);
    expect([...BLOCKED_KINDS].filter((kind) => !built.has(kind))).toEqual([...RESERVED]);
    for (const record of built.values()) for (const action of record.actions) expect(BLOCKED_ACTION_IDS as readonly string[]).toContain(action);
  });

  it("the goldens: each fixture's record, in the file Cloud's web tests render (a change to a record's words changes its file, which a person reviews)", async () => {
    // The fixtures hold no task id in the file, so it is the same on every run.
    for (const [kind, record] of built) await expect(`${JSON.stringify(JSON.parse(JSON.stringify(record).replaceAll(/approve_spend:[0-9a-f-]{36}/gu, "approve_spend:<task id>").replaceAll(/"incidentRef":"INC-[0-9A-F]{8}"/gu, "\"incidentRef\":\"<ref>\"").replaceAll(/\(ref INC-[0-9A-F]{8}\)/gu, "(ref <ref>)")), null, 2)}\n`).toMatchFileSnapshot(`${GOLDENS}${kind}.json`);
    expect(built.size).toBe(BLOCKED_KINDS.length - RESERVED.length);
  });
});
