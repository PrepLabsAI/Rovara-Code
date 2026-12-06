// The two wire shapes of the gateway's learning route (learning-route.ts): Anthropic Messages (`/v1/learning/messages`) and OpenAI Chat Completions (`/v1/learning/openai/chat/completions`).
// A learning call is plain text in and text out (the reflector, the curator's judge, the outcome judge), so each shape is one request builder and one answer reader and nothing else. The pause
// words, the token and the `mdl` binding are the same on both paths and live in gateway-learning.ts.
//
// Gemini (and Vertex) would be a third entry, but they are not the same pattern: the model is in the URL path (`.../models/<model>:generateContent`), the body is `contents` and `systemInstruction`, and
// the gateway checks the Vertex project and location against the connection. Not built here.

/** The providers this client can speak to on the learning route. */
export const LEARNING_PROVIDERS = ["anthropic", "openai"] as const;
export type LearningProvider = (typeof LEARNING_PROVIDERS)[number];
export const LEARNING_MESSAGES_PATH = "/v1/learning/messages";
export const LEARNING_OPENAI_PATH = "/v1/learning/openai/chat/completions";

/** What a learning call is (the pipeline model's request, text only). */
export interface LearningWireCall { system: string; user: string; maxOutputTokens: number }
/** What a readable answer holds: the text, and the model the provider says answered (checked by the caller). */
export interface LearningWireAnswer { text: string; model: unknown }
export interface LearningWire {
  path: string;
  headers: Readonly<Record<string, string>>;
  request(model: string, call: LearningWireCall): Record<string, unknown>;
  /** The answer's text, or undefined when the body is not an answer of this shape (a failed call). */
  read(body: Record<string, unknown> | undefined): LearningWireAnswer | undefined;
}

/**
 * OpenAI's gpt-5 models count their hidden reasoning inside `max_completion_tokens`: the outcome judge's 60-token ceiling would be spent before the first word of the answer. Minimal effort keeps the
 * whole ceiling for the answer (the gateway's guard allows it: learning-openai.ts EFFORTS).
 */
export const LEARNING_OPENAI_EFFORT = "minimal";
/**
 * The effort a learning call asks for, by model. gpt-5 models: minimal (above). The GPT-6 models do not list `minimal` (their efforts are none, low, medium, high, xhigh, max; developers.openai.com/api/docs/models,
 * checked 2026-12-06): gpt-6.1-terra and gpt-6-luna take `none` (the judges keep their whole 60 to 400 token ceiling for the verdict), gpt-6.2-sol rejects `none` and gets `low`. Any other model: `low`, which every GPT-6 model takes.
 */
export function learningOpenAiEffort(model: string): string {
  if (/^gpt-6(?:\.\d+)?-(?:terra|luna)$/u.test(model)) return "none";
  return model.startsWith("gpt-5") ? LEARNING_OPENAI_EFFORT : "low";
}

const record = (value: unknown): Record<string, unknown> | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

const messages: LearningWire = {
  path: LEARNING_MESSAGES_PATH,
  headers: { "anthropic-version": "2023-06-01" },
  request: (model, call) => ({ model, max_tokens: call.maxOutputTokens, system: call.system, messages: [{ role: "user", content: call.user }] }),
  read(body) {
    const blocks = Array.isArray(body?.content) ? body.content as unknown[] : undefined;
    if (blocks === undefined || blocks.some((block) => record(block) === undefined)) return undefined;
    const text = (blocks as Array<{ type?: unknown; text?: unknown }>).filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("");
    return { text, model: body?.model };
  },
};

const chat: LearningWire = {
  path: LEARNING_OPENAI_PATH,
  headers: {},
  request: (model, call) => ({
    model, max_completion_tokens: call.maxOutputTokens, reasoning_effort: learningOpenAiEffort(model),
    messages: [{ role: "system", content: call.system }, { role: "user", content: call.user }],
  }),
  read(body) {
    // One answer is asked for (no `n`): the first choice's text. A refusal, a tool call or no text at all is not an answer.
    const choices = Array.isArray(body?.choices) ? body.choices as unknown[] : undefined;
    const message = record(record(choices?.[0])?.message);
    return typeof message?.content === "string" ? { text: message.content, model: body?.model } : undefined;
  },
};

export const LEARNING_WIRES: Readonly<Record<LearningProvider, LearningWire>> = { anthropic: messages, openai: chat };
