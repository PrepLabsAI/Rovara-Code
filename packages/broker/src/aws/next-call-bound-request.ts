// The most the NEXT model call of a task can cost (the pre-call spend check) is worked out over the model gateway's rate quotes, and those quotes are signed with the task key, which only the BROKER may use.
// So the dispatcher does not compute the bound: it ASKS the broker, once and in time, with one small event naming the company and the task, and the broker answers with the bound it worked out
// itself (its own store, its own signing: the same reader the broker's own money stop uses). The dispatcher holds no signing right for this. Anything but a clear answer is "unknown", and unknown stops the
// task as unknown spend (the owner's rule: an unknown spending bound fails closed).
//
// The broker side (`answerNextCallBound`) is a plain function over what it is given, with no router in it: the helper function BrokerModelAccess (model-access-helper.ts) serves the event under the broker's role.
import { GatewayReadFailedError } from "../core-host/gateway-read-retry.js";
import { NEXT_CALL_READ_FAILED } from "../core-host/next-call-bound.js";
import { OrgIdSchema, type DocumentStore, type OrgId } from "@agentx/contracts";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";
import { MODEL_CHECK_REFRESH_FUNCTION_VARIABLE, NEXT_CALL_BOUND_SOURCE } from "./model-check-refresh.js";
import type { NextCallReader } from "../core-host/next-call-bound.js";
import { readTask } from "../core/task-flow/reads.js";

/** The helper function the dispatcher invokes (BrokerModelAccess: it runs under the broker's role and answers only the allowlisted events of model-check-refresh.ts; the same variable as the model check's). */
export const NEXT_CALL_BOUND_FUNCTION_VARIABLE = MODEL_CHECK_REFRESH_FUNCTION_VARIABLE;
/** The event the dispatcher sends: `{ source: "agentx.next-call-bound", companyId, taskId, project? }`. */
export { NEXT_CALL_BOUND_SOURCE };
const INVOKE_TIMEOUT_MS = 15_000;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const Event = z.object({ source: z.literal(NEXT_CALL_BOUND_SOURCE), companyId: OrgIdSchema, taskId: z.string().regex(TASK_ID), project: z.string().min(1).max(200).optional() }).strict();

/** Why a bound is unknown (fixed words, never a message, a name or a figure of a company). */
export const NEXT_CALL_UNKNOWN_REASONS = ["bad_event", "task_not_found", "company_mismatch", "project_mismatch", "no_reader", "read_failed", "bound_unavailable"] as const;
export type NextCallUnknownReason = (typeof NEXT_CALL_UNKNOWN_REASONS)[number];
/** What the broker answers: the bound in micro-dollars, or that it cannot be worked out (and why). */
export type NextCallBoundAnswer = { state: "known"; micros: number } | { state: "unknown"; reason: NextCallUnknownReason };
const Answer = z.union([
  z.object({ state: z.literal("known"), micros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ state: z.literal("unknown"), reason: z.enum(NEXT_CALL_UNKNOWN_REASONS) }).strict(),
]);
const Envelope = z.object({ statusCode: z.literal(200), body: z.string() }).passthrough();

/** The company and task an event names (and the project it says the task runs in, when it says one), or undefined when the event is anything else (including a malformed one). */
export function nextCallBoundEventOf(event: unknown): { companyId: OrgId; taskId: string; project?: string } | undefined {
  const parsed = Event.safeParse(event);
  if (!parsed.success) return undefined;
  const { companyId, taskId, project } = parsed.data;
  return { companyId, taskId, ...(project === undefined ? {} : { project }) };
}

/** What the broker needs to answer: the company's own store, and the bound reader over that store (undefined where the install has none: unknown). */
export interface NextCallBoundDeps {
  store: (companyId: OrgId) => Promise<Pick<DocumentStore, "get">>;
  reader: (store: Pick<DocumentStore, "get">, companyId: OrgId) => NextCallReader | undefined;
}

const unknown = (reason: NextCallUnknownReason): NextCallBoundAnswer => ({ state: "unknown", reason });

/**
 * The broker's side. The task must exist in the company's own store, belong to the company the event names, and (when the event names a project) run in that project; anything else is refused as unknown
 * without reading a rate. The bound is then the broker's own reading for the task's project and its own change of models. Never throws: a read that fails is unknown.
 */
export async function answerNextCallBound(event: unknown, deps: NextCallBoundDeps): Promise<NextCallBoundAnswer> {
  const asked = nextCallBoundEventOf(event);
  if (asked === undefined) return unknown("bad_event");
  try {
    const store = await deps.store(asked.companyId);
    const task = await readTask({ store: store as DocumentStore }, asked.taskId);
    if (task === undefined || task.taskId !== asked.taskId) return unknown("task_not_found");
    if (task.companyId !== asked.companyId) return unknown("company_mismatch");
    if (typeof task.project !== "string" || task.project === "" || (asked.project !== undefined && asked.project !== task.project)) return unknown("project_mismatch");
    const reader = deps.reader(store, asked.companyId);
    if (reader === undefined) return unknown("no_reader");
    const micros = await reader(asked.companyId, task.project, task.modelChange, asked.taskId);
    return typeof micros === "number" && Number.isSafeInteger(micros) && micros >= 0 ? { state: "known", micros } : unknown("bound_unavailable");
  } catch {
    // A gateway read that got no answer (`NEXT_CALL_READ_FAILED`) or a store that failed: worth asking again.
    return unknown("read_failed");
  }
}

/** Where a bound the dispatcher could not get went wrong: asking the broker (`invoke`), reading its answer (`answer`), or the broker's own "unknown" (`broker`). */
export type NextCallBoundStage = "invoke" | "answer" | "broker";

/**
 * The dispatcher's side: the bound reader the run-start check calls. It ALWAYS returns a reader (an install with no way to ask is not "no check": its bound is unknown and the task stops, as the owner decided).
 * The reader resolves to the broker's number, or to undefined (unknown) on any failure: no function name, a timeout after 15 seconds, an invoke error, a function error, an answer that is not exactly the
 * known or unknown shape. Each unknown writes one fixed-words line (`log`: the company, the stage and the reason; nothing else).
 */
export function nextCallReaderFromBroker(env: NodeJS.ProcessEnv, clientConfiguration: { region?: string }, log: (entry: Record<string, unknown>) => void, client?: Pick<LambdaClient, "send">): NextCallReader {
  const functionName = env[NEXT_CALL_BOUND_FUNCTION_VARIABLE];
  let lambda: Pick<LambdaClient, "send"> | undefined = client;
  const unknownBound = (companyId: string, stage: NextCallBoundStage, reason: string): undefined => {
    try { log({ event: "dispatch.next_call_bound_unknown", companyId, stage, reason }); } catch { /* a log that fails never turns an unknown bound into a known one */ }
    return undefined;
  };
  return async (companyId, project, _modelChange, taskId) => {
    if (functionName === undefined || functionName === "") return unknownBound(companyId, "invoke", "no_helper_function");
    if (taskId === undefined) return unknownBound(companyId, "invoke", "no_task");
    let answer: NextCallBoundAnswer;
    try {
      lambda ??= new LambdaClient(clientConfiguration);
      const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify({ source: NEXT_CALL_BOUND_SOURCE, companyId, taskId, project })) }), { abortSignal: AbortSignal.timeout(INVOKE_TIMEOUT_MS) });
      if (response.StatusCode !== 200 || response.FunctionError !== undefined || response.Payload === undefined || response.Payload.byteLength > 16_000) return unknownBound(companyId, "invoke", "invoke_failed");
      try { answer = Answer.parse(JSON.parse(Envelope.parse(JSON.parse(Buffer.from(response.Payload).toString("utf8"))).body)); } catch { return unknownBound(companyId, "answer", "bad_answer"); }
    } catch (error) {
      return unknownBound(companyId, "invoke", error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "invoke_failed");
    }
    if (answer.state === "known") return answer.micros;
    unknownBound(companyId, "broker", answer.reason);
    // MONEY-READ: the broker's gateway read got NO answer (after the shared client's retry): a read failure, which the run-start gate asks again for when the run is redelivered; any other unknown stops at once.
    if (answer.reason === "read_failed") throw new GatewayReadFailedError(NEXT_CALL_READ_FAILED, { reason: "broker_read_failed" });
    return undefined;
  };
}
