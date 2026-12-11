// journey-gate: plan-decider
// PLAN-DECIDER (owner decision 2026-12-11): a plan is approved, sent back with "Ask for changes" or rejected by the person who asked, a maintainer of the task's project, or an owner or admin of the company; everyone else is refused. On the real
// hosted core (the journey world: `createBrokerCoreRoot` over the fake table), a task Maya starts and plans, and a colleague (Priya) in each standing:
//   web      the task page's own action door (`POST /v1/dev/tasks/{id}/actions/plan.approve`), the decision card (`/v1/app/decisions/...`) and the retired decision route (`.../workflow/decision`), the three doors of the web;
//   slack    the task action registry's press from a chat account that resolves to the person (`coreTasks.taskAction`, the entry the Slack interactivity handler calls), describe then perform.
// Every case is judged by the one function (`planDeciderOf`) behind both: a refusal says so the same way on each, and what was recorded names the person who PRESSED (the engine's decision record, the audit and the task log), never the asker.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { PLAN_NEEDS_ADMIN_WORDS } from "@agentx/contracts";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { createJourneyWorld, MAYA, OMAR, type JourneyWorld } from "./harness/hosted-core.js";
import { asRemovedPerson, removeFromCompany } from "./harness/page.js";
import { planUntilCard, startTask } from "./harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const PRIYA_ID = "9".repeat(64);
const PRIYA = { developerId: PRIYA_ID, name: "Priya Rao", provider: "slack", sessionId: "s-priya" } as const;
const CHAT = { channel: "examplechat", tenant: "journey-team" };
const CONVERSATION = { ...CHAT, space: "C1", thread: "t1" };
const MAYA_ACTOR = { ...CHAT, userId: "U0MAYA" };
const PRIYA_ACTOR = { ...CHAT, userId: "U0PRIYA" };
const MAYA_CALLER = { developerId: MAYA.developerId, sessionId: "core", name: MAYA.name };
const PRIYA_CALLER = { developerId: PRIYA_ID, sessionId: "core", name: PRIYA.name };

type Colleague = NonNullable<Parameters<typeof createJourneyWorld>[0]>["colleague"];
const newWorld = async (colleague?: Colleague) => {
  world = await createJourneyWorld({
    page: true, ...(colleague === undefined ? {} : { colleague }),
    chatPerson: async (_company, actor) => actor.userId === MAYA_ACTOR.userId ? { personId: MAYA.developerId, via: "signin" as const } : actor.userId === PRIYA_ACTOR.userId ? { personId: PRIYA_ID, via: "signin" as const } : undefined,
  });
  return world;
};
const planned = async (w: JourneyWorld): Promise<string> => { const taskId = await startTask(w); await planUntilCard(w, taskId); return taskId; };

interface Wf { revision: number; stage: string; state: string; ownerId: string; artifacts: Array<{ sha256: string }>; decisions: Array<{ decision: string; actorId: string; actorRole: string; requestId: string }> }
const workflowOf = (w: JourneyWorld, taskId: string): Wf => w.taskRow(taskId)!.workflow as unknown as Wf;
const binding = (w: JourneyWorld, taskId: string) => { const wf = workflowOf(w, taskId); return { revision: wf.revision, digest: wf.artifacts.at(-1)!.sha256 }; };
const stillWaiting = (w: JourneyWorld, taskId: string): boolean => { const wf = workflowOf(w, taskId); return wf.stage === "PLAN_REVIEW" && wf.state === "WAITING" && wf.decisions.length === 0; };

interface Outcome { answer: string; allowed: boolean; refused: boolean }

/** Who presses: a person's core caller (the broker resolves it from the sign-in; the front's route table does not list the door's path, so the door is asked in process, as the deployed web host's own front does). */
type Presser = "maya" | "priya" | "omar";
const CALLERS = { maya: MAYA_CALLER, priya: PRIYA_CALLER, omar: { developerId: OMAR.developerId, sessionId: "core", name: OMAR.name } } as const;

/** The task page's own door: the plan card's button (`POST /v1/dev/tasks/{id}/actions/{actionId}`); the plan's three decisions name the version the page showed (the workflow's revision); a move that waits for the person's yes is pressed again with it, as the page does. */
async function door(w: JourneyWorld, who: Presser, taskId: string, actionId: string, values?: Record<string, string>): Promise<Outcome> {
  const press = async (extra: Record<string, unknown>) => await w.harness.core.coreTasks!.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/actions/${actionId}`, headers: {}, body: JSON.stringify({ requestId: randomUUID(), version: workflowOf(w, taskId).revision, ...(values === undefined ? {} : { values }), ...extra }) }, CALLERS[who]);
  let reply = await press({});
  if (reply?.statusCode === 200) { const asked = JSON.parse(reply.body) as { confirmDigest?: string }; if (asked.confirmDigest !== undefined) reply = await press({ confirmed: true, confirmDigest: asked.confirmDigest }); }
  if (reply === undefined) return { answer: "not answered by the core", allowed: false, refused: true };
  const refused = reply.statusCode >= 400;
  return { answer: `${String(reply.statusCode)} ${reply.body.slice(0, 200)}`, allowed: !refused, refused };
}

/** The decision card's approve route, as the web's decision list serves it (evidence first for a medium risk plan, as the page does). */
async function card(w: JourneyWorld, ask: JourneyWorld["maya"], taskId: string): Promise<Outcome> {
  const listed = await ask("GET", "/v1/app/decisions");
  const found = (listed.body.cards as Array<{ id: string; taskId?: string; risk: string }> | undefined)?.find((item) => item.taskId === taskId);
  if (found === undefined) return { answer: `no card (${String(listed.status)})`, allowed: false, refused: true };
  const shownDigest = (listed.body.digests as Record<string, string>)[found.id]!;
  const path = found.id.replace(":", "/");
  if (found.risk === "medium") await ask("POST", `/v1/app/decisions/${path}/evidence-opened`, { shownDigest, requestId: randomUUID() });
  const reply = await ask("POST", `/v1/app/decisions/${path}/approve`, { shownDigest, requestId: randomUUID() });
  return { answer: `${String(reply.status)} ${JSON.stringify(reply.body).slice(0, 200)}`, allowed: reply.status < 300, refused: reply.status >= 400 };
}

/** The retired dev decision route, which the door itself makes (`wiring.workflowDecision`): still served, still the same rule. */
async function workflowRoute(w: JourneyWorld, ask: JourneyWorld["maya"], taskId: string): Promise<Outcome> {
  const { revision, digest } = binding(w, taskId);
  const reply = await ask("POST", `/v1/dev/tasks/${taskId}/workflow/decision`, { requestId: randomUUID(), decision: "APPROVE", expectedRevision: revision, artifactDigest: digest, reason: "Looks right." });
  return { answer: `${String(reply.status)} ${JSON.stringify(reply.body).slice(0, 200)}`, allowed: reply.status < 300, refused: reply.status >= 400 };
}

/** A chat press as the registry's entry takes it (the Slack interactivity handler's own call): describe, then perform. */
async function slack(w: JourneyWorld, who: "maya" | "priya", taskId: string, actionId: string, values: Record<string, string> = {}): Promise<Outcome> {
  const tasks = w.harness.core.coreTasks!;
  const common = { actionId, taskId, binding: binding(w, taskId), conversation: CONVERSATION, actor: who === "maya" ? MAYA_ACTOR : PRIYA_ACTOR } as never;
  const caller = who === "maya" ? MAYA_CALLER : PRIYA_CALLER;
  const described = await tasks.taskAction!(caller, { mode: "describe", ...(common as object), values } as never);
  if (described.mode === "describe" && described.description.status === "refused") return { answer: `describe refused ${described.description.code} ${described.description.reason}`, allowed: false, refused: true };
  const confirmDigest = described.mode === "describe" && described.description.status === "ok" ? described.description.confirmDigest : undefined;
  const performed = await tasks.taskAction!(caller, { mode: "perform", ...(common as object), values, ...(confirmDigest === undefined ? {} : { confirmDigest }), requestKey: randomUUID() } as never);
  if (performed.mode !== "perform") throw new Error("the press did not answer a perform");
  const result = performed.result;
  return { answer: result.status === "refused" ? `perform refused ${result.code} ${result.reason}` : `perform ${result.status}`, allowed: result.status !== "refused", refused: result.status === "refused" };
}

/** What the decision recorded: the engine's decision record, the audit's line and the task log, each naming the person who pressed. */
function recordOf(w: JourneyWorld, taskId: string) {
  const wf = workflowOf(w, taskId);
  return { decision: wf.decisions.at(-1), taskOwnerId: wf.ownerId, audit: w.harness.world.audit.filter((event) => String(event.action).startsWith("decision.") && event.subject?.id !== undefined) };
}

describe("who may decide a task's plan (the asker, a project maintainer, a company owner or admin)", () => {
  it("(asker) the person who asked approves from the task page, and is recorded as the task's owner", async () => {
    const w = await newWorld();
    const taskId = await planned(w);
    const outcome = await door(w, "maya", taskId, "plan.approve");
    expect(outcome, outcome.answer).toMatchObject({ allowed: true });
    expect(workflowOf(w, taskId).stage).not.toBe("PLAN_REVIEW");
    expect(recordOf(w, taskId).decision).toMatchObject({ decision: "APPROVE", actorRole: "TASK_OWNER", actorId: recordOf(w, taskId).taskOwnerId });
    w.proof.assertAllCore();
  }, 300_000);

  it("(maintainer) a project maintainer who is not the asker is shown Approve, approves from the task page, and is recorded as themself, not as the asker", async () => {
    const w = await newWorld({ role: "member", grant: "administrator" });
    const taskId = await planned(w);
    // The plan card shows her the move, and the registry offers it (Slack's buttons read the same offers).
    const read = await w.priya("GET", `/v1/dev/tasks/${taskId}`);
    expect(read.status, JSON.stringify(read.body).slice(0, 300)).toBe(200);
    expect(read.body, "the task page shows the maintainer Approve (the plan card's viewer-may-approve follows the one rule)").toMatchObject({ task: { view: { action: { id: "plan.approve", allowed: true } } } });
    const outcome = await door(w, "priya", taskId, "plan.approve");
    expect(outcome, outcome.answer).toMatchObject({ allowed: true });
    const { decision, taskOwnerId, audit } = recordOf(w, taskId);
    expect(decision, "the decision record names who pressed").toMatchObject({ decision: "APPROVE", actorRole: "PROJECT_ADMIN", actorId: taskOwnerKey(PRIYA_ID, taskId) });
    expect(decision!.actorId, "never the asker").not.toBe(taskOwnerId);
    expect(audit.some((event) => (event.actor as { id?: string }).id === PRIYA_ID), `the audit names Priya, not Maya: ${JSON.stringify(audit.map((event) => [event.action, event.actor]))}`).toBe(true);
    expect(audit.some((event) => (event.actor as { id?: string }).id === MAYA.developerId)).toBe(false);
    // The page does not vanish the moment she approves: the record names her as the one who decided.
    const after = await w.priya("GET", `/v1/dev/tasks/${taskId}`);
    expect(after.status, "a maintainer who approved still reads the task").toBe(200);
    w.proof.assertAllCore();
  }, 300_000);

  it("(page) a maintainer or admin is shown a task only while its plan waits for a decision or when they decided it, never a task in another state they had no part in", async () => {
    for (const colleague of [{ role: "member", grant: "administrator" }, { role: "admin", grant: "developer" }] as const) {
      const w = await newWorld(colleague);
      const waiting = await planned(w);
      expect((await w.priya("GET", `/v1/dev/tasks/${waiting}`)).status, `${colleague.role}: a waiting plan is shown`).toBe(200);
      // The asker approves: the task moves on and the colleague had no part in it.
      expect(await door(w, "maya", waiting, "plan.approve")).toMatchObject({ allowed: true });
      const moved = await w.priya("GET", `/v1/dev/tasks/${waiting}`);
      expect(moved.status, `${colleague.role}: a task past its plan that they never decided is not shown`).toBe(404);
      w.proof.assertAllCore();
      await w.close(); world = undefined;
    }
  }, 400_000);

  it("(admin) a company admin who has no grant on the project approves from Slack, and is recorded as themself", async () => {
    const w = await newWorld({ role: "admin", grant: "developer" });
    const taskId = await planned(w);
    const outcome = await slack(w, "priya", taskId, "plan.approve");
    expect(outcome, outcome.answer).toMatchObject({ allowed: true });
    const { decision, taskOwnerId } = recordOf(w, taskId);
    expect(decision).toMatchObject({ decision: "APPROVE", actorRole: "PROJECT_ADMIN", actorId: taskOwnerKey(PRIYA_ID, taskId) });
    expect(decision!.actorId).not.toBe(taskOwnerId);
    w.proof.assertAllCore();
  }, 300_000);

  it("(asks for changes) a maintainer sends the plan back with a reason from the page", async () => {
    const w = await newWorld({ role: "member", grant: "administrator" });
    const taskId = await planned(w);
    const changes = await door(w, "priya", taskId, "plan.request-changes", { reason: "Please cover the empty case." });
    expect(changes, changes.answer).toMatchObject({ allowed: true });
    expect(recordOf(w, taskId).decision).toMatchObject({ decision: "REQUEST_CHANGES", actorRole: "PROJECT_ADMIN", actorId: taskOwnerKey(PRIYA_ID, taskId) });
    w.proof.assertAllCore();
  }, 300_000);

  it("(rejects) a company admin rejects the plan from Slack", async () => {
    const w = await newWorld({ role: "admin", grant: "developer" });
    const taskId = await planned(w);
    const rejected = await slack(w, "priya", taskId, "plan.reject", { reason: "Not what we want." });
    expect(rejected, rejected.answer).toMatchObject({ allowed: true });
    expect(recordOf(w, taskId).decision).toMatchObject({ decision: "REJECT", actorRole: "PROJECT_ADMIN", actorId: taskOwnerKey(PRIYA_ID, taskId) });
    w.proof.assertAllCore();
  }, 300_000);

  it("(above $25) the asker who is a plain member of the company is not offered Approve, is told an admin must approve it, and the page waits on a company admin, not on them", async () => {
    const w = await newWorld();
    const taskId = await planned(w);
    // The plan's own stored estimate is above the $25 rule (only a company owner or admin approves it); Maya is a plain member of the company.
    const row = w.taskRow(taskId) as unknown as Record<string, unknown>;
    w.harness.db.set({ ...row, runEstimate: { ...(row.runEstimate as object | undefined), highUsd: 40 } });
    const read = await w.maya("GET", `/v1/dev/tasks/${taskId}`);
    expect(read.status, JSON.stringify(read.body).slice(0, 300)).toBe(200);
    const shown = JSON.stringify(read.body);
    expect(shown, "Approve is not offered to her").not.toContain('"id":"plan.approve"');
    expect(shown, "the standing does not say Needs you").not.toContain("Needs you");
    expect(shown, "the standing says it waits on a company admin").toContain("Needs a company admin");
    const refused = await door(w, "maya", taskId, "plan.approve");
    expect(refused, refused.answer).toMatchObject({ allowed: false, refused: true });
    expect(refused.answer, "the refusal says an admin must approve, not that she may not").toContain(PLAN_NEEDS_ADMIN_WORDS.slice(0, 40));
    expect(stillWaiting(w, taskId), "nothing was decided").toBe(true);
    w.proof.assertAllCore();
  }, 300_000);

  it("(plain member) a company member with a grant who is neither the asker, a maintainer nor an admin is refused on every web door and in Slack, and nothing is decided", async () => {
    const w = await newWorld({ role: "member", grant: "developer" });
    const taskId = await planned(w);
    const read = await w.priya("GET", `/v1/dev/tasks/${taskId}`);
    expect(read.status, "a plain member is not shown the task at all").toBe(404);
    const answers = {
      "web door approve": await door(w, "priya", taskId, "plan.approve"),
      "web door ask for changes": await door(w, "priya", taskId, "plan.request-changes", { reason: "x" }),
      "web door reject": await door(w, "priya", taskId, "plan.reject", { reason: "x" }),
      "decision card": await card(w, w.priya, taskId),
      "decision route": await workflowRoute(w, w.priya, taskId),
      "slack approve": await slack(w, "priya", taskId, "plan.approve"),
      "slack ask for changes": await slack(w, "priya", taskId, "plan.request-changes", { reason: "x" }),
      "slack reject": await slack(w, "priya", taskId, "plan.reject", { reason: "x" }),
    };
    for (const [name, outcome] of Object.entries(answers)) expect(outcome, `${name}: ${outcome.answer}`).toMatchObject({ allowed: false, refused: true });
    expect(stillWaiting(w, taskId), "no decision was written").toBe(true);
    w.proof.assertAllCore();
  }, 300_000);

  it("(web and Slack are one rule) a maintainer is let in and a removed one is refused, the same on the page's door, the decision card, the decision route and Slack", async () => {
    const w = await newWorld({ role: "member", grant: "administrator" });
    const taskId = await planned(w);
    // While she maintains the project, the decision card and Slack both let her through (a refused press writes nothing, so each is a real control for the refusals below: describe is answered).
    const described = await w.harness.core.coreTasks!.taskAction!(PRIYA_CALLER, { mode: "describe", actionId: "plan.approve", taskId, binding: binding(w, taskId), conversation: CONVERSATION, actor: PRIYA_ACTOR } as never);
    expect(described, JSON.stringify(described)).toMatchObject({ mode: "describe", description: { status: "ok" } });
    const listed = await w.priya("GET", "/v1/app/decisions");
    expect(listed.status).toBe(200);
    // Her grant is removed (she stays in the company): every surface refuses her at once, with the task still waiting.
    const grant = w.harness.db.get(`ORG#${w.harness.runtime.flow.deps.companyId}#MEMBER#${PRIYA_ID}`, "PROJECT#payments")!;
    w.harness.db.set({ ...grant, role: "developer" });
    const answers = {
      "web door": await door(w, "priya", taskId, "plan.approve"),
      "decision card": await card(w, w.priya, taskId),
      "decision route": await workflowRoute(w, w.priya, taskId),
      "slack": await slack(w, "priya", taskId, "plan.approve"),
    };
    for (const [name, outcome] of Object.entries(answers)) expect(outcome, `${name} (grant removed): ${outcome.answer}`).toMatchObject({ allowed: false, refused: true });
    expect(stillWaiting(w, taskId)).toBe(true);
    w.proof.assertAllCore();
  }, 300_000);

  it("(removed maintainer) a maintainer removed from the company is refused, and the asker still decides", async () => {
    const w = await newWorld({ role: "member", grant: "administrator" });
    const taskId = await planned(w);
    removeFromCompany(w, PRIYA);
    const refused = await asRemovedPerson(w, () => door(w, "priya", taskId, "plan.approve"));
    expect(refused, refused.answer).toMatchObject({ allowed: false, refused: true });
    const viaSlack = await asRemovedPerson(w, () => slack(w, "priya", taskId, "plan.approve"));
    expect(viaSlack, viaSlack.answer).toMatchObject({ allowed: false, refused: true });
    expect(stillWaiting(w, taskId)).toBe(true);
    const asker = await door(w, "maya", taskId, "plan.approve");
    expect(asker, asker.answer).toMatchObject({ allowed: true });
    w.proof.assertAllCore();
  }, 300_000);

  it("(another company's admin) an admin of another company is told there is no such task, on the page and the decision route, and nothing is decided", async () => {
    const w = await newWorld();
    const taskId = await planned(w);
    // Omar belongs to the other company, where he is an admin.
    const row = w.harness.db.get(`COMPANY_MEMBER#${OMAR.developerId}`, "COMPANY")!;
    expect(row.companyId, "Omar's membership is of another company").not.toBe(w.harness.runtime.flow.deps.companyId);
    w.harness.db.set({ ...row, role: "admin" });
    const asOmar = w.omar;
    const outcome = await door(w, "omar", taskId, "plan.approve");
    expect(outcome, outcome.answer).toMatchObject({ allowed: false, refused: true });
    expect(outcome.answer).toMatch(/^404 /u);
    // The sign-in check of the broker refuses a person of another company before any engine is asked (a 401, listed as the proof's one exemption).
    const route = await asRemovedPerson(w, () => workflowRoute(w, asOmar, taskId));
    expect(route, route.answer).toMatchObject({ allowed: false, refused: true });
    expect(stillWaiting(w, taskId)).toBe(true);
    w.proof.assertAllCore();
  }, 300_000);
});
