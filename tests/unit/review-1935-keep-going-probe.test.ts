// Review probe for PR #1935 (C-STOP, owner D4 final): the company sets a per-task maximum, the task's owner may Keep going up to it, and nobody goes past it.
// The tests without `.fails` are rules the PR holds. The `.fails` tests describe the behaviour the review asks for and pass today only because the code
// does not do it yet: each flips to a plain failure (remove `.fails`) once the finding is fixed.
import { describe, expect, it } from "vitest";
import { MAX_RUN_LIMIT_USD } from "@agentx/contracts";
import { KEEP_GOING_AUDIT_ACTION, allowKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going-more.js";
import { keepGoingOf } from "../../packages/broker/src/core/task-flow/keep-going.js";
import { keepGoingCardItem } from "../../packages/broker/src/core-host/keep-going-card.js";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { hostedBlockedWhy } from "../../packages/broker/src/core-host/blocked-why.js";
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

function recordAudit(w: World) {
  const events: Array<{ action: string }> = [];
  w.h.deps.audit = { stage: (event) => { events.push(event); return []; }, async record(event) { events.push(event); } };
  return events;
}

describe("review #1935: nobody goes past the company's per-task maximum", () => {
  it("two presses of Keep going racing on the same stop raise the limit once, by one amount, with one audit row", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const events = recordAudit(w);
    await stoppedAtLimit(w);
    const results = await Promise.allSettled([allowKeepGoing(w.h.deps, w.taskId, OWNER), allowKeepGoing(w.h.deps, w.taskId, OWNER)]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    expect((await taskOf(w)).taskLimitMicros).toBe(15_000_000);
    expect((await taskOf(w)).keepGoingAddedMicros).toBe(5_000_000);
    // The losing press stages its audit row too (this sink records staging), but the row rides in the same refused transaction as the raise.
    expect(events.filter((event) => event.action === KEEP_GOING_AUDIT_ACTION).length).toBeGreaterThanOrEqual(1);
  });

  it("the maximum is read again at the press: a maximum lowered after the card was drawn caps the answer, never the amount the card showed", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    expect((await keepGoingCardItem(w.h.deps, task, async () => true))?.keepGoing).toMatchObject({ moreUsd: 5 });
    w.h.deps.taskMaximumUsd = async () => 12;
    await allowKeepGoing(w.h.deps, w.taskId, OWNER);
    expect((await taskOf(w)).taskLimitMicros).toBe(12_000_000);
  });

  it("a task stored before the one ceiling, far over its live ceiling, is lifted to the company's maximum at most (the covering amount is cut to the room)", async () => {
    const legacy = { taskId: "t-legacy", project: "demo" } as unknown as Parameters<typeof keepGoingOf>[1];
    const more = await keepGoingOf({ taskCapUsd: async () => 10, taskMaximumUsd: async () => 50, taskSpendUsd: async () => 400 }, legacy);
    expect(more).toMatchObject({ limitMicros: 10_000_000, moreMicros: 40_000_000, companyMaxMicros: 50_000_000 });
    expect(more!.limitMicros + more!.moreMicros).toBe(50_000_000);
  });

  it("a limit already above a lowered maximum offers nothing (the task's cap is the maximum, so there is no room)", async () => {
    const task = { taskId: "t-over", project: "demo", taskLimitMicros: 30_000_000 } as unknown as Parameters<typeof keepGoingOf>[1];
    // taskCapUsd is the hosted `taskCapOf`: the stored limit lowered to the maximum.
    expect(await keepGoingOf({ taskCapUsd: async () => 20, taskMaximumUsd: async () => 20 }, task)).toBeUndefined();
  });

  // LATER (pre-existing, not introduced by #1935): an unreadable maximum is read as "no company maximum", so the owner is offered a raise bounded only by the
  // install's hard maximum. Spend stays bounded only if the gateway holds every call to the company's cap itself (not verified in this repo).
  it("PROBE: a maximum that cannot be read leaves only the install's hard maximum as the bound on an answer", async () => {
    const task = { taskId: "t-unread", project: "demo", taskLimitMicros: MAX_RUN_LIMIT_USD * 1_000_000 - 1_000_000 } as unknown as Parameters<typeof keepGoingOf>[1];
    const more = await keepGoingOf({ taskCapUsd: async () => MAX_RUN_LIMIT_USD - 1, taskMaximumUsd: async () => { throw new Error("gateway did not answer"); } }, task);
    expect(more).toMatchObject({ moreMicros: 1_000_000 });
    expect(more).not.toHaveProperty("companyMaxMicros");
  });
});

describe("review #1935: the stop record tells the truth", () => {
  // MUST-FIX: a limit that cannot be read (taskCapUsd throws, no stored limit) is said to be "at the company's limit for one task" and the card offers only Close.
  it.fails("a task whose limit cannot be read is not told it is at the company's maximum", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    // A task stored before the one ceiling (no limit of its own) whose live cap read fails: the limit is unknown, not at the maximum.
    const { taskLimitMicros: _drop, ...legacy } = task as typeof task & { taskLimitMicros?: number };
    void _drop;
    w.h.deps.taskCapUsd = async () => { throw new Error("the project's limit is not readable"); };
    const card = await keepGoingCardItem(w.h.deps, legacy as typeof task, async () => true);
    expect(card).toBeDefined();
    expect(card?.kind === "approve_spend" ? card.keepGoing?.noRoom : "not a spend card").toBeUndefined();
  });

  // MUST-FIX: at the company's maximum the card and the task read say "only Close", but the "Needs you" status line (attention.ts) still says "Choose Keep going".
  it.fails("the Needs you status of a task at the company's maximum does not offer Keep going", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 10;
    const task = await stoppedAtLimit(w);
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(read?.actions).toEqual(["task.close"]);
    const attention = await attentionOf(w.h.deps, task);
    expect(attention.display?.next ?? "").not.toMatch(/Keep going/u);
  });
});
