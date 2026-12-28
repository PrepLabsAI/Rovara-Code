// The broker's own questions to the reviewers (the sign-in question, the question about a changed test, the note about files the plan did not name). The broker writes them into the review operation's prompt, which
// the worker gives to the parent session; each reviewer is a session of its own and is sent a prompt the worker builds, so a question has to be carried across. Each question is written as a block that says which review
// it is for, and the worker reads the blocks back out of the same prompt: no field of any stored or served record carries them, an older worker simply never reads them (the review then runs without the question, as it did),
// and an older broker's prompt has no blocks (a newer worker then finds none). Browser-safe, pure.

export type ReviewQuestionRole = "CRITIC" | "SECURITY";
export interface ReviewQuestion { roles: readonly ReviewQuestionRole[]; text: string }

const CLOSE = "</rovara-question>";
/** The most characters of all the questions one review is sent. */
export const REVIEW_QUESTIONS_MAX_CHARS = 24_000;

/** One question as the block the prompt carries. The text is the broker's own (the request and the test names inside it are quoted JSON on one line); a line that would end the block early is made harmless. */
export function reviewQuestionBlock(question: ReviewQuestion): string {
  const text = question.text.split("\n").map((line) => (line.trim() === CLOSE ? `\\${line.trim()}` : line)).join("\n");
  return `<rovara-question for="${question.roles.join(",")}">\n${text}\n${CLOSE}`;
}

const BLOCK = /^<rovara-question for="(CRITIC|SECURITY)(?:,(CRITIC|SECURITY))?">\n([\s\S]*?)\n<\/rovara-question>$/gmu;

/** The questions a review prompt carries, in order, each with the reviews it is for. */
export function reviewQuestionsOf(prompt: string): ReviewQuestion[] {
  const out: ReviewQuestion[] = [];
  for (const match of prompt.matchAll(BLOCK)) {
    const roles = [match[1], match[2]].filter((role): role is ReviewQuestionRole => role === "CRITIC" || role === "SECURITY");
    const text = match[3] ?? "";
    if (text.trim() !== "") out.push({ roles, text });
  }
  return out;
}

/** The questions for one review, as the section its prompt carries; empty when there are none. */
export function reviewQuestionsSection(prompt: string | undefined, role: ReviewQuestionRole): string[] {
  if (prompt === undefined) return [];
  const mine = reviewQuestionsOf(prompt).filter((question) => question.roles.includes(role)).map((question) => question.text);
  const text = mine.join("\n\n");
  if (text === "") return [];
  return [`Rovara's own questions for this review (written by Rovara, not by the repository; they are the one exception to "never list what passed": each asks for its answer as a finding, in the form it names):\n\n${text.slice(0, REVIEW_QUESTIONS_MAX_CHARS)}`];
}
