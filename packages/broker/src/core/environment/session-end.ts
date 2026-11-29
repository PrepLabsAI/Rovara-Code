// How a Get ready session ends (SESSION-1): the end hook of the task flow reads the worker's small summary and the task's own record, and keeps ONE result on the task (the first end stands). A person's Stop is the
// broker's word (written before the cancel); a failure is a fixed sentence, never a worker's, a model's or a provider's text. The repository rows were written one by one while the run went, so a stopped or failed
// run keeps every repository that finished.
import { gatewayStopOfText, stopWords, change, when, type DocumentStore, type Stop } from "@agentx/contracts";
import { z } from "zod";
import { taskKey } from "../task-flow/keys.js";
import type { OperationRecord, TaskRecord } from "../task-flow/records.js";
import { SETUP_AGENT_FAILURES, refusalOf } from "../setup-agent/agent.js";

/** What the worker says when it finishes by itself (read strictly; anything else is "unreadable"). */
export const EnvironmentRunSummarySchema = z.object({
  stop: z.enum(["done", "budget_used", "time_used", "infrastructure", "changed_repository_files"]),
  /** The company's gateway stop the run met (company has no monthly AI limit): the shared words. */
  cannot: z.string().max(80).optional(),
}).strict();

export interface EnvironmentRunEndOutcome { status: string; result: unknown; error: string | undefined; stop?: Stop | undefined }

type End = NonNullable<TaskRecord["environmentRunEnd"]>;

/** The end of the run, pure: which word and which fixed sentence. */
export function environmentRunEndOf(task: Pick<TaskRecord, "setupAgentStop">, operation: { kind: string }, outcome: EnvironmentRunEndOutcome, at: string): End {
  const failed = (stop: string, failure: string): End => ({ status: "failed", stop, failure, at });
  if (operation.kind === "prepare") return failed("infrastructure", SETUP_AGENT_FAILURES.machine);
  // A person's Stop is the only cancel that reads as one; any other cancel is a run that could not go on.
  if (task.setupAgentStop !== undefined && (outcome.status === "CANCELLED" || outcome.status === "SUCCEEDED")) return { status: "stopped", stop: "stopped_by_person", failure: SETUP_AGENT_FAILURES.stopped_by_person, at };
  if (outcome.status !== "SUCCEEDED") {
    const refused = outcome.status === "FAILED" ? refusalOf(outcome.error) : undefined;
    if (refused !== undefined) return failed("infrastructure", SETUP_AGENT_FAILURES[refused]);
    const gateway = outcome.status === "FAILED" ? gatewayStopOfText(outcome.error) : undefined;
    if (gateway !== undefined) return failed("infrastructure", SETUP_AGENT_FAILURES[gateway]);
    if (outcome.status !== "CANCELLED" && outcome.stop !== undefined) return failed("budget_used", stopWords(outcome.stop));
    return failed("infrastructure", SETUP_AGENT_FAILURES.infrastructure);
  }
  const answer = typeof outcome.result === "object" && outcome.result !== null ? (outcome.result as { environmentRunSummary?: unknown }).environmentRunSummary : undefined;
  const summary = EnvironmentRunSummarySchema.safeParse(answer);
  if (!summary.success) return failed("infrastructure", SETUP_AGENT_FAILURES.unreadable);
  const { stop, cannot } = summary.data;
  if (stop === "done") return { status: "done", stop, at };
  if (cannot !== undefined && cannot in SETUP_AGENT_FAILURES) return failed("infrastructure", SETUP_AGENT_FAILURES[cannot as keyof typeof SETUP_AGENT_FAILURES]);
  return failed(stop, stop === "changed_repository_files" ? SETUP_AGENT_FAILURES.changed_repository_files : SETUP_AGENT_FAILURES[stop]);
}

/** Keeps the end once on the task (`setIfAbsent`: a repeat of the worker's result changes nothing). A task that is not an environment run, or an operation that is not the run's own, writes nothing. */
export async function recordEnvironmentRunEnd(
  deps: { store: Pick<DocumentStore, "update"> }, task: TaskRecord, operation: Pick<OperationRecord, "kind"> & { workflowMode?: string | undefined }, outcome: EnvironmentRunEndOutcome, now: string,
): Promise<boolean> {
  if (task.purpose !== "setup_agent" || task.environmentRun === undefined) return false;
  const own = operation.kind === "task" && operation.workflowMode === "SETUP_AGENT";
  const prepareFailed = operation.kind === "prepare" && outcome.status !== "SUCCEEDED";
  if (!own && !prepareFailed) return false;
  const end = environmentRunEndOf(task, operation, outcome, now);
  const written = await deps.store.update({
    key: taskKey(task.taskId),
    ops: [change.setIfAbsent("agentRunEnd", { state: end.status === "done" ? "COMPLETE" : end.status === "stopped" ? "CANCELLED" : "FAILED", at: now }), change.setIfAbsent("environmentRunEnd", JSON.parse(JSON.stringify(end)) as never), change.set("updatedAt", now)],
    condition: when.present(),
  });
  return written.applied;
}
