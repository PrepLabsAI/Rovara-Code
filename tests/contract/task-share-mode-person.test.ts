// #1673: `rovara admin task share-mode` runs as the person signed in with `rovara login`, through POST /v1/dev/tasks/{taskId}/share-mode. The old admin route needed the
// install admin token's own project grant, which no company member's project gives it, so it refused every company task. Here the person's live membership and their grant
// in the task's own company decide: a company owner or admin, or the project's administrator, may; a member without the role and anyone of another company get exactly
// a missing task's answer. Two companies over one table, through the real developer routes.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { membershipReadFailed } from "../../packages/broker/src/core/membership-read.js";
import { createDeveloperTaskBroker, grantProject, type Developer } from "../support/developer-task-broker.js";
import { SLACK_CHANNEL, SLACK_TEAM, seedCompanyProject } from "../support/slack-broker.js";

const COMPANY_A = "org_aaaaaaaaaaaaaaaaaaaa", COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb";
const TASK = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
// Slack sign-ins, so the sessions need no company sign-in records; the company comes from the membership reader below.
const person = (digit: string, name: string): Developer => ({ developerId: digit.repeat(64), name, provider: "slack", sessionId: `s-${digit}` });
const OLIVIA = person("1", "Olivia Owner");
const PAT = person("2", "Pat Projectadmin");
const MO = person("3", "Mo Member");
const OSCAR = person("4", "Oscar Otherco");
const TASK_OWNER = "9".repeat(64);

type Held = { companyId: string; role: "owner" | "admin" | "member" } | Error | undefined;

async function world() {
  const held: Record<string, Held> = {
    [OLIVIA.developerId]: { companyId: COMPANY_A, role: "owner" },
    [PAT.developerId]: { companyId: COMPANY_A, role: "member" },
    [MO.developerId]: { companyId: COMPANY_A, role: "member" },
    [OSCAR.developerId]: { companyId: COMPANY_B, role: "owner" },
  };
  const membershipOf = async (personId: string) => {
    const value = held[personId];
    if (value instanceof Error) throw value;
    return value;
  };
  const companies = { membershipOf, companyOf: async (personId: string) => (await membershipOf(personId))?.companyId };
  const broker = await createDeveloperTaskBroker({ register: false, developerExtra: { companies } });
  const { db } = broker;
  // Pat is the administrator of "payments" in company A; Mo holds a developer grant there; Oscar administers a "payments" of his own company.
  seedCompanyProject(db, { companyId: COMPANY_A, administrator: PAT.developerId });
  seedCompanyProject(db, { companyId: COMPANY_B, administrator: OSCAR.developerId, bind: false });
  grantProject(db, MO, "payments", COMPANY_A);
  for (const who of [OLIVIA, PAT, MO, OSCAR]) {
    db.set({ pk: `SESSION#${who.sessionId}`, sk: "META", sessionId: who.sessionId, developerId: who.developerId, amr: who.provider, startedAt: new Date(Date.now() - 60_000).toISOString(), endsAt: Math.floor(Date.now() / 1000) + 604_800 });
    db.set({ pk: `DEVELOPER#${who.developerId}`, sk: "META", developerId: who.developerId, provider: who.provider, displayName: who.name, firstSignInAt: "x", lastSignInAt: "x", revoked: false });
  }
  // A core task (its mark) of company A, shared open to the channel.
  db.set({ ...coreTaskMarkKey(TASK), entityType: "TASK_ENGINE", orgId: COMPANY_A, taskId: TASK, coreEngine: { engine: "core", areas: { merge: "core", build: "core", flow: "core" }, flags: "cc=on", stampedAt: "2026-11-28T11:00:00.000Z" } });
  db.set({
    pk: `DEVTASK#${TASK}`, sk: "META", entityType: "DEVTASK", taskId: TASK, project: "payments", companyId: COMPANY_A, ownerKey: TASK_OWNER, workspaceId: "11111111-2222-4333-8444-555555555555",
    developerId: TASK_OWNER, developerName: "Tia Taskowner", provider: "slack", client: "test-tool", createdAt: "2026-11-28T11:00:00.000Z",
    share: { teamId: SLACK_TEAM, channelId: SLACK_CHANNEL, mode: "continue", sharedReason: "requested", sharedAt: "2026-11-28T12:00:00.000Z" },
  });
  const shareMode = (who: Developer, mode: "view" | "continue", requestId: string = randomUUID(), taskId = TASK) =>
    broker.dev(who, "POST", `/v1/dev/tasks/${taskId}/share-mode`, { requestId, shareMode: mode });
  const mode = () => (db.get(`DEVTASK#${TASK}`, "META")?.share as { mode?: string } | undefined)?.mode;
  const audits = () => db.find((row) => row.action === "share" && row.admin !== undefined);
  return { ...broker, held, shareMode, mode, audits };
}

const missing = (taskId: string) => ({ status: 404, body: { error: { code: "TASK_NOT_FOUND", message: `no task ${taskId} of yours` } } });

describe("POST /v1/dev/tasks/{taskId}/share-mode as the signed-in person", () => {
  it("a live owner of the task's company switches it; the audit record names them; the same request again changes nothing, and a reused request ID is refused", async () => {
    const h = await world();
    const requestId = randomUUID();
    const answer = await h.shareMode(OLIVIA, "view", requestId);
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200, body: { task: { taskId: TASK, share: { mode: "view", channelId: SLACK_CHANNEL } } } });
    expect(h.mode()).toBe("view");
    expect(h.audits()).toEqual([expect.objectContaining({ admin: { issuer: "sign-in-client:agentx-cli", subject: OLIVIA.developerId, displayName: "Olivia Owner" }, requestText: "admin share mode view" })]);
    expect(await h.shareMode(OLIVIA, "view", requestId)).toMatchObject({ status: 200, body: { task: { taskId: TASK, share: { mode: "view" } } } });
    expect(h.audits()).toHaveLength(1);
    expect(await h.shareMode(OLIVIA, "continue", requestId)).toMatchObject({ status: 409, body: { error: { code: "IDEMPOTENCY_CONFLICT" } } });
    expect(h.mode()).toBe("view");
  });

  it("the administrator of the task's project in that company switches it too, though only a member of the company", async () => {
    const h = await world();
    expect((await h.shareMode(PAT, "view")).status).toBe(200);
    expect(h.mode()).toBe("view");
    expect(await h.shareMode(PAT, "continue")).toMatchObject({ status: 200, body: { task: { share: { mode: "continue" } } } });
    expect(h.mode()).toBe("continue");
    expect(h.audits().map((row) => (row.admin as { subject: string }).subject)).toEqual([PAT.developerId, PAT.developerId]);
  });

  it("a member without the role, and an owner of another company (with a project of the same name), get a missing task's answer, and nothing is written", async () => {
    const h = await world();
    const before = h.db.items.size;
    const absent = randomUUID();
    expect(await h.shareMode(OLIVIA, "view", randomUUID(), absent)).toMatchObject(missing(absent));
    for (const who of [MO, OSCAR]) expect(await h.shareMode(who, "view"), who.name).toMatchObject(missing(TASK));
    expect(h.mode()).toBe("continue");
    expect(h.audits()).toEqual([]);
    expect(h.db.items.size).toBe(before);
  });

  it("a task the core does not own, or with no named company, reads as missing even for the company's owner", async () => {
    const h = await world();
    const task = h.db.get(`DEVTASK#${TASK}`, "META")!;
    h.db.set({ ...task, companyId: undefined });
    expect(await h.shareMode(OLIVIA, "view")).toMatchObject(missing(TASK));
    h.db.set(task);
    h.db.delete(coreTaskMarkKey(TASK).pk, coreTaskMarkKey(TASK).sk);
    const unmarked = randomUUID();
    h.db.set({ ...task, pk: `DEVTASK#${unmarked}`, taskId: unmarked });
    expect(await h.shareMode(OLIVIA, "view", randomUUID(), unmarked)).toMatchObject(missing(unmarked));
  });

  it("a membership read that fails is the retryable 503, never a missing task", async () => {
    const h = await world();
    h.held[OLIVIA.developerId] = membershipReadFailed();
    expect(await h.shareMode(OLIVIA, "view")).toMatchObject({ status: 503, body: { error: { code: "RUNTIME_UNAVAILABLE" } } });
    expect(h.mode()).toBe("continue");
  });

  it("reads the project's latest revision from the task's own company: a project no longer registered there is said so", async () => {
    const h = await world();
    h.db.delete(`ORG#${COMPANY_A}#PROJECT_CATALOG`, "PROJECT#payments");
    for (const row of h.db.find((item) => String(item.pk) === `ORG#${COMPANY_A}#PROJECT#payments`)) h.db.delete(String(row.pk), String(row.sk));
    expect(await h.shareMode(OLIVIA, "view")).toMatchObject({ status: 400, body: { error: { code: "CONFIG_INVALID", message: "this task's project is no longer registered; register it again first" } } });
  });
});
