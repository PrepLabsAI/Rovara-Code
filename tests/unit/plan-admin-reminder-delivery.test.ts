// "Remind the admins" (owner decision 2026-12-11), the delivery side: the pending row the reminder writes reaches a person as one plain notice (the asker's name, why it needs an admin, the task's link, no dollar figure), only while they are a
// company owner or admin NOW (read at delivery; no reader wired means nobody) and while the task is open and its plan still waits over the spending limit. The writing side is in `task-action-door.test.ts`.
import { describe, expect, it } from "vitest";
import { INDEX_EXPIRY_ATTRIBUTE, adminReminderWords, type ConversationRef, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { drainWebSink } from "../../packages/broker/src/core/notifier/index.js";
import { PLAN_ADMIN_REMINDER, pendingRowKey } from "../../packages/broker/src/core/notify/pending-keys.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const ORG = TEST_COMPANY as OrgId;
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const ADMIN_ID = developerIdOf({ ...OWNER, personId: "ana-admin" });
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const T0 = "2026-12-11T10:00:00.000Z";
const NOW_MS = Date.parse("2026-12-11T10:05:00.000Z");
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const waiting = { stage: "PLAN_REVIEW", state: "WAITING" };

async function world(task: Record<string, unknown> = { workflow: waiting, runEstimate: { lowUsd: 1, highUsd: 40 } }) {
  const store = new MemoryDocumentStore();
  await store.transact(createTaskSessionItems({ orgId: ORG, sessionId: SESSION, taskId: TASK, project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Add retry", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID }, now: T0 }));
  await store.put({ item: { ...taskKey(TASK), entityType: "TASK", taskId: TASK, companyId: ORG, ...task } });
  const registry = createAdapterRegistry();
  const adapter = new FakeChannelAdapter();
  registry.register("channel", "examplechat", adapter);
  for (const id of [OWNER_ID, ADMIN_ID]) await writeNotifyPrefs({ store, now: () => new Date(NOW_MS) }, ORG, id, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }], muted: false });
  const row = (developerId: string, remindedBy = "Pat Asker") => store.put({ item: { ...pendingRowKey(ORG, developerId, SESSION, PLAN_ADMIN_REMINDER), entityType: "NOTIFY_PENDING", orgId: ORG, developerId, sessionId: SESSION, kind: PLAN_ADMIN_REMINDER, at: T0, remindedBy, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(NOW_MS / 1000) + 86_400 } });
  const deliver = (adminNotice?: (org: string, who: string) => Promise<boolean>) => drainWebSink({ store, registry, now: () => NOW_MS, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}`, ...(adminNotice === undefined ? {} : { adminNotice }) });
  return { store, adapter, row, deliver };
}
const isAdmin = async (_org: string, who: string) => who === ADMIN_ID;

describe("the reminder an admin reads", () => {
  it("is one plain notice with the asker's name, the reason and the task's link, and no dollar figure", async () => {
    const w = await world();
    await w.row(ADMIN_ID);
    expect(await w.deliver(isAdmin)).toMatchObject({ sent: 1 });
    expect(w.adapter.delivered).toHaveLength(1);
    const text = JSON.stringify(w.adapter.delivered[0]);
    expect(text).toContain(adminReminderWords("Pat Asker"));
    expect(text).toContain(`https://example.test/sessions/${SESSION}`);
    expect(text).not.toMatch(/\$\s?\d|\b40\b/u);
    expect(await w.deliver(isAdmin)).toMatchObject({ sent: 0 });
    expect(w.adapter.delivered).toHaveLength(1);
  });
  it("is told to nobody when no admin reader is wired, and to nobody who is not an admin now", async () => {
    const w = await world();
    await w.row(ADMIN_ID);
    await w.row(OWNER_ID);
    expect(await w.deliver()).toMatchObject({ sent: 0 });
    expect(await w.deliver(async () => false)).toMatchObject({ sent: 0 });
    expect(await w.deliver(async () => { throw new Error("down"); })).toMatchObject({ sent: 0 });
    expect(w.adapter.delivered).toEqual([]);
  });
  it("is dropped once the plan is decided, the task is closed or the plan is back under the limit", async () => {
    for (const task of [
      { workflow: { stage: "IMPLEMENT", state: "RUNNING" }, runEstimate: { lowUsd: 1, highUsd: 40 } },
      { workflow: waiting, closedAt: T0, runEstimate: { lowUsd: 1, highUsd: 40 } },
      { workflow: waiting, runEstimate: { lowUsd: 1, highUsd: 25 } },
    ]) {
      const w = await world(task);
      await w.row(ADMIN_ID);
      expect(await w.deliver(isAdmin)).toMatchObject({ sent: 0 });
      expect(w.adapter.delivered).toEqual([]);
    }
  });
  it("makes an email address in the asker's name safe", async () => {
    const w = await world();
    await w.row(ADMIN_ID, "pat@example.test");
    await w.deliver(isAdmin);
    expect(JSON.stringify(w.adapter.delivered[0])).not.toContain("pat@example.test");
  });
});
