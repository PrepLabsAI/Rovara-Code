// MONEY-READ (Batch A, L2): the ONE client every money read of the model gateway goes through (the task cap, the run price, the rate quotes, the offered models, the upkeep cap, a run's charges, the company's records and
// spend, the reachable models, the capability probe; `MONEY_READS` is the list, and a test asks every one of them the same faults). It gives each read:
//   - one time budget per try, held as a whole (the signature, the request and the body): a fetch that ignores the abort is still given up on;
//   - ONE bounded retry, only for a read declared safe to ask again (`MONEY_READ_POLICY`: every one here is a read with no side effect), only for a try that FAILED (no answer in time, a dropped connection, a 5xx,
//     408 or 429), with jitter, and within twice one try's time in all;
//   - a classification of what went wrong: `read_failed` (the gateway or the path to it gave no answer: worth asking again), `unusable` (the gateway ANSWERED and the answer cannot be used: a 4xx, a body of another
//     shape, a figure out of range: never asked again), `refused` (Rovara did not send it: no signer, a source pin the gateway is not confirmed to enforce, a malformed company: never asked again);
//   - one logged line per read that ends without a figure (`money_read.failed`: the read, the kind, a fixed reason code, the HTTP status and the gateway's own reason code when it gave one; never a token, a URL, a
//     figure or free text) and one per read that needed its retry (`money_read.recovered`).
// Money stays fail closed throughout: a read that never succeeds never becomes a figure, and no run starts without a real reading (owner rule). Nothing here invents or defaults a figure; each caller keeps its own
// fail-closed answer (undefined, a fixed-words throw) and only the mechanics are shared.
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";

/** Every money read of the gateway. A new one is added here, with its policy, and the fault-injection test (`tests/unit/money-read-faults.test.ts`) then refuses to pass until it is covered. */
export const MONEY_READS = ["task_cap", "run_price", "rate_quote", "pricing_quote", "offered_models", "upkeep_cap", "run_charges", "company_records", "company_spend", "reachable_models", "gateway_capabilities"] as const;
export type MoneyReadName = (typeof MONEY_READS)[number];

/** Whether a failed try of the read may be asked again (it has no side effect at the gateway), and how long one try may take by default. The company's writes are not money reads and are never retried here. */
export const MONEY_READ_POLICY: Readonly<Record<MoneyReadName, { retry: boolean; timeoutMs: number }>> = {
  task_cap: { retry: true, timeoutMs: 4_000 },
  run_price: { retry: true, timeoutMs: 4_000 },
  rate_quote: { retry: true, timeoutMs: 4_000 },
  pricing_quote: { retry: true, timeoutMs: 2_500 },
  offered_models: { retry: true, timeoutMs: 4_000 },
  upkeep_cap: { retry: true, timeoutMs: 4_000 },
  run_charges: { retry: true, timeoutMs: 4_000 },
  company_records: { retry: true, timeoutMs: 5_000 },
  company_spend: { retry: true, timeoutMs: 5_000 },
  reachable_models: { retry: true, timeoutMs: 4_000 },
  gateway_capabilities: { retry: true, timeoutMs: 2_000 },
};

export type MoneyReadKind = "read_failed" | "unusable" | "refused";
/** What one money read that ended without a figure says about why. `reason` is a fixed code (`timeout`, `network`, `status`, `bad_body`, `too_large`, `mismatch`, `expired`, `no_signer`, `sign_refused`, ...). */
export interface MoneyReadDetail { read?: MoneyReadName; kind: MoneyReadKind; reason: string; status?: number; bodyReason?: string; tries?: number }

/** The gateway (or the path to it) could not give an answer: a timeout, a network error, a 5xx, a 408 or a 429. Never an answer that was received and was wrong. Fixed words only. */
export class GatewayReadFailedError extends Error {
  readonly readFailed = true as const;
  detail: MoneyReadDetail;
  constructor(message: string, detail: Omit<MoneyReadDetail, "kind"> = { reason: "read_failed" }) { super(message); this.name = "GatewayReadFailedError"; this.detail = { ...detail, kind: "read_failed" }; }
}

/** The gateway ANSWERED and the answer cannot be used (a 4xx, a body that is not the expected shape, a figure out of range). Never asked again. Fixed words only. */
export class GatewayAnswerUnusableError extends Error {
  readonly unusable = true as const;
  detail: MoneyReadDetail;
  constructor(message: string, detail: Omit<MoneyReadDetail, "kind"> = { reason: "unusable" }) { super(message); this.name = "GatewayAnswerUnusableError"; this.detail = { ...detail, kind: "unusable" }; }
}

/** Rovara did not send the read (no signer, a refused source pin, a malformed name). Never asked again. Fixed words only. */
export class GatewayReadRefusedError extends Error {
  readonly refused = true as const;
  detail: MoneyReadDetail;
  constructor(message: string, detail: Omit<MoneyReadDetail, "kind"> = { reason: "refused" }) { super(message); this.name = "GatewayReadRefusedError"; this.detail = { ...detail, kind: "refused" }; }
}

/** Whether `error` says the gateway answered with something unusable. */
export const isUnusableAnswer = (error: unknown): boolean => error instanceof Error && (error as { unusable?: unknown }).unusable === true;
/** Whether `error` says a read failed (as opposed to a figure that was read and cannot be used). Tolerant of a copy of the class from another bundle. */
export const isReadFailure = (error: unknown): boolean => error instanceof Error && (error as { readFailed?: unknown }).readFailed === true;
/** Whether `error` says Rovara did not send the read. */
export const isReadRefused = (error: unknown): boolean => error instanceof Error && (error as { refused?: unknown }).refused === true;
/** The detail a classified error carries; anything else is an unusable answer of unknown shape (never retried, never a figure). */
export function moneyReadDetailOf(error: unknown): MoneyReadDetail {
  const detail = error instanceof Error ? (error as { detail?: unknown }).detail : undefined;
  if (detail !== null && typeof detail === "object" && typeof (detail as MoneyReadDetail).kind === "string" && typeof (detail as MoneyReadDetail).reason === "string") return detail as MoneyReadDetail;
  if (isReadFailure(error)) return { kind: "read_failed", reason: "read_failed" };
  if (isReadRefused(error)) return { kind: "refused", reason: "refused" };
  return { kind: "unusable", reason: "unexpected" };
}

/** Whether an HTTP status says the gateway could not answer now (retry-worthy), rather than answering "no": request timeout, too many requests, any 5xx. */
export const isTransientStatus = (status: number): boolean => status === 408 || status === 429 || (status >= 500 && status <= 599);

const DEFAULT_PAUSE_MS = 250;
/** A second try is made only when at least this much of the budget is left for it. */
const MIN_RETRY_MS = 500;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const defaultLog = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ component: "broker", ...entry }));

export interface MoneyReadOptions {
  /** One try's time; default the read's policy. */
  timeoutMs?: number | undefined;
  /** The pause before the one retry (jittered to between half and all of it); tests shorten it. */
  pauseMs?: number | undefined;
  /** Where the read's fixed-words lines go; default the broker's structured log. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** The fixed words a failure that is not already classified carries. */
  words?: string | undefined;
  /** For the jitter (tests make it fixed). */
  random?: (() => number) | undefined;
  /** `false`: never asked again, whatever the read's policy (a request with a side effect that rides the same client, such as a refresh that checks models). */
  retry?: false | undefined;
}

/** One try, held to `timeoutMs` as a whole: the try is given an abort signal, and a try that does not settle in time is given up on (a read failure, `timeout`) whatever the fetch does with the signal. */
async function oneTry<T>(timeoutMs: number, words: string, attempt: (input: { timeoutMs: number; signal: AbortSignal }) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { abort.abort(); reject(new GatewayReadFailedError(words, { reason: "timeout" })); }, timeoutMs); });
  try {
    return await Promise.race([attempt({ timeoutMs, signal: abort.signal }), timeout]);
  } catch (error) {
    // A try cut off by its own abort (a body read that stopped half way) is a read that failed, not an answer that did not parse.
    if (abort.signal.aborted && !isReadFailure(error)) throw new GatewayReadFailedError(words, { reason: "timeout" });
    if (isReadFailure(error) || isUnusableAnswer(error) || isReadRefused(error)) throw error;
    // Anything else (a body that is not JSON, a bug) is an answer that cannot be used: never asked again, never a figure.
    throw new GatewayAnswerUnusableError(words, { reason: error instanceof SyntaxError ? "bad_body" : "unexpected" });
  } finally {
    clearTimeout(timer);
    timeout.catch(() => undefined);
  }
}

function logLine(log: (entry: Record<string, unknown>) => void, entry: Record<string, unknown>): void {
  try { log(entry); } catch { /* a log that fails changes nothing about the read */ }
}

/**
 * Runs one money read under its policy (see the file comment): a try, and one more only when the read may be asked again and the first try FAILED; the classified error of the last try otherwise (with `read` and
 * `tries` on its detail), and one fixed-words line saying why. `attempt` is given the time and the abort signal of its try; it throws the classified errors above for an answer it cannot use.
 */
export async function readMoney<T>(read: MoneyReadName, options: MoneyReadOptions, attempt: (input: { timeoutMs: number; signal: AbortSignal }) => Promise<T>): Promise<T> {
  const policy = MONEY_READ_POLICY[read];
  const timeoutMs = options.timeoutMs ?? policy.timeoutMs;
  const words = options.words ?? "the gateway could not be read";
  const log = options.log ?? defaultLog;
  const started = Date.now();
  let tries = 1;
  const fail = (error: unknown): never => {
    const detail = { ...moneyReadDetailOf(error), read, tries };
    if (error instanceof Error) (error as { detail?: MoneyReadDetail }).detail = detail;
    logLine(log, { event: "money_read.failed", ...detail });
    throw error;
  };
  try {
    return await oneTry(timeoutMs, words, attempt);
  } catch (first) {
    const pause = (options.pauseMs ?? DEFAULT_PAUSE_MS) * (0.5 + (options.random ?? Math.random)() / 2);
    const left = timeoutMs * 2 - (Date.now() - started) - pause;
    if (!policy.retry || options.retry === false || !isReadFailure(first) || left < Math.min(MIN_RETRY_MS, timeoutMs / 2)) return fail(first);
    await sleep(pause);
    tries = 2;
    try {
      const value = await oneTry(Math.min(timeoutMs, left), words, attempt);
      logLine(log, { event: "money_read.recovered", read, reason: moneyReadDetailOf(first).reason });
      return value;
    } catch (second) { return fail(second); }
  }
}

/** The gateway's own reason code in a refusal body (`error.code`, `error.type`, `reason`, `state`), only when it is a short code; never free text. */
const REASON_CODE = /^[A-Za-z0-9_.:-]{1,64}$/u;
export function bodyReasonOf(text: string | undefined, only?: "error.type"): string | undefined {
  if (text === undefined || text === "") return undefined;
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; type?: unknown }; reason?: unknown; state?: unknown } | null;
    const candidates = only === "error.type" ? [body?.error?.type] : [body?.error?.code, body?.error?.type, body?.reason, body?.state];
    for (const candidate of candidates) if (typeof candidate === "string" && REASON_CODE.test(candidate)) return candidate;
  } catch { /* not JSON: no reason */ }
  return undefined;
}

/** What a GET of a gateway service route answered: its status, the parsed body of a 200 or of a status the reader named in `answerStatuses` (`body`), and the gateway's own reason code for any other status (`bodyReason`). */
export interface GatewayAnswer { status: number; body?: unknown; bodyReason?: string; /** The refusal's own `error.type` code, when it has one (the company records' 409 says `unreadable` there). */ errorType?: string }

export interface GatewayGetInput {
  /** The gateway origin, the signing and the fetch (the readers' common inputs). */
  inputs: Pick<OfferedModelsHttpInputs, "gatewayUrl" | "issuer" | "signer" | "now" | "sourcePin" | "fetch">;
  companyId: string;
  audience: string;
  /** The path after the origin, with its query. */
  path: string;
  maxBytes: number;
  headers?: Record<string, string>;
  method?: "GET" | "POST";
  body?: string;
  words: string;
  /** Statuses that are an ANSWER for this route although they look transient (the run charges' 501: the route is not served). */
  answerStatuses?: readonly number[];
}

/**
 * One request of a gateway service route, signed with the task key: the answer for a 200 (the body parsed) and for any status that is not transient (its reason code); a `GatewayReadFailedError` for no answer (a dropped
 * connection, the abort), a transient status or a body cut off; a `GatewayReadRefusedError` when the signature is refused (no signer, a source pin the gateway is not confirmed to enforce); a
 * `GatewayAnswerUnusableError` for a 200 whose body is too large or not JSON. Used inside `readMoney`, which gives it its signal.
 */
export async function gatewayRequest(input: GatewayGetInput, signal: AbortSignal): Promise<GatewayAnswer> {
  let token: string;
  try { token = await signServiceToken(input.inputs, input.companyId, input.audience); } catch { throw new GatewayReadRefusedError(input.words, { reason: "sign_refused" }); }
  let response: Response;
  try {
    response = await (input.inputs.fetch ?? fetch)(`${input.inputs.gatewayUrl.replace(/\/+$/u, "")}${input.path}`, {
      method: input.method ?? "GET", redirect: "error", signal,
      headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(input.body === undefined ? {} : { "content-type": "application/json" }), ...input.headers },
      ...(input.body === undefined ? {} : { body: input.body }),
    });
  } catch { throw new GatewayReadFailedError(input.words, { reason: signal.aborted ? "timeout" : "network" }); }
  return response.status === 200 ? await okAnswer(response, input, signal) : await refusalAnswer(response, input.words, input.answerStatuses?.includes(response.status) === true);
}

/** A status that is not 200: a read failure when it is transient (with the gateway's reason code), else the answer with its codes. */
async function refusalAnswer(response: Response, words: string, answer: boolean): Promise<GatewayAnswer> {
  const text = await boundedText(response, 4_096).catch(() => undefined);
  const bodyReason = bodyReasonOf(text), errorType = bodyReasonOf(text, "error.type");
  if (!answer && isTransientStatus(response.status)) throw new GatewayReadFailedError(words, { reason: "status", status: response.status, ...(bodyReason === undefined ? {} : { bodyReason }) });
  // A status the reader asked to have answered (`answerStatuses`) also carries its parsed body, for the reader's own fields (TE3: the run-charges route's `allHeldSince` on its "run unknown" 404).
  const body = answer ? parsedOf(text) : undefined;
  return { status: response.status, ...(body === undefined ? {} : { body }), ...(bodyReason === undefined ? {} : { bodyReason }), ...(errorType === undefined ? {} : { errorType }) };
}

const parsedOf = (text: string | undefined): unknown => { if (text === undefined || text === "") return undefined; try { return JSON.parse(text) as unknown; } catch { return undefined; } };

/** A 200: its body parsed; a body cut off by the abort is a read failure, one too large or not JSON an unusable answer. */
async function okAnswer(response: Response, input: Pick<GatewayGetInput, "maxBytes" | "words">, signal: AbortSignal): Promise<GatewayAnswer> {
  let text: string;
  try { text = await boundedText(response, input.maxBytes); } catch {
    if (signal.aborted) throw new GatewayReadFailedError(input.words, { reason: "timeout" });
    throw new GatewayAnswerUnusableError(input.words, { reason: "too_large", status: 200 });
  }
  try { return { status: 200, body: JSON.parse(text) as unknown }; } catch { throw new GatewayAnswerUnusableError(input.words, { reason: "bad_body", status: 200 }); }
}

/** The unusable-answer error of a status that is not 200 and not transient (a 4xx): the status and the gateway's reason code ride on it. */
export const unusableStatus = (words: string, answer: GatewayAnswer): GatewayAnswerUnusableError =>
  new GatewayAnswerUnusableError(words, { reason: "status", status: answer.status, ...(answer.bodyReason === undefined ? {} : { bodyReason: answer.bodyReason }) });

/**
 * The last answer that was really read, per key, kept for `forMs`: the stand-in used only when a refresh FAILS to get an answer (never over an answer that says the figure changed). Bounded: expired entries are dropped when the
 * memo grows past `MAX_KEPT`.
 */
export function lastGoodMemo<T>(now: () => number, forMs: number): { keep(key: string, value: T): void; get(key: string): T | undefined } {
  const MAX_KEPT = 500;
  const kept = new Map<string, { value: T; until: number }>();
  return {
    keep(key, value) {
      kept.set(key, { value, until: now() + forMs });
      if (kept.size > MAX_KEPT) for (const [old, entry] of kept) if (entry.until <= now()) kept.delete(old);
    },
    get(key) {
      const held = kept.get(key);
      return held !== undefined && held.until > now() ? held.value : undefined;
    },
  };
}
