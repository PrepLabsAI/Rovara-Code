import { z } from "zod";
import { RateQuoteV1Schema, OrgIdSchema, type QuoteModel, type QuoteSource, type QuotePrice } from "@agentx/contracts";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs, type TaskKeyTokens } from "./offered-models-http.js";
import { readGatewayUrl } from "./gateway-model-access.js";
import { GatewayReadFailedError, isTransientStatus, withOneQuickRetry } from "./gateway-read-retry.js";
import type { StageRates } from "../core/cost/token-profile.js";
const envelope = z.object({ state: z.literal("available"), value: RateQuoteV1Schema }).strict();
/** The gateway's own answer for a model it has no price for: HTTP 200 `{ state: "unavailable", reason: "missing_price" }` (rate-quote.ts). Every other non-quote answer (429, 5xx, 401, a timeout, a body that does not read) says nothing of the price. */
const missingPrice = z.object({ state: z.literal("unavailable"), reason: z.literal("missing_price") }).strict();
/** `rates`: the quote's own per-million-token rates (the estimate service prices a token profile at them); the 5-minute cache write is the write rate an estimate assumes. */
export interface PreviewRateQuote { model: QuoteModel; source: QuoteSource; ref: QuotePrice; expiresAt: string; rates: StageRates }
type QuotedRates = { input: number; output: number; cacheRead: number; cacheWrite5m: number };
const tokenRatesOf = (r: QuotedRates) => ({ input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite5m });
export const stageRatesOf = (quote: { base: QuotedRates; longContext: ReadonlyArray<{ aboveInputTokens: number; rates: QuotedRates }> }): StageRates =>
 ({ ...tokenRatesOf(quote.base), ...(quote.longContext.length === 0 ? {} : { longContext: quote.longContext.map((band) => ({ aboveInputTokens: band.aboveInputTokens, rates: tokenRatesOf(band.rates) })) }) });
/**
 * What a read of a model's quote came to: the quote (it has `rates`), `not_priced` (the gateway answered that it has no price for the model), or `read_failed` (the gateway could not be asked or did not answer: a non-200, a timeout, a signing
 * failure, a body that does not read). A failed read is not a statement about the price: whatever depends on the figure treats it as unknown and fails closed, where `not_priced` may be bounded by a stand-in.
 */
export type PreviewRateRead = PreviewRateQuote | { state: "not_priced" | "read_failed" };
export type PreviewRateReader = (companyId: string, model: string) => Promise<PreviewRateRead>;
export const RATE_NOT_PRICED = { state: "not_priced" } as const;
export const RATE_READ_FAILED = { state: "read_failed" } as const;
/** The quote of a read, or undefined when the read gave none. A reader that answers nothing at all (undefined) counts as a failed read. */
export const quoteOfRead = (read: PreviewRateRead | undefined): PreviewRateQuote | undefined => (read === undefined || "state" in read ? undefined : read);
/** The state of a read: a reader that answers nothing at all (undefined) or a shape not known is a failed read, never "not priced". */
export const readStateOf = (read: PreviewRateRead | undefined): "quoted" | "not_priced" | "read_failed" => (read === undefined ? "read_failed" : "state" in read ? (read.state === "not_priced" ? "not_priced" : "read_failed") : "quoted");
/** E's existing read only: no model invocation, reservation, key read or new IAM permission. */
export function previewRateQuoteReader(input: OfferedModelsHttpInputs): PreviewRateReader {
 return async (companyId, model) => {
  if (!OrgIdSchema.safeParse(companyId).success || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(model)) return RATE_READ_FAILED;
 // One try, held to `timeoutMs` as a whole. A read that could not get an answer (a timeout, a dropped connection, a 5xx or 429) throws `GatewayReadFailedError` and is asked once more, quickly and within twice one try's time
 // (`gateway-read-retry.ts`); an answer that was received and is not usable stays a failed read (or "not priced") at once.
 const attempt = async (timeoutMs: number): Promise<PreviewRateRead> => {
  const abort = new AbortController();let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { abort.abort();reject(new GatewayReadFailedError("the rate quote could not be read in time")); }, timeoutMs); });
  const read = async (): Promise<PreviewRateRead> => {
   const token = await signServiceToken(input, companyId, "rovara-model-gateway-rate-quote");
   let response: Response;
   try {
    response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}/v1/service/companies/${companyId}/rate-quote?${new URLSearchParams({ model }).toString()}`, { method: "GET", redirect: "error", signal: abort.signal, headers: { accept: "application/json", authorization: `Bearer ${token}` } });
   } catch { throw new GatewayReadFailedError("the rate quote could not be read"); }
   if (response.status !== 200) { await response.body?.cancel().catch(() => undefined);if (isTransientStatus(response.status)) throw new GatewayReadFailedError("the rate quote could not be read");return RATE_READ_FAILED; }
   const body: unknown = JSON.parse(await boundedText(response, 65_536));
   if (missingPrice.safeParse(body).success) return RATE_NOT_PRICED;
   const parsed = envelope.safeParse(body);
   if (!parsed.success) return RATE_READ_FAILED;
   const q = parsed.data.value, now = input.now?.() ?? Date.now();
   if (Date.parse(q.asOf) > now || Date.parse(q.expiresAt) <= now) return RATE_READ_FAILED;
   return { model: q.model, source: q.source, ref: q.ref, expiresAt: q.expiresAt, rates: stageRatesOf(q) };
  };
  try { return await Promise.race([read(), timeout]); }
  finally { clearTimeout(timer); }
 };
 try { return await withOneQuickRetry({ timeoutMs: input.timeoutMs ?? 4_000, pauseMs: input.retryPauseMs }, attempt); } catch { return RATE_READ_FAILED; }
 };
}
export function previewRateReaderFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => TaskKeyTokens | undefined) | undefined, onNoSigner?: (companyId: string) => void): PreviewRateReader | undefined {
 const gatewayUrl = readGatewayUrl(env);
 if (typeof gatewayUrl !== "string" || taskTokens === undefined) return undefined;
 return async (companyId, model) => {
  try {
   const tokens = taskTokens();
   // No signer here (this function has no task key): nothing is sent, and the read fails. Said once per read in fixed words (the company only), so a missing key is found at once.
   if (tokens === undefined) { try { onNoSigner?.(companyId); } catch { /* a log that fails changes nothing */ } return RATE_READ_FAILED; }
   return await previewRateQuoteReader({ gatewayUrl, ...tokens })(companyId, model);
  } catch { return RATE_READ_FAILED; }
 };
}
