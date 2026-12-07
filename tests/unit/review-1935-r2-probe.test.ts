// Re-review probe (round 2) for PR #1935: gaps the builder's tests do not pin. Review-only; not for merge.
import { describe, expect, it } from "vitest";
import { KEEP_GOING_UNREADABLE, DecisionCardSchema } from "@agentx/contracts";
import { TaskBlockedWireSchema } from "../../packages/code-api/src/task-blocked.js";
import { projectDecisionCards } from "../../packages/broker/src/core/decisions/project.js";
import { keepGoingCardActs, keepGoingCardItem } from "../../packages/broker/src/core-host/keep-going-card.js";
import { allowKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going-more.js";
import { stepRetryWhen } from "../../packages/broker/src/core/task-actions/effects/moves.js";
import { hostedBlockedWhy } from "../../packages/broker/src/core-host/blocked-why.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { finish, nextJob, taskOf, world, BASE, type World } from "../support/design-review-flow-world.js";

const OWNER = { personId: "person-1" };

async function stoppedAtLimit(w: World) {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "FULL", restatement: "Add refunds.", assumptions: [] } });
  const requirements = await nextJob(w);
  await finish(w, requirements.operation, undefined, "FAILED", "the task's limit was reached", { limit: "task" });
  return taskOf(w);
}

describe("review #1935 r2 probes", () => {
  // MUST-FIX (r2): moves.ts spendIsNotBlocking ignores pausedAtLimit, so Slack/web offer "Retry" on a paused task (the press is then refused).
  it.fails("the task-actions registry does not offer step.retry on a task paused at its limit", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    expect(stepRetryWhen(task)).toBeUndefined();
  });

  it("a card drawn with room, pressed after the maximum became unreadable: refused, nothing written, no step started", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    const card = (await keepGoingCardItem(w.h.deps, task, async () => true))!;
    expect(card.kind === "approve_spend" ? card.keepGoing?.moreUsd : 0).toBeGreaterThan(0);
    const shown = projectDecisionCards([{ ...card, title: "Add refunds" }]).cards[0]!;
    expect(shown.actions.map((a) => a.kind)).toContain("approve");
    w.h.deps.taskMaximumUsd = async () => { throw new Error("not readable now"); };
    const acts = keepGoingCardActs({ deps: w.h.deps, companyId: w.h.deps.companyId, ownTask: async () => task, personOf: () => OWNER.personId });
    await expect(acts.approve({ principal: {} as never }, { card: shown, item: card, requestId: "r1" })).rejects.toThrow(KEEP_GOING_UNREADABLE);
    const after = await taskOf(w);
    expect(after.taskLimitMicros).toBe(task.taskLimitMicros);
    expect(after.keepGoingRevision).toBeUndefined();
    expect(after.workflow).toEqual(task.workflow);
  });

  it("a person who is not an owner (ownTask answers nothing) can neither approve nor close the card", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    const card = (await keepGoingCardItem(w.h.deps, task, async () => true))!;
    const shown = projectDecisionCards([{ ...card, title: "Add refunds" }]).cards[0]!;
    const acts = keepGoingCardActs({ deps: w.h.deps, companyId: w.h.deps.companyId, ownTask: async () => undefined, personOf: () => "admin-1" });
    expect(await acts.approve({ principal: {} as never }, { card: shown, item: card, requestId: "r1" })).toEqual({ kind: "refused", reason: "forbidden" });
    expect(await acts.reject({ principal: {} as never }, { card: shown, item: card, requestId: "r2" })).toEqual({ kind: "refused", reason: "forbidden" });
    const after = await taskOf(w);
    expect(after.closedAt).toBeUndefined();
    expect(after.taskLimitMicros).toBe(task.taskLimitMicros);
  });

  it("the unreadable record and card parse under the wire schemas (additive)", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => { throw new Error("no"); };
    const task = await stoppedAtLimit(w);
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    const parsed = TaskBlockedWireSchema.parse(JSON.parse(JSON.stringify(read)));
    expect(parsed.actions).toEqual(["check_again", "task.close"]);
    const card = (await keepGoingCardItem(w.h.deps, task, async () => true))!;
    const shown = projectDecisionCards([{ ...card, title: "Add refunds" }]).cards[0]!;
    expect(DecisionCardSchema.safeParse(shown).success).toBe(true);
    expect(shown.keepGoing).toMatchObject({ unreadable: true });
  });

  it("a stop taken while the maximum was unreadable recovers: once readable the card, the record and the Needs you line offer Keep going, and it adds", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => { throw new Error("no"); };
    const task = await stoppedAtLimit(w);
    w.h.deps.taskMaximumUsd = async () => 100;
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(read).toMatchObject({ kind: "paused_at_limit", primary: "keep_going" });
    expect((await attentionOf(w.h.deps, task)).display?.next).toMatch(/Choose Keep going/u);
    await allowKeepGoing(w.h.deps, w.taskId, OWNER);
    expect((await taskOf(w)).taskLimitMicros).toBeGreaterThan(task.taskLimitMicros ?? 0);
  });
});
