// ONE-PLAN 1210 (PLAN.md 5.6), the notices that are not about a task's view (upkeep paused, setup broken, the admins' knowledge and model notices) told through the one notifier's web sink, not by a row writer of their own: each is told
// once (a repeat, and a redeploy, tell nobody), reaches the chat the person chose through the same drain as a task notice, and is held by their quiet hours and their digest like any other.
import { describe, expect, it } from "vitest";
import type { ConversationRef, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { inboxPartition, writeNotifyPrefs, type NotifyPrefsBody } from "../../packages/broker/src/core/notify/index.js";
import { PENDING_PK, drainWebSink, tellAdminNotice, tellPeople, type Sink } from "../../packages/broker/src/core/notifier/index.js";
import { tellSetupBrokenIn, tellUpkeepPausedIn } from "../support/tell-notice.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const [ADMIN, OTHER_ADMIN] = ["a1".repeat(32), "a2".repeat(32)] as [string, string];
const RECHECK = "ab".repeat(16);
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const clock = { ms: Date.parse("2026-12-11T20:05:00.000Z") };

async function world(people: string[] = [ADMIN, OTHER_ADMIN]) {
  const store = new MemoryDocumentStore();
  const registry = createAdapterRegistry();
  const adapter = new FakeChannelAdapter();
  registry.register("channel", "examplechat", adapter);
  const logs: Array<Record<string, unknown>> = [];
  const prefs = async (person: string, body: NotifyPrefsBody = {}) => { await writeNotifyPrefs({ store, now: () => new Date(clock.ms) }, ORG, person, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }], muted: false, ...body }); };
  for (const person of people) await prefs(person);
  // Each call builds the teller over the store again: a redeploy keeps nothing in memory.
  const deps = { store, now: () => new Date(clock.ms), log: (entry: Record<string, unknown>) => logs.push(entry), recipients: async () => people };
  const upkeepPaused = () => tellUpkeepPausedIn(deps, { orgId: ORG, project: "payments", reason: "monthly_limit" });
  const setupBroken = () => tellSetupBrokenIn(deps, { orgId: ORG, project: "payments", recheckKey: RECHECK });
  const drain = () => drainWebSink({
    store, registry, now: () => clock.ms, log: () => undefined,
    upkeep: { administers: async () => true, setupRead: async () => ({ key: RECHECK, failedStep: "install", fixReady: false }) }, adminNotice: async () => true,
  });
  const pending = async () => (await store.query({ pk: PENDING_PK })).items;
  const inbox = async (person: string) => (await store.query({ pk: inboxPartition(ORG, person) })).items.length;
  return { store, adapter, logs, prefs, upkeepPaused, setupBroken, drain, pending, inbox };
}

describe("a notice with no task view, through the notifier's web sink", () => {
  it("upkeep paused: one pending row and one inbox row for each admin, told once; the same pause again and a redeploy tell nobody, before or after the drain", async () => {
    clock.ms = Date.parse("2026-12-11T20:05:00.000Z");
    const w = await world();
    expect(await w.upkeepPaused()).toEqual({ told: 2, deduped: false });
    expect(await w.pending()).toHaveLength(2);
    expect(await w.inbox(ADMIN)).toBe(1);
    expect(await w.inbox(OTHER_ADMIN)).toBe(1);
    expect(await w.upkeepPaused()).toEqual({ told: 0, deduped: true });
    expect(await w.pending()).toHaveLength(2);
    expect(await w.drain()).toMatchObject({ sent: 2 });
    expect(w.adapter.delivered).toHaveLength(2);
    expect(await w.pending()).toHaveLength(0);
    clock.ms += 3 * 3_600_000;
    expect(await w.upkeepPaused()).toEqual({ told: 0, deduped: true });
    expect(await w.drain()).toMatchObject({ sent: 0 });
    expect(w.adapter.delivered).toHaveLength(2);
  });

  it("setup broken: told once per re-check, and not again after it was drained", async () => {
    clock.ms = Date.parse("2026-12-11T20:05:00.000Z");
    const w = await world([ADMIN]);
    expect(await w.setupBroken()).toEqual({ told: 1, deduped: false });
    expect(await w.drain()).toMatchObject({ sent: 1 });
    expect(await w.setupBroken()).toEqual({ told: 0, deduped: true });
    expect(await w.drain()).toMatchObject({ sent: 0 });
    expect(w.adapter.delivered).toHaveLength(1);
  });

  it("an admin notice is a pending row alone (no inbox row) and the same notice again replaces it, so one message goes", async () => {
    clock.ms = Date.parse("2026-12-11T20:05:00.000Z");
    const w = await world([ADMIN]);
    const tell = () => tellAdminNotice({ store: w.store, orgId: ORG, now: () => clock.ms, canNotify: () => true }, { developerIds: [ADMIN], noticeId: "knowledge-2026-12-11-abcdef0123456789", kind: "knowledge_read" });
    expect(await tell()).toBe(1);
    expect(await tell()).toBe(1);
    expect(await w.pending()).toHaveLength(1);
    expect(await w.inbox(ADMIN)).toBe(0);
    expect(await w.drain()).toMatchObject({ sent: 1 });
    expect(w.adapter.delivered).toHaveLength(1);
  });

  it("a send that fails is counted and logged, the others are still told, and the once-marker is given back so the notice is tried again", async () => {
    const logged: Array<[string, Record<string, unknown>]> = [];
    const flaky: Sink = { async send(binding) { if (binding.kind === "web" && binding.personId === ADMIN) throw new Error("store down"); } };
    expect(await tellPeople({ sinks: { web: flaky }, log: (event, fields) => logged.push([event, fields]) }, { kind: "upkeep_paused", subjectId: "upkeep-x" }, [ADMIN, OTHER_ADMIN])).toEqual({ told: 1, failed: 1 });
    expect(logged.map(([event]) => event)).toEqual(["notifier.sink_failed"]);
    const w = await world([ADMIN]);
    let down = true;
    const store = w.store;
    const putMissing = { get: store.get.bind(store), query: store.query.bind(store), delete: store.delete.bind(store), put: async (input: Parameters<typeof store.put>[0]) => { if (down && (input.item as { entityType?: string }).entityType === "NOTIFY_PENDING") throw new Error("down"); return store.put(input); } };
    const attempt = () => tellUpkeepPausedIn({ store: putMissing as never, now: () => new Date(clock.ms), recipients: async () => [ADMIN] }, { orgId: ORG, project: "payments", reason: "no_budget" });
    expect(await attempt()).toEqual({ told: 0, deduped: false });
    expect(await w.pending()).toHaveLength(0);
    down = false;
    expect(await attempt()).toEqual({ told: 1, deduped: false });
    expect(await w.pending()).toHaveLength(1);
  });

  it("quiet hours hold a notice until they end, then it goes in one message", async () => {
    clock.ms = Date.parse("2026-12-11T20:05:00.000Z");
    const w = await world([ADMIN]);
    await w.prefs(ADMIN, { quietHours: { start: "19:00", end: "23:00" }, timeZone: "UTC" });
    await w.upkeepPaused();
    expect(await w.drain()).toMatchObject({ sent: 0, held: 1 });
    expect(w.adapter.delivered).toHaveLength(0);
    clock.ms = Date.parse("2026-12-11T23:05:00.000Z");
    expect(await w.drain()).toMatchObject({ sent: 1 });
    expect(w.adapter.delivered).toHaveLength(1);
  });

  it("a digest time holds a notice for the one list of the day", async () => {
    clock.ms = Date.parse("2026-12-11T07:00:00.000Z");
    const w = await world([ADMIN]);
    await w.prefs(ADMIN, { digestAt: "09:00", timeZone: "UTC" });
    await w.setupBroken();
    expect(await w.drain()).toMatchObject({ sent: 0, held: 1 });
    clock.ms = Date.parse("2026-12-11T09:00:30.000Z");
    expect(await w.drain()).toMatchObject({ sent: 1 });
    expect(JSON.stringify(w.adapter.delivered[0])).toContain("Your Rovara digest:");
  });
});
