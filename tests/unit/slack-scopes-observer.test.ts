// Code API 1.30: Slack's `x-oauth-scopes` header on a bot call keeps the install's recorded scopes current. The two places Rovara calls Slack with a bot token tell one observer; the
// token reader (slack-workspace-tokens.ts) turns that into at most one write per install in ten minutes, and only for a token it loaded itself.
import { afterEach, describe, expect, it, vi } from "vitest";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
import { slackWeb } from "../../packages/broker/src/plugins/channel/slack/web.js";
import { observeSlackScopes } from "../../packages/broker/src/plugins/channel/slack/scopes-observer.js";
import { setSlackScopesObserver, slackWebFetch } from "../../packages/broker/src/aws/slack-web.js";
import { SCOPES_WRITE_INTERVAL_MS, createSlackWorkspaceTokens } from "../../packages/broker/src/aws/slack-workspace-tokens.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa";
const TEAM = "T0AAAAAAA";
const OTHER = "T0BBBBBBB";
const answer = (header: string | undefined) => (async () => new Response(JSON.stringify({ ok: true, team_id: TEAM, user_id: "UBOT0001" }), { headers: header === undefined ? {} : { "x-oauth-scopes": header } })) as typeof fetch;

afterEach(() => { setSlackScopesObserver(undefined); });

describe("the observer", () => {
  it("hears the token and header of a Web API call through the broker's transport and the channel plugin's, and only when there is one", async () => {
    const heard: Array<[string, string]> = [];
    setSlackScopesObserver((token, header) => heard.push([token, header]));
    await slackWebFetch("auth.test", slackTokens("a").bot, {}, answer("chat:write,commands"));
    await slackWebFetch("auth.test", slackTokens("a").bot, {}, answer(undefined));
    await slackWebFetch("auth.test", slackTokens("a").bot, {}, answer(""));
    await slackWeb({ botToken: async () => slackTokens("b").bot, fetch: answer("im:history") }).authTest();
    expect(heard).toEqual([[slackTokens("a").bot, "chat:write,commands"], [slackTokens("b").bot, "im:history"]]);
  });
  it("never changes a call's answer: a throwing observer, a response with no headers and no observer at all are all fine", async () => {
    setSlackScopesObserver(() => { throw new Error("observer broke"); });
    const response = await slackWebFetch("auth.test", slackTokens("a").bot, {}, answer("chat:write"));
    expect(await response.json()).toMatchObject({ ok: true });
    expect(() => observeSlackScopes("t", {})).not.toThrow();
    setSlackScopesObserver(undefined);
    expect((await slackWebFetch("auth.test", slackTokens("a").bot, {}, answer("chat:write"))).ok).toBe(true);
  });
  it("hands the previous observer back, so a test can restore it", () => {
    const first = vi.fn();
    expect(setSlackScopesObserver(first)).toBeUndefined();
    expect(setSlackScopesObserver(undefined)).toBe(first);
  });
});

describe("the token reader's throttle", () => {
  function world(onScopes: (workspace: { companyId: string; teamId: string }, scopes: readonly string[]) => Promise<boolean>) {
    let time = 0;
    const tokens = createSlackWorkspaceTokens({ environment: "test", bindings: { requireCompany: async (team: string) => (team === TEAM || team === OTHER ? A : (() => { throw new Error("none"); })()) },
      readSecret: async () => JSON.stringify({ botToken: slackTokens("a").bot }), now: () => time, onScopes });
    return { tokens, advance: (ms: number) => { time += ms; } };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("tells onScopes the sorted scopes of a token it loaded, once per install in ten minutes, and not again for what it just wrote", async () => {
    const onScopes = vi.fn(async () => true);
    const h = world(onScopes);
    const token = (await h.tokens.tokenForCompany(A, TEAM))!;
    h.tokens.observeScopes!(token, "commands, chat:write,chat:write");
    await flush();
    expect(onScopes).toHaveBeenCalledTimes(1);
    expect(onScopes).toHaveBeenCalledWith({ companyId: A, teamId: TEAM }, ["chat:write", "commands"]);
    h.tokens.observeScopes!(token, "chat:write,commands");
    h.advance(SCOPES_WRITE_INTERVAL_MS);
    h.tokens.observeScopes!(token, "commands,chat:write");
    await flush();
    expect(onScopes).toHaveBeenCalledTimes(1);
    h.advance(1);
    h.tokens.observeScopes!(token, "chat:write");
    h.tokens.observeScopes!(token, "chat:write,users:read");
    await flush();
    expect(onScopes).toHaveBeenCalledTimes(2);
    expect(onScopes).toHaveBeenLastCalledWith({ companyId: A, teamId: TEAM }, ["chat:write"]);
  });
  it("is one clock per install, so another install's call is not held back", async () => {
    const onScopes = vi.fn(async () => true);
    const h = world(onScopes);
    const token = (await h.tokens.tokenForCompany(A, TEAM))!;
    h.tokens.observeScopes!(token, "chat:write");
    await h.tokens.tokenForCompany(A, OTHER);
    await flush();
    expect(onScopes).toHaveBeenCalledTimes(1);
  });
  it("ignores a token it did not load, a header naming no scope, and a reader with no onScopes; a failed or refused write is tried again after the interval", async () => {
    const onScopes = vi.fn(async () => false);
    const h = world(onScopes);
    h.tokens.observeScopes!(slackTokens("stranger").bot, "chat:write");
    const token = (await h.tokens.tokenForCompany(A, TEAM))!;
    h.tokens.observeScopes!(token, " , NOT A SCOPE");
    await flush();
    expect(onScopes).not.toHaveBeenCalled();
    h.tokens.observeScopes!(token, "chat:write");
    await flush();
    h.advance(SCOPES_WRITE_INTERVAL_MS);
    h.tokens.observeScopes!(token, "chat:write");
    await flush();
    expect(onScopes).toHaveBeenCalledTimes(2);
    const failing = world(async () => { throw new Error("AccessDenied"); });
    const other = (await failing.tokens.tokenForCompany(A, TEAM))!;
    expect(() => failing.tokens.observeScopes!(other, "chat:write")).not.toThrow();
    await flush();
    const silent = createSlackWorkspaceTokens({ environment: "test", bindings: { requireCompany: async () => A }, readSecret: async () => JSON.stringify({ botToken: slackTokens("a").bot }) });
    const quiet = (await silent.tokenForCompany(A, TEAM))!;
    expect(() => silent.observeScopes!(quiet, "chat:write")).not.toThrow();
  });
  it("forgets which install a token was for when the team's cached token is dropped", async () => {
    const onScopes = vi.fn(async () => true);
    const h = world(onScopes);
    const token = (await h.tokens.tokenForCompany(A, TEAM))!;
    h.tokens.forget!(TEAM);
    h.tokens.observeScopes!(token, "chat:write");
    await flush();
    expect(onScopes).not.toHaveBeenCalled();
  });
});

describe("a refused or failed scopes write", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  function logged(onScopes: (workspace: { companyId: string; teamId: string }, scopes: readonly string[]) => Promise<boolean>, log?: (entry: Record<string, unknown>) => void) {
    const entries: Array<Record<string, unknown>> = [];
    const tokens = createSlackWorkspaceTokens({ environment: "test", bindings: { requireCompany: async () => A }, readSecret: async () => JSON.stringify({ botToken: slackTokens("a").bot }),
      onScopes, log: log ?? ((entry) => entries.push(entry)) });
    return { tokens, entries };
  }

  it("is logged once, structured, by the error's name and the AWS error's name, and never with the token or the header's scopes", async () => {
    const h = logged(async () => { throw Object.assign(new Error("the update failed: AccessDeniedException"), { name: "DocumentStoreError", code: "unavailable" }); });
    const token = (await h.tokens.tokenForCompany(A, TEAM))!;
    h.tokens.observeScopes!(token, "chat:write,commands");
    await flush();
    expect(h.entries).toStrictEqual([{ event: "slack.scopes_refresh_failed", companyId: A, teamId: TEAM, errorName: "DocumentStoreError", errorCode: "unavailable", awsError: "AccessDeniedException" }]);
    expect(JSON.stringify(h.entries)).not.toContain(token);
    expect(JSON.stringify(h.entries)).not.toContain("chat:write");
  });
  it("never breaks or waits for the Slack call it rides on: a write that never settles, a synchronous throw and a throwing log are all invisible to the caller", async () => {
    const never = logged(() => new Promise<boolean>(() => undefined));
    const token = (await never.tokens.tokenForCompany(A, TEAM))!;
    expect(never.tokens.observeScopes!(token, "chat:write")).toBeUndefined();
    const sync = logged(() => { throw new Error("thrown before a promise"); });
    const syncToken = (await sync.tokens.tokenForCompany(A, TEAM))!;
    expect(() => sync.tokens.observeScopes!(syncToken, "chat:write")).not.toThrow();
    expect(sync.entries).toHaveLength(1);
    const loud = logged(async () => { throw new Error("denied"); }, () => { throw new Error("log broke"); });
    const loudToken = (await loud.tokens.tokenForCompany(A, TEAM))!;
    expect(() => loud.tokens.observeScopes!(loudToken, "chat:write")).not.toThrow();
    await flush();
    // The same through the transport: the answer of the Slack call is the one Slack gave.
    setSlackScopesObserver((heardToken, header) => loud.tokens.observeScopes!(heardToken, header));
    const response = await slackWebFetch("auth.test", loudToken, {}, answer("chat:write,users:read"));
    expect(await response.json()).toMatchObject({ ok: true });
  });
});

