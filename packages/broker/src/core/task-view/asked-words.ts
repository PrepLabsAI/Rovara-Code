// What the person asked, as the person wrote it. A task that started from a chat or a ticket carries the thread around the request inside Rovara's own frames (`<source-result ...>` ... `</source-result>`, the request-information
// frame), which exist for the model and must never be shown to a reader (beta 2026-12-13: a plan card quoted "... (E2E 1213 S2) <source-result"). The person's words come first, so everything from the first frame tag on is dropped, and a
// stray tag of a frame that was cut in half is dropped with it.
const FRAME = /<\/?(?:source-result|source-file|request-information)\b[\s\S]*$/iu;

/** The request without Rovara's frames: the text before the first frame tag, trimmed. A text with no frame is returned as it was (trimmed). */
export function askedWords(text: string): string {
  return text.replace(FRAME, "").trim();
}
