// Review probe for PR #1935 (C-STOP, owner D4 final): the company sets a per-task maximum, the task's owner may Keep going up to it, and nobody goes past it.
// Every test here is a rule the PR holds. The two truthfulness findings (an unreadable limit is never "at the company's limit"; the Needs you line says what the card says) were `.fails` probes until they were fixed.
import { describe, expect, it } from "vitest";
import { KEEP_GOING_UNREADABLE, MAX_RUN_LIMIT_USD } from "@agentx/contracts";
import { projectDecisionCards } from "../../packages/broker/src/core/decisions/project.js";
import { createSessionActionsService } from "../../packages/broker/src/services/session-actions.js";
import { keepGoingCardActs } from "../../packages/broker/src/core-host/keep-going-card.js";
import { KEEP_GOING_AUDIT_ACTION, allowKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going-more.js";
import { keepGoingOf, keepGoingRoomOf } from "../../packages/broker/src/core/task-flow/keep-going.js";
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
    expect(((await keepGoingCardItem(w.h.deps, task, async () => true)) as { keepGoing?: object } | undefined)?.keepGoing).toMatchObject({ moreUsd: 5 });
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

  // A maximum that cannot be read is not "no company maximum": nothing is offered (the hard maximum alone is never the bound of an answer).
  it("a maximum that cannot be read offers nothing: it is unknown, never room under the install's hard maximum", async () => {
    const task = { taskId: "t-unread", project: "demo", taskLimitMicros: MAX_RUN_LIMIT_USD * 1_000_000 - 1_000_000 } as unknown as Parameters<typeof keepGoingOf>[1];
    const flow = { taskCapUsd: async () => MAX_RUN_LIMIT_USD - 1, taskMaximumUsd: async (): Promise<number> => { throw new Error("gateway did not answer"); } };
    expect(await keepGoingOf(flow, task)).toBeUndefined();
    expect(await keepGoingRoomOf(flow, task)).toEqual({ kind: "unknown", unread: "maximum" });
    // The same for a maximum that answers nothing usable.
    for (const answer of [undefined, Number.NaN, -1]) expect(await keepGoingRoomOf({ ...flow, taskMaximumUsd: async () => answer }, task)).toEqual({ kind: "unknown", unread: "maximum" });
    // An install with no maximum to read at all is held to the hard maximum.
    expect(await keepGoingRoomOf({ taskCapUsd: flow.taskCapUsd }, task)).toMatchObject({ kind: "room", more: { moreMicros: 1_000_000 } });
  });

  it("keepGoingRoomOf says why nothing is offered: no room at the maximum, a limit that cannot be read, or a maximum that cannot be", async () => {
    const task = { taskId: "t-why", project: "demo", taskLimitMicros: 20_000_000 } as unknown as Parameters<typeof keepGoingOf>[1];
    expect(await keepGoingRoomOf({ taskCapUsd: async () => 20, taskMaximumUsd: async () => 20 }, task)).toEqual({ kind: "no_room", limitMicros: 20_000_000, companyMaxMicros: 20_000_000 });
    expect(await keepGoingRoomOf({ taskCapUsd: async () => 20, taskMaximumUsd: async () => 100 }, task)).toMatchObject({ kind: "room", more: { moreMicros: 10_000_000, limitMicros: 20_000_000 } });
    const bare = { taskId: "t-bare", project: "demo" } as unknown as Parameters<typeof keepGoingOf>[1];
    expect(await keepGoingRoomOf({ taskCapUsd: async () => { throw new Error("no"); }, taskMaximumUsd: async () => 100 }, bare)).toEqual({ kind: "unknown", unread: "limit" });
  });
});

describe("review #1935: the stop record tells the truth", () => {
  // MUST-FIX: a limit that cannot be read (taskCapUsd throws, no stored limit) is said to be "at the company's limit for one task" and the card offers only Close.
  it("a task whose limit cannot be read is not told it is at the company's maximum", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 100;
    const task = await stoppedAtLimit(w);
    // A task stored before the one ceiling (no limit of its own) whose live cap read fails: the limit is unknown, not at the maximum.
    const { taskLimitMicros: _drop, ...legacy } = task;
    void _drop;
    w.h.deps.taskCapUsd = async () => { throw new Error("the project's limit is not readable"); };
    const card = await keepGoingCardItem(w.h.deps, legacy, async () => true);
    expect(card).toBeDefined();
    expect(card?.kind === "approve_spend" ? card.keepGoing?.noRoom : "not a spend card").toBeUndefined();
  });

  // MUST-FIX: at the company's maximum the card and the task read say "only Close", but the "Needs you" status line (attention.ts) still says "Choose Keep going".
  it("the Needs you status of a task at the company's maximum does not offer Keep going", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 10;
    const task = await stoppedAtLimit(w);
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(read?.actions).toEqual(["task.close"]);
    const attention = await attentionOf(w.h.deps, task);
    expect(attention.display?.next ?? "").not.toMatch(/Keep going/u);
  });

  it("a task whose maximum cannot be read is paused, not at the company's limit: the card, the task read and the Needs you line say to try again, offer Check again or Close, and nothing can be added", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => { throw new Error("the company's maximum is not readable"); };
    const task = await stoppedAtLimit(w);
    // The card: drawn without "no room", only Close.
    const card = await keepGoingCardItem(w.h.deps, task, async () => true);
    expect(card).toMatchObject({ kind: "approve_spend", amountUsd: 0, keepGoing: { moreUsd: 0, unreadable: true } });
    const titled = { ...card!, title: "Add refunds" };
    expect(card?.kind === "approve_spend" ? card.keepGoing?.noRoom : "x").toBeUndefined();
    const shown = projectDecisionCards([titled]).cards[0]!;
    expect(shown.question).toBe(KEEP_GOING_UNREADABLE);
    expect(shown.actions.map((action) => action.kind)).not.toContain("approve");
    expect(shown.actions.map((action) => action.kind)).toContain("reject");
    // The task read.
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(read).toMatchObject({ kind: "paused_at_limit", next: KEEP_GOING_UNREADABLE, actions: ["check_again", "task.close"], primary: "check_again" });
    expect(JSON.stringify(read)).not.toMatch(/company.s limit|Choose Keep going/u);
    // The Needs you line says the same.
    expect((await attentionOf(w.h.deps, task)).display?.next).toBe(KEEP_GOING_UNREADABLE);
    // Nothing is added, whoever presses, and nothing is written.
    await expect(allowKeepGoing(w.h.deps, w.taskId, OWNER)).rejects.toThrow(KEEP_GOING_UNREADABLE);
    expect((await taskOf(w)).taskLimitMicros).toBe(task.taskLimitMicros);
    const acts = keepGoingCardActs({ deps: w.h.deps, companyId: w.h.deps.companyId, ownTask: async () => task, personOf: () => OWNER.personId });
    expect(await acts.approve({ principal: {} as never }, { card: shown, item: card!, requestId: "r1" })).toEqual({ kind: "refused", reason: "unsupported" });
  });

  it("at the company's maximum the card, the task read and the Needs you line all say the same: only Close", async () => {
    const w = await world({ mode: "never", quote: true });
    w.h.deps.taskMaximumUsd = async () => 10;
    const task = await stoppedAtLimit(w);
    const read = await hostedBlockedWhy(w.h.deps, { get: async () => undefined } as never, task);
    expect(read).toMatchObject({ kind: "paused_at_limit", actions: ["task.close"], primary: "task.close" });
    expect(read?.next).toMatch(/at the company.s limit for one task/u);
    const display = (await attentionOf(w.h.deps, task)).display;
    expect(display?.next).toBe(read?.next);
    expect(display?.next).not.toMatch(/Choose Keep going/u);
    // Inside the maximum the line offers Keep going, as the record does.
    w.h.deps.taskMaximumUsd = async () => 100;
    expect((await attentionOf(w.h.deps, task)).display?.next).toMatch(/Choose Keep going/u);
  });

  it("a Retry through the session actions service on a task paused at its limit is refused in the page's words and writes nothing", async () => {
    const w = await world({ mode: "never", quote: true });
    const task = await stoppedAtLimit(w);
    await expect(createSessionActionsService(w.h.deps).retryBlockedStep(w.taskId, task.workflow?.revision)).rejects.toThrow(/paused at its limit.*Keep going/u);
    expect((await taskOf(w)).workflow).toEqual(task.workflow);
  });
});
