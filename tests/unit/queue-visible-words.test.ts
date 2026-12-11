// A queued task says why it waits and what to do, in ONE set of words (`queuedWords` in contracts/task-words.ts): every variant of the sentence, the line of its status, and the Slack and ticket forms built from it.
import { describe, expect, it } from "vitest";
import {
  DeveloperTaskListQueueSchema, QUEUE_REASONS, QUEUED_PLAIN_WORDS, queuedDetailWords, queuedNext, queuedOthersWords, queuedStatusReason, queuedWords, taskStatusText,
} from "@agentx/contracts";
import {
  SLACK_QUEUED_HOLDERS_MAX, SLACK_QUEUED_HOLDERS_TEXT, WORKFLOW_QUEUED_NOTICE, queuedHolderBlocks, startWorkflowThroughBroker, workflowChoiceAnsweredMessage, workflowChosenNotice, workflowStartedMessage, workflowStartedNotice,
  type SlackQueuedNotice, type SlackWorkflowStartInput,
} from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { queuedNoticeOf } from "../../packages/broker/src/aws/slack-core-start.js";
import { TICKET_QUEUED_WORDS, isTicketQueuedWords } from "../../packages/broker/src/core/ticket-updates/queue-words.js";
import { waitingWords } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { stateOf } from "../../packages/broker/src/core/task-view/index.js";

describe("the sentence of every cause, for the person whose line it is", () => {
  it("says all their tasks wait on them, and what to do", () => {
    expect(queuedWords(2, { reason: "all_need_you", open: 20 })).toBe("Queued (2nd in line). Your 20 open tasks are all waiting on you. Approve, merge or close one and this starts.");
    expect(queuedWords(1, { reason: "all_need_you", open: 1 })).toBe("Queued (1st in line). Your open task is waiting on you. Approve, merge or close it and this starts.");
  });

  it("says some of their tasks are running, and counts those that wait on them", () => {
    expect(queuedWords(2, { reason: "some_running", running: 20, needYou: 0 })).toBe("Queued (2nd in line). Starts when one of your 20 running tasks finishes.");
    expect(queuedWords(3, { reason: "some_running", running: 1, needYou: 0 })).toBe("Queued (3rd in line). Starts when your running task finishes.");
    expect(queuedWords(2, { reason: "some_running", running: 5, needYou: 15 })).toBe("Queued (2nd in line). Starts when one of your 5 running tasks finishes, or when you approve, merge or close one of the 15 waiting on you.");
    expect(queuedWords(2, { reason: "some_running", running: 5, needYou: 1 })).toBe("Queued (2nd in line). Starts when one of your 5 running tasks finishes, or when you approve, merge or close the one waiting on you.");
  });

  it("says the company limit when the company is full, and that an admin can raise it in Settings", () => {
    expect(queuedWords(1, { reason: "company_full", companyLimit: 50 })).toBe("Queued (1st in line). Your company has reached its limit of 50 open tasks; an admin can raise it in Settings.");
    expect(queuedWords(1, { reason: "company_full", companyLimit: 1 })).toBe("Queued (1st in line). Your company has reached its limit of 1 open task; an admin can raise it in Settings.");
    expect(queuedWords(1, { reason: "company_full" })).toBe("Queued (1st in line). Your company has reached its limit of open tasks; an admin can raise it in Settings.");
  });

  it("says only that it starts when a place frees up when the cause is not known", () => {
    expect(queuedWords(4, { reason: "waiting" })).toBe("Queued (4th in line). Starts as soon as a place frees up.");
    expect(waitingWords(2)).toBe("Queued (2nd in line). Starts as soon as a place frees up.");
    expect(QUEUED_PLAIN_WORDS).toBe("Queued. Starts as soon as a place frees up.");
  });

  it("never says the old sentence anywhere", () => {
    for (const reason of QUEUE_REASONS) {
      for (const text of [queuedWords(2, { reason, open: 3, running: 2, needYou: 1, companyLimit: 9 }), queuedWords(2, { reason }, true), queuedStatusReason(2, reason), queuedNext(reason), queuedDetailWords({ reason })]) {
        expect(text).not.toContain("starts when one of your tasks finishes");
        expect(text).not.toContain("Waiting for a free run slot");
      }
    }
  });
});

describe("the same cause, for a reader who is not the owner", () => {
  it("says the cause and nothing of the owner's own tasks", () => {
    expect(queuedWords(2, { reason: "all_need_you", open: 20 }, true)).toBe("Queued (2nd in line). The task owner's open tasks are all waiting on them.");
    expect(queuedWords(2, { reason: "some_running", running: 3, needYou: 2 }, true)).toBe("Queued (2nd in line). Waiting for one of the task owner's running tasks to finish.");
    expect(queuedWords(2, { reason: "company_full", companyLimit: 50 }, true)).toBe("Queued (2nd in line). The company has reached its limit of open tasks; an admin can raise it in Settings.");
    expect(queuedWords(2, { reason: "waiting" }, true)).toBe("Queued (2nd in line). Waiting for a place to free up for the task owner.");
    for (const reason of QUEUE_REASONS) expect(queuedOthersWords(reason)).not.toMatch(/\b[Yy]our\b/u);
  });
});

describe("the status line of a queued task", () => {
  it("carries the place in line and the cause, for any reader, and the next step for the owner", () => {
    const status = (reason?: (typeof QUEUE_REASONS)[number]) => stateOf({ workflow: undefined, closed: false, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false, queued: { position: 2, ...(reason === undefined ? {} : { reason }) } }).status;
    expect(taskStatusText(status("all_need_you"))).toBe("Queued: 2nd in line. All the open tasks of the owner are waiting on a person");
    expect(status("all_need_you").next).toBe("Approve, merge or close one of your open tasks and this starts. You can also cancel it.");
    expect(taskStatusText(status("some_running"))).toBe("Queued: 2nd in line. Starts when one of the owner's running tasks finishes");
    expect(status("some_running").next).toContain("Nothing to do");
    expect(taskStatusText(status("company_full"))).toContain("an admin can raise it in Settings");
    expect(status("company_full").next).toContain("an admin can raise it in Settings");
    expect(taskStatusText(status())).toBe("Queued: 2nd in line. Starts when a place frees up");
    expect(status("all_need_you").nextOthers).toBe("Waiting for a place to free up for the task owner.");
  });
});

const NOTICE: SlackQueuedNotice = {
  position: 2, reason: "all_need_you", words: queuedWords(2, { reason: "all_need_you", open: 7 }),
  holders: Array.from({ length: 7 }, (_, n) => ({ taskId: `task-${String(n)}`, title: `Task <@U1> *${String(n)}* & more`, needsPerson: true, url: `https://app.example.test/app/sessions/ses_${String(n)}` })),
};

describe("what a Slack thread is told when its task waits", () => {
  it("says the cause and what to do, in the start notice, the chosen notice and the answered question", () => {
    expect(workflowStartedNotice("QUICK", NOTICE)).toBe(NOTICE.words);
    expect(workflowChosenNotice("U1", "FULL", NOTICE)).toBe(`<@U1> chose Full. ${NOTICE.words}`);
    expect(workflowChoiceAnsweredMessage("U1", "QUICK", undefined, undefined, NOTICE).text).toContain(NOTICE.words);
    expect(workflowStartedNotice("QUICK", true)).toBe(WORKFLOW_QUEUED_NOTICE);
    expect(WORKFLOW_QUEUED_NOTICE).toBe(QUEUED_PLAIN_WORDS);
    expect(workflowStartedNotice("QUICK")).not.toContain("Queued");
  });

  it("lists up to five tasks that wait on the person, each with an Open link, and says how many more", () => {
    const blocks = queuedHolderBlocks(NOTICE);
    expect(blocks).toHaveLength(1);
    const text = ((blocks[0] as { text: { text: string } }).text).text;
    const lines = text.split("\n");
    expect(lines[0]).toBe("Waiting on you:");
    expect(lines.filter((line) => line.startsWith("•"))).toHaveLength(SLACK_QUEUED_HOLDERS_MAX);
    expect(lines[1]).toBe("• Task &lt;@U1&gt; 0 &amp; more  <https://app.example.test/app/sessions/ses_0|Open>");
    expect(lines.at(-1)).toBe("and 2 more");
    // No title can start a mention, a link or markup.
    expect(text).not.toContain("<@U1>");
    expect(text).not.toContain("*");
  });

  it("lists only the tasks that wait on the person, and nothing when none does", () => {
    const some: SlackQueuedNotice = { ...NOTICE, reason: "some_running", holders: [{ taskId: "r", title: "running one", needsPerson: false }, { taskId: "w", title: "waiting one", needsPerson: true }] };
    const text = ((queuedHolderBlocks(some)[0] as { text: { text: string } }).text).text;
    expect(text).toBe("Waiting on you:\n• waiting one");
    expect(queuedHolderBlocks({ ...some, holders: [{ taskId: "r", title: "running one", needsPerson: false }] })).toEqual([]);
  });

  it("posts the words alone in the thread, and keeps the list of the person's own tasks apart, for them alone", () => {
    expect(workflowStartedMessage("QUICK", { ...NOTICE, holders: [] })).toEqual({ text: NOTICE.words });
    expect(workflowStartedMessage("QUICK", true)).toEqual({ text: WORKFLOW_QUEUED_NOTICE });
    expect(workflowStartedMessage("QUICK")).toEqual({ text: workflowStartedNotice("QUICK") });
    const told = workflowStartedMessage("FULL", NOTICE);
    // What the thread (the whole channel) is told: the sentence, no title, id or link of the person's own tasks.
    expect(told.text).toBe(NOTICE.words);
    expect(told).not.toHaveProperty("blocks");
    // The list goes to the person who started the task alone (slack-ingress `postStarted`, chat.postEphemeral).
    expect(told.holders?.text).toBe(SLACK_QUEUED_HOLDERS_TEXT);
    expect(told.holders?.blocks).toEqual(queuedHolderBlocks(NOTICE));
  });

  it("never puts the person's own tasks on the answered question, which stays in the channel", () => {
    const answered = workflowChoiceAnsweredMessage("U1", "QUICK", undefined, undefined, NOTICE);
    const shown = JSON.stringify(answered);
    expect(answered.text).toContain(NOTICE.words);
    for (const holder of NOTICE.holders) {
      expect(shown).not.toContain(holder.taskId);
      expect(shown).not.toContain(holder.url!);
    }
    expect(shown).not.toContain("Waiting on you");
  });

  it("offers no close button: the only action beside a holder is its Open link", () => {
    const told = workflowStartedMessage("FULL", NOTICE);
    expect(JSON.stringify(told.holders?.blocks)).not.toMatch(/"type":"button"|accessory|action_id/u);
  });
});

describe("what the thread reads of the broker's answer", () => {
  const INPUT: SlackWorkflowStartInput = { thread: { teamId: "T1", channelId: "C1", threadTs: "1.1" }, userId: "U1", instructions: "fix it", workflowPath: "QUICK", requestId: "11111111-1111-4111-8111-111111111111" };
  const reply = (body: unknown) => async () => ({ statusCode: 201, body: JSON.stringify(body) });

  it("reads the cause and holders of a queued answer, and only a well-formed one", async () => {
    expect(await startWorkflowThroughBroker(reply({ taskId: "t", queued: true, queue: NOTICE }), INPUT)).toEqual({ queued: true, queue: NOTICE });
    expect(await startWorkflowThroughBroker(reply({ taskId: "t", queued: true }), INPUT)).toEqual({ queued: true });
    expect(await startWorkflowThroughBroker(reply({ taskId: "t", queued: true, queue: { ...NOTICE, reason: "made up" } }), INPUT)).toEqual({ queued: true });
    // A queue block on a task that started is never believed.
    expect(await startWorkflowThroughBroker(reply({ taskId: "t", queue: NOTICE }), INPUT)).toEqual({ queued: false });
  });

  it("builds the notice from the core's start answer, with a link to each holder's page only where the install has a web address", () => {
    const answer = { queued: true, position: 2, words: NOTICE.words, reason: "all_need_you", holding: [{ taskId: "11111111-1111-4111-8111-111111111111", title: "stuck", needsPerson: true }] };
    const linked = queuedNoticeOf(answer, "https://app.example.test");
    expect(linked?.holders[0]?.url).toMatch(/^https:\/\/app\.example\.test\/app\/sessions\/ses_[0-9a-f]{20}$/u);
    expect(queuedNoticeOf(answer, undefined)?.holders[0]).toEqual({ taskId: "11111111-1111-4111-8111-111111111111", title: "stuck", needsPerson: true });
    // An answer with no cause (an older core) says only that it waits.
    expect(queuedNoticeOf({ queued: true, position: 2, words: "Waiting for a free run slot (2nd in line). Starts automatically." }, undefined)).toBeUndefined();
    expect(queuedNoticeOf(undefined, undefined)).toBeUndefined();
  });
});

describe("what a ticket is told when its task waits", () => {
  it("knows the plain sentence and every 'Queued (Nth in line). ...' sentence, and nothing else", () => {
    expect(TICKET_QUEUED_WORDS).toBe(QUEUED_PLAIN_WORDS);
    expect(isTicketQueuedWords(TICKET_QUEUED_WORDS)).toBe(true);
    for (const why of [{ reason: "all_need_you" as const, open: 20 }, { reason: "some_running" as const, running: 2, needYou: 1 }, { reason: "company_full" as const, companyLimit: 5 }, { reason: "waiting" as const }]) {
      expect(isTicketQueuedWords(queuedWords(2, why))).toBe(true);
    }
    expect(isTicketQueuedWords("Rovara started work from the ticket.")).toBe(false);
    expect(isTicketQueuedWords("Queued tomorrow")).toBe(false);
    expect(isTicketQueuedWords(undefined)).toBe(false);
  });
});

describe("the list row's queue block", () => {
  it("holds a place, a cause, the sentence and at most 20 holders", () => {
    const block = { position: 2, reason: "all_need_you", words: NOTICE.words, holders: [{ taskId: "a", title: "one", needsPerson: true }] };
    expect(DeveloperTaskListQueueSchema.parse(block)).toEqual(block);
    expect(DeveloperTaskListQueueSchema.safeParse({ ...block, reason: "elsewhere" }).success).toBe(false);
    expect(DeveloperTaskListQueueSchema.safeParse({ ...block, holders: Array.from({ length: 21 }, (_, n) => ({ taskId: `t${String(n)}`, title: "x", needsPerson: false })) }).success).toBe(false);
    expect(DeveloperTaskListQueueSchema.safeParse({ ...block, extra: 1 }).success).toBe(false);
  });
});

describe("the sentences fit the readers that cap them", () => {
  // Cloud's reader cuts a sentence at 200 characters and the schemas above hold the same cap: the longest sentence of every cause, with large counts and a far place in line, stays inside it.
  const WHYS = [
    { reason: "all_need_you" as const, open: 999999 }, { reason: "all_need_you" as const, open: 1 },
    { reason: "some_running" as const, running: 999999, needYou: 999999 }, { reason: "some_running" as const, running: 1, needYou: 1 }, { reason: "some_running" as const, running: 2, needYou: 0 },
    { reason: "company_full" as const, companyLimit: 999999 }, { reason: "company_full" as const }, { reason: "waiting" as const },
  ];
  it("keeps every sentence, for the owner and for others, at 200 characters or fewer", () => {
    for (const why of WHYS) for (const position of [1, 2, 3, 11, 22, 101, 99999]) {
      expect(queuedWords(position, why).length).toBeLessThanOrEqual(200);
      expect(queuedWords(position, why, true).length).toBeLessThanOrEqual(200);
    }
    expect(QUEUED_PLAIN_WORDS.length).toBeLessThanOrEqual(200);
  });
});
