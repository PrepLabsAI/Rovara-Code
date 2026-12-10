// ONE-PLAN 1210 (PLAN.md 5.4, 5.6 and Appendix C.7): the first answer to a request, and the typed stop after it.
//
//   The ack. Every source answers within 10 seconds with the task's title, project, estimate and limit: Slack in the thread, Linear as a `thought` in the session (`renderAck`, from the task view of the task just made, so it
//   carries the same words as every later message). An ack never goes out without a task or a typed reason: "Got it" followed by silence is the fault this file ends.
//
//   The stop after the ack. A failure after the ack is a TYPED stop (`typedStopOf`): a code from the closed list, its cause and the one action, in the same words as the task page (`stopWordsOf`), said in the same
//   thread or session (`renderStopNotice`, `stopNoticeText`). `StopError` keeps its code; a person-facing refusal maps to `NOT_ALLOWED` or `ACCOUNT_NOT_LINKED`; anything else is `PLATFORM_ERROR`, which carries an
//   incident ref support can look up and is never explained by guessing at the error's words (P3: no logic reads a message).
import { createHash } from "node:crypto";
import { AgentXError, StopError, type MessagePart, type StopCode, type StopParams, type TaskView, type TypedStop } from "@agentx/contracts";
import { renderMessage, type LinearActivity, type RenderContext, type RenderedMessage } from "./render.js";
import { statusWordOf, stopWordsOf } from "./words.js";

/** The ref a person can quote to support: made from the event or task it belongs to, so the same failure has the same ref in the thread and in the log. Never the error's words. */
export function incidentRefOf(seed: string): string {
  return `INC-${createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 8).toUpperCase()}`;
}

/** A typed stop for a code (the cause and the action are the words table's). */
export function typedStopFor(code: StopCode, params: StopParams = {}, extra: { incidentSeed?: string; attempts?: number } = {}): TypedStop {
  const words = stopWordsOf(code, params);
  return {
    code, params, cause: words.cause, fixer: words.fixer, action: { id: words.action.id, label: words.action.label, allowed: true },
    ...(extra.attempts === undefined ? {} : { attempts: extra.attempts }),
    ...(code === "PLATFORM_ERROR" ? { incidentRef: incidentRefOf(extra.incidentSeed ?? "platform") } : {}),
  };
}

/**
 * The typed stop of a failure that happened after a request was acknowledged. A `StopError` keeps the code it was raised with (typed at the source, never rewritten). A refusal by code (`FORBIDDEN`) is the person's own
 * standing: `NOT_ALLOWED`. Everything else is `PLATFORM_ERROR` with an incident ref from `incidentSeed` (the event id): the catch-all is the only code that guesses nothing.
 */
export function typedStopOf(error: unknown, extra: { incidentSeed?: string } = {}): TypedStop {
  if (error instanceof StopError) return typedStopFor(error.code, error.params, extra);
  if (error instanceof AgentXError && error.code === "FORBIDDEN") return typedStopFor("NOT_ALLOWED", {}, extra);
  return typedStopFor("PLATFORM_ERROR", {}, extra);
}

const https = (url: string | undefined): string | undefined => (url !== undefined && /^https:\/\/[^\s<>|]{1,2000}$/u.test(url) ? url : undefined);

/**
 * A stop as one chat sentence: "Stopped: <cause> <action>." with the page link (or the one-use link) when there is one, and the incident ref for the catch-all. `format: "slack"` writes the link as `<url|label>`;
 * `plain` writes the label and the address. For a stop raised before a task existed (no task view yet).
 */
export function stopNoticeText(stop: TypedStop, options: { linkUrl?: string | undefined; format?: "slack" | "plain" } = {}): string {
  const url = https(options.linkUrl);
  const label = stop.action.label;
  // The action is always said: a link when there is a page to send the person to, else the words for what to do (a chat cannot press "Add it").
  const action = url === undefined ? ` What to do: ${label.charAt(0).toLowerCase()}${label.slice(1)} in Rovara.` : options.format === "plain" ? ` ${label}: ${url}` : ` <${url}|${label}>`;
  const ref = stop.incidentRef === undefined ? "" : ` Reference: ${stop.incidentRef}.`;
  return `Stopped: ${stop.cause}${action}${ref}`;
}

/** The same stop as the neutral message parts (for an adapter that takes them): the sentence, and one link button when there is a page to send the person to. */
export function renderStopNotice(stop: TypedStop, options: { linkUrl?: string | undefined } = {}): { text: string; parts: MessagePart[] } {
  const url = https(options.linkUrl);
  const text = stopNoticeText(stop, { format: "plain" });
  const link: MessagePart[] = url === undefined ? [] : [{ type: "actions", actions: [{ type: "link", label: stop.action.label.slice(0, 75), url, actionId: "rovara_open_task" }] }];
  return { text, parts: [{ type: "section", text }, ...link] };
}

/** "Estimate $0.40-0.90, limit $5." from the view; empty when the view has no cost. */
function estimateLine(view: TaskView): string {
  const { cost } = view;
  if (cost === undefined) return "";
  const money = (value: number): string => (value >= 10 ? value.toFixed(0) : value.toFixed(2));
  const estimate = cost.estimate === undefined ? "" : `Estimate $${money(cost.estimate.lowUsd)}-${money(cost.estimate.highUsd)}, `;
  return `${estimate}${cost.limitUsd > 0 ? `limit $${money(cost.limitUsd)}.` : ""}`.replace(/,\s*$/u, ".");
}

/**
 * The first reply for a task that exists: its title, project, estimate and limit, and the buttons the view offers (Open task, Stop). It is the first message of the task's one status message (the same key is edited as
 * the task moves), so the ack and the later messages say the same words. Said within 10 seconds of the request.
 */
export function renderAck(view: TaskView, ctx: RenderContext = {}): RenderedMessage {
  const base = renderMessage(view, ctx);
  const estimate = estimateLine(view);
  const lead = `On it: "${view.title}" · ${view.project.name}`;
  const first: MessagePart = { type: "section", text: estimate === "" ? lead : `${lead}\n${estimate}` };
  const status: MessagePart = { type: "context", text: `${statusWordOf(view)}: ${view.headline}` };
  return { ...base, text: estimate === "" ? lead : `${lead} ${estimate}`, parts: [first, status, ...base.parts.filter((part) => part.type === "actions")] };
}

/** Linear's ack for a task that exists: a `thought` with the title, project, estimate and limit (Linear wants an activity within 10 seconds of the session). */
export function renderLinearAck(view: TaskView, ctx: RenderContext = {}): LinearActivity {
  const estimate = estimateLine(view);
  const page = https(ctx.taskUrl);
  return { type: "thought", body: `On it: "${view.title}" · ${view.project.name}.${estimate === "" ? "" : ` ${estimate}`}${page === undefined ? "" : `\nOpen the task: ${page}`}` };
}

/** A typed stop, before any task view, as Linear's `error` activity: the cause, the one action as a link (when there is a page), and the incident ref. Linear then shows the session as errored; a later activity recovers it. */
export function renderLinearStop(stop: TypedStop, options: { linkUrl?: string | undefined } = {}): LinearActivity {
  return { type: "error", body: stopNoticeText(stop, { format: "plain", linkUrl: options.linkUrl }) };
}
