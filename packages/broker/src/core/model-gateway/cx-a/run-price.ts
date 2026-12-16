import { agentXError, RunPriceSchema, type RunPrice } from "@agentx/contracts";
import type { TaskTokenDeadline } from "../deadline.js";
import type { TaskTokenDeps, TaskTokenDescription, TaskTokenOperation } from "../token.js";

/**
 * MONEY-READ: WHY a run has no price (W9 1215c, UAT-22 1215d: the key mint answered 503 "does not know this model's price", and nothing said why). Fixed codes only:
 *   read_failed    the gateway gave no answer (a timeout, a dropped connection, a 5xx or 429), after the shared client's one retry
 *   not_priced     the gateway answered that it has no price for the model (the only case the "does not know this model's price" words are true)
 *   unusable       the gateway answered and the answer cannot be used (a 4xx, a body of another shape)
 *   refused        Rovara did not send the read (no signer; a source pin the gateway is not confirmed to enforce: `gateway-source-pin.ts`)
 *   other_company / other_model / expired   the price that came back is not for this company or model, or has run out
 *   identity_mismatch   the price is for another source, connection version or catalog model than the run's model choice
 *   openrouter_mismatch a provider-prefixed model whose price is not OpenRouter's for that model
 *   models_not_one / bad_input / no_reader   the run names no single model, the names are malformed, or this install reads no price
 */
export type RunPriceMissReason = "read_failed" | "not_priced" | "unusable" | "refused" | "other_company" | "other_model" | "expired" | "identity_mismatch" | "openrouter_mismatch" | "models_not_one" | "bad_input" | "no_reader";
export interface RunPriceMiss {
  readonly priceMiss: RunPriceMissReason;
  /** The read's own reason code (`timeout`, `status`, `bad_body`, `sign_refused`, ...), the HTTP status and the gateway's reason code, when there were any. */
  readonly reason?: string; readonly status?: number; readonly bodyReason?: string;
  /** For `other_model`: the model the price named. */
  readonly gotModel?: string;
}
export const runPriceMiss = (priceMiss: RunPriceMissReason, more: Omit<RunPriceMiss, "priceMiss"> = {}): RunPriceMiss => ({ priceMiss, ...more });
const isMiss = (value: unknown): value is RunPriceMiss => value !== null && typeof value === "object" && typeof (value as { priceMiss?: unknown }).priceMiss === "string";

/** The fixed words of a refused key, by why: "does not know this model's price" only for a price the gateway truly does not have. */
const MISS_WORDS: Readonly<Record<RunPriceMissReason, string>> = {
  not_priced: "Rovara does not know this model's price, so it did not start the run",
  read_failed: "Rovara couldn't reach its pricing service, so it did not start the run",
  refused: "Rovara could not confirm the model gateway enforces this company's AI sources, so it did not start the run",
  unusable: "The pricing service gave an answer Rovara could not use, so it did not start the run",
  other_company: "The pricing service answered for another company, so Rovara did not start the run",
  other_model: "The pricing service answered for another model, so Rovara did not start the run",
  expired: "The model's price had run out, so Rovara did not start the run",
  identity_mismatch: "The model's price is for another connection than this run's model, so Rovara did not start the run",
  openrouter_mismatch: "The model's price is for another connection than this run's model, so Rovara did not start the run",
  models_not_one: "Rovara does not know this model's price, so it did not start the run",
  bad_input: "Rovara does not know this model's price, so it did not start the run",
  no_reader: "Rovara does not know this model's price, so it did not start the run",
};

/** The error of a refused key: the fixed words of its reason, with the reason itself (and what the read said) on `priceMiss` for the route's log line. */
export interface RunPriceRefusal { priceMiss: RunPriceMiss & { model?: string; expected?: Record<string, string>; got?: Record<string, string> } }
const refusal = (miss: RunPriceRefusal["priceMiss"]): Error => Object.assign(agentXError("RUNTIME_UNAVAILABLE", MISS_WORDS[miss.priceMiss]), { priceMiss: miss });
/** The reason a refusal carries, or undefined for any other error. */
export const priceMissOf = (error: unknown): RunPriceRefusal["priceMiss"] | undefined => (error instanceof Error && isMiss((error as Partial<RunPriceRefusal>).priceMiss) ? (error as unknown as RunPriceRefusal).priceMiss : undefined);

async function readRunPrice(deps: TaskTokenDeps, description: TaskTokenDescription, deadline?: TaskTokenDeadline): Promise<RunPrice | RunPriceMiss> {
  if (description.models.length !== 1) return runPriceMiss("models_not_one");
  if (deps.runPrice === undefined) return runPriceMiss("no_reader");
  let answer: unknown;
  try { answer = await deps.runPrice(description.models[0]!); } catch { return runPriceMiss("read_failed", { reason: "threw" }); }
  deadline?.check();
  if (isMiss(answer)) return answer;
  if (answer === undefined) return runPriceMiss("unusable", { reason: "no_price" });
  const parsed = RunPriceSchema.safeParse(answer);
  if (!parsed.success) return runPriceMiss("unusable", { reason: "bad_price" });
  if (parsed.data.companyId !== description.companyId) return runPriceMiss("other_company");
  if (parsed.data.model !== description.models[0]) return runPriceMiss("other_model", { gotModel: parsed.data.model });
  if (parsed.data.expiresAt <= (deps.now?.() ?? Date.now())) return runPriceMiss("expired");
  return parsed.data;
}

/** The identity the run's model choice names and the one the price names, when they differ (the connection version is the usual cause: a connection checked again since the run's model was chosen). */
function identityMismatch(runPrice: RunPrice, description: TaskTokenDescription): { expected: Record<string, string>; got: Record<string, string> } | undefined {
  const identity = description.identity;
  if (identity === undefined) return undefined;
  const got = { provider: runPrice.provider, sourceId: runPrice.sourceId, connectionRevision: runPrice.connectionRevision, modelId: runPrice.catalogModel };
  const expected = { provider: identity.provider, sourceId: identity.sourceId, connectionRevision: identity.connectionRevision, modelId: identity.modelId };
  return (Object.keys(expected) as Array<keyof typeof expected>).every((key) => expected[key] === got[key]) ? undefined : { expected, got };
}

/** The price a run may be keyed with, or why there is none (the checks the price must pass after it is read). */
async function checkedRunPrice(deps: TaskTokenDeps, description: TaskTokenDescription, deadline?: TaskTokenDeadline): Promise<RunPrice | RunPriceRefusal["priceMiss"]> {
  const model = description.models[0];
  const read = await readRunPrice(deps, description, deadline);
  if (isMiss(read)) return { ...read, ...(model === undefined ? {} : { model }) };
  const mismatch = identityMismatch(read, description);
  if (mismatch !== undefined) return { ...runPriceMiss("identity_mismatch"), ...(model === undefined ? {} : { model }), ...mismatch };
  if (description.models.some((name) => name.includes("/")) && (read.provider !== "openrouter" || read.catalogModel !== model)) return { ...runPriceMiss("openrouter_mismatch"), ...(model === undefined ? {} : { model }) };
  return read;
}

/** Only hosted roots supply the price authority. Never substitute an unpriced hosted token. A run with no price is refused with WHY (`priceMissOf` on the error), never one sentence for every cause. */
export async function taskRunPrice(deps: TaskTokenDeps, operation: TaskTokenOperation, description: TaskTokenDescription, deadline?: TaskTokenDeadline): Promise<RunPrice | undefined> {
  // The grown tier's review grant carries the signed price like a task step does (the gateway refuses product AI without it); the second and design reviews are held by their ceiling alone.
  if ((operation.reviewerSlot !== undefined && description.reviewer?.kind !== "tier_review") || (deps.runPrice === undefined && !description.models.some((model) => model.includes("/")))) return undefined;
  const checked = await checkedRunPrice(deps, description, deadline);
  if (isMiss(checked)) throw refusal(checked);
  return checked;
}
