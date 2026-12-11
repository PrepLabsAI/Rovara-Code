// The hosted core's reader of the task's People (`taskPeopleRecipients`): it reads the task's PEOPLE list and maps each entry to the id the queue and the inbox use. Who is told what is the notifier's (`web-notices-1211.test.ts`).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentSessionRecord, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY } from "../support/test-owner.js";
import { PEOPLE_RECIPIENTS_MAX, taskPeopleRecipients } from "../../packages/broker/src/aws/task-people-recipients.js";

const ORG = TEST_COMPANY as OrgId;
const OTHER_ORG = "org_peopleother000000001" as OrgId;
const TASK = "00000000-0000-4000-8000-000000000001";
const hex = (name: string) => createHash("sha256").update(name).digest("hex");
const [BOB, CAT] = ["bob", "cat"].map(hex) as [string, string];

describe("taskPeopleRecipients (the hosted core's reader of the task's People)", () => {
  const session = (orgId: OrgId = ORG, subject: AgentSessionRecord["subject"] = { kind: "task", taskId: TASK }) => ({ orgId, subject }) as unknown as AgentSessionRecord;
  async function peopleStore(people: unknown, options: { companyId?: string | null } = {}) {
    const store = new MemoryDocumentStore();
    if (options.companyId !== null) await store.put({ item: { pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVELOPER_TASK", taskId: TASK, companyId: options.companyId ?? ORG } });
    await store.put({ item: { pk: `DEVTASK#${TASK}`, sk: "PEOPLE", schemaVersion: 1, revision: 2, orphaned: false, people: people as never } });
    return store;
  }
  const entry = (developerId: string, role: string) => ({ developerId, name: "x", role, method: "cloud" });

  it("reads only this company's task: another company's session, or a task with no company record, tells nobody extra", async () => {
    const store = await peopleStore([entry(BOB, "owner")]);
    await expect(taskPeopleRecipients(store)(session(OTHER_ORG))).resolves.toEqual({ owners: [], commenters: [] });
    const noMeta = await peopleStore([entry(BOB, "owner")], { companyId: null });
    await expect(taskPeopleRecipients(noMeta)(session())).resolves.toEqual({ owners: [], commenters: [] });
    const foreign = await peopleStore([entry(BOB, "owner")], { companyId: OTHER_ORG });
    await expect(taskPeopleRecipients(foreign)(session())).resolves.toEqual({ owners: [], commenters: [] });
  });

  it("tells nobody extra for a list it cannot read whole: a malformed entry, a non-array, too many entries, no list, or a session that is not a task", async () => {
    const none = { owners: [], commenters: [] };
    for (const bad of [[entry(BOB, "owner"), null], [entry(BOB, "owner"), { developerId: "short", role: "owner" }], [entry(BOB, "owner"), { developerId: CAT }], "x", { people: 1 }]) {
      await expect(taskPeopleRecipients(await peopleStore(bad))(session())).resolves.toEqual(none);
    }
    const tooMany = Array.from({ length: PEOPLE_RECIPIENTS_MAX + 1 }, (_, n) => entry(hex(`p${String(n)}`), "owner"));
    await expect(taskPeopleRecipients(await peopleStore(tooMany))(session())).resolves.toEqual(none);
    const noList = new MemoryDocumentStore();
    await noList.put({ item: { pk: `DEVTASK#${TASK}`, sk: "META", companyId: ORG } });
    await expect(taskPeopleRecipients(noList)(session())).resolves.toEqual(none);
    await expect(taskPeopleRecipients(await peopleStore([entry(BOB, "owner")]))(session(ORG, { kind: "chain", chainRunId: "x" } as never))).resolves.toEqual(none);
  });
});
