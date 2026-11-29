// How a Get ready session ends (SESSION-1): the end hook of the task flow reads the worker's small summary and the task's own record, and keeps ONE result on the task (the first end stands). A person's Stop is the
// broker's word (written before the cancel); a failure is a fixed sentence, never a worker's, a model's or a provider's text. The repository rows were written one by one while the run went, so a stopped or failed
// run keeps every repository that finished.
import { gatewayStopOfText, stopWords, change, when, type DocumentStore, type Stop } from "@agentx/contracts";
import { z } from "zod";
import { taskKey } from "../task-flow/keys.js";
import type { OperationRecord, TaskRecord } from "../task-flow/records.js";
import { SETUP_AGENT_FAILURES, refusalOf } from "../setup-agent/agent.js";
import { heldUnusedOf, settleUnusedMessages } from "./session-held.js";
import { writeEndLine } from "./session-report.js";

/** What the worker says when it finishes by itself (read strictly; anything else is "unreadable"). */
export const EnvironmentRunSummarySchema = z.object({
  stop: z.enum(["done", "budget_used", "time_used", "infrastructure", "changed_repository_files"]),
  /** The company's gateway stop the run met (company has no monthly AI limit): the shared words. */
  cannot: z.string().max(80).optional(),
  /** SESSION-2: messages the run kept for the AI that no repository needed. */
  heldUnused: z.number().int().min(0).max(10).optional(),
}).strict();

export interface EnvironmentRunEndOutcome { status: string; result: unknown; error: string | undefined; stop?: Stop | undefined }

type End = NonNullable<TaskRecord["environmentRunEnd"]>;

/** The end of the run, pure: which word and which fixed sentence. */
export function environmentRunEndOf(task: Pick<TaskRecord, "setupAgentStop">, operation: { kind: string }, outcome: EnvironmentRunEndOutcome, at: string): End {
  if (operation.kind === "prepare") return failedEnd("infrastructure", SETUP_AGENT_FAILURES.machine, at);
  // A person's Stop is the only cancel that reads as one; any other cancel is a run that could not go on.
  if (task.setupAgentStop !== undefined && (outcome.status === "CANCELLED" || outcome.status === "SUCCEEDED")) return { status: "stopped", stop: "stopped_by_person", failure: SETUP_AGENT_FAILURES.stopped_by_person, at };
  return outcome.status === "SUCCEEDED" ? endOfAnswer(outcome.result, at) : endOfFailure(outcome, at);
}

const failedEnd = (stop: string, failure: string, at: string): End => ({ status: "failed", stop, failure, at });

/** A run that did not finish by itself: a refusal the worker made in a fixed sentence, a gateway stop, a spent limit (typed, never read from text), else "could not go on". */
function endOfFailure(outcome: EnvironmentRunEndOutcome, at: string): End {
  const refused = outcome.status === "FAILED" ? refusalOf(outcome.error) : undefined;
  if (refused !== undefined) return failedEnd("infrastructure", SETUP_AGENT_FAILURES[refused], at);
  const gateway = outcome.status === "FAILED" ? gatewayStopOfText(outcome.error) : undefined;
  if (gateway !== undefined) return failedEnd("infrastructure", SETUP_AGENT_FAILURES[gateway], at);
  if (outcome.status !== "CANCELLED" && outcome.stop !== undefined) return failedEnd("budget_used", stopWords(outcome.stop), at);
  return failedEnd("infrastructure", SETUP_AGENT_FAILURES.infrastructure, at);
}

/** The worker's own small summary, read strictly: `done`, or a limit it met (anything unreadable is "unreadable"). */
function endOfAnswer(result: unknown, at: string): End {
  const answer = typeof result === "object" && result !== null ? (result as { environmentRunSummary?: unknown }).environmentRunSummary : undefined;
  const summary = EnvironmentRunSummarySchema.safeParse(answer);
  if (!summary.success) return failedEnd("infrastructure", SETUP_AGENT_FAILURES.unreadable, at);
  const { stop, cannot } = summary.data;
  if (stop === "done") return { status: "done", stop, at };
  if (cannot !== undefined && cannot in SETUP_AGENT_FAILURES) return failedEnd("infrastructure", SETUP_AGENT_FAILURES[cannot as keyof typeof SETUP_AGENT_FAILURES], at);
  return failedEnd(stop, SETUP_AGENT_FAILURES[stop], at);
}

/** Keeps the end once on the task (`setIfAbsent`: a repeat of the worker's result changes nothing). A task that is not an environment run, or an operation that is not the run's own, writes nothing. */
export async function recordEnvironmentRunEnd(
  deps: { store: DocumentStore; now?: (() => Date) | undefined }, task: TaskRecord, operation: Pick<OperationRecord, "kind"> & { workflowMode?: string | undefined }, outcome: EnvironmentRunEndOutcome, now: string,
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
  // Messages the run kept for the AI that no repository needed are told so, once, with the run's first end.
  if (written.applied) {
    const settle = { store: deps.store, now: deps.now ?? (() => new Date()) };
    await writeEndLine(settle, task);
    await settleUnusedMessages(settle, task, heldUnusedOf(outcome.result));
  }
  return written.applied;
}
