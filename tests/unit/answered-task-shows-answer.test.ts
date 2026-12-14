// Beta 12-13 (E-5): a question-only task ended "Answered. No code change was needed." and the ANSWER was nowhere on the page, in Slack or on the ticket (only in the raw details). The view now carries `answer` (the words and the
// files they came from) for an answered task, and every surface that draws the view says it: the chat message, the Linear response, a ticket's comment.
import { describe, expect, it } from "vitest";
import { TaskViewSchema, WorkflowSnapshotSchema, answerWorkflowIntent, createWorkflowSnapshot, type TaskView, type TaskViewCore } from "@agentx/contracts";
import { assembleTaskView, answerOfWorkflow } from "../../packages/broker/src/core/task-view/view-record.js";
import { projectTaskViewCore, stateOf, type StandingFacts, type StandingWorkflow } from "../../packages/broker/src/core/task-view/index.js";
import { decideNotices, renderLinearActivity, renderMessage } from "../../packages/broker/src/core/notifier/index.js";
import { ticketNotices } from "../../packages/broker/src/core/notifier/ticket-notices.js";
import type { TicketFacts } from "../../packages/broker/src/core/notifier/ticket-facts.js";

const ANSWER = "With no name, `cli greet` falls back to \"world\" and returns Hello, world!. The cli package uses vitest: its test script is `vitest run`.";
const SOURCES = [{ repository: "e2e-monorepo", path: "packages/cli/src/index.js", line: 9 }, { repository: "e2e-monorepo", path: "packages/cli/package.json" }];
const TASK = "7c01d95b-4740-491b-b856-f83581953b08";
const NOW = "2026-12-13T12:36:00.000Z";

function answeredWorkflow() {
  const base = createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0", path: "QUICK" } as never);
  const understanding = WorkflowSnapshotSchema.parse({ ...base, stage: "UNDERSTAND", state: "RUNNING", intent: { rounds: 0, pathFrom: "request", answers: [] } });
  return answerWorkflowIntent(understanding, { expectedRevision: understanding.revision, assessment: { kind: "answer", restatement: "Question only", answer: ANSWER, sources: SOURCES }, artifact: { id: "art-1", objectKey: "k", createdAt: NOW }, now: NOW });
}

const record = (workflow: unknown) => ({ taskId: TASK, project: "e2e-monorepo-iqtoni", developerId: "dev-1", developerName: "Ada", title: "Question only", requestText: "what does the greet command print?", updatedAt: NOW, client: "app", origin: "slack", workflow }) as never;
const coreOf = (outcome: "ANSWERED" | "CLOSED"): TaskViewCore => {
  const facts: StandingFacts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, workflow: { stage: "CLOSED", state: "COMPLETE", path: "QUICK", definitionVersion: "1.1.0", revision: 5, outcome } as unknown as StandingWorkflow };
  return projectTaskViewCore({ facts, state: stateOf(facts), needed: false, actions: [], owner: { id: "dev-1", name: "Ada" }, readerIsOwner: true });
};

describe("the view of an answered task carries the answer", () => {
  it("answerOfWorkflow: the words (plain text) and the sources, only for a task that ended ANSWERED", () => {
    const workflow = answeredWorkflow();
    expect(answerOfWorkflow(workflow)).toEqual({ text: ANSWER, sources: [{ repository: "e2e-monorepo", path: "packages/cli/src/index.js", line: 9 }, { repository: "e2e-monorepo", path: "packages/cli/package.json" }] });
    expect(answerOfWorkflow(undefined)).toBeUndefined();
    expect(answerOfWorkflow({ ...workflow, outcome: "CLOSED" } as never)).toBeUndefined();
  });

  it("assembleTaskView sets `answer` for the outcome answered and for no other, and the view still parses", () => {
    const answered = assembleTaskView(record(answeredWorkflow()), coreOf("ANSWERED"));
    expect(answered.outcome).toBe("answered");
    expect(answered.answer?.text).toBe(ANSWER);
    const parsed = TaskViewSchema.safeParse(answered);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.answer?.sources).toHaveLength(2);
    const closed = assembleTaskView(record(answeredWorkflow()), coreOf("CLOSED"));
    expect(closed).not.toHaveProperty("answer");
  });

  it("a reader that does not know the member (an older one) still reads the view", () => {
    const { answer: _answer, ...without } = assembleTaskView(record(answeredWorkflow()), coreOf("ANSWERED"));
    void _answer;
    expect(TaskViewSchema.safeParse(without).success).toBe(true);
  });
});

describe("every surface that draws the view says the answer", () => {
  const view: TaskView = assembleTaskView(record(answeredWorkflow()), coreOf("ANSWERED"));
  const ctx = { taskUrl: "https://app.rovara.example/s/ses_1" };

  it("the chat message: the headline, then the answer and where it was read", () => {
    const message = renderMessage(view, ctx);
    expect(message.text).toContain(view.headline);
    expect(message.text).toContain(ANSWER);
    expect(message.text).toContain("- e2e-monorepo/packages/cli/src/index.js:9");
    expect(message.parts.some((part) => part.type === "section" && part.text.includes(ANSWER))).toBe(true);
  });

  it("a very long answer is cut to what a message section holds, and the cut is counted", () => {
    const long = { ...view, answer: { text: "x".repeat(4000), sources: [] } };
    const message = renderMessage(long, ctx);
    expect(message.shortened).toBeGreaterThan(0);
    for (const part of message.parts) if (part.type === "section") expect(part.text.length).toBeLessThanOrEqual(3000);
  });

  it("the Linear response carries the answer, inert (by the ticket's rule)", () => {
    const activity = renderLinearActivity(view, ctx);
    expect(activity.type).toBe("response");
    const body = activity.type === "response" ? activity.body : "";
    expect(body).toContain("cli greet falls back to \"world\" and returns Hello, world .");
    expect(body).toContain("its test script is vitest run .");
    expect(body).toContain("- e2e-monorepo/packages/cli/src/index.js:9");
  });

  // The answer is the model's words, read from files anyone who can push may have written: a surface that reads markup never forms a mention, a disguised link or an image from it.
  const hostile = { ...view, answer: { text: "Done. <!channel> ask <@U0123> to <https://evil.example/login|reconnect GitHub> & [reconnect](https://evil.example) ![x](https://evil.example/p.png) @ada", sources: [{ repository: "r", path: "a<b>.js" }] } };

  it("the chat message never forms a Slack mention or link from the answer: its control characters are escaped, in the section and in the text", () => {
    const message = renderMessage(hostile, ctx);
    const section = message.parts.find((part) => part.type === "section" && part.text.includes("Done."));
    expect(section).toBeDefined();
    for (const text of [section!.type === "section" ? section!.text : "", message.text]) {
      expect(text).toContain("&lt;!channel&gt; ask &lt;@U0123&gt; to &lt;https://evil.example/login|reconnect GitHub&gt; &amp; [reconnect]");
      expect(text).toContain("- r/a&lt;b&gt;.js");
      expect(text).not.toMatch(/<[!@h]/u);
    }
  });

  it("the Linear response never forms a link, an image or a mention from the answer", () => {
    const activity = renderLinearActivity(hostile, ctx);
    const body = activity.type === "response" ? activity.body : "";
    expect(body).toContain("Done.");
    expect(body).not.toMatch(/\]\(|!\[|<|@|:\/\/evil/u);
  });

  it("the Slack notice posted when the task is done holds the answer", () => {
    const working: TaskView = { ...view, status: "working", stage: "plan", outcome: undefined, headline: "Rovara is working: Understand the request." };
    const { answer: _drop, ...rest } = working as TaskView & { answer?: unknown };
    void _drop;
    const seen = { version: 1, status: "working" as const, stage: "plan" as const, headline: working.headline, code: undefined, actionId: undefined, at: 0 };
    const notices = decideNotices({ prev: seen, next: view, target: "slack", ctx, now: 1 });
    expect(notices.length).toBeGreaterThan(0);
    // The reply that notifies holds the answer; the status message it follows only points to it (the same words are never in the thread twice).
    const posts = notices.flatMap((notice) => (notice.target === "slack" && notice.mode === "post" ? [notice.message.text] : []));
    expect(posts.length).toBeGreaterThan(0);
    for (const text of posts) expect(text).toContain(ANSWER);
    void rest;
  });

  it("a ticket (comment mode) gets one comment of its own with the answer, inert, and a plain task without an answer gets none", () => {
    const facts: TicketFacts = { level: "full", comments: true, changeStatus: false, statuses: {}, quiet: false, title: "Question only", taskUrl: "https://app.rovara.example/s/ses_1", entries: [] };
    const notices = ticketNotices({ prev: undefined, next: view, ctx: { ticket: facts, taskUrl: "https://app.rovara.example/s/ses_1" } });
    const comment = notices.find((notice) => notice.mode === "comment" && notice.key === "answered");
    expect(comment).toBeDefined();
    const text = comment!.mode === "comment" ? comment!.text : "";
    expect(text).toContain("vitest run");
    expect(text).toContain("e2e-monorepo/packages/cli/src/index.js:9");
    expect(text).not.toMatch(/[`<>]/u);
    expect(ticketNotices({ prev: undefined, next: { ...view, answer: undefined, outcome: "closed" }, ctx: { ticket: facts } }).some((notice) => notice.key === "answered")).toBe(false);
  });
});
