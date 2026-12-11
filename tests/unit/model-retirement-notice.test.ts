// A model retirement reaches the company's admins in time (30 days, 7 days, the day), once each, in fixed words; the dates are the provider's own data from the gateway's offered answer.
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, type ConversationRef, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { ADMIN_NOTICE_LINE, PENDING_PK, drainWebSink, tellAdminNotice } from "../../packages/broker/src/core/notifier/index.js";
import { RETIREMENT_NOTICE_LATE_DAYS, retirementNoticeStage, sweepModelRetirement, type RetirementSweepPorts } from "../../packages/broker/src/core/notify/model-retirement-notice.js";

const ORG = IMPLICIT_COMPANY_ID as OrgId;
const ADMIN = "local-owner";
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const DAY = 86_400_000;
const RETIRES = Date.UTC(2026, 11, 11);
const ON = "2026-12-11";

function world(over: Partial<RetirementSweepPorts> = {}) {
  const store = new MemoryDocumentStore();
  const clock = { ms: RETIRES - 40 * DAY };
  const queued: Array<{ noticeId: string; kind: string; developerIds: readonly string[] }> = [];
  const ports: RetirementSweepPorts = {
    store, pinned: async () => "gpt-5", list: async () => ({ retiring: [{ model: "gpt-5", on: ON }] }), adminsOf: async () => [ADMIN],
    tellAdmins: async (notice) => { queued.push({ noticeId: notice.noticeId, kind: notice.kind, developerIds: notice.developerIds }); return tellAdminNotice({ store, orgId: ORG, now: () => clock.ms, canNotify: () => true }, notice); },
    now: () => clock.ms, ...over,
  };
  return { store, clock, queued, ports, sweep: () => sweepModelRetirement(ports, ORG) };
}

describe("when a notice is due", () => {
  it("is nothing before 30 days, the 30-day notice from 30 days, the 7-day one from 7 days, and the day's from the day on", () => {
    const at = (days: number) => retirementNoticeStage(ON, RETIRES - days * DAY);
    expect(at(60)).toBeUndefined();
    expect(at(31)).toBeUndefined();
    expect(at(30)).toBe("30d");
    expect(at(8)).toBe("30d");
    expect(at(7)).toBe("7d");
    expect(at(1)).toBe("7d");
    expect(retirementNoticeStage(ON, RETIRES - 1)).toBe("7d");
    expect(retirementNoticeStage(ON, RETIRES)).toBe("day");
    expect(retirementNoticeStage(ON, RETIRES + 3 * DAY)).toBe("day");
    expect(retirementNoticeStage("not-a-day", RETIRES)).toBeUndefined();
  });
});

describe("the sweep, with the clock moved", () => {
  it("tells the admins once at each moment: 30 days, 7 days and the day; a second sweep the same day tells nothing, even after the first was delivered and removed", async () => {
    const w = world();
    expect(await w.sweep()).toBe(0);
    w.clock.ms = RETIRES - 30 * DAY;
    expect(await w.sweep()).toBe(1);
    expect(await w.sweep()).toBe(0);
    // Delivered and gone from the queue: the marker still stops a re-tell.
    for (const row of (await w.store.query({ pk: PENDING_PK })).items) await w.store.delete({ key: { pk: String(row.pk), sk: String(row.sk) } });
    expect(await w.sweep()).toBe(0);
    w.clock.ms = RETIRES - 20 * DAY; expect(await w.sweep()).toBe(0);
    w.clock.ms = RETIRES - 7 * DAY; expect(await w.sweep()).toBe(1);
    w.clock.ms = RETIRES - 2 * DAY; expect(await w.sweep()).toBe(0);
    w.clock.ms = RETIRES; expect(await w.sweep()).toBe(1);
    w.clock.ms = RETIRES + DAY; expect(await w.sweep()).toBe(0);
    expect(w.queued).toHaveLength(3);
    expect(new Set(w.queued.map((q) => q.noticeId)).size).toBe(3);
    expect(w.queued.every((q) => q.kind === "model_retiring" && q.developerIds.join() === ADMIN)).toBe(true);
  });
  it("a first sight that is late tells once for the nearest moment passed, not for each; a model shut down long ago is not news", async () => {
    const late = world();
    late.clock.ms = RETIRES - 3 * DAY;
    expect(await late.sweep()).toBe(1);
    expect(await late.sweep()).toBe(0);
    expect(late.queued).toHaveLength(1);
    const old = world();
    old.clock.ms = RETIRES + (RETIREMENT_NOTICE_LATE_DAYS + 1) * DAY;
    expect(await old.sweep()).toBe(0);
    const recent = world({ list: async () => ({ retired: [{ model: "gpt-5", on: ON }] }) });
    recent.clock.ms = RETIRES + 2 * DAY;
    expect(await recent.sweep()).toBe(1);
  });
  it("tells only about the model the company pinned, and only when the gateway holds a day for it", async () => {
    for (const over of [
      { pinned: async () => undefined }, { pinned: async () => "gpt-6.2-sol" }, { list: async () => ({}) }, { list: async () => ({ retiring: [{ model: "other", on: ON }] }) },
      { pinned: async () => "bad name" },
    ] satisfies Array<Partial<RetirementSweepPorts>>) {
      const w = world(over); w.clock.ms = RETIRES - 5 * DAY;
      expect(await w.sweep()).toBe(0);
      expect(w.queued).toEqual([]);
    }
  });
  it("is quiet and writes no marker when the gateway cannot be read, nobody is an admin, or nothing can be queued; a later sweep then tells", async () => {
    let fail = true; let admins: string[] = [];
    const w = world({ list: async () => { if (fail) throw new Error("gateway down"); return { retiring: [{ model: "gpt-5", on: ON }] }; }, adminsOf: async () => admins });
    w.clock.ms = RETIRES - 5 * DAY;
    expect(await w.sweep()).toBe(0);
    fail = false;
    expect(await w.sweep()).toBe(0);
    admins = [ADMIN];
    expect(await w.sweep()).toBe(1);
    const none = world({ tellAdmins: async () => 0 }); none.clock.ms = RETIRES - 5 * DAY;
    expect(await none.sweep()).toBe(0);
    const again = world(); again.clock.ms = RETIRES - 5 * DAY; again.ports.tellAdmins = async () => 0;
    expect(await again.sweep()).toBe(0);
    again.ports.tellAdmins = async (n) => tellAdminNotice({ store: again.store, orgId: ORG, now: () => again.clock.ms, canNotify: () => true }, n);
    expect(await again.sweep()).toBe(1);
  });
  it("never throws on a store fault", async () => {
    const w = world({ store: { get: async () => { throw new Error("down"); }, put: async () => { throw new Error("down"); }, delete: async () => { throw new Error("down"); } } });
    w.clock.ms = RETIRES - 5 * DAY;
    expect(await w.sweep()).toBe(0);
  });
});

describe("the notice that reaches the admin", () => {
  it("is told through the usual chat in fixed words that name no model, only to a person who is an admin now", async () => {
    const w = world(); w.clock.ms = RETIRES - 5 * DAY;
    const registry = createAdapterRegistry(); const adapter = new FakeChannelAdapter();
    registry.register("channel", "examplechat", adapter);
    await writeNotifyPrefs({ store: w.store, now: () => new Date(w.clock.ms) }, ORG, ADMIN, { targets: [{ channel: "examplechat", conversation: CONVERSATION }], muted: false });
    expect(await w.sweep()).toBe(1);
    const deliver = (adminNotice: (org: string, who: string) => Promise<boolean>) => drainWebSink({ store: w.store, registry, now: () => w.clock.ms, log: () => undefined, adminNotice });
    expect(await deliver(async () => false)).toMatchObject({ sent: 0, dropped: 1 });
    expect(adapter.delivered).toHaveLength(0);
    const again = world(); again.clock.ms = RETIRES - 5 * DAY;
    await writeNotifyPrefs({ store: again.store, now: () => new Date(again.clock.ms) }, ORG, ADMIN, { targets: [{ channel: "examplechat", conversation: CONVERSATION }], muted: false });
    await again.sweep();
    const sent = await drainWebSink({ store: again.store, registry, now: () => again.clock.ms, log: () => undefined, adminNotice: async (_org, who) => who === ADMIN });
    expect(sent).toMatchObject({ people: 1, sent: 1, dropped: 0 });
    const text = (adapter.delivered[0]!.data as { text: string }).text;
    expect(text).toContain(ADMIN_NOTICE_LINE.model_retiring.title);
    expect(text).toContain(ADMIN_NOTICE_LINE.model_retiring.status);
    expect(text).not.toMatch(/gpt-5|mr-2026|2026-12/u);
  });
});
