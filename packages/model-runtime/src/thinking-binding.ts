import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools, toToolDeclaration, type TranscriptMessages } from "@earendil-works/pi-ai/utils/transcript";

// BEDROCK-BUILD-400-1207. A Claude 5.5 model signs each thinking block to the `system` prompt and the `tools` list of the request that produced it. Sent back under another prompt or
// another tool list, the block is refused before any generation: Bedrock's ValidationException "Invalid `signature` in `thinking` block. The block is bound to a different conversation.
// ... The `system` prompt and the `tools` list both differ from when this block was created." A task is one conversation across its steps: Plan writes thinking under the planner's prompt and
// tools, Build then opens the same transcript under its own, and its first call carried the planner's signed thinking. Pi can ask the API to drop such a block itself
// (`thinking.block_binding`), but that needs a beta Bedrock does not take (transport.ts gatewayAnthropicCompat), so the runtime does it: a thinking block is sent only where the prompt and tools
// the request carries are the ones it was made under. Pi records every prompt and tool change as a `system` message in the transcript, so the prompt and tools in force at each reply
// are known by replaying the system messages before it. A dropped block costs the model its earlier reasoning (it still has the visible answer and the tool calls), never the request.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** What a thinking block is bound to: the prompt text and the tool declarations in force after these messages. */
function bindingOf(messages: readonly unknown[]): string {
  return JSON.stringify([getCurrentSystemPrompt(messages as TranscriptMessages), getCurrentTools(messages as TranscriptMessages).map(toToolDeclaration)]);
}

/** Whether a content block is the model's reasoning (readable or redacted: both carry a signature bound the same way). */
const isReasoning = (block: unknown): boolean => isRecord(block) && block["type"] === "thinking";

/**
 * The transcript as it is sent to a Claude 5.5 model: every thinking block made under a prompt or tool list other than the current one is left out. A reply left with nothing is sent as nothing (Pi skips an empty reply).
 * Messages that need no change are the same objects; a transcript with no system message, or none that changed, is returned as it came. Never mutates its input
 * (the stored transcript keeps the reasoning), and a shape it does not know goes through as it came.
 */
export function withoutStaleThinking(context: TranscriptContext): TranscriptContext {
  try { return dropStale(context); } catch { return context; }
}

function dropStale(context: TranscriptContext): TranscriptContext {
  const messages: readonly unknown[] = Array.isArray(context?.messages) ? context.messages : [];
  const roleOf = (message: unknown): unknown => (isRecord(message) ? message["role"] : undefined);
  if (!messages.some((message) => roleOf(message) === "system")) return context;
  const current = bindingOf(messages);
  // The binding in force at each point of the transcript: it changes only at a system message.
  let at = bindingOf([]);
  let changed = false;
  const sent = messages.map((message, index) => {
    if (roleOf(message) === "system") { at = bindingOf(messages.slice(0, index + 1)); return message; }
    if (!isRecord(message) || roleOf(message) !== "assistant" || at === current || !Array.isArray(message["content"]) || !message["content"].some(isReasoning)) return message;
    changed = true;
    return { ...message, content: message["content"].filter((block: unknown) => !isReasoning(block)) };
  });
  return changed ? { ...context, messages: sent } as TranscriptContext : context;
}

/**
 * Whether a model checks that a thinking block still has the prefix it was made under: Claude Sonnet, Opus and Haiku 5.5 and later, Fable and Mythos 5.1 and later (Anthropic "Prefix checks on thinking blocks").
 * Every other model takes its earlier thinking back whatever the prompt or tools now are: Claude 4.x models with manual thinking even need the thinking before a tool call of the last reply (a 400 without it), and
 * a routed non-Claude model's unsigned reasoning is sent back on purpose (carriesUnsignedReasoning). Judged by the catalog name or Bedrock id, `.` and `-` alike.
 */
export const bindsThinking = (modelName: string): boolean => /claude-(?:(?:sonnet|opus|haiku)-5-(?:[5-9]|[1-9]\d)|(?:fable|mythos)-5-[1-9])(?!\d)/u.test(modelName.toLowerCase().replaceAll(".", "-"));

/** The transcript a call sends: an Anthropic-format call to Rovara's model gateway for a model that checks thinking blocks goes without the thinking it no longer fits, any other call as it is. */
/** The model a call is billed and checked as: a routed model's catalog identity, otherwise the model Pi was given. */
const checkedModelName = (route: { identity: { modelId: string } } | undefined, model: { id: string }): string => route?.identity.modelId ?? model.id;
export const transcriptSentTo = (provider: string, viaGateway: boolean | undefined, route: { identity: { modelId: string } } | undefined, model: { id: string }, context: TranscriptContext): TranscriptContext => (provider === "anthropic" && viaGateway === true && bindsThinking(checkedModelName(route, model)) ? withoutStaleThinking(context) : context);
