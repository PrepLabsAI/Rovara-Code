// Code API 1.29: the task read tells each person whether THEY may retry the task's PR feedback (`canRetryFeedback`) and answer its questions (`canAnswerQuestions`), so the website follows Code and never guesses a role.
// Each flag is computed by the function the action's own route judges with (`mayRetryPrFeedback` is `feedbackOwner`, `mayAnswerQuestions` is `answerStandingOf`), and this table proves it: for every kind of person the flag
// on the real task read and the real route's own gate (a request with an empty body, which a gate that lets the person through refuses as a bad body, and a gate that does not refuses first) give the same answer.
import { describe, expect, it, vi } from "vitest";
import { agentXError, type WorkflowSnapshot } from "@agentx/contracts";
import { ROUTES } from "../../packages/code-api/src/routes.js";
import { mayRetryPrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { createPrFeedbackRoutes } from "../../packages/broker/src/core-host/pr-feedback-routes.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { FAKE_COMPANY } from "../support/core-host-fakes.js";
import { ALL_PERSONAS, SHARE_MEMBER, personaOf, readRuleWorld, type Persona, type ReadRuleWorld } from "../support/read-rule-world.js";

/** The kinds of person asked, each a persona of the read-rule world (its header says what each is). The erased person is the one with no live membership left: an erase removes it, and the company's rule then names nobody. */
const CALLERS: ReadonlyArray<{ label: string; persona: Persona; retry: boolean; answer: boolean; reads: boolean }> = [
  { label: "owner", persona: personaOf("owner"), retry: true, answer: true, reads: true },
  { label: "People owner", persona: personaOf("co-owner"), retry: true, answer: true, reads: true },
  { label: "People commenter", persona: personaOf("commenter"), retry: false, answer: false, reads: true },
  { label: "People viewer", persona: personaOf("viewer"), retry: false, answer: false, reads: true },
  { label: "channel-share member", persona: SHARE_MEMBER, retry: false, answer: false, reads: true },
  { label: "company admin who is not the owner", persona: personaOf("company admin"), retry: false, answer: false, reads: false },
  { label: "erased person (no live membership)", persona: personaOf("removed member"), retry: false, answer: false, reads: false },
  { label: "stranger (unmapped: no grant, nothing on the task)", persona: personaOf("stranger"), retry: false, answer: false, reads: false },
  { label: "project member with nothing on the task", persona: personaOf("project member"), retry: false, answer: false, reads: false },
  { label: "stored-share reader", persona: personaOf("shared reader"), retry: false, answer: false, reads: true },
  { label: "stored share with a role the code does not know", persona: personaOf("unknown role"), retry: false, answer: false, reads: false },
  { label: "stored-share reader who left the project", persona: personaOf("left the project"), retry: false, answer: false, reads: false },
  { label: "company admin who is also a stored-share reader", persona: personaOf("admin and shared"), retry: false, answer: false, reads: true },
  { label: "member of another company", persona: personaOf("other company"), retry: false, answer: false, reads: false },
  { label: "the owner's script token", persona: personaOf("script token"), retry: false, answer: false, reads: true },
  // The two starters ask about a task of their own, which they may no longer act on: removed from its project, or from the company.
  { label: "starter removed from the project (own task)", persona: personaOf("starter removed from the project"), retry: false, answer: false, reads: false },
  { label: "starter removed from the company (own task)", persona: personaOf("starter removed from the company"), retry: false, answer: false, reads: false },
];

it("the table asks every persona of the read-rule world (17 callers)", () => {
  expect(CALLERS.map((caller) => caller.persona.name).sort()).toEqual(ALL_PERSONAS.map((persona) => persona.name).sort());
  expect(CALLERS).toHaveLength(17);
});

type Flags = { canRetryFeedback?: unknown; canAnswerQuestions?: unknown };
const post = (path: string) => ({ method: "POST", path, headers: {}, body: "{}" });
const parsed = (response: { body: string } | undefined) => JSON.parse(response?.body ?? "{}") as { task?: Flags; error?: { code?: string; message?: string } };

/** A task that carries a PR-feedback round and waits for answers: both actions apply, so both flags are served. Only the stored workflow's own stage members matter to the flags; the gates read the task's owner and People. */
async function world(options: { feedbackRoutes?: boolean } = {}): Promise<ReadRuleWorld> {
  const w = await readRuleWorld({ hosted: true });
  const runtime = await w.app.runtimeFor(FAKE_COMPANY);
  // The routes are mounted once per world, so a world either serves the feedback routes or does not.
  if (options.feedbackRoutes !== false) w.setWiring({ prFeedback: createPrFeedbackRoutes(runtime.flow.deps, async () => ({})) });
  const row = (await w.world.store.get(taskKey(w.taskId)))! as unknown as { workflow: WorkflowSnapshot } & Record<string, unknown>;
  const workflow = { ...row.workflow, stage: "UNDERSTAND", state: "WAITING", fixSource: "feedback", intent: { rounds: 1, answers: [], assessment: { kind: "questions", restatement: "Add a health endpoint.", questions: [{ id: "q1", text: "Which path?" }] } } };
  await w.world.store.put({ item: { ...row, workflow } as never });
  await w.world.store.put({ item: { ...coreTaskMarkKey(w.taskId), entityType: "TASK_ENGINE", orgId: FAKE_COMPANY, taskId: w.taskId,
    coreEngine: { engine: "core", areas: { flow: "core", build: "core", merge: "core" }, flags: "on", stampedAt: new Date(w.world.clock.now).toISOString() } } });
  return w;
}

/** The flag as the task read serves it for this person (a task they may not read has no flag: `false`), and whether the read said anything at all. */
async function flagsOf(w: ReadRuleWorld, persona: Persona): Promise<{ status: number; retry: unknown; answer: unknown }> {
  const response = await w.routes.route({ method: "GET", path: `/v1/dev/tasks/${w.taskIdOf(persona)}`, headers: {}, body: "" }, w.caller(persona));
  const body = parsed(response);
  return { status: response?.statusCode ?? 0, retry: body.task?.canRetryFeedback, answer: body.task?.canAnswerQuestions };
}

/** Whether the retry route's gate lets this person through: a refusal before the body is the missing task's 404; past it the empty body is the next refusal. */
async function retryRouteAllows(w: ReadRuleWorld, persona: Persona): Promise<boolean> {
  const response = await w.routes.route(post(`/v1/dev/tasks/${w.taskIdOf(persona)}/workflow/feedback-retry`), w.caller(persona));
  return response !== undefined && response.statusCode !== 404 && response.statusCode !== 403 && response.statusCode !== 401;
}

/** Whether the answers route's gate lets this person through: a person who may not read the task gets the missing task's 404, a reader who is not an owner gets fixed words (403), an owner reaches the body check (400). */
async function answerRouteAllows(w: ReadRuleWorld, persona: Persona): Promise<boolean> {
  const response = await w.routes.route(post(`/v1/dev/tasks/${w.taskIdOf(persona)}/answers`), w.caller(persona));
  return response?.statusCode === 400 && parsed(response).error?.code === "CONFIG_INVALID";
}

describe("the task read's per-viewer flags follow the action's own route (Code API 1.29)", () => {
  for (const caller of CALLERS) {
    it(`${caller.label}: canRetryFeedback and canAnswerQuestions equal what the retry and answers routes decide`, async () => {
      const w = await world();
      const read = await flagsOf(w, caller.persona);
      const retryRoute = await retryRouteAllows(w, caller.persona);
      const answerRoute = await answerRouteAllows(w, caller.persona);
      // The flag and the route give the same answer, and it is the one this kind of person is owed.
      expect(read.retry === true, `${caller.label}: canRetryFeedback ${String(read.retry)} against the retry route ${String(retryRoute)}`).toBe(retryRoute);
      expect(read.answer === true, `${caller.label}: canAnswerQuestions ${String(read.answer)} against the answers route ${String(answerRoute)}`).toBe(answerRoute);
      expect(retryRoute).toBe(caller.retry);
      expect(answerRoute).toBe(caller.answer);
      // A person who reads the task is told the answer either way (`false` is an answer a client draws from); a person who does not read it is told nothing.
      if (caller.reads) {
        expect(read.status).toBe(200);
        expect(read.retry).toBe(caller.retry);
        expect(read.answer).toBe(caller.answer);
      } else {
        expect(read.status).not.toBe(200);
        expect(read.retry).toBeUndefined();
        expect(read.answer).toBeUndefined();
      }
    });
  }

  it("serves both flags as false where the action cannot be taken on the task as it is", async () => {
    const w = await world();
    const owner = personaOf("owner");
    // No feedback round and no questions waiting: nothing to retry or answer, so the owner is told `false` (a client offers nothing).
    const row = (await w.world.store.get(taskKey(w.taskId)))! as unknown as { workflow: WorkflowSnapshot } & Record<string, unknown>;
    const { fixSource: _source, ...rest } = row.workflow as WorkflowSnapshot & { fixSource?: string };
    void _source;
    await w.world.store.put({ item: { ...row, workflow: { ...rest, stage: "CODE", state: "RUNNING" } } as never });
    expect(await flagsOf(w, owner)).toMatchObject({ status: 200, retry: false, answer: false });
    // The same task with its round and its questions back: both are served again for the owner.
    await w.world.store.put({ item: row as never });
    expect(await flagsOf(w, owner)).toMatchObject({ status: 200, retry: true, answer: true });
    // A closed task: the owner who could act a moment ago can retry and answer nothing now (the answers route refuses a closed task after its body check, `CLOSED_TASK`).
    await w.world.store.put({ item: { ...row, closedAt: new Date(w.world.clock.now).toISOString() } as never });
    expect(await flagsOf(w, owner)).toMatchObject({ status: 200, retry: false, answer: false });
  });

  it("serves no feedback flag where the deployment does not serve the feedback routes (the answers flag is still served)", async () => {
    const w = await world({ feedbackRoutes: false });
    expect(await flagsOf(w, personaOf("owner"))).toMatchObject({ status: 200, retry: undefined, answer: true });
  });
});

describe("mayRetryPrFeedback tells a refusal from a read that failed", () => {
  it("a person the gate refuses is false; a membership read that failed is thrown, never a false that hides a button from a person who may act", async () => {
    const w = await world();
    const runtime = await w.app.runtimeFor(FAKE_COMPANY);
    const refused = w.caller(personaOf("viewer"));
    expect(await mayRetryPrFeedback(runtime.flow.deps, { principal: refused.principal }, w.taskId)).toBe(false);
    const failing = { ...runtime.flow.deps, access: { ...runtime.flow.deps.access, canAct: async () => { throw agentXError("RUNTIME_UNAVAILABLE", "membership read failed"); }, ownerActing: async () => { throw agentXError("RUNTIME_UNAVAILABLE", "membership read failed"); } } };
    const owner = w.caller(personaOf("owner"));
    await expect(mayRetryPrFeedback(failing, { principal: owner.principal }, w.taskId)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });
});

describe("a flag read that fails (Opus review)", () => {
  it("leaves the flag out and logs it: never true, and the task read still answers 200", async () => {
    const w = await world();
    const runtime = await w.app.runtimeFor(FAKE_COMPANY);
    const owner = personaOf("owner");
    expect(await flagsOf(w, owner)).toMatchObject({ status: 200, retry: true, answer: true });
    // The owner rule's live read fails from now on (the read of the task itself still passes: canAct answers).
    const access = runtime.flow.deps.access as { ownerActing?: unknown };
    const real = access.ownerActing;
    access.ownerActing = async () => { throw agentXError("RUNTIME_UNAVAILABLE", "membership read failed"); };
    const flowLines: Record<string, unknown>[] = [];
    const realLog = runtime.flow.deps.log;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    runtime.flow.deps.log = (entry) => { flowLines.push(entry); };
    try {
      const read = await flagsOf(w, owner);
      expect(read.status).toBe(200);
      expect(read.retry).toBeUndefined();
      expect(read.answer).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      const lines = flowLines.filter((line) => line["event"] === "task_read.viewer_flag_unread");
      expect(lines.map((line) => line["flag"]).sort()).toEqual(["canAnswerQuestions", "canRetryFeedback"]);
      for (const line of lines) expect(line).toEqual({ companyId: FAKE_COMPANY, component: "task-flow", level: "warn", event: "task_read.viewer_flag_unread", flag: line["flag"], taskId: w.taskId, code: "RUNTIME_UNAVAILABLE" });
    } finally {
      warn.mockRestore();
      if (realLog === undefined) delete runtime.flow.deps.log; else runtime.flow.deps.log = realLog;
      access.ownerActing = real;
    }
  });
});

describe("the flags are optional in the contract (an older Code, an older client)", () => {
  it("the task read still reads without them, and a flag that is not a boolean is left out instead of failing the read", async () => {
    const w = await world();
    const owner = personaOf("owner");
    const response = await w.routes.route({ method: "GET", path: `/v1/dev/tasks/${w.taskId}`, headers: {}, body: "" }, w.caller(owner));
    const body = JSON.parse(response?.body ?? "{}") as { task: Record<string, unknown> };
    const schema = ROUTES.find((route) => route.id === "tasks.read")!.response!;
    expect(body.task.canRetryFeedback).toBe(true);
    const { canRetryFeedback: _retry, canAnswerQuestions: _answer, ...older } = body.task;
    void _retry; void _answer;
    const fromOlderCode = schema.parse({ task: older }) as { task: Record<string, unknown> };
    expect(fromOlderCode.task).not.toHaveProperty("canRetryFeedback");
    expect(fromOlderCode.task).not.toHaveProperty("canAnswerQuestions");
    const fromNewerCode = schema.parse({ task: { ...older, canRetryFeedback: "yes", canAnswerQuestions: 1 } }) as { task: Record<string, unknown> };
    expect(fromNewerCode.task.canRetryFeedback).toBeUndefined();
    expect(fromNewerCode.task.canAnswerQuestions).toBeUndefined();
  });
});
