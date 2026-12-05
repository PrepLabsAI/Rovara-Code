// TASK READ SPEED (standing): the task read asks "may this person take the task over?" on every read of an open task. It used to read the whole People view for that (every person of the list, each one's live proof, the list
// reconciled three times), which is why the standing step cost 1.2-2.3 s of every task read. Now a task that is clearly not up for take-over is answered from the stored list and the live proofs of the owners and the reader alone.
//   - the answers are the same as before for every kind of reader (the host with the cheap seam and the host without it give the same offer), on the real People functions over a fake table;
//   - the number of store reads and proofs does not grow with the people on the list (the view's does);
//   - a proof is made once per call (the owner who is also the reader), and never kept between calls.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { peopleHostFor } from "../../packages/broker/src/core-host/task-action-routes.js";
import { checkTaskPersonIdentity, type TaskPersonIdentityDependencies } from "../../packages/broker/src/developer/task-person-identity.js";
import { getTaskPeople, getTaskPeopleCapabilities, resolveTaskPeopleAccess, takeOverRuledOut, type TaskPeopleDependencies } from "../../packages/broker/src/developer/task-people.js";
import { taskOwnerKey, type DeveloperTaskRecord } from "../../packages/broker/src/developer/task-records.js";
import type { DeveloperRecord } from "../../packages/broker/src/developer/store.js";
import type { DeveloperCaller } from "../../packages/broker/src/aws/developer-routes.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { T0, TEAM } from "../support/developer-fakes.js";

const TASK = "44444444-4444-4444-8444-444444444444";
const COMPANY: OrgId = `org_${"a".repeat(20)}`;
const CLOUD = "https://cloud.example.test";
const CREATED = new Date(T0 - 60_000).toISOString();
const uuid = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const idOf = (name: string): string => ownerKeyForSubject(CLOUD, name);
const GALE = idOf("gale");
const WREN = idOf("wren");
const OLA = idOf("ola");

const taskRow = (overrides: Record<string, unknown> = {}): DeveloperTaskRecord => ({
  pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: TASK, developerId: GALE, provider: "cloud", developerName: "gale", client: "web", project: "payments", title: "Payments",
  workspaceId: `workspace-${TASK}`, ownerKey: taskOwnerKey(GALE, TASK), conversationId: "conversation", startingRevision: 1,
  charge: { member: { pk: `DEVELOPER_LIMIT#${GALE}`, sk: "MEMBER" }, organization: { pk: "ORG_LIMIT#x", sk: "ORGANIZATION" } }, shared: false, createdAt: CREATED, updatedAt: CREATED, companyId: COMPANY,
  workflow: { revision: 7, stage: "PLAN_REVIEW", state: "WAITING", ownerId: taskOwnerKey(GALE, TASK), decisions: [] }, ...overrides,
}) as unknown as DeveloperTaskRecord;

interface World { gone?: string[]; noGrant?: string[]; throwProof?: string[]; others?: number; task?: Record<string, unknown> }

/** Gale starts the task; Wren, Ola and `others` more people are on its list (each with the rows the People view reads). */
function world(options: World, list: (people: string[]) => Array<{ developerId: string; role: string }>, orphaned = false) {
  const db = new FakeDynamoDb();
  const extra = Array.from({ length: options.others ?? 0 }, (_, index) => `extra-${String(index)}`);
  const names = ["gale", "wren", "ola", ...extra];
  const everyone = Object.fromEntries(names.map((name) => [idOf(name), name]));
  db.set(taskRow(options.task) as unknown as Record<string, unknown>);
  names.forEach((name, index) => {
    db.set({ pk: `DEVTASK#${TASK}`, sk: `PERSON#${uuid(index + 1)}`, schemaVersion: 1, personId: uuid(index + 1), developerId: idOf(name), name, method: "cloud", issuer: CLOUD, subject: name, createdAt: CREATED });
    db.set({ pk: `DEVTASK#${TASK}`, sk: `PERSON_SUBJECT#${idOf(name)}`, schemaVersion: 1, personId: uuid(index + 1), developerId: idOf(name), createdAt: CREATED });
  });
  const entries = list(names.map(idOf)).map((entry) => ({ developerId: entry.developerId, name: everyone[entry.developerId]!, role: entry.role, method: "cloud" }));
  db.set({ pk: `DEVTASK#${TASK}`, sk: "PEOPLE", schemaVersion: 1, revision: 3, orphaned, people: entries });
  const records = Object.fromEntries(names.map((name) => [idOf(name), { developerId: idOf(name), provider: "cloud", issuer: CLOUD, subject: name, displayName: name, firstSignInAt: CREATED, lastSignInAt: CREATED, revoked: false } satisfies DeveloperRecord]));
  const counts = { sends: 0, proofs: 0 };
  const identityDeps: TaskPersonIdentityDependencies = {
    documentClient: db, tableName: "state", slackTeamId: TEAM, now: () => T0, uuid: () => uuid(1),
    taskPersonProof: async () => { throw new Error("no slack here"); },
    developerRecord: async (developerId) => records[developerId],
    projectChannelIds: async () => [], targetProjectAccess: async () => undefined,
    companyMembership: async (developerId) => options.gone?.includes(developerId) === true ? undefined : { companyId: COMPANY },
    projectGrant: async (developerId) => options.noGrant?.includes(developerId) !== true,
  };
  const peopleDeps: TaskPeopleDependencies = {
    documentClient: { send: async (command: unknown) => { counts.sends += 1; return db.send(command as never); } }, tableName: "state", now: () => T0, taskPeopleConfiguration: { peopleChangesEnabled: true },
    checkTaskPerson: async (task, developerId) => {
      counts.proofs += 1;
      if (options.throwProof?.includes(developerId) === true) throw new Error("the proof does not answer");
      return checkTaskPersonIdentity(identityDeps, task, developerId);
    },
  };
  const callerOf = (developerId: string): DeveloperCaller => ({ developerId, name: everyone[developerId] ?? "someone", sessionId: "core", amr: "cloud" });
  const rules = (cheap: boolean) => ({
    people: {
      view: async (input: { person: { developerId: string }; task: Record<string, unknown> }) => getTaskPeople(peopleDeps, callerOf(input.person.developerId), String(input.task["taskId"])),
      ...(cheap ? { takeOverRuledOut: async (input: { person: { developerId: string }; task: Record<string, unknown> }) => takeOverRuledOut(peopleDeps, callerOf(input.person.developerId), String(input.task["taskId"])) } : {}),
    },
  });
  const host = (cheap: boolean) => peopleHostFor({ taskRules: rules(cheap) } as never, { companyId: COMPANY } as never)!;
  const offer = (cheap: boolean, developerId: string) => host(cheap).canTakeOwnership({ principal: { personId: developerId, displayName: everyone[developerId] ?? "someone" } } as never, db.get(`DEVTASK#${TASK}`, "META") as never);
  const measure = async (run: () => Promise<unknown>): Promise<{ sends: number; proofs: number }> => {
    counts.sends = 0; counts.proofs = 0;
    await run().catch(() => undefined);
    return { sends: counts.sends, proofs: counts.proofs };
  };
  return { db, peopleDeps, callerOf, offer, measure, counts, task: () => db.get(`DEVTASK#${TASK}`, "META") as unknown as DeveloperTaskRecord };
}

const owners = (...ids: string[]) => (everyone: string[]) => everyone.map((developerId) => ({ developerId, role: ids.includes(developerId) ? "owner" : developerId === OLA ? "viewer" : "commenter" }));

interface Case { name: string; world: World; list: ReturnType<typeof owners>; orphaned?: boolean; reader: string; offered: boolean }
const CASES: Case[] = [
  { name: "a live owner reads a task with a live owner", world: {}, list: owners(GALE), reader: GALE, offered: false },
  { name: "a commenter reads a task with a live owner", world: {}, list: owners(GALE), reader: WREN, offered: false },
  { name: "a viewer reads a task with a live owner", world: {}, list: owners(GALE), reader: OLA, offered: false },
  { name: "two owners, one of them reads", world: {}, list: owners(GALE, WREN), reader: WREN, offered: false },
  { name: "a person who is not on the list reads", world: {}, list: owners(GALE), reader: idOf("stranger"), offered: false },
  { name: "the list names no live owner (orphaned): an eligible commenter may take it over", world: { gone: [GALE] }, list: () => [{ developerId: GALE, role: "denied" }, { developerId: WREN, role: "commenter" }, { developerId: OLA, role: "viewer" }], orphaned: true, reader: WREN, offered: true },
  { name: "the list's only owner left the company since it was written: the next read finds it orphaned and offers it", world: { gone: [GALE] }, list: owners(GALE), reader: WREN, offered: true },
  { name: "the list's only owner lost the project grant: the same", world: { noGrant: [GALE] }, list: owners(GALE), reader: OLA, offered: true },
  { name: "orphaned, and the reader has no grant of their own: not offered (an owner needs one)", world: { gone: [GALE], noGrant: [WREN] }, list: owners(GALE), reader: WREN, offered: false },
  { name: "orphaned, and the reader left the company too: not offered", world: { gone: [GALE, WREN] }, list: owners(GALE), reader: WREN, offered: false },
  { name: "orphaned, and the reader is denied on the list: not offered", world: { gone: [GALE] }, list: () => [{ developerId: GALE, role: "denied" }, { developerId: WREN, role: "denied" }], orphaned: true, reader: WREN, offered: false },
  { name: "the owner's proof does not answer: not offered, and no refusal escapes", world: { throwProof: [GALE] }, list: owners(GALE), reader: WREN, offered: false },
  { name: "the reader's own proof does not answer: not offered", world: { throwProof: [WREN] }, list: owners(GALE), reader: WREN, offered: false },
  { name: "a closed task is never offered", world: { gone: [GALE], task: { closedAt: CREATED } }, list: owners(GALE), reader: WREN, offered: false },
  { name: "a task with a pull request open (waiting for its merge), live owner: not offered", world: { task: { workflow: { revision: 8, stage: "WAIT_FOR_MERGE", state: "WAITING", ownerId: taskOwnerKey(GALE, TASK), decisions: [], pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN" }] } } }, list: owners(GALE), reader: WREN, offered: false },
  { name: "a task with a pull request open, owner gone: offered, as before", world: { gone: [GALE], task: { workflow: { revision: 8, stage: "WAIT_FOR_MERGE", state: "WAITING", ownerId: taskOwnerKey(GALE, TASK), decisions: [], pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "OPEN" }] } } }, list: owners(GALE), reader: WREN, offered: true },
  { name: "a running task, owner gone: offered, as before", world: { gone: [GALE], task: { workflow: { revision: 8, stage: "IMPLEMENT", state: "RUNNING", ownerId: taskOwnerKey(GALE, TASK), decisions: [] } } }, list: owners(GALE), reader: OLA, offered: true },
  { name: "a task shared into a channel (the view is unavailable without Slack reads): not offered, with or without the cheap read", world: { gone: [GALE], task: { share: { teamId: TEAM, channelId: "C0123456789", threadTs: "1700000000.000100" } } }, list: owners(GALE), reader: WREN, offered: false },
  { name: "an erased reader (gone from the company and the list) on a task with a live owner: not offered", world: { gone: [WREN] }, list: owners(GALE), reader: WREN, offered: false },
  { name: "a merged task is never offered", world: { gone: [GALE], task: { workflow: { revision: 9, stage: "MERGED", state: "COMPLETE", ownerId: taskOwnerKey(GALE, TASK), decisions: [] } } }, list: owners(GALE), reader: WREN, offered: false },
];

describe("take-over: the cheap read gives the same offer as the whole view, for every kind of reader", () => {
  for (const entry of CASES) {
    it(entry.name, async () => {
      const slow = world(entry.world, entry.list, entry.orphaned);
      const fast = world(entry.world, entry.list, entry.orphaned);
      const before = await slow.offer(false, entry.reader);
      const after = await fast.offer(true, entry.reader);
      expect(after).toEqual(before);
      expect(after !== undefined).toBe(entry.offered);
      if (after !== undefined) expect(typeof after.peopleRevision).toBe("number");
      // The list is left exactly as the view left it (a demotion the live proof found is written either way).
      expect(fast.db.get(`DEVTASK#${TASK}`, "PEOPLE")).toEqual(slow.db.get(`DEVTASK#${TASK}`, "PEOPLE"));
    });
  }

  it("a task with no stored list yet is read through the view, which makes the list, as before", async () => {
    const slow = world({}, owners(GALE));
    const fast = world({}, owners(GALE));
    for (const each of [slow, fast]) each.db.delete(`DEVTASK#${TASK}`, "PEOPLE");
    expect(await fast.offer(true, GALE)).toEqual(await slow.offer(false, GALE));
    expect(fast.db.get(`DEVTASK#${TASK}`, "PEOPLE")).toEqual(slow.db.get(`DEVTASK#${TASK}`, "PEOPLE"));
    expect(fast.db.get(`DEVTASK#${TASK}`, "PEOPLE")).toBeDefined();
  });

  it("the cheap read is ruled out only on a clean no: a take-over that is possible is never ruled out", async () => {
    const orphan = world({ gone: [GALE] }, owners(GALE));
    expect(await takeOverRuledOut(orphan.peopleDeps, orphan.callerOf(WREN), TASK)).toBe(false);
    const live = world({}, owners(GALE));
    expect(await takeOverRuledOut(live.peopleDeps, live.callerOf(WREN), TASK)).toBe(true);
    expect(await takeOverRuledOut(live.peopleDeps, live.callerOf(WREN), "55555555-5555-4555-8555-555555555555")).toBe(false);
  });
});

describe("take-over: the work of the read does not grow with the people on the list", () => {
  it("the cheap read costs the same store reads and proofs for 3 people and for 43; the whole view grows with them", async () => {
    const few = world({ others: 0 }, owners(GALE));
    const many = world({ others: 40 }, owners(GALE));
    const cheapFew = await few.measure(() => few.offer(true, WREN));
    const cheapMany = await many.measure(() => many.offer(true, WREN));
    expect(cheapMany).toEqual(cheapFew);
    expect(cheapMany.sends).toBeLessThanOrEqual(12);
    expect(cheapMany.proofs).toBeLessThanOrEqual(2);
    const viewFew = await few.measure(() => few.offer(false, WREN));
    const viewMany = await many.measure(() => many.offer(false, WREN));
    expect(viewMany.sends).toBeGreaterThan(viewFew.sends + 40);
    expect(viewMany.proofs).toBeGreaterThan(viewFew.proofs + 30);
    expect(cheapMany.sends).toBeLessThan(viewFew.sends);
  });

  it("an owner who reads their own task is proved once in a call, not once for the list and again as the reader", async () => {
    const ownerReads = world({}, owners(GALE));
    expect(await ownerReads.measure(() => takeOverRuledOut(ownerReads.peopleDeps, ownerReads.callerOf(GALE), TASK))).toMatchObject({ proofs: 1 });
    expect(await ownerReads.measure(() => getTaskPeopleCapabilities(ownerReads.peopleDeps, ownerReads.callerOf(GALE), TASK))).toMatchObject({ proofs: 1 });
    expect(await ownerReads.measure(() => resolveTaskPeopleAccess(ownerReads.peopleDeps, ownerReads.task(), GALE))).toMatchObject({ proofs: 1 });
  });

  it("nothing is kept between calls: a person who lost the grant since the last call is refused on the next", async () => {
    const live = world({}, owners(GALE));
    expect(await resolveTaskPeopleAccess(live.peopleDeps, live.task(), GALE)).toMatchObject({ role: "owner" });
    live.counts.proofs = 0;
    expect(await resolveTaskPeopleAccess(live.peopleDeps, live.task(), GALE)).toMatchObject({ role: "owner" });
    expect(live.counts.proofs).toBe(1);
    const lost = world({ noGrant: [GALE] }, owners(GALE));
    await expect(resolveTaskPeopleAccess(lost.peopleDeps, lost.task(), GALE)).rejects.toThrow();
  });
});
