// "Use AI from", the shape of the choice itself (owner decision, 2026-12-07: ONE setting, the company's model policy, `rules.sources`; the website reads and writes it through Code).
//
// `rules.sources` is "all" (every connected source, the default) or an ORDERED list of known sources. The order is the order the gateway tries them: the first is the first choice, each next one is tried only when the one
// before it cannot serve a call, and no source outside the list is ever used. A list is written whole (a reorder is a change). This file holds the one check of a list a person SAVES and the one mapping between that list and the
// first-choice-plus-fallback shape the website's "AI for your agents" and "Source order" screens use (and the website's old stored copy had), so the Save, the website's adapters and the one-time move all read it the same way.
// A list already stored is never judged here (a record that was saved before this check still reads); only a list being saved is.

/** The sources a company may name, in the words the gateway knows them by (the gateway's `AGENT_AI_SOURCES`; a test holds them equal). */
export const USE_AI_FROM_SOURCES = ["rovara", "anthropic_key", "bedrock_byo", "openai_key", "openrouter_key", "custom_endpoint"] as const;
export type UseAiFromSource = (typeof USE_AI_FROM_SOURCES)[number];
/** The most sources a list holds (every known source once). */
export const USE_AI_FROM_MAX = USE_AI_FROM_SOURCES.length;
/** Said when a list being saved is not one the choice can hold. */
export const USE_AI_FROM_INVALID = "Use AI from must be everything connected, or a list of the AI sources shown, each once, in the order to try them.";

const known = (value: unknown): value is UseAiFromSource => typeof value === "string" && (USE_AI_FROM_SOURCES as readonly string[]).includes(value);

/** A saved choice as a person may SAVE it: "all", or a list of one to six known sources, each once, in order. Undefined for anything else (empty, a repeat, an unknown name, not a list). */
export function parseUseAiFromSources(value: unknown): "all" | UseAiFromSource[] | undefined {
  if (value === "all") return "all";
  if (!Array.isArray(value) || value.length === 0 || value.length > USE_AI_FROM_MAX || !value.every(known) || new Set<unknown>(value).size !== value.length) return undefined;
  return value.slice();
}

/** Whether the choice a Save writes is one the choice can hold. A list that did not change is let through, so a record saved before this check can still be saved for another reason. */
export function sourcesSaveable(next: unknown, current: unknown): boolean {
  return JSON.stringify(next) === JSON.stringify(current) || parseUseAiFromSources(next) !== undefined;
}

/** The first choice and the sources after it, as the website's screens (and the old stored copy) say it. */
export interface FirstChoiceAndFallback { source: UseAiFromSource; fallback: UseAiFromSource[] }

/**
 * A list as first choice and fallback; "all" for everything connected (no order is saved). Undefined: a stored list this choice cannot hold (an old row with an unknown name, a repeat, an empty list). Undefined is NEVER
 * "everything connected": the gateway allows only the known names in such a list (none when it names none), so a reader shows it as unreadable and asks for a new choice, never as the widest one.
 */
export function firstChoiceOfSources(sources: unknown): FirstChoiceAndFallback | "all" | undefined {
  const list = parseUseAiFromSources(sources);
  return list === undefined || list === "all" ? list : { source: list[0]!, fallback: list.slice(1) };
}

/** First choice and fallback as the list a Save takes; undefined when they are not a saveable list (a repeat of the first choice in the fallback, an unknown source, too many). */
export function sourcesOfFirstChoice(choice: { source: unknown; fallback?: unknown }): UseAiFromSource[] | undefined {
  if (choice.fallback !== undefined && !Array.isArray(choice.fallback)) return undefined;
  const list = parseUseAiFromSources([choice.source, ...((choice.fallback as unknown[] | undefined) ?? [])]);
  return list === undefined || list === "all" ? undefined : list;
}
