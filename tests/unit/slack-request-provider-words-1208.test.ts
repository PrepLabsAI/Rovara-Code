// SLACK-UX-1208: the Slack card for a request whose check could not run says WHY when the AI provider itself answered: it refused the request (the gateway's 502 `provider_error`, header
// `x-rovara-provider-error: rejected`) or it stayed busy through every try. Fixed words only, never the provider's text; any other fault keeps the plain "just now" words. The classes and words
// are the model runtime's and the contracts' own (PROVIDER_BUSY_WORDS, PROVIDER_REFUSED_DETAIL), read whole from the runtime's end of the call.
import { beforeAll, describe, expect, it } from "vitest";
import {
  PROVIDER_REFUSED_DETAIL, PROVIDER_REFUSED_MESSAGE, REQUEST_SUGGESTIONS, WORKFLOW_PATH_ANSWER_ACTION, isUncheckedSuggestion, routedChoiceId, suggestionCardMessage, suggestionCardText,
  type SlackRequestMessage, type SlackThread,
} from "../../packages/contracts/src/index.js";
import { GATEWAY_5XX_RETRY, PROVIDER_BUSY_WORDS, PROVIDER_ERROR_HEADER, RELEASED_FAULT_HEADER, createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { createModelRequestRouter, providerFailureOf, type RequestRoute } from "../../packages/orchestrator/src/request-router.js";
import { createChoiceOffer, routeSlackRequest } from "../../packages/slack-service/src/request-routing.js";
import { createDynamoWorkflowChoiceStore } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { StrictSlackWeb } from "../support/strict-slack.js";

const REFUSED_WORDS = "I couldn't check this request: the AI provider refused it. Choose how to handle it.";
const BUSY_WORDS = "I couldn't check this request: the AI provider was busy. Choose how to handle it.";
const PLAIN_WORDS = "I couldn't check this request just now. Choose how to handle it.";
const MODEL = "claude-haiku-4-5";

describe("the card's fixed words", () => {
  it.each([
    ["unchecked_refused", REFUSED_WORDS],
    ["unchecked_busy", BUSY_WORDS],
    ["unchecked", PLAIN_WORDS],
  ] as const)("%s reads exactly as specified, offers all three choices and suggests none", (suggestion, words) => {
    const card = suggestionCardMessage({ choiceId: "c1", requesterId: "U0123456789", suggestion });
    expect(card.text.startsWith(words)).toBe(true);
    expect(suggestionCardText(suggestion)).toContain(words);
    expect(isUncheckedSuggestion(suggestion)).toBe(true);
    expect(REQUEST_SUGGESTIONS).toContain(suggestion);
    const blocks = JSON.stringify(card.blocks);
    expect(blocks).not.toContain("\"style\":\"primary\"");
    expect(blocks).toContain("Only <@U0123456789> can choose.");
    expect(card.text).toContain("Pick a button, or reply `answer`, `quick` or `full`.");
  });

  it("is told apart from a check that did run", () => {
    for (const suggestion of ["small_change", "large_change", "unclear"] as const) expect(isUncheckedSuggestion(suggestion)).toBe(false);
  });
});

describe("the runtime's end of a call is read whole", () => {
  it("reads PROVIDER_BUSY_WORDS as busy and the provider-refused sentence (any source label) as refused", () => {
    expect(providerFailureOf(PROVIDER_BUSY_WORDS)).toBe("busy");
    expect(providerFailureOf(`Model source request failed; ${PROVIDER_REFUSED_DETAIL}`)).toBe("refused");
    expect(providerFailureOf(`Anthropic request failed; ${PROVIDER_REFUSED_DETAIL}`)).toBe("refused");
  });

  it("reads nothing else: not the same words with more, an outage, a timeout, or nothing", () => {
    for (const text of [undefined, "", "Model source request failed; upstream unavailable; check provider status before retrying", `Model source request failed; ${PROVIDER_REFUSED_DETAIL} extra`,
      `${PROVIDER_REFUSED_DETAIL}`, `x; y request failed; ${PROVIDER_REFUSED_DETAIL}`, `${PROVIDER_BUSY_WORDS} more`, "the classifier did not answer within 4000 ms"]) {
      expect(providerFailureOf(text), String(text)).toBeUndefined();
    }
  });
});

describe("the router, on the real model runtime", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  const pricing = { rateQuote: { source: { kind: "rovara_ai", id: "rovara-ai", provider: "bedrock" } }, runPrice: { sourceId: "rovara-ai", provider: "bedrock" } };
  const answers = (reply: () => Response) => async (): Promise<RequestRoute> => {
    const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, { fetch: (async () => reply()) as unknown as typeof fetch, onUsage: () => undefined,
      proxy: { baseUrl: "https://gateway.example", apiKey: "one-task-token", route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL }, gatewayPricing: async () => pricing as never } });
    const route = await createModelRequestRouter({ model: { provider: "rovara-route", modelId: MODEL }, modelRuntime: runtime, timeoutMs: 3_000 });
    return await route("Fix the login typo");
  };
  const refusedAnswer = () => Response.json({ error: { type: "provider_error", message: PROVIDER_REFUSED_MESSAGE } }, { status: 502, headers: { [PROVIDER_ERROR_HEADER]: "rejected", [RELEASED_FAULT_HEADER]: "1" } });
  const busyAnswer = () => Response.json({ error: { type: "provider_error", message: "provider unavailable" } }, { status: 502, headers: { [PROVIDER_ERROR_HEADER]: "transient", [RELEASED_FAULT_HEADER]: "1" } });
  const otherAnswer = () => Response.json({ error: { type: "provider_error", message: "provider unavailable" } }, { status: 502, headers: { [RELEASED_FAULT_HEADER]: "1" } });

  it("a request the AI provider refused is `refused`, still unclear and invalid", async () => {
    expect(await answers(refusedAnswer)()).toEqual({ kind: "unclear", outcome: "invalid", provider: "refused", invalidReason: "provider_error" });
  });

  it("a provider that stayed busy through every try is `busy`", async () => {
    expect(await answers(busyAnswer)()).toEqual({ kind: "unclear", outcome: "invalid", provider: "busy", invalidReason: "provider_error" });
  });

  it("any other fault names no provider", async () => {
    expect(await answers(otherAnswer)()).toEqual({ kind: "unclear", outcome: "invalid", invalidReason: "provider_error" });
    expect(await answers(() => new Response("{}", { status: 401 }))()).toEqual({ kind: "unclear", outcome: "invalid", invalidReason: "provider_error" });
  });
});

describe("the card the thread gets", () => {
  const thread: SlackThread = { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000001" };
  const message: SlackRequestMessage = { version: 1, eventId: "Ev0000002208", thread, userId: "U0123456789", text: "Fix the login typo", receivedAt: "2026-12-08T12:00:00.000Z" };
  const run = async (route: RequestRoute) => {
    const db = new FakeDynamoDb();
    const slack = new StrictSlackWeb({ briefLimit: 1_200 });
    const post = async (target: SlackThread, text: string, blocks?: unknown[]) => slack.post({ channel: target.channelId, threadTs: target.threadTs, text, ...(blocks === undefined ? {} : { blocks }) }).ts;
    const log = () => undefined;
    await routeSlackRequest(message, { route: async () => route, offer: createChoiceOffer({ documentClient: db, tableName: "threads", post, log }), notify: async (target, text) => { await post(target, text); },
      answer: async () => undefined, finish: async () => undefined, log });
    const store = createDynamoWorkflowChoiceStore({ documentClient: db, tableName: "threads" });
    return { card: slack.lastPostWithAction(WORKFLOW_PATH_ANSWER_ACTION), saved: await store.choose({ thread, userId: message.userId, workflowPath: "QUICK" }) };
  };

  it.each([
    [{ kind: "unclear", outcome: "invalid", provider: "refused" }, REFUSED_WORDS, "unchecked_refused"],
    [{ kind: "unclear", outcome: "unavailable", provider: "busy" }, BUSY_WORDS, "unchecked_busy"],
    [{ kind: "unclear", outcome: "invalid" }, PLAIN_WORDS, "unchecked"],
    [{ kind: "unclear", outcome: "timeout" }, PLAIN_WORDS, "unchecked"],
    [{ kind: "unclear", outcome: "unavailable" }, PLAIN_WORDS, "unchecked"],
  ] as const)("%j says its own fixed words, saves the matching suggestion, and a rebuilt card reads the same", async (route, words, suggestion) => {
    const { card, saved } = await run(route);
    expect(card.text.startsWith(words)).toBe(true);
    expect(saved).toMatchObject({ choiceId: routedChoiceId(message.eventId), suggestion });
    expect(suggestionCardMessage({ choiceId: routedChoiceId(message.eventId), requesterId: message.userId, suggestion }).text).toBe(card.text);
  });

  it("a company admin's fix is still named first, even when the provider also answered", async () => {
    const { card } = await run({ kind: "unclear", outcome: "unavailable", refusal: "byoRefused", provider: "refused" });
    expect(card.text).toContain("AWS refused Rovara's use of your company's Bedrock role");
    expect(card.text).not.toContain("the AI provider refused it");
  });

  it("never carries a provider's own text", async () => {
    const { card } = await run({ kind: "unclear", outcome: "invalid", provider: "refused" });
    expect(JSON.stringify(card)).not.toContain("provider unavailable");
    expect(card.text).not.toContain(PROVIDER_REFUSED_MESSAGE);
  });
});
