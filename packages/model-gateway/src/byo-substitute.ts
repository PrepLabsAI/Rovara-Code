// The answers model on a company's OWN Bedrock when the install's answers model is not one the connection picked (owner decision 2026-12-07): the cheapest Claude model the connection allows,
// so every own-Bedrock company gets answers with no admin step. One rule for both places that must agree: the gateway's call (answers-byo.ts) and the signed rate quote the hosted answers and the Slack chat sign
// into the token (rate-quote.ts), because a signed run price names the one model it covers and the call is refused if the two ever pick differently. Reads only price rows; holds no secret.
import type { BedrockConnection } from "./bedrock-byo.js";
import { dearerPrice, resolvePrice, type PriceSource } from "./price.js";
import { BEDROCK_CLAUDE_ID } from "@preplabsai/rovara-gateway-client/bedrock-model-ids";
import { byoServable } from "./rovara-ai-call.js";

/** The agent name of a Claude model (the connection's allow-list key); anything else is never a substitute. */
const CLAUDE_NAME = /^claude-[a-z0-9-]{1,80}$/u;
type Picked = Pick<BedrockConnection, "models" | "allowGlobal">;

/** Whether the connection carries this model by name and can send it. */
export const byoUsable = (connection: Picked, name: string): boolean => Object.hasOwn(connection.models, name) && byoServable(connection.models[name]!, connection.allowGlobal);

/**
 * The name of the cheapest Claude model of the connection, or undefined when it has none that can be sent (the caller then keeps `byo_model`). Only Claude ids that can be sent are considered; non-Claude models are
 * ignored. Cost is the call's own price (the dearer of the Bedrock row and the Anthropic row of each name for the id, as the money core prices the call), input plus output per million. A model whose price is only an
 * estimate, or under operator review, ranks after every known price. Ties break on the name, in code-unit order, so the pick never depends on the order the connection lists its models.
 */
export async function cheapestClaude(connection: Picked, prices: PriceSource, signal?: AbortSignal): Promise<string | undefined> {
  const names = new Map<string, string[]>();
  for (const [name, id] of Object.entries(connection.models)) {
    if (CLAUDE_NAME.test(name) && BEDROCK_CLAUDE_ID.test(id) && byoServable(id, connection.allowGlobal)) names.set(id, [...(names.get(id) ?? []), name]);
  }
  const ranked: Array<{ name: string; known: boolean; cost: number }> = [];
  for (const [id, aliases] of names) {
    let price = await resolvePrice(prices, "bedrock", id, undefined, signal);
    for (const alias of aliases) price = dearerPrice(price, await resolvePrice(prices, "anthropic", alias, undefined, signal));
    ranked.push({ name: aliases.sort()[0]!, known: (!price.estimated || price.knownTokenPrice === true) && price.operatorReview !== true, cost: price.inputMicrosPerMTok + price.outputMicrosPerMTok });
  }
  ranked.sort((a, b) => Number(!a.known) - Number(!b.known) || a.cost - b.cost || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return ranked[0]?.name;
}
