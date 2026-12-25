// S1: the rest of the registry's effects: merge (irreversible, with a confirm), the answers to Understand's questions, and the People moves of the first cut (the view, and taking over a task nobody owns). Each `perform` is ONE call into
// the function the web already uses (`pressMergeAsPerson` through the hosted merge's own checks, `answerTaskOnRequest`, the People effects), judged for the person who pressed.
import {
  AgentXError, IntentAnswerSchema, MERGE_FAILED_REASON_MAX, MERGE_PROOF_WORDS, YOUR_CALL_WORDS, agentXError, mergeGapWordsOf, mergeProofInputsOf, tickBasisOf, uncheckedCount, type ActionBinding, type ConfirmLines, type InputField, type MergeProofStanding, type TaskActionRisk, type WorkflowSnapshot,
} from "@agentx/contracts";
import { answerTaskOnRequest } from "../../task-flow/answer-request.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionEnv, ActionCaller, Description, PressContext, Performed } from "../types.js";
import { inert, needsWebRefusal, textOf } from "./values.js";
import { taskIsOpen } from "./moves.js";

// ---- merge

/** The merge button is offered while the task waits for the merge; whether it would merge NOW is read (and shown) when the person presses. */
export const mergeWhen = (env: ActionEnv, task: TaskRecord): ActionBinding | undefined => {
  const workflow = task.workflow;
  return env.merge !== undefined && taskIsOpen(task) && workflow !== undefined && workflow.stage === "WAIT_FOR_MERGE" && (workflow.pullRequests ?? []).some((pullRequest) => pullRequest.required && pullRequest.state !== "MERGED")
    ? { revision: workflow.revision } : undefined;
};
export const mergeRisk = (): TaskActionRisk => "irreversible";

/** The first open required pull request's address, when it is a plain https link (it is shown to the person as the way to see what holds the merge). */
function openPullRequestUrl(task: TaskRecord): string | undefined {
  const found = (task.workflow?.pullRequests ?? []).find((pullRequest) => pullRequest.required && pullRequest.state !== "MERGED");
  return found !== undefined && /^https:\/\/[^\s<>]{1,300}$/u.test(found.url) ? found.url : undefined;
}

/** What a press that is not ready says: the merge core's own words and where to open the pull request. Undefined when the core gave no words (the registry's general refusal stands). */
export function notReadyWordsOf(message: string | undefined, task: TaskRecord): string | undefined {
  if (message === undefined || message.trim() === "") return undefined;
  const text = /[.!?]$/u.test(message.trim()) ? message.trim() : `${message.trim()}.`;
  const url = openPullRequestUrl(task);
  return url === undefined ? text : `${text} Open the pull request: ${url}`;
}

export async function describeMerge(env: ActionEnv, caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const readiness = await env.merge!.readiness(caller, task);
  if (!readiness.ready || readiness.heads === undefined || readiness.risk === undefined) {
    // Say why (beta trial 4: a pull request GitHub blocked on a required review answered "That isn't available on this task now"): the readiness already holds the plain words, and the pull request is one tap away. Never a way around the rule.
    const said = notReadyWordsOf(readiness.message, task);
    throw agentXError("TASK_ACTION_NOT_OFFERED", "the pull requests are not ready to merge", { reason: "not_offered", writes: "none", ...(said === undefined ? {} : { said }) });
  }
  const lines = [
    "Merging puts the pull requests into their base branches on GitHub. This cannot be undone from Rovara.",
    ...readiness.heads.map((head) => `${inert(head.repositoryId, 80)} #${String(head.number)} at ${head.headSha.slice(0, 7)}`),
    `Risk: ${readiness.risk}.`,
  ];
  const proof = readiness.proof;
  // A failed requirement needs a typed reason, which a chat cannot take: the person does it on the task page (and may ask Rovara to fix it there).
  if (env.chat === true && (proof?.failed ?? 0) > 0) throw needsWebRefusal(MERGE_PROOF_WORDS.needsPage);
  const confirm: ConfirmLines = { title: "Merge this task", lines: [...lines, ...proofLines(proof)], button: "Merge", danger: true };
  // The counts the person is shown are bound into the confirm (its digest), so a count that moved since is "it changed", never a merge on the old sight.
  return { spec: { fields: mergeFieldsOf(proof) }, confirm, bound: { heads: readiness.heads, risk: readiness.risk, ...(proof === undefined ? {} : { proof }) } };
}

/** A gap's words as a sentence of its own: its first letter up and a full stop. */
const sentenceOf = (words: string): string => `${words.slice(0, 1).toUpperCase()}${words.slice(1)}.`;

/** What the confirm says of the proof, in fixed words: only the states that need the person's yes. */
function proofLines(proof: MergeProofStanding | undefined): string[] {
  const requirements = (count: number): string => `${String(count)} ${count === 1 ? "requirement" : "requirements"}`;
  return [
    ...(proof === undefined || proof.couldNotCheck === 0 ? [] : [`${requirements(proof.couldNotCheck)} couldn't be checked.`]),
    ...(proof?.notProvenCount === undefined || proof.notProvenCount === 0 ? [] : [`${requirements(proof.notProvenCount)} ${proof.notProvenCount === 1 ? "is" : "are"} not proven.`]),
    ...(proof?.uncheckedChecks ?? []),
    // The merge gate: the gaps the same tick accepts, in the words the tick says, each as a sentence of its own.
    ...mergeGapWordsOf(proof).map(sentenceOf),
    ...(proof === undefined || proof.failed - (proof.failedChecks ?? 0) <= 0 ? [] : [`${requirements(proof.failed - (proof.failedChecks ?? 0))} failed.`]),
    ...(proof?.failedChecks === undefined || proof.failedChecks <= 0 ? [] : [`${String(proof.failedChecks)} ${proof.failedChecks === 1 ? "check" : "checks"} failed.`]),
  ];
}

/** The merge's form: the inputs of `mergeProofInputsOf`, the same list the task view's `mergeApproval.fields` carries, as the registry's fields (a tick is a one-option checkbox, the reason is a text). */
function mergeFieldsOf(proof: MergeProofStanding | undefined): InputField[] {
  return mergeProofInputsOf(proof).map((input): InputField => (input.kind === "tick"
    ? { kind: "choice", id: input.id, label: "Not proven or couldn't be checked", required: true, checkbox: true, options: [{ value: input.value ?? "", label: input.label }] }
    : { kind: "text", id: input.id, label: input.label, required: true, max: MERGE_FAILED_REASON_MAX, multiline: true }));
}

/** What the person ticked (the count they saw) and typed (why a failed requirement is accepted); a part they left empty is left out, so the merge core asks for it. */
function mergeAnswersOf(values: PressContext["values"]): { acceptUnchecked?: number; failedReason?: string } {
  const ticked = textOf(values, "accept_unchecked");
  const reason = textOf(values, "failed_reason");
  return { ...(ticked !== "" && Number.isSafeInteger(Number(ticked)) ? { acceptUnchecked: Number(ticked) } : {}), ...(reason === "" ? {} : { failedReason: reason }) };
}

/**
 * A requirement or check that turned Failed after the confirm was described: the merge core asks for a reason, which a chat cannot take, so a chat is told to open the task page (as describing it would have said), never "needs input".
 * Throws that refusal for a chat when the core's error is the needs-a-reason one; returns otherwise.
 */
function chatNeedsPage(chat: boolean, error: unknown): void {
  if (chat && error instanceof AgentXError && error.code === "TASK_ACTION_NEEDS_INPUT" && error.message.endsWith(MERGE_PROOF_WORDS.needsReason)) throw needsWebRefusal(MERGE_PROOF_WORDS.needsPage);
}

/** What the confirmed tick was for (`tickBasisOf`), as the press carries it: nothing where the confirmed proof asked no tick. */
function tickBasisAnswerOf(proof: MergeProofStanding | undefined): { acceptedBasis?: string } {
  return proof === undefined || uncheckedCount(proof) === 0 ? {} : { acceptedBasis: tickBasisOf(proof) };
}

export async function performMerge(ctx: PressContext): Promise<Performed> {
  // The heads and the risk the person confirmed (the confirm digest was checked against them just before this) are what is pressed: the merge core refuses unless exactly those heads are what it would merge now, so a push since never merges.
  const confirmed = ctx.confirmed as { heads?: Array<{ repositoryId: string; number: number; headSha: string }>; risk?: "low" | "medium" | "high"; proof?: MergeProofStanding } | undefined;
  if (confirmed?.heads === undefined || confirmed.risk === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "the pull requests are not ready to merge", { reason: "not_offered", writes: "none" });
  try {
    if (ctx.env.chat === true && (confirmed.proof?.failed ?? 0) > 0) throw needsWebRefusal(MERGE_PROOF_WORDS.needsPage);
    // What the person ticked and typed (the form above): the merge core judges it against the proof as it is at the press, and records who accepted what.
    // The person ticked the count of the standing they CONFIRMED (the digest binds it): the core is told which parts that count was made of, so a review that landed between the confirm and the press is "it changed", never merged on the old sight.
    const basis = tickBasisAnswerOf(confirmed.proof);
    await ctx.env.merge!.press(ctx.caller, ctx.task, { requestId: ctx.requestId, expectedHeads: confirmed.heads, risk: confirmed.risk, ...mergeAnswersOf(ctx.values), ...basis });
  } catch (error) {
    // The merge core refused: if what it would merge now is no longer what the person confirmed (a push, a risk change), that is the registry's stale (they are shown the confirm as it is now); anything else is its own refusal.
    chatNeedsPage(ctx.env.chat === true, error);
    if (error instanceof AgentXError && error.code === "MERGE_NOT_READY") {
      const now = await ctx.env.merge!.readiness(ctx.caller, ctx.task).catch(() => undefined);
      if (now !== undefined && JSON.stringify({ heads: now.heads, risk: now.risk, proof: now.proof }) !== JSON.stringify({ heads: confirmed.heads, risk: confirmed.risk, proof: confirmed.proof })) {
        throw agentXError("TASK_ACTION_STALE", "the pull requests changed after you confirmed", { reason: "stale", writes: error.detail.writes ?? "none" });
      }
    }
    throw error;
  }
  return { status: "done" };
}

// ---- the answers to Understand's questions

function questionsOf(workflow: WorkflowSnapshot | undefined) {
  const assessment = workflow?.intent?.assessment;
  return workflow !== undefined && assessment?.kind === "questions" && workflow.stage === "UNDERSTAND" && workflow.state === "WAITING" ? { round: workflow.intent!.rounds, questions: assessment.questions } : undefined;
}

export const answerWhen = (task: TaskRecord): ActionBinding | undefined => {
  const found = taskIsOpen(task) ? questionsOf(task.workflow) : undefined;
  return found === undefined ? undefined : { revision: task.workflow!.revision };
};

const YOUR_CALL = "your_call";

export async function describeAnswer(_env: ActionEnv, _caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const found = questionsOf(task.workflow)!;
  const fields: InputField[] = found.questions.flatMap((question): InputField[] => [
    { kind: "choice", id: question.id, label: inert(question.text, 110), required: false,
      options: [...(question.options ?? []).map((option) => ({ value: option.id, label: inert(`${option.label}${question.recommended === option.id ? " (recommended)" : ""}`, 100) })), { value: YOUR_CALL, label: `Your call (${YOUR_CALL_WORDS})` }] },
    { kind: "text", id: `${question.id}_text`, label: `${question.id}: in your own words (optional)`, required: false, max: 2_000, multiline: true },
  ]);
  return { spec: { fields: fields.slice(0, 8) } };
}

export async function performAnswer(ctx: PressContext): Promise<Performed> {
  const found = questionsOf(ctx.task.workflow);
  if (found === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "the questions are not waiting", { reason: "not_offered", writes: "none" });
  const answers = found.questions.flatMap((question) => {
    const choice = textOf(ctx.values, question.id);
    const text = textOf(ctx.values, `${question.id}_text`);
    const parsed = IntentAnswerSchema.safeParse(choice === YOUR_CALL || choice === "" ? (text === "" ? (choice === "" ? undefined : { questionId: question.id, text: YOUR_CALL_WORDS }) : { questionId: question.id, text }) : { questionId: question.id, optionId: choice, ...(text === "" ? {} : { text }) });
    return parsed.success ? [parsed.data] : [];
  });
  if (answers.length !== found.questions.length) throw agentXError("TASK_ACTION_NEEDS_INPUT", "answer every question", { reason: "needs_input", writes: "none" });
  const result = await answerTaskOnRequest(ctx.deps, ctx.caller, ctx.task.taskId, () => ({ requestId: ctx.requestId, round: found.round, answers }));
  return { status: result.repeated ? "replayed" : "started" };
}

// ---- People: the view, and taking over a task nobody owns

export const peopleViewWhen = (task: TaskRecord): ActionBinding | undefined => (taskIsOpen(task) ? { revision: 0 } : undefined);

export async function performPeopleView(ctx: PressContext): Promise<Performed> {
  const view = await ctx.env.people?.view(ctx.caller, ctx.task);
  if (view === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "the people of this task cannot be read here", { reason: "not_offered", writes: "none" });
  const take = await ctx.env.people?.canTakeOwnership(ctx.caller, ctx.task).catch(() => undefined);
  return { status: "done", said: view.lines.join("\n"), ...(take === undefined ? {} : { next: [{ id: "people.take-ownership" as const, label: "Take ownership", risk: "routine" as const, needsDialog: true, binding: { revision: take.peopleRevision } }] }) };
}

export const takeOwnershipWhen = (env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<ActionBinding | undefined> | ActionBinding | undefined => {
  if (env.people === undefined || !taskIsOpen(task) || caller === undefined) return undefined;
  return env.people.canTakeOwnership(caller, task).then((found) => (found === undefined ? undefined : { revision: found.peopleRevision }), () => undefined);
};

export async function describeTakeOwnership(env: ActionEnv, caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const found = await env.people?.canTakeOwnership(caller, task);
  if (found === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "this task has an owner", { reason: "not_offered", writes: "none" });
  const confirm: ConfirmLines = { title: "Take ownership", lines: ["You become the owner of this task: you decide its plans and its spend.", "Say yes only if you mean to run it."], button: "Take ownership", danger: false };
  return { spec: { fields: [] }, confirm, bound: { peopleRevision: found.peopleRevision } };
}

export async function performTakeOwnership(ctx: PressContext): Promise<Performed> {
  const found = await ctx.env.people?.canTakeOwnership(ctx.caller, ctx.task);
  if (found === undefined) throw agentXError("TASK_ACTION_NOT_OFFERED", "this task has an owner", { reason: "not_offered", writes: "none" });
  await ctx.env.people!.takeOwnership(ctx.caller, ctx.task, { requestId: ctx.requestId, expectedPeopleRevision: found.peopleRevision });
  return { status: "done" };
}

/** The held entries (people add and role): declared, never offered in the first cut. */
export const heldWhen = (): ActionBinding | undefined => undefined;
export const performHeld = async (): Promise<Performed> => { throw agentXError("TASK_ACTION_NOT_OFFERED", "this is held for the second cut", { reason: "not_offered", writes: "none" }); };
