// PROJECT-GRANT-RECHECK, ARCH RULING (a): channel access holds an OLD-engine task only. A NEW-engine (core) task's own person holds it by the project grant alone, as its start and every one of
// its steps do (core-engine-root.ts `checkStart`, `resolve`, `checkStep`). The two engines are told apart by the engine stamp item `TASK_ENGINE#<id>` / `STAMP` (core-host/engine-stamp.ts, written
// only by the core's own start, in the start's transaction): a task WITHOUT one is an old-engine task; a stamp whose flow runs on the core is a core task; a stamp that is there but cannot be
// read, or a read that fails, is NOT an old-engine task (fail closed: grant only).
import { describe, expect, it } from "vitest";
import { createCoreTaskRuleRoutes } from "../../packages/broker/src/aws/core-task-rule-routes.js";
import { developerTaskRouteDependencies, type DeveloperCaller } from "../../packages/broker/src/aws/developer-routes.js";
import { holdsOwnTask } from "../../packages/broker/src/aws/task-readers.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { resolveCoreTaskAccess } from "../../packages/broker/src/developer/task-access.js";
import { companyRouteHarness, PERSON, TASK, TIME } from "../support/company-route-harness.js";
import { authorizeFor } from "../support/read-rule-authorize.js";
import { TEST_COMPANY } from "../support/slack-broker.js";

type Harness = ReturnType<typeof companyRouteHarness>;
/** #1650: the task, its project, the grant and the channel binding are a named company's (its own partition). */
const COMPANY = TEST_COMPANY;
const caller: DeveloperCaller = { developerId: PERSON, sessionId: "session", amr: "slack", name: "Test Person", slackUserId: "U0SHARED" };
const principalOf = (personId: string) => ({ companyId: COMPANY, personId, displayName: "Test Person", roles: ["member"], provider: "rovara-sign-in" });
const STAMP = { engine: "core", areas: { merge: "core", build: "core", flow: "core" }, flags: "test", stampedAt: TIME };

/** The engine stamp the core's start writes with a task. `areas`/`raw` change it to a mixed or a damaged one. */
const stamp = (h: Harness, value: unknown = STAMP) => h.db.set({ ...coreTaskMarkKey(TASK), entityType: "TASK_ENGINE", orgId: COMPANY, taskId: TASK, coreEngine: value });
const listed = async (h: Harness) => (JSON.parse((await h.read("/v1/dev/tasks")).body) as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId);
const taskRow = (h: Harness) => h.db.get(`DEVTASK#${TASK}`, "META") as never;
/** The own-person path of the page and the core's task routes (the real wiring): 200 as the owner, 404 when the own-task re-check refuses. */
const ownerRead = async (h: Harness) => {
  try { return (await resolveCoreTaskAccess(developerTaskRouteDependencies(h.deps, caller), caller, taskRow(h), "read")).role === "owner" ? 200 : 403; } catch { return 404; }
};
/** The core's task rule routes (events, readers), the way the core host serves them for a task of the caller's company. */
const rule = async (h: Harness, rest: "events" | "readers") => {
  const routes = createCoreTaskRuleRoutes((_person, companyId) => ({ ...developerTaskRouteDependencies(h.deps, caller), companyId }));
  const path = `/v1/dev/tasks/${TASK}/${rest}`;
  try { return (await routes.route({ request: { method: "GET", path, headers: {} }, path, person: { developerId: PERSON, name: "Test Person" }, companyId: COMPANY, task: taskRow(h), store: { query: async () => ({ items: [] }) }, authorize: authorizeFor(routes, { companyId: COMPANY, principal: principalOf(PERSON), task: taskRow(h) }) })).statusCode; }
  catch (error) { return (error as { statusCode?: number }).statusCode ?? 500; }
};
/** The company's Slack workspace (its team, T0SHARED, bound to it), so a channel of the company's own Slack partition can be checked. */
const companySlack = (h: Harness) => {
  h.deps.workspaces = { requireCompany: async () => COMPANY };
  h.db.set({ pk: `ORG#${COMPANY}#SLACK_WORKSPACES`, sk: "TEAM#T0SHARED", entityType: "COMPANY_SLACK_WORKSPACE_VIEW", companyId: COMPANY, teamId: "T0SHARED", boundAt: TIME, boundBy: "operator" });
};
const leave = (h: Harness) => { h.deps.developer.channelMembers = async () => ({ ok: true, memberOf: [] }); };

/** The person started the task with a grant, the grant is gone, and they are still in the bound channel (the removal plan tells the admin "they keep access through it"). */
function removedFromProjectStillInChannel(): Harness {
  const h = companyRouteHarness(); h.deps.companies = { companyOf: async () => COMPANY }; companySlack(h);
  h.project(COMPANY, "grant"); h.task(TASK, COMPANY);
  h.db.delete(`ORG#${COMPANY}#MEMBER#${PERSON}`, "PROJECT#shared-project");
  h.db.delete(`TASK_ENGINE#${TASK}`, "STAMP"); // the harness marks every task as the core's (D1-2); each case sets the mark it is about
  h.db.set({ pk: `ORG#${COMPANY}#SLACK_BINDING#T0SHARED`, sk: "CHANNEL#C0SHARED", teamId: "T0SHARED", channelId: "C0SHARED", projectName: "shared-project", updatedAt: TIME });
  return h;
}

describe("a NEW-engine task's own person: grant only (a person removed from the project but still in the channel holds nothing of it)", () => {
  it("control: with the grant the person lists the task, reads it as its owner, and reads its events and readers", async () => {
    const h = companyRouteHarness(); h.deps.companies = { companyOf: async () => COMPANY };
    h.project(COMPANY, "grant"); h.task(TASK, COMPANY); stamp(h);
    expect(await listed(h)).toEqual([TASK]);
    expect(await ownerRead(h)).toBe(200);
    expect(await rule(h, "events")).toBe(200);
    expect(await rule(h, "readers")).toBe(200);
  });

  it("grant removed, still in the bound channel: not listed, not the owner, no events, no readers (the removed person's own 404)", async () => {
    const h = removedFromProjectStillInChannel(); stamp(h);
    expect(await listed(h)).toEqual([]);
    expect(await ownerRead(h)).toBe(404);
    expect(await holdsOwnTask(developerTaskRouteDependencies(h.deps, caller), taskRow(h), PERSON)).toBe(false);
    expect(await rule(h, "events")).toBe(404);
    expect(await rule(h, "readers")).toBe(404);
  });

  // D1-2 (D1-PLAN item 1, "stamp as the only discriminator"): a stamp that is there makes the task the core's whatever its areas say, so a mixed one is grant only too.
  it("a stamp whose flow stays on the workflow (a mixed one) is the core's task now: grant only, the channel does not hold it", async () => {
    const h = removedFromProjectStillInChannel(); stamp(h, { ...STAMP, engine: "workflow", areas: { merge: "core", build: "core", flow: "workflow" } });
    expect(await listed(h)).toEqual([]);
    expect(await ownerRead(h)).toBe(404);
  });

  it("an engine stamp that is there but cannot be read is NOT an old-engine task: grant only (fail closed)", async () => {
    for (const damaged of [null, "x", { engine: "core" }, { ...STAMP, areas: { flow: "elsewhere", build: "core", merge: "core" } }]) {
      const h = removedFromProjectStillInChannel(); stamp(h, damaged);
      expect(await listed(h)).toEqual([]);
      expect(await ownerRead(h)).toBe(404);
      expect(await rule(h, "events")).toBe(404);
    }
  });

  it("a stamp read that FAILS is not an old-engine task either: grant only", async () => {
    const h = removedFromProjectStillInChannel();
    const send = h.db.send.bind(h.db);
    h.deps.documentClient = { send: async (command: Parameters<typeof send>[0]) => { if (String((command as unknown as { input?: { Key?: { pk?: string } } }).input?.Key?.pk).startsWith("TASK_ENGINE#")) throw new Error("table unavailable"); return send(command); } };
    // D1-2 pre-review S2: a failed mark read is never taken for "old" (a row skipped without a word): the list says to try again and shows no task.
    const answer = JSON.parse((await h.read("/v1/dev/tasks")).body) as Record<string, unknown>;
    expect(answer).toMatchObject({ error: { code: "RUNTIME_UNAVAILABLE" } });
    expect(answer).not.toHaveProperty("tasks");
    expect(await ownerRead(h)).toBe(404);
    expect(await rule(h, "events")).toBe(404);
  });

  it("one page of the list, one project, an old-engine and a new-engine task: only the new-engine task lists, and only by the grant (an old row is never listed; D1-2)", async () => {
    const OTHER = "22222222-2222-4222-8222-222222222222";
    for (const stampedFirst of [true, false]) {
      const h = removedFromProjectStillInChannel();
      h.task(OTHER, COMPANY); h.db.delete(`TASK_ENGINE#${OTHER}`, "STAMP");
      h.db.set({ ...coreTaskMarkKey(stampedFirst ? TASK : OTHER), entityType: "TASK_ENGINE", orgId: COMPANY, taskId: stampedFirst ? TASK : OTHER, coreEngine: STAMP });
      // The person holds no grant here, so the stamped (core) task is not listed either (and the channel hold is not remembered for the project); the unstamped (old) row is never listed.
      expect(await listed(h)).toEqual([]);
      // With the grant back, the core task lists and the old row still does not.
      h.project(COMPANY, "grant");
      expect(await listed(h)).toEqual([stampedFirst ? TASK : OTHER]);
    }
  });

  it("the OLD-engine counterpart (no stamp) keeps its task through the channel on the own-person path, and loses it on leaving (an old row is not listed: D1-2)", async () => {
    const h = removedFromProjectStillInChannel();
    expect(await listed(h)).toEqual([]);
    expect(await ownerRead(h)).toBe(200);
    expect(await rule(h, "events")).toBe(200);
    leave(h);
    expect(await listed(h)).toEqual([]);
    expect(await ownerRead(h)).toBe(404);
    expect(await rule(h, "events")).toBe(404);
  });
});
