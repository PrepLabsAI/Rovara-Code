// L2-2 PR 18c (DEC 254o b): Slack company mode's one factory, the Slack Lambda's export, the broker's link-notice invoke, DeveloperIdentity's directory and the token
// cache's removal. A half-configured Lambda builds nothing. #1650: there is no legacy path any more, so the Slack Lambda's split by team (slack-company-split.ts, with its
// team reader) is gone and so are its tests; without the factory's inputs a consumer serves Slack nothing.
import { describe, expect, it, vi } from "vitest";
import { IMPLICIT_COMPANY_ID } from "@agentx/contracts";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { answerSlackLinkNotice, isSlackLinkNoticeEvent, slackCompanyDependenciesFromEnvironment } from "../../packages/broker/src/aws/slack-company-wiring.js";
import { slackLinkNotice } from "../../packages/broker/src/aws/slack-person.js";
import { createSlackWorkspaceTokens } from "../../packages/broker/src/aws/slack-workspace-tokens.js";
import { createWorkspaceSlackDirectory } from "../../packages/broker/src/aws/developer-identity.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const INSTALL = "T0INSTALL0", OTHER = "T0BBBBBBB", USER = "U0SHARED00";
const ON = { SLACK_COMPANY_WORKSPACES: "enabled", COMPANY_SIGNIN: "enabled", STATE_TABLE_NAME: "agentx-staging-state", AGENTX_ENV: "staging", SLACK_TEAM_ID: INSTALL };
const clients = (send: { (command: never): Promise<unknown> } = vi.fn(async (): Promise<unknown> => ({}))) => ({ documentClient: { send }, dynamo: { send }, secrets: { send } });

describe("the factory", () => {
  it("builds nothing unless the Lambda is fully configured (#1614: no switch to turn it off)", () => {
    expect(slackCompanyDependenciesFromEnvironment({ ...ON, SLACK_COMPANY_WORKSPACES: "disabled", COMPANY_SIGNIN: undefined }, clients())).toBeDefined();
    for (const off of [{ STATE_TABLE_NAME: "" }, { AGENTX_ENV: "" }, { AGENTX_ENV: "Bad/Env" }, { SLACK_TEAM_ID: "" }, { SLACK_TEAM_ID: "E0GRID000" }]) {
      const send = vi.fn();
      expect(slackCompanyDependenciesFromEnvironment({ ...ON, ...off }, clients(send)), JSON.stringify(off)).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    }
    const wiring = slackCompanyDependenciesFromEnvironment(ON, clients())!;
    expect(wiring.companies).toBeUndefined();
    expect(slackCompanyDependenciesFromEnvironment({ ...ON, DEVELOPER_SIGNIN_TABLE_NAME: "signin" }, clients())!.companies).toBeDefined();
  });

  // #1650: a project is only ever a company's; no company (or the built-in one) has none, and the old unscoped PROJECT# read is gone.
  it("reads no project without a named company, and refuses odd names before any read", async () => {
    const send = vi.fn(async (): Promise<unknown> => ({ Items: [{ pk: "PROJECT#payments", sk: "REV#000000000002", companyId: B }] }));
    const wiring = slackCompanyDependenciesFromEnvironment(ON, clients(send))!;
    expect(await wiring.workspaces.getProject("payments", undefined as unknown as string)).toBeUndefined();
    expect(await wiring.workspaces.getProject("payments", IMPLICIT_COMPANY_ID)).toBeUndefined();
    for (const bad of ["", "a#b", "x".repeat(201), 7 as unknown as string]) expect(await wiring.workspaces.getProject(bad, A)).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("DEC 254zzz80 (R2-F1 lane 1 review M2): a NAMED company's project is read from its own revisions, keys plus companyId and candidate only (the IAM grant's exact attributes)", async () => {
    const rows: Record<string, unknown[]> = {
      [`ORG#${A}#PROJECT#payments`]: [{ pk: `ORG#${A}#PROJECT#payments`, sk: "REV#000000000003", candidate: true }, { pk: `ORG#${A}#PROJECT#payments`, sk: "REV#000000000002" }],
      [`ORG#${A}#PROJECT#drift`]: [{ pk: `ORG#${A}#PROJECT#drift`, sk: "REV#000000000001", companyId: B }],
      [`ORG#${A}#PROJECT#waiting`]: [{ pk: `ORG#${A}#PROJECT#waiting`, sk: "REV#000000000001", candidate: true }],
    };
    const send = vi.fn(async (command: never): Promise<unknown> => ({ Items: rows[String((command as { input: { ExpressionAttributeValues: Record<string, unknown> } }).input.ExpressionAttributeValues[":pk"])] ?? [] }));
    const wiring = slackCompanyDependenciesFromEnvironment(ON, clients(send))!;
    expect(await wiring.workspaces.getProject("payments", A)).toEqual({ companyId: A });
    const input = (send.mock.calls[0] as unknown as [{ input: Record<string, unknown> }])[0].input;
    expect(input).toMatchObject({ ProjectionExpression: "pk, sk, companyId, candidate", ScanIndexForward: false, ConsistentRead: true, ExpressionAttributeValues: { ":pk": `ORG#${A}#PROJECT#payments`, ":revision": "REV#" } });
    // Another company's partition holds nothing; a row naming another company and a project with only a waiting candidate are not the company's.
    expect(await wiring.workspaces.getProject("payments", B)).toBeUndefined();
    expect(await wiring.workspaces.getProject("drift", A)).toBeUndefined();
    expect(await wiring.workspaces.getProject("waiting", A)).toBeUndefined();
  });

  it("reads the token from this environment's per-company secret, through the team's binding; another team never gets the install token", async () => {
    const names: string[] = [];
    const send = vi.fn(async (command: { input: Record<string, unknown> }): Promise<unknown> => {
      const input = command.input;
      if (typeof input.SecretId === "string") {
        names.push(input.SecretId);
        if (input.SecretId === `agentx/staging/slack-workspaces/${B}/${OTHER}`) return { SecretString: JSON.stringify({ botToken: slackTokens("b").bot }) };
        throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      }
      const key = input.Key as { pk: string } | undefined;
      if (key?.pk === `SLACK_TEAM#${OTHER}`) return { Item: { pk: `SLACK_TEAM#${OTHER}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: OTHER, companyId: B, boundAt: "2026-11-17T00:00:00.000Z", boundBy: "operator" } };
      return {};
    });
    const wiring = slackCompanyDependenciesFromEnvironment(ON, clients(send))!;
    expect(await wiring.workspaces.tokenForCompany(B, OTHER)).toBe(slackTokens("b").bot);
    expect(await wiring.workspaces.tokenForCompany(A, OTHER)).toBeUndefined();
    expect(names).toEqual([`agentx/staging/slack-workspaces/${B}/${OTHER}`]);
    // #1650: the install's team bound to no company is no company's: no secret is read for it, not even the install's.
    expect(await wiring.workspaces.tokenForCompany(A, INSTALL)).toBeUndefined();
    expect(names).toEqual([`agentx/staging/slack-workspaces/${B}/${OTHER}`]);
  });

  it("#1649: the install's own team reads the install's Slack app secret when its company has no token, whatever company it is bound to; no other team or company ever does", async () => {
    const names: string[] = [];
    const binding = (team: string, companyId: string) => ({ Item: { pk: `SLACK_TEAM#${team}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: team, companyId, boundAt: "2026-11-17T00:00:00.000Z", boundBy: "operator" } });
    const send = vi.fn(async (command: { input: Record<string, unknown> }): Promise<unknown> => {
      const input = command.input;
      if (typeof input.SecretId === "string") {
        names.push(input.SecretId);
        if (input.SecretId === "agentx/staging/slack") return { SecretString: JSON.stringify({ signingSecret: "s", botToken: slackTokens("install").bot }) };
        throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      }
      const key = input.Key as { pk: string } | undefined;
      if (key?.pk === `SLACK_TEAM#${INSTALL}`) return binding(INSTALL, installCompany);
      if (key?.pk === `SLACK_TEAM#${OTHER}`) return binding(OTHER, B);
      return {};
    });
    // #1650: still bound to the built-in company (an install never moved), it is no company's: no token and no secret read.
    let installCompany = IMPLICIT_COMPANY_ID;
    const wiring = slackCompanyDependenciesFromEnvironment(ON, clients(send))!;
    expect(await wiring.workspaces.tokenForCompany(IMPLICIT_COMPANY_ID, INSTALL)).toBeUndefined();
    expect(names).toEqual([]);
    // Bound to the install's own company by init or upgrade (#1612): the same token, through that company. A fresh wiring (the token cache is per process).
    installCompany = A;
    names.length = 0;
    const moved = slackCompanyDependenciesFromEnvironment(ON, clients(send))!;
    expect(await moved.workspaces.tokenForCompany(A, INSTALL)).toBe(slackTokens("install").bot);
    expect(names).toEqual([`agentx/staging/slack-workspaces/${A}/${INSTALL}`, "agentx/staging/slack"]);
    expect(await moved.workspaces.tokenForCompany(IMPLICIT_COMPANY_ID, INSTALL)).toBeUndefined();
    // Another company's team (no company secret here) never falls back to the install token; nor does a company asking for the install's team.
    names.length = 0;
    expect(await wiring.workspaces.tokenForCompany(B, OTHER)).toBeUndefined();
    expect(await wiring.workspaces.tokenForCompany(B, INSTALL)).toBeUndefined();
    expect(names).not.toContain("agentx/staging/slack");
  });

  it("#1649: every consumer gets the install token for the install's team, with no flag to ask for it (root wiring)", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("../../packages/broker/src/aws/broker.ts", import.meta.url), "utf8");
    const calls = source.match(/slackCompanyDependenciesFromEnvironment\(process\.env, \{[^}]*\}/gu) ?? [];
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("installToken");
  });

  it("builds link URLs only from the given origin, and hands a no-write consumer's notice to the broker", async () => {
    const linkNotice = vi.fn(async () => "link your account: Open in Rovara: https://x");
    const wiring = slackCompanyDependenciesFromEnvironment(ON, { ...clients(), linkOrigin: "https://api.example.test/v1/auth", linkNotice })!;
    expect(wiring.workspaces.linkUrl("ab/c")).toBe("https://api.example.test/review/link/ab%2Fc");
    expect(() => slackCompanyDependenciesFromEnvironment(ON, clients())!.workspaces.linkUrl("x")).toThrow();
    // A malformed issuer never stops the consumer from starting: it only has no link origin.
    expect(() => slackCompanyDependenciesFromEnvironment(ON, { ...clients(), linkOrigin: "not a url" })!.workspaces.linkUrl("x")).toThrow("no link origin");
    const store = new MemoryDocumentStore(); const put = vi.spyOn(store, "put");
    expect(await slackLinkNotice({ workspaces: { ...wiring.workspaces, store } }, OTHER, USER)).toBe("link your account: Open in Rovara: https://x");
    expect(linkNotice).toHaveBeenCalledWith(OTHER, USER);
    expect(put).not.toHaveBeenCalled();
  });
});

describe("the broker's link notice for the Slack Lambda", () => {
  const workspaces = () => ({ store: new MemoryDocumentStore(), getProject: async () => ({ companyId: B }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
    requireCompany: async (team: string): Promise<string> => { if (team === OTHER) return B; throw Error("private"); },
    tokenForEvent: async () => ({ companyId: B, token: slackTokens("b").bot }) });
  it("issues one notice per person per interval from the broker's own store", async () => {
    const deps = { workspaces: workspaces() };
    const first = await answerSlackLinkNotice(deps, { source: "agentx.slack-link-notice", teamId: OTHER, userId: USER });
    expect(first.text).toMatch(/^To use Rovara from Slack, link your Slack account to your Rovara account: <https:\/\/example\.test\/review\/link\/[^|]+\|Link my account> \(expires in 10 minutes\)$/u);
    expect(await answerSlackLinkNotice(deps, { source: "agentx.slack-link-notice", teamId: OTHER, userId: USER })).toEqual({});
  });
  it("gives one empty answer for anything wrong, and nothing without the company path", async () => {
    expect(await answerSlackLinkNotice({}, { source: "agentx.slack-link-notice", teamId: OTHER, userId: USER })).toEqual({});
    for (const bad of [{ teamId: "T0UNBOUND", userId: USER }, { teamId: OTHER, userId: "nope" }, { teamId: "E0GRID000", userId: USER }, { teamId: OTHER, userId: USER, extra: 1 }]) {
      expect(await answerSlackLinkNotice({ workspaces: workspaces() }, { source: "agentx.slack-link-notice", ...bad } as never), JSON.stringify(bad)).toEqual({});
    }
    // Never a delegate loop: the broker's own workspaces are used even if a linkNotice is attached.
    const delegate = vi.fn(async () => "loop");
    expect((await answerSlackLinkNotice({ workspaces: { ...workspaces(), linkNotice: delegate } }, { source: "agentx.slack-link-notice", teamId: OTHER, userId: USER })).text).toMatch(/^To use Rovara from Slack, link your Slack account/u);
    expect(delegate).not.toHaveBeenCalled();
    expect(isSlackLinkNoticeEvent({ source: "agentx.slack-link-notice", requestContext: {} })).toBe(false);
  });
});

describe("the broker side", () => {
  it("answers the link-notice invoke only where the company path exists", async () => {
    const { loadSlackBroker, createBroker } = await import("../support/slack-broker.js");
    await loadSlackBroker();
    const h = createBroker();
    const answer = await h.handler({ source: "agentx.slack-link-notice", teamId: OTHER, userId: USER });
    // The gated branch would answer 200 with the "slack-link-notice" request id; off, the event is not served by it at all.
    expect(answer.body).not.toContain("slack-link-notice");
  });
});

describe("the Slack Lambda's export", () => {
  // #1650: one handler for every team; without the factory's inputs it has no company dependencies and serves Slack nothing.
  it("is one handler, with the company dependencies and the token cache's removal hook when the factory's inputs are there and none without", async () => {
    const { createAwsSlackHandlerFromEnvironment } = await import("../../packages/broker/src/aws/slack-ingress.js");
    const made: Array<Record<string, unknown>> = [];
    const make = (company: Record<string, unknown>) => { made.push(company); const handler = async () => ({ statusCode: 200, headers: {}, body: "" }); return handler as never; };
    createAwsSlackHandlerFromEnvironment({ ...ON, STATE_TABLE_NAME: "", BROKER_FUNCTION_NAME: "broker" }, make as never);
    expect(made).toEqual([{}]);
    made.length = 0;
    createAwsSlackHandlerFromEnvironment({ ...ON, BROKER_FUNCTION_NAME: "broker" }, make as never);
    expect(made).toHaveLength(1);
    expect(Object.keys(made[0]!).sort()).toEqual(["onWorkspaceRemoved", "workspaces"]);
    made.length = 0;
    // No broker to issue notices: no company dependencies.
    createAwsSlackHandlerFromEnvironment({ ...ON, BROKER_FUNCTION_NAME: "" }, make as never);
    expect(made).toEqual([{}]);
  });

  it("drops the cached token only after the broker accepted the removal", async () => {
    const { brokerWorkspaceRemoved } = await import("../../packages/broker/src/aws/slack-ingress.js");
    vi.stubEnv("BROKER_FUNCTION_NAME", "broker");
    const forget = vi.fn();
    const reply = (statusCode: number) => ({ Payload: Buffer.from(JSON.stringify({ statusCode, body: "{}" })) });
    const removal = { source: "agentx.slack-workspace-removed", teamId: OTHER, reason: "app_uninstalled", eventTime: 1 } as const;
    await expect(brokerWorkspaceRemoved(forget, { send: async () => reply(500) }).workspaceRemoved!(removal)).rejects.toThrow();
    expect(forget).not.toHaveBeenCalled();
    await brokerWorkspaceRemoved(forget, { send: async () => reply(200) }).workspaceRemoved!(removal);
    expect(forget).toHaveBeenCalledWith(OTHER);
    vi.unstubAllEnvs();
  });
});

describe("DeveloperIdentity's workspace directory", () => {
  const workspaces = { requireCompany: async (team: string) => (team === OTHER ? B : A), tokenForCompany: async () => slackTokens("b").bot };
  it("#1649: serves the install's team through its company like any other team, refuses an unscoped read, and gives each team its own directory", async () => {
    const directory = createWorkspaceSlackDirectory({ workspaces, fetch: vi.fn() as never, now: Date.now });
    await expect(directory(undefined)).rejects.toThrow("This Slack workspace is not available.");
    const install = await directory({ companyId: A, teamId: INSTALL });
    const own = await directory({ companyId: B, teamId: OTHER });
    expect(own).not.toBe(install);
    await expect(directory({ companyId: A, teamId: OTHER })).rejects.toThrow("This Slack workspace is not available.");
  });
  // #1650: no legacy directory to fall back to; without company workspaces every read is refused.
  it("refuses every read without company workspaces", async () => {
    const directory = createWorkspaceSlackDirectory({ fetch: vi.fn() as never, now: Date.now });
    await expect(directory(undefined)).rejects.toThrow("This Slack workspace is not available.");
    await expect(directory({ companyId: A, teamId: INSTALL })).rejects.toThrow("This Slack workspace is not available.");
  });
});

describe("the token cache on removal", () => {
  it("forgets only the removed team, so the next call reads the binding and secret again", async () => {
    const readSecret = vi.fn(async () => JSON.stringify({ botToken: slackTokens("b").bot }));
    const company = { [OTHER]: B, T0CCCCCCC: A } as Record<string, string>;
    const tokens = createSlackWorkspaceTokens({ bindings: { requireCompany: async (team) => company[team]! }, environment: "staging", readSecret });
    await tokens.tokenForEvent(OTHER); await tokens.tokenForEvent("T0CCCCCCC");
    await tokens.tokenForEvent(OTHER); await tokens.tokenForEvent("T0CCCCCCC");
    expect(readSecret).toHaveBeenCalledTimes(2);
    tokens.forget!(OTHER);
    await tokens.tokenForEvent(OTHER); await tokens.tokenForEvent("T0CCCCCCC");
    expect(readSecret).toHaveBeenCalledTimes(3);
    tokens.forget!("not a team");
    expect(readSecret).toHaveBeenCalledTimes(3);
  });
});
