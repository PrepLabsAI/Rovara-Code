// Friendly model names. Every model Rovara offers has a display name next to its id (the id stays the key: it is what is stored, chosen and called).
//
//   1. the provider's own name when discovery had one (Bedrock `modelName`, an inference profile's `inferenceProfileName`, OpenRouter `name`, Anthropic `display_name`), kept on the catalog record and
//      sent on the offered list as `displayName`;
//   2. else this deterministic prettifier over the id (`qwen.qwen3-coder-480b-a35b-v1:0` is "Qwen3 Coder 480B", `us.amazon.ergo-1.0` is "Ergo 1.0");
//   3. a small override map for ids the prettifier cannot read well.
//
// A pure function with no table or clock, so a Code that reads a gateway older than this change names every model the same way the gateway does. The gateway repeats the function
// (packages/model-gateway/src/model-display-name.ts: it takes no dependency on contracts); a contract test holds the two equal on every row of one shared table.
import { z } from "zod";

/** The longest display name carried anywhere. */
export const MODEL_DISPLAY_NAME_MAX = 100;
export const ModelDisplayNameSchema = z.string().min(1).max(MODEL_DISPLAY_NAME_MAX).refine((value) => ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127), "no control characters");

/** Ids the prettifier cannot read well, by the id with its routing prefix and version suffix removed (see `normalized`). Keep it small. */
export const MODEL_DISPLAY_NAME_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  "openai.gpt-oss-120b": "GPT-OSS 120B",
  "openai.gpt-oss-20b": "GPT-OSS 20B",
  "openai.gpt-oss-safeguard-120b": "GPT-OSS Safeguard 120B",
  "openai.gpt-oss-safeguard-20b": "GPT-OSS Safeguard 20B",
  "amazon.ergo-1.0": "Ergo 1.0",
  "zai.glm-4.7": "GLM 4.7",
  "moonshot.kimi-k2-thinking": "Kimi K2 Thinking",
  "moonshotai.kimi-k2.5": "Kimi K2.5",
});

const GEOGRAPHY = /^(?:us|eu|apac|jp|au|ca|global|us-gov)\./u;
const VERSION_SUFFIX = /-(?:v\d+(?::\d+)?|\d+:\d+)$/u;
const DATE_TOKEN = /^(?:\d{8}|\d{4})$/u;
/** Words that are the vendor's brand or an acronym, by lower-case token. */
const WORDS: Readonly<Record<string, string>> = Object.freeze({
  gpt: "GPT", glm: "GLM", oss: "OSS", ai: "AI", llm: "LLM", vl: "VL", moe: "MoE", deepseek: "DeepSeek", openai: "OpenAI", minimax: "MiniMax", zai: "Z.AI", moonshot: "Moonshot", moonshotai: "Moonshot", qwen: "Qwen", amazon: "Amazon", anthropic: "Anthropic", mistral: "Mistral",
});
/** A size such as `480b` or `20b`; an active-parameter marker such as `a35b` is dropped (`qwen3-coder-480b-a35b` is "Qwen3 Coder 480B"). */
const SIZE = /^(\d+(?:\.\d+)?)([bkmt])$/iu;
const ACTIVE_PARAMETERS = /^a\d+(?:\.\d+)?b$/iu;
const SMALL_NUMBER = /^\d{1,2}$/u;

/** The id as the prettifier reads it: no routing prefix (`us.`, a `vendor/` of OpenRouter's), no `-v1:0` version suffix, no `:variant`, lower case. */
function normalized(id: string): { text: string; variant: string | undefined } {
  let text = id.trim().toLowerCase();
  if (text.includes("/")) text = text.slice(text.lastIndexOf("/") + 1);
  let variant: string | undefined;
  const colon = text.lastIndexOf(":");
  if (colon > 0 && !/^\d+$/u.test(text.slice(colon + 1))) { variant = text.slice(colon + 1); text = text.slice(0, colon); }
  text = text.replace(GEOGRAPHY, "").replace(VERSION_SUFFIX, "");
  return { text, variant };
}
const capitalized = (token: string): string => WORDS[token] ?? (token.length === 0 ? token : `${token.slice(0, 1).toUpperCase()}${token.slice(1)}`);

/** Joins two short number tokens that are one version (`4-5` is "4.5", `1-0` is "1.0"); every other token stays. */
function versioned(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    const last = out[out.length - 1];
    if (last !== undefined && SMALL_NUMBER.test(token) && SMALL_NUMBER.test(last)) out[out.length - 1] = `${last}.${token}`;
    else out.push(token);
  }
  return out;
}

function words(text: string): string {
  const tokens = text.split(/[-_ ]+/u).filter((t) => t.length > 0 && !DATE_TOKEN.test(t) && !ACTIVE_PARAMETERS.test(t));
  return versioned(tokens).map((token) => {
    const size = SIZE.exec(token);
    if (size !== null) return `${size[1]}${size[2]!.toUpperCase()}`;
    return /^v\d/u.test(token) ? `V${token.slice(1)}` : capitalized(token);
  }).join(" ");
}

/**
 * The display name of a model id (any source: a Bedrock model or `us.` profile id, a Claude engine name, an OpenAI name, an OpenRouter `vendor/model`). Never empty and never longer than
 * MODEL_DISPLAY_NAME_MAX; an id that reads to nothing is returned as it is.
 */
export function prettyModelName(id: string): string {
  const { text, variant } = normalized(id);
  const override = MODEL_DISPLAY_NAME_OVERRIDES[text];
  // A vendor word alone says nothing (`deepseek.v3.2`), so it stays when what follows has no word of its own; otherwise it is dropped (`qwen.qwen3-coder` is "Qwen3 Coder").
  const dot = text.indexOf(".");
  const vendor = dot > 0 && /^[a-z]{2,30}$/u.test(text.slice(0, dot)) ? text.slice(0, dot) : undefined;
  const rest = vendor === undefined ? text : text.slice(dot + 1);
  const hasWord = /(?:^|[-_])[a-z]{3,}/u.test(rest);
  const base = override ?? words(vendor !== undefined && !hasWord ? text.replace(".", " ") : rest);
  const named = variant === undefined ? base : `${base} (${variant})`;
  return named === "" ? id.slice(0, MODEL_DISPLAY_NAME_MAX) : named.slice(0, MODEL_DISPLAY_NAME_MAX);
}

/** The provider's own name when it is a usable one (one line, 1 to 100 characters), else the prettified id. */
export function modelDisplayName(id: string, providerName?: string): string {
  const own = typeof providerName === "string" ? providerName.replace(/\s+/gu, " ").trim() : "";
  return ModelDisplayNameSchema.safeParse(own).success ? own : prettyModelName(id);
}
