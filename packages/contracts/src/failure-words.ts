// FAILURE-WORDS: how a step or operation that did not finish reads to a person. No I/O.
//
// A stopped step used to be stored and shown as the engine's own phrase (`implementation operation ended failed`), and a failed run's error carried its code in front of the words
// (`RUNTIME_UNAVAILABLE: the model call failed: unknown attempt 1; retry the step`). A person reads neither. This file holds the plain sentences, and the readers that still understand the stored
// phrase from before, so a task that was already blocked keeps its actions and reads in the new words (no data migration). Codes and call details stay in the admin and technical fields.

import { AgentXErrorCodeSchema } from "./errors.js";
import { PROVIDER_REFUSED_WORDS } from "./provider-refused.js";

/** The steps whose end is recorded as a block reason, by the name the engine always stored. */
export type StepEndStep = "planning" | "implementation" | "verification retry" | "independent review" | "PR feedback review";
/** How a step ended without finishing, by the word the engine always stored. */
export type StepEndStatus = "failed" | "cancelled" | "interrupted" | "timed out";

/** What each step is called to a person, as the subject of "The ___ step ...". */
const STEP_NAMES: Readonly<Record<StepEndStep, string>> = {
  planning: "planning",
  implementation: "build",
  "verification retry": "checks",
  "independent review": "review",
  "PR feedback review": "pull request feedback review",
};

/** What happened, as the verb of "The ___ step ...". `interrupted` is a stop nobody asked for, so it reads as stopped. */
const STATUS_VERBS: Readonly<Record<StepEndStatus, string>> = {
  failed: "failed",
  cancelled: "was cancelled",
  interrupted: "was stopped",
  "timed out": "timed out",
};

const STEPS = Object.keys(STEP_NAMES) as StepEndStep[];
const STATUSES = Object.keys(STATUS_VERBS) as StepEndStatus[];

/** The status word of an operation (`FAILED`, `TIMED_OUT`, `stopped`) as the one the tables use; anything unknown reads as failed. */
function statusOf(status: string): StepEndStatus {
  const word = status.trim().toLowerCase().replaceAll("_", " ");
  if (word === "stopped") return "interrupted";
  return STATUSES.find((entry) => entry === word) ?? "failed";
}

/**
 * `The build step failed.` / `The build step was cancelled.` / `The build step was stopped.` / `The build step timed out.`
 * A step that ended because a spending limit stopped it (`limitWords`: the stop's own words, `stopWords`) says that instead (`Stopped: this task reached its own spending limit...`), with the way on (raise the limit, then Continue),
 * never "failed". A step the person cancelled keeps its own words.
 */
export function stepEndedWords(step: StepEndStep, status: string, limitWords?: string): string {
  if (limitWords !== undefined && statusOf(status) !== "cancelled") return limitWords;
  return `The ${STEP_NAMES[step]} step ${STATUS_VERBS[statusOf(status)]}.`;
}

/** Every phrase a step's end is stored as, now and before, and the step and status it says. Matched whole, never by prefix. */
const STEP_END_PHRASES: ReadonlyMap<string, { step: StepEndStep; status: StepEndStatus }> = new Map(
  STEPS.flatMap((step) => STATUSES.flatMap((status): [string, { step: StepEndStep; status: StepEndStatus }][] => [
    [`${step} operation ended ${status}`, { step, status }],
    [stepEndedWords(step, status), { step, status }],
  ])),
);

/** The step and how it ended, when `text` is one of the phrases a step's end is stored as: the present sentence or the engine phrase stored before it (`<step> operation ended <status>`). */
export function readStepEnd(text: string | undefined): { step: StepEndStep; status: StepEndStatus } | undefined {
  return text === undefined ? undefined : STEP_END_PHRASES.get(text);
}

/** The block reasons a step's end is stored as now and before, for one step and status. */
export function stepEndStoredReasons(step: StepEndStep, status: StepEndStatus): readonly string[] {
  return [`${step} operation ended ${status}`, stepEndedWords(step, status)];
}

/** What each operation kind (not a workflow step) is called to a person. */
const OPERATION_NAMES: Readonly<Record<string, string>> = { task: "The task", publish: "The pull request step", prepare: "The workspace setup" };

/** The sentence for an operation that ended without saying why: `The task failed.`, `The workspace setup was stopped.` */
export function operationEndedWords(kind: string, status: string): string {
  return `${OPERATION_NAMES[kind] ?? "The step"} ${STATUS_VERBS[statusOf(status)]}.`;
}

/** The shape of an error code written in front of a text, as an error's message carries it (`RUNTIME_UNAVAILABLE: `, `FORBIDDEN: `). */
const LEADING_CODE_SHAPE = /^([A-Z][A-Z0-9_]{2,}): /u;
const ERROR_CODES: ReadonlySet<string> = new Set(AgentXErrorCodeSchema.options);
/** A leading code is dropped only when it is one of the engine's (a listed code, or one with an underscore in it): a worker's own capitalised word (`FAILED: 3 tests`, `ERROR: no space left`) says something and stays. */
const withoutLeadingCode = (text: string): string => {
  const code = LEADING_CODE_SHAPE.exec(text);
  return code !== null && (code[1]!.includes("_") || ERROR_CODES.has(code[1]!)) ? text.slice(code[0].length) : text;
};
/** A code with an underscore in the middle of a text (`Rovara stopped while planning: RUNTIME_UNAVAILABLE: ...`). */
const EMBEDDED_CODE = /(?<=: )[A-Z][A-Z0-9]*_[A-Z0-9_]+: /gu;

/** The model monitor's failed-call text with its next action (`the model call failed: unknown attempt 1; retry the step`), and its no-answer form (`the model did not finish: ... attempt 1; retry the step`). */
const MODEL_CALL_FAILED = /^the model call failed\b[\s\S]*?\battempt \d+; ([\s\S]+)$/u;
/** The classes of a failed model call that are a brief fault of the AI service itself (an outage, nothing reachable, a cause the monitor could not name): a person is told so in plain words, not that "the model call didn't go through". */
const BRIEF_FAULT_CLASSES: ReadonlySet<string> = new Set(["provider-outage", "unreachable", "unknown"]);
const MODEL_CALL_CLASS = /^the model call failed: ([a-z-]+)\b/u;
const MODEL_DID_NOT_FINISH = /^the model did not finish: [\s\S]*?\battempt \d+; ([\s\S]+)$/u;

/** The start of the block reason written when a planning or reading run stopped, with the error after it. */
const STOPPED_WHILE = /^Rovara stopped while (planning|reading the request): ([\s\S]+)$/u;

const sentence = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const first = Array.from(trimmed)[0]!;
  const capitalised = `${first.toLocaleUpperCase("en-US")}${trimmed.slice(first.length)}`;
  return /[.!?…]["'’”)\]]*$/u.test(capitalised) ? capitalised : `${capitalised}.`;
};

const nextWords = (next: string): string => (next.trim() === "retry the step" ? "Try the step again." : sentence(next));

/** The monitor's failed-call note: class, the signal token, an HTTP status, a request id and the attempt, in that fixed order (`describeModelCallNote`). */
const MODEL_CALL_NOTE = /^the model call failed: ([a-z-]+)(?: ([A-Za-z0-9_]+))?(?: HTTP (\d{3}))?(?: request \S+)? attempt (\d+)\b/u;

/**
 * The facts of a failed model call, read from the worker's fixed note in a run's error text (`RUNTIME_UNAVAILABLE: the model call failed: provider-outage InternalServerException attempt 3; retry the step`): the failure
 * class, the signal token, the HTTP status and the attempt. Pi carries only text from the worker to the broker, so this one reader stands in for a typed field until the operation's end carries one; it reads the
 * monitor's own tokens (never a provider's words) and every typed decision after it is made on these fields. `did-not-finish` is the monitor's no-answer form (no activity, or the time limit).
 */
export function modelCallFactsOfNote(text: string | undefined): { class: string; signal?: string; status?: number; attempts?: number } | undefined {
  if (text === undefined) return undefined;
  const withoutCode = withoutLeadingCode(text);
  const failed = MODEL_CALL_NOTE.exec(withoutCode);
  if (failed !== null) return { class: failed[1]!, ...(failed[2] === undefined ? {} : { signal: failed[2] }), ...(failed[3] === undefined ? {} : { status: Number(failed[3]) }), attempts: Number(failed[4]) };
  return MODEL_DID_NOT_FINISH.test(withoutCode) ? { class: "did-not-finish" } : undefined;
}

/**
 * The model monitor's phrases as one plain sentence (`The build step stopped: the AI model call didn't go through. Try the step again.`; `step` names the step when it is known), or nothing when `text` is
 * not one of them. The call's class, signal, request id and attempt are left to the admin record, which keeps the original text.
 */
export function modelFailureWords(text: string, step?: StepEndStep): string | undefined {
  const withoutCode = withoutLeadingCode(text);
  const subject = step === undefined ? "The step" : `The ${STEP_NAMES[step]} step`;
  const call = MODEL_CALL_FAILED.exec(withoutCode);
  if (call !== null) {
    // The provider called the request itself invalid (the worker's fixed `ProviderRefused` signal): said so in plain words, with no step name and nothing of the provider's own text.
    if (/^the model call failed: request-rejected ProviderRefused\b/u.test(withoutCode)) return `${PROVIDER_REFUSED_WORDS} ${sentence(call[1]!)}`;
    // G1204-88: a brief fault of the AI service reads as that, in plain words; the class, status, request id and attempt stay in the stored error (the admin record).
    const brief = BRIEF_FAULT_CLASSES.has(MODEL_CALL_CLASS.exec(withoutCode)?.[1] ?? "");
    return `${subject} stopped: ${brief ? "the AI service had a brief error" : "the AI model call didn't go through"}. ${nextWords(call[1]!)}`;
  }
  const unfinished = MODEL_DID_NOT_FINISH.exec(withoutCode);
  return unfinished === null ? undefined : `${subject} stopped: the AI model took too long to answer. ${nextWords(unfinished[1]!)}`;
}

/**
 * A failed run's error text for a person: the code written in front of it is dropped, the model monitor's phrases become a plain sentence (`modelFailureWords`), and any other text is kept as it is.
 * A text with no code and no model phrase comes back unchanged.
 */
export function customerErrorWords(text: string, step?: StepEndStep): string {
  const model = modelFailureWords(text, step);
  if (model !== undefined) return model;
  // A block reason stored before the model phrase had words of its own: `Rovara stopped while planning: RUNTIME_UNAVAILABLE: the model call failed: ...`.
  const stopped = STOPPED_WHILE.exec(text);
  const inside = stopped === null ? undefined : modelFailureWords(stopped[2]!, stopped[1] === "planning" ? "planning" : undefined);
  if (inside !== undefined) return inside;
  const withoutCode = withoutLeadingCode(text).replace(EMBEDDED_CODE, "");
  if (withoutCode === text) return text;
  return /^[a-z]/u.test(withoutCode) ? sentence(withoutCode) : withoutCode;
}
