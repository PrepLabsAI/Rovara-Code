// ONE-PLAN 1210 (PLAN.md sections 8.6, 9.3 and 12, roadmap M5a): the model register, as versioned data. One entry per model: its friendly name, the steps it is qualified for on each
// environment (with the matrix run ids that qualified it), its prices (base, cache and long-context rows, or an explicit "flat" mark) and any holds. It replaces
// `GATEWAY_AGENT_MODELS_DISABLED` and the per-environment hold lists; the flat prices of #2052 seed it. Prices are money data, so the entry is STRICT (P4: money writes are an outside
// boundary); a surface that only shows names reads it with `ModelRegisterEntryReaderSchema`. Pure zod, browser-safe.
import { z } from "zod";

/** USD per million tokens. */
const rate = z.number().finite().nonnegative().max(1_000_000);
const shortId = z.string().min(1).max(256);

export const ModelRatesSchema = z.object({
  inputUsdPerMillion: rate, outputUsdPerMillion: rate, cacheWriteUsdPerMillion: rate.optional(), cacheReadUsdPerMillion: rate.optional(),
}).strict();
export type ModelRates = z.infer<typeof ModelRatesSchema>;

/** A long-context row: calls whose whole input is above `aboveTokens` are priced at these rates. */
export const LongContextRowSchema = ModelRatesSchema.extend({ aboveTokens: z.number().int().positive().safe() }).strict();
export type LongContextRow = z.infer<typeof LongContextRowSchema>;

/** `flat`: one price at every context length (no long-context rows). `banded`: the base rates up to the first row, then the rows. */
export const ModelPricesSchema = z.discriminatedUnion("context", [
  ModelRatesSchema.extend({ context: z.literal("flat") }).strict(),
  ModelRatesSchema.extend({ context: z.literal("banded"), longContext: z.array(LongContextRowSchema).min(1).max(8) }).strict()
    .refine((prices) => prices.longContext.every((row, index, rows) => index === 0 || row.aboveTokens > rows[index - 1]!.aboveTokens), { path: ["longContext"], message: "long-context rows must rise" }),
]);
export type ModelPrices = z.infer<typeof ModelPricesSchema>;

export const MODEL_ENVIRONMENTS = ["dev", "beta", "prod"] as const;
export type ModelEnvironment = (typeof MODEL_ENVIRONMENTS)[number];

/** A step (plan, build, review, ...) a model passed the 8-cell subset for, on one environment, and the matrix runs that show it (section 8.6). */
export const ModelQualificationSchema = z.object({
  step: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u), environment: z.enum(MODEL_ENVIRONMENTS), runIds: z.array(shortId).min(1).max(50), at: z.iso.datetime(),
}).strict();
export type ModelQualification = z.infer<typeof ModelQualificationSchema>;

/** A model held off an environment (all steps, or the named ones), why, and since when. */
export const ModelHoldSchema = z.object({
  environment: z.enum(MODEL_ENVIRONMENTS), steps: z.array(z.string().max(32)).max(20).optional(), reason: z.string().min(1).max(300), since: z.iso.datetime(),
}).strict();
export type ModelHold = z.infer<typeof ModelHoldSchema>;

export const ModelRegisterEntrySchema = z.object({
  provider: z.string().min(1).max(64),
  model: shortId,
  /** The name the picker shows. */
  friendlyName: z.string().min(1).max(80),
  prices: ModelPricesSchema,
  qualified: z.array(ModelQualificationSchema).max(100),
  holds: z.array(ModelHoldSchema).max(20),
}).strict();
export type ModelRegisterEntry = z.infer<typeof ModelRegisterEntrySchema>;

/** The whole register: `version` rises on every change. A model appears once per provider. */
export const ModelRegisterSchema = z.object({
  version: z.number().int().positive().safe(),
  updatedAt: z.iso.datetime(),
  entries: z.array(ModelRegisterEntrySchema).max(500),
}).strict().refine((register) => new Set(register.entries.map((entry) => `${entry.provider}\u0000${entry.model}`)).size === register.entries.length, { path: ["entries"], message: "a model is listed twice" });
export type ModelRegister = z.infer<typeof ModelRegisterSchema>;

/** A tolerant read of an entry for display (the picker): only the names, unknown fields ignored. */
export const ModelRegisterEntryReaderSchema = z.looseObject({ provider: z.string().min(1).max(64), model: shortId, friendlyName: z.string().min(1).max(80) });

/** Whether `entry` may be offered for `step` on `environment` (section 8.6): qualified there for that step, and not held. */
export function modelOfferedFor(entry: Pick<ModelRegisterEntry, "qualified" | "holds">, environment: ModelEnvironment, step: string): boolean {
  const held = entry.holds.some((hold) => hold.environment === environment && (hold.steps === undefined || hold.steps.includes(step)));
  return !held && entry.qualified.some((q) => q.environment === environment && q.step === step);
}
