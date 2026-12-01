// What the gateway answers when it probes a company's Bedrock role or Vertex credential, as its signed service calls carry it (and as the
// gateway's bedrock-byo-sessions.ts and product-vertex-token.ts return it): one definition, so the two ends read the same words.
import type { BedrockModelCheck } from "./bedrock-byo.js";

export type ProbeResult = "ok" | "too_open" | "refused" | "unavailable";
export const PROBE_RESULTS: readonly ProbeResult[] = ["ok", "too_open", "refused", "unavailable"];
export interface BedrockProbe { result: ProbeResult; models?: Record<string, BedrockModelCheck> }
