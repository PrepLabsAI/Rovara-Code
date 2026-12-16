// Batch C (C5): one web place per person. A project's administrator grant rows carry the sign-in person id; every notice, inbox row and follower row names a person by `developerIdOf` (the hashed id). The plan-approvers wiring
// of the web notifier used the raw id, so an owner who was also a project administrator had two places: the owner's and an "admin" one nobody could ever open. Through the real `webPeopleOf` and the real
// mapping of the deployment (`projectApproverRecipients`).
import { describe, expect, it } from "vitest";
import type { OrgId, Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { webPeopleOf } from "../../packages/broker/src/core/notifier/index.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { HOSTED_IDENTITY_PROVIDER } from "../../packages/broker/src/core-host/hosted-modules.js";
import { projectApproverRecipients } from "../../packages/broker/src/aws/task-people-recipients.js";

const ORG = TEST_COMPANY as OrgId;
const [OWNER_RAW, OTHER_RAW, DEVELOPER_RAW] = ["1", "2", "3"].map((digit) => digit.repeat(64)) as [string, string, string];
const OWNER: Principal = { ...testOwnerPrincipal({ personId: OWNER_RAW }), provider: HOSTED_IDENTITY_PROVIDER };
const OWNER_ID = developerIdOf(OWNER);
const OTHER_ID = developerIdOf({ provider: HOSTED_IDENTITY_PROVIDER, personId: OTHER_RAW });
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const T0 = "2026-12-10T20:00:00.000Z";

async function world() {
  const store = new MemoryDocumentStore();
  await store.transact(createTaskSessionItems({ orgId: ORG, sessionId: SESSION, taskId: TASK, project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Add CSV export", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0 }));
  await store.put({ item: { ...taskKey(TASK), entityType: "TASK", taskId: TASK, orgId: ORG, companyId: ORG, sessionId: SESSION, project: "web" } });
  return store;
}
const record = { project: "web" };
const grants = async () => [
  { developerId: OWNER_RAW, role: "administrator" }, { developerId: OTHER_RAW, role: "administrator" }, { developerId: DEVELOPER_RAW, role: "developer" },
];

describe("one web place per person", () => {
  it("an owner who is also a project administrator is ONE place (the owner's), not an owner place and an admin ghost", async () => {
    const store = await world();
    const people = await webPeopleOf({ store, orgId: ORG, approvers: projectApproverRecipients(grants) })({ sessionId: SESSION, record });
    expect(people.filter((person) => person.id === OWNER_ID)).toEqual([{ id: OWNER_ID, role: "owner" }]);
    expect(people.map((person) => person.id).sort()).toEqual([OWNER_ID, OTHER_ID].sort());
    // Nobody is named by the raw sign-in id, and a plain developer grant is not an approver.
    expect(people.map((person) => person.id)).not.toContain(OWNER_RAW);
    expect(people.map((person) => person.id)).not.toContain(OTHER_RAW);
    expect(people.map((person) => person.id)).not.toContain(developerIdOf({ provider: HOSTED_IDENTITY_PROVIDER, personId: DEVELOPER_RAW }));
  });

  it("the raw-id mapping this replaces would have made the owner two places (the control that proves the test sees the bug)", async () => {
    const store = await world();
    const rawApprovers = async () => (await grants()).filter((member) => member.role === "administrator").map((member) => member.developerId);
    // A raw sign-in id is not even shaped like the notice id's owner, so it joins as a second place.
    const people = await webPeopleOf({ store, orgId: ORG, approvers: rawApprovers })({ sessionId: SESSION, record });
    expect(people.filter((person) => person.id === OWNER_ID || person.id === OWNER_RAW).length).toBe(2);
  });

  it("every person is one place for any number of grants, and a project with no administrator adds no one", async () => {
    const store = await world();
    const twice = projectApproverRecipients(async () => [{ developerId: OWNER_RAW, role: "administrator" }, { developerId: OWNER_RAW, role: "administrator" }]);
    expect((await webPeopleOf({ store, orgId: ORG, approvers: twice })({ sessionId: SESSION, record })).map((person) => person.id)).toEqual([OWNER_ID]);
    const none = projectApproverRecipients(async () => [{ developerId: DEVELOPER_RAW, role: "developer" }]);
    expect(await none("web")).toEqual([]);
  });

  it("is only a change of how an id is spelled when a notice is addressed: nothing is stored under the approvers' ids, so there is nothing to migrate", async () => {
    const store = await world();
    const before = (await store.query({ pk: `ORG#${ORG}#SESSION#${SESSION}` })).items.length;
    await webPeopleOf({ store, orgId: ORG, approvers: projectApproverRecipients(grants) })({ sessionId: SESSION, record });
    expect((await store.query({ pk: `ORG#${ORG}#SESSION#${SESSION}` })).items.length).toBe(before);
  });
});
