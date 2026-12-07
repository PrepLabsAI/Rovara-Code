// DATA, not logic: the models each closed maker sells now and the list prices of the ones the installed model catalog does not carry yet. Read only by maker-reference.ts, which prices and orders them for the setup's proposal.
// The model id lint (scripts/settings-lints.ts) exempts this file by name (MODEL_DATA_FILES), so a maker's new model is one more row here and no baseline entry.

/**
 * The models each closed maker sells now, dearest first (the gateway's own seeds: offered-models.ts ANTHROPIC_KEY_AGENT_MODELS and OPENAI_KEY_AGENT_MODELS). Not a rule about names: the proposal reads the prices of these
 * and nothing else about them. A test holds every row priced.
 */
export const MAKER_REFERENCE_MODELS: readonly string[] = Object.freeze([
  "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
  "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna",
]);

/** Published list prices (USD per million tokens) of models the installed catalog does not list yet: OpenAI's pricing page, 2026-12-07 (Sol $2 in / $10 out, Astra $8 / $40); cache prices at the catalog's own ratios for the same family. */
export const NOT_IN_CATALOG: Readonly<Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>> = Object.freeze({
  "gpt-6.2-sol": Object.freeze({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
  "gpt-6.2-astra": Object.freeze({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }),
});
