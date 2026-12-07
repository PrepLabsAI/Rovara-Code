// The readers of the captured fixtures: for each boundary file that reads a provider's body, the REAL exported function that takes the body and says whether it produced work. A captured delivery
// must be accepted by its reader, so a payload shape the code drops (a null where the schema allowed only absence) fails here on the real delivery, not on a customer's first event.
// A boundary entry in tests/fixtures/captured/manifest.json names one of these readers; the fixture's `readerArgs` carry what the real caller knows (the bot's id, the hook's ids).
import { messageOf } from "../../packages/broker/src/plugins/channel/slack/events.js";
import { neutralEventsOfGithub } from "../../packages/broker/src/plugins/code-host/github/events.js";
import { linearIssueCreated } from "../../packages/broker/src/plugins/tracker/linear/webhook.js";
import type { CapturedFixture } from "./captured.js";

export interface ReaderResult { accepted: boolean; detail: string }
export type CapturedReader = (body: unknown, fixture: CapturedFixture) => ReaderResult;

function arg(fixture: CapturedFixture, name: string): string {
  const value = fixture.readerArgs?.[name];
  if (value === undefined) throw new Error(`captured fixture ${fixture.id} needs readerArgs.${name} for its reader`);
  return value;
}

export const CAPTURED_READERS: Readonly<Record<string, CapturedReader>> = {
  /** A Slack event delivery that mentions the bot: the channel plug-in turns it into a message. readerArgs: botUserId. */
  "slack-message": (body, fixture) => {
    const message = messageOf(body, { userId: arg(fixture, "botUserId") }, () => new Date(0));
    return message === undefined ? { accepted: false, detail: "messageOf dropped the delivery" } : { accepted: true, detail: "a message" };
  },
  /** A GitHub delivery: the neutral events of it. readerArgs: eventName (the x-github-event header). */
  "github-neutral-events": (body, fixture) => {
    const events = neutralEventsOfGithub(arg(fixture, "eventName"), body, `captured-${fixture.id}`);
    return events.length === 0 ? { accepted: false, detail: "no event" } : { accepted: true, detail: `${events.length} event(s)` };
  },
  /** A Linear issue-created delivery for a hook. readerArgs: organizationId, teamId. */
  "linear-issue-created": (body, fixture) => {
    const delivery = linearIssueCreated(body, { project: "captured", organizationId: arg(fixture, "organizationId"), teamId: arg(fixture, "teamId") });
    return "events" in delivery && delivery.events.length > 0 ? { accepted: true, detail: `${delivery.events.length} event(s)` } : { accepted: false, detail: JSON.stringify(delivery) };
  },
};
