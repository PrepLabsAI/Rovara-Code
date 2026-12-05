// TASK READ SPEED (standing), review of the parallel questions: on a deployed install `canAct` and `ownerActing` are the SAME People read (`hostedTaskAccess` -> `resolveTaskPeopleAccess`), and that read reconciles the
// stored list (a write when a listed owner no longer passes). Asked together, the two reconciles race on one list. These tests pin that the race changes nothing a person or the store can see: the outcome, the list, its revision,
// the rows and audit events written, and that no read throws where the old one-after-the-other order did not.
import { describe, expect, it } from "vitest";
import type { DocumentStore, OrgId, Principal } from "@agentx/contracts";
import { hostedTaskAccess } from "../../packages/broker/src/aws/core-engine-root.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { loadTaskAsOwner, loadTaskAsOwnerTogether } from "../../packages/broker/src/core/task-flow/owner-round.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { checkTaskPersonIdentity, type TaskPersonIdentityDependencies } from "../../packages/broker/src/developer/task-person-identity.js";
import type { TaskPeopleDependencies } from "../../packages/broker/src/developer/task-people.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import type { DeveloperRecord } from "../../packages/broker/src/developer/store.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { T0, TEAM } from "../support/developer-fakes.js";

const TASK = "44444444-4444-4444-8444-444444444444";
const COMPANY: OrgId = `org_${"b".repeat(20)}`;
const CLOUD = "https://cloud.example.test";
const CREATED = new Date(T0 - 60_000).toISOString();
const uuid = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const idOf = (name: string): string => ownerKeyForSubject(CLOUD, name);
const GALE = idOf("gale");
const WREN = idOf("wren");
const OLA = idOf("ola");
const NAMES = ["gale", "wren", "ola"];

interface World { gone?: string[]; noGrant?: string[]; owners: string[]; orphaned?: boolean; /** A third writer: just before the first write of the read lands, someone else changes the list (Ola becomes a commenter). */ thirdWriter?: boolean }

function world(options: World) {
  const db = new FakeDynamoDb();
  db.set({
    pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: TASK, developerId: GALE, provider: "cloud", developerName: "gale", client: "web", project: "payments", title: "Payments",
    workspaceId: `workspace-${TASK}`, ownerKey: taskOwnerKey(GALE, TASK), conversationId: "conversation", startingRevision: 1, shared: false, createdAt: CREATED, updatedAt: CREATED, companyId: COMPANY,
    charge: { member: { pk: `DEVELOPER_LIMIT#${GALE}`, sk: "MEMBER" }, organization: { pk: "ORG_LIMIT#x", sk: "ORGANIZATION" } },
    workflow: { revision: 7, stage: "PLAN_REVIEW", state: "WAITING", ownerId: taskOwnerKey(GALE, TASK), decisions: [] },
  });
  NAMES.forEach((name, index) => {
    db.set({ pk: `DEVTASK#${TASK}`, sk: `PERSON#${uuid(index + 1)}`, schemaVersion: 1, personId: uuid(index + 1), developerId: idOf(name), name, method: "cloud", issuer: CLOUD, subject: name, createdAt: CREATED });
    db.set({ pk: `DEVTASK#${TASK}`, sk: `PERSON_SUBJECT#${idOf(name)}`, schemaVersion: 1, personId: uuid(index + 1), developerId: idOf(name), createdAt: CREATED });
  });
  db.set({ pk: `DEVTASK#${TASK}`, sk: "PEOPLE", schemaVersion: 1, revision: 3, orphaned: options.orphaned ?? false,
    people: NAMES.map((name) => ({ developerId: idOf(name), name, role: options.owners.includes(idOf(name)) ? "owner" : name === "ola" ? "viewer" : "commenter", method: "cloud" })) });
  const records = Object.fromEntries(NAMES.map((name) => [idOf(name), { developerId: idOf(name), provider: "cloud", issuer: CLOUD, subject: name, displayName: name, firstSignInAt: CREATED, lastSignInAt: CREATED, revoked: false } satisfies DeveloperRecord]));
  const member = (developerId: string) => options.gone?.includes(developerId) === true ? undefined : { companyId: COMPANY, role: "member" as const };
  const grant = async (developerId: string) => options.noGrant?.includes(developerId) !== true;
  const identityDeps: TaskPersonIdentityDependencies = {
    documentClient: db, tableName: "state", slackTeamId: TEAM, now: () => T0, uuid: () => uuid(1),
    taskPersonProof: async () => { throw new Error("no slack here"); },
    developerRecord: async (developerId) => records[developerId],
    projectChannelIds: async () => [], targetProjectAccess: async () => undefined,
    companyMembership: async (developerId) => member(developerId),
    projectGrant: grant,
  };
  const writes = { attempted: 0, failed: 0 };
  const third: { release?: () => void } = {};
  const people: TaskPeopleDependencies = {
    documentClient: { send: async (command: unknown) => {
      const write = (command as { constructor: { name: string } }).constructor.name === "TransactWriteCommand";
      if (write) writes.attempted += 1;
      if (write && options.thirdWriter === true && writes.attempted <= 2) {
        // The read's first write waits a moment for a twin (none comes in the old order); then the third writer's edit lands, before either.
        if (writes.attempted === 1) {
          await new Promise<void>((resolve) => { third.release = resolve; setTimeout(resolve, 30); });
          const stored = db.get(`DEVTASK#${TASK}`, "PEOPLE")!;
          db.set({ ...stored, revision: Number(stored["revision"]) + 1, people: (stored["people"] as Array<Record<string, unknown>>).map((entry) => entry["developerId"] === OLA ? { ...entry, role: "commenter" } : entry) });
        } else third.release?.();
      }
      // Yield first, so the two questions' reads and writes interleave as they would over a network.
      await new Promise((resolve) => setImmediate(resolve));
      try { return await db.send(command as never); } catch (error) { if (write) writes.failed += 1; throw error; }
    } },
    tableName: "state", now: () => T0, taskPeopleConfiguration: { peopleChangesEnabled: true },
    checkTaskPerson: async (task, developerId) => checkTaskPersonIdentity(identityDeps, task, developerId),
  };
  const store = { get: async (key: { pk: string; sk: string }) => db.get(key.pk, key.sk) } as unknown as DocumentStore;
  const access = hostedTaskAccess({ companyId: COMPANY, membershipOf: async (personId) => member(personId), projectGrant: grant, storage: async () => store, people });
  const deps = { store, companyId: COMPANY, access } as unknown as TaskFlowDeps;
  const caller = (developerId: string) => ({ principal: { personId: developerId, companyId: COMPANY, roles: [], displayName: "someone", provider: "rovara-sign-in" } as unknown as Principal });
  const everything = () => db.find((item) => item["pk"] !== undefined).map((item) => JSON.stringify(item)).sort();
  return { db, deps, caller, writes, everything };
}

const outcomeOf = async (run: () => Promise<{ acting: { actorId: string; authority?: unknown; items?: unknown } }>): Promise<string> => {
  try { return `ok:${JSON.stringify((await run()).acting)}`; } catch (error) { return `refused:${(error as { code?: string }).code ?? String(error)}`; }
};

interface Case { name: string; world: World; reader: string }
const CASES: Case[] = [
  { name: "the starter co-owns with a live co-owner, the starter left: the co-owner reads (both questions demote the starter at once)", world: { owners: [GALE, WREN], gone: [GALE] }, reader: WREN },
  { name: "the same, the starter lost the grant: the co-owner reads", world: { owners: [GALE, WREN], noGrant: [GALE] }, reader: WREN },
  { name: "the only owner left: a commenter reads (the list is orphaned by the read)", world: { owners: [GALE], gone: [GALE] }, reader: WREN },
  { name: "the only owner left: the viewer reads", world: { owners: [GALE], gone: [GALE] }, reader: OLA },
  { name: "the only owner left: they read it themselves", world: { owners: [GALE], gone: [GALE] }, reader: GALE },
  { name: "two live owners: one reads (nothing to write)", world: { owners: [GALE, WREN] }, reader: GALE },
  { name: "a live owner: a stranger reads", world: { owners: [GALE] }, reader: idOf("stranger") },
  { name: "both owners lost the grant: one of them reads", world: { owners: [GALE, WREN], noGrant: [GALE, WREN] }, reader: WREN },
];

describe("canAct and ownerActing together: the same outcome and the same store as one after the other", () => {
  for (const entry of CASES) {
    it(entry.name, async () => {
      const before = world(entry.world);
      const after = world(entry.world);
      const sequential = await outcomeOf(() => loadTaskAsOwner(before.deps, before.caller(entry.reader), TASK));
      const together = await outcomeOf(() => loadTaskAsOwnerTogether(after.deps, after.caller(entry.reader), TASK));
      expect(together).toBe(sequential);
      // The list, its revision, the involved rows and the audit events: exactly what the old order left.
      expect(after.db.get(`DEVTASK#${TASK}`, "PEOPLE")).toEqual(before.db.get(`DEVTASK#${TASK}`, "PEOPLE"));
      expect(after.everything()).toEqual(before.everything());
      // At most one write lands; a racing twin's write is refused by the revision condition and changes nothing.
      expect(after.writes.attempted - after.writes.failed).toBe(before.writes.attempted - before.writes.failed);
    });
  }
});

describe("a third writer racing the two questions: the owner still acts, as in the old order", () => {
  // The old order: canAct's write loses to the third writer once, its one retry lands, and ownerActing finds nothing to do. Together, both questions lose to the third writer, both retry, and the twin's retry is refused
  // by the other's: that refusal must not count as a lost race (the list already holds exactly what it was about to write), or the read runs out of retries and the owner loses their actions on this read.
  for (const entry of [
    { name: "the starter left; the co-owner reads while someone else edits the list", world: { owners: [GALE, WREN], gone: [GALE], thirdWriter: true }, reader: WREN },
    { name: "the starter lost the grant; the co-owner reads while someone else edits the list", world: { owners: [GALE, WREN], noGrant: [GALE], thirdWriter: true }, reader: WREN },
  ]) {
    it(entry.name, async () => {
      const before = world(entry.world);
      const after = world(entry.world);
      const sequential = await outcomeOf(() => loadTaskAsOwner(before.deps, before.caller(entry.reader), TASK));
      const together = await outcomeOf(() => loadTaskAsOwnerTogether(after.deps, after.caller(entry.reader), TASK));
      expect(sequential.startsWith("ok:")).toBe(true);
      expect(together).toBe(sequential);
      expect(after.db.get(`DEVTASK#${TASK}`, "PEOPLE")).toEqual(before.db.get(`DEVTASK#${TASK}`, "PEOPLE"));
      expect(after.everything()).toEqual(before.everything());
    });
  }
});
