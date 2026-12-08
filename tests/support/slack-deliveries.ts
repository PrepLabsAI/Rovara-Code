// Shared builders for the Slack requests a contract test sends to a Slack handler, and the signature that makes the handler accept them. They live here, in one place, so a table test
// states only what differs between its cases (the team, the user, the text) and not Slack's envelope. They are NOT a captured delivery: no real Slack event is in the captured set yet
// (tests/fixtures/captured, scripts/capture-fixture.ts). When one is captured, the Slack tests should load it from tests/support/captured.ts and these builders should only add cases next to it.
import { createHmac } from "node:crypto";

export interface SlackRequest { body: string; headers: Record<string, string>; requestContext: { http: { method: string } } }

/** A Slack request signed the way Slack signs it (v0, over the timestamp and the body); `form` sends an interactive payload as Slack does, form-encoded in a `payload` field. */
export function signedSlackRequest(payload: unknown, options: { secret: string; nowMs: number; form?: boolean }): SlackRequest {
  const body = options.form === true ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString() : JSON.stringify(payload);
  const timestamp = String(options.nowMs / 1000);
  const signature = `v0=${createHmac("sha256", options.secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return { body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature }, requestContext: { http: { method: "POST" } } };
}

/** The Events API envelope around one event. `envelope` adds the top-level members a delivery may carry (api_app_id, authorizations). */
export function slackEventEnvelope(eventId: string, team: string, event: Record<string, unknown>, envelope: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "event_callback", event_id: eventId, team_id: team, ...envelope, event };
}

/** The event of a mention of the bot in a channel. */
export function slackMentionEvent(fields: { channel: string; user: string; ts: string; threadTs?: string; text: string; extra?: Record<string, unknown> }): Record<string, unknown> {
  const { channel, user, ts, threadTs, text, extra } = fields;
  return { type: "app_mention", channel, user, ts, ...(threadTs === undefined ? {} : { thread_ts: threadTs }), text, ...extra };
}
