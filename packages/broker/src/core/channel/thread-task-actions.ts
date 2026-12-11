// S1: the task action buttons on the cards a thread is given at its two card moments (the plan, the pull request ready), kept out of `thread-notices.ts`. Both are offered only where the thread's adapter declares `taskActions` (the host wired
// the press) AND the host serves the registry; otherwise the callers post exactly what they posted before. The buttons are the registry's offers for the task's state (public: no right, no price, no text a person wrote); each press is judged
// again, for whoever presses.
import { OVERRIDE_WORDS, taskStatusText, type ApprovalRequirement, type ChannelCapabilities, type DocumentStore, type MessageAction, type MessagePart, type OrgId } from "@agentx/contracts";

type ChatChannelCapabilities = Pick<ChannelCapabilities, "buttons" | "taskActions">;
import type { TaskRecord } from "../task-flow/records.js";
import { stateOffers, type OfferCapabilities } from "../task-actions/offers.js";
import { planApproveBlocked } from "../task-actions/effects/plan.js";
import { standingFactsOf, stateOf } from "../task-view/index.js";
import { taskActionButtons } from "./task-action-cards.js";
import { CARD_TTL_SECONDS } from "./cards.js";

const planIds = (rejects: boolean): ReadonlySet<string> => new Set(rejects ? ["plan.approve", "plan.request-changes", "plan.reject"] : ["plan.approve", "plan.request-changes"]);

/** Whether this adapter takes the registry's presses and the host serves them. */
export const takesTaskActions = (capabilities: ChatChannelCapabilities, served: OfferCapabilities | undefined): served is OfferCapabilities => capabilities.taskActions === true && served !== undefined;

/**
 * The plan card as the registry's: Approve, Request changes (and Reject where the approvers take it from the chat), judged again at each press. Undefined when the adapter or the host does not take them (the caller posts the approval card as
 * before). `deliver` sends the message; the answer is when the card stops being answerable, as `postApprovalCard` says.
 */
export async function registryPlanCard(input: {
  capabilities: ChatChannelCapabilities; served: OfferCapabilities | undefined; chatTakes: boolean; requirement: Pick<ApprovalRequirement, "rejectMethods">; chatMethod: string; task: TaskRecord; taskUrl: string | undefined; text: string; nowMs: number;
  /** The plan leaves parts of the request out: Approve opens its box at once (layout only; Code judges the press again and asks for the tick). */
  leavesOut?: boolean;
  deliver(data: { text: string; parts: MessagePart[] }): Promise<void | { messageId?: string }>;
}): Promise<{ cardUntil: number; messageId?: string } | undefined> {
  if (!takesTaskActions(input.capabilities, input.served)) return undefined;
  // UX lane I: a plan the chat cannot decide (a high risk plan, or one whose approvers take no decision made here) is the SAME card with only the link to the task page, not a second kind of card with its own buttons: the old
  // card path is retired wherever the registry's presses are taken. The words (the caller's) say where to approve.
  // A plan that waits on a company admin (over the spending limit) also offers "Remind the admins" (the asker's and the co-owners' move; judged again at the press).
  const remind = (await stateOffers({ admins: input.served.admins === true }, input.task)).filter((offer) => offer.id === "task.remind-admins");
  // Owner decision 2026-12-11: while the plan check's problems lock Approve, the way past it ("Approve anyway", with a typed reason on the record) is on the task page: a chat cannot take a long typed reason, so it is told so, with the link.
  if (input.taskUrl !== undefined && planApproveBlocked(input.task)) input = { ...input, text: `${input.text}\n${OVERRIDE_WORDS.onPage} ${input.taskUrl}` };
  if (!input.chatTakes) {
    const link = input.taskUrl === undefined && remind.length === 0 ? [] : taskActionButtons(remind, { taskId: input.task.taskId, taskUrl: input.taskUrl, limit: input.capabilities.buttons });
    const sent = await input.deliver({ text: input.text, parts: [{ type: "section", text: input.text }, ...(link.length === 0 ? [] : [{ type: "actions" as const, actions: link }])] });
    return { cardUntil: Math.floor(input.nowMs / 1000) + CARD_TTL_SECONDS, ...(sent === undefined || sent.messageId === undefined ? {} : { messageId: sent.messageId }) };
  }
  const wanted = planIds(input.requirement.rejectMethods?.includes(input.chatMethod) === true);
  const offers = (await stateOffers({ plan: true }, input.task)).filter((offer) => wanted.has(offer.id)).map((offer) => (input.leavesOut === true && offer.id === "plan.approve" ? { ...offer, needsDialog: true } : offer));
  const actions = taskActionButtons([...offers, ...remind], { taskId: input.task.taskId, taskUrl: input.taskUrl, limit: input.capabilities.buttons });
  const sent = await input.deliver({ text: input.text, parts: [{ type: "section", text: input.text }, ...(actions.length === 0 ? [] : [{ type: "actions" as const, actions }])] });
  return { cardUntil: Math.floor(input.nowMs / 1000) + CARD_TTL_SECONDS, ...(sent === undefined || sent.messageId === undefined ? {} : { messageId: sent.messageId }) };
}

/**
 * F2-B: where the task stands, in the ONE rule's words (`stateOf`, person-free), as the heading of a card everyone in the thread reads. A line that asks a person ("Needs you") is not a heading for a public card: where a decision waits there is
 * no heading, the buttons are the card. Undefined too when the rule cannot be read (the card then says only what it said before).
 */
export async function statusLineOf(deps: { store: DocumentStore; companyId: OrgId }, task: TaskRecord): Promise<string | undefined> {
  try {
    const status = stateOf(await standingFactsOf(deps, task)).status;
    return status.state === "needs_you" ? undefined : taskStatusText(status);
  } catch {
    return undefined;
  }
}

/** What the task offers once its pull request is ready (merge, close, stop, ...), sent as the buttons of a follow-up message, once (`send` claims it); nothing is sent when nothing is offered. Where `statusDeps` is given the message is headed by the rule's status line (see `statusLineOf`). */
export async function sendRegistryNextMessage(input: {
  capabilities: ChatChannelCapabilities; served: OfferCapabilities | undefined; task: TaskRecord; taskUrl: string | undefined; statusDeps?: { store: DocumentStore; companyId: OrgId } | undefined;
  send(deliver: () => Promise<void>): Promise<void>;
  deliver(data: { text: string; parts: MessagePart[] }): Promise<void>;
}): Promise<void> {
  if (!takesTaskActions(input.capabilities, input.served)) return;
  const offers = await stateOffers(input.served, input.task).catch(() => []);
  const actions: MessageAction[] = taskActionButtons(offers, { taskId: input.task.taskId, taskUrl: input.taskUrl, limit: input.capabilities.buttons });
  if (offers.length === 0 || actions.length === 0) return;
  const status = input.statusDeps === undefined ? undefined : await statusLineOf(input.statusDeps, input.task);
  const text = `${status === undefined ? "" : `${status}. `}What next for this task:`;
  const message = { text, parts: [{ type: "section" as const, text }, { type: "actions" as const, actions }] };
  await input.send(() => input.deliver(message));
}
