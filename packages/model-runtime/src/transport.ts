import type { Api, AnthropicMessagesCompat, OpenAICompletionsCompat, OpenAIResponsesCompat } from "@earendil-works/pi-ai";
import { canonicalModelName, type KeyedModelProvider } from "@agentx/contracts";

// Shared by the coding runtime (index.ts) and the governed e2e route (e2e-provider-invoke.ts), so both reach a keyed
// provider the same way. Neither imports the other.

/** How each keyed provider reaches its API through Pi. OpenRouter adds its routing policy. */
export const TRANSPORTS = {
  openrouter: { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" },
  anthropic: { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  openai: { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
} as const satisfies Record<KeyedModelProvider, { api: Api; baseUrl: string }>;

/**
 * The request each provider gets on Pi 1.0 (spec 050 Ruling 7). Pi records prompt changes as
 * mid-conversation system messages, which a model would receive after the old prompt; without them Pi
 * collapses the transcript into one leading, current prompt, as 0.85.1 sent (a resumed Slack turn
 * changes the orchestrator's cwd every turn). OpenRouter also sends no x-session-id header, as on
 * 0.85.1. Anthropic's catalog lists server-side fallback models for some Claude models; AgentX never
 * lets another model answer for the one requested, so they are dropped (spec 054 FR-003).
 * Pi 1.5.1 turns Anthropic message threads on by default for api.anthropic.com: the server keeps the conversation and
 * each request sends only the new messages. Rovara sends the whole conversation every time, so threads are off here.
 */
export function requestCompat(provider: KeyedModelProvider, compat: unknown) {
  if (provider === "openrouter") return { ...(compat as OpenAICompletionsCompat | undefined), sendSessionAffinityHeaders: false, supportsMidConvoSystemMessages: false };
  if (provider === "anthropic") {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop the server-side fallbacks
    const { allowedFallbackModels: _fallbacks, ...rest } = (compat ?? {}) as AnthropicMessagesCompat;
    return { ...rest, supportsMidConvoSystemMessages: false, supportsMessageThreads: false };
  }
  return { ...(compat as OpenAIResponsesCompat | undefined), supportsMidConvoSystemMessages: false };
}

/**
 * The request an Anthropic-format model gets when it is sent to Rovara's model gateway (every payer: Rovara's AI, a company's own Bedrock, its own Anthropic key or an endpoint),
 * not to api.anthropic.com. It is requestCompat("anthropic") plus no managed effort (CLAUDE-BETA-1207): Pi 1.5.2 marks the Claude 5.5 and Fable models `supportsMidConvoEffort`, and for those it
 * sends the betas `mid-conversation-output-config-2026-07-01` and `thinking-binding-controls-2026-08-01`, role:"system" output_config messages in `messages`, and `thinking.block_binding`.
 * The gateway's guard (model-gateway guard.ts ALLOWED_BETAS) refuses any other beta with 400 invalid_request, and Bedrock does not take those betas, so the whole call was refused.
 * With the flag off Pi sends the ordinary form: adaptive thinking with `output_config.effort` set to the step's level. A direct Anthropic key (requestCompat alone) is not behind that guard and is unchanged.
 */
export function gatewayAnthropicCompat(compat: unknown) {
  // Pi sends no temperature to a model that manages effort per turn (anthropic-messages.js buildParams: `supportsMidConvoEffort !== true`), and a Fable row does not say supportsTemperature:false
  // (its thinking cannot be turned off, so a temperature beside it can be refused). Turning the flag off must not start sending one (the action classifier asks for temperature 0).
  const managedEffort = (compat as { supportsMidConvoEffort?: unknown } | undefined)?.supportsMidConvoEffort === true;
  return { ...requestCompat("anthropic", compat), supportsMidConvoEffort: false, ...(managedEffort ? { supportsTemperature: false } : {}) };
}


/**
 * The canonical names (contracts `canonicalModelName`) of the six reasoning models that need their earlier reasoning sent back on the next turn of a tool loop:
 * DeepSeek V3.2, Kimi K2 Thinking, Kimi K3, Kimi K3.1, MiniMax M2.5 and Amazon Ergo 1.0 (ROVARA-AI-REASONING-CARRYOVER). Rovara's gateway returns their reasoning as Anthropic
 * `thinking` blocks with no signature, because Bedrock sends none for them. (Ergo's encrypted reasoning arrives as `redacted_thinking` blocks, which Pi's Anthropic client
 * already sends back whole; only its readable reasoning, if any, needs this.)
 */
const UNSIGNED_REASONING_MODELS: ReadonlySet<string> = new Set(["deepseek-v3-2", "kimi-k2-thinking", "kimi-k3", "kimi-k3-1", "minimax-m2-5", "ergo-1-0"]);

/**
 * Whether a routed model's catalog name is one of those six. For them only, Pi is told (`allowEmptySignature`) to send an unsigned thinking block back as a
 * `thinking` block with an empty signature. Without it Pi's Anthropic client turns the block into a plain text block (pi-ai anthropic-messages.js, convertMessages),
 * which the model would read as part of its visible reply and not as its own reasoning. Every other model keeps Pi's rule: Anthropic itself refuses an empty signature.
 */
export function carriesUnsignedReasoning(catalogName: string): boolean {
  return UNSIGNED_REASONING_MODELS.has(canonicalModelName({ provider: "amazon-bedrock", modelId: catalogName }));
}
