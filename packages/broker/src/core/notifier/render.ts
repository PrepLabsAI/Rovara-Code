// ONE-PLAN 1210 (PLAN.md 5.6, 7.9 and Appendix C.7): what a task view looks like as a message. ONE render for every chat surface (Slack and any adapter that takes the channel contract's neutral parts), one for Linear's
// agent activities, and one status line for the web notice. A renderer chooses layout and length, NEVER the status word, the headline, the reason or the action: those come from the view (P1), and the words from
// `words.ts`.
//
// The action never dies with its decoration (P2): every text is shortened to fit, never dropped, and the buttons are built from the view's action and its secondary actions whatever else is long or missing. An action
// the reader may not take is said in words with its reason (it is not a dead button); an action a chat cannot press (adding a secret, reconnecting GitHub) is a link to the task page, and with no page address the words say
// where to go. Every shortening of a text is counted in `shortened`, so a surface can report a drop (it does not hide one).
import { proofLineForChannels as proofWordsOf, TASK_ACTION_IDS, taskActionButtonId, type MessageAction, type MessagePart, type TaskActionId, type TaskView, type TaskViewAction, type TaskViewStatus } from "@agentx/contracts";
import { inertTicketLine } from "../ticket-updates/text.js";
import { approveOnPageWords } from "./plan-note-words.js";
import type { TicketFacts } from "./ticket-facts.js";
import type { WebNote } from "./web-people.js";
import { STAGE_LABEL, STAGE_ORDER, actionWords, stageActionOf, statusWordOf, stopRefWords } from "./words.js";

const TEXT_MAX = 1_500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isTaskActionId = (id: string): id is TaskActionId => (TASK_ACTION_IDS as readonly string[]).includes(id);

export interface RenderContext {
  /** The task's page, a plain https address, when the install has one. */
  taskUrl?: string | undefined;
  /** Where an action a chat cannot press goes on the page ("the exact spot"). Absent or undefined: the task page. */
  pageLinkFor?: ((action: TaskViewAction) => string | undefined) | undefined;
  /** A chat mention of the person the gate belongs to (Slack: `<@U123>`), put in front of a Needs you message so the thread notifies them. */
  mention?: string | undefined;
  /**
   * One sentence for a move a chat cannot take because it needs a reason typed on the page ("Approve anyway" past the plan check, "Release the hold" on a login-bypass hold): the notifier fills it where the task is in one of those
   * states (`NotifierPorts.pageWords`), and the message adds it with the task's link. Absent: nothing to add.
   */
  pageWords?: string | undefined;
  /** Where the plan (or the requirements, or the design) the task waits on can be read: the Slack Canvas made for it, or its page. Said only while the view carries the plan card. */
  documentUrl?: string | undefined;
  /**
   * The message is the status line the loud reply of the same change follows. Everything a person reads or presses is on that reply (the headline, the questions, the plan's link, the buttons, the one mention), so this one says only the
   * status word and where to look, with the steps: the same words are never in the thread twice for one change (beta 2026-12-14: every "Needs you" was posted twice, one plain and one with the mention).
   */
  actionsBelow?: true | undefined;
  /** The questions Rovara asked (Understand), for a chat message while the task waits for answers: said in the thread so the numbered-answer form can be used. Read by the host from the task's record, never from the view. */
  questions?: readonly QuestionLine[] | undefined;
  /** The overrides told in this task (a plan approved anyway, a hold released): one line each, said once to the chat. */
  overrides?: Array<{ id: string; line: string }> | undefined;
  /** The notes kept on the task for a person on the web (an admin's reminder, an admin's stop): told once each. */
  notes?: WebNote[] | undefined;
  /** A ticket's own facts (the Linear sink's comment mode): the level, the task log, the stop the workflow is blocked on. */
  ticket?: TicketFacts | undefined;
}

/** One question Rovara asked: its text, its options (the lettered answers a reply may pick) and the one it recommends. */
export interface QuestionLine { text: string; options?: ReadonlyArray<{ id: string; label: string }> | undefined; recommended?: string | undefined }

export interface RenderedMessage {
  /** The plain form: the notification and what an adapter shows where it cannot show parts. */
  text: string;
  parts: MessagePart[];
  /** What was said, for a test or a log: the status word, the headline, and the id of the primary action (if any). Never a second source of them. */
  status: string;
  headline: string;
  actionId: string | undefined;
  /** How many texts were cut to fit. A surface that must never drop reports this. */
  shortened: number;
}

type Counter = { cut: number };
const fit = (text: string, counter: Counter, max = TEXT_MAX): string => {
  const chars = [...text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? "\n" : ""))];
  if (chars.length <= max) return chars.join("");
  counter.cut += 1;
  return `${chars.slice(0, max - 1).join("")}…`;
};
const https = (url: string | undefined): string | undefined => (url !== undefined && /^https:\/\/[^\s<>|]{1,2000}$/u.test(url) ? url : undefined);
const usd = (value: number): string => `$${value >= 10 ? value.toFixed(0) : value.toFixed(2).replace(/\.?0+$/u, "")}`;

/** The step list: ✓ for what is past, ● for where the task is (✕ when it stopped there), ○ for what is ahead. A done task shows all four passed. */
export function stageLine(view: Pick<TaskView, "stage" | "status">): string {
  const at = view.stage === "done" ? STAGE_ORDER.length : STAGE_ORDER.indexOf(view.stage);
  return STAGE_ORDER.map((stage, index) => `${index < at ? "✓" : index === at ? (view.status === "stopped" ? "✕" : "●") : "○"} ${STAGE_LABEL[stage]}`).join("   ");
}

/**
 * The proof, from the task's proof record in the ONE set of words (contracts `proofLineForChannels`): the level (Proven, Partly proven, Not proven, Couldn't check) and how it was proven ("Proven: test"). Said only once the task is at or
 * past Proof. The same level words the task page and the pull request say (but never a check or file name: a channel is read by everyone), so "checks passed" can never stand beside "Not proven".
 */
export function proofLine(view: Pick<TaskView, "proof" | "stage" | "status">): string | undefined {
  if (view.stage === "plan" || view.stage === "build") return undefined;
  return proofWordsOf(view.proof);
}

/**
 * "$0.62 of $5": the money line of a task. It is NOT drawn in a chat message or a Linear activity (UX lane I, owner 2026-12-11): a channel and a ticket are read by everyone in them, so dollar figures stay on the task page
 * (and in the approver's own private form). Kept as the one function that words it, for the surfaces that are private to one person.
 */
export function costLine(view: Pick<TaskView, "cost">): string | undefined {
  return view.cost === undefined ? undefined : `${usd(view.cost.spentUsd)} of ${usd(view.cost.limitUsd)}`;
}

const prLine = (view: Pick<TaskView, "prs">): string | undefined => {
  if (view.prs.length === 0) return undefined;
  return view.prs.map((pr) => `#${String(pr.number)} ${pr.state}${pr.checks === "none" ? "" : ` · CI ${pr.checks === "pass" ? "green" : pr.checks === "fail" ? "failing" : "running"}`}`).join(" | ");
};

/**
 * The first line of a message about a task: "<status>: <what happened>". A stopped task says its TYPED stop (the words table, the same cause `stopSentence` says in every chat), once: never the view's headline as well. The headline of a
 * stopped view is "Stopped." and the cause, clipped to its own length, so "<status>: <headline>" said "Stopped: Stopped. A call on …" and the detail line then said the whole cause again (beta 2026-12-16). The status word is the view's own, once.
 */
function leadOf(view: TaskView, status: string, counter: Counter): string {
  return `${status}: ${fit(view.status === "stopped" && view.stop !== undefined ? view.stop.cause : view.headline, counter)}`;
}

/** The sentence under the lead of a stopped task: the tries and the incident ref support looks up. The cause itself is the lead's, never repeated here. */
function stopDetail(view: TaskView): string | undefined {
  const { stop } = view;
  if (stop === undefined) return undefined;
  const parts = [stop.attempts !== undefined && stop.attempts > 1 ? `Tried ${String(stop.attempts)} times.` : undefined, stopRefWords(stop)];
  const text = parts.filter((p): p is string => p !== undefined).join(" ");
  return text === "" ? undefined : text;
}

/**
 * Whether a merge may be pressed from a chat or a ticket: only a fully proven pull request (the merge ask table, `view.mergeAsk`). Anything else, and a view that does not say, opens the task, where the proof and the required accept tick are.
 */
const mergeInOnePress = (view: TaskView): boolean => view.mergeAsk?.oneTap === true;
/**
 * While the code host's own rules hold a pull request the headline says why; where to go is the pull request itself, named on its own line (Slack, Linear): the open pull request's address, when it is a plain https link. Undefined otherwise.
 */
function hostHeldLine(view: TaskView): string | undefined {
  if (view.mergeAsk?.state !== "host_blocked") return undefined;
  const url = https((view.prs.find((pr) => pr.state === "open") ?? view.prs[0])?.url);
  return url === undefined ? undefined : `Open the pull request: ${url}`;
}
/** That line as lines to add to a message (none when there is none). */
const hostHeldLines = (view: TaskView): string[] => [hostHeldLine(view)].filter((line): line is string => line !== undefined);
/** The code host's own rules hold the pull request: the headline already says why (the same words as the task page), so the Merge is neither a button nor a second "Merge: ..." line. */
const heldMerge = (view: TaskView, action: TaskViewAction): boolean => action.id === "task.merge" && view.mergeAsk?.state === "host_blocked";

/** The words of an action's link button: a merge that opens the task for its review says so ("Review and merge"), never "Merge". */
const linkLabelOf = (view: TaskView, action: TaskViewAction): string => (action.id === "task.merge" && !mergeInOnePress(view) ? view.mergeAsk?.openLabel ?? "Review and merge" : action.label);

/**
 * Whether a plan's Approve is decided on the Rovara page rather than by a button (the old card never offered one): a high risk plan (it asks for a line on why), a plan that leaves parts of the request out (it asks for an
 * acceptance), one that raises the run limit, or a card that could not be read. The press the button would send has none of those inputs, so the door would refuse it. The card carries the door's own list of inputs.
 */
const approveNeedsPage = (view: TaskView, action: TaskViewAction): boolean => {
  if (action.id === "task.merge") return !mergeInOnePress(view);
  if (action.id !== "plan.approve") return false;
  const card = view.card;
  return card === undefined || card.risk.word === "High" || (card.notInPlan?.length ?? 0) > 0 || (card.approval.fields ?? []).some((field) => field.required);
};

/**
 * One chat button for an action, or undefined when it is not one a chat presses (then `actionPart` carries it as a link or words). The value is what the door judges the press against: the task and the offer's own binding (its revision and
 * digest, the registry's, as the offer was shown), never the view's version: a button without the binding would be refused as stale at every press. `n` asks the surface to show the form or the confirm first.
 */
function pressButton(view: TaskView, action: TaskViewAction, primary: boolean): MessageAction | undefined {
  const { binding } = action;
  if (!action.allowed || !isTaskActionId(action.id) || !UUID.test(view.id) || binding === undefined || approveNeedsPage(view, action)) return undefined;
  const value = JSON.stringify({ t: view.id, r: binding.revision, ...(binding.digest === undefined ? {} : { d: binding.digest }), ...(action.needsDialog === true || action.confirm !== undefined ? { n: 1 } : {}) });
  const danger = action.id === "task.close" || action.id === "task.stop";
  return { type: "button", actionId: taskActionButtonId(action.id), value, label: action.label.slice(0, 75), ...(danger ? { style: "danger" as const } : primary ? { style: "primary" as const } : {}) };
}

type ActionPart = { button?: MessageAction; words?: string };
/** An action as a button, a link to the page, or (no way to press it here) words that say where to go. Never nothing. */
function actionPart(view: TaskView, action: TaskViewAction, primary: boolean, ctx: RenderContext, counter: Counter): ActionPart {
  if (!action.allowed) return { words: fit(actionWords(action), counter, 300) };
  const button = pressButton(view, action, primary);
  if (button !== undefined) return { button };
  const url = https(ctx.pageLinkFor?.(action)) ?? https(ctx.taskUrl);
  return url === undefined ? { words: fit(actionWords(action), counter, 300) } : { button: { type: "link", label: linkLabelOf(view, action).slice(0, 75), url, actionId: "rovara_open_task" } };
}

/** The buttons of a message and the words for the actions that cannot be one: the view's action and its secondary ones, then the task page's own link. */
function actionsOfMessage(view: TaskView, ctx: RenderContext, counter: Counter, page: string | undefined): { buttons: MessageAction[]; said: string[] } {
  const all = [view.action, ...view.secondary].filter((a): a is TaskViewAction => a !== undefined && !heldMerge(view, a));
  const buttons: MessageAction[] = [];
  const said: string[] = [];
  all.forEach((action, index) => {
    const part = actionPart(view, action, index === 0, ctx, counter);
    if (part.button !== undefined && !buttons.some((b) => b.type === "link" && part.button?.type === "link" && b.url === part.button.url)) buttons.push(part.button);
    if (part.words !== undefined) said.push(part.words);
  });
  if (page !== undefined && !buttons.some((b) => b.type === "link" && b.url === page)) buttons.push({ type: "link", label: "Open task", url: page, actionId: "rovara_open_task" });
  return { buttons, said };
}

/** The document's own label on a chat line: the requirements, the design, or the plan (RR1214-6: requirements were called "The plan"). */
const DOCUMENT_LINE_LABEL = { requirements: "The requirements", design: "The design", plan: "The plan" } as const;

/** "The plan: <link>" (the Slack Canvas made for it, or its page) while the view carries the plan card, labelled by what the card is (`The requirements:`, `The design:`, `The plan:`), and only for a plain https address. */
function documentLineOf(view: TaskView, ctx: RenderContext): string | undefined {
  const document = view.card === undefined ? undefined : https(ctx.documentUrl);
  return document === undefined || view.card === undefined ? undefined : `${DOCUMENT_LINE_LABEL[view.card.kind]}: ${document}`;
}

/** The one sentence for a move that needs the page ("Approve anyway", "Release the hold"), with the task's link. */
const pageNoteOf = (ctx: RenderContext, page: string | undefined, counter: Counter): string | undefined => (ctx.pageWords === undefined ? undefined : fit(`${ctx.pageWords}${page === undefined ? "" : ` ${page}`}`, counter, 400));

/** The most characters of an answer a chat section carries (a section holds at most 3000): a longer answer is cut with the page's link after it, and counted in `shortened`. */
const ANSWER_SECTION_MAX = 2_700;

/**
 * E-5: what a question-only task answered, as plain lines (the answer, then its sources as `repository/path:line`), for a chat message, a Linear response and a ticket's comment. Undefined unless the view is an answered one.
 * The text is the view's own (Code worded it); a surface never words an answer of its own.
 */
export function answerLines(view: Pick<TaskView, "answer">, counter: { cut: number }, max = ANSWER_SECTION_MAX, inert: (text: string) => string = (text) => text): string[] | undefined {
  const { answer } = view;
  if (answer === undefined) return undefined;
  const sources = answer.sources.slice(0, 10).map((source) => `- ${inert(`${source.repository}/${source.path}${source.line === undefined ? "" : `:${String(source.line)}`}`)}`);
  const text = fit([inert(answer.text), ...(sources.length === 0 ? [] : ["", "Sources:", ...sources])].join("\n"), counter, max);
  return [text];
}

/**
 * The answer is the model's words (read from the repository's files, which anyone who can push may have written), so a surface that reads markup gets it inert. Slack (a section is mrkdwn, and so is the message's text): its
 * three control characters escaped, so no `<!channel>`, `<@U…>` or `<https://…|disguised link>` is formed. Linear (markdown): each line by the ticket's own rule (`inertTicketLine`: no mention, link, image or markup).
 */
const slackInert = (text: string): string => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const linearInert = (text: string): string => text.split("\n").map((line) => inertTicketLine(line, 2_000)).join("\n");

/**
 * The questions Rovara asked, as the section a chat thread carries while the task waits for them, with the way to answer in the words the thread's own hints use ("Mention @Rovara in this thread"). One question takes the whole reply; more take
 * one numbered line each (`answersFromReply`), an option by its letter or its words, and `your call` for any. Undefined when there is none. The text is the model's, so it goes through `inert`.
 */
export function questionLines(questions: readonly QuestionLine[] | undefined, counter: Counter, inert: (text: string) => string = (text) => text): string | undefined {
  if (questions === undefined || questions.length === 0) return undefined;
  const how = questions.length === 1
    ? "To answer, mention @Rovara in this thread with your answer (an option's letter or your own words, or `your call`), or answer on the task page."
    : "To answer, mention @Rovara in this thread with one numbered line for each question, like `1. a` or `2. your own words` (`your call` is an answer), or answer on the task page.";
  const lines = questions.flatMap((question, index) => [
    `${String(index + 1)}. ${inert(question.text)}`,
    ...(question.options === undefined ? [] : [`    ${question.options.map((option) => `${option.id}) ${inert(option.label)}${option.id === question.recommended ? " (recommended)" : ""}`).join("   ")}`]),
  ]);
  return fit([questions.length === 1 ? "The question:" : "The questions:", ...lines, how].join("\n"), counter, ANSWER_SECTION_MAX);
}

/** The status message of a change the loud reply follows: the status word, a pointer to that reply, and the steps. No headline, no link and no button: those are said once, on the reply. */
function renderStatusLine(view: TaskView, status: string, counter: Counter): RenderedMessage {
  const lead = `${status}: see the message below.`;
  const meta = [view.status === "stopped" ? undefined : stageLine(view), proofLine(view), prLine(view)].filter((p): p is string => p !== undefined);
  const parts: MessagePart[] = [{ type: "section", text: lead }, ...(meta.length === 0 ? [] : [{ type: "context" as const, text: fit(meta.join("\n"), counter) }])];
  return { text: lead, parts, status, headline: view.headline, actionId: view.action?.id, shortened: counter.cut };
}

/** The questions section of a message, only while the task asks for a person (a view that is not asking says none, whatever the host passed). */
const askedSectionOf = (view: TaskView, ctx: RenderContext, counter: Counter): string | undefined => (view.status === "needs_you" ? questionLines(ctx.questions, counter, slackInert) : undefined);

/** The message for a task view, for a chat thread. */
export function renderMessage(view: TaskView, ctx: RenderContext = {}): RenderedMessage {
  return ctx.actionsBelow === true && POINTS_BELOW.has(view.status) ? renderStatusLine(view, statusWordOf(view), { cut: 0 }) : renderFullMessage(view, ctx);
}

/**
 * The statuses whose change is said by a loud reply (`decide.ts` LOUD): only these can have a message below them to point at. A task that is still working, waiting or queued says its own words, never "see the message below"
 * (beta 2026-12-15: "Stopped: see the message below." two seconds after a task started, with the reply minutes later).
 */
const POINTS_BELOW: ReadonlySet<TaskViewStatus> = new Set(["needs_you", "stopped", "done"]);

function renderFullMessage(view: TaskView, ctx: RenderContext): RenderedMessage {
  const counter: Counter = { cut: 0 };
  const status = statusWordOf(view);
  const lead = `${view.status === "needs_you" && ctx.mention !== undefined ? `${ctx.mention} ` : ""}${leadOf(view, status, counter)}`;
  const parts: MessagePart[] = [{ type: "section", text: lead }];
  const detail = stopDetail(view);
  if (detail !== undefined) parts.push({ type: "section", text: fit(detail, counter) });
  // A question-only task's answer is the message: said in full (up to a section), never only "Answered".
  const answered = answerLines(view, counter, ANSWER_SECTION_MAX, slackInert)?.[0];
  if (answered !== undefined) parts.push({ type: "section", text: answered });
  // A plan that waits on a company admin names them (one line, no money): who to ask, beside the "Remind the admins" button the view's action carries.
  const adminsLine = view.adminWait?.adminsLine === "" ? undefined : view.adminWait?.adminsLine;
  if (adminsLine !== undefined) parts.push({ type: "section", text: fit(adminsLine, counter) });
  const meta = [view.status === "stopped" ? undefined : stageLine(view), proofLine(view), prLine(view)].filter((p): p is string => p !== undefined);
  if (meta.length > 0) parts.push({ type: "context", text: fit(meta.join("\n"), counter) });
  const asked = askedSectionOf(view, ctx, counter);
  if (asked !== undefined) parts.push({ type: "section", text: asked });
  const documentLine = documentLineOf(view, ctx);
  if (documentLine !== undefined) parts.push({ type: "context", text: documentLine });
  const page = https(ctx.taskUrl);
  const { buttons, said } = actionsOfMessage(view, ctx, counter, page);
  said.unshift(...hostHeldLines(view));
  for (const words of said) parts.push({ type: "context", text: words });
  if (buttons.length > 0) parts.push({ type: "actions", actions: buttons });
  const pageNote = pageNoteOf(ctx, page, counter);
  if (pageNote !== undefined) parts.splice(buttons.length > 0 ? parts.length - 1 : parts.length, 0, { type: "context", text: pageNote });
  const plain = [lead, detail, answered, adminsLine, asked, documentLine, ...said, pageNote].filter((p): p is string => p !== undefined).join("\n");
  return { text: plain, parts, status, headline: view.headline, actionId: view.action?.id, shortened: counter.cut };
}

/** A Linear agent activity (Linear's typed activities: thought, action, elicitation, response, error). `action` carries a step name and its parameter instead of a body. */
export type LinearActivity =
  | { type: "thought" | "elicitation" | "response" | "error"; body: string }
  | { type: "action"; action: string; parameter: string; result?: string | undefined };

const linkLine = (label: string, url: string | undefined): string => (url === undefined ? "" : `\n${label}: ${url}`);
const mdLinks = (view: TaskView): string => view.prs.map((pr) => `[#${String(pr.number)}](${pr.url})`).join(", ");
const doneBody = (view: TaskView, counter: Counter): string => {
  const lines = [fit(view.headline, counter), ...(answerLines(view, counter, 4_500, linearInert) ?? []), view.prs.length === 0 ? undefined : `Pull request: ${mdLinks(view)}`, proofLine(view)];
  return lines.filter((l): l is string => l !== undefined).join("\n");
};

/**
 * What a person can do next, as one line in a Linear activity. A plan cannot be approved from Linear (UX lane I): its words say where, plainly ("Approve on the Rovara page: <link>").
 */
function doItWords(view: TaskView, ctx: RenderContext, page: string | undefined): string {
  const act = view.action;
  const label = act === undefined ? "" : linkLabelOf(view, act);
  return act === undefined || !act.allowed ? "" : act.id === "plan.approve" ? `\n${approveOnPageWords(https(ctx.pageLinkFor?.(act)) ?? page)}` : page === undefined ? `\n${label}: open the task in Rovara.` : linkLine(label, https(ctx.pageLinkFor?.(act)) ?? page);
}

/**
 * The Linear activity for a task view. The same status word, headline and action as the chat message: Queued and Waiting are a `thought`, Working a step `action`, Needs you an `elicitation` (Linear then shows "awaiting
 * input"), Done a `response` (it completes the turn), Stopped an `error` with the cause and the action. A link to the task page carries every action a person takes.
 */
export function renderLinearActivity(view: TaskView, ctx: RenderContext = {}): LinearActivity {
  const counter: Counter = { cut: 0 };
  const status = statusWordOf(view);
  const page = https(ctx.taskUrl);
  const act = view.action;
  const doIt = doItWords(view, ctx, page);
  switch (view.status) {
    case "working": return { type: "action", action: stageActionOf(view), parameter: fit(view.headline, counter, 300) };
    case "needs_you": return { type: "elicitation", body: `${status}: ${fit(view.headline, counter)}${hostHeldLines(view).map((line) => `\n${line}`).join("")}${doIt}` };
    case "done": return { type: "response", body: doneBody(view, counter) };
    // The stop's action as every chat says it (`actionWords`): a link to the page for a move a person takes, "Waiting on <who>." for one nobody here can take.
    case "stopped": return { type: "error", body: `${status}: ${fit(view.stop?.cause ?? view.headline, counter)}${view.stop === undefined || stopRefWords(view.stop) === undefined ? "" : `\n${stopRefWords(view.stop)}`}${act === undefined ? "" : `\n${actionWords(act, { format: "plain", linkUrl: https(ctx.pageLinkFor?.(act)) ?? page })}`}` };
    default: return { type: "thought", body: `${status}: ${fit(view.headline, counter)}${linkLine("Open", page)}` };
  }
}

/** The line the web notice and the list show: the same word, headline and action id. */
export function renderWebLine(view: TaskView): { status: string; headline: string; actionId: string | undefined; actionLabel: string | undefined } {
  // A stopped task's line says its typed cause, not the view's "Stopped." headline: the status word is its own field, so it is said once (the same cause every chat says).
  return { status: statusWordOf(view), headline: view.status === "stopped" && view.stop !== undefined ? view.stop.cause : view.headline, actionId: view.action?.id, actionLabel: view.action?.label };
}
