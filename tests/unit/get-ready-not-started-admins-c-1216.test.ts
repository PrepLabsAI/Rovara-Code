// Batch C integration (C5): a project the one-minute pass could not start because the person who made it is no longer a member of the company, or their sign-in was revoked, is told to the company's admins: the gone person's
// inbox reaches nobody (the delivery tells an admin notice only to a person who is an admin now). Every other reason is still told to the person who made the project. Over the real pass, the real admin notice and the real drain
// (an admin notice is a pending row per person, delivered to the chat each person chose; it makes no inbox row of its own: web-drain.ts).
import { describe, expect, it } from "vitest";
import type { ConversationRef, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { PENDING_PK, drainWebSink, tellAdminNotice } from "../../packages/broker/src/core/notifier/index.js";
import { recordPendingStarts, runPendingStarts, type NotStartedReason, type PendingStartAnswer } from "../../packages/broker/src/core/environment/pending-start.js";
import { MAKER_GONE_REASONS, notStartedTeller } from "../../packages/broker/src/core-host/get-ready-starts.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const [ADMIN, OTHER_ADMIN] = ["a1".repeat(32), "a2".repeat(32)] as [string, string];
const [GONE, REVOKED, STAYS] = ["b1".repeat(32), "b2".repeat(32), "b3".repeat(32)] as [string, string, string];
const clock = { ms: Date.parse("2026-12-16T12:00:00.000Z") };

async function world(admins: (() => Promise<readonly { noticeId: string }[]>) | undefined) {
  const store = new MemoryDocumentStore();
  const registry = createAdapterRegistry();
  const adapter = new FakeChannelAdapter();
  registry.register("channel", "examplechat", adapter);
  // Each person chose their own chat thread, so a delivery names who it reached.
  const threadOf = (person: string): ConversationRef => ({ channel: "examplechat", tenant: "team1", space: "room1", thread: person.slice(0, 4) });
  for (const person of [ADMIN, OTHER_ADMIN, GONE, REVOKED, STAYS]) await writeNotifyPrefs({ store, now: () => new Date(clock.ms) }, ORG, person, { targets: [{ channel: "examplechat", conversation: threadOf(person) }], muted: false });
  const adminIds = new Set([ADMIN, OTHER_ADMIN]);
  const told: Array<{ developerIds: readonly string[]; noticeId: string }> = [];
  const log: Array<Record<string, unknown>> = [];
  // The notice ids of people are their own ids here (the host's developerIdOf is a one-way map of the person).
  const tell = notStartedTeller({ noticeIdOf: (personId) => personId, admins, tell: async (notice) => { told.push(notice); return await tellAdminNotice({ store, orgId: ORG, now: () => clock.ms, canNotify: () => true }, notice); } });
  const pass = async (answers: Record<string, PendingStartAnswer>) => await runPendingStarts({ store, orgId: ORG, now: () => clock.ms, budgetMs: 30_000, needsMs: 1, log: (entry) => log.push(entry), tell, start: async (row) => answers[row.personId]! });
  const drain = async () => await drainWebSink({ store, registry, now: () => clock.ms, log: () => undefined, adminNotice: async (_org, developerId) => adminIds.has(developerId) });
  const reached = (person: string) => adapter.delivered.filter((event) => "conversation" in event && event.conversation.thread === threadOf(person).thread);
  const pending = async () => (await store.query({ pk: PENDING_PK })).items.map((row) => row["developerId"]);
  return { store, told, log, pass, drain, reached, pending };
}

describe("a project not started because its maker is gone is told to the company's admins", () => {
  it("names exactly the two reasons that mean the maker cannot be told", () => {
    expect([...MAKER_GONE_REASONS].sort()).toEqual(["not_a_member", "revoked"]);
  });

  for (const reason of ["not_a_member", "revoked"] as const satisfies readonly NotStartedReason[]) {
    it(`${reason}: every admin gets the notice in the chat they chose, the gone person gets nothing`, async () => {
      const w = await world(async () => [{ noticeId: ADMIN }, { noticeId: OTHER_ADMIN }]);
      const maker = reason === "not_a_member" ? GONE : REVOKED;
      await recordPendingStarts(w.store, { orgId: ORG, personId: maker, projects: ["web", "api"], nowMs: clock.ms });
      expect(await w.pass({ [maker]: { kind: "gone", reason } })).toMatchObject({ notStarted: 2 });
      // One notice for the maker's two projects, to the admins only.
      expect(w.told).toEqual([{ developerIds: [ADMIN, OTHER_ADMIN], noticeId: `grns-${maker.slice(0, 32)}`, kind: "get_ready_not_started" }]);
      expect((await w.pending()).sort()).toEqual([ADMIN, OTHER_ADMIN]);
      expect(await w.drain()).toMatchObject({ sent: 2 });
      for (const admin of [ADMIN, OTHER_ADMIN]) expect(w.reached(admin), admin).toHaveLength(1);
      expect(w.reached(maker)).toHaveLength(0);
    });
  }

  it("any other reason is still told to the person who made the project, and the admins are not told", async () => {
    let asked = 0;
    const w = await world(async () => { asked += 1; return [{ noticeId: ADMIN }]; });
    await recordPendingStarts(w.store, { orgId: ORG, personId: STAYS, projects: ["web"], nowMs: clock.ms });
    await w.pass({ [STAYS]: { kind: "gone", reason: "no_access", code: "FORBIDDEN" } });
    expect(w.told).toEqual([{ developerIds: [STAYS], noticeId: `grns-${STAYS.slice(0, 32)}`, kind: "get_ready_not_started" }]);
    expect(asked).toBe(0);
    expect(await w.pending()).toEqual([STAYS]);
  });

  it("an admin who is the gone maker is never told about themselves; with no admin reader nobody is told and nothing is written", async () => {
    const self = await world(async () => [{ noticeId: GONE }, { noticeId: ADMIN }]);
    await recordPendingStarts(self.store, { orgId: ORG, personId: GONE, projects: ["web"], nowMs: clock.ms });
    await self.pass({ [GONE]: { kind: "gone", reason: "not_a_member" } });
    expect(self.told[0]?.developerIds).toEqual([ADMIN]);
    const none = await world(undefined);
    await recordPendingStarts(none.store, { orgId: ORG, personId: GONE, projects: ["web"], nowMs: clock.ms });
    expect(await none.pass({ [GONE]: { kind: "gone", reason: "not_a_member" } })).toMatchObject({ notStarted: 1 });
    expect(none.told[0]?.developerIds).toEqual([]);
    expect(await none.pending()).toEqual([]);
  });

  it("an admin list that cannot be read is the pass's untold, never a throw into the pass", async () => {
    const w = await world(async () => { throw new Error("the sign-in table is down"); });
    await recordPendingStarts(w.store, { orgId: ORG, personId: REVOKED, projects: ["web"], nowMs: clock.ms });
    expect(await w.pass({ [REVOKED]: { kind: "gone", reason: "revoked" } })).toMatchObject({ notStarted: 1 });
    expect(w.log).toContainEqual({ event: "project.get_ready_not_started_untold" });
  });
});
