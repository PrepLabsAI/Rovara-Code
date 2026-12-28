// The broker's own questions to the reviewers (the sign-in question, the question about a changed test, the note about files the plan did not name). The broker writes them into the review operation's prompt, which
// the worker gives to the parent session; each reviewer is a session of its own and is sent a prompt the worker builds, so a question has to be carried across. Each question is written as a block that says which review
// it is for, and the worker reads the blocks back out of the same prompt: no field of any stored or served record carries them, an older worker simply never reads them (the review then runs without the question, as it did),
// and an older broker's prompt has no blocks (a newer worker then finds none). Browser-safe, pure.

export type ReviewQuestionRole = "CRITIC" | "SECURITY";
export interface ReviewQuestion { roles: readonly ReviewQuestionRole[]; text: string }

const CLOSE = "</rovara-question>";
/** The most characters of all the questions one review is sent. */
export const REVIEW_QUESTIONS_MAX_CHARS = 24_000;

/** Any way of writing the tag that opens or closes a block (a space inside it, any case): none of it may stand in a question's own text. */
const BLOCK_TAG = /<\s*\/?\s*rovara-question/giu;

/**
 * One question as the block the prompt carries. No part of the text can close the block, open another, or hide one: the tag is made harmless wherever it stands in the text (every line, any case, with a space inside), so the only
 * tags in the output are the two this function writes. The text is the broker's own (the request and the test names inside it are quoted JSON on one line); this holds for any text all the same.
 */
export function reviewQuestionBlock(question: ReviewQuestion): string {
  const text = question.text.replace(BLOCK_TAG, (tag) => `<\\${tag.slice(1)}`);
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
  return [`Rovara's own questions for this review (written by Rovara, not by the repository). Answer each one only in the way it says:\n\n${text.slice(0, REVIEW_QUESTIONS_MAX_CHARS)}`];
}
