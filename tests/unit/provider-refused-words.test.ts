// The gateway answers a request the AI provider refused as invalid (Bedrock's 400 ValidationException) with a 502 `provider_error` and one fixed sentence. Code carries it as a fixed class
// (`request-rejected ProviderRefused`, 502) and a person reads plain words, never the provider's text. Any other 502 stays an outage. These words only word the end of the call: whether a call is sent again is
// decided by what the gateway says of a provider error answer (a separate change), never by these words.
import { describe, expect, it } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { PROVIDER_REFUSED_DETAIL, PROVIDER_REFUSED_MESSAGE, PROVIDER_REFUSED_SIGNAL, PROVIDER_REFUSED_WORDS } from "../../packages/contracts/src/provider-refused.js";
import { customerErrorWords, modelFailureWords } from "../../packages/contracts/src/failure-words.js";
import { PROVIDER_REFUSED } from "../../packages/model-gateway/src/rovara-ai-call.js";
import { createConfiguredModelRuntime, GATEWAY_5XX_RETRY, RELEASED_FAULT_HEADER } from "../../packages/model-runtime/src/index.js";
import { gatewayProviderRefusedBody } from "../../packages/model-runtime/src/provider-failure.js";
import { describeModelCallNote, modelFailureNextAction, sanitizeModelCallEvent } from "../../packages/worker/src/model-call-monitor.js";
import { modelCallView } from "../../packages/broker/src/developer/model-call-view.js";
// A gateway 5xx is sent again after a short wait; these tests do not wait.
GATEWAY_5XX_RETRY.delaysMs = [0, 0];

const MODEL = "claude-sonnet-5";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const refusedBody = { error: { type: "provider_error", message: PROVIDER_REFUSED_MESSAGE } };
const answered = (body: unknown) => Response.json(body, { status: 502, headers: { [RELEASED_FAULT_HEADER]: "1" } });

async function runCall(reply: () => Response) {
  let calls = 0;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, { fetch: (async () => { calls++; return reply(); }) as unknown as typeof fetch, onUsage: () => undefined, proxy: { baseUrl: "https://gateway.example", apiKey: "one-task-token", route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL },
    gatewayPricing: async () => ({ rateQuote: { source: { kind: "rovara_ai", id: "rovara-ai", provider: "bedrock" } }, runPrice: { sourceId: "rovara-ai", provider: "bedrock" } }) as never } });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context);
  return { message, calls: () => calls };
}

describe("the gateway's fixed provider-refused sentence", () => {
  it("is the same words in the gateway (which imports no contract) and in the contracts", () => {
    expect(PROVIDER_REFUSED.message).toBe(PROVIDER_REFUSED_MESSAGE);
    expect(PROVIDER_REFUSED).toMatchObject({ status: 502, code: "provider_error" });
  });

  it("is read whole, only under provider_error", () => {
    expect(gatewayProviderRefusedBody(JSON.stringify(refusedBody))).toBe(true);
    for (const text of ["", "not json", "[]", JSON.stringify({ error: { type: "provider_error", message: "provider unavailable" } }), JSON.stringify({ error: { type: "api_error", message: PROVIDER_REFUSED_MESSAGE } }), JSON.stringify({ error: { type: "provider_error", message: `${PROVIDER_REFUSED_MESSAGE} secret-prompt` } })]) {
      expect(gatewayProviderRefusedBody(text), text).toBe(false);
    }
  });
});

describe("model-runtime", () => {
  it("ends a provider-refused 502 in Code's fixed sentence", async () => {
    const { message } = await runCall(() => answered(refusedBody));
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe(`Model source request failed; ${PROVIDER_REFUSED_DETAIL}`);
  });

  it("leaves any other 502 an outage", async () => {
    const { message } = await runCall(() => answered({ error: { type: "provider_error", message: "provider unavailable" } }));
    expect(message.errorMessage).toBe("Model source request failed; upstream unavailable; check provider status before retrying");
  });

  it("words the call by its LAST answer: a refused answer followed by an outage reads as the outage", async () => {
    let sent = 0;
    const { message } = await runCall(() => answered(++sent === 1 ? refusedBody : { error: { type: "provider_error", message: "provider unavailable" } }));
    expect(message.errorMessage).toBe("Model source request failed; upstream unavailable; check provider status before retrying");
  });
});

describe("the worker's note, the broker's view and the failure words", () => {
  const failed = (errorMessage: string) => sanitizeModelCallEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", provider: "rovara-route", errorMessage } });

  it("the sentence is request-rejected ProviderRefused HTTP 502, with a plain next step", () => {
    const note = failed(`Model source request failed; ${PROVIDER_REFUSED_DETAIL}`)?.modelCall;
    expect(note).toMatchObject({ outcome: "failed", class: "request-rejected", signal: PROVIDER_REFUSED_SIGNAL, status: 502 });
    if (note?.outcome !== "failed") throw new Error("not failed");
    expect(describeModelCallNote(note)).toBe("the model call failed: request-rejected ProviderRefused HTTP 502 attempt 1");
    expect(modelFailureNextAction(note)).toBe("retry the step");
  });

  it("another sentence, or this one with more words, keeps the ordinary class", () => {
    expect(failed("Model source request failed; upstream unavailable; check provider status before retrying")?.modelCall).not.toMatchObject({ signal: PROVIDER_REFUSED_SIGNAL });
    expect(failed(`Model source request failed; ${PROVIDER_REFUSED_DETAIL} extra`)?.modelCall).not.toMatchObject({ signal: PROVIDER_REFUSED_SIGNAL });
  });

  it("the stored error reads as one plain sentence, and the broker's view says the same", () => {
    const stored = "RUNTIME_UNAVAILABLE: the model call failed: request-rejected ProviderRefused HTTP 502 attempt 1; retry the step";
    expect(customerErrorWords(stored)).toBe(`${PROVIDER_REFUSED_WORDS} Retry the step.`);
    expect(modelFailureWords("the model call failed: request-rejected ProviderRefused HTTP 502 attempt 1; retry the step", "planning")).toBe("The AI provider refused the request (Rovara is fixing this). Retry the step.");
    const view = modelCallView({ modelCall: { outcome: "failed", class: "request-rejected", signal: PROVIDER_REFUSED_SIGNAL, status: 502, attempt: 1 } });
    expect(view).toEqual({ kind: "error", text: "The AI provider refused the request (Rovara is fixing this). Retry the step." });
  });
});
