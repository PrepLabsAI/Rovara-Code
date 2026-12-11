// Fix lane C (1211): a task that was given from a ticket and later stops (a typed stop, a spending limit, a block that waits for a person) is told to that ticket, once per stop, in the stop words table's sentence with the
// task's own link; and when it goes on again the ticket hears that in one line. A re-run says nothing twice, a failed post is tried again by the milestone's own retry, and nothing the ticket should not read (a secret's name,
// a check, a file, a figure) is written.
import { describe, expect, it } from "vitest";
import { change, codeMilestoneKey, intakeItemIdOf, stopOf, stopWords, type CodeMilestone, type ExternalAccountRef, type OrgId, type TypedStop } from "@agentx/contracts";
import { sendTicketUpdate, ticketMomentsOnChange, ticketUpdatesHandler, noteTicketResumed, noteTicketStopped, type MomentTable, type TicketUpdatesDependencies } from "../../packages/broker/src/core/ticket-updates/index.js";
import { createLocalIntake, type LocalIntake } from "../../packages/broker/src/core-host/app/intake.js";
import { createLocalMilestones } from "../../packages/broker/src/core-host/app/tracking.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { readIntakeItem } from "../../packages/broker/src/core/intake/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { RESUMED_SENTENCE } from "../../packages/broker/src/core/notifier/words.js";
import { testOwnerIdentity, testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_TRACKER_KIND, FakeTracker } from "../../packages/broker/src/plugins/fake/tracker.js";
import { COMPANY, createHarness } from "../support/task-flow-harness.js";

const OWNER_ACCOUNT: ExternalAccountRef = { provider: FAKE_TRACKER_KIND, tenant: "", accountId: "u-owner" };
const SOURCE = { channel: "tracker", system: FAKE_TRACKER_KIND, when: { label: "rovara" } };

/** A fake whose first comments fail the way a network does (a fault that may pass). */
class FlakyTracker extends FakeTracker {
  failures = 0;
  override async comment(...args: Parameters<FakeTracker["comment"]>): ReturnType<FakeTracker["comment"]> {
    if (this.failures > 0) { this.failures -= 1; throw new Error("network down"); }
    return super.comment(...args);
  }
}

async function world(tracker: FakeTracker = new FakeTracker()) {
  const h = createHarness({ understandFirst: true });
  h.deps.startExtras = createSessionStartExtras(COMPANY);
  await h.registerProject();
  const owner = testOwnerPrincipal({ companyId: COMPANY });
  const registry = createAdapterRegistry();
  registry.register("identity", "local-owner", testOwnerIdentity({ companyId: COMPANY, linkedAccounts: [OWNER_ACCOUNT] }));
  registry.register("tracker", FAKE_TRACKER_KIND, tracker);
  const milestones = createLocalMilestones({ store: h.store, now: () => h.clock.now });
  h.deps.milestones = milestones;
  const quiet = { register: () => () => undefined, items: (...args: Parameters<typeof milestones.items>) => milestones.items(...args), deliver: async () => undefined };
  const intake: LocalIntake = createLocalIntake({ registry, flow: h.flow, companyId: COMPANY, owner, milestones: quiet, now: () => h.clock.now, fenceKey: Buffer.alloc(32, 7) });
  await intake.routes({ method: "PUT", path: "/v1/app/projects/payments/intake/sources", headers: {}, body: JSON.stringify({ sources: [SOURCE] }) }, h.owner);
  tracker.addItem("T-1", { title: "Refunds fail", body: "Refunds over 100 fail." });
  tracker.asked = [{ ref: { tracker: FAKE_TRACKER_KIND, id: "T-1", url: "https://host.example.test/items/T-1" }, title: "Refunds fail", body: "Refunds over 100 fail.", reporter: "Dana", actor: { kind: "person", account: OWNER_ACCOUNT } }];
  await intake.poll();
  const item = (await readIntakeItem({ store: h.store, now: () => h.clock.now }, COMPANY, "payments", intakeItemIdOf(FAKE_TRACKER_KIND, "T-1")))!;
  const taskId = item.taskId!;
  const sessionId = item.sessionId!;
  const pageOf = (task: { taskId: string }): string => `https://app.example.test/tasks/${task.taskId}`;
  const deps: TicketUpdatesDependencies = { store: h.store, now: () => h.clock.now, trackerFor: () => tracker, scope: { orgId: COMPANY }, taskShared: async () => true, pageOf };
  milestones.register(ticketUpdatesHandler(deps));
  const table: MomentTable = { store: h.store, milestones, now: () => h.clock.now, companyId: COMPANY };
  const setWorkflow = async (workflow: Record<string, unknown>): Promise<void> => { await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", workflow as never)] }); };
  const block = (stop: TypedStop | undefined, revision: number, extra: Record<string, unknown> = {}) => setWorkflow({
    stage: "BUILD", state: "BLOCKED", revision, blockReason: "npm test failed in src/payments/refund.ts (token ghp_secretvalue)", ...(stop === undefined ? {} : { blockStop: { reason: "npm test failed in src/payments/refund.ts (token ghp_secretvalue)", stop } }), ...extra,
  });
  const running = (revision: number) => setWorkflow({ stage: "BUILD", state: "RUNNING", revision });
  // The intake's own `started` milestone is told first, so the tests read only what the stop adds.
  await milestones.deliver(taskId);
  tracker.writes.length = 0;
  const comments = () => tracker.writes.filter((write) => write.kind === "comment");
  return { h, tracker, milestones, deps, table, taskId, sessionId, block, running, setWorkflow, comments, page: pageOf({ taskId }) };
}
type World = Awaited<ReturnType<typeof world>>;

const stopped = (w: World, over: Partial<CodeMilestone> = {}): CodeMilestone => ({ kind: "stopped", orgId: COMPANY, taskId: w.taskId, at: new Date(w.h.clock.now).toISOString(), text: "The task stopped.", ...over });

describe("a stopped task is told to the ticket it came from", () => {
  it("posts exactly one stop line, in the words table's sentence, with the task's link and nothing internal", async () => {
    const w = await world();
    await w.block(stopOf("MODEL_UNAVAILABLE", { model: "internal-model-name-7" }), 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()).toHaveLength(1);
    const line = w.comments()[0]!;
    expect(line.value).toBe(`Stopped: The model is not available to your company right now. Retry now: ${w.page}`);
    expect(line.item).toBe("T-1");
    expect(line.key).toMatch(new RegExp(`^ticket_update:${w.taskId}:stopped#[0-9a-f]{24}$`, "u"));
    // Nothing the ticket should not read: no parameter that names a model, a secret or a check, and none of the block's own words.
    expect(line.value).not.toMatch(/internal-model|refund\.ts|ghp_|npm test/u);
  });

  it("says a missing secret and a failing check without their names", async () => {
    const w = await world();
    await w.block(stopOf("SECRET_MISSING", { secret: "STRIPE_LIVE_KEY", check: "refund-suite" }), 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()[0]!.value).not.toMatch(/STRIPE_LIVE_KEY|refund-suite/u);
    expect(w.comments()[0]!.value).toContain("Stopped: Setup needs the secret a project secret");
  });

  it("a re-run posts no duplicate: the same stop committed again, the same milestone delivered again, and the handler told twice", async () => {
    const w = await world();
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    await noteTicketStopped(w.table, w.taskId);
    await w.block(stopOf("PROVIDER_ERROR"), 6);
    await noteTicketStopped(w.table, w.taskId);
    await w.milestones.deliver(w.taskId);
    w.h.clock.advance(300);
    await w.milestones.deliverDue();
    // The very milestone, handed to the handler again (the process stopped before it was marked told): the claim says it was sent.
    const row = (await w.h.store.get(codeMilestoneKey(w.taskId, "stopped", 5)))!;
    expect(await sendTicketUpdate(w.deps, stopped(w, { at: row["at"] as string }))).toBe("already_sent");
    expect(w.comments()).toHaveLength(1);
  });

  it("an unlinked person gets the link-your-account words (the cause alone: the task page is no use to them)", async () => {
    const w = await world();
    await w.block(stopOf("ACCOUNT_NOT_LINKED"), 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()).toHaveLength(1);
    expect(w.comments()[0]!.value).toBe("Stopped: Rovara does not know you yet. Link your account from the link Rovara sends you.");
  });

  it("tells a spending limit in its fixed words, never a figure", async () => {
    const w = await world();
    const stop = { limit: "task", overMicros: 2_340_000, spentMicros: 7_340_000, limitMicros: 5_000_000 };
    await w.setWorkflow({ stage: "BUILD", state: "BLOCKED", revision: 5, stop, blockReason: stopWords(stop as never) });
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()[0]!.value).toBe(`Stopped: this task reached its own spending limit. Close it, or start a new task.\nOpen the task: ${w.page}`);
    expect(w.comments()[0]!.value).not.toContain("$");
  });

  it("tells a block with no typed stop in one plain sentence, not the block's own words", async () => {
    const w = await world();
    await w.block(undefined, 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()[0]!.value).toBe(`Needs you: Rovara can't go on with this task until someone looks at it.\nOpen the task: ${w.page}`);
  });

  it("says nothing for a stop that was lifted before the delivery, and nothing for a task that is not blocked", async () => {
    const w = await world();
    await w.running(4);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()).toEqual([]);
    expect(await sendTicketUpdate(w.deps, stopped(w))).toBe("not_stopped");
    expect(w.comments()).toEqual([]);
  });

  it("is told by the session's change: a blocked task's summary, once, and a task that went on says so", async () => {
    const w = await world();
    const hook = ticketMomentsOnChange(w.table);
    const change = (state: string, statusChanged: boolean) => ({ orgId: COMPANY, sessionId: w.sessionId, session: { subject: { kind: "task", taskId: w.taskId } }, summary: { display: { state } }, statusChanged, ended: false }) as never;
    await w.block(stopOf("RATE_LIMITED"), 5);
    await hook(change("needs_you", true));
    await hook(change("needs_you", false));
    expect(w.comments()).toHaveLength(1);
    expect(w.comments()[0]!.value).toContain("Stopped: The model is rate limited right now.");
    await w.running(6);
    await hook(change("building", true));
    await hook(change("building", true));
    expect(w.comments().map((write) => write.value)).toEqual([expect.stringContaining("Stopped:"), RESUMED_SENTENCE]);
  });
});

describe("a task that goes on again says so once, and a new stop is told again", () => {
  it("one resume line per stop; a second stop after it is a second stop line", async () => {
    const w = await world();
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    w.h.clock.advance(60);
    await w.running(6);
    await noteTicketResumed(w.table, w.taskId);
    await noteTicketResumed(w.table, w.taskId);
    expect(w.comments().map((write) => write.value)).toEqual([expect.stringContaining("Stopped: The AI service had an error"), RESUMED_SENTENCE]);
    w.h.clock.advance(60);
    await w.block(stopOf("NO_PROGRESS"), 8);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()).toHaveLength(3);
    expect(w.comments()[2]!.value).toContain("Stopped: The task made no progress for a long time.");
  });

  it("says nothing about going on for a task that was never stopped, or that ended", async () => {
    const w = await world();
    await w.running(3);
    await noteTicketResumed(w.table, w.taskId);
    expect(w.comments()).toEqual([]);
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    await w.setWorkflow({ stage: "CLOSED", state: "COMPLETE", revision: 6 });
    await noteTicketResumed(w.table, w.taskId);
    expect(w.comments()).toHaveLength(1);
  });
});

describe("a failed post is not lost", () => {
  it("is tried again by the milestone's own retry, and posts once", async () => {
    const tracker = new FlakyTracker();
    const w = await world(tracker);
    tracker.failures = 1;
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(w.comments()).toEqual([]);
    w.h.clock.advance(120);
    await w.milestones.deliverDue();
    expect(w.comments()).toHaveLength(1);
    w.h.clock.advance(600);
    await w.milestones.deliverDue();
    expect(w.comments()).toHaveLength(1);
  });
});

describe("a task that did not come from a ticket", () => {
  it("is not written about: a stop of another company's task writes no milestone", async () => {
    const w = await world();
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped({ ...w.table, companyId: "org_zzzzzzzzzzzzzzzzzzzz" as OrgId }, w.taskId);
    expect(w.comments()).toEqual([]);
  });
});
