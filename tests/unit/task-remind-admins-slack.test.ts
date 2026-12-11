// "Remind the admins" pressed in Slack (owner decision 2026-12-11): the same move the web's door takes, here through the registry with the surface bound to Slack. What a press leaves is asserted: a direct-message row for each live admin (never the
// asker), the timeline's "Reminded the admins" with Slack as the place, the audit line saying Slack, nothing with a dollar figure; a second press inside the hour is refused with the time of the next one and writes nothing; a host that cannot name
// the admins refuses clearly and writes nothing.
import { describe, expect, it } from "vitest";
import { OrgIdSchema, WorkflowSnapshotSchema, adminReminderWords, remindAdminsTooSoonWords, type ActionResult } from "@agentx/contracts";
import { performRegistryAction, stateOffers, type ActionCaller, type ActionEnv, type CompanyAdmin } from "../../packages/broker/src/core/task-actions/index.js";
import { PLAN_ADMIN_REMINDER, pendingRowKey } from "../../packages/broker/src/core/notify/pending-keys.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { readTaskLog } from "../../packages/broker/src/core/task-log/store.js";
import { TASK_ID, blockedReview, seed, stateOf, taskOf } from "../support/task-actions-world.js";

const SESSION = taskSessionId(TASK_ID);
const admin = (personId: string, name: string): CompanyAdmin => ({ personId, noticeId: `notice-${personId}`, name });
const ADMINS = [admin("ana-admin", "Ana Admin"), admin("local-owner", "Local owner"), admin("cy-owner", "Cy Owner")];
const waitingPlan = () => WorkflowSnapshotSchema.parse({ ...blockedReview(), stage: "PLAN_REVIEW", state: "WAITING", blockReason: undefined });
const OVER = { runEstimate: { lowUsd: 5, highUsd: 40 }, sessionId: SESSION };

async function world(task: Record<string, unknown> = OVER, admins: ActionEnv["admins"] | null = { list: async () => ADMINS }) {
  const w = await seed({ workflow: waitingPlan(), task });
  const caller: ActionCaller = { ...w.h.owner, companyRole: undefined, client: "slack" };
  const env: ActionEnv = { deps: w.h.deps, options: {}, ...(admins === null ? {} : { admins }) };
  const press = async (key: string): Promise<ActionResult> => {
    const task = await taskOf(w.h);
    const offer = (await stateOffers(env, task)).find((entry) => entry.id === "task.remind-admins");
    return await performRegistryAction(env, caller, { actionId: "task.remind-admins", taskId: TASK_ID, binding: offer?.binding ?? { revision: task.workflow!.revision }, requestKey: key, via: "slack" });
  };
  const queued = async () => (await Promise.all(ADMINS.map(async (a) => [a.personId, await w.h.store.get(pendingRowKey(String(w.h.owner.principal.companyId), a.noticeId, SESSION, PLAN_ADMIN_REMINDER))] as const))).filter(([, row]) => row !== undefined).map(([id]) => id);
  return { w, env, caller, press, queued, offers: async () => (await stateOffers(env, await taskOf(w.h))).map((offer) => offer.id) };
}

describe("the Slack press of Remind the admins", () => {
  it("is offered on the card while the plan waits over the limit, and not for a plan under it", async () => {
    expect((await (await world()).offers())).toContain("task.remind-admins");
    expect((await (await world({ runEstimate: { lowUsd: 5, highUsd: 25 }, sessionId: SESSION })).offers())).not.toContain("task.remind-admins");
  });

  it("queues a direct message for each live admin but the asker, records Slack as the place on the timeline and the audit, and writes no dollar figure", async () => {
    const t = await world();
    expect(await t.press("slack-press-1")).toMatchObject({ status: "done" });
    expect(await t.queued()).toEqual(["ana-admin", "cy-owner"]);
    const log = (await readTaskLog(t.w.h.store, OrgIdSchema.parse(t.w.h.owner.principal.companyId), TASK_ID)).filter((entry) => entry.kind === "reminder");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ what: "admins", surface: "slack" });
    const audit = t.w.h.audit.filter((event) => event.action === "task.admins_reminded");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ details: { via: "slack", admins: 2 } });
    expect(JSON.stringify([log, audit, await t.queued()])).not.toMatch(/\$\s?\d|\b40\b/u);
    expect(adminReminderWords("Local owner")).not.toMatch(/\$|\d/u);
  });

  it("is one reminder for one press, and a second press inside the hour is refused with the time of the next, writing nothing", async () => {
    const t = await world();
    expect(await t.press("slack-press-2")).toMatchObject({ status: "done" });
    expect(await t.press("slack-press-2")).toMatchObject({ status: "replayed" });
    const before = await stateOf(t.w.h);
    const early = await t.press("slack-press-3");
    expect(early).toMatchObject({ status: "refused", reason: "busy", writes: "none" });
    expect((early as { said?: string }).said).toBe(remindAdminsTooSoonWords(new Date(Date.parse((await taskOf(t.w.h)).adminRemindedAt!) + 3_600_000).toISOString()));
    expect(await stateOf(t.w.h)).toEqual(before);
  });

  it("refuses clearly, with nothing written, where the host cannot name the admins or the admins cannot be read", async () => {
    const none = await world(OVER, null);
    const before = await stateOf(none.w.h);
    expect(await none.press("slack-press-4")).toMatchObject({ status: "refused", writes: "none" });
    expect(await stateOf(none.w.h)).toEqual(before);
    const down = await world(OVER, { list: async () => { throw new Error("sign-in table unreadable"); } });
    expect(await down.press("slack-press-5")).toMatchObject({ status: "refused", reason: "unavailable", writes: "none" });
    expect(await down.queued()).toEqual([]);
  });
});
