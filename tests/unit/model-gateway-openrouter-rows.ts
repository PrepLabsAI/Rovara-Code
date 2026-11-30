import { catalogFromModels, OpenRouterCatalogSource, type OpenRouterCatalogSnapshot } from "../../packages/model-gateway/src/openrouter-catalog.js";

/** One row as OpenRouter's public list sends it (what the daily price job reads). Prices are USD per token, as decimal text. */
export interface ApiModel { id: string; prompt?: string; completion?: string; extra?: Record<string, string>; maxCompletion?: number | null; context?: number; overrides?: Array<Record<string, string>>; expiration?: string | null }
export const apiModel = (m: ApiModel): Record<string, unknown> => ({
  id: m.id, name: m.id, context_length: m.context ?? 200_000, expiration_date: m.expiration ?? null,
  pricing: { prompt: m.prompt ?? "0.000001", completion: m.completion ?? "0.000002", ...(m.extra ?? {}), ...(m.overrides === undefined ? {} : { overrides: m.overrides }) },
  supported_parameters: ["tools", "max_tokens"], architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  top_provider: { context_length: m.context ?? 200_000, max_completion_tokens: m.maxCompletion === undefined ? 4_096 : m.maxCompletion },
});
/** The gateway's copy of the live list, loaded from rows built the way the price job builds them (a test never reaches OpenRouter). `unpriced`: whether free and unknown-price models are admitted. */
export async function openRouterRows(models: readonly ApiModel[], options: { now: number; unpriced?: boolean; /** How old the list is (ms): a list has no age limit. */ ageMs?: number }): Promise<OpenRouterCatalogSource> {
  const result = catalogFromModels(models.map(apiModel), options.now, { minModels: 1 });
  if (!result.ok) throw new Error(`fixture list refused: ${result.reason}`);
  const snapshot: OpenRouterCatalogSnapshot = { version: 1, fetchedAt: options.now - (options.ageMs ?? 1_000), count: result.entries.length, entries: result.entries };
  const source = new OpenRouterCatalogSource({ load: async () => snapshot }, { now: () => options.now, unpricedAdmitted: options.unpriced === true });
  await source.reload();
  return source;
}

/** A fixture row written the way the old reviewed tariffs were (six prices in USD per token, a longest answer), as the live list's row for the same model. */
export interface FixtureTariff { model: string; pricing: Partial<Record<"prompt" | "completion" | "internal_reasoning" | "request" | "input_cache_read" | "input_cache_write", string>>; max_completion_tokens?: number }
/** A list nothing was ever fetched into. */
export const noRows = (now: number): OpenRouterCatalogSource => new OpenRouterCatalogSource({ load: async () => undefined }, { now: () => now });
// A name with no "/" is not an OpenRouter model (the fixtures of the other routes keep a tariff variable for their options): no list.
export const rowsFromTariff = async (tariff: FixtureTariff, now: number, unpriced = false, ageMs?: number): Promise<OpenRouterCatalogSource> => !tariff.model.includes("/") ? noRows(now) :
  openRouterRows([{ id: tariff.model, prompt: tariff.pricing.prompt ?? "0.000001", completion: tariff.pricing.completion ?? "0.000002", ...(tariff.max_completion_tokens === undefined ? {} : { maxCompletion: tariff.max_completion_tokens }),
    extra: Object.fromEntries(Object.entries(tariff.pricing).filter(([key, value]) => key !== "prompt" && key !== "completion" && value !== undefined)) }], { now, unpriced, ...(ageMs === undefined ? {} : { ageMs }) });
