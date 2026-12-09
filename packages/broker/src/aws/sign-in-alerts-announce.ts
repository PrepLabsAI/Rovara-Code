// AUTH-SESSIONS (design doc C11, D #24): tells a person on Slack that a sign-in method was added to, or removed from, their Rovara account, with a one-click "This wasn't me".
//
// THE FUNCTION A NEW LINK PATH CALLS: `announceSignInChange(ctx, companyId, alert)`. A path that adds or removes a sign-in method (the link offer, a later email or Google method) does two things and nothing more:
//   1. puts `signInAlertStep(...)` (developer/person-security.ts) in the TRANSACTION that makes the change, and
//   2. after the commit, calls `announceSignInChange` with the alert that function returned.
// The alert row then shows in the web app (GET /v1/dev/me/sign-in-alerts) whether or not Slack is linked or reachable; this only adds the Slack message.
//
// The message goes to every Slack account the person has linked in the company (`channel links`), as a direct message from the company's own bot. No Slack link, or Slack unreachable: nothing is sent and nothing fails.
// The message names the method and the time of day in words only; it never carries a token or an address, and the link it holds is the alert's id (single use, and usable only by a live sign-in of the same person).
import { SLACK_CHANNEL, type SignInAlertRef } from "@agentx/contracts";
import { listChannelLinks } from "../core/channel/links.js";
import { linkDepsOf, type SlackPersonLinkContext } from "./slack-person-link.js";

const METHOD_WORDS = { slack: "Slack", github: "GitHub" } as const;
/** Slack's own escaping of text that is not markup. */
const slackText = (value: string): string => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** The words of the message. The link opens the web app's page for the alert; without the app's origin the words say where to look. */
export function signInChangeWords(alert: Pick<SignInAlertRef, "id" | "kind" | "method" | "by">, webAppOrigin: string | undefined): string {
  const method = METHOD_WORDS[alert.method];
  const what = alert.kind === "added" ? `A ${method} sign-in was just added to your Rovara account.` : alert.by === "admin"
    ? `A company admin just removed the ${method} sign-in from your Rovara account.` : `The ${method} sign-in was just removed from your Rovara account.`;
  const undo = webAppOrigin === undefined
    ? "Not you? Open Rovara, then Account, and choose \"This wasn't me\"."
    : `Not you? <${slackText(webAppOrigin)}/app/account/alerts/${alert.id}|This wasn't me>. It ${alert.kind === "added" ? "removes that sign-in and " : ""}signs you out everywhere.`;
  return `${what} ${undo}`;
}

/** How many Slack messages went out (0 when the person has no Slack link in the company, or Slack could not be reached). Never throws. */
export async function announceSignInChange(ctx: SlackPersonLinkContext, companyId: string, alert: SignInAlertRef): Promise<number> {
  try {
    const links = (await listChannelLinks(linkDepsOf(ctx, companyId), alert.personId)).filter((link) => link.actor.channel === SLACK_CHANNEL);
    const words = signInChangeWords(alert, ctx.wiring.webAppOrigin);
    let sent = 0;
    for (const link of links) {
      if (await ctx.wiring.slack.directMessage(companyId, link.actor.tenant, link.actor.userId, words)) sent += 1;
      else ctx.wiring.log({ event: "signin.alert_message_failed", company: companyId, actor: alert.personId });
    }
    return sent;
  } catch (error) {
    ctx.wiring.log({ event: "signin.alert_announce_failed", company: companyId, actor: alert.personId, error: error instanceof Error ? error.name : "unknown" });
    return 0;
  }
}
