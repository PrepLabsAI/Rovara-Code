// The picker's list (listSlackChannels): conversations.list pages are read until about 50 channels remain after the filters, or Slack's list ends; at most 10 Slack calls
// (a retry counts) and a time budget per request; a rate limit is waited out as Retry-After says while that fits.
import { describe, expect, it, vi } from "vitest";
import { SLACK_PICKER_MAX_CALLS, SLACK_PICKER_TARGET, handleSlackInstallRequest, listSlackChannels } from "../../packages/broker/src/aws/slack-install-identity.js";

const TOKEN = ["xoxb", "300", "picker"].join("-");
const TEAM = "T0PICK";
type Raw = Record<string, unknown>;
const channel = (id: string, extra: Raw = {}): Raw => ({ id: `C${id.padStart(6, "0")}`, name: `chan-${id}`, is_channel: true, is_member: true, ...extra });
/** `count` channels, `hidden` of which are private channels the bot is not in (filtered out by the picker). */
const page = (from: number, count: number, hidden = 0): Raw[] => Array.from({ length: count }, (_, index) =>
  index < hidden ? channel(String(from + index), { is_channel: false, is_group: true, is_private: true, is_member: false }) : channel(String(from + index)));
const ok = (channels: Raw[], next = "") => new Response(JSON.stringify({ ok: true, channels, response_metadata: { next_cursor: next } }), { status: 200 });

/** A slack.com that answers the queued replies in order and records each conversations.list call's cursor. */
function slack(replies: Array<() => Response>) {
  const cursors: Array<string | null> = [];
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.pathname).toBe("/api/conversations.list");
    cursors.push(url.searchParams.get("cursor"));
    const reply = replies.shift();
    if (reply === undefined) throw new Error("unexpected extra Slack call");
    return reply();
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, cursors, left: () => replies.length };
}
const clock = () => { let at = 1_000_000; return { now: () => at, sleep: vi.fn(async (ms: number) => { at += ms; }), advance: (ms: number) => { at += ms; } }; };

describe("the picker's paging", () => {
  it("one full page is the answer, with Slack's cursor for More channels (no second call)", async () => {
    const s = slack([() => ok(page(1, 60), "CUR2")]);
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, clock());
    expect(answer.channels).toHaveLength(60);
    expect(answer.nextCursor).toBe("CUR2");
    expect(s.cursors).toEqual([null]);
  });

  it("keeps reading pages while the filters leave fewer than 50, and stops at 50 with the cursor of the next page", async () => {
    // Pages of 30 channels, 20 of them hidden private ones: 10 visible per page, so 5 pages reach 50.
    const s = slack(Array.from({ length: 8 }, (_, index) => () => ok(page(index * 30, 30, 20), `CUR${index + 2}`)));
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, "CUR0", clock());
    expect(answer.channels).toHaveLength(SLACK_PICKER_TARGET);
    expect(answer.channels.every((item) => !item.isPrivate)).toBe(true);
    expect(answer.nextCursor).toBe("CUR6");
    expect(s.cursors).toEqual(["CUR0", "CUR2", "CUR3", "CUR4", "CUR5"]);
    expect(s.left()).toBe(3);
  });

  it("stops when Slack's list ends, with no cursor, even under 50", async () => {
    const s = slack([() => ok(page(1, 10), "CUR2"), () => ok(page(11, 5), "")]);
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, clock());
    expect(answer.channels).toHaveLength(15);
    expect(answer).not.toHaveProperty("nextCursor");
    expect(s.cursors).toEqual([null, "CUR2"]);
  });

  it("49 channels is not enough: the 50th page is asked for; exactly 50 is", async () => {
    const forty9 = slack([() => ok(page(1, 49), "CUR2"), () => ok(page(50, 1), "CUR3")]);
    expect((await listSlackChannels(forty9.fetch, TOKEN, TEAM, undefined, clock())).channels).toHaveLength(50);
    expect(forty9.cursors).toHaveLength(2);
    const fifty = slack([() => ok(page(1, 50), "CUR2")]);
    expect((await listSlackChannels(fifty.fetch, TOKEN, TEAM, undefined, clock())).channels).toHaveLength(50);
    expect(fifty.cursors).toHaveLength(1);
  });

  it("makes at most 10 Slack calls however many pages are empty after filtering, and returns where it stopped", async () => {
    const s = slack(Array.from({ length: 15 }, (_, index) => () => ok(page(index * 5, 5, 4), `CUR${index + 1}`)));
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, clock());
    expect(s.cursors).toHaveLength(SLACK_PICKER_MAX_CALLS);
    expect(answer.channels).toHaveLength(SLACK_PICKER_MAX_CALLS);
    expect(answer.nextCursor).toBe(`CUR${SLACK_PICKER_MAX_CALLS}`);
    expect(s.left()).toBe(5);
  });

  it("an empty list is an empty answer, not a failure; a call cap with nothing visible returns empty with the cursor", async () => {
    const empty = slack([() => ok([], "")]);
    expect(await listSlackChannels(empty.fetch, TOKEN, TEAM, undefined, clock())).toEqual({ channels: [] });
    const hidden = slack(Array.from({ length: 12 }, (_, index) => () => ok(page(index, 3, 3), `CUR${index + 1}`)));
    expect(await listSlackChannels(hidden.fetch, TOKEN, TEAM, undefined, clock())).toEqual({ channels: [], nextCursor: `CUR${SLACK_PICKER_MAX_CALLS}` });
  });

  it("a Slack error or a bad page fails the request (nothing partial is invented)", async () => {
    const refused = slack([() => new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 200 })]);
    await expect(listSlackChannels(refused.fetch, TOKEN, TEAM, undefined, clock())).rejects.toThrow();
    const second = slack([() => ok(page(1, 10), "CUR2"), () => new Response("no", { status: 500 })]);
    await expect(listSlackChannels(second.fetch, TOKEN, TEAM, undefined, clock())).rejects.toThrow();
  });
});

describe("the picker and Slack's rate limits", () => {
  const limited = (seconds: string | null) => () => new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: seconds === null ? {} : { "retry-after": seconds } });

  it("waits Retry-After and asks the same page again; the retry counts as a call", async () => {
    const c = clock();
    const s = slack([limited("2"), () => ok(page(1, 60), "CUR2")]);
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, "CUR1", c);
    expect(c.sleep).toHaveBeenCalledExactlyOnceWith(2000);
    expect(s.cursors).toEqual(["CUR1", "CUR1"]);
    expect(answer.channels).toHaveLength(60);
  });

  it("waits one second when Retry-After is missing or not a number", async () => {
    for (const header of [null, "soon", "-3", "0"]) {
      const c = clock();
      const s = slack([limited(header), () => ok(page(1, 60), "")]);
      await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, c);
      expect(c.sleep).toHaveBeenCalledExactlyOnceWith(1000);
    }
  });

  it("returns what it has, with the unread page's cursor, when the wait no longer fits the time budget", async () => {
    const c = clock();
    const s = slack([() => ok(page(1, 10), "CUR2"), limited("60"), () => ok(page(11, 60), "")]);
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, c);
    expect(c.sleep).not.toHaveBeenCalled();
    expect(answer.channels).toHaveLength(10);
    expect(answer.nextCursor).toBe("CUR2");
    expect(s.left()).toBe(1);
  });

  it("fails when the very first page is rate limited past the budget (nothing to return)", async () => {
    const c = clock();
    const s = slack([limited("60")]);
    await expect(listSlackChannels(s.fetch, TOKEN, TEAM, undefined, c)).rejects.toThrow();
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it("a Slack that keeps rate limiting stops at the call cap, not forever", async () => {
    const c = clock();
    const s = slack(Array.from({ length: 20 }, () => limited("1")));
    await expect(listSlackChannels(s.fetch, TOKEN, TEAM, undefined, c)).rejects.toThrow();
    expect(s.cursors.length).toBeLessThanOrEqual(SLACK_PICKER_MAX_CALLS);
  });

  it("stops reading once the time budget is spent, even with calls left", async () => {
    const c = clock();
    const s = slack(Array.from({ length: 5 }, (_, index) => () => { c.advance(6_000); return ok(page(index * 5, 5, 4), `CUR${index + 1}`); }));
    const answer = await listSlackChannels(s.fetch, TOKEN, TEAM, undefined, c);
    expect(s.cursors).toHaveLength(2);
    expect(answer.channels).toHaveLength(2);
    expect(answer.nextCursor).toBe("CUR2");
  });
});

describe("the picker through the sign-in Lambda's invoke", () => {
  it("answers the paged list under the reply's own bounds", async () => {
    const s = slack([() => ok(page(1, 49), "CUR2"), () => ok(page(50, 200), "CUR3")]);
    const secrets = { putToken: async () => undefined, dropToken: async () => undefined, readToken: async () => TOKEN };
    const reply = await handleSlackInstallRequest({ appClient: async () => ({}), secrets, fetch: s.fetch }, { kind: "slack-install", op: "channels", companyId: "org_aaaaaaaaaaaaaaaaaaaa", teamId: TEAM });
    expect(reply).toMatchObject({ ok: true, nextCursor: "CUR3" });
    expect((reply as { channels: unknown[] }).channels).toHaveLength(249);
  });
});
