// Which provider a company's learning calls go to, and on which model (the OpenAI learning path: gateway-learning-wire.ts).
//
//   The source   The company's saved AI choice, read from the gateway (`records.read`, company-records-gateway.ts): the same record the gateway's own source resolution (agent-ai.ts `resolveAgentSource`) reads
//                on every learning call. Learning goes to the company's FIRST choice only (the gateway's learning route ignores the fallback order too).
//                  chosen rovara | anthropic_key   Anthropic Messages. The gateway itself admits Rovara-paid AI there (company-billed, inside the company's caps) or the company's own key.
//                  chosen openai_key               OpenAI Chat Completions, on the company's own OpenAI key (and the gateway admits that path only for a company that selected it).
//                  none                            no saved choice (the gateway sends `{state:"none"}` with NO source): the gateway's default source, which only the Anthropic path serves (a company's own
//                                                  Anthropic key, else company-billed Rovara AI). Exactly what these companies did before this client had two paths.
//                  chosen, any other source (own Bedrock, OpenRouter, an own endpoint, a source this code does not know)   undefined: the call pauses as `no_provider`, as the gateway's Anthropic path did.
//                  unreadable (the gateway's `{state:"unreadable"}`, also NO source: the stored record is not this company's or names an unknown source)   a FAULT (this function throws). Before, the
//                                                  Anthropic path's own source read threw there and answered 503, an ordinary failure with nothing held or sent; this is the same outcome, reached without a call. It is never a
//                                                  route to another provider and never a pause (a broken record is not the company's choice).
//                Never a silent fall back: a source this client cannot speak to is a pause, never another provider's path.
//   The models   The company cannot choose a learning model on OpenAI (the company's learning model setting is a Claude engine name), so Code names one per call, from the models the gateway offers an OpenAI company
//                (offered-models.ts OPENAI_KEY_AGENT_MODELS: gpt-6.2-sol, gpt-6.1-terra). The reflector writes the lessons people read, so it gets gpt-6.2-sol; the judges answer one short JSON
//                verdict (60 to about 400 tokens) over text that is already cleaned, so they get gpt-6.1-terra, the cheaper one ($1 in, $5 out per million: developers.openai.com/api/docs/pricing). Until 2026-12-11 these were gpt-5 and gpt-5-mini,
//                which OpenAI shuts down that day (replacements named by OpenAI: developers.openai.com/api/docs/deprecations).
import type { CompanyRecordsGateway } from "./company-records-gateway.js";
import type { LearningProvider } from "../lessons/gateway-learning-wire.js";

/** The learning calls' purposes (PipelineModel's). */
export type LearningPurpose = "reflect" | "judge" | "distill" | "outcome";

/** One OpenAI model per purpose. */
export const OPENAI_LEARNING_MODELS: Readonly<Record<LearningPurpose, string>> = Object.freeze({ reflect: "gpt-6.2-sol", distill: "gpt-6.2-sol", judge: "gpt-6.1-terra", outcome: "gpt-6.1-terra" });

/** The provider the saved AI choice learns on, or undefined when no path serves it. Throws for a record that does not read (a fault, see above). */
export function learningProviderOfChoice(ai: { source?: unknown; state?: unknown }): LearningProvider | undefined {
  if (ai.state === "none") return "anthropic";
  if (ai.state !== "chosen") throw new Error("the company's AI choice does not read");
  if (ai.source === "rovara" || ai.source === "anthropic_key") return "anthropic";
  return ai.source === "openai_key" ? "openai" : undefined;
}

/** Reads the company's learning provider from the gateway's company records. A read that fails throws (a fault, never a pause); a source no path serves answers undefined. */
export function companyLearningProvider(gateway: Pick<CompanyRecordsGateway, "read">): (companyId: string) => Promise<LearningProvider | undefined> {
  return async (companyId) => learningProviderOfChoice((await gateway.read(companyId)).ai);
}
