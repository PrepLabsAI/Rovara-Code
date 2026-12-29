// TIER-GROWTH-MERGE, hosted wiring: the model call and the money check of the grown tier's two reviews (the code review and the security review a change that grew must pass on its current head).
//
//   WHAT RUNS     The same two reviewers' roles and prompts the tier pass already builds (`grownReviewPrompt`: the patch is ONE JSON value between boundary lines made fresh for the call, untrusted, no system text). This file is
//                 only the transport: `tierReviewCall` sends that prompt as one Anthropic Messages request to the model gateway's AGENT route (`/v1/messages`), the route every task step calls, and returns the model's text.
//   WHO PAYS      The task, as any run of it: the token is minted exactly as a task token is (`mintTaskToken`: the install's KMS task key, the sign-in issuer) from the task's own payer (`taskPayerOf`, resolved from the
//                 task's own operation, never from a request), step `review`, ONE model (`mdl`), with the gateway's current signed price for that model. The gateway holds, calls and settles the money; no key is read,
//                 held or sent from Code. The reply's usage is booked into the task's cost ledger (the same booking the workers' usage takes, so the task's cap and the company's day see it).
//   THE METER     `tierReviewMeter` runs before EVERY call and answers by reason: `true` (go), `false` (the task's spending limit: admission refused a run, no room above zero, or the call's worst-case price does not fit in the room),
//                 or "unavailable" (the task, the model, the price or the ledger could not be read: nothing is sent, and the person is not told the limit stopped it). The worst case is priced on the request body AS SENT (the
//                 prompt the tier pass gives it, JSON-escaped; without it, the patch's characters at their widest plus the framing), and `call` compares its own worst case to the room again before it sends anything.
//   BOOKING       A reply with a 2xx status is a paid call: it is booked on the task's ledger whether or not its answer can be read (the gateway's figure, else the reply's token counts). A call whose figure is not known (sent
//                 and aborted with nothing back, the broker's own deadline included, or a reply with neither the gateway's figure nor token counts) is never booked as spend at its worst case: the worst case is HELD as a
//                 pending estimate and settled at the gateway's own figure for the call (`tier-review-estimate.ts`, E2E-C-R7 INV3). After a request may have reached the model nothing is repeated (`TierReviewNoRetry`):
//                 only a failure before anything was sent is tried once more. A booking or a hold that fails is kept, and the meter refuses the task's next call until it is booked or held.
//   THE TOKEN     A reviewer grant of the kind `tier_review` (the Cloud gateway's kind for this): step = kind, one model, a 120 second life, a fresh jti per review (slots `tier_code`, `tier_security`, `tier_questions`, and `tier_vision` for the picture check: the gateway checks the slot against the grant only, it keeps no list of them), exactly the members kind, slot and
//                 `ceilingUsd`, the signed run price, the task's own workspace, and the call's OWN billing run as its `op` (a fresh id per call, TE2: the gateway's record of that run is exactly this call). The ceiling is this call's priced worst case: the gateway holds it inside the task's limit and the company's cap, refuses a call
//                 past it, and returns what is unused. SKEW: a gateway that does not know the kind answers 401: the review does not run, the person reads "could not run", the change cannot merge. Deploy the Cloud gateway first.
//   WHICH TASK    The call is made inside the tier pass for one task (`tierReviewTask`, an async scope the pass opens): a call outside it names no task and is refused. The call's own input stays exactly what the model is sent.
//   FAIL CLOSED   No gateway settings, no task-token signer or issuer, a task that is not this company's, a payer that cannot be resolved, a model the gateway has no price for, a redirect, a body over the bound, anything
//                 unreadable: no call, or a failed call, and the tier review is not recorded, so the change cannot merge. Nothing the gateway or the model sent is echoed.
import { randomUUID } from "node:crypto";
import { agentModelIdentity, agentModelName, isClaudeAgentModel, isRovaraAiPaused, VISION_MAX_OUTPUT_TOKENS, visionPictureTokens, type ModelSelection, type OrgId, type RunPrice } from "@agentx/contracts";
import { TierReviewAnswerCut, TierReviewCapError, TierReviewNoRetry, TierReviewUnsupported, tierReviewTask, type TierMeterAnswer, type TierReviewCall, type TierReviewImage, type TierReviewMeter, type ReplyFormatWord, type SchemaTrace, type TierReviewPurpose } from "../core/build-step/tier-review-calls.js";
import { taskPayerOf } from "../core/model-gateway/describer.js";
import { mintTaskToken, type TaskTokenDescriber } from "../core/model-gateway/token.js";
import { RUN_START_ACTION } from "../core/task-flow/money-stop.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { modelKeyIssueRecorder } from "../core/model-gateway/key-issues.js";
import { log } from "../core/task-flow/support.js";
import { readTask, workspaceOperations } from "../core/task-flow/reads.js";
import { readWorkspace } from "../core/task-flow/stage-machine.js";
import type { ReplyFormat } from "../core/build-step/review-reply-schemas.js";
import { gatewayCallUsd, type PricedPicture } from "./gateway-call-price.js";
import { readGatewayModelAccess } from "./gateway-model-access.js";
import { boundedText } from "./offered-models-http.js";
import { runPriceReader } from "./run-price-http.js";
import type { TaskKeyTokens } from "./offered-models-http.js";
import type { UsageBooking } from "./usage-booking.js";
import type { GatewayRunReader } from "./gateway-run-charges-http.js";
import { holdReviewCall, keepHeldReviewCall, readHeldReviewCalls, settleHeldReviewCalls, sweepHeldReviewCalls, type HeldReviewCall } from "./tier-review-estimate.js";

/** The path every task step's model call takes on the gateway. */
export const TIER_REVIEW_MESSAGES_PATH = "/v1/messages";
/** The step the token names: the grant's kind (the gateway refuses a reviewer grant whose step is another). */
export const TIER_REVIEW_STEP = "tier_review";
/** The reviewer kind of the grant (the gateway requires the step to equal it) and the slot each review asks under: one grant, with its own ceiling and a fresh jti, per review. */
export const TIER_REVIEW_KIND = "tier_review";
const SLOT_OF = { code_review: "tier_code", security_review: "tier_security", questions: "tier_questions", vision_review: "tier_vision" } as const;
/** The most a review answers (tokens): a list of findings. A picture check (BV9) answers a short JSON list, after thinking that counts toward the same limit (`VISION_MAX_OUTPUT_TOKENS`). */
const MAX_OUTPUT_TOKENS = 4_096;
const maxOutputOf = (purpose: TierReviewPurpose | undefined): number => (purpose === "vision_review" ? VISION_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS);
/** BV9: the pictures of a call as the price reads them: each one's media type and the most input tokens it can cost, from the size its header says (the gateway's own bound). */
const pricedPicturesOf = (images: readonly TierReviewImage[] | undefined): PricedPicture[] => (images ?? []).map((image) => ({ mediaType: image.mediaType, tokens: visionPictureTokens(image) }));
/** BV9: pictures ride only on a picture check, and a picture check always has some: anything else is refused before anything is read or sent. */
function refuseMisplacedPictures(purpose: TierReviewPurpose, images: readonly TierReviewImage[] | undefined): void {
  if (((images ?? []).length > 0) !== (purpose === "vision_review")) throw new Error(TIER_REVIEW_CALL_FAILED);
}
/** BV9: the user message's content: the prompt alone, or (a picture check) its pictures as inline JPEG blocks, bounded by the gateway, before the prompt. */
const messageContentOf = (prompt: string, images: readonly TierReviewImage[] | undefined): string | Array<Record<string, unknown>> =>
  images === undefined || images.length === 0 ? prompt : [...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } })), { type: "text", text: prompt }];
const REPLY_MAX_BYTES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 120_000;
export const TIER_REVIEW_CALL_FAILED = "The tier review call did not complete.";

export interface HostedTierReviewOptions {
  env: NodeJS.ProcessEnv;
  taskTokens: (() => TaskKeyTokens | undefined) | undefined;
  flow: TaskFlowDeps;
  companyId: OrgId;
  now: () => Date;
  /** The task's cap, less what it has spent, in dollars (`reviewerRoomUsd`): the same figure the hosted second review reads. Unknown money is 0. */
  taskRoomUsd(task: { taskId: string; companyId: OrgId; project: string }): Promise<number>;
  /** Whose limit `taskRoomUsd` is held to: the task's own, or its project's per-task limit when that is the lower (`reviewerRoomLimit`). Absent: the task's. Only the words depend on it. */
  roomLimit?(task: { taskId: string; companyId: OrgId; project: string }): Promise<"task" | "project">;
  /** Books the call's usage into the task's cost ledger (the workers' usage booking). */
  booking: Pick<UsageBooking, "bookUsageReport">;
  /** Whether the live gateway enforces a task's own limit from its token (`gateway-capabilities.ts`): only then is the limit signed into the review's grant (an older gateway refuses a claim it does not know). Absent: none is signed (the meter above still holds it). */
  taskLimitSupported?: () => Promise<boolean>;
  /** The gateway's record of a run's calls: where a held call's real figure comes from (`tier-review-estimate.ts`). Absent: a held call stays held (never spend). */
  runCharges?: GatewayRunReader;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** What the meter assumes a character of a patch costs in the request body when it is not given the prompt itself: the JSON escape of a control character is the widest (`\\u{1f}` is eight bytes once the body is JSON). */
const FALLBACK_BYTES_PER_CHAR = 8;
/** The role text, the answer format and the boundary lines around the patch in every prompt (`grownReviewPrompt`), with room to spare. */
const FRAMING_BYTES = 4_096;

/** The task and where it runs, from its own records: the payer is the task's (who asked for it), and the workspace and operation are the real ones the gateway can bind the token to. */
async function taskScopeOf(flow: TaskFlowDeps, task: NonNullable<Awaited<ReturnType<typeof readTask>>>) {
  const workspace = await readWorkspace(flow, task.workspaceId);
  const operation = (await workspaceOperations(flow, task.workspaceId)).filter((entry) => entry.kind === "task").at(-1);
  if (workspace === undefined || operation === undefined) throw new Error(TIER_REVIEW_CALL_FAILED);
  const resolved = await taskPayerOf({ operation, workspace, task });
  if (resolved === undefined) throw new Error(TIER_REVIEW_CALL_FAILED);
  return { ...resolved, workspaceId: workspace.id, operationId: operation.id, fence: operation.fence, records: { operation, workspace, task } };
}

/** The text of the model's answer. */
const textOf = (blocks: ReadonlyArray<{ type?: unknown; text?: unknown }>): string => blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("");

/**
 * The answers that prove nothing was charged. A status that is none of them returns, and the caller books it as a call that may have been paid for.
 *   - 401, 403, 409, 422, 429, 503: the gateway's refusals before any provider is called.
 *   - TE3: 400, 404, 413: a request the gateway (or the load balancer in front of it) refused before it was held (a body that does not parse or is too large, a path or model it does not serve), or a provider's error
 *     answer the gateway releases at $0 (it answers a charged provider failure as a 502, never a 4xx: model-gateway server.ts `providerFailure`, ANTHROPIC-FREE-ERRORS-1208).
 *   - TE3: any 5xx carrying the gateway's released mark (`x-rovara-call-released: 1`, model-gateway server.ts RELEASED_FAULT_HEADER): the gateway's positive word that the call was never sent or its hold was released. A 5xx
 *     without it (a load balancer's 502, a call that broke after the send) may have been charged and is held as before.
 */
const GATEWAY_REFUSALS = new Set([400, 401, 403, 404, 409, 413, 422, 429, 503]);
const RELEASED_HEADER = "x-rovara-call-released";
const provablyUncharged = (response: Response): boolean => GATEWAY_REFUSALS.has(response.status) || (response.status >= 500 && response.status <= 599 && response.headers.get(RELEASED_HEADER) === "1");
/**
 * OP 1228: how long a model is sent no reply format after one request that carried it was refused or went unanswered. Ten minutes: a first use of a schema can take about 90 seconds to compile, and the provider keeps the compiled copy,
 * so one timeout says "not ready yet", not "never": later items are sent the format again soon. One timeout must not cost the format for an hour.
 */
const REPLY_FORMAT_PAUSE_MS = 600_000;
/** After this many refusals of the format in a row, or this many unanswered requests with it (no answer with the format between), the model is sent none for an hour: a refusal that repeats is the model's or the account's, not one reply that could not match the schema (Opus and Sonnet 5.6 answer 400 for that one, and the same request can then succeed). */
const REPLY_FORMAT_REFUSALS_IN_A_ROW = 3;
const REPLY_FORMAT_LONG_PAUSE_MS = 3_600_000;
/** What the process remembers, per model name, of the reply format: until when it is paused, and how many refusals came in a row. Kept in this process only: a restart, or another server, starts without it (the per-item rules in `test-review-run.ts` do not depend on it). */
function replyFormatMemory(now: () => number) {
  const state = new Map<string, { until: number; refusals: number; silences: number }>();
  const of = (alias: string): { until: number; refusals: number; silences: number } => state.get(alias) ?? { until: 0, refusals: 0, silences: 0 };
  /** Keeps the counts, and pauses the model: an hour once `inARow` reaches the limit, else ten minutes. A pause already longer (another call's, in flight at the same time) is never shortened. */
  const pause = (alias: string, counts: { refusals: number; silences: number }, inARow: number): void => { state.set(alias, { ...counts, until: Math.max(of(alias).until, now() + (inARow >= REPLY_FORMAT_REFUSALS_IN_A_ROW ? REPLY_FORMAT_LONG_PAUSE_MS : REPLY_FORMAT_PAUSE_MS)) }); };
  return {
    paused: (alias: string): boolean => (state.get(alias)?.until ?? 0) > now(),
    /** A request that carried the format was refused: the number of refusals in a row, now counting this one. */
    refused: (alias: string): number => { const { refusals, silences } = of(alias); pause(alias, { refusals: refusals + 1, silences }, refusals + 1); return refusals + 1; },
    /** A request that carried the format went unanswered: counted like a refusal, in a count of its own (neither starts the other again). */
    unanswered: (alias: string): void => { const { refusals, silences } = of(alias); pause(alias, { refusals, silences: silences + 1 }, silences + 1); },
    /** A request that carried the format was answered: the format works for this model. */
    answered: (alias: string): void => { state.delete(alias); },
  };
}
const PROVIDER_ERROR_HEADER = "x-rovara-provider-error";
/** The `output_config` a reply format rides in. */
const outputConfigOf = (format: ReplyFormat): { format: ReplyFormat } => ({ format });
/** The body field a reply format rides in: nothing when there is none (today's body, byte for byte). */
const formatField = (format: ReplyFormat | undefined): { output_config?: { format: ReplyFormat } } => (format === undefined ? {} : { output_config: outputConfigOf(format) });
/** Writes what the request now in flight does about the reply format (see `SchemaTrace`): `involved` is whether the call's time is the format's to answer for, `word` what this request carries. */
const markRequest = (trace: SchemaTrace | undefined, involved: boolean, word: ReplyFormatWord): void => { if (trace !== undefined) { trace.schemaSent = involved; trace.format = word; } };
/** An answer came: nothing is the format's to answer for any more. */
const markAnswered = (trace: SchemaTrace | undefined): void => { if (trace !== undefined) trace.schemaSent = false; };
/**
 * A request refused for its reply format with nothing charged: the gateway's own 400, or its released 502 that says the provider rejected the request (a provider's 400 is answered as a 502 `provider_error` marked `rejected`). Only the 502:
 * the gateway marks its 503 "Rovara's AI is unavailable" and "model not enabled" (a Bedrock 401 or 403) `rejected` too, and an access fault is not the format's. The gateway gives no word that tells a provider's 400 for the schema from
 * its 400 for anything else, so a refusal is read as the format's and the pause is short (`REPLY_FORMAT_PAUSE_MS`) until it repeats.
 */
const formatRefused = (response: Response, format: ReplyFormat | undefined): boolean => format !== undefined && provablyUncharged(response) && (response.status === 400 || (response.status === 502 && response.headers.get(PROVIDER_ERROR_HEADER) === "rejected"));
class ReplyFormatRefused extends Error { constructor(readonly status: number) { super("the reply format was refused"); this.name = "ReplyFormatRefused"; } }
/** What a failed connection says when it never reached the gateway. */
const PRE_SEND = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

/** A failed connection that proves nothing reached the gateway: the name did not resolve, or the connection was refused. */
const provablyNotSent = (error: unknown, aborted: boolean): boolean => !aborted && PRE_SEND.has(String((error as { cause?: { code?: unknown } } | undefined)?.cause?.code));

async function refuseBeforeSend(response: Response): Promise<void> {
  if (!provablyUncharged(response)) return;
  // The status rides on the error's cause, so the log can tell a gateway that does not know the reviewer kind (401) from a limit or an outage; it is never shown to a person.
  if (response.status !== 422) throw new Error(TIER_REVIEW_CALL_FAILED, { cause: { gatewayStatus: response.status } });
  // A 422 with the code `budget_exceeded` is the limit of the task, the person, the project or the company, unless it is about the grant itself ("Key=reviewer": a source or an estimate the grant cannot serve, for example an
  // OpenRouter model): that one is not the spending limit. Any other or unreadable 422 is not read as the limit either.
  let refusal: { type?: unknown; message?: unknown } = {};
  try { refusal = (JSON.parse(await boundedText(response, 65_536)) as { error?: typeof refusal }).error ?? {}; } catch { /* unreadable: not the limit */ }
  if (refusal.type === "budget_exceeded" && !/Key=reviewer\b/u.test(typeof refusal.message === "string" ? refusal.message : "")) throw new TierReviewCapError();
  throw new TierReviewUnsupported();
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

/**
 * What a call cost, as the usage report the ledger books: the gateway's own figure when it gives a readable one (never above the call's worst case), else the reply's token counts; a reply with neither is undefined
 * (not known: held at the worst case, never booked at nothing and never booked as spend at the worst case).
 */
function usagePayload(input: { provider: string; modelId: string; usage: Record<string, unknown> | undefined; cost: string | null; worst: number }): { provider: string; modelId: string; tokens: Record<"input" | "output" | "cacheRead" | "cacheWrite", number>; costUsd?: number } | undefined {
  const { usage } = input;
  const tokens = { input: numberOf(usage?.["input_tokens"]), output: numberOf(usage?.["output_tokens"]), cacheRead: numberOf(usage?.["cache_read_input_tokens"]), cacheWrite: numberOf(usage?.["cache_creation_input_tokens"]) };
  const reported = input.cost === null ? Number.NaN : Number(input.cost);
  if (Number.isFinite(reported) && reported >= 0) return { provider: input.provider, modelId: input.modelId, tokens, costUsd: Math.min(reported, input.worst) };
  // Neither the gateway's figure nor token counts: the cost is not known (undefined), and the caller holds the worst case until the gateway's figure is read.
  return Object.values(tokens).some((count) => count > 0) ? { provider: input.provider, modelId: input.modelId, tokens } : undefined;
}

type UnbookedUsage = Parameters<UsageBooking["bookUsageReport"]>[0];

/** The call and the meter the tier pass takes (`deps.tierReviewCall`, `deps.tierReviewMeter`), or undefined when this install cannot make them (no gateway, no task-token key): the tier pass then says the reviews could not run. */
export function hostedTierReview(options: HostedTierReviewOptions): { call: TierReviewCall; meter: TierReviewMeter; sweep: NonNullable<TaskFlowDeps["tierReviewSettleHeld"]>; takesFormat: NonNullable<TaskFlowDeps["tierReviewTakesFormat"]> } | undefined {
  const { flow, companyId } = options;
  const settings = readGatewayModelAccess(options.env);
  if (settings === undefined || "problem" in settings) return undefined;
  let tokens: TaskKeyTokens | undefined;
  try { tokens = options.taskTokens?.(); } catch { return undefined; }
  if (tokens === undefined || typeof tokens.issuer !== "string" || tokens.issuer === "" || typeof tokens.signer?.sign !== "function" || typeof tokens.signer.publicJwk !== "function") return undefined;
  const { signer, issuer, sourcePin } = tokens;
  const nowMs = () => options.now().getTime();
  const send: typeof fetch = (input, init) => (options.fetch ?? fetch)(input, init);
  const readPrice = runPriceReader({ gatewayUrl: settings.gatewayUrl, signer, issuer, sourcePin, now: nowMs, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
  /**
   * Usage a call spent that the ledger would not take: kept in a row of its own (so a restart does not forget it) and in memory, and nothing more is paid for the task until it is booked (fail closed). The row is a new
   * partition nothing else reads; booking is idempotent on the entry id.
   */
  const unbookedPk = (taskId: string) => `TIER_REVIEW_UNBOOKED#${companyId}#${taskId}`;
  const unbooked = new Map<string, UnbookedUsage[]>();
  const keep = async (report: UnbookedUsage): Promise<void> => {
    unbooked.set(report.taskId, [...(unbooked.get(report.taskId) ?? []), report]);
    await flow.store.put({ item: { pk: unbookedPk(report.taskId), sk: `ENTRY#${report.entryId}`, entityType: "TIER_REVIEW_UNBOOKED", ...JSON.parse(JSON.stringify(report)) as Record<string, unknown> } }).catch(() => undefined);
  };
  /**
   * Calls whose cost is not known yet (`tier-review-estimate.ts`): each is kept in a row of its own (and in memory, for a row that could not be written) until it is settled. Its worst case must be HELD before the task
   * may pay for anything more (fail closed, as an unbooked usage); once held it never stops the task (admission counts the hold), and it is settled at the gateway's figure for the call's own run when that can be read.
   */
  type Held = HeldReviewCall & { held?: boolean };
  const heldCalls = new Map<string, Map<string, Held>>();
  const settleDeps = { store: flow.store, runCharges: options.runCharges, now: options.now, companyId, log: (entry: Record<string, unknown>) => note(entry) };
  const keepHeld = async (call: Held): Promise<void> => {
    heldCalls.set(call.taskId, (heldCalls.get(call.taskId) ?? new Map<string, Held>()).set(call.callId, call));
    await keepHeldReviewCall(flow.store, call).catch(() => undefined);
  };
  /** Every kept call of the task: held (or false: the task's next call is refused), then settled where the gateway's figure can be had (a call not settled yet stays held and kept). */
  const settleHeld = async (taskId: string): Promise<boolean> => {
    const stored = await readHeldReviewCalls(flow.store, companyId, taskId);
    const calls = new Map<string, Held>([...stored.map((call) => [call.callId, call] as const), ...(heldCalls.get(taskId) ?? new Map<string, Held>())]);
    const result = await settleHeldReviewCalls(settleDeps, [...calls.values()], (call) => (call as Held).held === true);
    const failed = new Set(result.holdFailed.map((call) => call.callId));
    const left = new Map<string, Held>(result.left.map((call) => [call.callId, { ...call, held: !failed.has(call.callId) }]));
    if (left.size === 0) heldCalls.delete(taskId); else heldCalls.set(taskId, left);
    return failed.size === 0;
  };
  const bookPending = async (taskId: string): Promise<boolean> => {
    const stored = (await flow.store.query({ pk: unbookedPk(taskId), sk: { op: "beginsWith", prefix: "ENTRY#" } })).items as unknown as UnbookedUsage[];
    const pending = new Map([...(unbooked.get(taskId) ?? []), ...stored].map((report) => [report.entryId, report]));
    for (const report of [...pending.values()]) {
      try {
        await options.booking.bookUsageReport({ companyId: report.companyId, taskId: report.taskId, entryId: report.entryId, at: report.at, payload: report.payload });
        pending.delete(report.entryId);
        await flow.store.delete({ key: { pk: unbookedPk(taskId), sk: `ENTRY#${report.entryId}` } }).catch(() => undefined);
      } catch { /* kept: the next call is refused */ }
    }
    if (pending.size === 0) unbooked.delete(taskId); else unbooked.set(taskId, [...pending.values()]);
    return await settleHeld(taskId) && pending.size === 0;
  };

  /** The task, only when it is this company's, still open and at a stage where a model call for it makes sense. */
  const openTask = async (taskId: string) => {
    const task = await readTask(flow, taskId);
    return task === undefined || task.companyId !== companyId || task.closedAt !== undefined || task.releasedAt !== undefined || task.workflow === undefined || ["CLOSED", "MERGED"].includes(task.workflow.stage) ? undefined : task;
  };
  /** The gateway's name for the model the checking stage chose, else the install's agent route (the one every task step without a choice of its own is dispatched with, as the token describer reads it). */
  const modelOf = async (model: ModelSelection | undefined): Promise<string | undefined> => {
    if (model !== undefined) return agentModelName(model);
    try { return (await flow.modelAccess?.route())?.alias; } catch { return undefined; }
  };
  /** The worst this call can cost: the gateway's price for the model over the request body exactly as it is sent (JSON, so every quote and newline of the prompt counts). */
  const worstOf = async (alias: string, user: string, extra: { pictures?: readonly PricedPicture[] | undefined; purpose?: TierReviewPurpose | undefined; format?: ReplyFormat | undefined } = {}): Promise<{ price: RunPrice; worst: number } | undefined> => {
    const price = await readPrice(companyId, alias);
    // BV9: a picture check answers a short JSON list (`VISION_MAX_OUTPUT_TOKENS`) and is priced with its pictures, as the gateway holds it. OP 1228: a reply format is in the request body, so its bytes are in the price (the gateway holds the body's bytes).
    const worst = gatewayCallUsd(price, { system: "", user, maxOutputTokens: maxOutputOf(extra.purpose), images: extra.pictures, ...(extra.format === undefined ? {} : { outputConfig: outputConfigOf(extra.format) }) });
    return price === undefined || worst === undefined ? undefined : { price, worst };
  };

  /**
   * The task's own limit rides on the review's grant as `tlim`, as it does on the task's own token (`describer.ts`): the gateway's task row is then held to it on every review call, not only the broker's meter, so a limit frozen at
   * plan approval (or lifted by Continue) binds the background reviews at the gateway too. Only where the live gateway says it enforces one, and never from a limit that cannot be read.
   */
  const taskLimitOf = async (task: { taskLimitMicros?: number | undefined }): Promise<{ taskLimitMicros?: number }> => {
    const micros = task.taskLimitMicros;
    if (options.taskLimitSupported === undefined || micros === undefined || !Number.isSafeInteger(micros) || micros <= 0) return {};
    return await options.taskLimitSupported().catch(() => false) ? { taskLimitMicros: micros } : {};
  };

  /** A log line never changes an answer: a flow whose log cannot be written (no company) still refuses and fails as it did. */
  const note = (entry: Record<string, unknown>): void => { try { log(flow, entry); } catch { /* the answer stands */ } };
  /** The limit the room is held to, for the words only: the project's when it is the lower, else the task's (a read that fails says the task's). */
  const limitOfRoom = async (task: { taskId: string; project: string }): Promise<"task" | "project"> => {
    try { return await options.roomLimit?.({ taskId: task.taskId, companyId, project: task.project }) ?? "task"; } catch { return "task"; }
  };
  /** The limit a call whose own worst case does not fit in the room is told as: the project's when that binds, else "less than it could cost". */
  const roomCapOf = async (task: { taskId: string; project: string }): Promise<"project" | "room_short"> => (await limitOfRoom(task) === "project" ? "project" : "room_short");
  /** What a room stop is on the card: the project's when its per-task limit is the one that binds the room, else `otherwise` (the task's own). */
  const stopOfRoom = async (task: { taskId: string; project: string }, otherwise: "no_room" | "room_short"): Promise<"project_cap" | "no_room" | "room_short"> => (await limitOfRoom(task) === "project" ? "project_cap" : otherwise);
  /** Why the meter said no (one fixed word, with the task) and what it answers: each stop has its own words on the card (the failure kind stays `cap`), and the log says which one it was. */
  type Stop = Exclude<TierMeterAnswer, true | "unavailable">;
  const refused = (taskId: string, reason: "run_not_admitted" | "no_room" | "worst_case_over_room", answer: Stop | "unavailable", extra: Record<string, unknown> = {}): Stop | "unavailable" => {
    note({ event: "tier_review.meter_refused", taskId, reason, ...extra });
    return answer;
  };
  /** What the admission's refusal of a run is on the card: the task's, the project's or the company's day limit, a spend that could not be read; anything else is not a spending limit and is not worded as one. */
  const stopOfAdmission = (code: string): Stop | "unavailable" => code === "task_cap" ? false : code === "project_task_cap" ? "project_cap" : code === "company_day_cap" ? "day_cap" : code === "spend_unknown" ? "spend_unknown" : "unavailable";
  /**
   * OP 1228: the reply format a call to `alias` really sends: only a Claude model on its own name (every other model and provider gets today's body, byte for byte), and not one a request already refused it, or went unanswered
   * with it, within `REPLY_FORMAT_PAUSE_MS` (an hour after refusals in a row). The meter and the call both ask here, so the price and the body agree.
   */
  const formats = replyFormatMemory(nowMs);
  const formatWordOf = (alias: string, wanted: ReplyFormat | undefined): ReplyFormatWord => (wanted === undefined || !isClaudeAgentModel(alias) ? "plain" : formats.paused(alias) ? "paused" : "sent");
  const formatFor = (alias: string, wanted: ReplyFormat | undefined): ReplyFormat | undefined => (formatWordOf(alias, wanted) === "sent" ? wanted : undefined);
  /** A request that carried `format` went unanswered: the model is paused from it (a request that carried none says nothing about it). */
  const pauseFormat = (alias: string, format: ReplyFormat | undefined): void => { if (format !== undefined) formats.unanswered(alias); };
  const meter: TierReviewMeter = async ({ taskId, model, promptChars, prompt, purpose, pictures, format }) => {
    try {
      const task = await openTask(taskId);
      if (task === undefined || !(await bookPending(taskId))) return "unavailable";
      const verdict = await flow.admission.admit({ companyId, action: RUN_START_ACTION, idempotencyKey: `tier-review:${taskId}:${randomUUID()}`, projectName: task.project, subject: { type: "task", id: taskId } });
      if (!verdict.allowed) return refused(taskId, "run_not_admitted", stopOfAdmission(verdict.code), { admission: verdict.code });
      const room = await options.taskRoomUsd({ taskId, companyId, project: task.project });
      if (!(room > 0)) return refused(taskId, "no_room", await stopOfRoom(task, "no_room"));
      const alias = await modelOf(model);
      if (alias === undefined) return "unavailable";
      // The prompt actually sent when the caller has it; else the widest it could be (the patch's characters, each at its widest in JSON, and the framing around it).
      const priced = await worstOf(alias, prompt ?? "x".repeat(Math.max(0, promptChars) * FALLBACK_BYTES_PER_CHAR + FRAMING_BYTES), { purpose, pictures, format: formatFor(alias, format) });
      if (priced === undefined) return "unavailable";
      return priced.worst <= room ? true : refused(taskId, "worst_case_over_room", await stopOfRoom(task, "room_short"), { worstUsd: priced.worst, roomUsd: room });
    } catch {
      return "unavailable";
    }
  };

  /**
   * A picture check's answer, or a test review's or a page check's (`cutIsFailure`, which names the check: its log line is its own), that stopped at its limit is thrown as one, with one log line: the limit and the counts (how much of it was thinking, where the provider says), never the answer. Any
   * other review's is returned as it is.
   */
  const refuseCutAnswer = (purpose: TierReviewPurpose, cutIsFailure: true | "page_check" | undefined, taskId: string, body: { stop_reason?: unknown; usage?: Record<string, unknown> } | undefined, text: string, replyFormat: ReplyFormatWord): void => {
    const vision = purpose === "vision_review";
    if (!(vision || (purpose === "code_review" && cutIsFailure !== undefined)) || body?.stop_reason !== "max_tokens") return;
    const thinking = (body.usage?.["output_tokens_details"] as { thinking_tokens?: unknown } | null | undefined)?.thinking_tokens;
    note({ event: vision ? "vision_review.answer_cut" : cutIsFailure === "page_check" ? "page_check.answer_cut" : "test_review.answer_cut", taskId, maxTokens: maxOutputOf(purpose), replyFormat, outputTokens: numberOf(body.usage?.["output_tokens"]), ...(typeof thinking === "number" ? { thinkingTokens: thinking } : {}) });
    throw new TierReviewAnswerCut(text);
  };

  /** A call whose request carried the format and was answered whole leaves one line, so the logs can show that the format was sent and taken (a call without it writes no line when it answers, as before). */
  const noteFormatAnswered = (format: ReplyFormat | undefined, taskId: string, purpose: TierReviewPurpose, replyFormat: ReplyFormatWord): void => { if (format !== undefined) note({ event: "tier_review.answered", taskId, purpose, replyFormat }); };

  type CallInput = Parameters<TierReviewCall>[0];
  /** One request to the gateway: with `format` (priced and sent with it) or without (today's body, byte for byte). */
  const sendOnce = async ({ model, prompt, purpose, signal, images, cutIsFailure, trace }: CallInput, taskId: string, task: NonNullable<Awaited<ReturnType<typeof openTask>>>, alias: string, format: ReplyFormat | undefined, word: ReplyFormatWord, involved: boolean): Promise<string> => {
    const priced = await worstOf(alias, prompt, { purpose, pictures: pricedPicturesOf(images), format });
    if (priced === undefined) throw new Error(TIER_REVIEW_CALL_FAILED);
    // The meter's answer is not the last word: this call's own worst case, for the prompt as it is sent, must fit in what the task has left NOW.
    if (!(priced.worst <= await options.taskRoomUsd({ taskId, companyId, project: task.project }))) throw new TierReviewCapError(await roomCapOf(task));
    const scope = await taskScopeOf(flow, task);
    // A reviewer grant of the kind `tier_review` (step = kind, one model, a 120 second life, a fresh jti), bound to the task's own workspace and the call's own run (below), with this call's priced worst case as its ceiling: the gateway
    // holds that ceiling inside the task's limit and the company's cap, refuses a call past it, and gives back what is unused.
    const slot = SLOT_OF[purpose];
    // TE2: the call is its own billing run: its key is bound to the call's own id, never the task's run, so the gateway's record of that run is exactly this call (`tier-review-estimate.ts`) and the task's run never
    // holds a review call (its run-level settle cannot count one twice). The key is used for this one request only.
    const callId = randomUUID();
    const taskLimit = await taskLimitOf(task);
    const describer: TaskTokenDescriber = {
      describe: async () => undefined,
      describeReviewer: async () => ({ companyId, project: task.project, ...(scope.person === undefined ? {} : { person: scope.person }), payer: scope.payer, taskId, step: TIER_REVIEW_STEP,
        ...(scope.origin === undefined ? {} : { origin: scope.origin }), models: [alias], reviewer: { kind: TIER_REVIEW_KIND, slot, ceilingUsd: Math.min(priced.worst, 1_000_000) }, ...taskLimit }),
      reviewerMinted: async () => undefined,
    };
    // RUN-KEY-RECORD: the key is recorded as issued on the run it is bound to (the call's own), before it is signed; the task's run record is not touched (no review call is on it).
    const minted = await mintTaskToken({ signer, issuer, sourcePin, describer, now: nowMs, runPrice: async () => priced.price, recordKeyIssued: modelKeyIssueRecorder(flow.store, options.now) }, { workspaceId: scope.workspaceId, operationId: callId, fence: scope.fence, reviewerSlot: slot }, scope.records);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const guard = AbortSignal.any([signal, timeout]);
    const sentAt = options.now().toISOString();
    // A figure that is known (the gateway's, or the reply's token counts) is booked as spend. One that is not (a send that was cut off, a failure after the model may have been called, a reply with no figure) is HELD at
    // the worst case and settled at the gateway's own figure for this call later (`tier-review-estimate.ts`): never booked as spend at the worst case.
    const bookUsage = async (usage: Record<string, unknown> | undefined, cost: string | null): Promise<void> => {
      const payload = usagePayload({ provider: model?.provider ?? agentModelIdentity(alias).provider, modelId: alias, usage, cost, worst: priced.worst });
      if (payload === undefined) {
        const call: Held = { callId, companyId, taskId, modelId: alias, worstMicros: Math.ceil(priced.worst * 1_000_000), sentAt, endedAt: options.now().toISOString(), keyExpiresAt: new Date(minted.expiresAt).toISOString() };
        await keepHeld(call);
        try { await holdReviewCall(flow.store, call); call.held = true; } catch { throw new TierReviewNoRetry(); }
        return;
      }
      const report: UnbookedUsage = { companyId, taskId, entryId: `tier-review:${callId}`, at: options.now().toISOString(), payload };
      try { await options.booking.bookUsageReport(report); } catch { await keep(report); throw new TierReviewNoRetry(); }
    };
    let response: Response;
    // OP 1228: from here until an answer comes, a failure may be the format's (a compile that outlasts the deadline), and the caller is told so (`callFailureOf`).
    markRequest(trace, involved, word);
    try {
      response = await send(new URL(TIER_REVIEW_MESSAGES_PATH, settings.gatewayUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": minted.token, "anthropic-version": "2023-06-01" },
        // BV9: a picture check sends its pictures (inline JPEG, bounded by the gateway) before the prompt; every other review sends the prompt alone, as before.
        body: JSON.stringify({ model: alias, max_tokens: maxOutputOf(purpose), messages: [{ role: "user", content: messageContentOf(prompt, images) }], ...formatField(format) }),
        signal: guard,
        // The token goes to the gateway only: a redirect is never followed.
        redirect: "manual",
      });
    } catch (error) {
      // Only a failure that proves nothing was sent (the name did not resolve, the connection was refused) may be tried once more. Anything else (aborted, or a socket cut after the request was written) may have reached the model:
      // its worst case is held until the gateway's figure for it is read, and it is never repeated.
      if (provablyNotSent(error, guard.aborted)) throw new Error(TIER_REVIEW_CALL_FAILED, { cause: error });
      pauseFormat(alias, format);
      await bookUsage(undefined, null);
      throw new TierReviewNoRetry();
    }
    // Not 2xx. The gateway's own refusals come before any provider is called (401 a kind it does not know, 403, 409, 422 a limit or an unsupported source, 429, 503 unavailable), a 400, 404 or 413 is never charged, nor a 5xx
    // the gateway marks released (`provablyUncharged`): nothing was spent. Any other status may come AFTER the model was called (an upstream failure): booked at the gateway's figure when it gives one, else held at the worst
    // case until that figure is read, and never repeated.
    if (response.status < 200 || response.status >= 300) {
      // OP 1228: a request the gateway or the provider refused for its format, with nothing charged, is asked once more without it (`callOnce`).
      if (formatRefused(response, format)) throw new ReplyFormatRefused(response.status);
      await refuseBeforeSend(response);
      pauseFormat(alias, format);
      await bookUsage(undefined, response.headers.get("x-rovara-cost-usd"));
      throw new TierReviewNoRetry();
    }
    markAnswered(trace);
    if (format !== undefined) formats.answered(alias);
    // A 2xx is a call that was paid for: it is booked whether or not its answer can be read, and never repeated.
    let body: { content?: unknown; stop_reason?: unknown; usage?: Record<string, unknown> } | undefined;
    try { body = JSON.parse(await boundedText(response, REPLY_MAX_BYTES)) as typeof body; } catch { body = undefined; }
    await bookUsage(body?.usage, response.headers.get("x-rovara-cost-usd"));
    const blocks = Array.isArray(body?.content) ? body.content as Array<{ type?: unknown; text?: unknown }> : undefined;
    if (isRovaraAiPaused(response.status, body) || blocks === undefined || blocks.some((block) => block === null || typeof block !== "object")) throw new TierReviewNoRetry(TIER_REVIEW_CALL_FAILED);
    refuseCutAnswer(purpose, cutIsFailure, taskId, body, textOf(blocks), word);
    noteFormatAnswered(format, taskId, purpose, word);
    return textOf(blocks);
  };
  /**
   * OP 1228: one review call. A Claude model is sent the reply format (`formatFor`); when the request is refused for it and nothing was charged (a 400, or the gateway's released 502 for a provider that rejected the request), the model is
   * remembered as one that does not take it, a line says so, and the call is sent ONCE more with today's exact body. Any other failure is the call's, as before.
   */
  const callOnce: TierReviewCall = async (input) => {
    refuseMisplacedPictures(input.purpose, input.images);
    const taskId = tierReviewTask.getStore()?.taskId;
    if (taskId === undefined) throw new Error(TIER_REVIEW_CALL_FAILED);
    const task = await openTask(taskId);
    const alias = await modelOf(input.model);
    if (task === undefined || alias === undefined) throw new Error(TIER_REVIEW_CALL_FAILED);
    const format = formatFor(alias, input.format);
    try {
      return await sendOnce(input, taskId, task, alias, format, formatWordOf(alias, input.format), format !== undefined);
    } catch (error) {
      if (format === undefined || !(error instanceof ReplyFormatRefused)) throw error;
      const inARow = formats.refused(alias);
      note({ event: "tier_review.reply_format_refused", taskId, purpose: input.purpose, gatewayStatus: error.status, inARow });
      // The re-send is plain, but the time it has was spent on the format: a timeout of it is the format's to answer for too (`SchemaTrace.schemaSent`), never the final "sent, not answered".
      return sendOnce(input, taskId, task, alias, undefined, "plain", true);
    }
  };
  /** A review call that failed for a reason other than the task's limit leaves one line (the error's name and the gateway's status when it refused): the reviews' failure words are the same for every outage. */
  const call: TierReviewCall = async (input) => {
    try {
      return await callOnce(input);
    } catch (error) {
      // A cut answer has its own line (`refuseCutAnswer`): the call itself did not fail.
      if (!(error instanceof TierReviewCapError) && !(error instanceof TierReviewAnswerCut)) {
        const status = (error as { cause?: { gatewayStatus?: unknown } } | undefined)?.cause?.gatewayStatus;
        note({ event: "tier_review.call_failed", taskId: tierReviewTask.getStore()?.taskId, purpose: input.purpose, error: error instanceof Error ? error.name : "unknown", ...(typeof status === "number" ? { gatewayStatus: status } : {}), replyFormat: input.trace?.format ?? "plain" });
      }
      throw error;
    }
  };
  /** OP 1228: whether a review on this model would be sent a reply format (a pause aside). A read that fails answers yes: the caller that asks has no time for a first compile. OP 1229: `now` asks what a call made at this moment would carry: no while
   * the format is paused, or when the model cannot be named. */
  const takesFormat = async (model: ModelSelection | undefined, options: { now?: true } = {}): Promise<boolean> => {
    const alias = await modelOf(model);
    if (options.now === true) return alias !== undefined && isClaudeAgentModel(alias) && !formats.paused(alias);
    return alias === undefined || isClaudeAgentModel(alias);
  };
  return { call, meter, takesFormat, sweep: (maxMs: number) => sweepHeldReviewCalls(settleDeps, maxMs) };
}

/** Gives the flow's deps the hosted call and meter, where this install can make them. Without them the tier pass records that the reviews could not run, and the change cannot merge through Rovara. */
export function wireHostedTierReview(options: HostedTierReviewOptions): void {
  const built = hostedTierReview(options);
  if (built !== undefined) Object.assign(options.flow, { tierReviewCall: built.call, tierReviewMeter: built.meter, tierReviewTakesFormat: built.takesFormat, tierReviewSettleHeld: built.sweep });
}
