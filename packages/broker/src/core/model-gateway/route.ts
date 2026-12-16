import { errorBody, AgentXError, MODEL_ACCESS_ADDRESS_CA_HEADER, PAYER_UNRESOLVED, TASK_TOKEN_SECONDS, REVIEWER_GRANT_SECONDS, splitRunPriceBaseBand, type RateQuoteV1, type RunPrice } from "@agentx/contracts";
import type { CallbackCapabilities } from "../../callbacks.js";
import type { BrokerRequest, BrokerResponse } from "../../handler.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { mintTaskToken, MODEL_ACCESS_INVALID, type TaskTokenDeps } from "./token.js";
import { hasNoTask, readTaskTokenRecords, type TaskTokenRecords } from "./records.js";
import { withinTaskTokenDeadline } from "./deadline.js";
import { evalHealthTokenDescriber } from "./health.js";
import { taskTokenScope } from "./cx-a/request-scope.js";
import { priceMissOf, type RunPriceMiss } from "./cx-a/run-price.js";

export const MODEL_ACCESS_PATH = "/v1/internal/model-access";
export type ModelGateway = Omit<TaskTokenDeps, "now"> & {
  gatewayUrl: string; runPrice?: ((model: string) => Promise<RunPrice | RunPriceMiss | undefined>) | undefined;
  /** Task cost truth: the gateway's rate quote for the company's source and one model. Sent beside the run price for PRICING only (never signed into the token), and also to a reviewer key slot, which gets no run price. */
  rateQuote?: (companyId: string, model: string) => Promise<RateQuoteV1 | undefined>;
  /**
   * #1690: where a WORKER reaches the gateway, when that is not `gatewayUrl`: the install gateway's internal load balancer (no 30-second limit) and the authority that issued its
   * certificate, which the worker trusts for that origin only. Undefined, a read that fails, or a worker that does not send MODEL_ACCESS_ADDRESS_CA_HEADER: the worker is told
   * `gatewayUrl`, as before. The broker's own calls never use it.
   */
  workerEntry?: () => Promise<{ baseUrl: string; caCertificate: string } | undefined>;
};
const fixedRefusals = new Set([
  "CALLBACK_FORBIDDEN: callback capability is required", "CALLBACK_FORBIDDEN: invalid capability",
  "CALLBACK_FORBIDDEN: invalid capability signature", "CALLBACK_FORBIDDEN: capability does not allow model-access",
  "CALLBACK_FORBIDDEN: this operation has no model access", `CALLBACK_FORBIDDEN: ${PAYER_UNRESOLVED}`,
  "STALE_FENCE: callback no longer owns the workspace",
]);
/** LIMIT-001: the task's limit figures the answer states beside the key (a run with no task, no wiring, or a read that fails states none). */
const taskLimitOf = async (flow: TaskFlowDeps, records: TaskTokenRecords | undefined) =>
  records === undefined || flow.taskLimitFigures === undefined ? undefined : flow.taskLimitFigures(records.task).catch(() => undefined);
/** The capability is the only request input used. No request claim can reach the signer. */
export async function handleModelAccess(flow: TaskFlowDeps, capabilities: CallbackCapabilities, gateway: ModelGateway, request: BrokerRequest): Promise<BrokerResponse> {
  try {
    return await withinTaskTokenDeadline(async deadline => {
      const scope = taskTokenScope(capabilities, gateway.describer, request);
      // The task path first, exactly as before #1026: a task's token mint makes no extra read. Only when the operation's workspace has no task at all, an opt-in eval health run's own preparation (L4-EVH) is described from the broker's own claim; any other refusal stays the task path's.
      let records: TaskTokenRecords | undefined;
      let health: Awaited<ReturnType<typeof evalHealthTokenDescriber>>;
      try { records = await readTaskTokenRecords(flow, scope, deadline); } catch (error) {
        if (!hasNoTask(error)) throw error;
        health = await evalHealthTokenDescriber(flow, scope, deadline);
        if (health === undefined) throw error;
      }
      const minted = await mintTaskToken({ ...gateway, ...(health === undefined ? {} : { describer: health }), now: () => (flow.now?.() ?? new Date()).getTime() }, scope, records, deadline).catch(error => {
        // MONEY-READ: WHY there is no price (the read's kind and reason, the HTTP status and the gateway's reason code, the model, and the source and connection version expected and got), never one sentence for every cause.
        if (error instanceof AgentXError && error.code === "RUNTIME_UNAVAILABLE") flow.log?.({ event: "hosted_run_price_unavailable", operationId: scope.operationId, ...priceMissOf(error) });
        throw error;
      });
      deadline.check();
      const runPrice = minted.runPrice;

      deadline.check();
      // The quote is read for the one model the token allows; a read that fails is no quote (the worker prices from the run price, or the catalog row for a slot).
      const quote = minted.models.length === 1 && gateway.rateQuote !== undefined ? await gateway.rateQuote(minted.companyId, minted.models[0]!).catch(() => undefined) : undefined;
      // LIMIT-001: the limit the task is held to and what it has spent, for the worker's check before every call; a read that fails states none.
      const taskLimit = await taskLimitOf(flow, records);
      deadline.check();
      // #1690: only a worker that says it trusts an address's own authority is told the entrance (an older one would drop the authority and fail every call).
      const entry = request.headers[MODEL_ACCESS_ADDRESS_CA_HEADER] === "1" ? await gateway.workerEntry?.().catch(() => undefined) : undefined;
      deadline.check();
      const address = entry === undefined ? { baseUrl: gateway.gatewayUrl } : { baseUrl: entry.baseUrl, caCertificate: entry.caCertificate };
      // Only these three metadata fields may be logged; never the token or a description.
      flow.log?.({ operationId: scope.operationId, iat: minted.expiresAt / 1000 - (scope.reviewerSlot === undefined ? TASK_TOKEN_SECONDS : REVIEWER_GRANT_SECONDS), exp: minted.expiresAt / 1000 });
      return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ ...address, apiKey: minted.token, expiresAt: minted.expiresAt, ...(taskLimit === undefined ? {} : { taskLimit }), ...(runPrice === undefined ? {} : splitRunPriceBaseBand(runPrice)), ...(quote === undefined ? {} : { rateQuote: quote }) }) };
    });
  } catch (error) {
    if (error instanceof AgentXError && error.code === "RUNTIME_UNAVAILABLE") return { statusCode: 503, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(errorBody({ code: "RUNTIME_UNAVAILABLE", message: priceMissOf(error) === undefined ? "Rovara does not know this model's price, so it did not start the run" : error.message })) };
    if (error instanceof AgentXError && fixedRefusals.has(error.message)) throw error;
    return { statusCode: 401, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ error: { type: "authentication_error", message: MODEL_ACCESS_INVALID } }) };
  }
}
