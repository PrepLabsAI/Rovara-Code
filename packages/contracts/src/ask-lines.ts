// The Ask card as plain lines (owner decision 2026-12-06: ONE Ask card for web, Slack and Linear). Every surface that draws an open Ask (`openAskOf`) draws these lines: the questions with their LETTERED options (A, B, C), what each
// option leads to, the one Rovara recommends and why, the risk label, who may answer, and where to answer. A surface only wraps them in its own markup; none of them words an Ask of its own. Pure and browser-safe: it reads the
// open Ask and a link, never a store or a person. The questions are a model's words (bounded when they were read), so every line is made a single plain line here as well.
import { ASK_OPTION_IDS } from "./ask-card.js";
import { openAskQuestionsOf, type OpenAsk } from "./ask-open.js";
import { YOUR_CALL_WORDS } from "./rovara-code.js";

const plainLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/`{3,}/gu, "'").replace(/\s+/gu, " ").trim();

/** An option's letter as a person reads it: `a` is "A". Ids beyond the four Code assigns keep their own text. */
export const askLetterOf = (optionId: string): string => ((ASK_OPTION_IDS as readonly string[]).includes(optionId) ? optionId.toUpperCase() : optionId);

/** Who may answer, as a sentence a person reads (the card says it; Code judges it again on every answer). Owner decision G1206-256: only the people on the task, whatever rule an Ask was stored with: no org owner or project admin answers because of that role. */
export const askWhoSentence = (): string => "Only the task owner, or a co-owner on its People list, can answer.";

/** The risk label of an Ask. */
export const askRiskLabel = (risk: "low" | "medium" | "high"): string => `Risk: ${risk}.`;

/** What a person does to answer, said once: the Slack reply form is the one the chat reply reads (`answersFromReply`). */
export const askHowToAnswer = (questionCount: number): string => (questionCount === 1
  ? `Reply with the letter or your own words, or say "${YOUR_CALL_WORDS}".`
  : `Reply with one numbered line per question ("1. A", "2. your own words"), or say "${YOUR_CALL_WORDS}" for the ones you don't mind.`);

/**
 * The lines of an open Ask: the heading, each question numbered with its options lettered, the risk label, who may answer and how. `taskUrl` is the page that answers it too (the link); absent on an install with no address.
 * Nothing here decides who may answer or what an answer does: the lines only say it.
 */
export function askCardLines(ask: OpenAsk, input: { taskUrl?: string | undefined } = {}): string[] {
  const questions = openAskQuestionsOf(ask);
  const lines: string[] = [questions.length === 1 ? "Rovara needs your answer to go on." : `Rovara needs your answers to go on (${String(questions.length)} questions).`];
  for (const [index, question] of questions.entries()) {
    lines.push("", `${String(index + 1)}. ${plainLine(question.text)}`);
    for (const option of question.options) {
      const mark = question.recommended === option.id ? " (recommended)" : "";
      lines.push(`   ${askLetterOf(option.id)}) ${plainLine(option.label)}${option.consequence === undefined ? "" : `: ${plainLine(option.consequence)}`}${mark}`);
    }
    if (question.why !== undefined) lines.push(`   Why: ${plainLine(question.why)}`);
  }
  lines.push("", askRiskLabel(ask.policy.risk), askWhoSentence(), askHowToAnswer(questions.length));
  if (input.taskUrl !== undefined) lines.push(`Or answer on the web: ${input.taskUrl}`);
  return lines;
}
