// UX lane I (1211): a project that takes the new default (Full: one root comment edited in place, plus replies when a person must act and when the pull request opens) still gets ONE ticket message for a stop. The stop line is
// lane C's (a one-shot comment through the one sender, outside the thread); the thread adds nothing of its own for a stop, while a question and a plan ready still get their replies.
import { describe, expect, it } from "vitest";
import { change, codeMilestoneKey, intakeItemIdOf, stopOf, type ExternalAccountRef, type TypedStop } from "@agentx/contracts";
import { refreshTicketThread, ticketUpdatesHandler, noteTicketStopped, noteTicketResumed, type MomentTable, type TicketUpdatesDependencies } from "../../packages/broker/src/core/ticket-updates/index.js";
import { saveTicketUpdates } from "../../packages/broker/src/core/ticket-updates/index.js";
import { appendTaskLog, questionEntriesOf } from "../../packages/broker/src/core/task-log/index.js";
import { createLocalIntake, type LocalIntake } from "../../packages/broker/src/core-host/app/intake.js";
import { createLocalMilestones } from "../../packages/broker/src/core-host/app/tracking.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { readIntakeItem } from "../../packages/broker/src/core/intake/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { testOwnerIdentity, testOwnerPrincipal } from "../support/test-owner.js";
import { FAKE_TRACKER_KIND, FakeTracker } from "../../packages/broker/src/plugins/fake/tracker.js";
import { COMPANY, createHarness } from "../support/task-flow-harness.js";
import { randomUUID } from "node:crypto";

const OWNER_ACCOUNT: ExternalAccountRef = { provider: FAKE_TRACKER_KIND, tenant: "", accountId: "u-owner" };
const SOURCE = { channel: "tracker", system: FAKE_TRACKER_KIND, when: { label: "rovara" } };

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


const levelOf = (w: World, level: "full" | "status_only" | undefined) => saveTicketUpdates({ store: w.h.store, now: () => w.h.clock.now }, {
  orgId: COMPANY, project: "payments", requestId: randomUUID(), by: "owner", settings: { comments: true, changeStatus: false, statuses: {}, ...(level === undefined ? {} : { level }) },
});
/** Every message the ticket got (a new comment, root or reply); an edit of the root is not a message. */
const messages = (w: World) => w.tracker.writes.filter((write) => write.kind === "comment");

describe("a stopped task on a Full level project gets exactly one ticket message", () => {
  for (const level of ["full", undefined] as const) {
    it(`${level ?? "no level saved (the default)"}: a typed stop writes lane C's one line and no thread reply, whatever the task log holds`, async () => {
      const w = await world();
      await levelOf(w, level);
      // A question waiting in the log (the thread would reply for THIS), already answered, then the stop.
      await w.block(stopOf("MODEL_UNAVAILABLE"), 5);
      await noteTicketStopped(w.table, w.taskId);
      await w.milestones.deliver(w.taskId);
      w.h.clock.advance(300);
      await w.milestones.deliverDue();
      const written = messages(w);
      expect(written).toHaveLength(1);
      expect(written[0]!.key).toMatch(new RegExp(`^ticket_update:${w.taskId}:stopped#[0-9a-f]{24}$`, "u"));
      expect(written[0]!.value).toBe(`Stopped: The model is not available to your company right now. Retry now: ${w.page}`);
      expect(written[0]).not.toHaveProperty("parentId");
    });
  }

  it("the stop is still one message when the log holds a question: the thread's own reply is the question's, the stop line is lane C's, and the stop adds no second one", async () => {
    const w = await world();
    await levelOf(w, "full");
    await appendTaskLog(w.h.store, { orgId: COMPANY, taskId: w.taskId, entries: questionEntriesOf({ round: 1, at: new Date(w.h.clock.now).toISOString(), questions: [{ id: "q1", text: "Cap value?", options: [{ id: "a", label: "20,000" }, { id: "b", label: "50,000" }] }] }) });
    await refreshTicketThread(w.deps, w.taskId);
    const replies = messages(w).filter((write) => "parentId" in write);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.value).toContain("Cap value?");
    w.tracker.writes.length = 0;
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    await refreshTicketThread(w.deps, w.taskId);
    expect(messages(w)).toHaveLength(1);
    expect(messages(w)[0]!.value).toMatch(/^Stopped: /u);
    // Told again (a re-run): still one.
    await noteTicketStopped(w.table, w.taskId);
    await w.milestones.deliver(w.taskId);
    expect(messages(w)).toHaveLength(1);
    // And going on again is lane C's own one line, not a thread reply.
    await w.running(6);
    await noteTicketResumed(w.table, w.taskId);
    expect(messages(w)).toHaveLength(2);
    expect(messages(w).every((write) => !("parentId" in write))).toBe(true);
  });

  it("a status_only project saved on purpose keeps one stop line too (the control)", async () => {
    const w = await world();
    await levelOf(w, "status_only");
    await w.block(stopOf("PROVIDER_ERROR"), 5);
    await noteTicketStopped(w.table, w.taskId);
    expect(messages(w)).toHaveLength(1);
  });
});
