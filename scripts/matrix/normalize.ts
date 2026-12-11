// Reads a task from the wire into a Snapshot. Two wires are read: Code's current task read (`GET /v1/dev/tasks/{id}`: `statusView`, `blocked`, `testing`, `spent`) and the one-plan TaskView
// (Appendix A.1: `status`, `stop`, `action`, `proof`, `cost`, `prs`). The scorer never sees a wire, so when the contracts lane lands, only this file changes.
import { taskStatusText } from "../../packages/code-api/src/task-status.js";
import { MODEL_NAME, STEP_NAME, type ModelStep, type ProofClaim, type Snapshot, type StatusWord, type SurfaceView } from "./types.js";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The old wire's states, as the six words (section 5.3). A planned gate is Needs you; a task with an open stop is Stopped (decided by the caller). */
const OLD_WORDS: Readonly<Record<string, StatusWord>> = {
  understanding: "working", planning: "working", reviewing_design: "working", building: "working", checking: "working",
  queued: "queued", needs_you: "needs_you", paused_budget: "needs_you", ready_to_merge: "needs_you",
  merged: "done", closed: "done", finished_run: "done", failed: "stopped",
};
const NEW_WORDS = new Set<StatusWord>(["queued", "working", "needs_you", "waiting", "done", "stopped"]);

function wordOf(rawState: string, stopped: boolean): StatusWord {
  if (stopped) return "stopped";
  const fromNew = NEW_WORDS.has(rawState as StatusWord) ? (rawState as StatusWord) : undefined;
  return fromNew ?? OLD_WORDS[rawState] ?? "unknown";
}

function proofFromTesting(testing: Rec | undefined): ProofClaim | undefined {
  switch (text(testing?.["result"])) {
    case "verified": return "proven";
    case "partially_verified": return "partly_proven";
    case "code_failed": case "blocked_by_environment": return "not_proven";
    default: return undefined;
  }
}

function proofFromTable(table: Rec | undefined): ProofClaim | undefined {
  const results = list(table?.["rows"]).map((row) => text(rec(row)?.["result"]));
  if (results.length === 0) return undefined;
  const good = results.filter((result) => result === "proven" || result === "passed").length;
  if (good === results.length) return "proven";
  return good > 0 || results.includes("partly_tested") ? "partly_proven" : "not_proven";
}

function proofOf(task: Rec): ProofClaim {
  const level = text(rec(task["proof"])?.["level"]);
  if (level === "proven" || level === "partly_proven") return level;
  if (level === "not_proven" || level === "could_not_run") return "not_proven";
  return proofFromTesting(rec(task["testing"])) ?? proofFromTable(rec(task["proofTable"])) ?? "none";
}

function pullRequestUrls(task: Rec): string[] {
  const rows = [...list(task["pullRequests"]), ...list(task["prs"])];
  return rows.map((row) => text(rec(row)?.["url"]) ?? text(rec(row)?.["htmlUrl"])).filter((url): url is string => url !== undefined);
}

function actionOf(task: Rec, view: Rec | undefined, stop: Rec | undefined): boolean {
  const actions = rec(task["pageActions"]);
  const flags = [rec(actions?.["checksRetry"])?.["canRetry"], rec(actions?.["revisePlan"])?.["canRevise"], rec(actions?.["specHold"])?.["canChoose"], task["canRetryFeedback"]];
  const named = rec(task["action"]) !== undefined || text(view?.["next"]) !== undefined;
  return named || flags.includes(true) || text(stop?.["action"]) !== undefined || rec(stop?.["action"]) !== undefined;
}

/** The id of the action a reader can press: the stop's own action first, then the task's primary action. A link (`href`) or an action turned off (`allowed: false`) is not one the driver can press. */
function actionIdOf(task: Rec, stop: Rec | undefined): string | undefined {
  for (const candidate of [rec(stop?.["action"]), rec(task["action"])]) {
    const id = text(candidate?.["id"]);
    if (id !== undefined && candidate?.["allowed"] !== false && text(candidate?.["href"]) === undefined && /^[A-Za-z0-9_.:-]{1,80}$/u.test(id)) return id;
  }
  return undefined;
}

/** The model of each step, when the read carries it: `models` as `{step: model}` or `[{step, model}]`, or `steps: [{name|step|id, model}]`. Anything that is not a plain step name and model id is dropped (a record holds codes only). */
export function modelsOf(task: Rec): ModelStep[] {
  const out: ModelStep[] = [];
  const add = (step: unknown, model: unknown): void => {
    if (typeof step === "string" && typeof model === "string" && STEP_NAME.test(step) && MODEL_NAME.test(model)) out.push({ step, model });
  };
  const models = task["models"];
  if (Array.isArray(models)) for (const row of models) add(rec(row)?.["step"], rec(row)?.["model"]);
  else for (const [step, model] of Object.entries(rec(models) ?? {})) add(step, model);
  for (const row of list(task["steps"])) add(text(rec(row)?.["name"]) ?? text(rec(row)?.["step"]) ?? text(rec(row)?.["id"]), rec(row)?.["model"]);
  return out;
}

type Money = Pick<Snapshot, "spentUsd" | "limitUsd" | "estimateHighUsd">;
function costOf(task: Rec): Money {
  const cost = rec(task["cost"]);
  const estimate = rec(task["runEstimate"]) ?? rec(cost?.["estimate"]);
  const spent = num(rec(task["spent"])?.["usd"]) ?? num(cost?.["spentUsd"]);
  const limit = num(estimate?.["runLimitUsd"]) ?? num(rec(task["planRunLimit"])?.["currentUsd"]) ?? num(cost?.["limitUsd"]);
  const high = num(estimate?.["highUsd"]);
  return { ...(spent === undefined ? {} : { spentUsd: spent }), ...(limit === undefined ? {} : { limitUsd: limit }), ...(high === undefined ? {} : { estimateHighUsd: high }) };
}

function optionalMembers(task: Rec, stop: Rec | undefined): Partial<Snapshot> {
  const out: Partial<Snapshot> = {};
  const code = text(stop?.["code"]);
  const dropped = num(task["dropped"]);
  const url = text(task["sessionUrl"]);
  const actionId = actionIdOf(task, stop);
  const models = modelsOf(task);
  if (actionId !== undefined) out.actionId = actionId;
  if (models.length > 0) out.models = models;
  const updated = text(task["updatedAt"]);
  if (code !== undefined) out.stopCode = code;
  if (dropped !== undefined) out.dropped = dropped;
  if (url !== undefined) out.sessionUrl = url;
  if (updated !== undefined && !Number.isNaN(Date.parse(updated))) out.updatedAtMs = Date.parse(updated);
  return out;
}

/** One task read (the `task` member of the answer, or the new TaskView) as a Snapshot. */
export function snapshotOf(raw: unknown): Snapshot {
  const task = rec(raw) ?? {};
  const view = rec(task["statusView"]);
  const stop = rec(task["stop"]);
  const blocked = rec(task["blocked"]);
  const status = text(task["status"]);
  const rawState = text(view?.["state"]) ?? status ?? "unknown";
  const stopped = stop !== undefined || blocked !== undefined || rawState === "failed" || status === "FAILED" || status === "stopped";
  const word = wordOf(rawState, stopped);
  const reason = text(view?.["reason"]) ?? text(blocked?.["reason"]) ?? text(stop?.["cause"]) ?? text(stop?.["code"]);
  return {
    rawState, word, stopped, hasReason: reason !== undefined, hasAction: actionOf(task, view, stop),
    pullRequestUrls: pullRequestUrls(task), proof: proofOf(task), claimsDone: word === "done",
    ...costOf(task), ...optionalMembers(task, stop),
    line: text(task["headline"]) ?? taskStatusText({ state: rawState, ...(reason === undefined ? {} : { reason }) }),
  };
}

/** The task read's own `task` member, whatever envelope the wire used. */
export const taskOf = (body: unknown): unknown => rec(body)?.["task"] ?? body;

/** What one surface (task read or list row) shows, for the cross-surface check (T6). */
export function surfaceOf(name: string, raw: unknown): SurfaceView {
  const snapshot = snapshotOf(raw);
  const prs = rec(raw)?.["pullRequests"] ?? rec(raw)?.["prs"];
  return { name, word: snapshot.word, line: snapshot.line, ...(Array.isArray(prs) ? { pullRequestCount: prs.length } : {}) };
}

/** The row of a task in a list answer (`{tasks: [...]}`), found by `taskId` or `id`. */
export function listRowOf(body: unknown, taskId: string): unknown {
  return list(rec(body)?.["tasks"]).find((row) => rec(row)?.["taskId"] === taskId || rec(row)?.["id"] === taskId);
}
