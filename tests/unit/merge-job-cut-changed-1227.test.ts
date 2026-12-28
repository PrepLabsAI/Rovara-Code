// Review of the 2026-12-27 tracking lane, follow-up: a job cut after a pull request of the task changed (here: the second of three, whose CI went from failing to passing) leaves the pull requests before the cursor stated
// from items as they were. The job that finishes the task reads only from the cursor and finds nothing changed, so it used to settle as quiet and the row waited out its idle tier (an hour) before the task was read from the first
// pull request again. The cut job now settles as changed (quiet back to nothing, the change time now): the row is read again in minutes. Nothing is stored beyond what the row already holds, so nothing can fail to clear: once
// the jobs find nothing new the waits grow again.
import { beforeEach, describe, expect, it } from "vitest";
import { change, companyScoped } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { forgetFeedbackCollections, forgetRateThrottle } from "../../packages/broker/src/services/merge-tracking.js";
import { rovaraCheckSource } from "../../packages/broker/src/services/rovara-check.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); });

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
type World = Awaited<ReturnType<typeof host>>;
const FAILING = { name: "unit", state: "completed" as const, conclusion: "failure" as const, required: false, url: "", runId: "31" };
const PASSING = { name: "unit", state: "completed" as const, conclusion: "success" as const, required: false, url: "", runId: "32" };

async function world() {
  const w = await host({ repositories: ["app", "docs", "lib"] });
  const move = mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: undefined, to: { band: "T", atMs: 0 } });
  expect((await w.h.store.transact(move.items)).applied).toBe(true);
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  return w;
}

const job = async (w: World) => {
  const services = createBrokerCoreServices({
    companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost },
    notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), summaryCheck: rovaraCheckSource(), notifier: { notify: async () => ({}) },
  });
  await services["merge-tracking"].pass({ budgetMs: 20_000 });
};
const row = async (w: World) => (await w.h.store.get(recoveryRowKey(TASK_ID)))!;
/** How long after now the row is due again, in minutes. */
const dueIn = async (w: World) => ((await row(w))["nextAttemptAt"] as number - w.clock.ms) / MINUTE;

/** Two jobs read the three pull requests (the second one's CI failing) and find nothing new; the row's last change was three days ago, so a job that reads nothing new waits the idle tier (an hour or more). */
async function idleRow(w: World) {
  w.world.prs[1]!.model.setChecks(w.world.prs[1]!.head, [FAILING]);
  await job(w);
  w.clock.ms += 2 * MINUTE;
  await job(w);
  w.clock.ms += 2 * MINUTE;
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set(["changedAt"], w.clock.ms - 3 * DAY)] });
}

const cutAtLib = (w: World) => {
  const get = w.h.store.get.bind(w.h.store);
  let cut = false;
  w.h.store.get = async (key) => { if (!cut && key.sk.startsWith("MERGE_TRACKING#lib")) { cut = true; throw new PassBudgetExhausted(); } return await get(key); };
  return () => cut;
};

describe("a job cut after a pull request of the task changed", () => {
  it("settles as changed: the job that finishes the task is read again in minutes, not after the idle tier, and the waits grow again once nothing is new", async () => {
    const w = await world();
    await idleRow(w);
    w.world.prs[1]!.model.setChecks(w.world.prs[1]!.head, [PASSING]);
    const cutOnce = cutAtLib(w);
    await job(w);
    expect(cutOnce()).toBe(true);
    expect((await row(w))["trackingCursor"]).toBe(2);
    // The cut job wrote the change: quiet starts over, and the change time is now.
    expect(await row(w)).toMatchObject({ quiet: 0, changedAt: w.clock.ms });
    // The job that finishes the task reads only the third pull request and finds nothing changed: the row is read again from the first in minutes (an hour or more before).
    w.clock.ms += 2 * MINUTE;
    await job(w);
    expect((await row(w))["trackingCursor"] ?? 0).toBe(0);
    expect(await dueIn(w)).toBeLessThanOrEqual(5);
    // No loop: the jobs that read everything and find nothing new wait longer each time.
    const waits: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      w.clock.ms += Math.ceil(await dueIn(w)) * MINUTE;
      await job(w);
      waits.push(await dueIn(w));
    }
    expect(waits[3]!).toBeGreaterThan(waits[0]!);
    expect(waits.every((wait, at) => at === 0 || wait >= waits[at - 1]!)).toBe(true);
  }, 120_000);

  it("a job cut when nothing had changed leaves the row's change time and quiet count alone (no extra reads)", async () => {
    const w = await world();
    await idleRow(w);
    const before = await row(w);
    const cutOnce = cutAtLib(w);
    await job(w);
    expect(cutOnce()).toBe(true);
    const after = await row(w);
    expect(after["changedAt"]).toBe(before["changedAt"]);
    expect(after["quiet"]).toBe(before["quiet"]);
    w.clock.ms += 2 * MINUTE;
    await job(w);
    expect(await dueIn(w)).toBeGreaterThan(30);
  }, 120_000);
});
