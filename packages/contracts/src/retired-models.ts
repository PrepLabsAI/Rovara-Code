// (The gateway keeps its own copy in packages/model-gateway/src/retired-models.ts, because that package imports no contracts; a test holds the two equal.)
// Models a provider has switched off (or has dated to switch off). One table, read by the gateway (its refusal words, which seeds are still offered)
// and by Code (the words a person reads when a company's saved model is retired). A retired model stays READABLE here, with its date and the
// provider's own named replacement, so a company still set to it gets an explained switch suggestion, never a bare "not available".
// Source for the OpenAI rows: https://developers.openai.com/api/docs/deprecations (checked 2026-12-06): gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3
// and o3-pro shut down 2026-12-11, with the replacements below. Replacement ids are OpenAI's API names.
export interface RetiredAgentModel {
  /** The first day the provider no longer serves the model (UTC midnight, `YYYY-MM-DD`). */
  readonly shutdownOn: string;
  /** The provider's own named replacement, an id the gateway offers. */
  readonly replacement: string;
  /** What to call the date in words, for the person reading. */
  readonly shutdownWords: string;
}

export const RETIRED_AGENT_MODELS: Readonly<Record<string, RetiredAgentModel>> = Object.freeze({
  "gpt-5": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6.2-sol", shutdownWords: "11 December 2026" }),
  "gpt-5-mini": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6.1-terra", shutdownWords: "11 December 2026" }),
  "gpt-5-nano": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6-luna", shutdownWords: "11 December 2026" }),
  "gpt-5-pro": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6.2-sol", shutdownWords: "11 December 2026" }),
  "o3": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6.2-sol", shutdownWords: "11 December 2026" }),
  "o3-pro": Object.freeze({ shutdownOn: "2026-12-11", replacement: "gpt-6.2-sol", shutdownWords: "11 December 2026" }),
});

/** The retirement row of a model name (OpenAI's name, or Rovara's name for it), or undefined for a model that is not on the retired list. */
export function retiredAgentModel(name: string): (RetiredAgentModel & { model: string }) | undefined {
  return Object.hasOwn(RETIRED_AGENT_MODELS, name) ? { model: name, ...RETIRED_AGENT_MODELS[name]! } : undefined;
}

/** Whether the provider has switched the model off by `nowMs` (a retired model is still served until its date). */
export function agentModelShutDown(name: string, nowMs: number): boolean {
  const row = retiredAgentModel(name);
  return row !== undefined && nowMs >= Date.parse(`${row.shutdownOn}T00:00:00Z`);
}

/** The words for a saved model that is retired: what happened, and the one switch to make. undefined for a model not on the list. */
export function retiredModelWords(name: string, nowMs: number): string | undefined {
  const row = retiredAgentModel(name);
  if (row === undefined) return undefined;
  const when = agentModelShutDown(name, nowMs) ? `was shut down by its maker on ${row.shutdownWords}` : `will be shut down by its maker on ${row.shutdownWords}`;
  return `${name} ${when}. Switch to ${row.replacement} in Company settings, AI and spending.`;
}
