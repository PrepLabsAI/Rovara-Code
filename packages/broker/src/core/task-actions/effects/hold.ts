// Owner decision 2026-12-11: "Release the hold", the one way past the login-bypass gate's hold. Offered while a build is held for a person (a bypass the one send back did not remove, or a change that could not be read), to the people who
// may decide the task's plan (`plan-decider`: the asker, a project maintainer, a company admin) and only where the surface can take a typed reason (`takesReasons`: the web; Slack is given a link to the page). The press needs a typed reason
// of at least `OVERRIDE_REASON_MIN` characters and the tick that names what the person saw (how many findings, or that the change could not be checked); it is bound to the diff head and the findings list, so a hold on other code is stale.
import {
  OVERRIDE_REASON_MAX, OVERRIDE_REASON_MIN, OVERRIDE_REFUSALS, OVERRIDE_WORDS, agentXError, loginBypassKindWords, overrideReasonOf,
  type ActionBinding, type ConfirmLines, type InputField, type TaskActionRisk,
} from "@agentx/contracts";
import { holdFindingsDigest, readHold, releaseHold, type HoldFacts } from "../../task-flow/hold-release.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionCaller, ActionEnv, Description, PressContext, Performed } from "../types.js";
import { inert, textOf } from "./values.js";

export async function holdReleaseWhen(env: ActionEnv, task: TaskRecord): Promise<ActionBinding | undefined> {
  if (env.takesReasons !== true) return undefined;
  const hold = await readHold(env.deps.store, task);
  return hold === undefined || task.workflow === undefined ? undefined : { revision: task.workflow.revision, digest: hold.candidateDigest };
}

/** Going past a safety check is always `high` (a confirm that shows what is being gone past, then the typed reason). */
export const holdReleaseRisk = (): TaskActionRisk => "high";

/** The value the tick sends: how many findings the person saw, or `unchecked` for a change that could not be read. */
export const holdSeenValue = (hold: HoldFacts): string => (hold.unchecked ? OVERRIDE_WORDS.holdUncheckedValue : String(hold.files.length));

const findingLine = (file: HoldFacts["files"][number]): string => `${inert(file.path, 200)}: ${loginBypassKindWords(file.kind)}`;

function formOf(hold: HoldFacts): InputField[] {
  const shown = hold.unchecked ? [OVERRIDE_WORDS.holdUncheckedLine] : hold.files.slice(0, 5).map((file) => findingLine(file));
  return [
    { kind: "text", id: "override_reason", label: OVERRIDE_WORDS.reasonLabel, required: true, min: OVERRIDE_REASON_MIN, max: OVERRIDE_REASON_MAX, multiline: true },
    { kind: "choice", id: "findings_seen", label: hold.unchecked ? "What was held" : "What Rovara found", required: true, checkbox: true, heading: hold.unchecked ? "Rovara could not check:" : "Rovara found:", lines: shown,
      options: [{ value: holdSeenValue(hold), label: hold.unchecked ? OVERRIDE_WORDS.holdUncheckedTick : OVERRIDE_WORDS.holdFindingsTick(hold.files.length) }] },
  ];
}

export async function describeHoldRelease(env: ActionEnv, _caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const hold = await readHold(env.deps.store, task);
  if (hold === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "nothing is held now", { reason: "not_offered", writes: "none" });
  const lines = [...OVERRIDE_WORDS.holdConfirmLines, ...(hold.unchecked ? [`- ${OVERRIDE_WORDS.holdUncheckedLine}`] : hold.files.slice(0, 10).map((file) => `- ${findingLine(file)}`))].slice(0, 20);
  const confirm: ConfirmLines = { title: OVERRIDE_WORDS.holdConfirmTitle, lines, button: OVERRIDE_WORDS.holdConfirmButton, danger: true };
  return { spec: { fields: formOf(hold) }, confirm, bound: { candidate: hold.candidateDigest, findings: holdFindingsDigest(hold), count: hold.files.length } };
}

export async function performHoldRelease(ctx: PressContext): Promise<Performed> {
  const hold = await readHold(ctx.deps.store, ctx.task);
  const shown = ctx.confirmed as { candidate?: unknown; findings?: unknown; count?: unknown } | undefined;
  // What the person was shown is what holds the build now: the same code, the same findings (a hold that moved on is stale, nothing written).
  if (hold === undefined || shown?.candidate !== hold.candidateDigest || shown.findings !== holdFindingsDigest(hold) || shown.count !== hold.files.length || ctx.binding.digest !== hold.candidateDigest) {
    throw agentXError("TASK_ACTION_STALE", OVERRIDE_REFUSALS.changed, { reason: "stale", writes: "none" });
  }
  const typed = textOf(ctx.values, "override_reason");
  const reason = overrideReasonOf(typed);
  if (reason === undefined) throw agentXError("TASK_ACTION_NEEDS_INPUT", [...typed.trim()].length > OVERRIDE_REASON_MAX ? OVERRIDE_REFUSALS.reasonLong : OVERRIDE_REFUSALS.reasonShort, { reason: "needs_input", writes: "none" });
  if (textOf(ctx.values, "findings_seen") !== holdSeenValue(hold)) throw agentXError("TASK_ACTION_NEEDS_INPUT", OVERRIDE_REFUSALS.countWrong, { reason: "needs_input", writes: "none" });
  const released = await releaseHold(ctx.deps, {
    taskId: ctx.task.taskId, requestId: ctx.requestId, person: { personId: ctx.caller.principal.personId, displayName: ctx.caller.principal.displayName },
    expectedRevision: ctx.binding.revision, candidateDigest: hold.candidateDigest, findingsDigest: holdFindingsDigest(hold), reason,
  });
  return { status: released === "replayed" ? "replayed" : "started" };
}
