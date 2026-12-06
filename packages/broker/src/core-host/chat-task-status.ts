// G1205-248: "What's the status of my docs/TESTING.md task?", asked at the top of a direct message to Rovara. It is a question about a task, not a note for one, so it is answered from the task's own state and never saved as a
// message; and the task it names is found by the words of the question among the person's recent tasks, running or finished (a task that is no longer running is the one most often asked about). Only when two tasks match
// the words equally well does Rovara ask which one, naming just those two; a question whose words match no task falls through to the direct message's ordinary routing.
// Pure: it reads the task records it is given (the caller has already kept only those the person may read) and says words; it writes nothing.
import { inertTicketTitle } from "../core/ticket-updates/text.js";
import type { TaskRecord } from "../core/task-flow/records.js";

/** A message that asks how a task is going, rather than telling it something. */
const STATUS_QUESTION = /\b(?:status|progress|state of|how(?:'s| is| are)|where(?:'s| is| are)|what(?:'s| is| are) (?:the )?(?:happening|going on)|update on|any (?:news|update)|(?:is|was|did|has|have) .{0,80}\b(?:done|finished|finish|ready|merged|merge|complete|completed|fail|failed|stuck|running|go through))\b/iu;
/** A long message is an instruction for the task, not a question about it (it goes on as a note), however it is worded. */
const STATUS_QUESTION_CHARS_MAX = 200;
/**
 * A message that only mentions a status word is not a question about the task ("Change the status code to 404", "Also fix the progress bar"): those are notes for the running task and must reach it. So the message must
 * also read as a question: it asks (a question mark), or it opens the way a status question does ("status of…", "any update…", "where's…", "is the … done").
 */
const ASKS = /^\s*(?:status|progress|update|any\b|how\b|how's|where\b|where's|what\b|what's|whats|is\b|was\b|did\b|has\b|have\b)/iu;
export const isStatusQuestion = (text: string): boolean => text.length <= STATUS_QUESTION_CHARS_MAX && STATUS_QUESTION.test(text) && (text.includes("?") || ASKS.test(text));

/** Words of a question that say nothing about which task. */
const STOPWORDS = new Set(["the", "and", "for", "with", "what", "what's", "whats", "how", "how's", "hows", "status", "state", "progress", "task", "tasks", "my", "mine", "your", "this", "that", "these", "those", "update", "news", "any", "about", "on", "of", "is", "are", "was", "has", "have", "did", "does", "please", "can", "you", "tell", "give", "show", "check", "checking", "me", "it", "its", "going", "done", "finished", "running", "ready", "yet", "now", "doing", "from", "get", "got", "there", "where", "where's", "wheres", "which", "when", "who", "why", "rovara", "bot"]);
const strip = (word: string): string => word.replace(/^[^\p{L}\p{N}./_-]+|[^\p{L}\p{N}]+$/gu, "");
/** The most task names one question is matched against, and a title's length that is read. */
const WORDS_MAX = 40;

interface Wanted { whole: string; parts: string[] }

/** The words of the question that could name a task: each (not a stopword, at least three characters), and for a path or a file name its pieces too (docs/TESTING.md also names `docs` and `testing`). */
function wantedOf(text: string): Wanted[] {
  const found: Wanted[] = [];
  for (const raw of text.toLowerCase().split(/\s+/u).slice(0, WORDS_MAX)) {
    const whole = strip(raw);
    if (whole.length < 3 || STOPWORDS.has(whole)) continue;
    const parts = /[/._-]/u.test(whole) ? whole.split(/[/._-]+/u).filter((part) => part.length >= 4 && !STOPWORDS.has(part)) : [];
    found.push({ whole, parts });
  }
  return found;
}

/** How well a task's title (and the words it was asked with) matches the question: a whole word or path counts 5 when it has pieces and 3 when it has none, each piece 1. Zero: the task is not named. */
function scoreOf(task: TaskRecord, wanted: readonly Wanted[]): number {
  const haystack = `${task.title}`.toLowerCase();
  let score = 0;
  for (const word of wanted) {
    if (haystack.includes(word.whole)) score += word.parts.length > 0 ? 5 : 3;
    else score += word.parts.filter((part) => haystack.includes(part)).length;
  }
  return score;
}

/** The tasks the question names: those with the best score, when any scores. One means that task; several are the tasks to ask about. */
export function tasksNamedBy(text: string, tasks: readonly TaskRecord[]): TaskRecord[] {
  const wanted = wantedOf(text);
  if (wanted.length === 0) return [];
  const scored = tasks.map((task) => ({ task, score: scoreOf(task, wanted) })).filter((entry) => entry.score > 0);
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  return scored.filter((entry) => entry.score === best).map((entry) => entry.task);
}

const stageWords = (stage: string): string => stage.toLowerCase().replace(/_/gu, " ");

/** Where the task stands, in plain words. Never a guess: a state this does not know is "in progress". */
export function stateWordsOf(task: TaskRecord): string {
  const workflow = task.workflow;
  if (workflow?.outcome === "ANSWERED") return "answered (no code was changed)";
  if (workflow?.stage === "MERGED") return "merged";
  if (task.closedAt !== undefined || task.closeOperationId !== undefined || workflow?.stage === "CLOSED") return "closed";
  if (workflow === undefined) return "in progress";
  switch (workflow.state) {
    case "COMPLETE": return "complete";
    case "BLOCKED": return `stopped at ${stageWords(workflow.stage)} and needs attention`;
    case "WAITING": return `waiting for you at ${stageWords(workflow.stage)}`;
    case "RUNNING": return `running (${stageWords(workflow.stage)})`;
    case "READY": return `about to run (${stageWords(workflow.stage)})`;
    default: return "in progress";
  }
}

export const STATUS_WORDS = {
  open: "Open it in Rovara for the details.",
  which: "More than one of your tasks matches that, so I can't tell which one you mean. Which of these?",
} as const;

/** The answer to a status question: the one named task's state, or the tasks it could be (two or more), or undefined when the words name no task (the caller routes the message as it always did). */
export function statusAnswerOf(text: string, tasks: readonly TaskRecord[]): string | undefined {
  const named = tasksNamedBy(text, tasks);
  if (named.length === 0) return undefined;
  if (named.length === 1) return `"${inertTicketTitle(named[0]!.title)}" is ${stateWordsOf(named[0]!)}. ${STATUS_WORDS.open}`;
  return [STATUS_WORDS.which, ...named.slice(0, 5).map((task) => `- ${inertTicketTitle(task.title)} (${stateWordsOf(task)})`)].join("\n");
}
