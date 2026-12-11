import {
  TaskPersonInviteClaimRequestSchema,
  TaskPersonInviteOutcomeSchema,
  type TaskPersonInviteClaimRequest,
  type TaskPersonInviteOutcome,
} from "@agentx/contracts";

export interface TaskPersonInviteInvokeReply { FunctionError?: string; Payload?: Uint8Array }
export type TaskPersonInviteInvoker = (input: {
  invocationType: "RequestResponse";
  maxAttempts: 1;
  payload: Uint8Array;
  abortSignal: AbortSignal;
}) => Promise<TaskPersonInviteInvokeReply>;

function unknown(request: TaskPersonInviteClaimRequest, reason: TaskPersonInviteOutcome["reason"] = "transport_unknown"): TaskPersonInviteOutcome {
  return { taskId: request.taskId, requestId: request.requestId, claimDigest: request.claimDigest,
    admissionId: request.admission.id, status: "unknown", reason };
}

/** Single-attempt transport for the separate invitation endpoint; every ambiguous invoke stays UNKNOWN. */
export function taskPersonInviteThroughLambda(input: { invoke: TaskPersonInviteInvoker; now(): number }) {
  return async (rawRequest: TaskPersonInviteClaimRequest): Promise<TaskPersonInviteOutcome> => {
    const request = TaskPersonInviteClaimRequestSchema.safeParse(rawRequest);
    if (!request.success) {
      return {
        taskId: rawRequest.taskId, requestId: rawRequest.requestId, claimDigest: rawRequest.claimDigest,
        admissionId: rawRequest.admission.id, status: "unknown", reason: "transport_unknown",
      };
    }
    const value = request.data;
    const startedAt = input.now();
    const effectiveDeadline = Math.min(value.admission.deadlineAt, startedAt + value.admission.remainingMs);
    const remaining = effectiveDeadline - startedAt;
    if (remaining <= 0) return unknown(value);
    try {
      const reply = await input.invoke({ invocationType: "RequestResponse", maxAttempts: 1, payload: Buffer.from(JSON.stringify(value), "utf8"),
        abortSignal: AbortSignal.timeout(remaining) });
      if (input.now() >= effectiveDeadline || reply.FunctionError !== undefined || reply.Payload === undefined) return unknown(value);
      const decoded: unknown = JSON.parse(Buffer.from(reply.Payload).toString("utf8"));
      const outcome = TaskPersonInviteOutcomeSchema.safeParse(decoded);
      if (!outcome.success || outcome.data.taskId !== value.taskId || outcome.data.requestId !== value.requestId
        || outcome.data.claimDigest !== value.claimDigest || outcome.data.admissionId !== value.admission.id
        || input.now() >= effectiveDeadline) return unknown(value);
      return outcome.data;
    } catch {
      return unknown(value);
    }
  };
}

