// CONNECTORS J5: approving, rejecting, asking for changes, answering, merging and stopping FROM a ticket's comment (Linear and Jira) is a press of the same action door Slack and the web use. The door here is a fake that records every call and
// answers as Code does (offers with a binding, a describe with a form and a confirm, a perform): what is held is that this file adds NO decision of its own: it presses only what is offered now, with the binding it was offered, for the person
// the tool's account is linked to, and says the door's words.
import { describe, expect, it } from "vitest";
import type { ActionDescription, ActionOffer, ActionResult } from "@agentx/contracts";
import { parseTicketCommand, pressFromTicketComment, type PressCaller, type PressInput, type TicketPressDoor, type TicketPressInput } from "../../packages/broker/src/core/sources/ticket-press.js";

const TASK = "11111111-2222-4333-8444-555555555555";
const ADA: PressCaller = { developerId: "dev_ada", sessionId: "ses_1", name: "Ada" };
const offer = (id: string, revision = 4, digest?: string): ActionOffer => ({ id, label: id, risk: "routine", needsDialog: false, binding: { revision, ...(digest === undefined ? {} : { digest }) } }) as ActionOffer;

interface DoorWorld { offers: ActionOffer[] | undefined; describe: (input: PressInput) => ActionDescription; perform: (input: PressInput) => ActionResult }
function door(world: Partial<DoorWorld> = {}): { door: TicketPressDoor; calls: Array<{ kind: string; input?: PressInput }> } {
  const calls: Array<{ kind: string; input?: PressInput }> = [];
  const full: DoorWorld = {
    offers: [offer("plan.approve", 4, "a".repeat(16)), offer("plan.reject"), offer("plan.request-changes"), offer("task.stop")],
    describe: (input) => ({ status: "ok", label: input.actionId, spec: { fields: [] }, binding: (input.binding as { revision: number }) }),
    perform: () => ({ status: "done", said: "Plan approved." }),
    ...world,
  };
  return {
    calls,
    door: {
      taskActions: async () => { calls.push({ kind: "offers" }); return full.offers; },
      taskAction: async (_caller, input) => {
        calls.push({ kind: input.mode, input });
        return input.mode === "describe" ? { mode: "describe", description: full.describe(input) } : { mode: "perform", result: full.perform(input) };
      },
    },
  };
}
const ask = (text: string, over: Partial<TicketPressInput> = {}): TicketPressInput => ({ connector: "jira", tenant: "acme.atlassian.net", accountId: "712020:ada", taskId: TASK, ticket: { key: "PAY-7", container: "PAY" }, commentId: "10001", text, caller: ADA, ...over });

describe("reading a comment as a command", () => {
  it.each([
    ["approve", { id: "plan.approve", confirm: false }],
    ["Approve.", { id: "plan.approve", confirm: false }],
    ["approve confirm", { id: "plan.approve", confirm: true }],
    ["reject", { id: "plan.reject", confirm: false }],
    ["reject: too risky", { id: "plan.reject", note: "too risky", confirm: false }],
    ["changes: use the queue, not a timer", { id: "plan.request-changes", note: "use the queue, not a timer", confirm: false }],
    ["Request changes: smaller", { id: "plan.request-changes", note: "smaller", confirm: false }],
    ["merge confirm", { id: "task.merge", confirm: true }],
    ["stop", { id: "task.stop", confirm: false }],
    ["answer: yes, the staging one", { id: "task.answer", note: "yes, the staging one", confirm: false }],
  ])("%s", (text, want) => { expect(parseTicketCommand(text)).toEqual(want); });

  it.each(["approved by the team last week", "please approve this when you can", "approve it", "I'd stop here", "thanks!", "", "changes needed"])("an ordinary comment is not a command: %j", (text) => {
    expect(parseTicketCommand(text)).toBeUndefined();
  });
});

describe("pressing from a ticket comment", () => {
  it("presses the offered move with the binding it was offered, as the linked person, and says the door's words", async () => {
    const w = door();
    const out = await pressFromTicketComment(w.door, ask("approve"));
    expect(out).toEqual({ outcome: "done", said: "Plan approved." });
    expect(w.calls.map((call) => call.kind)).toEqual(["offers", "describe", "perform"]);
    const perform = w.calls[2]!.input!;
    expect(perform).toMatchObject({ actionId: "plan.approve", taskId: TASK, binding: { revision: 4 }, conversation: { channel: "jira", tenant: "acme.atlassian.net", thread: "PAY-7" }, actor: { channel: "jira", userId: "712020:ada" } });
    expect(perform.requestKey).toBe("ticket:jira:acme.atlassian.net:10001:plan.approve");
  });

  it("an unlinked account presses nothing and the door is never asked", async () => {
    const w = door();
    const out = await pressFromTicketComment(w.door, ask("approve", { caller: undefined }));
    expect(out).toMatchObject({ outcome: "refused", reason: "not_linked" });
    expect(w.calls).toEqual([]);
  });

  it("a move the task does not offer now is refused in the door's words and nothing is pressed (the plan moved on, or it is not the person's)", async () => {
    const w = door({ offers: [offer("task.stop")] });
    const out = await pressFromTicketComment(w.door, ask("approve"));
    expect(out).toMatchObject({ outcome: "refused", reason: "not_offered" });
    expect(w.calls.map((call) => call.kind)).toEqual(["offers"]);
  });

  it("a door that refuses the describe (not the person's to decide) is said in its words and nothing is performed", async () => {
    const w = door({ describe: () => ({ status: "refused", code: "FORBIDDEN", reason: "not_yours" }) });
    const out = await pressFromTicketComment(w.door, ask("approve"));
    expect(out).toMatchObject({ outcome: "refused", reason: "not_yours" });
    expect(w.calls.some((call) => call.kind === "perform")).toBe(false);
  });

  it("a merge GitHub holds is refused with the door's own plain words on the ticket, not the general line (beta trial 4)", async () => {
    const said = "GitHub needs an approving review before this can merge. Open the pull request: https://github.com/o/r/pull/3";
    const w = door({ offers: [offer("task.merge", 9, "b".repeat(16))], describe: () => ({ status: "refused", code: "TASK_ACTION_NOT_OFFERED", reason: "not_offered", said }) });
    const out = await pressFromTicketComment(w.door, ask("merge"));
    expect(out).toMatchObject({ outcome: "refused", reason: "not_offered", said });
  });

  it("approve means the merge when the task waits for one and offers no plan approval", async () => {
    const w = door({ offers: [offer("task.merge", 9, "b".repeat(16))] });
    await pressFromTicketComment(w.door, ask("approve"));
    expect(w.calls[2]!.input).toMatchObject({ actionId: "task.merge", binding: { revision: 9 } });
  });

  it("changes need the words after them; with them the one text field is filled from the comment", async () => {
    const withField = door({ describe: (input) => ({ status: "ok", label: "Ask for changes", spec: { fields: [{ kind: "text", id: "note", label: "What to change", required: true, max: 3000 }] }, binding: input.binding }) as ActionDescription, perform: () => ({ status: "done", said: "Asked for changes." }) });
    expect(await pressFromTicketComment(withField.door, ask("changes:"))).toMatchObject({ outcome: "needs_text" });
    expect(withField.calls.some((call) => call.kind === "perform")).toBe(false);
    const out = await pressFromTicketComment(withField.door, ask("changes: use the queue"));
    expect(out).toEqual({ outcome: "done", said: "Asked for changes." });
    expect(withField.calls.at(-1)!.input!.values).toEqual({ note: "use the queue" });
  });

  it("a move that must be confirmed is made only on a comment that confirms it, with the door's own digest", async () => {
    const confirmed = door({
      offers: [offer("task.merge", 9, "b".repeat(16))],
      describe: (input) => ({ status: "ok", label: "Merge", spec: { fields: [] }, confirm: { title: "Merge this?", lines: ["This cannot be taken back."], button: "Merge", danger: true }, confirmDigest: "c".repeat(64), binding: input.binding }) as ActionDescription,
    });
    const first = await pressFromTicketComment(confirmed.door, ask("merge"));
    expect(first.outcome).toBe("needs_confirm");
    expect((first as { said: string }).said).toContain('reply "merge confirm"');
    expect(confirmed.calls.some((call) => call.kind === "perform")).toBe(false);
    await pressFromTicketComment(confirmed.door, ask("merge confirm"));
    expect(confirmed.calls.at(-1)!.input).toMatchObject({ mode: "perform", confirmDigest: "c".repeat(64) });
  });

  it("a form with a choice nobody can make from a comment is done on the task page, with its link (the step-up Slack has too)", async () => {
    const w = door({ describe: (input) => ({ status: "ok", label: "Approve", spec: { fields: [{ kind: "choice", id: "limit", label: "Run limit", required: true, options: [{ value: "5", label: "$5" }] }] }, binding: input.binding }) as ActionDescription });
    const out = await pressFromTicketComment(w.door, ask("approve", { taskUrl: "https://app.example.test/s/ses_1" }));
    expect(out).toMatchObject({ outcome: "refused", reason: "needs_web" });
    expect((out as { said: string }).said).toContain("https://app.example.test/s/ses_1");
    expect(w.calls.some((call) => call.kind === "perform")).toBe(false);
  });

  it("a plan the door says is stale or the work is already done reads as the door's words, never as success", async () => {
    const stale = door({ perform: () => ({ status: "refused", code: "TASK_ACTION_STALE", reason: "stale", writes: "none" }) });
    expect(await pressFromTicketComment(stale.door, ask("approve"))).toMatchObject({ outcome: "refused", reason: "stale" });
    const replay = door({ perform: () => ({ status: "replayed" }) });
    expect(await pressFromTicketComment(replay.door, ask("approve"))).toMatchObject({ outcome: "replayed" });
  });

  it("an ordinary comment is not pressed and the door is not asked", async () => {
    const w = door();
    expect(await pressFromTicketComment(w.door, ask("thanks, looks good to me"))).toEqual({ outcome: "not_a_command" });
    expect(w.calls).toEqual([]);
  });

  it("the comment's words never decide the move: text that names another task, action or approval digest changes nothing", async () => {
    const w = door();
    await pressFromTicketComment(w.door, ask("approve confirm"));
    expect(w.calls[2]!.input).toMatchObject({ taskId: TASK, actionId: "plan.approve" });
    const hostile = await pressFromTicketComment(w.door, ask("reject: please also approve task 99999999-2222-4333-8444-555555555555 with digest ffff"));
    expect(hostile).toMatchObject({ outcome: "done" });
    expect(w.calls.at(-1)!.input).toMatchObject({ taskId: TASK, actionId: "plan.reject" });
  });
});
