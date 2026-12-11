// The words of the one-shot comment at `status_only` (the project's level that keeps today's five fixed comments): the moment, the title, the status it moved to, the pull request's link. Nothing else.
import { EVAL_CI_LINE_PATTERN, TICKET_MOMENT_WORDS, type TicketUpdateMoment } from "@agentx/contracts";
import { inertTicketTitle, plainHttpsLink } from "./text.js";

/** The words of one update: the moment, the title, the status it moved to, the pull request's link. Nothing else. */
export function ticketUpdateText(input: { moment: TicketUpdateMoment; title: string; pullRequests?: readonly string[] | undefined; status?: string | undefined; verdict?: string | undefined; evalLine?: string | undefined; /** L4-U5: the setup's evidence line (fixed words), only when the check could not be made or finished. */ setupLine?: string | undefined }): string {
  const links = (input.pullRequests ?? []).flatMap((link) => plainHttpsLink(link) ?? []).slice(0, 5);
  // L4-EVCI: the customer's own eval result as one line, only when it is exactly the words Rovara writes for it (never a free text), and only on the ready line.
  const evalLine = input.moment === "pr_opened" && input.evalLine !== undefined && EVAL_CI_LINE_PATTERN.test(input.evalLine) ? [input.evalLine] : [];
  return [
    `${TICKET_MOMENT_WORDS[input.moment]}: "${inertTicketTitle(input.title)}".`,
    ...(input.status === undefined ? [] : [`Status: ${inertTicketTitle(input.status)}.`]),
    // L4-PRP: the pull request's verdict, the same words as its description (fixed words and counts), only for a pull request that is ready.
    ...(input.moment !== "pr_opened" || input.verdict === undefined ? [] : [`Result: ${Array.from(input.verdict.replace(/[\p{Cc}\p{Cf}<>@[\]`*_~#|!]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 200).join("")}.`]),
    ...links.map((link) => `Pull request: ${link}`),
    ...evalLine,
    ...(input.setupLine === undefined ? [] : [input.setupLine]),
  ].join("\n");
}
