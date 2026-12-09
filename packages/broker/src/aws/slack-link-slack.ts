// Slack account linking: the two calls the link routes make to Slack with the company's own bot token. Kept in a slack-* module so the Slack names stay inside the Slack boundary
// (tests/contract/slack-boundary.test.ts).
//
//   profile        one `users.info`: the account's display name, and its email only to say whether it matches the person's (the email itself never leaves this module's caller).
//   directMessage  the safety message after a link: a post to the user id lands in the bot's direct message with that person.
//
// Both are best effort for the link routes: a failure is `undefined` / `false`, never an error the person sees, and the token goes only in the Authorization header (slack-web.ts).
import { cleanDisplayName } from "@agentx/contracts";
import { chatPostMessage, slackWebFetch } from "./slack-web.js";

/** What `users.info` told about an account. `email` is set only when Slack sent one (the app holds the email scope); absent otherwise. */
export interface SlackAccountProfile { displayName?: string; email?: string }

export interface SlackLinkSide {
  profile(companyId: string, teamId: string, userId: string): Promise<SlackAccountProfile | undefined>;
  directMessage(companyId: string, teamId: string, userId: string, text: string): Promise<boolean>;
}

const TIMEOUT_MS = 4_000;
const NAME_MAX = 100;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/** The profile fields of a `users.info` answer. The display name is cleaned and bounded; an email is kept only when it looks like one address. */
export function profileOfUserInfo(body: unknown): SlackAccountProfile | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const answer = body as { ok?: unknown; user?: { name?: unknown; real_name?: unknown; profile?: { display_name?: unknown; real_name?: unknown; email?: unknown } } };
  if (answer.ok !== true || answer.user === undefined || answer.user === null || typeof answer.user !== "object") return undefined;
  const profile = answer.user.profile ?? {};
  const raw = text(profile.display_name) ?? text(profile.real_name) ?? text(answer.user.real_name) ?? text(answer.user.name);
  const name = raw === undefined ? undefined : cleanDisplayName(raw)?.slice(0, NAME_MAX);
  const email = text(profile.email);
  return { ...(name === undefined || name === "" ? {} : { displayName: name }), ...(email === undefined || email.length > 254 || /\s/u.test(email) ? {} : { email }) };
}

export function slackLinkSide(options: { token(companyId: string, teamId: string): Promise<string | undefined>; fetch?: typeof fetch }): SlackLinkSide {
  const fetchImplementation = options.fetch ?? fetch;
  return {
    async profile(companyId, teamId, userId) {
      try {
        const token = await options.token(companyId, teamId);
        if (token === undefined) return undefined;
        const response = await slackWebFetch("users.info", token, { query: { user: userId }, signal: AbortSignal.timeout(TIMEOUT_MS) }, fetchImplementation);
        return response.ok ? profileOfUserInfo(await response.json()) : undefined;
      } catch { return undefined; }
    },
    async directMessage(companyId, teamId, userId, words) {
      try {
        const token = await options.token(companyId, teamId);
        if (token === undefined) return false;
        await chatPostMessage(token, { channel: userId, text: words }, fetchImplementation);
        return true;
      } catch { return false; }
    },
  };
}

/**
 * Whether a Slack account is a FULL member of the company's workspace (join policy 1209, C6/C11): one `users.info` with the company's own bot token. Only `full` lets a person see or ask a company.
 * `guest` is a single- or multi-channel guest; `outside` is anyone else who is not a regular member (a person from another workspace through a shared channel, a removed account, a bot, someone only invited);
 * `unknown` is "Slack did not answer" and is never a yes. The token goes only in the Authorization header (slack-web.ts).
 */
export type SlackMemberKind = "full" | "guest" | "outside" | "unknown";
export interface SlackMemberSide { memberKind(companyId: string, teamId: string, userId: string): Promise<SlackMemberKind> }

/** What a `users.info` answer says about the account: anything that is not plainly a regular member of `teamId` is not `full`. */
export function memberKindOfUserInfo(body: unknown, teamId: string, userId: string): SlackMemberKind {
  if (body === null || typeof body !== "object") return "unknown";
  const answer = body as { ok?: unknown; error?: unknown; user?: unknown };
  if (answer.ok !== true) return answer.error === "user_not_found" || answer.error === "user_not_visible" ? "outside" : "unknown";
  if (answer.user === null || typeof answer.user !== "object") return "unknown";
  const user = answer.user as Record<string, unknown>;
  if (user["id"] !== userId) return "outside";
  if (user["is_restricted"] === true || user["is_ultra_restricted"] === true) return "guest";
  if (user["deleted"] === true || user["is_bot"] === true || user["is_app_user"] === true || user["is_stranger"] === true || user["is_invited_user"] === true) return "outside";
  // A regular member's home workspace is this one. Absent is not proof; a different one is another workspace's person.
  return user["team_id"] === teamId ? "full" : "outside";
}

export function slackMemberSide(options: { token(companyId: string, teamId: string): Promise<string | undefined>; fetch?: typeof fetch }): SlackMemberSide {
  const fetchImplementation = options.fetch ?? fetch;
  return {
    async memberKind(companyId, teamId, userId) {
      try {
        const token = await options.token(companyId, teamId);
        if (token === undefined) return "unknown";
        const response = await slackWebFetch("users.info", token, { query: { user: userId }, signal: AbortSignal.timeout(TIMEOUT_MS) }, fetchImplementation);
        return response.ok ? memberKindOfUserInfo(await response.json(), teamId, userId) : "unknown";
      } catch { return "unknown"; }
    },
  };
}
