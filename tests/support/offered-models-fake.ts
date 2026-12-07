// A fake of the model gateway's offered-models answer (contract: OfferedAgentModels). The list is Cloud's gateway as of 2026-11-16 (Rovara's AI on): the Claude engine names, then
// ROVARA_AI_US_CONVERSE_MODELS, each named by the exact id that is called. A test changes a company's list with `set`, makes it fail with `fail`, or answers something that is not the contract with `answer`.
import { agentModelIdentity, type OrgId } from "@agentx/contracts";
import type { OfferedModelsReader } from "../../packages/broker/src/core-host/gateway-model-selection.js";

export const GATEWAY_CLAUDE_MODELS = ["claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"] as const;
export const GATEWAY_CONVERSE_MODELS = [
  "qwen.qwen3-coder-480b-a35b-v1:0", "qwen.qwen3-coder-30b-a3b-v1:0", "qwen.qwen3-235b-a22b-2507-v1:0", "mistral.devstral-2-123b", "mistral.mistral-large-3-675b-instruct",
  "deepseek.v3-v1:0", "moonshotai.kimi-k2.5", "zai.glm-5", "zai.glm-4.7", "us.amazon.nova-2-lite-v1:0", "openai.gpt-oss-120b-1:0", "openai.gpt-oss-20b-1:0", "us.amazon.nova-pro-v1:0",
] as const;
export const GATEWAY_OFFERED_MODELS: readonly string[] = [...GATEWAY_CLAUDE_MODELS, ...GATEWAY_CONVERSE_MODELS];

/** `retired`: models the gateway reports as shut down by their maker (the provider's own dates, as data); `retiring`: still-offered models with a day. Absent: the answer is as it always was. Every model carries a made-up list price (higher for a later name):
 * the gateway sends each model's price to a reader that asks for the facts, and the pick rule orders models by what a job costs. `attestedFor`: also attest who serves the models (Rovara's AI serves them), as a gateway with a reviewer row does. */
export const offeredAnswer = (names: readonly string[], extra: { retired?: ReadonlyArray<{ model: string; on: string; replacement?: string }>; retiring?: Readonly<Record<string, { on: string; replacement?: string }>> } = {}, attestedFor?: OrgId) => ({
  version: 1, models: names.map((model, at) => ({ model, price: { inputUsdPerMillion: 1 + at, outputUsdPerMillion: 5 + at }, ...(extra.retiring?.[model] === undefined ? {} : { retiring: { ...extra.retiring[model] } }) })), ...(extra.retired === undefined ? {} : { retired: extra.retired.map((row) => ({ ...row })) }),
  // The gateway also says who serves the models (attestation of the company's connections).
  ...(attestedFor === undefined || !/^org_[0-9a-z]{20}$/u.test(attestedFor) ? {} : { reviewerAccess: { companyId: attestedFor, companyLimitUsd: 100, models: names.slice(0, 1).map((model) => ({ model, provider: agentModelIdentity(model).provider, ...(agentModelIdentity(model).provider === "openai" ? { ownKey: true as const } : {}) })) } }),
});

export interface FakeOfferedModels extends OfferedModelsReader {
  /** The companies asked, in order. */
  readonly asked: OrgId[];
  /** This company's list from now on (the default is the whole gateway list). */
  set(companyId: OrgId, names: readonly string[]): void;
  /** From now on the answer also attests who serves the models (Rovara's AI serves them), as a gateway with a reviewer row does; off by default (an older gateway attests nothing). */
  attest(on?: boolean): void;
  /** Every read fails (with a message that names a host, which must never reach a caller). */
  fail(failing?: boolean): void;
  /** Every read answers this (not the contract), or the list again when undefined. */
  answer(value: unknown): void;
  /** Every read never answers. */
  hang(hanging?: boolean): void;
}

export function createFakeOfferedModels(): FakeOfferedModels {
  const lists = new Map<string, readonly string[]>();
  const asked: OrgId[] = [];
  let failing = false, hanging = false, attesting = false;
  let fixed: { value: unknown } | undefined;
  return {
    asked,
    set: (companyId, names) => { lists.set(companyId, names); },
    attest: (on = true) => { attesting = on; },
    fail: (value = true) => { failing = value; },
    answer: (value) => { fixed = value === undefined ? undefined : { value }; },
    hang: (value = true) => { hanging = value; },
    async offered(companyId) {
      asked.push(companyId);
      if (hanging) return new Promise(() => undefined);
      if (failing) throw new Error("connect ECONNREFUSED gateway.internal.example:443");
      if (fixed !== undefined) return fixed.value;
      return offeredAnswer(lists.get(companyId) ?? GATEWAY_OFFERED_MODELS, {}, attesting ? companyId : undefined);
    },
  };
}
