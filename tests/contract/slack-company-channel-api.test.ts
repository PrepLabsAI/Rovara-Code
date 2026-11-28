// DEC 254y(3), L2-2 PR 18e: Slack company mode in the channel API's Lambda. #1650: every Slack workspace reaches Rovara through its company, so there is no per-tenant split
// left: each Slack piece is made once, with the company wiring, and fails closed for a team no company holds; with no wiring at all each piece is made with no company and refuses.
import { describe, expect, it, vi } from "vitest";
import { slackBindingKey, type ChannelAction, type InboundMessage, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  channelApiSlackCompany, channelApiSlackPieces, companySlackSpaceBinding, createChannelApiLambda, type ChannelApiSlackMakers,
} from "../../packages/broker/src/aws/channel-api-lambda.js";
import { createAwsSlackChatGptFinish, slackCompanyActionSurface } from "../../packages/broker/src/aws/slack-channel-presses.js";
import type { SlackCompanyWiring } from "../../packages/broker/src/aws/slack-company-wiring.js";
import type { HandedOffChatGptFinish } from "../../packages/broker/src/aws/slack-chatgpt.js";
import { type BuiltInSpaceBinding, type ChannelActionSurface, type ChannelSurface } from "../../packages/broker/src/aws/channel-ingress.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const INSTALL = "T0INSTALL0", OTHER = "T0OTHER000", UNKNOWN = "T0UNKNOWN0", USER = "U0PERSON00", CHANNEL = "C0CHANNEL0", TS = "1700000000.000001";
const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const REFUSED = "This Slack workspace is not available.";

function message(actorTenant: unknown = INSTALL, conversationTenant: unknown = actorTenant): InboundMessage {
  return {
    version: 2, channel: "slack", eventId: "Ev0001", text: "hello", receivedAt: "2026-11-17T12:00:00.000Z",
    conversation: { channel: "slack", tenant: conversationTenant, space: CHANNEL, thread: TS },
    actor: { channel: "slack", tenant: actorTenant, userId: USER },
  } as InboundMessage;
}
function action(actorTenant: unknown = INSTALL, conversationTenant: unknown = actorTenant, withConversation = true): ChannelAction {
  return {
    version: 1, channel: "slack", eventId: "action-1", actionId: "agentx_details", value: "details", receivedAt: "2026-11-17T12:00:00.000Z",
    actor: { channel: "slack", tenant: actorTenant, userId: USER },
    ...(withConversation ? { conversation: { channel: "slack", tenant: conversationTenant, space: CHANNEL, thread: TS } } : {}),
  } as ChannelAction;
}
function finishEvent(teamId: unknown = INSTALL): HandedOffChatGptFinish {
  return { source: "agentx.slack-interactivity", action: "chatgpt-finish", teamId, userId: USER, channel: CHANNEL, threadTs: TS, callbackUrl: "https://example.test/cb", viewId: "V0VIEW0001" } as HandedOffChatGptFinish;
}
function wiring(): SlackCompanyWiring {
  const workspaces = {
    store: new MemoryDocumentStore(), getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
    requireCompany: async (team: string): Promise<string> => { if (team !== INSTALL && team !== OTHER) throw new Error("private-directory-cause"); return team === INSTALL ? A : B; },
    tokenForEvent: async (team: string) => ({ companyId: team === INSTALL ? A : B, token: "token" }),
    tokenForCompany: async () => "token",
  };
  return { workspaces, companies: { companyOf: async () => A }, forget: vi.fn() };
}

describe("the company press surface", () => {
  it("an unknown team fails closed: refused, the handler never runs, no cause shown", async () => {
    const next = vi.fn<ChannelActionSurface>(async () => ({ statusCode: 200, body: "handled" }));
    const w = wiring();
    const answer = await slackCompanyActionSurface({ workspaces: w.workspaces, companies: w.companies! }, next)(action(UNKNOWN), { projectName: "payments" });
    expect(answer?.body).toBe(JSON.stringify({ error: REFUSED }));
    expect(answer?.body).not.toContain("private-directory-cause"); expect(answer?.body).not.toContain(UNKNOWN);
    expect(next).not.toHaveBeenCalled();
  });

  it("#1650: with no Slack company wiring every press is refused, and the handler never runs", async () => {
    const next = vi.fn<ChannelActionSurface>(async () => ({ statusCode: 200, body: "handled" }));
    for (const team of [INSTALL, OTHER, UNKNOWN]) {
      expect((await slackCompanyActionSurface({}, next)(action(team), { projectName: "payments" }))?.body, team).toBe(JSON.stringify({ error: REFUSED }));
    }
    expect(next).not.toHaveBeenCalled();
  });
});

describe("the ChatGPT finish", () => {
  it("#1650: ChatGPT is connected on the website in a company, so a handed-off finish is refused for every team, with or without the company wiring", async () => {
    const w = wiring();
    for (const company of [undefined, { workspaces: w.workspaces, companies: w.companies! }]) {
      const finish = createAwsSlackChatGptFinish(company);
      for (const team of [INSTALL, OTHER, UNKNOWN]) expect(await finish(finishEvent(team)), team).toBe("refused");
    }
  });
});

describe("a Slack channel's binding for the channel ingress", () => {
  const binding = (companyId: OrgId) => ({ ...slackBindingKey(companyId, INSTALL, CHANNEL), entityType: "SLACK_BINDING", teamId: INSTALL, channelId: CHANNEL, projectName: "payments", updatedAt: "2026-11-17T12:00:00.000Z" });
  const read = (reader: BuiltInSpaceBinding, db: FakeDynamoDb, tenant = INSTALL) => reader({ channel: "slack", tenant, space: CHANNEL }, { documentClient: db, tableName: "state" });

  it("with no company there is no reader: a Slack channel is bound nowhere", () => {
    expect(companySlackSpaceBinding()).toBeUndefined();
  });

  it("reads only the team's company's own partition: the removed unscoped row, another company's row, or a team no company holds is unbound", async () => {
    const w = wiring();
    const reader = companySlackSpaceBinding({ workspaces: w.workspaces, companies: w.companies! })!;
    const db = new FakeDynamoDb();
    db.set({ pk: `SLACK_BINDING#${INSTALL}`, sk: `CHANNEL#${CHANNEL}`, entityType: "SLACK_BINDING", teamId: INSTALL, channelId: CHANNEL, projectName: "payments", updatedAt: "2026-11-17T12:00:00.000Z" });
    db.set(binding(B));
    expect(await read(reader, db)).toBeUndefined();
    db.set(binding(A));
    expect(await read(reader, db)).toEqual({ channel: "slack", tenant: INSTALL, space: CHANNEL, projectName: "payments", updatedAt: "2026-11-17T12:00:00.000Z" });
    expect(await read(reader, db, UNKNOWN)).toBeUndefined();
  });
});

function makers() {
  const made: Record<"router" | "presses" | "finish" | "binding", unknown[][]> = { router: [], presses: [], finish: [], binding: [] };
  const routers: Array<ReturnType<typeof vi.fn<ChannelSurface>>> = [], presses: Array<ReturnType<typeof vi.fn<ChannelActionSurface>>> = [], finishes: Array<ReturnType<typeof vi.fn>> = [];
  const m: ChannelApiSlackMakers = {
    router: (...args: unknown[]) => { made.router.push(args); const i = routers.length; const s = vi.fn<ChannelSurface>(async () => ({ statusCode: 200, body: `router-${i}` })); routers.push(s); return s; },
    presses: (...args: unknown[]) => { made.presses.push(args); const i = presses.length; const s = vi.fn<ChannelActionSurface>(async () => ({ statusCode: 200, body: `presses-${i}` })); presses.push(s); return s; },
    finish: (...args: unknown[]) => { made.finish.push(args); const f = vi.fn(async () => "refused" as const); finishes.push(f); return f; },
    binding: (...args: unknown[]) => { made.binding.push(args); return undefined; },
  };
  return { m, made, routers, presses, finishes };
}

describe("no company wiring", () => {
  it("each piece is made with no company (so it refuses) and returned as it is", () => {
    const { m, made, routers, presses, finishes } = makers();
    const pieces = channelApiSlackPieces(m, undefined);
    expect(pieces.router()).toBe(routers[0]); expect(pieces.presses()).toBe(presses[0]); expect(pieces.finish()).toBe(finishes[0]); expect(pieces.binding()).toBeUndefined();
    expect(made).toEqual({ router: [[]], presses: [[]], finish: [[]], binding: [[]] });
  });
  it.each([
    ["no switches", {}],
    ["no State table", { SLACK_COMPANY_WORKSPACES: "enabled", COMPANY_SIGNIN: "enabled", BROKER_FUNCTION_NAME: "broker" }],
  ])("%s: no company wiring", (_name, env) => {
    expect(channelApiSlackCompany({ AGENTX_ENV: "staging", SLACK_TEAM_ID: INSTALL, ...env })).toBeUndefined();
  });
  it("fully configured: the company wiring, whose link notices the broker issues", () => {
    const w = channelApiSlackCompany({ SLACK_COMPANY_WORKSPACES: "enabled", COMPANY_SIGNIN: "enabled", BROKER_FUNCTION_NAME: "broker", STATE_TABLE_NAME: "state", AGENTX_ENV: "staging", SLACK_TEAM_ID: INSTALL, AWS_REGION: "us-west-2" });
    expect(w).toBeDefined(); expect(Object.keys(w?.workspaces ?? {})).toContain("linkNotice");
  });
  it("the Lambda: the finish is made once with no company and its answer is passed back unchanged; no company wiring is asked twice", async () => {
    const { m, made } = makers(); const companyOf = vi.fn(() => undefined);
    const run = createChannelApiLambda({ BUILT_IN_ADAPTER: "enabled" }, m, companyOf);
    expect(await run(finishEvent(OTHER))).toEqual({ outcome: "refused" });
    expect(await run(finishEvent(INSTALL))).toEqual({ outcome: "refused" });
    expect(made.finish).toEqual([[]]); expect(companyOf).toHaveBeenCalledTimes(1);
  });
  it("the Lambda, built-in adapter off: the finish throws today's error and nothing is made", async () => {
    const { m, made } = makers(); const companyOf = vi.fn(() => wiring());
    const run = createChannelApiLambda({}, m, companyOf);
    await expect(run(finishEvent())).rejects.toThrow("Slack does not go through the channel API here");
    expect(made).toEqual({ router: [], presses: [], finish: [], binding: [] }); expect(companyOf).not.toHaveBeenCalled();
  });
});

describe("with the company wiring", () => {
  it("each piece is made once, with the company, and takes every team's messages and presses, the install's own included", async () => {
    const { m, made, routers, presses } = makers(); const w = wiring(); const forget = vi.spyOn(w, "forget");
    const pieces = channelApiSlackPieces(m, w);
    const router = pieces.router(), press = pieces.presses();
    pieces.finish(); pieces.binding();
    for (const piece of ["router", "presses", "finish", "binding"] as const) expect(made[piece], piece).toEqual([[expect.objectContaining({ workspaces: w.workspaces, companies: w.companies })]]);
    (made.router[0]![0] as { onWorkspaceRemoved: (team: string) => void }).onWorkspaceRemoved(OTHER);
    expect(forget).toHaveBeenCalledWith(OTHER);
    expect((await router(message(), { projectName: "p" })).body).toBe("router-0");
    expect((await router(message(OTHER), { projectName: "p" })).body).toBe("router-0");
    expect((await press(action(), {}))?.body).toBe("presses-0");
    expect((await press(action(UNKNOWN), {}))?.body).toBe("presses-0");
    expect(routers).toHaveLength(1); expect(presses).toHaveLength(1);
    expect(routers[0]).toHaveBeenCalledTimes(2); expect(presses[0]).toHaveBeenCalledTimes(2);
  });
});
