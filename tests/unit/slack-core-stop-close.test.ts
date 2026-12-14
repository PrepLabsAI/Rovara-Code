// RR1214-3 and its follow-ups (L1-L3): a typed Slack stop on a core task that is not running. A waiting task is closed through the SLACK task action door (so the audit says Slack, not the page), a task that is already over says so, and a person who
// may not close a waiting task is told only its owner can (never "stopping").
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { BrokerRequest, BrokerResponse } from "../../packages/broker/src/handler.js";

import type * as boundary from "../../packages/broker/src/aws/engine-boundary.js";
import { closeCoreTaskAs, type CoreTaskEntry } from "../../packages/broker/src/aws/engine-boundary.js";

vi.mock("../../packages/broker/src/aws/engine-boundary.js", async (importOriginal) => ({ ...await importOriginal<typeof boundary>(), isCoreTask: async () => true }));

import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { coreThreadStop, slackPlaceOf } from "../../packages/broker/src/aws/slack-core-stop.js";

const TASK = randomUUID();
const table = { documentClient: { send: async () => ({}) }, tableName: "t" };
const shared = { taskId: TASK, project: "payments" } as never;
const binding = { projectName: "payments" };
const caller = async () => ({ developerId: "d".repeat(64), sessionId: "s", name: "Pat" });
const thread = { teamId: "T0TEAM", channelId: "C0CHAN", threadTs: "1695500000.000001" };
const place = slackPlaceOf(thread, "U0PAT");
const json = (statusCode: number, body: unknown): BrokerResponse => ({ statusCode, headers: {}, body: JSON.stringify(body) });
const offer = (id: string, revision = 0) => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision } });
const DIGEST = "a".repeat(64);
const described = (fields: unknown[] = []) => ({ mode: "describe" as const, description: { status: "ok" as const, label: "Close task", spec: { fields }, confirm: { title: "Close this task", lines: [], button: "Close task", danger: true }, confirmDigest: DIGEST, binding: { revision: 3 } } });
const performed = (result: Record<string, unknown>) => ({ mode: "perform" as const, result });

interface World { offers?: string[] | undefined; status?: string | undefined; /** The standing read answers nothing (a person who may not read the task, another company's task). */ unreadable?: true; describe?: unknown; perform?: unknown }

/** A core entry: the offers a place reads, the Slack task action door (describe, perform), the task's standing, and the plain route (the core's cancel, and the web's door, which a stop must NOT use). */
function entryOf(world: World) {
  const routed: Array<{ path: string; body: Record<string, unknown> }> = [];
  const doorCalls: Array<Record<string, unknown>> = [];
  const offerReads: Array<unknown> = [];
  const entry = {
    route: async (request: BrokerRequest) => {
      routed.push({ path: request.path, body: JSON.parse(request.body ?? "{}") as Record<string, unknown> });
      return request.path.endsWith("/cancel") ? json(200, { task: {} }) : json(200, { view: {} });
    },
    ...(world.offers === undefined ? {} : { taskActions: async (_caller: unknown, _taskId: string, at?: unknown) => { offerReads.push(at); return world.offers!.map((id) => offer(id, 3)); } }),
    taskAction: async (_caller: unknown, input: Record<string, unknown>) => { doorCalls.push(input); return input.mode === "describe" ? (world.describe ?? described()) : (world.perform ?? performed({ status: "done" })); },
    ...(world.unreadable === true ? { taskStanding: async () => undefined } : world.status === undefined ? {} : { taskStanding: async () => ({ view: { status: world.status } }) }),
  } as unknown as CoreTaskEntry;
  return { entry, routed, doorCalls, offerReads };
}

const ORIGIN = "https://app.example.com";
const stop = (entry: CoreTaskEntry) => coreThreadStop(table, entry, shared, binding, caller, place, ORIGIN);

describe("a typed stop on a core task that is waiting (L1: the Slack door)", () => {
  it("closes it through the Slack task action door, from this thread and this Slack user, and never through the web's route", async () => {
    const { entry, routed, doorCalls, offerReads } = entryOf({ offers: ["task.close", "plan.approve"] });
    expect(await stop(entry)).toEqual({ outcome: "CLOSED", taskId: TASK });
    // The offers are read for this Slack place, the door gets the same place, so the registry binds `via` to Slack (the web door says page).
    expect(offerReads).toEqual([place]); // read once, for this Slack place
    expect(doorCalls.map((call) => call.mode)).toEqual(["describe", "perform"]);
    for (const call of doorCalls) expect(call).toMatchObject({ actionId: "task.close", taskId: TASK, binding: { revision: 3 }, conversation: { channel: "slack", tenant: "T0TEAM", space: "C0CHAN", thread: "1695500000.000001" }, actor: { channel: "slack", tenant: "T0TEAM", userId: "U0PAT" } });
    expect(doorCalls[1]).toMatchObject({ confirmDigest: DIGEST, requestKey: expect.stringContaining(TASK) as string });
    expect(routed).toEqual([]);
  });

  it("still cancels a running task: Stop is offered, so the core's stop runs as before", async () => {
    const { entry, routed, doorCalls } = entryOf({ offers: ["task.stop", "task.close"] });
    expect(await stop(entry)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(routed.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
    expect(doorCalls).toEqual([]);
  });

  it("keeps the old stop where the offers cannot be read", async () => {
    const { entry, routed } = entryOf({});
    expect(await stop(entry)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(routed.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
  });

  it("sends a close that needs a choice about unpublished work to the web, and performs nothing", async () => {
    const { entry, doorCalls } = entryOf({ offers: ["task.close"], describe: described([{ kind: "choice", id: "discard", label: "Unpublished work" }]) });
    expect(await stop(entry)).toEqual({ outcome: "CLOSE_ON_WEB", taskId: TASK });
    expect(doorCalls.map((call) => call.mode)).toEqual(["describe"]);
  });

  it("a perform that needs the discard choice after all is sent to the web", async () => {
    const { entry } = entryOf({ offers: ["task.close"], perform: performed({ status: "refused", code: "TASK_ACTION_NEEDS_INPUT", reason: "needs_input", writes: "none" }) });
    expect(await stop(entry)).toEqual({ outcome: "CLOSE_ON_WEB", taskId: TASK });
  });

  it("L4: a close whose confirm changed (409 on the web, stale at the door) is CLOSE_CHANGED, not the unpublished-work answer", async () => {
    const { entry } = entryOf({ offers: ["task.close"], perform: performed({ status: "refused", code: "TASK_ACTION_STALE", reason: "stale", writes: "none" }) });
    expect(await stop(entry)).toEqual({ outcome: "CLOSE_CHANGED", taskId: TASK });
  });

  it("F2: a close that fails for a reason other than permission (unavailable, busy, not offered after a race, a write that may have happened) is CLOSE_FAILED, never the not-the-owner answer", async () => {
    for (const [code, reason, writes] of [["RUNTIME_UNAVAILABLE", "unavailable", "maybe"], ["WORKSPACE_BUSY", "busy", "none"], ["TASK_ACTION_NOT_OFFERED", "not_offered", "none"]] as const) {
      const failedPerform = entryOf({ offers: ["task.close"], perform: performed({ status: "refused", code, reason, writes }) });
      expect(await stop(failedPerform.entry), reason).toEqual({ outcome: "CLOSE_FAILED", taskId: TASK });
      const failedDescribe = entryOf({ offers: ["task.close"], describe: { mode: "describe", description: { status: "refused", code, reason } } });
      expect(await stop(failedDescribe.entry), reason).toEqual({ outcome: "CLOSE_FAILED", taskId: TASK });
      expect(failedDescribe.doorCalls.map((call) => call.mode), reason).toEqual(["describe"]);
    }
    // Only a real permission refusal is NOT_OWNER.
    for (const [code, reason] of [["FORBIDDEN", "not_yours"], ["TASK_NOT_FOUND", "not_found"], ["SLACK_ACCOUNT_NOT_LINKED", "not_linked"]] as const) {
      const denied = entryOf({ offers: ["task.close"], perform: performed({ status: "refused", code, reason, writes: "none" }) });
      expect(await stop(denied.entry), reason).toEqual({ outcome: "NOT_OWNER" });
    }
  });

  it("F3: the close's request key is derived from the confirm digest, so a retried stop is the same request and a changed task is a new one", async () => {
    const first = entryOf({ offers: ["task.close"] });
    await stop(first.entry);
    const again = entryOf({ offers: ["task.close"] });
    await stop(again.entry);
    expect(first.doorCalls[1]?.requestKey).toBe(`slack-stop:${TASK}:${DIGEST}`);
    expect(again.doorCalls[1]?.requestKey).toBe(first.doorCalls[1]?.requestKey);
    const otherDigest = "b".repeat(64);
    const changed = entryOf({ offers: ["task.close"], describe: { ...described(), description: { ...described().description, confirmDigest: otherDigest } } });
    await stop(changed.entry);
    expect(changed.doorCalls[1]).toMatchObject({ confirmDigest: otherDigest, requestKey: `slack-stop:${TASK}:${otherDigest}` });
  });

  it("F3: a close describe with no confirm digest performs nothing", async () => {
    const bare: Record<string, unknown> = { ...described().description };
    delete bare.confirmDigest;
    const { entry, doorCalls } = entryOf({ offers: ["task.close"], describe: { mode: "describe", description: bare } });
    expect(await stop(entry)).toEqual({ outcome: "CLOSE_FAILED", taskId: TASK });
    expect(doorCalls.map((call) => call.mode)).toEqual(["describe"]);
  });

  it("a refused close (not the owner) is the not-the-owner answer, and a refused describe closes nothing", async () => {
    const refusedPerform = entryOf({ offers: ["task.close"], perform: performed({ status: "refused", code: "FORBIDDEN", reason: "not_yours", writes: "none" }) });
    expect(await stop(refusedPerform.entry)).toEqual({ outcome: "NOT_OWNER" });
    const refusedDescribe = entryOf({ offers: ["task.close"], describe: { mode: "describe", description: { status: "refused", code: "FORBIDDEN", reason: "not_yours" } } });
    expect(await stop(refusedDescribe.entry)).toEqual({ outcome: "NOT_OWNER" });
    expect(refusedDescribe.doorCalls.map((call) => call.mode)).toEqual(["describe"]);
  });

  it("closeCoreTaskAs refuses a missing entry, a bad id, a deployment without the door and an offer that is not Close", async () => {
    const anyone = { developerId: "d", sessionId: "s", name: "n" };
    const close = offer("task.close", 3) as never;
    expect(await closeCoreTaskAs(undefined, anyone, TASK, place, close)).toBe("refused");
    const { entry, doorCalls } = entryOf({ offers: ["task.close"] });
    expect(await closeCoreTaskAs(entry, anyone, "not-a-task", place, close)).toBe("refused");
    expect(await closeCoreTaskAs({ route: async () => undefined }, anyone, TASK, place, close)).toBe("refused");
    expect(await closeCoreTaskAs(entry, anyone, TASK, place, offer("plan.approve") as never)).toBe("refused");
    expect(doorCalls).toEqual([]);
  });
});

describe("a typed stop on a core task with neither Stop nor Close offered", () => {
  it("L2: a task that is already closed (or stopped) says so, instead of the owner-only refusal", async () => {
    for (const status of ["done", "stopped"]) {
      const { entry, routed } = entryOf({ offers: [], status });
      expect(await stop(entry), status).toEqual({ outcome: "ALREADY_ENDED", taskId: TASK });
      expect(routed, status).toEqual([]);
    }
  });

  it("L2: a second stop after a successful close finds nothing offered and says already closed", async () => {
    const world: World = { offers: ["task.close"], status: "needs_you" };
    const first = entryOf(world);
    expect(await stop(first.entry)).toEqual({ outcome: "CLOSED", taskId: TASK });
    const second = entryOf({ offers: [], status: "done" });
    expect(await stop(second.entry)).toEqual({ outcome: "ALREADY_ENDED", taskId: TASK });
  });

  it("L3: a company admin who does not own a waiting task is told only the owner can close it, and no stop is asked of the core", async () => {
    for (const status of ["needs_you", "waiting"]) {
      const { entry, routed, doorCalls } = entryOf({ offers: ["plan.approve"], status });
      expect(await stop(entry), status).toEqual({ outcome: "OWNER_ONLY", taskId: TASK, pageUrl: `${ORIGIN}/app/sessions/${taskSessionId(TASK)}` });
      expect(routed, status).toEqual([]);
      expect(doorCalls, status).toEqual([]);
    }
  });

  it("L3: without a web address the owner-only answer carries no link", async () => {
    expect(await coreThreadStop(table, entryOf({ offers: [], status: "needs_you" }).entry, shared, binding, caller, place)).toEqual({ outcome: "OWNER_ONLY", taskId: TASK });
  });

  it("a running task a person may not stop still goes to the core, whose own rule refuses it (never called waiting)", async () => {
    const { entry, routed } = entryOf({ offers: [], status: "working" });
    expect(await stop(entry)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(routed.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
  });

  it("a person who may not read the task (no standing: another company's or a private task) is never told it ended or waits, and gets no page link: the core's own stop answers", async () => {
    for (const offers of [[], undefined]) {
      const { entry, routed, doorCalls } = entryOf({ offers, unreadable: true });
      const told = await stop(entry);
      expect(told).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
      expect(JSON.stringify(told)).not.toMatch(/ALREADY_ENDED|OWNER_ONLY|pageUrl/u);
      expect(routed.map((call) => call.path)).toEqual([`/v1/dev/tasks/${TASK}/cancel`]);
      expect(doorCalls).toEqual([]);
    }
  });

  it("where the offers cannot be read, a waiting status alone does not say the person may not close (the core's stop runs)", async () => {
    const { entry, routed } = entryOf({ status: "needs_you" });
    expect(await stop(entry)).toEqual({ outcome: "CANCEL_REQUESTED", taskId: TASK });
    expect(routed).toHaveLength(1);
  });
});
